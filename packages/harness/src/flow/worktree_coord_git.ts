import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  branchPrefix,
  entry,
  getGitObjectFormat,
  git,
  isOidForFormat,
  resolveGitDirs,
  resolveLinkedWorktreeAdmin,
  verifyGitDirLayout,
  type GitOptions,
  type ObjectFormat,
} from "./worktree_git_base.ts";

export const axiomWorktreeRefPrefix = "refs/axiom/wt/";
export const axiomUndoRefPrefix = "refs/axiom/undo/";

export interface MergeTreeOutcome {
  status: "clean" | "conflict";
  tree: string;
  conflictFiles: string[];
  messages: string[];
}

export interface MainCoordinationPreview {
  targetRef: string;
  baseCommit: string;
  mainHead: string;
  behindMain: number;
  aheadOfBase: number;
  mergeStatus: "up_to_date" | "clean" | "conflict";
  mergedTree?: string;
  conflictFiles: string[];
  conflictMessages: string[];
  /** Relative paths of uncommitted edits in main ONLY (never file contents). */
  mainDirtyPaths: string[];
  /** Relative paths modified in the worktree relative to baseCommit. */
  wtTouchedPaths: string[];
  dirtyOverlap: string[];
}

export type SyncWorktreeResult =
  | {
      status: "up_to_date";
      mainHead: string;
      baseCommit: string;
    }
  | {
      status: "synced";
      prevBase: string;
      newBase: string;
      newHead: string;
      undoRef: string;
      updatedPaths: string[];
      commitsReplayed: number;
    }
  | {
      status: "conflict";
      mainHead: string;
      conflictFiles: string[];
      conflictMessages: string[];
      mainLog: string[];
    };

export interface PackagedCommitResult {
  commit: string;
  baseCommit: string;
  changedPaths: string[];
  ref: string;
}

export type IntegrateMainResult =
  | {
      ok: true;
      alreadyIntegrated?: boolean;
      targetRef: string;
      prevHead: string;
      mainCommit: string;
      workingTreeUpdated: boolean;
      changedPaths: string[];
      undoRef?: string;
    }
  | {
      ok: false;
      reason: "conflict" | "main_dirty_overlap" | "invalid_commit" | "locked";
      message: string;
      conflictFiles?: string[];
      conflictMessages?: string[];
      overlappingPaths?: string[];
    };

function repoContext(repositoryRoot: string): {
  root: string;
  gitDir: string;
  commonDir: string;
  format: ObjectFormat;
} {
  const root = realpathSync.native(repositoryRoot);
  const { gitDir, commonDir } = resolveGitDirs(root);
  verifyGitDirLayout(gitDir, commonDir);
  const format = getGitObjectFormat(root, gitDir);
  return { root, gitDir, commonDir, format };
}

function safeRefSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64);
  if (!cleaned || cleaned.startsWith(".") || cleaned.includes(".."))
    throw new Error(`Invalid worktree ref identifier: ${raw}`);
  return cleaned;
}

function parsePorcelainPaths(stdout: string): string[] {
  const records = stdout.split("\0");
  const paths: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || rec.length < 4) continue;
    const x = rec[0];
    const y = rec[1];
    const file = rec.slice(3).replace(/\/+$/, "");
    if (file && !seen.has(file)) {
      seen.add(file);
      paths.push(file);
    }
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const orig = records[++i]?.replace(/\/+$/, "");
      if (orig && !seen.has(orig)) {
        seen.add(orig);
        paths.push(orig);
      }
    }
  }
  return paths.sort();
}

/** Check whether two lists of relative repository paths collide directly or via file/dir ancestry. */
export function findPathCollisions(
  left: readonly string[],
  right: readonly string[],
): string[] {
  const collisions = new Set<string>();
  for (const a of left) {
    for (const b of right) {
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        collisions.add(a);
      }
    }
  }
  return [...collisions].sort();
}

/** Read ONLY uncommitted path names from a checkout (never reads file contents). */
export function readDirtyPaths(
  repositoryRoot: string,
  options: { allUntracked?: boolean } = {},
): string[] {
  const { root, gitDir } = repoContext(repositoryRoot);
  const { stdout } = git(
    [
      "status",
      "--porcelain",
      "-z",
      options.allUntracked
        ? "--untracked-files=all"
        : "--untracked-files=normal",
    ],
    { cwd: root, gitDir, workTree: root },
  );
  return parsePorcelainPaths(stdout);
}

