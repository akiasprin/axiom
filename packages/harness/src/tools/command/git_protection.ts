/**
 * Plan the sandbox protections for existing Git repositories in writable directories.
 * Keep Git configuration, hooks, and worktree pointers read-only. Pin the directories leading
 * to those paths so they cannot be replaced. The index, objects, and refs stay writable.
 */
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { dockerDefaults } from "@axiom/settings";

export interface GitProtectionPlan {
  /** Host paths to make read-only in the sandbox. */
  readOnly: string[];
  /** Host directories whose entries must stay in place while their contents can change. */
  pinned: string[];
}

export interface GitDirectoryPointer {
  value: string;
  prefix: string;
  target: string;
  worktree?: { path: string; configured: string };
}

export interface GitProtectionResult {
  /** One plan per connected root, keyed by the root's host path. */
  plans: Map<string, GitProtectionPlan>;
  /** Paths created on the host so they could be protected. */
  created: string[];
  /** Pointers that may need a guest copy when the bind mounts relocate their target. */
  pointers: Map<string, GitDirectoryPointer>;
}

const skippedDirectories = new Set([
  "node_modules",
  "target",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  ".next",
]);
const maxProtectedMounts = dockerDefaults.git.maxProtectedMounts;

function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function lstatOrUndefined(target: string): Stats | undefined {
  try {
    return lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  return value.startsWith("~/")
    ? path.join(os.homedir(), value.slice(2))
    : value;
}

/** Read Git configuration without running repository hooks or fsmonitor. */
export function readGitConfig(
  args: readonly string[],
  options: { cwd?: string; executable?: string; required?: boolean } = {},
): string | undefined {
  try {
    return execFileSync(options.executable ?? "git", ["config", ...args], {
      cwd: options.cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: dockerDefaults.git.commandTimeoutMs,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    });
  } catch (error) {
    if (options.required && (error as { status?: number }).status !== 1) {
      throw new Error(
        "Git configuration could not be read for sandbox protection.",
        { cause: error },
      );
    }
    return undefined;
  }
}

type ReadConfig = (args: readonly string[]) => string | undefined;

function configEntries(
  readConfig: ReadConfig,
  scope: readonly string[],
): Array<{ origin: string; key: string; value: string }> {
  const output = readConfig([
    ...scope,
    "--includes",
    "--show-origin",
    "-z",
    "--get-regexp",
    "^(core\\.hookspath|include\\.path|includeif\\..+\\.path)$",
  ]);
  const entries: Array<{ origin: string; key: string; value: string }> = [];
  const fields = output?.split("\0") ?? [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const origin = fields[index]!;
    const [key, ...value] = fields[index + 1]!.split("\n");
    if (!origin.startsWith("file:") || !key) continue;
    entries.push({
      origin: path.resolve(origin.slice("file:".length)),
      key: key.toLowerCase(),
      value: value.join("\n"),
    });
  }
  return entries;
}

/** Every file the host's global configuration reads, including its include files. */
function globalConfigFiles(readConfig: ReadConfig): string[] {
  const fields =
    readConfig([
      "--global",
      "--includes",
      "--show-origin",
      "-z",
      "--list",
    ])?.split("\0") ?? [];
  const files = new Set<string>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    if (fields[index]!.startsWith("file:"))
      files.add(path.resolve(fields[index]!.slice("file:".length)));
  }
  return [...files];
}

/** Discover existing `.git` entries without following directory symlinks or scanning build trees. */
function findGitEntries(
  root: string,
  budget: { left: number },
  ignore: string | undefined,
): string[] {
  const found: string[] = [];
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    if (directory === ignore && directory !== root) continue;
    if (--budget.left < 0) {
      throw new Error(
        `Too many directories under ${root} to check for Git repositories. Connect a narrower directory.`,
      );
    }
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM" || code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      const child = path.join(directory, entry.name);
      const gitName = entry.name.toLowerCase() === ".git";
      if (gitName) found.push(child);
      else if (entry.isDirectory() && !skippedDirectories.has(entry.name))
        pending.push(child);
    }
  }
  return found;
}

