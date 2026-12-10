import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  connectDockerPipe,
  DockerGuestTerminal,
} from "../src/docker/docker_terminal.ts";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  changesGitProtection,
  runsProgram,
  validateGitChange,
} from "@axiom/harness/tools";
import { prepareGitChange } from "../src/docker/git_change_host.ts";
import { ImageDraft } from "../src/terminal/image_input.ts";
import { FakeTerminal } from "./helpers.ts";
import {
  InteractiveTerminal,
  LiveOutput,
} from "../src/terminal/interactive_input.ts";

/** A connected repository and the mount table the Docker launcher would hold for it. */
function fixture(t: test.TestContext) {
  const base = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "axiom-git-change-")),
  );
  const root = path.join(base, "project");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", [
    "-C",
    root,
    "config",
    "remote.origin.url",
    "https://old.example/repo.git",
  ]);
  mkdirSync(path.join(root, "src"));
  const saved = process.env.HOME;
  process.env.HOME = path.join(base, "home");
  mkdirSync(process.env.HOME);
  t.after(() => {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    rmSync(base, { recursive: true, force: true });
  });
  const guest = "/workspace/0123456789abcdef01234567";
  return { base, root, guest, mounts: [[root, guest]] as const };
}

const request = (repository: string, fields: Record<string, string>) => ({
  repository,
  justification: "Needed for the task",
  ...fields,
});

test("bypass Docker pipe applies valid Git changes through the host and keeps mount and target checks", async (t) => {
  const { root, guest, mounts } = fixture(t);
  const input = new PassThrough();
  const output = new PassThrough();
  const client = new DockerGuestTerminal(input, output);
  const pipe = connectDockerPipe(
    output,
    input,
    { handle: async () => {}, close: () => {} },
    undefined,
    {
      directory: root,
      permission: "bypass-permissions",
      prepareGitChange: (change) =>
        prepareGitChange(change, mounts, "read-write"),
    },
  );
  t.after(() => {
    client.close();
    pipe.close();
    input.end();
    output.end();
  });
  const change = validateGitChange(
    request(guest, {
      action: "set_config",
      key: "user.name",
      value: "Fixture",
    }),
  );
  assert.equal(
    (await client.requestGitChange({ ...change, repository: "/outside" }))
      .applied,
    false,
  );
  assert.equal(
    (await client.requestGitChange({ ...change, key: "core.hooksPath" }))
      .applied,
    false,
  );
  const result = await client.requestGitChange(change);
  assert.equal(result.applied, true, result.message);
  assert.equal(
    execFileSync("git", ["-C", root, "config", "--local", "user.name"], {
      encoding: "utf8",
    }).trim(),
    "Fixture",
  );
});

test("requests are validated structurally, and keys that move hooks or configuration are recognized", () => {
  assert.throws(
    () =>
      validateGitChange({
        repository: "/w",
        action: "run",
        justification: "x",
      }),
    /Invalid action/,
  );
  assert.throws(
    () =>
      validateGitChange(
        request("/w", {
          action: "set_config",
          key: "core\u009bfsmonitor",
          value: "x",
        }),
      ),
    /Invalid configuration key/,
  );
  assert.throws(
    () =>
      validateGitChange(
        request("/w", {
          action: "set_config",
          key: "user.name",
          value: "a\nb",
        }),
      ),
    /one line/,
  );
  assert.throws(
    () =>
      validateGitChange(
        request("/w", {
          action: "write_hook",
          hook: "evil",
          content: "#!/bin/sh\n",
        }),
      ),
    /Unknown hook/,
  );
  assert.throws(
    () =>
      validateGitChange(
        request("/w", {
          action: "write_hook",
          hook: "pre-commit",
          content: "#!/bin/sh\n",
          key: "a.b",
        }),
      ),
    /no key/,
  );
  for (const key of [
    "core.hooksPath",
    "include.path",
    "includeIf.gitdir:~/x/.path",
    "core.worktree",
    "extensions.worktreeConfig",
  ]) {
    assert.equal(changesGitProtection(key), true, key);
  }
  assert.equal(changesGitProtection("remote.origin.url"), false);
  assert.equal(runsProgram("core.fsmonitor", "x"), true);
  assert.equal(runsProgram("filter.lfs.smudge", "x"), true);
  assert.equal(runsProgram("alias.st", "status"), false);
  assert.equal(runsProgram("alias.st", "!rm -rf ."), true);
  assert.equal(runsProgram("remote.origin.url", "https://x"), false);
});