/** Resolve the primary checkout's current branch ref (e.g. refs/heads/main) or undefined if detached. */
export function readCurrentBranchRef(
  repositoryRoot: string,
): string | undefined {
  const { root, gitDir } = repoContext(repositoryRoot);
  const res = git(["symbolic-ref", "-q", "HEAD"], {
    cwd: root,
    gitDir,
    allowedStatus: [1],
  });
  const ref = res.stdout.trim();
  return res.status === 0 && ref.startsWith(branchPrefix) ? ref : undefined;
}

/** Resolve a ref or commit OID to its canonical commit OID. */
export function resolveRepoCommit(
  repositoryRoot: string,
  refOrOid: string,
): string | undefined {
  const { root, gitDir, format } = repoContext(repositoryRoot);
  const res = git(
    [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${refOrOid}^{commit}`,
    ],
    { cwd: root, gitDir, allowedStatus: [1, 128] },
  );
  const oid = res.stdout.trim();
  return res.status === 0 && isOidForFormat(oid, format) ? oid : undefined;
}

/** Resolve a ref or commit OID to its Git tree OID. */
export function resolveRepoTree(
  repositoryRoot: string,
  refOrOid: string,
): string | undefined {
  const { root, gitDir, format } = repoContext(repositoryRoot);
  const res = git(
    [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${refOrOid}^{tree}`,
    ],
    { cwd: root, gitDir, allowedStatus: [1, 128] },
  );
  const oid = res.stdout.trim();
  return res.status === 0 && isOidForFormat(oid, format) ? oid : undefined;
}

function requireTargetCommit(root: string, targetRef: string): string {
  const commit = resolveRepoCommit(root, targetRef);
  if (!commit) {
    throw new Error(`Target ref ${targetRef} does not resolve to a commit.`);
  }
  return commit;
}

/** Run in-memory `git merge-tree --write-tree` (Git >= 2.38, touches zero working tree files). */
export function runMergeTree(params: {
  repositoryRoot: string;
  base: string;
  ours: string;
  theirs: string;
}): MergeTreeOutcome {
  const { root, gitDir, format } = repoContext(params.repositoryRoot);
  const args = ["merge-tree", "--write-tree", "-z", "--name-only"];
  const opts = { cwd: root, gitDir, allowedStatus: [1, 129] };
  let res = git(
    [...args, `--merge-base=${params.base}`, "--", params.ours, params.theirs],
    opts,
  );
  // Git 2.38/2.39 reject --merge-base with a usage error (129). Give both
  // trees exactly one shared parent, even when replaying commits whose real
  // common ancestor is different. Neither temporary commit gets a ref.
  if (res.status === 129) {
    const tip = (treeish: string, side: string) =>
      git(
        [
          "-c",
          "user.name=Axiom",
          "-c",
          "user.email=axiom@local",
          "commit-tree",
          `${treeish}^{tree}`,
          "-p",
          params.base,
          "-m",
          `Axiom merge-tree ${side}`,
        ],
        { cwd: root, gitDir },
      ).stdout.trim();
    res = git(
      [...args, "--", tip(params.ours, "ours"), tip(params.theirs, "theirs")],
      opts,
    );
    if (res.status === 129) {
      throw new Error(
        "Worktree merging requires git merge-tree --write-tree -z --name-only. Upgrade to Git 2.38 or newer and retry.",
      );
    }
  }
  const parts = res.stdout.split("\0");
  const tree = parts[0]?.trim() ?? "";
  if (!isOidForFormat(tree, format)) {
    throw new Error("git merge-tree did not return a valid tree OID.");
  }
  if (res.status === 0) {
    return { status: "clean", tree, conflictFiles: [], messages: [] };
  }
  const conflictFiles: string[] = [];
  let i = 1;
  while (i < parts.length && parts[i] !== "") {
    const file = parts[i++]!;
    if (!conflictFiles.includes(file)) conflictFiles.push(file);
  }
  i++; // skip empty separator between conflict paths and informational messages
  const messages: string[] = [];
  while (i < parts.length && parts[i] !== "") {
    const count = Number(parts[i++]);
    if (!Number.isInteger(count) || count < 0) break;
    i += count; // skip path entries
    const kind = parts[i++] ?? "";
    const msg = (parts[i++] ?? "").trim();
    if (msg && (kind.startsWith("CONFLICT") || msg.startsWith("CONFLICT"))) {
      messages.push(msg);
    }
  }
  return { status: "conflict", tree, conflictFiles, messages };
}

