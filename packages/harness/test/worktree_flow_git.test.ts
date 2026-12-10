import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { readCheckoutChanges, WorktreeGit } from "../src/flow/worktree_git.ts";
import { WorktreeGitJobs } from "../src/flow/worktree_git_jobs.ts";
import { resolveFlowWorktreeGitDirs } from "../src/tools/command/exec_command.ts";

function git(cwd: string, args: string[], expected = 0): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.test",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.test",
    },
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    expected,
    `${args.join(" ")}\n${result.stdout}${result.stderr}`,
  );
  return result.stdout.trim();
}

function fixture(t: TestContext, format: "sha1" | "sha256" = "sha1") {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "axiom-flow-git-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const approved = path.join(root, "connected", "nested repo");
  const storage = path.join(root, "sessions", "instance state");
  mkdirSync(approved, { recursive: true });
  git(approved, [
    "init",
    "--template=",
    "--initial-branch=main",
    `--object-format=${format}`,
  ]);
  writeFileSync(path.join(approved, ".gitignore"), "*.ignored\n");
  writeFileSync(path.join(approved, "common.txt"), "entry content\n");
  writeFileSync(path.join(approved, "delete.txt"), "entry deletion\n");
  git(approved, ["add", "."]);
  git(approved, ["commit", "-m", "Entry"]);
  const base = git(approved, ["rev-parse", "HEAD"]);
  const flow = new WorktreeGit(approved, storage);
  const read = (checkout: string, flowId = "instance", compareBase = base) =>
    readCheckoutChanges({
      repository: approved,
      storageRoot: storage,
      flowId,
      checkout,
      base: compareBase,
    });
  return { root, approved, storage, base, flow, read };
}

function indexPath(repo: string): string {
  return git(repo, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ]);
}

function commitFile(repo: string, name: string, text: string): string {
  writeFileSync(path.join(repo, name), text);
  git(repo, ["add", "--", name]);
  git(repo, ["commit", "-m", `Update ${name}`]);
  return git(repo, ["rev-parse", "HEAD"]);
}

test("provisions a detached linked git worktree sharing the main repo without branch pollution", (t) => {
  const { approved, storage, base, flow } = fixture(t);
  writeFileSync(path.join(approved, "dirty.txt"), "uncommitted in main\n");

  const provisioned = flow.provisionDetachedFromRef(
    "refs/heads/main",
    base,
    "wt-1",
  );
  assert.ok(provisioned);
  assert.equal(provisioned.branch, "");
  assert.equal(git(provisioned.checkout, ["rev-parse", "HEAD"]), base);
  assert.equal(git(approved, ["branch", "--list", "worktree/*"]), "");
  assert.equal(git(approved, ["rev-parse", "refs/axiom/wt/wt-1/base"]), base);
  assert.equal(existsSync(path.join(provisioned.checkout, "dirty.txt")), false);
  // Linked worktree points directly to main repo .git/worktrees/... (no private source.git)
  assert.equal(existsSync(path.join(storage, "source.git")), false);
  assert.ok(lstatSync(path.join(provisioned.checkout, ".git")).isFile());
  assert.equal(
    git(provisioned.checkout, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]),
    path.join(approved, ".git"),
  );
  // Sandbox helper exposes both common .git and worktree admin dir
  const gitDirs = resolveFlowWorktreeGitDirs(provisioned.checkout);
  assert.ok(gitDirs);
  assert.equal(gitDirs.commonDir, path.join(approved, ".git"));
  assert.ok(gitDirs.adminDir.includes(`${path.sep}worktrees${path.sep}`));

  // Re-provisioning reuses the verified checkout cleanly
  const reused = flow.provisionDetached(base, "wt-1");
  assert.equal(reused.checkout, provisioned.checkout);
  assert.equal(reused.branch, "");

  // Stale base ref returns undefined
  commitFile(approved, "advance.txt", "moved\n");
  assert.equal(
    flow.provisionDetachedFromRef("refs/heads/main", base, "wt-1"),
    undefined,
  );
});

test("peels annotated tags and resolves commits cleanly via resolveBase", (t) => {
  const { approved, base, flow } = fixture(t);
  git(approved, ["tag", "-a", "release", "-m", "outer"]);
  git(approved, ["tag", "-a", "nested", "-m", "double", "release"]);

  assert.equal(flow.resolveBase("refs/tags/nested"), base);
  assert.equal(flow.resolveBase("refs/heads/main"), base);
  assert.equal(flow.resolveBase("HEAD"), base);
});

