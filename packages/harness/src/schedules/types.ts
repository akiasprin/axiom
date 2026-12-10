export type ScheduleCalendarDays =
  | { kind: "daily" }
  | { kind: "weekly"; days: number[] }
  | { kind: "monthly"; days: number[] };

export type ScheduleTrigger =
  | { kind: "once"; at: string }
  | { kind: "interval"; everyMs: number }
  | {
      kind: "calendar";
      time: string;
      timeZone: string;
      on: ScheduleCalendarDays;
    };

export interface ScheduleSpec {
  prompt: string;
  trigger: ScheduleTrigger;
}

export interface ScheduledPromptOrigin {
  id: string;
  scheduleId: string;
  scheduledAt: string;
}

export interface ScheduledRun extends ScheduledPromptOrigin {
  prompt: string;
}

export type ScheduleRunOutcome =
  "succeeded" | "failed" | "cancelled" | "interrupted";

export interface ScheduleRunRecord {
  id: string;
  scheduledAt: string;
  startedAt: string;
  finishedAt?: string;
  status: "running" | ScheduleRunOutcome;
  reason?: string;
}

export interface ScheduleView {
  id: string;
  spec: ScheduleSpec;
  state: "enabled" | "paused" | "completed" | "missed";
  nextAt?: string;
  pendingAt?: string;
  recentRuns: ScheduleRunRecord[];
}

export type ScheduleOperation =
  | { kind: "scope"; filePath: string }
  | { kind: "list" }
  | { kind: "show" | "pause" | "resume" | "remove"; id: string }
  | { kind: "add"; spec: ScheduleSpec }
  | { kind: "edit"; id: string; spec: ScheduleSpec }
  | { kind: "claim" | "clear" }
  | {
      kind: "finish";
      runId: string;
      status: ScheduleRunOutcome;
      reason?: string;
    };

export interface ScheduleReply {
  schedules?: ScheduleView[];
  schedule?: ScheduleView;
  run?: ScheduledRun;
}

export interface ScheduleReview {
  kind: "schedule";
  sessionId: string;
  rule: string;
  nextAt: string;
  firstRunEstimated?: boolean;
  prompt: string;
}

export type ScheduleProposalResult =
  | { status: "created"; id: string; nextAt?: string }
  | { status: "declined" | "unavailable" | "outcome_unknown"; reason: string };

export interface ScheduleClient {
  request(
    sessionId: string,
    operation: ScheduleOperation,
  ): Promise<ScheduleReply>;
  propose(
    sessionId: string,
    spec: ScheduleSpec,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ScheduleProposalResult>;
  onDue(listener: (sessionId: string) => void): () => void;
}
