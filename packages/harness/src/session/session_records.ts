/** Record types for the session JSONL journal. */

import type {
  PermissionMode,
  ReasoningEffort,
  ResponseItem,
  ResponsePerformance,
  ToolResult,
  UsageStats,
} from "@axiom/core";
import type { ScheduledPromptOrigin } from "../schedules/types.ts";
import type { TaskGraphSnapshot, TaskNode } from "../tasks/task_graph.ts";
import type { PlanSnapshot } from "../tools/control/update_plan.ts";
import type { TurnRecoveryRecord } from "./turn_recovery.ts";

export interface SessionHeader {
  type: "session_header";
  version: number;
  id: string;
  createdAt: string;
  connectedDirs: string[];
  tempDir: string;
  modelId: string;
  permission: PermissionMode;
  /** A launch request survives interruption before the first Flow snapshot. */
  initialWorktreeBase?: string;
}

export interface SessionItemRecord {
  type: "item";
  ts: string;
  /** Full model ID active when this conversation item was recorded. */
  modelId?: string;
  item: ResponseItem;
  /** Distinguishes a real user prompt from agent-generated user-role reminders. */
  source?: "user_prompt" | "sketch_prompt" | "internal";
  taskMessageId?: string;
  scheduledPrompt?: ScheduledPromptOrigin;
}

export interface SessionTurnStatsRecord {
  type: "turn_stats";
  ts: string;
  modelId?: string;
  turn: number;
  usage: UsageStats;
  latencyMs: number;
  performance?: ResponsePerformance;
  toolCount: number;
  recoveryId?: string;
  /** The measured input included instructions that expire with the run. */
  transientContext?: boolean;
}

export interface SessionReasoningEffortRecord {
  type: "reasoning_effort";
  ts: string;
  modelId?: string;
  effort: ReasoningEffort;
}

/** The latest record is the session's current logical permission. */
export interface SessionPermissionRecord {
  type: "session_permission";
  ts: string;
  permission: PermissionMode;
}

export interface SessionServiceTierRecord {
  type: "service_tier";
  ts: string;
  tier: "default" | "fast" | "ultrafast";
}

export interface ContextCheckpoint {
  type: "context_checkpoint";
  ts: string;
  modelId?: string;
  mode: "server" | "client";
  modelKey: string;
  throughItem: number;
  sourceHash: string;
  window: ResponseItem[];
}

export interface SessionContextSettingsRecord {
  type: "context_settings";
  ts: string;
  modelKey: string;
  /** Full model ID and gateway URL; older records only contain modelKey. */
  modelId?: string;
  baseUrl?: string;
  source?: "fallback" | "gateway" | "manual";
  contextWindowTokens?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  supportsServerCompaction?: boolean;
}

export interface SessionModelChangeRecord {
  type: "model_change";
  ts: string;
  modelId: string;
}

export interface SessionPlanUpdateRecord extends PlanSnapshot {
  type: "plan_update";
  modelId: string;
  callId: string;
  ts: string;
}

export interface SessionTaskGraphRecord {
  type: "task_graph";
  ts: string;
  graph: Omit<TaskGraphSnapshot, "definitionRevision">;
}

/** Omitted fields are unchanged. A null value clears an optional runtime field. */
export interface TaskGraphTaskStateChange {
  id: string;
  status?: TaskNode["status"];
  retryId?: string | null;
  previousError?: string | null;
  result?: string | null;
  resultTruncated?: boolean | null;
  error?: string | null;
  sessionPath?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  evidence?: TaskNode["evidence"] | null;
  blocker?: TaskNode["blocker"];
  /** Apply only the message states that changed in this revision. */
  messages?: TaskNode["messages"];
}

export interface SessionTaskGraphStateRecord {
  type: "task_graph_state";
  ts: string;
  id: string;
  revision: number;
  status: TaskGraphSnapshot["status"];
  retryCallId?: string;
  tasks: TaskGraphTaskStateChange[];
}

/** A harness-run check has its own trace outside the model's tool turns. */
export interface SessionTaskCheckRecord {
  type: "task_check";
  ts: string;
  turn: number;
  callId: string;
  command: string;
  cwd: string;
  result: ToolResult;
  verificationError?: string;
}

export type SessionRecord =
  | SessionHeader
  | SessionItemRecord
  | SessionTurnStatsRecord
  | SessionReasoningEffortRecord
  | SessionPermissionRecord
  | SessionServiceTierRecord
  | ContextCheckpoint
  | SessionModelChangeRecord
  | SessionPlanUpdateRecord
  | SessionTaskGraphRecord
  | SessionTaskGraphStateRecord
  | SessionTaskCheckRecord
  | TurnRecoveryRecord;
