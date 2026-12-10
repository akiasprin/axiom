import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isWritablePermission } from "@axiom/core";
import { parseFlowDefinition } from "./definition.ts";
import {
  FlowRunner,
  type FlowBindings,
  type FlowContext,
  type FlowInteractions,
} from "./runtime.ts";
import type { FlowSnapshot, FlowTransition } from "./state.ts";
import {
  entry,
  git as runGit,
  safeMetadataPath,
  safeRelativePath,
} from "./worktree_git_base.ts";
import { WorktreeGit, type WorktreeCheckoutStatus } from "./worktree_git.ts";
import {
  activeWorktree,
  checkWorktreeRepository,
  errorMessage,
  key,
  line,
  resolveWorktreeStorageRoot,
  text,
} from "./worktree_helpers.ts";
import { WorktreeGitJobs, type GitOperation } from "./worktree_git_jobs.ts";
import { buildWorktreeQuestions } from "./worktree_questions.ts";
import type { SessionStore } from "../session/session.ts";
import {
  readCurrentBranchRef,
  resolveRepoCommit,
  resolveRepoTree,
  snapshotWorktreeTree,
} from "./worktree_coord_git.ts";

export {
  activeWorktree,
  checkWorktreeOverlap,
  readWorktreeChanges,
  readWorktreeDocket,
  resolveWorktreeDir,
  resolveWorktreeStorageRoot,
  type WorktreeDocket,
} from "./worktree_helpers.ts";

const previousWorktreeFlowDefinitions = [
  {
    version: 1,
    digest: "1979db066ce50b47067ba0ae51f1303e28decbc9705ab6593ed7d1c18f4dd85d",
  },
  {
    version: 1,
    digest: "6d83dad082da22d12561f9c9b9f10de33a9e390d2bf5f649a95257146aed2e0e",
  },
] as const;

const definition = () =>
  parseFlowDefinition(
    readFileSync(
      new URL("./builtin/worktree.flow.yaml", import.meta.url),
      "utf8",
    ),
  );

class DiscardReviewError extends Error {}

/**
 * Trusted ephemeral Worktree lifecycle bindings:
 * 1 instant detached entry (`provision` -> `work`) + clean exits (`integrated`, `branch`, `discard`).
 */
export class WorktreeFlow {
  readonly runner: FlowRunner;
  readonly repository: string;
  private readonly git = new Map<string, WorktreeGit>();
  private readonly jobs = new WorktreeGitJobs();
  private readonly session: SessionStore;

  constructor(session: SessionStore, repository: string) {
    this.session = session;
    if (!isWritablePermission(session.header.permission))
      throw new Error("Worktree Flow requires a writable session.");
    this.repository = realpathSync.native(repository);
    this.runner = new FlowRunner(
      definition(),
      session.getFlowJournal(),
      this.bindings(),
      previousWorktreeFlowDefinitions,
    );
  }

  private discardReview(
    snapshot: FlowSnapshot,
    changes: ReturnType<WorktreeGit["changeSnapshot"]>,
  ) {
    const git = this.repo(snapshot);
    const checkout = text(snapshot.data, "checkout");
    const base = text(snapshot.data, "base");
    if (!changes) throw new Error("The worktree could not be verified.");
    const summary = {
      files: changes.files.length,
      added: 0,
      removed: 0,
      binary: 0,
      local_commits: git.localCommitCount(checkout, base),
    };
    for (const file of changes.files) {
      if (file.added === null || file.removed === null) summary.binary++;
      summary.added += file.added ?? 0;
      summary.removed += file.removed ?? 0;
    }
    const gitDir = git.checkoutAdminDir(checkout, base);
    const options = { cwd: checkout, gitDir, workTree: checkout };
    const head = runGit(["rev-parse", "--verify", "HEAD"], options).stdout;
    const metadata = (file: string) => {
      const info = lstatSync(file, { bigint: true });
      const kind = info.isSymbolicLink()
        ? "l"
        : info.isDirectory()
          ? "d"
          : info.isFile()
            ? "f"
            : "o";
      return [kind, info.size, info.mtimeNs].join("/");
    };
    const ignored = runGit(
      ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
      options,
    )
      .stdout.split("\0")
      .filter(Boolean)
      .map((file) => {
        if (!safeRelativePath(file))
          throw new Error("Cannot verify an ignored file path.");
        return [file, metadata(path.join(checkout, file))];
      });
    safeMetadataPath(gitDir, "index", "file");
    const indexDigest = createHash("sha256")
      .update(readFileSync(path.join(gitDir, "index")))
      .digest("hex");
    return {
      discard_summary: summary,
      discard_approval: key([
        this.repository,
        checkout,
        changes.id,
        head,
        indexDigest,
        JSON.stringify(ignored),
        JSON.stringify(summary),
      ]),
    };
  }

