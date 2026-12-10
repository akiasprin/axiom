import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type ScheduleOperation,
  SchedulePersistenceUncertainError,
  type ScheduleProposalResult,
  type ScheduleReply,
  type ScheduleReview,
  ScheduleScheduler,
  type ScheduleView,
  validateScheduleSpec,
} from "@axiom/harness/schedules";

export function scheduleStorageDirectory(): string {
  return path.resolve(os.homedir(), ".axiom", "schedules");
}

// Resolve existing ancestors even when the scheduler has yet to create its directory.
export function canonicalStoragePath(directory: string): string {
  try {
    return realpathSync.native(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(
      canonicalStoragePath(path.dirname(directory)),
      path.basename(directory),
    );
  }
}

interface ScheduleHostOptions {
  directory?: string;
  validateScope?: (sessionId: string, filePath: string) => void;
  onDue: (sessionId: string) => void;
  onError?: (error: unknown) => void;
}

interface ScheduleScope {
  sessionId: string;
  filePath: string;
  scheduler: ScheduleScheduler;
  controller: AbortController;
}

function created({ id, nextAt }: ScheduleView): ScheduleProposalResult {
  return { status: "created", id, ...(nextAt === undefined ? {} : { nextAt }) };
}

export class ScheduleHost {
  private readonly options: ScheduleHostOptions;
  private readonly directory: string;
  private scope?: ScheduleScope;
  private closed = false;

  constructor(options: ScheduleHostOptions) {
    this.options = options;
    this.directory = options.directory ?? scheduleStorageDirectory();
  }

  request(sessionId: string, operation: ScheduleOperation): ScheduleReply {
    if (this.closed) throw new Error("Scheduling is unavailable.");
    if (typeof sessionId !== "string" || !sessionId)
      throw new Error("Invalid schedule session ID.");
    if (operation?.kind === "scope") {
      const { filePath } = operation;
      if (typeof filePath !== "string" || !filePath)
        throw new Error("Invalid schedule transcript path.");
      this.options.validateScope?.(sessionId, filePath);
      const previous = this.scope;
      if (previous?.sessionId === sessionId) {
        if (previous.filePath !== filePath)
          throw new Error(
            "The schedule session is already bound to a transcript.",
          );
        return {};
      }
      const controller = new AbortController();
      const scheduler = new ScheduleScheduler(this.directory, sessionId, {
        onDue: () => {
          if (this.scope?.controller === controller)
            this.options.onDue(sessionId);
        },
        onError: this.options.onError,
      });
      this.scope = { sessionId, filePath, scheduler, controller };
      previous?.controller.abort();
      previous?.scheduler.close();
      return {};
    }
    return this.current(sessionId).scheduler.request(operation);
  }

  async propose(
    sessionId: string,
    spec: unknown,
    requestId: string,
    approve: (review: ScheduleReview, signal?: AbortSignal) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<ScheduleProposalResult> {
    try {
      const { scheduler, controller } = this.current(sessionId);
      const scopeSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;
      const checkActive = () => {
        if (scopeSignal.aborted)
          throw new Error("Schedule approval was interrupted.");
      };
      checkActive();
      const normalized = validateScheduleSpec(spec);
      if (scheduler.findProposal(requestId))
        return created(scheduler.add(normalized, requestId));
      const review = scheduler.review(normalized);
      const reviewedNextAt = review.nextAt;
      const approved = await approve(review, scopeSignal);
      checkActive();
      if (scheduler.findProposal(requestId))
        return created(scheduler.add(normalized, requestId));
      if (!approved)
        return {
          status: "declined",
          reason: "The user declined the schedule.",
        };
      if (normalized.trigger.kind !== "interval") {
        let currentNextAt: string | undefined;
        try {
          currentNextAt = scheduler.review(normalized).nextAt;
        } catch {
          // The reviewed one-time occurrence may have elapsed during approval.
        }
        if (currentNextAt !== reviewedNextAt)
          throw new Error(
            "The first run time you reviewed is no longer available. Propose the schedule again to review an updated run time.",
          );
      }
      return created(scheduler.add(normalized, requestId));
    } catch (error) {
      if (error instanceof SchedulePersistenceUncertainError) {
        return {
          status: "outcome_unknown",
          reason: error.message,
        };
      }
      return {
        status: "unavailable",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const previous = this.scope;
    this.scope = undefined;
    previous?.controller.abort();
    previous?.scheduler.close();
  }

  private current(sessionId: string): ScheduleScope {
    if (this.closed || !this.scope || this.scope.sessionId !== sessionId)
      throw new Error("Scheduling is unavailable for this conversation.");
    return this.scope;
  }
}