/** Copy a Git index into a private temporary index without stale stat flags. */
export function cloneGitIndexEntries(
  sourceIndex: string,
  options: GitOptions,
  entriesFile: string,
): void {
  const outFd = openSync(entriesFile, "wx", 0o600);
  try {
    git(["ls-files", "--stage", "-z"], {
      ...options,
      index: sourceIndex,
      output: outFd,
    });
  } finally {
    closeSync(outFd);
  }
  const inFd = openSync(entriesFile, "r");
  try {
    git(["update-index", "-z", "--index-info"], { ...options, input: inFd });
  } finally {
    closeSync(inFd);
  }
}

/** Snapshot a worktree's full disk contents into a Git tree OID using a private temporary index. */
export function snapshotWorktreeTree(params: {
  repositoryRoot: string;
  checkout: string;
  scratchParent: string;
}): { tree: string; adminDir: string } {
  const { commonDir, format } = repoContext(params.repositoryRoot);
  const checkout = realpathSync.native(params.checkout);
  const adminDir = resolveLinkedWorktreeAdmin({ checkout, commonDir });
  const index = path.join(adminDir, "index");
  const info = entry(index);
  if (!info?.isFile() || info.nlink !== 1)
    throw new Error("Missing or unsafe worktree checkout index.");
  mkdirSync(params.scratchParent, { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(path.join(params.scratchParent, "idx-"));
  try {
    const options: GitOptions = {
      cwd: checkout,
      gitDir: adminDir,
      workTree: checkout,
      index: path.join(scratch, "index"),
    };
    cloneGitIndexEntries(index, options, path.join(scratch, "entries"));
    if (git(["ls-files", "--unmerged", "-z"], options).stdout) {
      throw new Error(
        "The worktree index has unmerged entries. Resolve conflicts before continuing.",
      );
    }
    git(["add", "-A", "--", "."], options);
    const tree = git(["write-tree"], options).stdout.trim();
    if (!isOidForFormat(tree, format))
      throw new Error("Failed to snapshot worktree tree.");
    return { tree, adminDir };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function diffTreePaths(
  root: string,
  gitDir: string,
  from: string,
  to: string,
): string[] {
  const { stdout } = git(
    ["diff-tree", "-r", "--no-commit-id", "--name-only", "-z", from, to, "--"],
    { cwd: root, gitDir },
  );
  return stdout.split("\0").filter(Boolean).sort();
}

function commitTree(params: {
  root: string;
  gitDir: string;
  tree: string;
  parent: string;
  message: string;
}): string {
  // Supply deterministic fallback identity via git -c so commit-tree succeeds even when global git config is suppressed.
  const authorName =
    git(["log", "-1", "--format=%an", params.parent], {
      cwd: params.root,
      gitDir: params.gitDir,
      allowedStatus: [128],
    }).stdout.trim() || "Axiom";
  const authorEmail =
    git(["log", "-1", "--format=%ae", params.parent], {
      cwd: params.root,
      gitDir: params.gitDir,
      allowedStatus: [128],
    }).stdout.trim() || "axiom@local";
  return git(
    [
      "-c",
      `user.name=${authorName}`,
      "-c",
      `user.email=${authorEmail}`,
      "commit-tree",
      params.tree,
      "-p",
      params.parent,
      "-F",
      "-",
    ],
    {
      cwd: params.root,
      gitDir: params.gitDir,
      input: `${params.message.trim()}\n`,
    },
  ).stdout.trim();
}

/** Preview live coordination state between a worktree and its target branch (e.g. refs/heads/main). */
export function previewMainCoordination(params: {
  repositoryRoot: string;
  checkout: string;
  scratchParent: string;
  baseCommit: string;
  targetRef: string;
}): MainCoordinationPreview {
  const { root, gitDir } = repoContext(params.repositoryRoot);
  const mainHead = requireTargetCommit(root, params.targetRef);
  const { tree: wtTree, adminDir } = snapshotWorktreeTree({
    repositoryRoot: root,
    checkout: params.checkout,
    scratchParent: params.scratchParent,
  });
  const wtHead = git(["rev-parse", "--verify", "HEAD"], {
    cwd: params.checkout,
    gitDir: adminDir,
  }).stdout.trim();
  const behindMain = Number(
    git(["rev-list", "--count", `${params.baseCommit}..${mainHead}`, "--"], {
      cwd: root,
      gitDir,
    }).stdout.trim() || "0",
  );
  const aheadOfBase = Number(
    git(["rev-list", "--count", `${params.baseCommit}..${wtHead}`, "--"], {
      cwd: params.checkout,
      gitDir: adminDir,
    }).stdout.trim() || "0",
  );
  const mainDirtyPaths = readDirtyPaths(root);
  const wtTouchedPaths = diffTreePaths(root, gitDir, params.baseCommit, wtTree);
  const dirtyOverlap = findPathCollisions(wtTouchedPaths, mainDirtyPaths);

  if (behindMain === 0) {
    return {
      targetRef: params.targetRef,
      baseCommit: params.baseCommit,
      mainHead,
      behindMain,
      aheadOfBase,
      mergeStatus: "up_to_date",
      conflictFiles: [],
      conflictMessages: [],
      mainDirtyPaths,
      wtTouchedPaths,
      dirtyOverlap,
    };
  }

  const merge = runMergeTree({
    repositoryRoot: root,
    base: params.baseCommit,
    ours: mainHead,
    theirs: wtTree,
  });
  return {
    targetRef: params.targetRef,
    baseCommit: params.baseCommit,
    mainHead,
    behindMain,
    aheadOfBase,
    mergeStatus: merge.status,
    ...(merge.status === "clean" ? { mergedTree: merge.tree } : {}),
    conflictFiles: merge.conflictFiles,
    conflictMessages: merge.messages,
    mainDirtyPaths,
    wtTouchedPaths,
    dirtyOverlap,
  };
}

function materializeTreeInWorktree(params: {
  checkout: string;
  adminDir: string;
  currentTree: string;
  targetTree: string;
  newHeadCommit: string;
}): void {
  const opts: GitOptions = {
    cwd: params.checkout,
    gitDir: params.adminDir,
    workTree: params.checkout,
  };
  // Align index to the exact disk snapshot and refresh stat cache, then update ONLY paths that differ in targetTree.
  git(["read-tree", params.currentTree], opts);
  git(["update-index", "-q", "--refresh"], { ...opts, allowedStatus: [1] });
  git(["read-tree", "-m", "-u", params.currentTree, params.targetTree], opts);
  git(["update-ref", "--no-deref", "HEAD", params.newHeadCommit], {
    cwd: params.checkout,
    gitDir: params.adminDir,
  });
  // Reset index (not working tree) to newHeadCommit so `git diff` cleanly reflects worktree edits.
  git(["read-tree", params.newHeadCommit], opts);
  git(["update-index", "-q", "--refresh"], { ...opts, allowedStatus: [1] });
}

/**
 * Deterministically align a detached worktree to the latest committed mainHead.
 * Never reads or leaks main's uncommitted working tree files.
 * Never corrupts the worktree on conflict — returns conflict details with zero disk writes.
 */
export function syncWorktreeToMain(params: {
  repositoryRoot: string;
  checkout: string;
  scratchParent: string;
  baseCommit: string;
  targetRef: string;
  refKey: string;
}): SyncWorktreeResult {
  const { root, gitDir } = repoContext(params.repositoryRoot);
  const mainHead = requireTargetCommit(root, params.targetRef);
  const behindMain = Number(
    git(["rev-list", "--count", `${params.baseCommit}..${mainHead}`, "--"], {
      cwd: root,
      gitDir,
    }).stdout.trim() || "0",
  );
  if (behindMain === 0) {
    return { status: "up_to_date", mainHead, baseCommit: params.baseCommit };
  }

  const { tree: wtTree, adminDir } = snapshotWorktreeTree({
    repositoryRoot: root,
    checkout: params.checkout,
    scratchParent: params.scratchParent,
  });
  const wtHead = git(["rev-parse", "--verify", "HEAD"], {
    cwd: params.checkout,
    gitDir: adminDir,
  }).stdout.trim();
  const wtHeadTree = git(["rev-parse", `${wtHead}^{tree}`], {
    cwd: root,
    gitDir,
  }).stdout.trim();
  const commits = git(
    ["rev-list", "--reverse", `${params.baseCommit}..${wtHead}`, "--"],
    { cwd: params.checkout, gitDir: adminDir },
  )
    .stdout.split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const mainLog = git(
    ["log", "--oneline", "-n", "12", `${params.baseCommit}..${mainHead}`, "--"],
    { cwd: root, gitDir },
  )
    .stdout.split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  // Replay local commits (if any) completely in-memory using merge-tree + commit-tree.
  let replayedTip = mainHead;
  for (const commitOid of commits) {
    const parentOid = git(["rev-parse", `${commitOid}^`], {
      cwd: root,
      gitDir,
    }).stdout.trim();
    const step = runMergeTree({
      repositoryRoot: root,
      base: parentOid,
      ours: replayedTip,
      theirs: commitOid,
    });
    if (step.status === "conflict") {
      return {
        status: "conflict",
        mainHead,
        conflictFiles: step.conflictFiles,
        conflictMessages: step.messages,
        mainLog,
      };
    }
    const msg = git(["log", "-1", "--format=%B", commitOid], {
      cwd: root,
      gitDir,
    }).stdout;
    replayedTip = commitTree({
      root,
      gitDir,
      tree: step.tree,
      parent: replayedTip,
      message: msg || "Worktree commit",
    });
  }

  // Layer any uncommitted working-tree changes on top of replayedTip in memory.
  let finalTree: string;
  if (wtTree === wtHeadTree) {
    finalTree = git(["rev-parse", `${replayedTip}^{tree}`], {
      cwd: root,
      gitDir,
    }).stdout.trim();
  } else {
    const dirtyMerge = runMergeTree({
      repositoryRoot: root,
      base: wtHead,
      ours: replayedTip,
      theirs: wtTree,
    });
    if (dirtyMerge.status === "conflict") {
      return {
        status: "conflict",
        mainHead,
        conflictFiles: dirtyMerge.conflictFiles,
        conflictMessages: dirtyMerge.messages,
        mainLog,
      };
    }
    finalTree = dirtyMerge.tree;
  }

  const key = safeRefSegment(params.refKey);
  const undoRef = `${axiomWorktreeRefPrefix}${key}/undo`;
  const undoCommit = commitTree({
    root,
    gitDir,
    tree: wtTree,
    parent: wtHead,
    message: `Axiom pre-sync snapshot before aligning to ${mainHead.slice(0, 12)}`,
  });
  git(["update-ref", undoRef, undoCommit], { cwd: root, gitDir });

  const updatedPaths = diffTreePaths(root, gitDir, wtTree, finalTree);
  materializeTreeInWorktree({
    checkout: params.checkout,
    adminDir,
    currentTree: wtTree,
    targetTree: finalTree,
    newHeadCommit: replayedTip,
  });

  git(["update-ref", `${axiomWorktreeRefPrefix}${key}/base`, mainHead], {
    cwd: root,
    gitDir,
  });
  git(["update-ref", `${axiomWorktreeRefPrefix}${key}/head`, replayedTip], {
    cwd: root,
    gitDir,
  });

  return {
    status: "synced",
    prevBase: params.baseCommit,
    newBase: mainHead,
    newHead: replayedTip,
    undoRef,
    updatedPaths,
    commitsReplayed: commits.length,
  };
}

/**
 * Package a worktree's changes (committed + uncommitted) into an immutable Git commit
 * pinned under `refs/axiom/wt/<refKey>/head` so Main Session can inspect and integrate it.
 */
export function packageWorktreeCommit(params: {
  repositoryRoot: string;
  checkout: string;
  scratchParent: string;
  baseCommit: string;
  refKey: string;
  summary: string;
}): PackagedCommitResult {
  const { root, gitDir } = repoContext(params.repositoryRoot);
  const { tree: wtTree } = snapshotWorktreeTree({
    repositoryRoot: root,
    checkout: params.checkout,
    scratchParent: params.scratchParent,
  });
  const baseTree = git(["rev-parse", `${params.baseCommit}^{tree}`], {
    cwd: root,
    gitDir,
  }).stdout.trim();
  const changedPaths = diffTreePaths(root, gitDir, params.baseCommit, wtTree);
  if (wtTree === baseTree || changedPaths.length === 0) {
    throw new Error("No changes in this worktree to package for main.");
  }
  const commit = commitTree({
    root,
    gitDir,
    tree: wtTree,
    parent: params.baseCommit,
    message: params.summary,
  });
  const key = safeRefSegment(params.refKey);
  const ref = `${axiomWorktreeRefPrefix}${key}/head`;
  git(["update-ref", ref, commit], { cwd: root, gitDir });
  git(
    ["update-ref", `${axiomWorktreeRefPrefix}${key}/base`, params.baseCommit],
    {
      cwd: root,
      gitDir,
    },
  );
  return { commit, baseCommit: params.baseCommit, changedPaths, ref };
}

/** Promote an immutable worktree commit to a real `refs/heads/<branchName>` branch on demand. */
export function promoteCommitToBranch(params: {
  repositoryRoot: string;
  commit: string;
  branchName: string;
}): string {
  const { root, gitDir, format } = repoContext(params.repositoryRoot);
  if (!isOidForFormat(params.commit, format))
    throw new Error("Promote requires a full commit OID.");
  const trimmed = params.branchName.trim().replace(/^refs\/heads\//, "");
  const fullRef = `${branchPrefix}${trimmed}`;
  if (
    !trimmed ||
    git(["check-ref-format", fullRef], {
      cwd: root,
      gitDir,
      allowedStatus: [1],
    }).status !== 0
  ) {
    throw new Error(`Invalid branch name: ${params.branchName}`);
  }
  const exists = git(["rev-parse", "--verify", "--quiet", fullRef], {
    cwd: root,
    gitDir,
    allowedStatus: [1],
  });
  if (exists.status === 0) {
    throw new Error(`Branch ${trimmed} already exists.`);
  }
  git(["update-ref", fullRef, params.commit, ""], { cwd: root, gitDir });
  return fullRef;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function withRepoIntegrateLock<T>(
  lockDir: string,
  repositoryRoot: string,
  fn: () => T,
): T {
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const repoHash = createHash("sha256").update(repositoryRoot).digest("hex");
  const lockFile = path.join(lockDir, `${repoHash}.lock`);
  const acquire = () => {
    const fd = openSync(lockFile, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    } finally {
      closeSync(fd);
    }
  };
  try {
    acquire();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Reclaim stale lock if owning process is gone.
    try {
      const existing = JSON.parse(readFileSync(lockFile, "utf8")) as {
        pid?: number;
      };
      if (existing.pid && !isPidAlive(existing.pid)) {
        rmSync(lockFile, { force: true });
        acquire();
      } else {
        throw new Error(
          "Another integration into main is currently in progress. Retry in a moment.",
        );
      }
    } catch (inner) {
      if (
        inner instanceof Error &&
        inner.message.includes("Another integration")
      )
        throw inner;
      throw new Error(
        "Another integration into main is currently in progress. Retry in a moment.",
      );
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockFile, { force: true });
  }
}

function applyMainRefTransition(params: {
  root: string;
  gitDir: string;
  lockDir: string;
  targetRef: string;
  fromCommit: string;
  toCommit: string;
  undoRef?: string;
  overlapMessage: (overlap: string[]) => string;
}): IntegrateMainResult {
  const { root, gitDir, targetRef, fromCommit, toCommit, undoRef } = params;
  const changedPaths = diffTreePaths(root, gitDir, fromCommit, toCommit);
  const primaryBranch = readCurrentBranchRef(root);

  // If primary checkout is on a different branch (or detached), update targetRef without touching main working tree.
  if (primaryBranch !== targetRef) {
    if (undoRef)
      git(["update-ref", undoRef, fromCommit], { cwd: root, gitDir });
    git(["update-ref", targetRef, toCommit, fromCommit], { cwd: root, gitDir });
    return {
      ok: true,
      targetRef,
      prevHead: fromCommit,
      mainCommit: toCommit,
      workingTreeUpdated: false,
      changedPaths,
      ...(undoRef ? { undoRef } : {}),
    };
  }

  // Red Line 1 Hard Gate: refuse atomically if main working tree has ANY dirty path colliding with changedPaths.
  const mainDirtyPaths = readDirtyPaths(root, { allUntracked: true });
  const overlap = findPathCollisions(changedPaths, mainDirtyPaths);
  if (overlap.length > 0) {
    return {
      ok: false,
      reason: "main_dirty_overlap",
      message: params.overlapMessage(overlap),
      overlappingPaths: overlap,
    };
  }

  // Dry-run two-way index merge against a temporary copy of main's index before mutating main.
  const mainIndex = path.join(gitDir, "index");
  const indexInfo = entry(mainIndex);
  if (!indexInfo?.isFile() || indexInfo.nlink !== 1) {
    throw new Error("Missing or unsafe main repository index.");
  }
  const scratch = mkdtempSync(path.join(params.lockDir, "verify-idx-"));
  try {
    const tempOpts: GitOptions = {
      cwd: root,
      gitDir,
      workTree: root,
      index: path.join(scratch, "index"),
    };
    cloneGitIndexEntries(mainIndex, tempOpts, path.join(scratch, "entries"));
    git(["update-index", "-q", "--refresh"], {
      ...tempOpts,
      allowedStatus: [1],
    });
    const dryCheck = git(["read-tree", "-m", fromCommit, toCommit], {
      ...tempOpts,
      allowedStatus: [1, 128],
    });
    if (dryCheck.status !== 0) {
      return {
        ok: false,
        reason: "main_dirty_overlap",
        message:
          "Main index has staged or unmerged changes that conflict with this operation.",
        overlappingPaths: changedPaths,
      };
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  // Atomic CAS update-ref + minimal working tree update (preserves unrelated dirty files in main!).
  if (undoRef) git(["update-ref", undoRef, fromCommit], { cwd: root, gitDir });
  git(["update-ref", targetRef, toCommit, fromCommit], { cwd: root, gitDir });
  try {
    git(["read-tree", "-m", "-u", fromCommit, toCommit], {
      cwd: root,
      gitDir,
      workTree: root,
    });
  } catch (error) {
    // Roll back ref if working tree update fails unexpectedly.
    git(["update-ref", targetRef, fromCommit, toCommit], {
      cwd: root,
      gitDir,
      allowedStatus: [1],
    });
    throw error;
  }

  return {
    ok: true,
    targetRef,
    prevHead: fromCommit,
    mainCommit: toCommit,
    workingTreeUpdated: true,
    changedPaths,
    ...(undoRef ? { undoRef } : {}),
  };
}

/**
 * Host/Main-side atomic Fast-Forward integration of an immutable commit into targetRef (e.g. refs/heads/main).
 * Strictly enforces Red Line 1:
 * - Never writes uncommitted patches into main.
 * - Refuses atomically with zero writes if main's working tree has ANY dirty file overlapping changedPaths.
 * - Preserves unrelated uncommitted edits in main cleanly via `git read-tree -m -u`.
 */
export function integrateCommitIntoMain(params: {
  repositoryRoot: string;
  lockDir: string;
  commit: string;
  baseCommit?: string;
  targetRef: string;
  commitMessage?: string;
  undoId?: string;
}): IntegrateMainResult {
  const { root, gitDir, format } = repoContext(params.repositoryRoot);
  if (!isOidForFormat(params.commit, format)) {
    return {
      ok: false,
      reason: "invalid_commit",
      message: "Integration requires a valid full commit OID.",
    };
  }
  try {
    return withRepoIntegrateLock(params.lockDir, root, () => {
      const currentMain = resolveRepoCommit(root, params.targetRef);
      if (!currentMain) {
        return {
          ok: false,
          reason: "invalid_commit",
          message: `Target branch ${params.targetRef} does not resolve to a commit.`,
        };
      }
      const alreadyMerged =
        git(["merge-base", "--is-ancestor", params.commit, currentMain], {
          cwd: root,
          gitDir,
          allowedStatus: [1],
        }).status === 0;
      if (alreadyMerged) {
        return {
          ok: true,
          alreadyIntegrated: true,
          targetRef: params.targetRef,
          prevHead: currentMain,
          mainCommit: currentMain,
          workingTreeUpdated: false,
          changedPaths: [],
        };
      }

      // Compute clean Fast-Forward commit directly parented on currentMain.
      const commitParents = git(
        ["rev-list", "--parents", "-n", "1", params.commit],
        { cwd: root, gitDir },
      )
        .stdout.trim()
        .split(/\s+/)
        .slice(1);
      let finalCommit = params.commit;
      if (commitParents.length !== 1 || commitParents[0] !== currentMain) {
        const mergeBase =
          params.baseCommit ??
          git(["merge-base", currentMain, params.commit], {
            cwd: root,
            gitDir,
            allowedStatus: [1],
          }).stdout.trim();
        if (!mergeBase || !isOidForFormat(mergeBase, format)) {
          return {
            ok: false,
            reason: "invalid_commit",
            message:
              "Cannot compute a common merge base between the worktree commit and main.",
          };
        }
        const merge = runMergeTree({
          repositoryRoot: root,
          base: mergeBase,
          ours: currentMain,
          theirs: params.commit,
        });
        if (merge.status === "conflict") {
          return {
            ok: false,
            reason: "conflict",
            message: `Worktree commit conflicts with ${params.targetRef}. Ask the worktree to sync and resolve in isolation.`,
            conflictFiles: merge.conflictFiles,
            conflictMessages: merge.messages,
          };
        }
        const originalMsg =
          params.commitMessage ??
          git(["log", "-1", "--format=%B", params.commit], {
            cwd: root,
            gitDir,
          }).stdout.trim();
        finalCommit = commitTree({
          root,
          gitDir,
          tree: merge.tree,
          parent: currentMain,
          message: originalMsg || "Integrate worktree commit",
        });
      }

      const undoKey = safeRefSegment(
        params.undoId ?? randomBytes(6).toString("hex"),
      );
      return applyMainRefTransition({
        root,
        gitDir,
        lockDir: params.lockDir,
        targetRef: params.targetRef,
        fromCommit: currentMain,
        toCommit: finalCommit,
        undoRef: `${axiomUndoRefPrefix}main/${undoKey}`,
        overlapMessage: (overlap) =>
          `Refused to update main working tree because uncommitted edits overlap: ${overlap.join(", ")}. Save or commit those files first.`,
      });
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("Another integration")
    ) {
      return { ok: false, reason: "locked", message: error.message };
    }
    throw error;
  }
}

/** Atomically revert the last integrated commit on targetRef if main has not moved and has no dirty overlap. */
export function undoMainIntegration(params: {
  repositoryRoot: string;
  lockDir: string;
  targetRef: string;
  expectedMainCommit: string;
  prevHead: string;
}): IntegrateMainResult {
  const { root, gitDir } = repoContext(params.repositoryRoot);
  return withRepoIntegrateLock(params.lockDir, root, () => {
    const currentMain = resolveRepoCommit(root, params.targetRef);
    if (currentMain !== params.expectedMainCommit) {
      return {
        ok: false,
        reason: "conflict",
        message: `${params.targetRef} has advanced since ${params.expectedMainCommit.slice(0, 12)}; refusing automatic undo.`,
      };
    }
    return applyMainRefTransition({
      root,
      gitDir,
      lockDir: params.lockDir,
      targetRef: params.targetRef,
      fromCommit: params.expectedMainCommit,
      toCommit: params.prevHead,
      overlapMessage: (overlap) =>
        `Cannot undo because main has uncommitted changes overlapping: ${overlap.join(", ")}.`,
    });
  });
}

/** Remove all private refs associated with a worktree instance on final cleanup. */
export function pruneWorktreePrivateRefs(
  repositoryRoot: string,
  refKey: string,
): void {
  const { root, gitDir } = repoContext(repositoryRoot);
  const key = safeRefSegment(refKey);
  for (const suffix of ["base", "head", "undo"]) {
    git(["update-ref", "-d", `${axiomWorktreeRefPrefix}${key}/${suffix}`], {
      cwd: root,
      gitDir,
      allowedStatus: [1],
    });
  }
}
