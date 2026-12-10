import type { ServiceTier } from "@axiom/core";
import type { AgentEvent } from "@axiom/harness";
import type { PlanSnapshot, PlanStep } from "@axiom/harness/tools";
import { terminalDefaults } from "@axiom/settings";
import {
  allocateImageId,
  stripTerminalSequences,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { ImagePreview } from "./image_preview.ts";
import { terminalLabel } from "./tool_activity.ts";

type ModelRetry = Extract<AgentEvent, { type: "model_retry" }>;

export function formatModelRetry(retry: ModelRetry, now = Date.now()): string {
  const seconds = Math.ceil((retry.retryAt - now) / 1000);
  const operation =
    retry.operation === "compaction" ? "context compaction" : "model";
  const wait = seconds > 0 ? ` in ${seconds}s` : "";
  return `Retrying ${operation}${wait} (${retry.attempt}/${retry.maxRetries}) · ${retry.reason}`;
}

function compactRate(rate: number): string {
  if (rate >= 1_000_000)
    return `${(Math.floor(rate / 100_000) / 10).toFixed(1)}m`;
  if (rate >= 1_000) return `${(Math.floor(rate / 100) / 10).toFixed(1)}k`;
  return String(rate);
}

function compactTokens(tokens: number): string {
  if (tokens >= 1_000_000)
    return `${(Math.round(tokens / 100_000) / 10).toFixed(1).replace(/\.0$/, "")}m`;
  if (tokens >= 1_000)
    return `${(Math.round(tokens / 100) / 10).toFixed(1).replace(/\.0$/, "")}k`;
  return String(tokens);
}

function requestOutputRate(tokens: number, elapsedMs: number): number | null {
  return Number.isFinite(tokens) &&
    tokens > 0 &&
    Number.isFinite(elapsedMs) &&
    elapsedMs > 0
    ? Math.round((tokens * 1000) / elapsedMs)
    : null;
}

export function isFastTier(tier: ServiceTier | undefined): boolean {
  return tier === "fast" || tier === "priority" || tier === "ultrafast";
}

/** Live run activity. The output rate is an average over the completed request. */
export class RunStatus {
  private readonly now: () => number;
  private active = false;
  private runStartedAt = 0;
  private phase = "Waiting for model";
  private outputRate: number | null = null;
  private rateIsPrevious = true;
  private contextUsed: number | null = null;
  private lastReportedContext: number | null = null;
  private countingContext = false;
  private waitingForUser = false;
  private retry: ModelRetry | null = null;
  private compaction: {
    mode: "server" | "client";
    completedChunks?: number;
    totalChunks?: number;
  } | null = null;
  private planSteps: PlanStep[] = [];
  private planExpiresAt: number | null = null;
  private planPromptNumber = 0;
  private planRevision = 0;
  private preview?: { callId: string; index: number; image: ImagePreview };
  // Reuse one Kitty upload slot for successive previews.
  private previewImageId?: number;
  private readonly calls = new Map<
    string,
    { name: string; startedAt: number; turn: number }
  >();

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  start(): void {
    this.active = true;
    this.runStartedAt = this.now();
    this.phase = "Waiting for model";
    this.rateIsPrevious = true;
    this.contextUsed = null;
    this.countingContext = false;
    this.waitingForUser = false;
    this.retry = null;
    this.compaction = null;
    this.calls.clear();
    this.clearImagePreview();
  }

  get imagePreview(): ImagePreview | undefined {
    return this.preview?.image;
  }

  clearImagePreview(): void {
    this.preview = undefined;
  }

  resetContext(): void {
    this.contextUsed = null;
    this.lastReportedContext = null;
    this.outputRate = null;
    this.rateIsPrevious = true;
  }

  setWaitingForUser(waiting: boolean): void {
    this.waitingForUser = waiting;
  }

  setPlan(plan: PlanSnapshot | undefined): void {
    if (!plan) {
      this.planSteps = [];
      this.planExpiresAt = null;
      this.planPromptNumber = 0;
      this.planRevision = 0;
      return;
    }
    if (plan.revision <= this.planRevision) return;
    this.planRevision = plan.revision;
    this.planPromptNumber = plan.promptNumber;
    this.planSteps = plan.plan.map((step) => ({ ...step }));
    const updatedAt = Date.parse(plan.updatedAt);
    const completionTime = Number.isFinite(updatedAt) ? updatedAt : this.now();
    this.planExpiresAt =
      this.planSteps.length &&
      this.planSteps.every((step) => step.status === "completed")
        ? completionTime + terminalDefaults.completedPlanLifetimeMs
        : null;
  }

  setPlanHistory(plans: readonly PlanSnapshot[]): void {
    this.setPlan(undefined);
    this.setPlan(plans.at(-1));
  }

  private hasVisiblePlan(): boolean {
    return (
      this.planSteps.length > 0 &&
      (this.planExpiresAt === null || this.now() < this.planExpiresAt)
    );
  }

  planLines(width: number, promptCount?: number): string[] {
    if (!this.hasVisiblePlan()) return [];
    const steps = this.planSteps;
    const completed = steps.filter(
      (step) => step.status === "completed",
    ).length;
    const previous =
      promptCount !== undefined && this.planPromptNumber < promptCount
        ? " (previous)"
        : "";
    const lines = [`Plan: ${completed}/${steps.length}${previous}`];
    for (const [index, step] of steps.entries()) {
      const mark =
        step.status === "completed"
          ? "✓"
          : step.status === "in_progress"
            ? "●"
            : "○";
      const prefix = `  ${mark} ${index + 1}. `;
      const text = stripTerminalSequences(step.step);
      const parts = wrapTextWithAnsi(
        text,
        Math.max(1, width - visibleWidth(prefix)),
      );
      lines.push(
        ...parts.map(
          (part, i) =>
            `${i === 0 ? prefix : " ".repeat(visibleWidth(prefix))}${part}`,
        ),
      );
    }
    return lines;
  }

  activeCalls(): Array<{
    callId: string;
    name: string;
    elapsedSeconds: number;
  }> {
    return [...this.calls].map(([callId, call]) => ({
      callId,
      name: call.name,
      elapsedSeconds: Math.floor((this.now() - call.startedAt) / 1000),
    }));
  }

  observe(event: AgentEvent): void {
    if (!this.active) return;
    if (event.type === "model_retry") {
      if (event.operation === "response" && event.afterOutput) {
        this.compaction = null;
        this.phase = "Waiting for model";
      }
      this.retry = event;
      return;
    }
    if (
      event.type === "turn_start" ||
      event.type === "run_end" ||
      event.type === "context_activity" ||
      event.type === "model_response" ||
      event.type === "reasoning_delta" ||
      event.type === "text_delta"
    ) {
      this.retry = null;
    }
    if (event.type === "turn_start" || event.type === "run_end") {
      this.calls.clear();
      this.clearImagePreview();
    }
    if (event.type === "turn_start") {
      this.contextUsed = null;
      this.rateIsPrevious = true;
      this.phase = "Waiting for model";
      this.countingContext = false;
      this.compaction = null;
    } else if (event.type === "context_activity") {
      const activity = event.activity;
      if (activity.kind === "counting")
        this.countingContext = activity.status === "started";
      else if (
        activity.status === "started" ||
        activity.status === "progress"
      ) {
        this.compaction = {
          mode: activity.mode,
          completedChunks: activity.completedChunks,
          totalChunks: activity.totalChunks,
        };
      } else {
        this.compaction = null;
        if (activity.status === "completed") {
          this.contextUsed = null;
          this.lastReportedContext = null;
        }
      }
    } else if (event.type === "reasoning_delta") {
      this.phase = "Thinking";
    } else if (event.type === "text_delta") {
      this.phase = "Responding";
    } else if (event.type === "context_usage") {
      this.contextUsed = event.exact ? event.inputTokens : null;
      if (event.basedOnUsage) this.lastReportedContext = event.inputTokens;
    } else if (event.type === "tool_call_start") {
      // Tool names come from the model and are painted in the status line.
      this.calls.set(event.call.id, {
        name: terminalLabel(event.call.name, 60),
        startedAt: this.now(),
        turn: event.turn,
      });
    } else if (event.type === "tool_image_preview") {
      if (this.calls.get(event.call.id)?.turn !== event.turn) return;
      this.preview = {
        callId: event.call.id,
        index: event.preview.index,
        image: new ImagePreview(
          event.preview.image,
          (this.previewImageId ??= allocateImageId()),
        ),
      };
    } else if (
      event.type === "tool_execution_end" ||
      event.type === "tool_call_end"
    ) {
      if (this.preview?.callId === event.call.id) this.clearImagePreview();
      this.calls.delete(event.call.id);
      if (this.calls.size === 0) this.phase = "Working";
    } else if (event.type === "plan_updated") {
      this.setPlan(event.plan);
    } else if (event.type === "model_response") {
      const { usage, latencyMs, output } = event.response;
      this.rateIsPrevious = false;
      this.outputRate = requestOutputRate(usage.completionTokens, latencyMs);
      if (output.some((item) => item.type === "compaction")) {
        this.contextUsed = null;
        this.lastReportedContext = null;
      } else if (usage.rawPromptTokens > 0) {
        this.contextUsed = usage.rawPromptTokens + usage.completionTokens;
        this.lastReportedContext = this.contextUsed;
      }
    }
  }

  finish(): void {
    this.active = false;
    this.calls.clear();
    this.clearImagePreview();
    this.countingContext = false;
    this.compaction = null;
    this.waitingForUser = false;
    this.retry = null;
  }

  text(
    contextWindowTokens?: number,
    serviceTier?: ServiceTier,
    showImagePreview = true,
  ): string {
    const hasTasks = this.hasVisiblePlan();
    if (!this.active && this.outputRate === null && !hasTasks) return "";
    const elapsed = this.active
      ? ` · ${Math.floor((this.now() - this.runStartedAt) / 1000)}s`
      : "";
    const unavailable =
      this.active && this.rateIsPrevious ? "pending" : "unavailable";
    const ratePrefix = this.rateIsPrevious ? "last " : "";
    const output =
      this.outputRate === null
        ? `↓ ${unavailable}`
        : `↓ ${ratePrefix}~${compactRate(this.outputRate)} tok/s avg`;
    const calls = this.activeCalls();
    const compaction = this.compaction;
    const compactionProgress =
      compaction?.mode === "client" &&
      compaction.totalChunks &&
      compaction.totalChunks > 1
        ? ` · batches ${compaction.completedChunks ?? 0}/${compaction.totalChunks}`
        : "";
    const activity = this.waitingForUser
      ? "Waiting for your choice"
      : this.retry
        ? formatModelRetry(this.retry, this.now())
        : compaction
          ? `Compacting context · ${compaction.mode}${compactionProgress}`
          : this.countingContext
            ? "Counting context"
            : calls.length === 1
              ? `Running ${calls[0]!.name}`
              : calls.length > 1
                ? `Running ${calls.map((call) => call.name).join(", ")} (${calls.length})`
                : this.phase;
    const contextAmount =
      this.contextUsed !== null
        ? `~${compactTokens(this.contextUsed)}`
        : this.lastReportedContext !== null
          ? `last ~${compactTokens(this.lastReportedContext)}`
          : "?";
    const context = contextWindowTokens
      ? ` · ctx ${contextAmount}/${compactTokens(contextWindowTokens)}`
      : contextAmount === "?"
        ? ""
        : ` · ctx ${contextAmount}`;
    const speed = isFastTier(serviceTier)
      ? ` · ${serviceTier === "ultrafast" ? "ultrafast" : "fast"}`
      : "";
    const preview =
      showImagePreview && this.preview
        ? `Image preview ${this.preview.index + 1} · `
        : "";
    return `${this.active ? "●" : "○"} ${this.active ? `${preview}${activity}` : "Ready"}${elapsed} · ${output}${context}${speed}`;
  }
}
