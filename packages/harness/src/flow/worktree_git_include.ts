import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import {
  contains,
  entry,
  git,
  maxIncludeDirs,
  maxIncludeFileBytes,
  maxIncludeFiles,
  maxIncludeTotalBytes,
  worktreeIncludeFile,
} from "./worktree_git_base.ts";

/** Copy gitignored files and directories (via CoW clone when available) matched by .worktreeinclude into a fresh checkout. */
export function copyWorktreeIncludes(params: {
  repositoryRoot: string;
  checkout: string;
  checkoutAdmin: string;
  originalWorkTree: (
    args: string[],
    allowedStatus?: number[],
  ) => { status: number; stdout: string };
}): void {
  const { repositoryRoot, checkout, checkoutAdmin, originalWorkTree } = params;
  const includePath = path.join(repositoryRoot, worktreeIncludeFile);
  const includeInfo = entry(includePath);
  if (
    !includeInfo?.isFile() ||
    includeInfo.nlink !== 1 ||
    includeInfo.size === 0 ||
    includeInfo.size > maxIncludeFileBytes
  )
    return;
  const matched = originalWorkTree([
    "ls-files",
    "--others",
    "--ignored",
    "--directory",
    `--exclude-from=${includePath}`,
    "-z",
  ])
    .stdout.split("\0")
    .filter(Boolean);
  if (matched.length === 0) return;
  const ignored = git(["check-ignore", "-z", "--stdin"], {
    cwd: checkout,
    gitDir: checkoutAdmin,
    workTree: checkout,
    input: `${matched.join("\0")}\0`,
    allowedStatus: [1],
  })
    .stdout.split("\0")
    .filter(Boolean);
  let copiedFiles = 0;
  let copiedBytes = 0;
  let copiedDirs = 0;
  for (const rawRel of ignored) {
    const rel = rawRel.endsWith("/") ? rawRel.slice(0, -1) : rawRel;
    if (
      !rel ||
      path.isAbsolute(rel) ||
      rel
        .split("/")
        .some((seg) => !seg || seg === "." || seg === ".." || seg === ".git")
    )
      continue;
    const src = path.join(repositoryRoot, rel);
    const srcInfo = entry(src);
    if (!srcInfo) continue;
    if (srcInfo.isDirectory()) {
      if (copiedDirs >= maxIncludeDirs) continue;
      let realSrc: string;
      try {
        realSrc = realpathSync.native(src);
      } catch {
        continue;
      }
      if (!contains(repositoryRoot, realSrc)) continue;
      const dest = path.join(checkout, rel);
      if (entry(dest)) continue;
      const destDir = path.dirname(dest);
      mkdirSync(destDir, { recursive: true });
      if (!contains(checkout, realpathSync.native(destDir))) continue;
      cloneIncludeDirectory(realSrc, dest);
      copiedDirs++;
      continue;
    }
    if (!srcInfo.isFile()) continue;
    if (copiedFiles >= maxIncludeFiles) continue;
    if (copiedBytes + srcInfo.size > maxIncludeTotalBytes) continue;
    let realSrc: string;
    try {
      realSrc = realpathSync.native(src);
    } catch {
      continue;
    }
    if (!contains(repositoryRoot, realSrc)) continue;
    const dest = path.join(checkout, rel);
    if (entry(dest)) continue;
    const destDir = path.dirname(dest);
    mkdirSync(destDir, { recursive: true });
    if (!contains(checkout, realpathSync.native(destDir))) continue;
    copyFileSync(realSrc, dest);
    copiedFiles++;
    copiedBytes += srcInfo.size;
  }
}

function cloneIncludeDirectory(realSrc: string, dest: string): void {
  const cow =
    process.platform === "darwin"
      ? spawnSync("/bin/cp", ["-cR", realSrc, dest], {
          stdio: "ignore",
          timeout: 300_000,
        })
      : process.platform === "linux"
        ? spawnSync("cp", ["--reflink=auto", "-a", realSrc, dest], {
            stdio: "ignore",
            timeout: 300_000,
          })
        : undefined;
  if (cow && !cow.error && cow.status === 0) return;
  rmSync(dest, { recursive: true, force: true });
  cpSync(realSrc, dest, { recursive: true, verbatimSymlinks: true });
}
