import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { FileAccessMode } from "@axiom/core";
import { isGitMetadataPath } from "../files/fs_utils.ts";
import { planGitProtection } from "./git_protection.ts";
import {
  sandboxSessionDirs,
  gitProtectionRoots,
  type SandboxScope,
} from "./sandbox_scope.ts";

const bwrapPaths = ["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/bin/bwrap"];
const isolationArgs = [
  "--unshare-all",
  "--unshare-user",
  "--disable-userns",
  "--new-session",
  "--die-with-parent",
  "--cap-drop",
  "ALL",
];
const runtimePaths = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/localtime",
  "/etc/passwd",
  "/etc/group",
  "/etc/nsswitch.conf",
];

// A separate network namespace still allows pathname Unix sockets on shared mounts.
// Block socket creation and io_uring for the child. Keep socketpair for local IPC.
function socketFilter(arch: string): Buffer | undefined {
  const architecture =
    arch === "x64"
      ? { audit: 0xc000003e, socket: 41 }
      : arch === "arm64"
        ? { audit: 0xc00000b7, socket: 198 }
        : undefined;
  if (!architecture) return undefined;
  const loadWord = 0x20;
  const jumpEqual = 0x15;
  const jumpGreaterOrEqual = 0x35;
  const ret = 0x06;
  const killProcess = 0x80000000;
  const permissionDenied = 0x00050001;
  const allow = 0x7fff0000;
  const instructions = [
    [loadWord, 0, 0, 4], // seccomp_data.arch
    [jumpEqual, 1, 0, architecture.audit],
    [ret, 0, 0, killProcess],
    [loadWord, 0, 0, 0], // seccomp_data.nr
    // x32 uses the x86-64 audit architecture with a different syscall number bit.
    ...(arch === "x64"
      ? [
          [jumpGreaterOrEqual, 0, 1, 0x40000000],
          [ret, 0, 0, killProcess],
        ]
      : []),
    ...[architecture.socket, 425, 426, 427].flatMap((syscall) => [
      [jumpEqual, 0, 1, syscall],
      [ret, 0, 0, permissionDenied],
    ]),
    [ret, 0, 0, allow],
  ];
  const filter = Buffer.alloc(instructions.length * 8);
  for (const [index, [code, yes, no, value]] of instructions.entries()) {
    const offset = index * 8;
    filter.writeUInt16LE(code!, offset);
    filter.writeUInt8(yes!, offset + 2);
    filter.writeUInt8(no!, offset + 3);
    filter.writeUInt32LE(value!, offset + 4);
  }
  return filter;
}

interface LinuxSandbox {
  executable: string;
  filter: Buffer;
}
let sandbox: LinuxSandbox | null | undefined;

function runtimeMounts(): SandboxMount[] {
  return runtimePaths
    .filter(existsSync)
    .map((entry) => bindMount(entry, entry, false));
}

export function getLinuxSandbox(): LinuxSandbox | null {
  if (process.platform !== "linux") return null;
  if (sandbox !== undefined) return sandbox;
  const executable = bwrapPaths.find(existsSync);
  const filter = socketFilter(process.arch);
  sandbox = null;
  if (!executable || !filter) return sandbox;
  const probe = spawnSync(
    executable,
    [
      ...isolationArgs,
      ...runtimeMounts().flatMap((mount) => mount.args),
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--seccomp",
      "0",
      "--",
      "/bin/bash",
      "-c",
      ":",
    ],
    {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
      input: filter,
      timeout: 2_000,
    },
  );
  if (probe.status === 0) sandbox = { executable, filter };
  return sandbox;
}

interface SandboxMount {
  destination: string;
  args: string[];
  writableHost?: boolean;
}

function bindMount(
  source: string,
  destination: string,
  writableHost: boolean,
): SandboxMount {
  return {
    destination,
    args: [writableHost ? "--bind" : "--ro-bind", source, destination],
    writableHost,
  };
}

function covers(directory: string, entry: string): boolean {
  return (
    entry === directory ||
    entry.startsWith(`${directory === "/" ? "" : directory}/`)
  );
}

export function linuxCommandArgs(
  scope: SandboxScope,
  cwd: string,
  command: readonly string[],
  permission: FileAccessMode,
): string[] {
  const roots = [
    ...new Set([
      ...scope.connectedDirs.map((directory) => realpathSync.native(directory)),
      ...sandboxSessionDirs(scope, permission),
    ]),
  ].sort((a, b) => a.length - b.length);
  const scratch = realpathSync.native(scope.tempDir);
  if (scratch === "/" || roots.some((root) => covers(scratch, root))) {
    throw new Error(
      "The writable scratch directory must not contain a connected directory.",
    );
  }
  if (isGitMetadataPath(scratch))
    throw new Error(
      "The writable scratch directory must be outside Git metadata.",
    );
  const node = realpathSync(process.execPath);
  const writable = permission === "read-write";
  const bindWorkspace = (root: string) => bindMount(root, root, writable);
  const mounts: SandboxMount[] = [
    // Mount broader explicit roots first, then build the isolated runtime view.
    ...roots.filter((root) => root === "/").map(bindWorkspace),
    ...runtimeMounts(),
    ...(node.startsWith("/usr/") ? [] : [bindMount(node, node, false)]),
    { destination: "/tmp", args: ["--tmpfs", "/tmp"] },
    ...roots.filter((root) => root !== "/").map(bindWorkspace),
    { destination: "/proc", args: ["--proc", "/proc"] },
    { destination: "/dev", args: ["--dev", "/dev"] },
    ...[...new Set([scratch, path.resolve(scope.tempDir)])].map((destination) =>
      bindMount(scratch, destination, true),
    ),
  ];

  const gitRoots = gitProtectionRoots(scope, roots);
  const protection =
    writable && gitRoots.length
      ? [
          ...planGitProtection(gitRoots, {
            executable: "/usr/bin/git",
            scratch,
          }).plans.values(),
        ]
      : [];
  const pinned = [...new Set(protection.flatMap((plan) => plan.pinned))].sort(
    (a, b) => a.length - b.length,
  );
  const readOnly = [
    ...new Set(protection.flatMap((plan) => plan.readOnly)),
  ].sort((a, b) => a.length - b.length);
  const effectiveMount = (entry: string) =>
    mounts.findLast((mount) => covers(mount.destination, entry));
  const pinsByMount = new Map<SandboxMount, string[]>();
  for (const directory of pinned) {
    const mount = effectiveMount(directory);
    if (!mount?.writableHost || mount.destination === directory) continue;
    const pins = pinsByMount.get(mount) ?? [];
    pins.push(directory);
    pinsByMount.set(mount, pins);
  }

  return [
    ...isolationArgs,
    // A pin belongs with its writable mount so it cannot hide a subsequent runtime or scratch mount.
    ...mounts.flatMap((mount) => [
      ...mount.args,
      ...(pinsByMount.get(mount) ?? []).flatMap(
        (directory) => bindMount(directory, directory, true).args,
      ),
    ]),
    // Put read-only paths last so overlapping workspace mounts cannot reopen them.
    ...readOnly
      .filter((entry) => effectiveMount(entry)?.writableHost)
      .flatMap((entry) => bindMount(entry, entry, false).args),
    "--chdir",
    cwd,
    "--seccomp",
    "3",
    "--",
    ...command,
  ];
}
