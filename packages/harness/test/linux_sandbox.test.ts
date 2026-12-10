import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createUniversalTools } from "../src/tools/index.ts";
import {
  getLinuxSandbox,
  linuxCommandArgs,
} from "../src/tools/command/linux_sandbox.ts";

test("Linux workspace mount permissions follow the session permission", (t) => {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-bwrap-mounts-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const scratch = path.join(root, "scratch");
  mkdirSync(workspace);
  mkdirSync(scratch);

  const command = ["/bin/bash", "-o", "pipefail", "-c", "(exit 7) | true"];
  for (const [permission, mount] of [
    ["read-only", "--ro-bind"],
    ["read-write", "--bind"],
  ] as const) {
    const args = linuxCommandArgs(
      { connectedDirs: [workspace], tempDir: scratch },
      workspace,
      command,
      permission,
    );
    assert.deepEqual(args.slice(-command.length - 1), ["--", ...command]);
    const workspaceIndex = args.indexOf(workspace);
    const scratchIndex = args.indexOf(scratch);
    assert.deepEqual(args.slice(workspaceIndex - 1, workspaceIndex + 2), [
      mount,
      workspace,
      workspace,
    ]);
    assert.deepEqual(args.slice(scratchIndex - 1, scratchIndex + 2), [
      "--bind",
      scratch,
      scratch,
    ]);
  }
});

test("Linux mounts selective Git protection after overlapping writable workspaces", (t) => {
  const root = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "axiom-bwrap-git-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const repo = path.join(workspace, "repo");
  const linked = path.join(workspace, "linked");
  const scratch = path.join(root, "scratch");
  mkdirSync(scratch);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "initial",
    "--allow-empty",
  ]);
  execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "linked", linked]);
  execFileSync("git", ["-C", repo, "config", "core.hooksPath", "tools/hooks"]);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "include.path",
    "../local.gitconfig",
  ]);

  const scope = { connectedDirs: [workspace, repo, linked], tempDir: scratch };
  const args = linuxCommandArgs(scope, repo, ["/bin/true"], "read-write");
  const mounts = (flag: string, destination: string) =>
    args.findIndex(
      (arg, i) =>
        arg === flag &&
        args[i + 1] === destination &&
        args[i + 2] === destination,
    );
  const git = path.join(repo, ".git");
  const worktree = path.join(git, "worktrees", "linked");
  const protectedPaths = [
    path.join(git, "config"),
    path.join(git, "hooks"),
    path.join(repo, "local.gitconfig"),
    path.join(repo, "tools", "hooks"),
    path.join(linked, "tools", "hooks"),
    path.join(linked, ".git"),
    path.join(worktree, "commondir"),
    path.join(worktree, "gitdir"),
  ];
  const lastWorkspace = Math.max(
    mounts("--bind", workspace),
    mounts("--bind", repo),
    mounts("--bind", linked),
  );
  for (const entry of protectedPaths)
    assert.ok(mounts("--ro-bind", entry) > lastWorkspace, entry);
  for (const entry of [git, worktree, path.join(repo, "tools")])
    assert.ok(mounts("--bind", entry) >= 0, entry);
  for (const entry of [
    git,
    path.join(git, "index"),
    path.join(git, "HEAD"),
    path.join(git, "refs"),
  ]) {
    assert.equal(mounts("--ro-bind", entry), -1, entry);
  }
  const readOnly = linuxCommandArgs(scope, repo, ["/bin/true"], "read-only");
  for (const entry of protectedPaths)
    assert.ok(!readOnly.includes(entry), entry);

  const scratchInsideWorkspace = path.join(workspace, "scratch");
  mkdirSync(scratchInsideWorkspace);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "core.hooksPath",
    "../scratch/hooks",
  ]);
  assert.throws(
    () =>
      linuxCommandArgs(
        { ...scope, tempDir: scratchInsideWorkspace },
        repo,
        ["/bin/true"],
        "read-write",
      ),
    /overlaps the writable scratch directory/,
  );
  assert.equal(existsSync(path.join(scratchInsideWorkspace, "hooks")), false);
});

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

test("Linux commands honor workspace write permission while host paths and sockets are isolated", async (t) => {
  if (!getLinuxSandbox())
    return t.skip("Linux Bubblewrap isolation is unavailable");
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-bwrap-"));
  const workspace = path.join(root, "workspace");
  const scratch = path.join(root, "scratch");
  const outside = path.join(root, "outside");
  const socket = path.join(scratch, "host.sock");
  const server = createServer();
  try {
    mkdirSync(workspace);
    mkdirSync(scratch);
    writeFileSync(path.join(workspace, "input"), "visible");
    writeFileSync(outside, "private");
    server.listen(socket);
    await once(server, "listening");
    const socketProbe = `const s = require('node:net').createConnection(process.argv[1]);
s.on('connect', () => process.exit(41));
s.on('error', (error) => process.exit(error.code === 'EPERM' ? 0 : 42));`;
    const workspaceOutput = path.join(workspace, "output");
    for (const permission of ["read-only", "read-write"] as const) {
      const tool = createUniversalTools({ permission }).find(
        ({ name }) => name === "exec_command",
      );
      assert.ok(tool);
      const ctx = { connectedDirs: [workspace], tempDir: scratch, turn: 1 };
      const failedPipeline = await tool.execute(
        { command: "(exit 7) | true" },
        ctx,
      );
      assert.equal(
        failedPipeline.isError,
        true,
        String(failedPipeline.content),
      );
      assert.equal(
        failedPipeline.meta?.exitCode,
        7,
        String(failedPipeline.content),
      );
      const result = await tool.execute(
        {
          command: [
            'test "$(cat input)" = visible || exit 43',
            `test ! -e ${shellQuote(outside)} || exit 44`,
            `${shellQuote(process.execPath)} -e ${shellQuote(socketProbe)} ${shellQuote(socket)} || exit $?`,
            `printf ok > "$TMPDIR/${permission}" || exit 45`,
            "printf ok > output",
          ].join("\n"),
        },
        ctx,
      );
      const writable = permission === "read-write";
      assert.equal(result.isError, !writable, String(result.content));
      assert.equal(readFileSync(path.join(scratch, permission), "utf8"), "ok");
      assert.equal(existsSync(workspaceOutput), writable);
      if (writable) assert.equal(readFileSync(workspaceOutput, "utf8"), "ok");
    }

    execFileSync("git", ["init", "-q", workspace]);
    const config = path.join(workspace, ".git", "config");
    const original = readFileSync(config, "utf8");
    const tool = createUniversalTools({ permission: "read-write" }).find(
      ({ name }) => name === "exec_command",
    );
    assert.ok(tool);
    const ctx = { connectedDirs: [workspace], tempDir: scratch, turn: 1 };
    for (const command of [
      "printf x >> .git/config",
      "printf x > .git/hooks/check",
      "mv .git saved-git",
    ]) {
      const result = await tool.execute({ command }, ctx);
      assert.equal(result.isError, true, command);
    }
    const git = await tool.execute(
      {
        command: [
          "git add input",
          "git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm initial",
          "git switch -qc feature",
          "git status --porcelain",
        ].join(" && "),
      },
      ctx,
    );
    assert.equal(git.isError, false, String(git.content));
    assert.equal(
      readFileSync(path.join(workspace, ".git", "HEAD"), "utf8"),
      "ref: refs/heads/feature\n",
    );
    assert.equal(readFileSync(config, "utf8"), original);
  } finally {
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
