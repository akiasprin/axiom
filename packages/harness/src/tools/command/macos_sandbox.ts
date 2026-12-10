import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import type { FileAccessMode } from "@axiom/core";
import { planGitProtection } from "./git_protection.ts";
import {
  sandboxSessionDirs,
  gitProtectionRoots,
  type SandboxScope,
} from "./sandbox_scope.ts";

export const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec";

let sandboxAvailable: boolean | undefined;

export function supportsSandboxedCommands(): boolean {
  if (process.platform !== "darwin" || !existsSync(MACOS_SANDBOX_EXEC))
    return false;
  if (sandboxAvailable === undefined) {
    const probe = spawnSync(
      MACOS_SANDBOX_EXEC,
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      { stdio: "ignore", timeout: 1_000 },
    );
    sandboxAvailable = probe.status === 0;
  }
  return sandboxAvailable;
}

const defaultDeveloperDirs = [
  "/Library/Developer/CommandLineTools",
  "/Applications/Xcode.app/Contents/Developer",
];
let selectedDeveloperDir: string | null | undefined;

function systemDeveloperDir(): string | undefined {
  if (selectedDeveloperDir === undefined) {
    const result = spawnSync("/usr/bin/xcode-select", ["--print-path"], {
      encoding: "utf8",
      timeout: 1_000,
      maxBuffer: 4_096,
      env: { PATH: "/usr/bin:/bin" },
    });
    selectedDeveloperDir =
      result.status === 0 ? result.stdout.trim() || null : null;
  }
  return selectedDeveloperDir ?? undefined;
}

function installedDeveloperDir(
  candidate: string | undefined,
): string | undefined {
  if (!candidate || !path.isAbsolute(candidate)) return;
  const root =
    path.extname(candidate).toLowerCase() === ".app"
      ? path.join(candidate, "Contents", "Developer")
      : candidate;
  try {
    const dir = realpathSync.native(root);
    const tools = path.join(dir, "usr");
    const git = path.join(tools, "bin", "git");
    // The profile permits this tools subtree. Keep the executable inside that same subtree.
    if (realpathSync.native(tools) !== tools) return;
    const executable = realpathSync.native(git);
    if (
      !executable.startsWith(`${tools}${path.sep}`) ||
      executable === "/usr/bin/git" ||
      !statSync(executable).isFile()
    )
      return;
    accessSync(executable, constants.X_OK);
    return dir;
  } catch {
    return;
  }
}

export function resolveMacDeveloperDir(
  configured = process.env.DEVELOPER_DIR,
  getSelected = systemDeveloperDir,
  fallbacks: readonly string[] = defaultDeveloperDirs,
): string | undefined {
  const selected =
    installedDeveloperDir(configured) ?? installedDeveloperDir(getSelected());
  if (selected) return selected;
  for (const candidate of fallbacks) {
    const installed = installedDeveloperDir(candidate);
    if (installed) return installed;
  }
}

const systemReadPaths = [
  "/bin",
  "/sbin",
  "/etc",
  "/private/etc",
  "/private/var/db",
  "/private/var/select",
  "/Library/Apple",
  "/Library/Preferences",
  ...defaultDeveloperDirs,
  // Homebrew binaries such as rg link from bin into Cellar. Keep etc and var private.
  "/opt/homebrew/bin",
  "/opt/homebrew/Cellar",
  "/opt/homebrew/opt",
  "/opt/homebrew/lib",
  "/opt/homebrew/share",
];

function pathAliases(entry: string): string[] {
  return [
    ...new Set([
      path.resolve(entry),
      realpathSync(entry),
      realpathSync.native(entry),
    ]),
  ];
}

function gitProtectionRules(
  connectedDirs: readonly string[],
  scratch: string,
  developerDir?: string,
): string[] {
  const aliasesByRoot = new Map<string, Set<string>>();
  for (const entry of connectedDirs) {
    const root = realpathSync.native(entry);
    const aliases = aliasesByRoot.get(root) ?? new Set<string>();
    for (const alias of pathAliases(entry)) aliases.add(alias);
    aliasesByRoot.set(root, aliases);
  }
  const executable = developerDir
    ? path.join(developerDir, "usr", "bin", "git")
    : "/usr/bin/git";
  const { plans } = planGitProtection([...aliasesByRoot.keys()], {
    executable,
    scratch,
  });
  const readOnly = new Set<string>();
  const pinned = new Set<string>();
  for (const [root, plan] of plans) {
    for (const alias of aliasesByRoot.get(root)!) {
      for (const entry of plan.readOnly)
        readOnly.add(path.join(alias, path.relative(root, entry)));
      for (const entry of plan.pinned)
        pinned.add(path.join(alias, path.relative(root, entry)));
      if (plan.readOnly.length || plan.pinned.length) pinned.add(alias);
    }
  }
  const protectedPaths = [...readOnly].flatMap((entry) => {
    const literal = JSON.stringify(entry);
    return [`(literal ${literal})`, `(subpath ${literal})`];
  });
  // Pin the directory entry without denying writes to children such as index and refs.
  const protectedDirectories = [...pinned].map(
    (entry) => `(literal ${JSON.stringify(entry)})`,
  );
  return [
    ...(protectedPaths.length
      ? [`(deny file-write* ${protectedPaths.join(" ")})`]
      : []),
    ...(protectedDirectories.length
      ? [`(deny file-write-unlink ${protectedDirectories.join(" ")})`]
      : []),
  ];
}