  /** Only a journaled, explicitly approved deletion may remove this checkout. */
  cleanup(snapshot: FlowSnapshot): void {
    const current = this.runner.get(snapshot.id);
    if (
      current.revision !== snapshot.revision ||
      current.state !== "delete_worktree" ||
      current.pending?.kind !== "action" ||
      current.lastEvent !== "discard" ||
      !current.data.discard_summary ||
      !current.data.discard_approval
    )
      throw new DiscardReviewError("Review the worktree before deleting it.");
    let reviewed;
    try {
      reviewed = this.discardReview(
        current,
        this.repo(current).changeSnapshot(
          current.id,
          text(current.data, "checkout"),
          text(current.data, "base"),
        ),
      );
    } catch (error) {
      throw new DiscardReviewError(
        `Could not verify the worktree for deletion. ${errorMessage(error)}`,
      );
    }
    if (reviewed.discard_approval !== current.data.discard_approval)
      throw new DiscardReviewError(
        "The worktree changed. Review the updated summary before deleting it.",
      );
    const storage = resolveWorktreeStorageRoot(this.session, current);
    this.repo(current).cleanup(
      text(current.data, "branch") || undefined,
      current.id,
    );
    if (entry(storage)) throw new Error("The worktree directory still exists.");
    this.git.delete(current.id);
  }

  private deleteWorktree(
    snapshot: FlowSnapshot,
    resume: boolean,
  ): FlowTransition {
    const refresh = (detail: string): FlowTransition => ({
      event: "refresh",
      detail,
      data: { discard_approval: null, discard_summary: null },
    });
    const storage = resolveWorktreeStorageRoot(this.session, snapshot);
    try {
      if (resume) {
        checkWorktreeRepository(this.session, snapshot, this.repository);
        if (entry(storage) || !snapshot.data.discard_approval)
          return refresh(
            "Deletion was interrupted. Review the worktree again before deleting it.",
          );
      } else {
        this.cleanup(snapshot);
      }
      return {
        event: "deleted",
        detail:
          "Worktree deleted. The main checkout and other branches are unchanged.",
      };
    } catch (error) {
      if (error instanceof DiscardReviewError) return refresh(error.message);
      const reason =
        line(errorMessage(error), 1000) || "Unknown filesystem error";
      return {
        event: "cleanup_failed",
        data: { cleanup_error: reason },
        detail: `Could not finish deleting the worktree. Check ${storage} for remaining files. ${reason}`,
      };
    }
  }

  private cleanIntegrated(
    snapshot: FlowSnapshot,
    resume: boolean,
  ): FlowTransition | "retry" {
    const storage = resolveWorktreeStorageRoot(this.session, snapshot);
    const note = text(snapshot.data, "merge_note");
    if (resume) {
      checkWorktreeRepository(this.session, snapshot, this.repository);
      if (!entry(storage)) {
        this.git.delete(snapshot.id);
        return {
          event: "cleaned",
          detail: note || "Integrated into main and removed the worktree.",
        };
      }
      return "retry";
    }
    try {
      const repo = this.repo(snapshot);
      const checkout = text(snapshot.data, "checkout");
      const base = text(snapshot.data, "base");
      let dirty = repo.isDirty(checkout, base);
      const packagedCommit = text(snapshot.data, "packaged_commit");
      if (dirty && packagedCommit) {
        const expectedTree = resolveRepoTree(this.repository, packagedCommit);
        if (expectedTree) {
          const { tree } = snapshotWorktreeTree({
            repositoryRoot: this.repository,
            checkout,
            scratchParent: storage,
          });
          if (tree === expectedTree) dirty = false;
        }
      }
      if (dirty) {
        return {
          event: "dirty",
          detail:
            "Extra uncommitted changes remain in this worktree; keeping worktree open so nothing is lost.",
        };
      }
      repo.cleanup(text(snapshot.data, "branch") || undefined, snapshot.id);
      if (entry(storage))
        throw new Error("The worktree directory still exists.");
      this.git.delete(snapshot.id);
      return {
        event: "cleaned",
        detail: note || "Integrated into main and removed the worktree.",
      };
    } catch (error) {
      const reason =
        line(errorMessage(error), 1000) || "Unknown filesystem error";
      return {
        event: "cleanup_failed",
        data: { cleanup_error: reason },
        detail: `Integrated into main, but could not remove ${storage}. ${reason}`,
      };
    }
  }

