import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import {
  autoBranchPrefix,
  branchPrefix,
  changeDiff,
  checkStorage,
  contains,
  entry,
  git,
  key,
  parseChanges,
  privateFile,
  readPatch,
  requireDirectory,
  type GitOptions,
  type WorktreeChangeRequest,
  type WorktreeChanges,
  type WorktreeCheckoutStatus,
  type WorktreeProvisionResult,
} from "./worktree_git_base.ts";
import {
  axiomWorktreeRefPrefix,
  cloneGitIndexEntries,
  pruneWorktreePrivateRefs,
} from "./worktree_coord_git.ts";
import { copyWorktreeIncludes } from "./worktree_git_include.ts";
import { WorktreeGitJobs } from "./worktree_git_jobs.ts";
import { WorktreeGitRepo } from "./worktree_git_repo.ts";

export type {
  WorktreeChangedFile,
  WorktreeChangeRequest,
  WorktreeChanges,
  WorktreeCheckoutStatus,
  WorktreeProvisionResult,
  WorktreeRef,
} from "./worktree_git_base.ts";

const changesJobs = new WorktreeGitJobs();

/** Reuse the shared Worktree Git worker to scan changes without cold-starting a thread. */
export async function readCheckoutChanges(
  request: WorktreeChangeRequest,
): Promise<WorktreeChanges | undefined> {
  let snapshot: ReturnType<WorktreeGit["changeSnapshot"]>;
  try {
    snapshot = await changesJobs.run(
      request.repository,
      request.storageRoot,
      "changeSnapshot",
      request.flowId,
      request.checkout,
      request.base,
    );
  } catch {
    return undefined;
  }
  if (!snapshot) return undefined;
  const { id, files, entries, repo, repositoryRoot, tree, storageRoot, from } =
    snapshot;
  return {
    id,
    files,
    async patch(index, maxChars) {
      if (!Number.isInteger(index) || index < 0 || index >= entries.length)
        throw new RangeError("Invalid Worktree change index.");
      const { status, path: filePath } = entries[index];
      checkStorage(storageRoot, repositoryRoot);
      requireDirectory(repo);
      return readPatch(
        repo,
        [
          ...changeDiff,
          "--patch",
          "--full-index",
          `--diff-filter=${status}`,
          from,
          tree,
          "--",
          `:(literal)${filePath}`,
        ],
        maxChars,
      );
    },
  };
}

/**
 * Trusted, local Git operations for one Flow instance.
 * Creates a standard linked `git worktree` attached directly to the main repository
 * so the user and agent can commit, rebase, and merge branches in conversation.
 */
export class WorktreeGit extends WorktreeGitRepo {
  /** Resolve ref and provision a branchless detached linked worktree pinned under refs/axiom/wt/<refKey>/*. */
  provisionDetachedFromRef(
    ref: string,
    base: string,
    refKey: string,
  ): WorktreeProvisionResult | undefined {
    if (this.resolveBase(ref) === base)
      return this.provisionDetached(base, refKey);
  }