/** Submodule Git directories under `.git/modules`, at any nesting depth. */
function moduleDirectories(gitDir: string): string[] {
  const found: string[] = [];
  const pending = [path.join(gitDir, "modules")];
  while (pending.length) {
    const directory = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((entry) => entry.name === "HEAD" && entry.isFile())) {
      found.push(directory);
      pending.push(path.join(directory, "modules"));
      continue;
    }
    for (const entry of entries)
      if (entry.isDirectory()) pending.push(path.join(directory, entry.name));
  }
  return found;
}

/**
 * Plan protection for every connected root (host real paths). Missing hooks directories, configured
 * hooks directories and include files inside a root are created so they can be mounted. Throws when a
 * path that must be protected is a symbolic link, since a command could replace the link itself.
 */
export function planGitProtection(
  roots: readonly string[],
  options: { executable?: string; scratch?: string } = {},
): GitProtectionResult {
  const plans = new Map(
    roots.map((root) => [
      root,
      { readOnly: new Set<string>(), pinned: new Set<string>() },
    ]),
  );
  const created: string[] = [];
  const pointers = new Map<string, GitDirectoryPointer>();
  const rootsOf = (target: string) =>
    roots.filter((root) => inside(root, target));
  const checkScratch = (target: string, label: string) => {
    if (
      options.scratch &&
      (inside(target, options.scratch) || inside(options.scratch, target))
    ) {
      throw new Error(
        `${label} ${target} overlaps the writable scratch directory.`,
      );
    }
  };

  const pinChain = (root: string, directory: string) => {
    for (
      let current = directory;
      current !== root && inside(root, current);
      current = path.dirname(current)
    ) {
      plans.get(root)!.pinned.add(current);
    }
  };

  /** Protect a path if a connected root contains it, creating it first when it is missing. */
  const protect = (
    target: string,
    kind: "directory" | "file",
    label: string,
  ) => {
    const resolved = path.resolve(target);
    const coveredRoots = rootsOf(resolved);
    const nestedRoot =
      kind === "directory"
        ? roots.find((root) => inside(resolved, root))
        : undefined;
    if (nestedRoot)
      throw new Error(
        `${label} ${resolved} contains the connected directory ${nestedRoot}. Connect a directory outside that protected path.`,
      );
    if (!coveredRoots.length) return;
    checkScratch(resolved, label);
    for (
      let parent = path.dirname(resolved);
      rootsOf(parent).some((root) => root !== parent);
      parent = path.dirname(parent)
    ) {
      if (lstatOrUndefined(parent)?.isSymbolicLink()) {
        throw new Error(
          `${label} ${resolved} is reached through a symbolic link, which the sandbox cannot protect.`,
        );
      }
    }
    const info = lstatOrUndefined(resolved);
    if (info?.isSymbolicLink()) {
      throw new Error(
        `${label} ${resolved} is a symbolic link, which the sandbox cannot protect. Replace it with a real ${kind}.`,
      );
    }
    if (!info) {
      mkdirSync(path.dirname(resolved), { recursive: true });
      if (kind === "directory") mkdirSync(resolved, { mode: 0o755 });
      else closeSync(openSync(resolved, "wx", 0o644));
      created.push(resolved);
    } else if (kind === "directory" ? !info.isDirectory() : !info.isFile()) {
      throw new Error(
        `${label} ${resolved} is not a regular ${kind}, so the sandbox cannot protect it.`,
      );
    } else if (kind === "file" && info.nlink !== 1) {
      throw new Error(
        `${label} ${resolved} is hard-linked, which the sandbox cannot protect.`,
      );
    }
    const canonical = realpathSync.native(resolved);
    if (kind === "directory" && roots.some((root) => inside(canonical, root))) {
      throw new Error(`${label} ${resolved} overlaps a connected directory.`);
    }
    checkScratch(canonical, label);
    for (const root of rootsOf(canonical)) {
      plans.get(root)!.readOnly.add(canonical);
      pinChain(root, path.dirname(canonical));
    }
  };

  const readPointer = (file: string, prefix: string) => {
    const info = lstatOrUndefined(file);
    if (
      !info?.isFile() ||
      info.nlink !== 1 ||
      info.size > dockerDefaults.git.maxPointerBytes
    ) {
      throw new Error(`Invalid Git directory pointer ${file}.`);
    }
    const contents = readFileSync(file, "utf8");
    const value = contents.slice(prefix.length).replace(/[\r\n]+$/, "");
    if (
      !contents.startsWith(prefix) ||
      !value ||
      /[\x00-\x1f\x7f]/.test(value)
    ) {
      throw new Error(`Invalid Git directory pointer ${file}.`);
    }
    return value;
  };

  const protectPointer = (file: string, prefix: string) => {
    const value = readPointer(file, prefix);
    const target = path.resolve(path.dirname(file), value);
    const canonical = lstatOrUndefined(target)?.isDirectory()
      ? realpathSync.native(target)
      : undefined;
    if (!canonical || canonical !== target) {
      throw new Error(
        `Git directory pointer ${file} must lead to a real directory: ${target}.`,
      );
    }
    if (!rootsOf(canonical).length) {
      throw new Error(
        `Git directory pointer ${file} leads outside the connected directories to ${canonical}. Connect a directory containing that Git metadata as well.`,
      );
    }
    if (prefix && !lstatOrUndefined(path.join(canonical, "HEAD"))) {
      throw new Error(
        `Git directory pointer ${file} leads to ${canonical}, which has no Git HEAD.`,
      );
    }
    protect(file, "file", "Git directory pointer");
    const pointer: GitDirectoryPointer = { value, prefix, target: canonical };
    pointers.set(realpathSync.native(file), pointer);
    return pointer;
  };

  const commonDirectory = (gitDir: string) => {
    for (const root of rootsOf(gitDir)) pinChain(root, gitDir);
    const file = path.join(gitDir, "commondir");
    return lstatOrUndefined(file) ? protectPointer(file, "").target : gitDir;
  };

  const budget = { left: dockerDefaults.git.maxScannedDirectories };
  const entries = new Set(
    roots.flatMap((root) => [
      ...(path.basename(root).toLowerCase() === ".git" ? [root] : []),
      ...findGitEntries(root, budget, options.scratch),
    ]),
  );
  const home = os.homedir();
  const globalFiles =
    process.env.GIT_CONFIG_GLOBAL !== undefined
      ? [process.env.GIT_CONFIG_GLOBAL]
      : [
          path.join(
            process.env.XDG_CONFIG_HOME || path.join(home, ".config"),
            "git",
            "config",
          ),
          path.join(home, ".gitconfig"),
        ];
  const readConfig: ReadConfig = (args) =>
    readGitConfig(args, { executable: options.executable, required: true });
  const hasGlobalConfig = globalFiles.some(existsSync);
  const globalEntries = hasGlobalConfig
    ? configEntries(readConfig, ["--global"])
    : [];
  const globalHooksPath = globalEntries
    .filter((entry) => entry.key === "core.hookspath")
    .at(-1)?.value;
  for (const file of hasGlobalConfig ? globalConfigFiles(readConfig) : []) {
    protect(file, "file", "Global Git configuration");
  }
  for (const entry of globalEntries) {
    if (entry.key !== "core.hookspath")
      protect(
        path.resolve(path.dirname(entry.origin), expandHome(entry.value)),
        "file",
        "Git include file",
      );
  }

  const protectWorktreeSettings = (
    gitDir: string,
    common: string,
    worktree: string | undefined,
  ) => {
    const config = path.join(common, "config");
    const local = path.join(gitDir, "config.worktree");
    const enabled =
      readConfig([
        "--file",
        config,
        "--includes",
        "--bool",
        "--get",
        "extensions.worktreeConfig",
      ])?.trim() === "true";
    if (enabled || lstatOrUndefined(local))
      protect(local, "file", "Git worktree configuration");
    const entries = [config, ...(enabled ? [local] : [])].flatMap((file) =>
      configEntries(readConfig, ["--file", file]),
    );
    for (const entry of entries) {
      if (entry.key !== "core.hookspath")
        protect(
          path.resolve(path.dirname(entry.origin), expandHome(entry.value)),
          "file",
          "Git include file",
        );
    }
    const hooksPath =
      entries.findLast((entry) => entry.key === "core.hookspath")?.value ??
      globalHooksPath;
    if (hooksPath) {
      const expanded = expandHome(hooksPath);
      if (path.isAbsolute(expanded))
        protect(expanded, "directory", "Configured Git hooks directory");
      else if (worktree)
        protect(
          path.resolve(worktree, expanded),
          "directory",
          "Configured Git hooks directory",
        );
    }
  };

  const inspected = new Set<string>();
  const configuredWorktree = (gitDir: string) =>
    readConfig([
      "--file",
      path.join(gitDir, "config"),
      "--includes",
      "--get",
      "core.worktree",
    ])?.replace(/\n$/, "");
  const protectGitDirectory = (gitDir: string, worktree?: string): string => {
    const common = commonDirectory(gitDir);
    for (const root of rootsOf(common)) pinChain(root, common);
    protect(path.join(common, "hooks"), "directory", "Git hooks directory");
    protect(path.join(common, "config"), "file", "Git configuration");
    protectWorktreeSettings(gitDir, common, worktree);
    if (inspected.has(common)) return common;
    inspected.add(common);

    const worktrees = path.join(common, "worktrees");
    const info = lstatOrUndefined(worktrees);
    if (info && !info.isDirectory())
      throw new Error(
        `Git worktree directory ${worktrees} must be a real directory.`,
      );
    for (const entry of info
      ? readdirSync(worktrees, { withFileTypes: true })
      : []) {
      const linked = path.join(worktrees, entry.name);
      if (entry.isSymbolicLink())
        throw new Error(
          `Git worktree directory ${linked} must be a real directory.`,
        );
      if (!entry.isDirectory()) continue;
      const backlink = path.join(linked, "gitdir");
      if (!lstatOrUndefined(backlink)) continue;
      protect(backlink, "file", "Git worktree backlink");
      const value = readPointer(backlink, "");
      protectWorktreeSettings(
        linked,
        commonDirectory(linked),
        path.dirname(path.resolve(linked, value)),
      );
    }
    for (const moduleDir of moduleDirectories(common)) {
      const recorded = configuredWorktree(moduleDir);
      protectGitDirectory(
        moduleDir,
        recorded ? path.resolve(moduleDir, recorded) : undefined,
      );
    }
    return common;
  };

  for (const entry of entries) {
    const worktree = path.dirname(entry);
    if (lstatOrUndefined(entry)?.isDirectory()) {
      protectGitDirectory(entry, worktree);
    } else {
      const pointer = protectPointer(entry, "gitdir: ");
      const common = protectGitDirectory(pointer.target, worktree);
      const configured =
        common === pointer.target ? configuredWorktree(common) : undefined;
      if (configured) pointer.worktree = { path: worktree, configured };
    }
  }

  const result = new Map<string, GitProtectionPlan>();
  let mounts = 0;
  for (const [root, plan] of plans) {
    const readOnly = [...plan.readOnly].sort();
    const pinned = [...plan.pinned]
      .filter(
        (directory) => !readOnly.some((entry) => inside(entry, directory)),
      )
      .sort();
    mounts += readOnly.length + pinned.length;
    result.set(root, { readOnly, pinned });
  }
  if (mounts > maxProtectedMounts) {
    throw new Error(
      `Protecting Git configuration needs ${mounts} mounts (limit ${maxProtectedMounts}). Connect a narrower directory.`,
    );
  }
  return { plans: result, created, pointers };
}