function nodeLibraryRoots(node: string): string[] {
  const bin = path.dirname(node);
  const prefix =
    path.basename(bin).toLowerCase() === "bin" ? path.dirname(bin) : bin;
  if (prefix === "/") return [];
  return ["lib", "libexec"].flatMap((name) => {
    try {
      const directory = realpathSync.native(path.join(prefix, name));
      // A sibling symlink must not grant access to an unrelated tree.
      if (
        path.dirname(directory) === prefix &&
        path.basename(directory).toLowerCase() === name &&
        statSync(directory).isDirectory()
      )
        return [directory];
    } catch {
      // Installations need not have both library directories.
    }
    return [];
  });
}

/** Build a deny-by-default Seatbelt profile for one command and its child processes. */
export function buildMacSandboxProfile(
  ctx: SandboxScope,
  permission: FileAccessMode,
  developerDir?: string,
  nodeExecutable = process.execPath,
): string {
  // /tmp and /var are aliases of /private/tmp and /private/var on macOS.
  // Keep both spellings; Seatbelt evaluates the pathname used by the command.
  // The native realpath is the on-disk spelling Seatbelt sees when a root was typed in another case.
  const sessionDirs = sandboxSessionDirs(ctx, permission);
  const connected = [
    ...new Set([...ctx.connectedDirs.flatMap(pathAliases), ...sessionDirs]),
  ];
  const gitRoots = gitProtectionRoots(ctx, [
    ...ctx.connectedDirs,
    ...sessionDirs,
  ]);
  const tempDirs = pathAliases(ctx.tempDir);
  const node = realpathSync.native(nodeExecutable);
  const nodePaths = [...new Set([path.resolve(nodeExecutable), node])];
  const readRoots = [
    ...new Set([
      ...connected,
      ...tempDirs,
      ...nodeLibraryRoots(node),
      ...systemReadPaths.filter(existsSync).flatMap(pathAliases),
      ...(developerDir ? [path.join(developerDir, "usr")] : []),
    ]),
  ];
  const writeRoots = [
    ...new Set([
      ...(permission === "read-write" ? connected : []),
      ...tempDirs,
    ]),
  ];
  const subpaths = (roots: readonly string[]) =>
    roots.map((root) => `(subpath ${JSON.stringify(root)})`).join(" ");
  const nodeLiterals = nodePaths
    .map((entry) => `(literal ${JSON.stringify(entry)})`)
    .join(" ");
  const ancestors = [...readRoots, ...nodePaths]
    .map((entry) => `(path-ancestors ${JSON.stringify(entry)})`)
    .join(" ");

  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    "(allow sysctl-read)",
    '(allow file-read* (literal "/"))',
    // Keep user-installed files and the writable data volume out of the baseline system allowance.
    '(allow file-read* (require-all (subpath "/usr") (require-not (literal "/usr/local")) (require-not (subpath "/usr/local"))))',
    '(allow file-read* (require-all (subpath "/System") (require-not (literal "/System/Volumes/Data")) (require-not (subpath "/System/Volumes/Data"))))',
    `(allow file-read* ${subpaths(readRoots)} ${nodeLiterals})`,
    `(allow file-read-metadata ${ancestors})`,
    `(allow file-write* ${subpaths(writeRoots)})`,
    ...(permission === "read-only" ? ["(deny file-link)"] : []),
    // Apply Git denies after the writable workspace and scratch allowances.
    ...(permission === "read-write" && gitRoots.length
      ? gitProtectionRules(
          gitRoots,
          realpathSync.native(ctx.tempDir),
          developerDir,
        )
      : []),
    '(allow file-read* file-write* (literal "/dev/null"))',
    '(allow file-read* (literal "/dev/urandom") (literal "/dev/random") (subpath "/dev/fd"))',
    '(allow file-read-metadata (literal "/dev"))',
  ].join("\n");
}