  /** Create or reuse a detached linked worktree at the exact entry commit with zero branch pollution. */
  provisionDetached(base: string, refKey: string): WorktreeProvisionResult {
    this.requireOid(base);
    this.checkStorage();
    const checkout = this.checkoutPath();
    if (entry(checkout)) {
      this.checkCheckout(checkout, base);
      return { checkout, branch: this.checkoutBranch(checkout) ?? "" };
    }
    if (!this.resolveCommit(base))
      throw new Error(
        `Entry commit ${base} is unavailable in the approved repository. Select an available base.`,
      );
    this.original([
      "worktree",
      "add",
      "--detach",
      "--lock",
      "--quiet",
      checkout,
      base,
    ]);
    const admin = this.checkCheckout(checkout, base);
    const safeKey = refKey.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64);
    if (safeKey && !safeKey.startsWith(".") && !safeKey.includes("..")) {
      this.original([
        "update-ref",
        `${axiomWorktreeRefPrefix}${safeKey}/base`,
        base,
      ]);
      this.original([
        "update-ref",
        `${axiomWorktreeRefPrefix}${safeKey}/head`,
        base,
      ]);
    }
    copyWorktreeIncludes({
      repositoryRoot: this.repositoryRoot,
      checkout,
      checkoutAdmin: admin,
      originalWorkTree: (args, allowedStatus) =>
        this.originalWorkTree(args, allowedStatus),
    });
    this.cloneCowDepDirs(checkout);
    this.checkCheckout(checkout, base);
    return { checkout, branch: "" };
  }

  /** Fast APFS-only CoW clone for heavy dependency dirs (never falls back to slow copy across mounts). */
  private cloneCowDepDirs(checkout: string): void {
    if (process.platform !== "darwin") return;
    let repoDev: bigint;
    let checkoutDev: bigint;
    try {
      repoDev = statSync(this.repositoryRoot, { bigint: true }).dev;
      checkoutDev = statSync(checkout, { bigint: true }).dev;
    } catch {
      return;
    }
    if (repoDev !== checkoutDev) return;
    for (const name of ["node_modules", ".venv", "venv"]) {
      const src = path.join(this.repositoryRoot, name);
      const dest = path.join(checkout, name);
      if (entry(dest)) continue;
      if (!entry(src)?.isDirectory()) continue;
      let realSrc: string;
      try {
        realSrc = realpathSync.native(src);
      } catch {
        continue;
      }
      if (!contains(this.repositoryRoot, realSrc)) continue;
      const res = spawnSync("/bin/cp", ["-cR", realSrc, dest], {
        stdio: "ignore",
        timeout: 30_000,
      });
      if (res.error || res.status !== 0) {
        rmSync(dest, { recursive: true, force: true });
      }
    }
  }

  /** Recover a checkout created just before an interruption, even if the base ref moved later. */
  existingCheckout(base: string): WorktreeProvisionResult | undefined {
    const checkout = this.checkoutPath();
    if (!entry(checkout)) return undefined;
    this.checkCheckout(checkout, base);
    return { checkout, branch: this.checkoutBranch(checkout) ?? "" };
  }

  /** Check the current checkout path and linked Git pointers without writing. */
  verifyCheckout(checkout: string, base: string): boolean {
    try {
      this.checkCheckout(checkout, base);
      return true;
    } catch {
      return false;
    }
  }

  /** Return true when the worktree has uncommitted tracked or untracked changes. */
  isDirty(checkout: string, base: string): boolean {
    const admin = this.checkCheckout(checkout, base);
    const { stdout } = git(
      ["status", "--porcelain", "--untracked-files=normal"],
      { cwd: checkout, gitDir: admin, workTree: checkout },
    );
    return stdout.trim().length > 0;
  }

  /** Return the checkout's current branch, HEAD, merge status against baseRef, and dirty state. */
  checkoutStatus(
    checkout: string,
    base: string,
    baseRef?: string,
  ): WorktreeCheckoutStatus {
    const admin = this.checkCheckout(checkout, base);
    const head = git(["rev-parse", "--verify", "HEAD"], {
      cwd: checkout,
      gitDir: admin,
    }).stdout.trim();
    const localCommits = this.localCommitCount(checkout, base);
    const dirty = this.isDirty(checkout, base);
    const targetCommit =
      (baseRef ? this.resolveBase(baseRef) : undefined) ?? base;
    const mergedIntoBase =
      this.original(["merge-base", "--is-ancestor", head, targetCommit], [1])
        .status === 0;
    const unmergedCommits = mergedIntoBase
      ? 0
      : Number(
          git(["rev-list", "--count", `${targetCommit}..${head}`, "--"], {
            cwd: checkout,
            gitDir: admin,
          }).stdout.trim(),
        );
    return {
      branch: this.checkoutBranch(checkout),
      head,
      localCommits,
      mergedIntoBase,
      unmergedCommits,
      dirty,
    };
  }

  /** Count commits reachable from the managed checkout's HEAD since its recorded base. */
  localCommitCount(checkout: string, base: string): number {
    const admin = this.checkCheckout(checkout, base);
    const { stdout } = git(["rev-list", "--count", `${base}..HEAD`, "--"], {
      cwd: checkout,
      gitDir: admin,
    });
    return Number(stdout.trim());
  }

  /** Run in the shared worker. Only plain snapshot data crosses the thread boundary. */
  changeSnapshot(flowId: string, checkout: string, base: string) {
    if (!this.verifyCheckout(checkout, base)) return undefined;
    const tree = this.writeCheckoutTree(checkout, base);
    const { entries, files } = parseChanges(
      this.original([
        ...changeDiff,
        "--raw",
        "--numstat",
        "-z",
        base,
        tree,
        "--",
      ]).stdout,
    );
    return {
      id: key([flowId, base, tree]),
      repo: this.gitDir,
      from: base,
      tree,
      files,
      entries,
      storageRoot: this.storageRoot,
      format: this.format,
      repositoryRoot: this.repositoryRoot,
    };
  }

  /** Return the checkout's verified Git admin directory for discard review metadata checks. */
  checkoutAdminDir(checkout: string, base: string): string {
    return this.checkCheckout(checkout, base);
  }

  private writeCheckoutTree(checkout: string, base: string): string {
    return this.withCheckoutIndex(checkout, base, (options) =>
      this.requireOid(git(["write-tree"], options).stdout.trim()),
    );
  }

  /** Keep the checkout's tracking decisions, then stage disk contents only in a private copy. */
  private withCheckoutIndex<T>(
    checkout: string,
    base: string,
    read: (options: GitOptions) => T,
  ): T {
    const gitDir = this.checkCheckout(checkout, base);
    const index = path.join(gitDir, "index");
    const info = entry(index);
    if (!info?.isFile() || info.nlink !== 1)
      throw new Error("Missing or unsafe Worktree Flow checkout index.");
    const scratch = mkdtempSync(path.join(this.storageRoot, "index-"));
    try {
      const options = {
        cwd: checkout,
        gitDir,
        workTree: checkout,
        index: path.join(scratch, "index"),
      };
      cloneGitIndexEntries(index, options, path.join(scratch, "entries"));
      if (git(["ls-files", "--unmerged", "-z"], options).stdout)
        throw new Error(
          "The Worktree Flow checkout index has unmerged entries. Resolve and stage the conflicts before continuing.",
        );
      git(["add", "-A", "--", "."], options);
      const result = read(options);
      this.checkCheckout(checkout, base);
      return result;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Unlock, remove the linked worktree, delete its storage root, and prune temporary refs/branch. */
  cleanup(branch?: string, refKey?: string): void {
    if (!entry(this.storageRoot)) return;
    requireDirectory(this.storageRoot);
    const repoRecord = path.join(this.storageRoot, "repository");
    if (
      entry(repoRecord) &&
      privateFile(repoRecord) !== JSON.stringify([this.repositoryRoot])
    )
      throw new Error(
        "Worktree Flow storage belongs to a different approved repository.",
      );
    const checkout = this.checkoutPath();
    if (entry(checkout)) {
      this.original(["worktree", "unlock", checkout], [128]);
      this.original(["worktree", "remove", "--force", checkout], [128]);
    }
    rmSync(this.storageRoot, { recursive: true, force: true });
    if (refKey) {
      try {
        pruneWorktreePrivateRefs(this.repositoryRoot, refKey);
      } catch {
        // Best-effort cleanup of internal Axiom refs.
      }
    }
    if (branch && branch.startsWith(autoBranchPrefix) && this.hasRef(branch)) {
      const stillCheckedOut = this.worktreeEntries().some(
        (wt) => wt.branch === branch,
      );
      if (!stillCheckedOut) {
        this.original(["branch", "-D", branch.slice(branchPrefix.length)], [1]);
      }
    }
  }
}