  /** Instant, picker-free detached entry anchored on main HEAD (or explicit baseHint). */
  start(baseHint?: string, signal?: AbortSignal): FlowSnapshot {
    if (activeWorktree(this.session))
      throw new Error("A Worktree Flow is already active in this session.");
    signal?.throwIfAborted();
    const trimmedHint = baseHint?.trim() ?? "";
    const targetRef =
      trimmedHint || readCurrentBranchRef(this.repository) || "HEAD";
    const resolvedBase = resolveRepoCommit(this.repository, targetRef);
    if (!resolvedBase) {
      throw new Error(
        trimmedHint
          ? `Could not resolve worktree base '${trimmedHint}' to a commit.`
          : "This repository needs at least one commit before creating a worktree.",
      );
    }
    const storageBase =
      this.session.getWorktreeDir() ?? `${this.session.filePath}.flow-data`;
    let baseRef = targetRef;
    if (
      trimmedHint &&
      !trimmedHint.startsWith("refs/") &&
      trimmedHint !== "HEAD"
    ) {
      const candidates = [
        `refs/heads/${trimmedHint}`,
        `refs/tags/${trimmedHint}`,
        `refs/remotes/${trimmedHint}`,
      ];
      baseRef =
        candidates.find(
          (ref) => resolveRepoCommit(this.repository, ref) === resolvedBase,
        ) ?? resolvedBase;
    }
    return this.runner.start({
      repository: this.repository,
      base_hint: trimmedHint,
      base_ref: baseRef,
      base: resolvedBase,
      detached: true,
      storage_base: storageBase,
    });
  }

  /** Advance the recorded base commit after deterministic Commit alignment with main. */
  async syncBase(
    snapshot: FlowSnapshot,
    newBase: string,
    detail?: string,
    interactions?: FlowInteractions,
  ): Promise<FlowSnapshot> {
    if (snapshot.state !== "work")
      throw new Error("The Worktree Flow is not in Work.");
    interactions?.signal?.throwIfAborted();
    return this.runner.acceptAgentResult(
      snapshot.id,
      snapshot.revision,
      {
        event: "sync_base",
        data: { base: newBase },
        ...(detail ? { detail: line(detail, 500) } : {}),
      },
      interactions,
    );
  }

  /** Transition to clean_integrated after changes land in main (keeps worktree if extra dirty edits exist). */
  async markIntegrated(
    snapshot: FlowSnapshot,
    note?: string,
    interactions?: FlowInteractions,
    metadata?: { landedCommit?: string; packagedCommit?: string },
  ): Promise<FlowSnapshot> {
    if (snapshot.state !== "work")
      throw new Error("The Worktree Flow is not in Work.");
    interactions?.signal?.throwIfAborted();
    const cleanNote = note
      ? line(note, 500)
      : metadata?.landedCommit
        ? `Integrated into main at ${metadata.landedCommit.slice(0, 12)}.`
        : "";
    const extraData = {
      ...(metadata?.landedCommit
        ? { landed_commit: metadata.landedCommit }
        : {}),
      ...(metadata?.packagedCommit
        ? { packaged_commit: metadata.packagedCommit }
        : {}),
    };
    return this.runner.acceptAgentResult(
      snapshot.id,
      snapshot.revision,
      {
        event: "integrated",
        data: { merge_note: cleanNote, ...extraData },
        detail: cleanNote || undefined,
      },
      interactions,
    );
  }

  async discard(
    snapshot: FlowSnapshot,
    interactions?: FlowInteractions,
  ): Promise<FlowSnapshot> {
    if (snapshot.state !== "work")
      throw new Error("The Worktree Flow is not in Work.");
    interactions?.signal?.throwIfAborted();
    return this.runner.acceptAgentResult(
      snapshot.id,
      snapshot.revision,
      { event: "discard" },
      interactions,
    );
  }

  verifiedCheckout(snapshot: FlowSnapshot): string | undefined {
    const checkout = text(snapshot.data, "checkout");
    return checkout &&
      this.repo(snapshot).verifyCheckout(checkout, text(snapshot.data, "base"))
      ? checkout
      : undefined;
  }

  async checkoutStatus(
    snapshot: FlowSnapshot,
  ): Promise<WorktreeCheckoutStatus | undefined> {
    const checkout = text(snapshot.data, "checkout");
    const base = text(snapshot.data, "base");
    if (!checkout || !base) return undefined;
    try {
      return await this.runGit(
        snapshot,
        "checkoutStatus",
        checkout,
        base,
        text(snapshot.data, "base_ref") || undefined,
      );
    } catch {
      return undefined;
    }
  }

