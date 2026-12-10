import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentTool, ToolApprovalRequest, ToolResult } from "@axiom/core";
import { broadcastDefaults } from "@axiom/settings";
import {
  analyzeCoordination,
  formatCoordinationPromptBlock,
  formatSubscriptionKey,
  type BroadcastEvent,
  type CoordInboxEntry,
  type CoordSubscription,
  type CoordinationAnalysis,
  type SharedBroadcast,
  type SubscriptionDecision,
  type WorktreeCoordPayload,
  type WorktreeCoordStatus,
} from "../broadcast/shared_broadcast.ts";
import type { SessionStore } from "../session/session.ts";
import { activeWorktree, WorktreeFlow } from "./worktree.ts";
import {
  integrateCommitIntoMain,
  packageWorktreeCommit,
  previewMainCoordination,
  promoteCommitToBranch,
  readCurrentBranchRef,
  readDirtyPaths,
  resolveRepoCommit,
  syncWorktreeToMain,
  undoMainIntegration,
  type IntegrateMainResult,
  type MainCoordinationPreview,
  type SyncWorktreeResult,
} from "./worktree_coord_git.ts";
import {
  errorMessage,
  line,
  resolveWorktreeStorageRoot,
  shortBranch,
  text,
} from "./worktree_helpers.ts";

const { subscriptionApprovalTimeoutMs } = broadcastDefaults;

export interface WorktreeCoordinatorOptions {
  session: SessionStore;
  repositoryRoot: string;
  getBroadcast: () => SharedBroadcast | undefined;
  lockDir?: string;
  onChange?: () => void;
  writersBusy?: () => boolean;
  /** Approval callback (35s countdown; timeout or decline = stay unsubscribed; "defer" = UI busy, keep undecided). */
  requestApproval?: (
    request: ToolApprovalRequest,
    signal?: AbortSignal,
  ) => Promise<boolean | "defer">;
  /** Override 35s subscription approval countdown (mainly for tests). */
  subscriptionTimeoutMs?: number;
}

export interface WorktreeCoordSummary {
  role: "main" | "worktree";
  behindMain?: number;
  mergeStatus?: MainCoordinationPreview["mergeStatus"];
  /** Conflict status is unknown when the preview failed. */
  previewError?: string;
  conflictFiles?: string[];
  dirtyOverlap?: string[];
  pathOverlaps: number;
  pendingReadyForMain: number;
  pendingTotal: number;
  subscribedCount: number;
  declinedCount: number;
  subscriptions: string[];
  declined: string[];
}

function fail(content: string): ToolResult {
  return { isError: true, content };
}

function defaultLockDir(): string {
  return path.join(homedir(), ".axiom", "locks");
}

/**
 * Optimistic, low-chatter coordinator for Main and Worktree sessions:
 * - Zero automatic subscriptions and zero status-change broadcasts.
 * - 35s countdown approval for opting in (timeout/deny permanently mutes; /worktree sub opts in later).
 * - Deterministic commit-only sync and atomic Main-side Fast-Forward integration.
 */
/** Run a best-effort step after the main action succeeded, recording a failure. */
async function followUpStep(
  warnings: string[],
  step: string,
  run: () => unknown,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    warnings.push(`${step} failed: ${errorMessage(error)}`);
  }
}

type InboxEntryOf<K extends WorktreeCoordPayload["kind"]> = CoordInboxEntry & {
  payload: Extract<WorktreeCoordPayload, { kind: K }>;
};

export class WorktreeCoordinator {
  readonly repositoryRoot: string;
  private readonly session: SessionStore;
  private readonly getBroadcast: () => SharedBroadcast | undefined;
  private readonly lockDir: string;
  private readonly onChange?: () => void;
  private readonly writersBusy?: () => boolean;
  private readonly requestApproval?: WorktreeCoordinatorOptions["requestApproval"];
  private readonly subscriptionTimeoutMs: number;

  private subscriptions: CoordSubscription[] = [];
  private readonly declinedTargets = new Set<string>();
  private readonly pendingApprovals = new Map<
    string,
    Promise<"subscribed" | "declined" | "deferred">
  >();
  private lastAnalysis: CoordinationAnalysis | undefined;
  private lastPreview: MainCoordinationPreview | undefined;
  private lastPreviewError: string | undefined;
  private lastSelfStatus: WorktreeCoordStatus | undefined;
  private lastMainUndo:
    { targetRef: string; prevHead: string; mainCommit: string } | undefined;

  constructor(options: WorktreeCoordinatorOptions) {
    this.session = options.session;
    this.repositoryRoot = realpathSync.native(options.repositoryRoot);
    this.getBroadcast = options.getBroadcast;
    this.lockDir = options.lockDir ?? defaultLockDir();
    this.onChange = options.onChange;
    this.writersBusy = options.writersBusy;
    this.requestApproval = options.requestApproval;
    this.subscriptionTimeoutMs =
      options.subscriptionTimeoutMs ?? subscriptionApprovalTimeoutMs;
  }

