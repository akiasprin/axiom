import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  containerGitConfig,
  guestPath,
  planGitProtection,
  projectedGitPointer,
} from "../src/docker/git_protection.ts";

/** A temporary HOME keeps the host's own global Git configuration out of the plan. */
function sandbox(t: test.TestContext) {
  const base = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "axiom-git-protect-")),
  );
  const home = path.join(base, "home");
  mkdirSync(home);
  const saved = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });
  return { base, home };
}

function gitInit(directory: string) {
  execFileSync("git", ["init", "-q", directory]);
}

test("a connected repository keeps hooks, config, hooks path and include files read-only and pins their directories", (t) => {
  const { base } = sandbox(t);
  const root = path.join(base, "repo");
  gitInit(root);
  rmSync(path.join(root, ".git", "hooks"), { recursive: true, force: true });
  execFileSync("git", ["-C", root, "config", "core.hooksPath", "tools/hooks"]);
  execFileSync("git", [
    "-C",
    root,
    "config",
    "include.path",
    "../local.gitconfig",
  ]);
  execFileSync("git", [
    "-C",
    root,
    "config",
    "include.path",
    path.join(base, "outside.gitconfig"),
    "--add",
  ]);

  const { plans, created } = planGitProtection([root]);
  const plan = plans.get(root)!;
  assert.deepEqual(plan.readOnly, [
    path.join(root, ".git", "config"),
    path.join(root, ".git", "hooks"),
    path.join(root, "local.gitconfig"),
    path.join(root, "tools", "hooks"),
  ]);
  assert.deepEqual(plan.pinned, [
    path.join(root, ".git"),
    path.join(root, "tools"),
  ]);
  // Missing paths are created so the container cannot create them with its own content.
  assert.deepEqual(created.sort(), [
    path.join(root, ".git", "hooks"),
    path.join(root, "local.gitconfig"),
    path.join(root, "tools", "hooks"),
  ]);
  assert.equal(readFileSync(path.join(root, "local.gitconfig"), "utf8"), "");
  assert.equal(
    existsSync(path.join(base, "outside.gitconfig")),
    false,
    "paths outside connected directories are left alone",
  );
});

test("nested repositories and submodule Git directories are pinned up to the connected root", (t) => {
  const { base } = sandbox(t);
  const root = path.join(base, "projects");
  const nested = path.join(root, "group", "app");
  gitInit(nested);
  const moduleDir = path.join(nested, ".git", "modules", "libs", "core");
  mkdirSync(path.join(moduleDir, "hooks"), { recursive: true });
  writeFileSync(path.join(moduleDir, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(
    path.join(moduleDir, "config"),
    "[core]\n\tworktree = ../../../../libs/core\n",
  );
  mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
  gitInit(path.join(root, "node_modules", "dep"));

  const plan = planGitProtection([root]).plans.get(root)!;
  assert.deepEqual(plan.readOnly, [
    path.join(nested, ".git", "config"),
    path.join(nested, ".git", "hooks"),
    path.join(moduleDir, "config"),
    path.join(moduleDir, "hooks"),
  ]);
  assert.deepEqual(plan.pinned, [
    path.join(root, "group"),
    nested,
    path.join(nested, ".git"),
    path.join(nested, ".git", "modules"),
    path.join(nested, ".git", "modules", "libs"),
    moduleDir,
  ]);
  assert.equal(
    guestPath(root, "/workspace/abc", path.join(nested, ".git", "hooks")),
    "/workspace/abc/group/app/.git/hooks",
  );
});

test("linked worktree pointers are protected in every mount, and guest copies follow the real Git directory", (t) => {
  const { base } = sandbox(t);
  const group = path.join(base, "projects");
  const repo = path.join(group, "repo");
  const linked = path.join(group, "linked");
  gitInit(repo);
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "initial",
    "--allow-empty",
  ]);
  execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "linked", linked]);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "extensions.worktreeConfig",
    "true",
  ]);
  execFileSync("git", [
    "-C",
    linked,
    "config",
    "--worktree",
    "core.hooksPath",
    "linked-hooks",
  ]);
  const dotGit = path.join(linked, ".git");
  const original = readFileSync(dotGit, "utf8");
  const metadata = path.join(repo, ".git", "worktrees", "linked");
  const common = path.join(metadata, "commondir");
  const mounts = new Map([
    [group, "/workspace/group"],
    [repo, "/workspace/repo"],
    [linked, "/axiom-connected/linked"],
  ]);
  const { plans: before } = planGitProtection([repo]);
  const { plans, pointers } = planGitProtection([...mounts.keys()]);

  assert.throws(
    () => planGitProtection([linked]),
    /outside the connected directories/,
  );
  assert.deepEqual(
    plans.get(repo),
    before.get(repo),
    "connecting an existing linked checkout can reuse the installed Git mounts",
  );
  assert.ok(plans.get(group)?.pinned.includes(linked));
  for (const host of [group, linked])
    assert.ok(plans.get(host)?.readOnly.includes(dotGit));
  for (const host of [group, repo]) {
    const plan = plans.get(host)!;
    for (const file of [
      common,
      path.join(metadata, "gitdir"),
      path.join(metadata, "config.worktree"),
      path.join(repo, ".git", "config"),
    ]) {
      assert.ok(plan.readOnly.includes(file), file);
    }
    assert.ok(plan.pinned.includes(metadata));
    assert.ok(!plan.readOnly.includes(path.join(metadata, "HEAD")));
    assert.ok(!plan.readOnly.includes(path.join(metadata, "index")));
  }
  assert.ok(
    plans.get(linked)?.readOnly.includes(path.join(linked, "linked-hooks")),
  );
  assert.equal(
    projectedGitPointer(dotGit, pointers.get(dotGit)!, group, mounts),
    "gitdir: /workspace/group/repo/.git/worktrees/linked\n",
  );
  const splitMounts = new Map([
    [repo, mounts.get(repo)!],
    [linked, mounts.get(linked)!],
  ]);
  assert.equal(
    projectedGitPointer(dotGit, pointers.get(dotGit)!, linked, splitMounts),
    "gitdir: /workspace/repo/.git/worktrees/linked\n",
  );
  assert.equal(
    projectedGitPointer(common, pointers.get(common)!, repo, mounts),
    undefined,
  );

  const checkout = path.join(base, "guest-checkout");
  const repoAlias = path.join(base, "guest-repo");
  mkdirSync(checkout);
  symlinkSync(repo, repoAlias);
  const relocated = new Map([
    [repo, repoAlias],
    [linked, checkout],
  ]);
  writeFileSync(
    path.join(checkout, ".git"),
    projectedGitPointer(dotGit, pointers.get(dotGit)!, linked, relocated)!,
  );
  execFileSync("git", ["-C", repo, "branch", "target"]);
  execFileSync("git", ["-C", checkout, "switch", "-q", "target"]);
  assert.equal(
    execFileSync("git", ["-C", linked, "branch", "--show-current"], {
      encoding: "utf8",
    }),
    "target\n",
  );
  assert.equal(readFileSync(dotGit, "utf8"), original);
});