test("detached worktree commits are immediately visible to the main repository", (t) => {
  const { approved, base, flow } = fixture(t);
  const { checkout } = flow.provisionDetached(base, "wt-commits");
  const commit = commitFile(checkout, "feature.txt", "new feature\n");

  const beforeMerge = flow.checkoutStatus(checkout, base, "refs/heads/main");
  assert.equal(beforeMerge.branch, undefined);
  assert.equal(beforeMerge.head, commit);
  assert.equal(beforeMerge.localCommits, 1);
  assert.equal(beforeMerge.mergedIntoBase, false);
  assert.equal(beforeMerge.unmergedCommits, 1);
  assert.equal(beforeMerge.dirty, false);

  git(approved, ["merge", "--ff-only", commit]);
  assert.equal(git(approved, ["rev-parse", "main"]), commit);
  assert.equal(
    readFileSync(path.join(approved, "feature.txt"), "utf8"),
    "new feature\n",
  );
  const afterMerge = flow.checkoutStatus(checkout, base, "refs/heads/main");
  assert.equal(afterMerge.mergedIntoBase, true);
  assert.equal(afterMerge.unmergedCommits, 0);
  assert.equal(afterMerge.dirty, false);
});

test("lists complete checkout changes against base and reads immutable patches without modifying index", async (t) => {
  const { approved, base, flow, read } = fixture(t);
  const { checkout } = flow.provisionDetached(base, "wt-diff");
  const beforeMainIndex = readFileSync(indexPath(approved));
  const beforeCheckoutIndex = readFileSync(indexPath(checkout));

  writeFileSync(path.join(checkout, "common.txt"), "edited content\n");
  writeFileSync(path.join(checkout, "added.txt"), "brand new\n");
  writeFileSync(path.join(checkout, "temp.ignored"), "ignored file\n");
  rmSync(path.join(checkout, "delete.txt"));

  const changes = await read(checkout, "diff1234-test");
  assert.ok(changes);
  assert.deepEqual(
    changes.files.map((f) => [f.path, f.kind, f.added, f.removed]),
    [
      ["added.txt", "created", 1, 0],
      ["common.txt", "modified", 1, 1],
      ["delete.txt", "deleted", 0, 1],
    ],
  );
  const patch = await changes.patch(0, 4096);
  assert.match(patch.patch, /\+brand new/);
  assert.equal(patch.truncated, false);

  // Neither index was touched
  assert.deepEqual(readFileSync(indexPath(approved)), beforeMainIndex);
  assert.deepEqual(readFileSync(indexPath(checkout)), beforeCheckoutIndex);

  // Scans disk even when assume-unchanged or skip-worktree are set
  git(checkout, ["update-index", "--assume-unchanged", "common.txt"]);
  git(checkout, ["update-index", "--skip-worktree", "common.txt"]);
  const rescanned = await read(checkout, "diff1234-test");
  assert.ok(rescanned?.files.some((f) => f.path === "common.txt"));

  // localCommitCount counts local commits after verified base
  commitFile(checkout, "committed.txt", "local commit\n");
  assert.equal(flow.localCommitCount(checkout, base), 1);
});

test("bounds large patches at Unicode boundaries and handles literal Git pathspecs", async (t) => {
  const { base, flow, read } = fixture(t);
  const { checkout } = flow.provisionDetached(base, "wt-uni");
  writeFileSync(path.join(checkout, ":(top)weird.txt"), "literal path\n");
  writeFileSync(path.join(checkout, "wide.txt"), `${"你好世界\n".repeat(400)}`);

  const changes = await read(checkout, "uni12345-test");
  assert.ok(changes);
  const literalIdx = changes.files.findIndex(
    (f) => f.path === ":(top)weird.txt",
  );
  assert.ok(literalIdx >= 0);
  assert.match((await changes.patch(literalIdx, 4096)).patch, /\+literal path/);

  const wideIdx = changes.files.findIndex((f) => f.path === "wide.txt");
  assert.ok(wideIdx >= 0);
  const bounded = await changes.patch(wideIdx, 200);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.patch.length <= 200);
  assert.equal(bounded.patch.includes("\uFFFD"), false);
});

test("rejects substituted checkout metadata while allowing local commits inside checkout", (t) => {
  const { root, base, flow } = fixture(t);
  const { checkout } = flow.provisionDetached(base, "wt-verify");
  assert.equal(flow.verifyCheckout(checkout, base), true);

  commitFile(checkout, "topic.txt", "work\n");
  assert.equal(flow.verifyCheckout(checkout, base), true);

  // Tampering with .git pointer file fails verification
  const rogue = path.join(root, "rogue.git");
  mkdirSync(rogue);
  writeFileSync(path.join(checkout, ".git"), `gitdir: ${rogue}\n`);
  assert.equal(flow.verifyCheckout(checkout, base), false);
});