  listSubscriptions(): CoordSubscription[] {
    return [...this.subscriptions];
  }

  listDeclined(): string[] {
    return [...this.declinedTargets].sort();
  }

  getSubscriptionDecision(sub: CoordSubscription): SubscriptionDecision {
    const key = formatSubscriptionKey(sub);
    if (this.subscriptions.some((s) => formatSubscriptionKey(s) === key)) {
      return "subscribed";
    }
    return this.declinedTargets.has(key) ? "declined" : "undecided";
  }

  /** Explicitly subscribe (supports delayed opt-in even after prior decline/timeout). */
  subscribe(sub: CoordSubscription): boolean {
    const key = formatSubscriptionKey(sub);
    this.declinedTargets.delete(key);
    if (this.subscriptions.some((s) => formatSubscriptionKey(s) === key)) {
      return false;
    }
    this.subscriptions.push(sub);
    this.onChange?.();
    return true;
  }

  /** Unsubscribe and mark declined so this target stays muted until explicitly re-subscribed. */
  unsubscribe(sub: CoordSubscription): boolean {
    const key = formatSubscriptionKey(sub);
    const before = this.subscriptions.length;
    this.subscriptions = this.subscriptions.filter(
      (s) => formatSubscriptionKey(s) !== key,
    );
    const addedDecline = !this.declinedTargets.has(key);
    this.declinedTargets.add(key);
    if (this.subscriptions.length !== before || addedDecline) {
      this.onChange?.();
    }
    return this.subscriptions.length !== before;
  }

  /** Mark target permanently declined until explicit delayed subscribe(). */
  decline(sub: CoordSubscription): void {
    const key = formatSubscriptionKey(sub);
    this.subscriptions = this.subscriptions.filter(
      (s) => formatSubscriptionKey(s) !== key,
    );
    if (!this.declinedTargets.has(key)) {
      this.declinedTargets.add(key);
      this.onChange?.();
    }
  }

  /**
   * Prompt user once with a 35s countdown approval to subscribe to a target.
   * - Timeout or denial -> permanently "declined" (muted, no re-prompt).
   * - Approval -> permanently "subscribed" (follows future notices).
   * - UI busy ("defer") -> stays "undecided" so the user can be asked when idle.
   */
  async requestSubscriptionApproval(
    sub: CoordSubscription,
    info: { targetLabel: string; justification: string },
  ): Promise<"subscribed" | "declined" | "deferred"> {
    const existing = this.getSubscriptionDecision(sub);
    if (existing !== "undecided") return existing;
    const key = formatSubscriptionKey(sub);
    const inFlight = this.pendingApprovals.get(key);
    if (inFlight) return inFlight;

    const promise = (async (): Promise<
      "subscribed" | "declined" | "deferred"
    > => {
      if (!this.requestApproval) {
        this.decline(sub);
        return "declined";
      }
      const timeoutMs = Math.max(50, this.subscriptionTimeoutMs);
      const deadlineAt = Date.now() + timeoutMs;
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      timer.unref?.();
      let outcome: boolean | "defer" = false;
      try {
        outcome = await this.requestApproval(
          {
            kind: "worktree_subscription",
            target: key,
            targetLabel: info.targetLabel,
            justification: info.justification,
            timeoutMs,
            deadlineAt,
          },
          controller.signal,
        );
      } catch {
        outcome = false;
      } finally {
        clearTimeout(timer);
      }
      if (outcome === "defer" && !timedOut && !controller.signal.aborted) {
        return "deferred";
      }
      if (outcome === true && !timedOut && !controller.signal.aborted) {
        this.subscribe(sub);
        return "subscribed";
      }
      this.decline(sub);
      return "declined";
    })().finally(() => {
      this.pendingApprovals.delete(key);
    });

    this.pendingApprovals.set(key, promise);
    return promise;
  }

