import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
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
import { createExecCommandTool } from "../src/tools/command/exec_command.ts";
import {
  buildMacSandboxProfile,
  MACOS_SANDBOX_EXEC,
  resolveMacDeveloperDir,
  supportsSandboxedCommands,
} from "../src/tools/command/macos_sandbox.ts";

test("developer Git lookup prefers a configured installation, then the system selection and fallbacks", () => {
  const root = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "axiom-developer-dir-")),
  );
  try {
    const configuredApp = path.join(root, "Xcode Beta.app");
    const configured = path.join(configuredApp, "Contents", "Developer");
    const selected = path.join(root, "Xcode.app", "Contents", "Developer");
    const fallback = path.join(root, "CommandLineTools");
    for (const dir of [configured, selected, fallback]) {
      mkdirSync(path.join(dir, "usr", "bin"), { recursive: true });
      writeFileSync(
        path.join(dir, "usr", "bin", "git"),
        "#!/bin/sh\nexit 0\n",
        { mode: 0o755 },
      );
    }
    const invalid = path.join(root, "Invalid");
    mkdirSync(path.join(invalid, "usr", "bin"), { recursive: true });
    symlinkSync(
      path.join(fallback, "usr", "bin", "git"),
      path.join(invalid, "usr", "bin", "git"),
    );

    assert.equal(
      resolveMacDeveloperDir(configuredApp, () =>
        assert.fail("system lookup is unnecessary"),
      ),
      configured,
    );
    assert.equal(
      resolveMacDeveloperDir(invalid, () => selected, [fallback]),
      selected,
    );
    assert.equal(
      resolveMacDeveloperDir(invalid, () => undefined, [invalid, fallback]),
      fallback,
    );
    assert.equal(
      resolveMacDeveloperDir(invalid, () => undefined, [invalid]),
      undefined,
    );

    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    const profile = buildMacSandboxProfile(
      { connectedDirs: [workspace], tempDir: workspace },
      "read-write",
      configured,
    );
    const readRule = profile
      .split("\n")
      .find((line) => line.startsWith("(allow file-read* (subpath "));
    const writeRule = profile
      .split("\n")
      .find((line) => line.startsWith("(allow file-write* "));
    assert.ok(
      readRule?.includes(
        `(subpath ${JSON.stringify(path.join(configured, "usr"))})`,
      ),
    );
    assert.ok(!readRule?.includes(`(subpath ${JSON.stringify(configured)})`));
    assert.ok(writeRule && !writeRule.includes(configured));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox can read installed developer tools without granting writes", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "axiom-sandbox-profile-"));
  try {
    const profile = buildMacSandboxProfile(
      { connectedDirs: [tempDir], tempDir },
      "read-only",
    );
    const readRule = profile
      .split("\n")
      .find((line) => line.startsWith("(allow file-read* (subpath "));
    const writeRule = profile
      .split("\n")
      .find((line) => line.startsWith("(allow file-write* "));
    assert.ok(readRule);
    assert.ok(writeRule);
    for (const root of [
      "/Library/Developer/CommandLineTools",
      "/Applications/Xcode.app/Contents/Developer",
      "/opt/homebrew/bin",
      "/opt/homebrew/Cellar",
      "/opt/homebrew/opt",
      "/opt/homebrew/lib",
      "/opt/homebrew/share",
    ]) {
      if (!existsSync(root)) continue;
      assert.ok(
        readRule.includes(`(subpath ${JSON.stringify(root)})`),
        `${root} must be readable`,
      );
      assert.ok(
        !writeRule.includes(`(subpath ${JSON.stringify(root)})`),
        `${root} must remain read-only`,
      );
    }
    assert.ok(!readRule.includes('(subpath "/opt/homebrew/etc")'));
    assert.ok(!readRule.includes('(subpath "/opt/homebrew/var")'));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Node runtime reads are limited to the executable and adjacent libraries", async (t) => {
  const root = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "axiom-sandbox-node-")),
  );
  try {
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    const prefix = path.join(home, ".local");
    const bin = path.join(prefix, "bin");
    const node = path.join(bin, "node");
    const lib = path.join(prefix, "lib");
    const libexec = path.join(prefix, "libexec");
    const wrapperDir = path.join(home, "bin");
    for (const directory of [workspace, bin, lib, libexec, wrapperDir])
      mkdirSync(directory, { recursive: true });
    const installedNode = path.join(wrapperDir, "node");
    const nodeLink = path.join(wrapperDir, "node-link");
    symlinkSync(node, nodeLink);
    symlinkSync(root, path.join(home, "lib"));
    const libraryFile = path.join(lib, "fixture");
    const privateFile = path.join(home, "private.txt");
    const unrelatedBinary = path.join(bin, "other");
    for (const file of [
      node,
      installedNode,
      libraryFile,
      privateFile,
      unrelatedBinary,
    ])
      writeFileSync(file, "fixture\n");

    const scope = { connectedDirs: [workspace], tempDir: workspace };
    const profile = buildMacSandboxProfile(
      scope,
      "read-only",
      undefined,
      nodeLink,
    );
    const readRule = profile
      .split("\n")
      .find((line) => line.startsWith("(allow file-read* (subpath "));
    assert.ok(readRule);
    for (const executable of [node, nodeLink])
      assert.ok(readRule.includes(`(literal ${JSON.stringify(executable)})`));
    for (const directory of [lib, libexec])
      assert.ok(readRule.includes(`(subpath ${JSON.stringify(directory)})`));
    for (const directory of [prefix, home, bin, wrapperDir])
      assert.ok(!readRule.includes(`(subpath ${JSON.stringify(directory)})`));
    assert.ok(profile.includes(`(path-ancestors ${JSON.stringify(node)})`));
    assert.ok(profile.includes('(require-not (subpath "/usr/local"))'));
    assert.ok(
      profile.includes('(require-not (subpath "/System/Volumes/Data"))'),
    );

    const homeProfile = buildMacSandboxProfile(
      scope,
      "read-only",
      undefined,
      installedNode,
    );
    assert.ok(
      homeProfile.includes(`(literal ${JSON.stringify(installedNode)})`),
    );
    for (const directory of [home, root, path.join(home, "lib")]) {
      assert.ok(
        !homeProfile.includes(`(subpath ${JSON.stringify(directory)})`),
      );
    }

    await t.test(
      "Seatbelt enforces the runtime read boundaries",
      { skip: !supportsSandboxedCommands() },
      () => {
        for (const [file, allowed] of [
          [node, true],
          [libraryFile, true],
          [privateFile, false],
          [unrelatedBinary, false],
        ] as const) {
          const result = spawnSync(
            MACOS_SANDBOX_EXEC,
            ["-p", profile, "/bin/cat", file],
            { encoding: "utf8", timeout: 5_000 },
          );
          assert.ifError(result.error);
          assert.equal(
            result.status === 0,
            allowed,
            `${file}: ${result.stderr}`,
          );
        }
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt protects discovered Git paths under canonical and workspace alias spellings", (t) => {
  const root = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "axiom-sandbox-git-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace "[quoted]"');
  const repository = path.join(workspace, "nested");
  const metadata = path.join(repository, ".Git");
  const alias = path.join(root, "alias");
  const scratch = path.join(root, "scratch");
  mkdirSync(metadata, { recursive: true });
  mkdirSync(scratch);
  symlinkSync(workspace, alias);
  writeFileSync(
    path.join(metadata, "config"),
    "[core]\n\thooksPath = tools/hooks\n",
  );

  const profile = buildMacSandboxProfile(
    { connectedDirs: [alias], tempDir: scratch },
    "read-write",
  );
  const deny = profile
    .split("\n")
    .find((line) => line.startsWith("(deny file-write* "));
  const pin = profile
    .split("\n")
    .find((line) => line.startsWith("(deny file-write-unlink "));
  assert.ok(deny && pin);
  for (const mount of [workspace, alias]) {
    const repo = path.join(mount, "nested");
    const git = path.join(repo, ".Git");
    for (const protectedPath of [
      path.join(git, "config"),
      path.join(git, "hooks"),
      path.join(repo, "tools", "hooks"),
    ]) {
      assert.ok(deny.includes(`(literal ${JSON.stringify(protectedPath)})`));
      assert.ok(deny.includes(`(subpath ${JSON.stringify(protectedPath)})`));
    }
    for (const pinned of [mount, repo, git, path.join(repo, "tools")]) {
      assert.ok(pin.includes(`(literal ${JSON.stringify(pinned)})`));
    }
    assert.ok(!deny.includes(JSON.stringify(git)));
  }
});

test(
  "Seatbelt keeps Git configuration and hooks read-only while permitting commits and switching",
  { skip: !supportsSandboxedCommands() },
  async (t) => {
    const root = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), "axiom-sandbox-git-")),
    );
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspace = path.join(root, "workspace");
    const scratch = path.join(root, "scratch");
    mkdirSync(scratch);
    execFileSync("git", ["init", "-q", workspace]);
    const config = path.join(workspace, ".git", "config");
    const original = readFileSync(config, "utf8");
    const exec = createExecCommandTool("read-write");
    const ctx = { connectedDirs: [workspace], tempDir: scratch, turn: 1 };
    const denied = [
      "printf x >> .git/config",
      "printf x > .git/hooks/check",
      "mv .git saved-git",
    ];
    if (existsSync(path.join(workspace, ".GIT", "CONFIG")))
      denied.push("printf x >> .GIT/CONFIG");
    for (const command of denied) {
      const result = await exec.execute({ command, timeout_ms: 5_000 }, ctx);
      assert.equal(result.isError, true, command);
    }
    const git = await exec.execute(
      {
        command: [
          "printf ok > notes.txt",
          "git add notes.txt",
          "git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm initial",
          "git switch -qc feature",
          "git status --porcelain",
        ].join(" && "),
        timeout_ms: 10_000,
      },
      ctx,
    );
    assert.equal(git.isError, false, String(git.content));
    assert.equal(
      readFileSync(path.join(workspace, ".git", "HEAD"), "utf8"),
      "ref: refs/heads/feature\n",
    );
    assert.equal(readFileSync(config, "utf8"), original);
    assert.equal(readFileSync(path.join(workspace, "notes.txt"), "utf8"), "ok");
  },
);
