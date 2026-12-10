import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { dockerDefaults, dockerWorkspaceAlias } from "@axiom/settings";
import { WorktreeGit } from "../src/flow/worktree_git.ts";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(tmpdir(), "flow-docker-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mounts: { guestWorkspaceRoot: string; guestStateDir: string } =
    dockerDefaults;
  t.mock.property(mounts, "guestWorkspaceRoot", path.join(root, "workspace"));
  t.mock.property(mounts, "guestStateDir", path.join(root, "state"));
  const alias = dockerWorkspaceAlias(root);
  t.mock.property(process, "env", {
    ...process.env,
    AXIOM_VIRTUALIZED: "1",
  });
  const repo = path.join(mounts.guestWorkspaceRoot, alias);
  const storage = path.join(mounts.guestStateDir, "instance");
  const record = path.join(storage, "repository");
  const gitDir = path.join(repo, ".git");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
      },
    }).trim();
  git("init", "--quiet", "--template=", "--initial-branch=main");
  git("commit", "--quiet", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");

  // Simulate guest device and inode drift across container/VM restarts.
  const stat = fs.lstatSync;
  let devDrift = 0n;
  let inoDrift = 0n;
  const mock = t.mock.method(
    fs,
    "lstatSync",
    (...args: Parameters<typeof stat>) => {
      const info = stat(...args);
      if (
        args[0] === gitDir &&
        info &&
        typeof info.dev === "bigint" &&
        typeof info.ino === "bigint"
      ) {
        info.dev += devDrift;
        info.ino += inoDrift;
      }
      return info;
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return {
    root,
    repo,
    storage,
    record,
    gitDir,
    base,
    remount: () => {
      devDrift++;
      inoDrift++;
    },
  };
}

test("reopening survives device and inode drift across launches while checking the live mount strictly", (t) => {
  const { repo, storage, record, base, remount } = fixture(t);
  const running = new WorktreeGit(repo, storage);
  const { checkout } = running.provisionDetached(base, "docker-wt");
  const original = JSON.stringify([repo]);
  assert.equal(fs.readFileSync(record, "utf8"), original);
  remount();
  assert.throws(() => running.currentBranch(), /Git directory changed/);
  const resumed = new WorktreeGit(repo, storage, "open");
  assert.equal(resumed.currentBranch(), "refs/heads/main");
  assert.equal(resumed.verifyCheckout(checkout, base), true);
  assert.equal(fs.readFileSync(record, "utf8"), original);
  fs.unlinkSync(record);
  assert.throws(
    () => new WorktreeGit(repo, storage, "open"),
    /Invalid Worktree Flow metadata/,
  );
  assert.equal(fs.existsSync(record), false);
});

test("reopening rejects another repository or a replaced unlinked repository", (t) => {
  const { root, repo, storage, record, gitDir, base } = fixture(t);
  const running = new WorktreeGit(repo, storage);
  const { checkout } = running.provisionDetached(base, "docker-wt");
  const other = path.join(root, "other");
  fs.mkdirSync(other, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--template=", "-b", "main", other]);
  assert.throws(
    () => new WorktreeGit(other, storage, "open"),
    /different approved repository/,
  );
  assert.throws(() => new WorktreeGit(other, storage), /EEXIST/);
  fs.writeFileSync(record, JSON.stringify([other]));
  assert.throws(
    () => new WorktreeGit(repo, storage, "open"),
    /different approved repository/,
  );
  fs.writeFileSync(record, JSON.stringify([repo]));

  // Replacing .git with a fresh unrelated repo fails checkout verification even at the same path.
  fs.rmSync(gitDir, { recursive: true, force: true });
  execFileSync("git", ["init", "--quiet", "--template=", "-b", "main", repo]);
  assert.throws(() => running.currentBranch(), /Git directory changed/);
  const reopened = new WorktreeGit(repo, storage, "open");
  assert.equal(reopened.verifyCheckout(checkout, base), false);

  // Malformed or legacy records are rejected cleanly.
  for (const invalid of [
    JSON.stringify([repo, "docker-v1", "a".repeat(64), "5"]),
    JSON.stringify([repo, "16777229", "16122571"]),
    JSON.stringify([repo, "corrupted"]),
  ]) {
    fs.writeFileSync(record, invalid);
    assert.throws(
      () => new WorktreeGit(repo, storage, "open"),
      /different approved repository/,
    );
  }
});