  /**
   * Gate incoming cross-session notices:
   * - Declined targets -> ignored silently.
   * - Subscribed targets -> concise 1-line notice.
   * - Undecided targets -> ask once with 35s countdown (default = don't subscribe).
   */
  async handleIncomingEvent(
    event: BroadcastEvent,
  ): Promise<{ action: "ignored" } | { action: "notify"; line: string }> {
    if (
      event.type !== "coord_notification" &&
      event.type !== "coord_inbox_delivery"
    ) {
      return { action: "ignored" };
    }

    const senderId =
      event.type === "coord_notification"
        ? event.senderId
        : event.delivery.senderId;
    const summary =
      event.type === "coord_notification"
        ? event.summary
        : event.delivery.summary;
    const payload =
      event.type === "coord_notification"
        ? event.payload
        : event.delivery.payload;
    const isMainEvent =
      payload.kind === "main_advanced" || payload.kind === "integration_reply";
    const targetSub: CoordSubscription = isMainEvent
      ? { kind: "main" }
      : { kind: "session", conversationId: senderId };
    const sessionSub: CoordSubscription = {
      kind: "session",
      conversationId: senderId,
    };

    if (
      this.getSubscriptionDecision(targetSub) === "declined" ||
      this.getSubscriptionDecision(sessionSub) === "declined"
    ) {
      return { action: "ignored" };
    }

    const alreadySubscribed =
      this.getSubscriptionDecision(targetSub) === "subscribed" ||
      this.getSubscriptionDecision(sessionSub) === "subscribed";

    if (!alreadySubscribed) {
      const targetLabel = isMainEvent ? `main (${senderId})` : senderId;
      const decision = await this.requestSubscriptionApproval(targetSub, {
        targetLabel,
        justification: `[${payload.kind}] ${summary}`,
      });
      if (decision !== "subscribed") {
        return { action: "ignored" };
      }
    }

    const suffix =
      event.type === "coord_inbox_delivery" ? " (use /worktree inbox)" : "";
    return {
      action: "notify",
      line: `[Worktree · ${payload.kind}] from ${senderId}: ${summary}${suffix}`,
    };
  }

  /** If an online main session exists and `main` is still undecided, offer 35s opt-in once. */
  async offerMainSubscriptionIfOnline(): Promise<
    "subscribed" | "declined" | "skipped"
  > {
    if (this.getSubscriptionDecision({ kind: "main" }) !== "undecided") {
      return "skipped";
    }
    const broadcast = this.getBroadcast();
    if (!broadcast || !this.requestApproval) return "skipped";
    try {
      const { peers } = await broadcast.listCoordPeers();
      const onlineMain = peers.find(
        (p) => p.availability === "ready" && p.status?.role === "main",
      );
      if (!onlineMain) return "skipped";
      const decision = await this.requestSubscriptionApproval(
        { kind: "main" },
        {
          targetLabel: `main (${onlineMain.conversationId})`,
          justification:
            "Follow main commits and notices in this worktree (decline or wait 35s to stay unsubscribed).",
        },
      );
      return decision === "deferred" ? "skipped" : decision;
    } catch {
      return "skipped";
    }
  }

  private computeSelfStatus(): {
    selfStatus: WorktreeCoordStatus;
    preview?: MainCoordinationPreview;
    previewError?: string;
  } {
    const active = activeWorktree(this.session);
    const titleSummary = this.session.title?.trim() || undefined;

    if (active && active.state === "work") {
      const checkout = text(active.data, "checkout");
      const baseCommit = text(active.data, "base");
      let targetRef = text(active.data, "base_ref");
      let preview: MainCoordinationPreview | undefined;
      let previewError: string | undefined;
      try {
        if (!checkout || !baseCommit) {
          throw new Error("The worktree checkout or base commit is missing.");
        }
        targetRef ||= readCurrentBranchRef(this.repositoryRoot) || "HEAD";
        preview = previewMainCoordination({
          repositoryRoot: this.repositoryRoot,
          checkout,
          scratchParent: resolveWorktreeStorageRoot(this.session, active),
          baseCommit,
          targetRef,
        });
      } catch (error) {
        previewError = `Merge preview failed. Conflict status is unknown. ${line(errorMessage(error), 600)}`;
      }
      const stage: WorktreeCoordStatus["stage"] =
        preview?.mergeStatus === "conflict"
          ? "needs_sync"
          : preview && this.lastSelfStatus?.stage === "ready_for_main"
            ? "ready_for_main"
            : "working";
      return {
        selfStatus: {
          role: "worktree",
          ...(targetRef ? { targetRef } : {}),
          ...(baseCommit ? { baseCommit } : {}),
          ...(preview?.mainHead ? { head: preview.mainHead } : {}),
          stage,
          ...(preview
            ? { touchedPaths: preview.wtTouchedPaths.slice(0, 256) }
            : {}),
          ...(titleSummary ? { summary: titleSummary } : {}),
        },
        preview,
        previewError,
      };
    }

    const branchRef = readCurrentBranchRef(this.repositoryRoot);
    const head = resolveRepoCommit(this.repositoryRoot, branchRef ?? "HEAD");
    let dirtyPaths: string[] = [];
    try {
      // Red Line 2: read path names ONLY, never file contents.
      dirtyPaths = readDirtyPaths(this.repositoryRoot).slice(0, 256);
    } catch {
      dirtyPaths = [];
    }
    return {
      selfStatus: {
        role: "main",
        ...(branchRef ? { targetRef: branchRef } : {}),
        ...(head ? { head } : {}),
        dirtyPaths,
        ...(titleSummary ? { summary: titleSummary } : {}),
      },
    };
  }