test("copies .worktreeinclude files and directories without committing them and skips symlinked dirs", (t) => {
  const { approved, root, flow } = fixture(t);
  writeFileSync(
    path.join(approved, ".gitignore"),
    ".env\nsecrets/\nlinkdir/\n",
  );
  writeFileSync(
    path.join(approved, ".worktreeinclude"),
    ".env\nsecrets/\nlinkdir/\n",
  );
  writeFileSync(path.join(approved, ".env"), "SECRET=1\n");
  mkdirSync(path.join(approved, "secrets"));
  writeFileSync(path.join(approved, "secrets", "key.txt"), "private\n");
  const outside = path.join(root, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "leak.txt"), "nope\n");
  symlinkSync(outside, path.join(approved, "linkdir"));
  git(approved, ["add", ".gitignore", ".worktreeinclude"]);
  git(approved, ["commit", "-m", "add include"]);
  const nextBase = git(approved, ["rev-parse", "HEAD"]);

  const { checkout } = flow.provisionDetached(nextBase, "wt-inc");
  assert.equal(readFileSync(path.join(checkout, ".env"), "utf8"), "SECRET=1\n");
  assert.equal(
    readFileSync(path.join(checkout, "secrets", "key.txt"), "utf8"),
    "private\n",
  );
  assert.equal(existsSync(path.join(checkout, "linkdir")), false);
  assert.equal(git(checkout, ["status", "--porcelain"]), "");
});

test("cleanup removes linked worktree, prunes private refs, and deletes storage", (t) => {
  const { approved, storage, base, flow } = fixture(t);
  const { checkout } = flow.provisionDetached(base, "wt-clean");
  writeFileSync(path.join(checkout, "scratch.txt"), "discard me\n");
  assert.equal(existsSync(checkout), true);
  assert.equal(
    git(approved, ["rev-parse", "--verify", "refs/axiom/wt/wt-clean/base"]),
    base,
  );

  flow.cleanup(undefined, "wt-clean");
  assert.equal(existsSync(checkout), false);
  assert.equal(existsSync(storage), false);
  assert.equal(
    spawnSync("git", [
      "-C",
      approved,
      "rev-parse",
      "--verify",
      "refs/axiom/wt/wt-clean/base",
    ]).status !== 0,
    true,
  );
  assert.equal(
    git(approved, ["worktree", "list", "--porcelain"]).includes(checkout),
    false,
  );
});

test("supports linked worktrees (.git pointer file) and shallow clones", (t) => {
  const { root, approved, base } = fixture(t);
  const linked = path.join(root, "linked-source");
  git(approved, ["worktree", "add", "-b", "linked", linked, "main"]);
  const linkedStorage = path.join(root, "storage-linked");
  const linkedFlow = new WorktreeGit(linked, linkedStorage);
  const { checkout: c1 } = linkedFlow.provisionDetached(base, "wt-linked");
  assert.equal(linkedFlow.verifyCheckout(c1, base), true);
  linkedFlow.cleanup(undefined, "wt-linked");

  const shallow = path.join(root, "shallow-source");
  git(root, ["clone", "--depth=1", `file://${approved}`, shallow]);
  const shallowBase = git(shallow, ["rev-parse", "HEAD"]);
  const shallowFlow = new WorktreeGit(
    shallow,
    path.join(root, "storage-shallow"),
  );
  const { checkout: c2 } = shallowFlow.provisionDetached(
    shallowBase,
    "wt-shallow",
  );
  assert.equal(shallowFlow.verifyCheckout(c2, shallowBase), true);
  shallowFlow.cleanup(undefined, "wt-shallow");
});

test("works with SHA-256 repositories and read-only files during cleanup", (t) => {
  const { base, flow } = fixture(t, "sha256");
  const { checkout } = flow.provisionDetached(base, "wt-sha256");
  const ro = path.join(checkout, "readonly.txt");
  writeFileSync(ro, "locked\n");
  chmodSync(ro, 0o444);
  assert.equal(flow.verifyCheckout(checkout, base), true);
  flow.cleanup(undefined, "wt-sha256");
  assert.equal(existsSync(checkout), false);
});

test("WorktreeGitJobs recovers cleanly when its idle worker exits before the next job", async (t) => {
  const { approved, storage, base, flow } = fixture(t);
  const { checkout } = flow.provisionDetached(base, "wt-worker");
  const jobs = new WorktreeGitJobs();

  const first = await jobs.run(
    approved,
    storage,
    "verifyCheckout",
    checkout,
    base,
  );
  assert.equal(first, true);

  const idleWorker = (
    jobs as unknown as { idle?: { terminate: () => Promise<number> } }
  ).idle;
  assert.ok(idleWorker, "expected idle worker to be parked after job");
  await idleWorker.terminate();
  await new Promise((resolve) => setTimeout(resolve, 20));

  const second = await jobs.run(
    approved,
    storage,
    "localCommitCount",
    checkout,
    base,
  );
  assert.equal(second, 0);

  const remaining = (
    jobs as unknown as { idle?: { terminate: () => Promise<number> } }
  ).idle;
  if (remaining) await remaining.terminate();
});
