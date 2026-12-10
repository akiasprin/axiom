import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  dockerDefaults,
  dockerWorkspaceAlias,
  sessionDefaults,
  tempDefaults,
} from "@axiom/settings";

test("Docker CLI maps both resume forms only for mounted storage and fingerprints connected Git roots", async (t) => {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "docker-flow-")),
  );
  const socket = createServer();
  t.after(async () => {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  const endpoint = path.join(root, "socket");
  socket.listen(endpoint);
  await once(socket, "listening");
  const storage = path.join(root, dockerDefaults.hostSessionsDir);
  const alias = path.join(root, "session alias");
  mkdirSync(storage, { recursive: true });
  symlinkSync(storage, alias);
  const repo = path.join(root, "primary");
  const linked = path.join(root, "linked");
  const env = {
    HOME: root,
    PATH: `${root}${path.delimiter}${process.env.PATH}`,
    GIT_CONFIG_NOSYSTEM: "1",
    DOCKER_HOST: `unix://${endpoint}`,
    AXIOM_API_KEY: "fixture",
    AXIOM_TEMP_PARENT_DIR: root,
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env });
  git("init", "--quiet", "--template=", "--initial-branch=main", repo);
  git(
    "-C",
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "base",
  );
  git("-C", repo, "worktree", "add", "--quiet", "-b", "linked", linked);

  // Run the real host CLI up to container creation, capturing Docker's argv verbatim.
  writeFileSync(
    path.join(root, "docker"),
    `#!/bin/sh
case "$3" in
  image) echo 'sha256:${"a".repeat(64)} ${dockerDefaults.terminal.protocolVersion} 1 1 1 1' ;;
  create) printf '%s\\0' "$@" > "$HOME/args"; echo '${"b".repeat(64)}' ;;
  start|rm) exit 0 ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const launch = (...args: string[]) => {
    execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        path.resolve(import.meta.dirname, "../src/cli.ts"),
        "--docker",
        "--connect",
        repo,
        "--connect",
        linked,
        ...args,
      ],
      { cwd: root, env, input: "", timeout: 15000, stdio: "pipe" },
    );
    return readFileSync(path.join(root, "args"), "utf8").split("\0");
  };
  const file = "session.jsonl";
  const args = launch("--resume", path.join(storage, file));
  assert.ok(args.includes(`--sessions-dir=${dockerDefaults.guestStateDir}`));
  assert.ok(args.includes(`--resume=${file}`));
  assert.ok(!args.some((arg) => arg.startsWith("AXIOM_DOCKER_GIT_")));
  const aliased = launch(
    "--sessions-dir",
    storage,
    `--resume=${path.join(alias, file)}`,
  );
  assert.ok(aliased.includes(`--resume=${file}`));
  const outside = path.join(root, file);
  assert.ok(launch("--resume", outside).includes(`--resume=${outside}`));
  const bypass = launch("--permission=bypass-permissions", "--no-docker-sudo");
  assert.deepEqual(
    bypass.filter((arg) => arg.startsWith("--permission=")),
    ["--permission=bypass-permissions"],
  );
  assert.ok(!bypass.includes("--read-only"));
  assert.ok(bypass.includes("--cap-drop"));

  const saved = {
    type: "session_header",
    version: sessionDefaults.version,
    id: "saved-id",
    modelId: "test",
    createdAt: new Date().toISOString(),
    permission: "bypass-permissions",
    tempDir: `${dockerDefaults.guestStateDir}/.scratch/${tempDefaults.prefix}Abc123`,
    connectedDirs: [repo, linked].map(
      (dir) =>
        `${dockerDefaults.guestWorkspaceRoot}/${dockerWorkspaceAlias(dir)}`,
    ),
  };
  writeFileSync(
    path.join(storage, "saved.jsonl"),
    `${JSON.stringify(saved)}\n`,
  );
  const resumed = launch("--resume", "saved.jsonl");
  assert.ok(resumed.includes("--permission=bypass-permissions"));
  assert.ok(resumed.includes("--resume=saved.jsonl"));
  assert.ok(resumed.includes("/usr/local/bin/axiom-sudo-entrypoint"));
  const resumedAlias = launch(
    "--sessions-dir",
    storage,
    `--resume=${path.join(alias, "saved.jsonl")}`,
  );
  assert.ok(resumedAlias.includes("--permission=bypass-permissions"));
  assert.ok(resumedAlias.includes("--resume=saved.jsonl"));
  const unrelated = launch("--resume", path.join(root, "saved.jsonl"));
  assert.ok(unrelated.includes("--permission=read-write"));
  assert.ok(unrelated.includes(`--resume=${path.join(root, "saved.jsonl")}`));
  // An explicit permission on resume starts the container with it; the guest records the change.
  const lowered = launch("--resume=saved-id", "--permission=read-only");
  assert.ok(lowered.includes("--permission=read-only"));
  assert.ok(lowered.includes("--resume=saved.jsonl"));
  assert.ok(!lowered.includes("/usr/local/bin/axiom-sudo-entrypoint"));
});