  /** Refresh live Git radar, local status snapshot, subscribed peers, and inbox deliveries. */
  async refresh(): Promise<{
    selfStatus: WorktreeCoordStatus;
    preview?: MainCoordinationPreview;
    previewError?: string;
    analysis: CoordinationAnalysis;
  }> {
    const { selfStatus, preview, previewError } = this.computeSelfStatus();
    this.lastSelfStatus = selfStatus;
    this.lastPreview = preview;
    this.lastPreviewError = previewError;

    const broadcast = this.getBroadcast();
    let peers: Awaited<ReturnType<SharedBroadcast["listCoordPeers"]>>["peers"] =
      [];
    let pendingDeliveries: CoordInboxEntry[] = [];
    if (broadcast) {
      try {
        broadcast.setCoordStatus(selfStatus);
      } catch {
        // Best-effort local status store.
      }
      try {
        peers = (await broadcast.listCoordPeers()).peers;
      } catch {
        peers = [];
      }
      try {
        pendingDeliveries = broadcast.listCoordInbox();
      } catch {
        pendingDeliveries = [];
      }
    }

    const analysis = analyzeCoordination({
      selfStatus,
      subscriptions: this.listSubscriptions(),
      declinedTargets: this.declinedTargets,
      peers,
      pendingDeliveries,
    });
    this.lastAnalysis = analysis;
    this.onChange?.();
    return { selfStatus, preview, previewError, analysis };
  }

  getCachedSummary(): WorktreeCoordSummary | undefined {
    if (!this.lastSelfStatus) return undefined;
    const analysis = this.lastAnalysis;
    const preview = this.lastPreview;
    const pending = analysis?.pendingDeliveries ?? [];
    const pendingReadyForMain = pending.filter(
      (entry) => entry.payload.kind === "ready_for_main",
    ).length;
    return {
      role: this.lastSelfStatus.role,
      ...(this.lastPreviewError ? { previewError: this.lastPreviewError } : {}),
      ...(preview
        ? {
            behindMain: preview.behindMain,
            mergeStatus: preview.mergeStatus,
            conflictFiles: preview.conflictFiles,
            dirtyOverlap: preview.dirtyOverlap,
          }
        : {}),
      pathOverlaps: analysis?.pathOverlaps.length ?? 0,
      pendingReadyForMain,
      pendingTotal: pending.length,
      subscribedCount: analysis?.subscribedPeers.length ?? 0,
      declinedCount: this.declinedTargets.size,
      subscriptions: this.listSubscriptions().map(formatSubscriptionKey),
      declined: this.listDeclined(),
    };
  }

  /** Bounded runtime context injected into the Agent only when active notices/drift exist. */
  promptInstructions(): string {
    const parts: string[] = [];
    if (this.lastPreviewError) parts.push(this.lastPreviewError);
    const preview = this.lastPreview;
    if (preview) {
      const refLabel = shortBranch(preview.targetRef) || preview.targetRef;
      if (preview.mergeStatus === "conflict") {
        parts.push(
          `Main drift: ${refLabel} moved ${preview.behindMain} commit(s) ahead (${preview.mainHead.slice(0, 10)}) with CONFLICT in ${preview.conflictFiles.join(", ")}. Run worktree_sync or resolve in isolation before handing off.`,
        );
      } else if (preview.behindMain > 0) {
        parts.push(
          `Main drift: ${refLabel} is ${preview.behindMain} commit(s) ahead (${preview.mainHead.slice(0, 10)}), clean merge preview. Use worktree_sync when ready to align.`,
        );
      }
      if (preview.dirtyOverlap.length) {
        parts.push(
          `Main dirty paths (names only): uncommitted edits in ${preview.dirtyOverlap.join(", ")} overlap this worktree; integration will refuse overwriting them until saved/committed.`,
        );
      }
    }
    if (this.lastAnalysis) {
      const block = formatCoordinationPromptBlock(this.lastAnalysis);
      if (block) parts.push(block);
    }
    if (!parts.length) return "";
    return `## Worktree coordination\n${parts.join("\n")}`;
  }

  /** Deterministically align active worktree to latest committed main HEAD. */
  async syncFromMain(): Promise<SyncWorktreeResult> {
    if (this.writersBusy?.()) {
      throw new Error(
        "Wait for running command jobs and task graphs to finish before syncing the worktree.",
      );
    }
    const active = activeWorktree(this.session);
    if (!active || active.state !== "work") {
      throw new Error("No active worktree in Work stage to sync.");
    }
    const checkout = text(active.data, "checkout");
    const baseCommit = text(active.data, "base");
    const targetRef =
      text(active.data, "base_ref") ||
      readCurrentBranchRef(this.repositoryRoot) ||
      "HEAD";
    const storageRoot = resolveWorktreeStorageRoot(this.session, active);
    const result = syncWorktreeToMain({
      repositoryRoot: this.repositoryRoot,
      checkout,
      scratchParent: storageRoot,
      baseCommit,
      targetRef,
      refKey: active.id,
    });
    if (result.status === "synced") {
      const flow = new WorktreeFlow(this.session, this.repositoryRoot);
      await flow.syncBase(
        active,
        result.newBase,
        `Aligned worktree base to ${shortBranch(targetRef)}@${result.newBase.slice(0, 10)}.`,
      );
      await this.refresh();
    }
    return result;
  }