test("an approved config change is applied on the host in place, and a stale request is not", (t) => {
  const { root, guest, mounts } = fixture(t);
  const config = path.join(root, ".git", "config");
  const inode = statSync(config).ino;
  const prepared = prepareGitChange(
    request(`${guest}/src`, {
      action: "set_config",
      key: "remote.origin.url",
      value: "https://new.example/repo.git",
    }),
    mounts,
    "read-write",
  );
  assert.equal(prepared.approval.title, "Set remote.origin.url");
  assert.deepEqual(prepared.approval.fields, [
    ["Repository", root],
    ["Current", "https://old.example/repo.git"],
    ["New value", "https://new.example/repo.git"],
  ]);
  assert.equal(prepared.approval.warning, undefined);
  assert.deepEqual(prepared.apply(), {
    applied: true,
    message: `Set remote.origin.url in ${guest}/src.`,
  });
  assert.equal(
    execFileSync("git", ["-C", root, "config", "--get", "remote.origin.url"], {
      encoding: "utf8",
    }).trim(),
    "https://new.example/repo.git",
  );
  assert.equal(
    statSync(config).ino,
    inode,
    "the file is rewritten in place for the container's bind mount",
  );

  const risky = prepareGitChange(
    request(guest, {
      action: "set_config",
      key: "core.fsmonitor",
      value: "touch /tmp/x",
    }),
    mounts,
    "read-write",
  );
  assert.match(risky.approval.warning ?? "", /run this value as a program/);
  execFileSync("git", ["-C", root, "config", "user.name", "Someone"]);
  assert.match(risky.apply().message, /changed after the request was shown/);
  assert.doesNotMatch(readFileSync(config, "utf8"), /fsmonitor/);
});

test("hooks are written as executable scripts and deleted only after approval data still matches", (t) => {
  const { root, guest, mounts } = fixture(t);
  const hook = path.join(root, ".git", "hooks", "pre-commit");
  const write = prepareGitChange(
    request(guest, {
      action: "write_hook",
      hook: "pre-commit",
      content: "#!/bin/sh\nnpm test\n",
    }),
    mounts,
    "read-write",
  );
  assert.equal(write.approval.title, "Write the pre-commit hook");
  assert.equal(write.approval.content, "#!/bin/sh\nnpm test\n");
  assert.match(
    write.approval.warning ?? "",
    /run this script as the pre-commit hook/,
  );
  assert.deepEqual(write.approval.fields.at(-1), [
    "Effect",
    "creates a new executable script",
  ]);
  assert.equal(write.apply().applied, true);
  assert.equal(readFileSync(hook, "utf8"), "#!/bin/sh\nnpm test\n");
  assert.equal(statSync(hook).mode & 0o777, 0o755);

  const remove = prepareGitChange(
    request(guest, { action: "delete_hook", hook: "pre-commit" }),
    mounts,
    "read-write",
  );
  assert.deepEqual(remove.approval.fields.at(-1), [
    "Effect",
    "removes the existing script (2 lines)",
  ]);
  assert.equal(remove.apply().applied, true);
  assert.equal(existsSync(hook), false);
  assert.throws(
    () =>
      prepareGitChange(
        request(guest, { action: "delete_hook", hook: "pre-commit" }),
        mounts,
        "read-write",
      ),
    /no pre-commit hook/,
  );
});

