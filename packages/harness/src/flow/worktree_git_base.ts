import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";

export interface WorktreeRef {
  ref: string;
  commit: string;
  label: string;
}

export interface WorktreeChangedFile {
  path: string;
  kind: "created" | "modified" | "deleted";
  added: number | null;
  removed: number | null;
}

export interface WorktreeChanges {
  id: string;
  files: WorktreeChangedFile[];
  patch(
    index: number,
    maxChars: number,
  ): Promise<{ patch: string; truncated: boolean }>;
}

export interface WorktreeChangeRequest {
  repository: string;
  storageRoot: string;
  flowId: string;
  checkout: string;
  base: string;
}

export interface WorktreeProvisionResult {
  checkout: string;
  branch: string;
}

export interface WorktreeCheckoutStatus {
  branch?: string;
  head: string;
  localCommits: number;
  mergedIntoBase: boolean;
  unmergedCommits: number;
  dirty: boolean;
}

export type ObjectFormat = "sha1" | "sha256";

export const gitEnv = {
  PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_ATTR_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: devNull,
  GIT_NO_LAZY_FETCH: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_ALLOW_PROTOCOL: "",
  GIT_TERMINAL_PROMPT: "0",
};
export const safeSettings = [
  "-c",
  "advice.graftFileDeprecated=false",
  "-c",
  `core.hooksPath=${devNull}`,
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.attributesFile=${devNull}`,
  "-c",
  `core.excludesFile=${devNull}`,
  "-c",
  "core.quotePath=true",
  "-c",
  "core.sharedRepository=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "commit.gpgSign=false",
  "-c",
  "submodule.recurse=false",
];
export const maxOutput = 32 * 1024 * 1024;
export const branchPrefix = "refs/heads/";
export const autoBranchPrefix = "refs/heads/worktree/";
export const basePrefixes = [branchPrefix, "refs/remotes/", "refs/tags/"];
export const worktreeIncludeFile = ".worktreeinclude";
export const maxIncludeFileBytes = 1024 * 1024;
export const maxIncludeFiles = 10_000;
export const maxIncludeDirs = 128;
export const maxIncludeTotalBytes = 2 * 1024 * 1024 * 1024;

export interface GitOptions {
  cwd: string;
  gitDir?: string;
  workTree?: string;
  index?: string;
  input?: string | number;
  output?: number;
  allowedStatus?: number[];
}

/** Run only caller-supplied argv with a fixed executable search and no inherited Git settings. */
export function git(
  args: string[],
  options: GitOptions,
): { status: number; stdout: string } {
  const {
    cwd,
    gitDir,
    workTree,
    index,
    input,
    output,
    allowedStatus = [],
  } = options;
  const result = spawnSync(
    "git",
    [
      "--no-pager",
      ...safeSettings,
      ...(gitDir ? [`--git-dir=${gitDir}`] : []),
      ...(workTree ? [`--work-tree=${workTree}`] : []),
      ...args,
    ],
    {
      cwd,
      env: {
        ...gitEnv,
        ...(index ? { GIT_INDEX_FILE: index } : {}),
      },
      input: typeof input === "string" ? input : undefined,
      stdio: [
        typeof input === "number" ? input : "pipe",
        output ?? "pipe",
        "pipe",
      ],
      encoding: "utf8",
      maxBuffer: maxOutput,
      timeout: 300_000,
      killSignal: "SIGKILL",
    },
  );
  if (
    result.error ||
    result.status === null ||
    (result.status !== 0 && !allowedStatus.includes(result.status))
  ) {
    const detail = (
      result.stderr ||
      result.error?.message ||
      result.signal ||
      `exit ${result.status}`
    )
      .trim()
      .slice(0, 4000);
    throw new Error(`Worktree Flow Git ${args[0]} failed. ${detail}`);
  }
  return { status: result.status, stdout: result.stdout ?? "" };
}

export function entry(file: string) {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function requireDirectory(dir: string): void {
  if (!entry(dir)?.isDirectory() || realpathSync.native(dir) !== dir)
    throw new Error(`Worktree Flow requires a real directory at ${dir}.`);
}

/** Check every existing component before allowing Git to write beneath a metadata directory. */
export function safeMetadataPath(
  root: string,
  relative: string,
  kind: "file" | "directory",
): void {
  const parts = relative.split("/");
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const info = entry(current);
    if (!info) return;
    const wantDirectory = index < parts.length - 1 || kind === "directory";
    if (
      wantDirectory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1
    )
      throw new Error(
        `Unsafe Git metadata path ${current}. Use a real, unaliased ${wantDirectory ? "directory" : "file"}.`,
      );
  }
}

export function privateFile(file: string): string {
  const info = entry(file);
  if (!info?.isFile() || info.nlink !== 1 || info.size > 64 * 1024)
    throw new Error(`Invalid Worktree Flow metadata at ${file}.`);
  return readFileSync(file, "utf8");
}

export function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
}

export function physicalDestination(dir: string): string {
  if (entry(dir)) return realpathSync.native(dir);
  return path.join(physicalDestination(path.dirname(dir)), path.basename(dir));
}

export function key(parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** With renames disabled, Git emits one NUL-delimited raw pair and one numstat per path. */
export function parseChanges(output: string) {
  const records = output.split("\0");
  const entries: { status: string; path: string }[] = [];
  let i = 0;
  while (records[i]?.startsWith(":")) {
    const status = records[i++].slice(-1);
    const path = records[i++];
    if (!path || !["A", "D", "M", "T"].includes(status))
      throw new Error("Invalid Worktree Flow Git change record.");
    entries.push({ status, path });
  }
  const files = entries.map(({ status, path }): WorktreeChangedFile => {
    const stat = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(records[i++]);
    if (!stat || stat[3] !== path)
      throw new Error("Mismatched Worktree Flow Git change statistics.");
    return {
      path,
      kind:
        status === "A" ? "created" : status === "D" ? "deleted" : "modified",
      added: stat[1] === "-" ? null : Number(stat[1]),
      removed: stat[2] === "-" ? null : Number(stat[2]),
    };
  });
  if (i !== records.length - 1 || records[i] !== "")
    throw new Error("Unexpected Worktree Flow Git change records.");
  return { entries, files };
}

export const changeDiff = [
  "diff-tree",
  "-r",
  "--no-commit-id",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--no-color",
];

export function checkStorage(root: string, repositoryRoot: string): void {
  requireDirectory(root);
  if (
    privateFile(path.join(root, "repository")) !==
    JSON.stringify([repositoryRoot])
  )
    throw new Error(
      "Worktree Flow storage belongs to a different approved repository.",
    );
}

/** Slice to a UTF-16 length limit without leaving a dangling high surrogate. */
export function clipText(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\ud800-\udbff]$/, "");
}

/** Stop Git as soon as we know the preview is truncated. Decode across chunk boundaries. */
export function readPatch(
  repo: string,
  args: string[],
  maxChars: number,
  signal?: AbortSignal,
): ReturnType<WorktreeChanges["patch"]> {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1)
    throw new RangeError("Invalid patch preview limit.");
  return new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      ["--no-pager", ...safeSettings, `--git-dir=${repo}`, ...args],
      {
        cwd: repo,
        env: gitEnv,
        signal,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 300_000,
        killSignal: "SIGKILL",
      },
    );
    let patch = "";
    let truncated = false;
    let detail = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (truncated) return;
      const remaining = maxChars - patch.length;
      patch += chunk.slice(0, remaining);
      if (chunk.length > remaining) {
        truncated = true;
        patch = clipText(patch, maxChars);
        child.kill("SIGKILL");
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      detail += chunk.slice(0, 4000 - detail.length);
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0 || (truncated && signal === "SIGKILL"))
        resolve({ patch, truncated });
      else
        reject(
          new Error(
            `Worktree Flow Git diff-tree failed. ${detail.trim() || signal || `exit ${code}`}`,
          ),
        );
    });
  });
}

export function safeRelativePath(rel: string): boolean {
  return (
    Boolean(rel) &&
    !path.isAbsolute(rel) &&
    !rel
      .split("/")
      .some((seg) => !seg || seg === "." || seg === ".." || seg === ".git")
  );
}

/** Parse a Git `gitdir:` pointer file, rejecting control characters and invalid entries. */
export function parseGitPointer(dotGit: string): string {
  const raw = privateFile(dotGit).trim();
  const match = /^gitdir:\s*(.+)$/.exec(raw);
  if (!match?.[1] || /[\x00-\x1f\x7f]/.test(match[1]))
    throw new Error(`Invalid Git pointer file at ${dotGit}.`);
  return match[1].trim();
}

/** Resolve `.git` and optional `commondir` for a repository root or linked worktree. */
export function resolveGitDirs(
  repositoryRoot: string,
  options: { containWithin?: string } = {},
): { gitDir: string; commonDir: string } {
  const { containWithin } = options;
  requireDirectory(repositoryRoot);
  const dotGit = path.join(repositoryRoot, ".git");
  const info = entry(dotGit);
  let gitDir: string;
  if (info?.isDirectory()) {
    requireDirectory(dotGit);
    gitDir = dotGit;
  } else if (info?.isFile() && info.nlink === 1) {
    const pointer = parseGitPointer(dotGit);
    const target = path.resolve(repositoryRoot, pointer);
    if (containWithin && !contains(containWithin, target))
      throw new Error("Git metadata outside the approved repository.");
    if (!entry(target)?.isDirectory())
      throw new Error(
        `Git pointer file at ${dotGit} does not point to a valid directory.`,
      );
    gitDir = realpathSync.native(target);
    requireDirectory(gitDir);
    if (containWithin && !contains(containWithin, gitDir))
      throw new Error("Git metadata outside the approved repository.");
  } else {
    throw new Error(
      `Select a Git repository root with a valid .git directory or worktree pointer file at ${dotGit}.`,
    );
  }
  let commonDir = gitDir;
  const commonFile = path.join(gitDir, "commondir");
  if (entry(commonFile)) {
    const rel = privateFile(commonFile).trim();
    if (!rel || /[\x00-\x1f\x7f]/.test(rel))
      throw new Error(`Invalid Git commondir file at ${commonFile}.`);
    const resolvedCommon = path.resolve(gitDir, rel);
    if (containWithin && !contains(containWithin, resolvedCommon))
      throw new Error("Git commondir outside the approved repository.");
    if (!entry(resolvedCommon)?.isDirectory())
      throw new Error(
        `Git commondir at ${commonFile} does not point to a valid directory.`,
      );
    commonDir = realpathSync.native(resolvedCommon);
    requireDirectory(commonDir);
    if (containWithin && !contains(containWithin, commonDir))
      throw new Error("Git commondir outside the approved repository.");
  }
  return { gitDir, commonDir };
}

/** Verify required metadata directories and HEAD entry inside a Git directory. */
export function verifyGitDirLayout(gitDir: string, commonDir: string): void {
  requireDirectory(path.join(commonDir, "objects"));
  requireDirectory(path.join(commonDir, "objects", "pack"));
  safeMetadataPath(gitDir, "HEAD", "file");
}

/**
 * Validate a linked worktree's `.git` pointer, admin directory under `<commonDir>/worktrees`,
 * `gitdir` backlink, and `commondir` link. Supports optional container-to-host path mapping.
 */
export function resolveLinkedWorktreeAdmin(params: {
  checkout: string;
  commonDir: string;
  guestCheckout?: string;
  mapGuestToHost?: (guestPath: string) => string | undefined;
}): string {
  const { checkout, commonDir, guestCheckout, mapGuestToHost } = params;
  const dotGit = path.join(checkout, ".git");
  const pointer = parseGitPointer(dotGit);
  let admin: string;
  let guestAdmin: string | undefined;
  if (guestCheckout && mapGuestToHost) {
    guestAdmin = path.posix.resolve(guestCheckout, pointer);
    const mapped = mapGuestToHost(guestAdmin);
    if (!mapped)
      throw new Error(
        "Worktree Flow checkout Git admin directory is outside mapped mounts.",
      );
    requireDirectory(mapped);
    admin = mapped;
  } else {
    const target = path.resolve(checkout, pointer);
    if (!entry(target)?.isDirectory())
      throw new Error("Worktree Flow checkout Git admin directory is missing.");
    admin = realpathSync.native(target);
    requireDirectory(admin);
  }
  const worktreesRoot = path.join(commonDir, "worktrees");
  if (!contains(worktreesRoot, admin) || path.dirname(admin) !== worktreesRoot)
    throw new Error(
      "Worktree Flow checkout is not linked to the approved repository.",
    );
  const backlink = privateFile(path.join(admin, "gitdir")).trim();
  if (guestCheckout && guestAdmin) {
    if (
      path.posix.resolve(guestAdmin, backlink) !==
      path.posix.join(guestCheckout, ".git")
    )
      throw new Error(
        "Worktree Flow checkout Git pointers have changed. Restore its original metadata before continuing.",
      );
  } else {
    const resolvedBacklink = path.resolve(admin, backlink);
    if (
      resolvedBacklink !== dotGit &&
      (path.basename(resolvedBacklink) !== ".git" ||
        realpathSync.native(path.dirname(resolvedBacklink)) !== checkout)
    )
      throw new Error(
        "Worktree Flow checkout Git pointers have changed. Restore its original metadata before continuing.",
      );
  }
  const commonRel = privateFile(path.join(admin, "commondir")).trim();
  const resolvedCommon = path.resolve(admin, commonRel);
  if (
    !entry(resolvedCommon)?.isDirectory() ||
    realpathSync.native(resolvedCommon) !== commonDir
  )
    throw new Error(
      "Worktree Flow checkout commondir does not point to the approved repository.",
    );
  return admin;
}

export function isOidForFormat(
  value: unknown,
  format: ObjectFormat,
): value is string {
  return (
    typeof value === "string" &&
    value.length === (format === "sha1" ? 40 : 64) &&
    /^[a-f0-9]+$/.test(value)
  );
}

export function getGitObjectFormat(cwd: string, gitDir: string): ObjectFormat {
  const format = git(["rev-parse", "--show-object-format"], {
    cwd,
    gitDir,
  }).stdout.trim();
  if (format !== "sha1" && format !== "sha256")
    throw new Error(`Unsupported Worktree Flow Git object format ${format}.`);
  return format;
}

export function getGitObjectType(
  cwd: string,
  gitDir: string,
  oid: string,
  format: ObjectFormat,
): string | undefined {
  if (!isOidForFormat(oid, format))
    throw new Error("Worktree Flow requires a full hexadecimal Git object ID.");
  const result = git(["cat-file", "-t", oid], {
    cwd,
    gitDir,
    allowedStatus: [128],
  });
  return result.status === 0 ? result.stdout.trim() : undefined;
}