  /** Package worktree changes into an immutable commit and notify Main Session (or direct fallback). */
  async submitReadyForMain(params: {
    summary?: string;
    verification?: string;
    notes?: string;
    directFallback?: boolean;
  }): Promise<
    | {
        mode: "notified_main";
        commit: string;
        baseCommit: string;
        changedPaths: string[];
        recipients: number;
        onlineMainIds: string[];
        messageId: string;
      }
    | {
        mode: "integrated_direct";
        commit: string;
        integration: IntegrateMainResult;
        cleaned: boolean;
      }
  > {
    if (this.writersBusy?.()) {
      throw new Error(
        "Wait for running command jobs and task graphs to finish before submitting for main.",
      );
    }
    const active = activeWorktree(this.session);
    if (!active || active.state !== "work") {
      throw new Error("No active worktree in Work stage.");
    }
    const checkout = text(active.data, "checkout");
    const baseCommit = text(active.data, "base");
    const targetRef =
      text(active.data, "base_ref") ||
      readCurrentBranchRef(this.repositoryRoot) ||
      "refs/heads/main";
    const storageRoot = resolveWorktreeStorageRoot(this.session, active);
    const summary =
      params.summary?.trim() ||
      this.session.title?.trim() ||
      "Worktree changes ready for main";

    const broadcast = this.getBroadcast();
    if (!broadcast && !params.directFallback) {
      throw new Error(
        "Cross-session broadcast is unavailable, so the main session cannot be notified. No commit was packaged. Use /worktree ready --direct to integrate through the Host gate instead.",
      );
    }

    const packaged = packageWorktreeCommit({
      repositoryRoot: this.repositoryRoot,
      checkout,
      scratchParent: storageRoot,
      baseCommit,
      refKey: active.id,
      summary,
    });

    let onlineMainIds: string[] = [];
    if (broadcast) {
      try {
        const { peers } = await broadcast.listCoordPeers();
        onlineMainIds = peers
          .filter(
            (peer) =>
              peer.availability === "ready" && peer.status?.role === "main",
          )
          .map((peer) => peer.conversationId);
      } catch {
        onlineMainIds = [];
      }
    }

    // Without broadcast, the check above guarantees a direct fallback was requested.
    if (!broadcast || (params.directFallback && onlineMainIds.length === 0)) {
      const integration = integrateCommitIntoMain({
        repositoryRoot: this.repositoryRoot,
        lockDir: this.lockDir,
        commit: packaged.commit,
        baseCommit: packaged.baseCommit,
        targetRef,
        commitMessage: summary,
        undoId: active.id,
      });
      let cleaned = false;
      if (integration.ok) {
        this.lastMainUndo = {
          targetRef: integration.targetRef,
          prevHead: integration.prevHead,
          mainCommit: integration.mainCommit,
        };
        if (broadcast) {
          try {
            await broadcast.notifyCoord(
              "*",
              `Main advanced to ${integration.mainCommit.slice(0, 10)}: ${summary}`,
              {
                kind: "main_advanced",
                targetRef: integration.targetRef,
                prevHead: integration.prevHead,
                newHead: integration.mainCommit,
                summary,
                changedPaths: integration.changedPaths,
                sourceSessionId: this.session.header.id,
              },
            );
          } catch {
            // Best-effort notification.
          }
        }
        const flow = new WorktreeFlow(this.session, this.repositoryRoot);
        const next = await flow.markIntegrated(active, summary, undefined, {
          landedCommit: integration.mainCommit,
          packagedCommit: packaged.commit,
        });
        const finalized = await flow.runner.run(next.id);
        cleaned = finalized.status === "ended";
        await this.refresh();
      }
      return {
        mode: "integrated_direct",
        commit: packaged.commit,
        integration,
        cleaned,
      };
    }

    const selection = onlineMainIds.length > 0 ? onlineMainIds.join(",") : "*";
    let sent: Awaited<ReturnType<typeof broadcast.sendDurableCoord>>;
    try {
      sent = await broadcast.sendDurableCoord(
        selection,
        `Ready for ${shortBranch(targetRef)} (${packaged.commit.slice(0, 10)}, ${packaged.changedPaths.length} files): ${summary}`,
        {
          kind: "ready_for_main",
          commit: packaged.commit,
          baseCommit: packaged.baseCommit,
          targetRef,
          summary,
          changedPaths: packaged.changedPaths,
          ...(params.verification ? { verification: params.verification } : {}),
          ...(params.notes ? { notes: params.notes } : {}),
        },
      );
    } catch (error) {
      throw new Error(
        `Worktree commit ${packaged.commit.slice(0, 10)} was packaged (${packaged.changedPaths.length} file(s)), but notifying the main session failed: ${errorMessage(error)}. Inspect worktree status before retrying.`,
      );
    }
    if (this.lastSelfStatus) {
      this.lastSelfStatus = {
        ...this.lastSelfStatus,
        stage: "ready_for_main",
        head: packaged.commit,
      };
    }
    await this.refresh();
    return {
      mode: "notified_main",
      commit: packaged.commit,
      baseCommit: packaged.baseCommit,
      changedPaths: packaged.changedPaths,
      recipients: sent.recipients,
      onlineMainIds,
      messageId: sent.messageId,
    };
  }