test("the host refuses paths outside its mounts, links that leave them, protection keys and read-only sessions", (t) => {
  const { base, root, guest, mounts } = fixture(t);
  const set = (repository: string, key = "user.name") =>
    request(repository, { action: "set_config", key, value: "x" });
  assert.throws(
    () => prepareGitChange(set("/etc"), mounts, "read-write"),
    /not inside a connected directory/,
  );
  assert.throws(
    () => prepareGitChange(set(`${guest}/../../etc`), mounts, "read-write"),
    /not inside a connected directory/,
  );
  const outside = path.join(base, "outside");
  execFileSync("git", ["init", "-q", outside]);
  symlinkSync(outside, path.join(root, "link"));
  assert.throws(
    () => prepareGitChange(set(`${guest}/link`), mounts, "read-write"),
    /leaves its connected directory/,
  );
  assert.throws(
    () => prepareGitChange(set(guest, "core.hooksPath"), mounts, "read-write"),
    /changes where Git reads hooks/,
  );
  assert.throws(
    () => prepareGitChange(set(guest), mounts, "read-only"),
    /read-only in this session/,
  );
  execFileSync("git", [
    "-C",
    root,
    "config",
    "core.hooksPath",
    path.join(base, "elsewhere"),
  ]);
  mkdirSync(path.join(base, "elsewhere"));
  assert.throws(
    () =>
      prepareGitChange(
        request(guest, {
          action: "write_hook",
          hook: "pre-push",
          content: "#!/bin/sh\n",
        }),
        mounts,
        "read-write",
      ),
    /outside the connected directories/,
  );
});

test("a submodule checkout's .git file leads to its Git directory inside the superproject", (t) => {
  const { root, guest, mounts } = fixture(t);
  const moduleDir = path.join(root, ".git", "modules", "lib");
  mkdirSync(path.join(moduleDir, "hooks"), { recursive: true });
  writeFileSync(path.join(moduleDir, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(path.join(moduleDir, "config"), "[core]\n\tbare = false\n");
  mkdirSync(path.join(root, "lib"));
  writeFileSync(
    path.join(root, "lib", ".git"),
    "gitdir: ../.git/modules/lib\n",
  );
  const prepared = prepareGitChange(
    request(`${guest}/lib`, {
      action: "set_config",
      key: "user.email",
      value: "a@example.com",
    }),
    mounts,
    "read-write",
  );
  assert.deepEqual(prepared.approval.fields[0], [
    "Repository",
    path.join(root, "lib"),
  ]);
  prepared.apply();
  assert.match(
    readFileSync(path.join(moduleDir, "config"), "utf8"),
    /email = a@example.com/,
  );
  assert.doesNotMatch(
    readFileSync(path.join(root, ".git", "config"), "utf8"),
    /a@example.com/,
  );
});

test("the approval panel shows the change, its warning and the script, and y approves it", async () => {
  const terminal = new FakeTerminal(70, 24);
  const input = new InteractiveTerminal(new LiveOutput(), {}, terminal);
  const waiting = input.read(new ImageDraft(), "", true);
  try {
    const approval = input.requestApproval({
      kind: "git_change",
      title: "Write the pre-push hook",
      fields: [
        ["Repository", "/host/project"],
        ["Effect", "creates a new executable script"],
      ],
      content: "#!/bin/sh\nnpm test\n",
      warning: "Git on the host will run this script as the pre-push hook.",
      justification: "Run tests before pushing",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const screen = (
      input as unknown as { tui: { getScreenLines(): string[] } }
    ).tui
      .getScreenLines()
      .map(stripTerminalSequences)
      .join("\n");
    assert.match(screen, /Git change approval/);
    assert.match(screen, /Change {5}Write the pre-push hook/);
    assert.match(screen, /Repository \/host\/project/);
    assert.match(screen, /Script {5}2 lines/);
    assert.match(
      screen,
      /! Git on the host will run this script as the pre-push hook\./,
    );
    assert.match(screen, /npm test/);
    assert.match(
      screen,
      /y apply this change · n\/Enter\/Esc deny · Ctrl\+C stops work/,
    );
    terminal.send("y");
    assert.equal(await approval, true);
  } finally {
    input.close();
    await waiting;
  }
});