test("a normal submodule keeps its relative pointer when mounted with the superproject", (t) => {
  const { base } = sandbox(t);
  const repo = path.join(base, "repo");
  const source = path.join(base, "source");
  const module = path.join(repo, "deps", "mod");
  gitInit(repo);
  gitInit(source);
  execFileSync("git", [
    "-C",
    source,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "initial",
    "--allow-empty",
  ]);
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    "-q",
    source,
    "deps/mod",
  ]);
  const mounts = new Map([
    [repo, "/workspace/repo"],
    [module, "/axiom-connected/module"],
  ]);
  const { plans, pointers } = planGitProtection([...mounts.keys()]);
  const dotGit = path.join(module, ".git");
  assert.ok(plans.get(repo)?.pinned.includes(module));
  assert.ok(plans.get(repo)?.readOnly.includes(dotGit));
  assert.ok(plans.get(module)?.readOnly.includes(dotGit));
  assert.ok(
    plans
      .get(repo)
      ?.readOnly.includes(
        path.join(repo, ".git", "modules", "deps", "mod", "config"),
      ),
  );
  assert.equal(
    projectedGitPointer(dotGit, pointers.get(dotGit)!, repo, mounts),
    undefined,
  );
  assert.equal(
    projectedGitPointer(dotGit, pointers.get(dotGit)!, module, mounts),
    "gitdir: /workspace/repo/.git/modules/deps/mod\n",
  );
});

test("a symbolic link in a protected path is refused, and global configuration inside a root is protected", (t) => {
  const { base, home } = sandbox(t);
  const root = path.join(base, "repo");
  gitInit(root);
  const shared = path.join(root, "shared-hooks");
  mkdirSync(shared);
  rmSync(path.join(root, ".git", "hooks"), { recursive: true, force: true });
  symlinkSync(shared, path.join(root, ".git", "hooks"));
  assert.throws(
    () => planGitProtection([root]),
    /Git hooks directory .* is a symbolic link/,
  );

  rmSync(path.join(root, ".git", "hooks"));
  writeFileSync(
    path.join(home, ".gitconfig"),
    "[core]\n\thooksPath = .githooks\n",
  );
  const plan = planGitProtection([root, home]);
  assert.deepEqual(plan.plans.get(home)!.readOnly, [
    path.join(home, ".gitconfig"),
  ]);
  // A relative global hooks path applies to every repository without its own setting.
  assert.ok(
    plan.plans.get(root)!.readOnly.includes(path.join(root, ".githooks")),
  );
});

test("planning refuses protection it cannot enforce", (t) => {
  const { base } = sandbox(t);
  const root = path.join(base, "repo");
  gitInit(root);
  assert.throws(
    () =>
      planGitProtection([root], {
        executable: path.join(base, "unavailable-git"),
      }),
    /Git configuration could not be read for sandbox protection/,
  );
  linkSync(path.join(root, ".git", "config"), path.join(root, "local-config"));
  assert.throws(
    () => planGitProtection([root]),
    /Git configuration .* is hard-linked/,
  );
});

test("the container Git configuration carries only identity and a safe-directory rule", (t) => {
  const { base } = sandbox(t);
  const root = path.join(base, "repo");
  gitInit(root);
  execFileSync("git", ["-C", root, "config", "user.name", "Ada Lovelace"]);
  execFileSync("git", ["-C", root, "config", "user.email", "ada@example.com"]);
  execFileSync("git", [
    "-C",
    root,
    "config",
    "core.fsmonitor",
    "touch /tmp/never",
  ]);
  const config = containerGitConfig(root);
  assert.match(config, /name = "Ada Lovelace"/);
  assert.match(config, /email = "ada@example.com"/);
  assert.match(config, /\[safe\]\n\tdirectory = \*/);
  assert.doesNotMatch(config, /fsmonitor/);
});