  /** Promote the active worktree's state to a real `refs/heads/<branchName>` branch on demand. */
  promoteToBranch(
    branchName: string,
    summary?: string,
  ): { branch: string; commit: string } {
    const active = activeWorktree(this.session);
    if (!active || active.state !== "work") {
      throw new Error("No active worktree in Work stage.");
    }
    const checkout = text(active.data, "checkout");
    const baseCommit = text(active.data, "base");
    const storageRoot = resolveWorktreeStorageRoot(this.session, active);
    let commit = resolveRepoCommit(this.repositoryRoot, baseCommit)!;
    try {
      const packaged = packageWorktreeCommit({
        repositoryRoot: this.repositoryRoot,
        checkout,
        scratchParent: storageRoot,
        baseCommit,
        refKey: active.id,
        summary: summary?.trim() || `Worktree branch ${branchName}`,
      });
      commit = packaged.commit;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.includes("No changes in this worktree")
      ) {
        throw error;
      }
    }
    const branch = promoteCommitToBranch({
      repositoryRoot: this.repositoryRoot,
      commit,
      branchName,
    });
    return { branch, commit };
  }

  /** Send a short durable notice to one session or all sessions in the repository group. */
  async sendNotice(params: {
    recipients: string;
    text: string;
    relatedPaths?: string[];
  }): Promise<{ recipients: number; messageId: string }> {
    const broadcast = this.getBroadcast();
    if (!broadcast) {
      throw new Error(
        "Cross-session broadcast is unavailable in this session.",
      );
    }
    const trimmed = params.text.trim();
    if (!trimmed) throw new Error("Notice text cannot be empty.");
    const sent = await broadcast.sendDurableCoord(params.recipients, trimmed, {
      kind: "notice",
      text: trimmed,
      ...(params.relatedPaths?.length
        ? { relatedPaths: params.relatedPaths }
        : {}),
    });
    return { recipients: sent.recipients, messageId: sent.messageId };
  }

  listInbox(): CoordInboxEntry[] {
    return this.getBroadcast()?.listCoordInbox() ?? [];
  }

  /** Resolve a delivery ID, a sender ID, or a prefix of either to exactly one pending delivery. */
  private resolveInboxEntry<K extends WorktreeCoordPayload["kind"]>(
    selector: string,
    kind: K,
  ): InboxEntryOf<K> {
    const entries = this.listInbox().filter(
      (entry): entry is InboxEntryOf<K> => entry.payload.kind === kind,
    );
    if (entries.length === 0)
      throw new Error(`No pending ${kind} deliveries in inbox.`);
    const trimmed = selector.trim();
    const exact = entries.find((entry) => entry.deliveryId === trimmed);
    if (exact) return exact;
    const matches = entries.filter(
      (entry) =>
        entry.deliveryId.startsWith(trimmed) ||
        entry.senderId.startsWith(trimmed),
    );
    if (matches.length === 1) return matches[0]!;
    const list = (matches.length > 0 ? matches : entries)
      .map((entry) => `${entry.deliveryId} (from ${entry.senderId})`)
      .join(", ");
    throw new Error(
      matches.length > 1
        ? `${matches.length} pending ${kind} deliveries match${trimmed ? ` '${trimmed}'` : ""}. Specify one delivery ID: ${list}.`
        : `No pending ${kind} delivery matches '${trimmed}'. Pending: ${list}.`,
    );
  }

  /** Main-side atomic Fast-Forward integration of a pending `ready_for_main` delivery. */
  async integrateDelivery(
    idOrPrefix: string,
    options: { commitMessage?: string } = {},
  ): Promise<{
    entry: CoordInboxEntry;
    result: IntegrateMainResult;
    /** Follow-up steps that failed after a successful integration. */
    warnings?: string[];
  }> {
    if (activeWorktree(this.session)) {
      throw new Error(
        "Integration into main must be executed from the main session (not inside a worktree).",
      );
    }
    const entry = this.resolveInboxEntry(idOrPrefix, "ready_for_main");
    const payload = entry.payload;
    const result = integrateCommitIntoMain({
      repositoryRoot: this.repositoryRoot,
      lockDir: this.lockDir,
      commit: payload.commit,
      baseCommit: payload.baseCommit,
      targetRef: payload.targetRef,
      commitMessage: options.commitMessage ?? payload.summary,
      undoId: entry.senderId,
    });

    const warnings: string[] = [];
    if (result.ok) {
      this.lastMainUndo = {
        targetRef: result.targetRef,
        prevHead: result.prevHead,
        mainCommit: result.mainCommit,
      };
      const broadcast = this.getBroadcast();
      if (broadcast) {
        await followUpStep(warnings, "Acknowledging the delivery", () =>
          broadcast.acknowledgeCoord(entry.deliveryId),
        );
        await followUpStep(warnings, "Notifying the sender", () =>
          broadcast.sendDurableCoord(
            entry.senderId,
            `Integrated into ${shortBranch(result.targetRef)} at ${result.mainCommit.slice(0, 10)}.`,
            {
              kind: "integration_reply",
              deliveryId: entry.deliveryId,
              status: "integrated",
              mainCommit: result.mainCommit,
            },
          ),
        );
        await followUpStep(warnings, "Notifying peers", () =>
          broadcast.notifyCoord(
            "*",
            `Main advanced to ${result.mainCommit.slice(0, 10)}: ${payload.summary}`,
            {
              kind: "main_advanced",
              targetRef: result.targetRef,
              prevHead: result.prevHead,
              newHead: result.mainCommit,
              summary: payload.summary,
              changedPaths: result.changedPaths,
              sourceSessionId: entry.senderId,
            },
          ),
        );
      }
      await this.refresh();
    }
    return { entry, result, ...(warnings.length ? { warnings } : {}) };
  }

  /** Main-side review feedback sent back to the originating Worktree Session. */
  async requestChanges(
    idOrPrefix: string,
    feedback: string,
  ): Promise<{
    entry: CoordInboxEntry;
    recipients: number;
    /** Follow-up steps that failed after the feedback was sent. */
    warnings?: string[];
  }> {
    const broadcast = this.getBroadcast();
    if (!broadcast) {
      throw new Error("Cross-session broadcast is unavailable.");
    }
    const entry = this.resolveInboxEntry(idOrPrefix, "ready_for_main");
    const trimmed = feedback.trim();
    if (!trimmed) throw new Error("Feedback message cannot be empty.");
    // Send durable feedback before acknowledging the inbox entry so a send failure
    // never drops the pending delivery from the main inbox.
    const sent = await broadcast.sendDurableCoord(
      entry.senderId,
      `Changes requested: ${trimmed}`,
      {
        kind: "integration_reply",
        deliveryId: entry.deliveryId,
        status: "needs_changes",
        feedback: trimmed,
      },
    );
    const warnings: string[] = [];
    await followUpStep(warnings, "Acknowledging the delivery", () =>
      broadcast.acknowledgeCoord(entry.deliveryId),
    );
    await this.refresh();
    return {
      entry,
      recipients: sent.recipients,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  /** Safely undo the most recent main integration if main has not moved and has no dirty overlap. */
  async undoLastIntegration(): Promise<IntegrateMainResult> {
    if (!this.lastMainUndo) {
      throw new Error(
        "No recent integration into main to undo in this session.",
      );
    }
    const { targetRef, prevHead, mainCommit } = this.lastMainUndo;
    const result = undoMainIntegration({
      repositoryRoot: this.repositoryRoot,
      lockDir: this.lockDir,
      targetRef,
      expectedMainCommit: mainCommit,
      prevHead,
    });
    if (result.ok) {
      this.lastMainUndo = undefined;
      const broadcast = this.getBroadcast();
      if (broadcast) {
        try {
          await broadcast.notifyCoord(
            "*",
            `Main reverted to ${prevHead.slice(0, 10)} (undo integration).`,
            {
              kind: "main_advanced",
              targetRef,
              prevHead: mainCommit,
              newHead: prevHead,
              summary: "Reverted previous integration",
              changedPaths: result.changedPaths,
            },
          );
        } catch {
          // Best-effort notification.
        }
      }
      await this.refresh();
    }
    return result;
  }

  acknowledge(deliveryId: string): boolean {
    const broadcast = this.getBroadcast();
    if (!broadcast) throw new Error("Cross-session broadcast is unavailable.");
    const ok = broadcast.acknowledgeCoord(deliveryId);
    this.onChange?.();
    return ok;
  }

  /**
   * Build role-scoped minimal Agent tools (3 tools per role):
   * - Worktree: worktree_sync, worktree_ready, worktree_notify
   * - Main:     worktree_inbox, worktree_integrate, worktree_notify
   */
  createTools(role: "main" | "worktree"): AgentTool<any>[] {
    const notifyTool: AgentTool<any> = {
      name: "worktree_notify",
      description:
        "Send a short cross-session notice to another session ID (or '*') ONLY when coordination is genuinely needed. Keep communication minimal.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", minLength: 1, maxLength: 128 },
          message: { type: "string", minLength: 1, maxLength: 500 },
          related_paths: {
            type: "array",
            items: { type: "string", maxLength: 256 },
            maxItems: 64,
          },
        },
        required: ["target", "message"],
        additionalProperties: false,
      },
      execute: async (args: {
        target: string;
        message: string;
        related_paths?: string[];
      }) => {
        try {
          const res = await this.sendNotice({
            recipients: args.target,
            text: args.message,
            relatedPaths: args.related_paths,
          });
          return { content: JSON.stringify(res) };
        } catch (error) {
          return fail(errorMessage(error));
        }
      },
    };

    if (role === "worktree") {
      return [
        {
          name: "worktree_sync",
          description:
            "Deterministically align the active isolated worktree to the latest committed main HEAD (never reads main's uncommitted dirty files). Leaves disk untouched on conflict.",
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
          execute: async () => {
            try {
              return { content: JSON.stringify(await this.syncFromMain()) };
            } catch (error) {
              return fail(errorMessage(error));
            }
          },
        },
        {
          name: "worktree_ready",
          description:
            "Package this worktree's changes into an immutable commit and notify the main session (call ONLY when the user asks to submit or hand off changes).",
          parameters: {
            type: "object",
            properties: {
              summary: { type: "string", minLength: 1, maxLength: 300 },
              verification: { type: "string", maxLength: 300 },
              notes: { type: "string", maxLength: 400 },
            },
            required: ["summary"],
            additionalProperties: false,
          },
          execute: async (args: {
            summary: string;
            verification?: string;
            notes?: string;
          }) => {
            try {
              return {
                content: JSON.stringify(
                  await this.submitReadyForMain({
                    summary: args.summary,
                    verification: args.verification,
                    notes: args.notes,
                  }),
                ),
              };
            } catch (error) {
              return fail(errorMessage(error));
            }
          },
        },
        notifyTool,
      ];
    }

    return [
      {
        name: "worktree_inbox",
        parallelSafe: true,
        description:
          "List pending worktree deliveries/notices and online peers, or acknowledge a delivery by ID.",
        parameters: {
          type: "object",
          properties: {
            ack_delivery_id: { type: "string", maxLength: 128 },
          },
          additionalProperties: false,
        },
        execute: async ({ ack_delivery_id }: { ack_delivery_id?: string }) => {
          try {
            if (ack_delivery_id !== undefined) {
              const trimmed = ack_delivery_id.trim();
              if (!trimmed) {
                return fail(
                  "ack_delivery_id must be a non-empty exact delivery ID from worktree_inbox.",
                );
              }
              return {
                content: JSON.stringify({
                  acknowledged: this.acknowledge(trimmed),
                }),
              };
            }
            const { analysis } = await this.refresh();
            return {
              content: JSON.stringify({
                entries: analysis.pendingDeliveries,
                subscribedPeers: analysis.subscribedPeers,
                pathOverlaps: analysis.pathOverlaps,
              }),
            };
          } catch (error) {
            return fail(errorMessage(error));
          }
        },
      },
      {
        name: "worktree_integrate",
        description:
          "Main-session only: accept (atomically Fast-Forward integrate into main, refusing overlapping dirty files) or request_changes on a pending ready_for_main delivery. Call ONLY when the user explicitly confirms.",
        parameters: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["accept", "request_changes"] },
            delivery_id: { type: "string", minLength: 1, maxLength: 128 },
            commit_message: { type: "string", maxLength: 300 },
            feedback: { type: "string", maxLength: 500 },
          },
          required: ["action", "delivery_id"],
          additionalProperties: false,
        },
        execute: async ({
          action,
          delivery_id,
          commit_message,
          feedback,
        }: {
          action: "accept" | "request_changes";
          delivery_id: string;
          commit_message?: string;
          feedback?: string;
        }) => {
          try {
            if (action === "request_changes") {
              if (!feedback?.trim()) {
                return fail(
                  "feedback is required when action is 'request_changes'.",
                );
              }
              const res = await this.requestChanges(delivery_id, feedback);
              return {
                content: JSON.stringify({
                  deliveryId: res.entry.deliveryId,
                  senderId: res.entry.senderId,
                  recipients: res.recipients,
                  ...(res.warnings ? { warnings: res.warnings } : {}),
                }),
              };
            }
            const { entry, result, warnings } = await this.integrateDelivery(
              delivery_id,
              { commitMessage: commit_message },
            );
            return {
              content: JSON.stringify({
                deliveryId: entry.deliveryId,
                senderId: entry.senderId,
                result,
                ...(warnings ? { warnings } : {}),
              }),
            };
          } catch (error) {
            return fail(errorMessage(error));
          }
        },
      },
      notifyTool,
    ];
  }
}