  private repo(snapshot: FlowSnapshot): WorktreeGit {
    checkWorktreeRepository(this.session, snapshot, this.repository);
    let git = this.git.get(snapshot.id);
    if (!git) {
      git = new WorktreeGit(
        this.repository,
        resolveWorktreeStorageRoot(this.session, snapshot),
        snapshot.data.checkout ? "open" : "create",
      );
      this.git.set(snapshot.id, git);
    }
    return git;
  }

  private runGit<K extends GitOperation>(
    snapshot: FlowSnapshot,
    operation: K,
    ...args: Parameters<WorktreeGit[K]>
  ) {
    checkWorktreeRepository(this.session, snapshot, this.repository);
    return this.jobs.run(
      this.repository,
      resolveWorktreeStorageRoot(this.session, snapshot),
      operation,
      ...args,
    );
  }

  private blocked(
    run: (context: FlowContext) => FlowTransition | Promise<FlowTransition>,
  ): (context: FlowContext) => Promise<FlowTransition> {
    return async (context) => {
      context.signal?.throwIfAborted();
      try {
        return await run(context);
      } catch (error) {
        context.signal?.throwIfAborted();
        return { event: "blocked", detail: errorMessage(error) };
      }
    };
  }

  private bindings(): FlowBindings {
    const provision = this.blocked(
      async ({ snapshot }): Promise<FlowTransition> => {
        const { data } = snapshot;
        this.repo(snapshot);
        const created = await this.runGit(
          snapshot,
          "provisionDetachedFromRef",
          text(data, "base_ref"),
          text(data, "base"),
          snapshot.id,
        );
        if (!created)
          return {
            event: "blocked",
            detail:
              "The selected branch or tag changed before the worktree was created. Run /worktree again.",
          };
        return {
          event: "created",
          data: { checkout: created.checkout, branch: created.branch },
        };
      },
    );
    return {
      presentQuestion: ({ question, searchKey }, { state }) => {
        if (!searchKey) {
          question.presentation = {
            ...question.presentation,
            actionButtons: true,
          };
          delete question.presentation.customLabel;
        }
        if (state === "confirm_discard") {
          question.presentation = {
            ...question.presentation,
            requireSelection: true,
          };
        }
        return question;
      },
      actions: {
        "worktree.provision": {
          run: provision,
          resume: ({ snapshot }) => {
            const existing = this.repo(snapshot).existingCheckout(
              text(snapshot.data, "base"),
            );
            return existing
              ? {
                  event: "created",
                  data: {
                    checkout: existing.checkout,
                    branch: existing.branch,
                  },
                }
              : "retry";
          },
        },
        "worktree.clean_integrated": {
          run: ({ snapshot }) => {
            const result = this.cleanIntegrated(snapshot, false);
            if (result === "retry")
              throw new Error("Unexpected retry while cleaning worktree.");
            return result;
          },
          resume: ({ snapshot }) => this.cleanIntegrated(snapshot, true),
        },
        "worktree.delete_worktree": {
          run: ({ snapshot }) => this.deleteWorktree(snapshot, false),
          resume: ({ snapshot }) => this.deleteWorktree(snapshot, true),
        },
      },
      requirements: {
        resolved_base_commit: ({ snapshot }) =>
          Boolean(text(snapshot.data, "base")) || {
            detail: "Select a base revision.",
          },
        verified_worktree_scope: ({ snapshot }) =>
          Boolean(this.verifiedCheckout(snapshot)) || {
            detail: "The managed checkout could not be verified.",
          },
        informed_discard_question: ({ snapshot }) => {
          const discard =
            snapshot.pending?.kind === "question"
              ? snapshot.pending.prompt.options.discard
              : undefined;
          return (
            !discard ||
            Boolean(
              discard.data?.discard_approval && discard.data.discard_summary,
            ) || {
              event: "refresh",
              detail: "Review what will be deleted before confirming.",
            }
          );
        },
      },
      commandScopes: {},
      decoders: {},
      questions: buildWorktreeQuestions(async (snapshot) =>
        this.discardReview(
          snapshot,
          await this.runGit(
            snapshot,
            "changeSnapshot",
            snapshot.id,
            text(snapshot.data, "checkout"),
            text(snapshot.data, "base"),
          ),
        ),
      ),
    };
  }
}
