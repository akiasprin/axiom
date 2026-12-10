/** Public contracts for the harness-owned Agent loop. */

import type {
  AgentTool,
  FileStateTracker,
  ModelConfig,
  ModelResponse,
  ModelRetryEvent,
  InputContent,
  ContentPart,
  ResponseItem,
  ResponsePerformance,
  ResponseStreamTransport,
  ServerToolDefinition,
  ToolCall,
  ToolChoice,
  ToolResult,
  ToolResultSummary,
  ToolImagePreview,
  ToolApprovalRequest,
  UserInputQuestion,
  UserInputResult,
  UsageStats,
} from "@axiom/core";
import type { ScheduledPromptOrigin } from "../schedules/types.ts";
import type { MessageMailbox } from "./message_mailbox.ts";
import type { SessionStore } from "../session/session.ts";
import type { ContextCheckpoint } from "../session/session_records.ts";
import type { PlanSnapshot } from "../tools/control/update_plan.ts";
import type { ContextActivity } from "./context_manager.ts";
import type { SkillCatalog } from "../skills/catalog.ts";
import type { FileChange } from "../changes/file_change.ts";
import type { WorkspaceChanges } from "../changes/workspace_changes.ts";

export interface VerificationContext {
  turn: number;
  input: readonly ResponseItem[];
  finalText: string | null;
  terminatingTool?: {
    name: string;
    args: Record<string, unknown>;
    result: ToolResult;
  };
}

export interface VerificationOutcome {
  ok: boolean;
  /** Injected as a user nudge when ok=false so the agent can repair gaps in-place. */
  feedback?: string;
}

export type VerificationGate = (
  ctx: VerificationContext,
) => Promise<VerificationOutcome> | VerificationOutcome;

export type ContextTransform = (
  input: readonly ResponseItem[],
  turn: number,
) => Promise<ResponseItem[]> | ResponseItem[];

export interface AgentOptions {
  model: ModelConfig;
  responseTransport?: ResponseStreamTransport;
  systemPrompt: string;
  /** Caller-supplied top-level instructions for model requests. */
  instructions?: string;
  /** Instructions about the current runtime, sent with each request without saving them in session history. */
  runtimeInstructions?: string;
  planning?: {
    instructions: string;
    toolNames: ReadonlySet<string>;
    readRoots?: readonly string[];
    tools?: readonly AgentTool<any>[];
    hasPendingReview?: () => boolean;
    verificationGate?: VerificationGate;
  };
  serverTools?: readonly ServerToolDefinition[];
  /** Workflows available to this agent. Leave unset for child agents. */
  skills?: SkillCatalog;
  /** Directories explicitly available to tools; defaults to the current directory. */
  connectedDirs?: readonly string[];
  /** Current user-approved roots for interactive sessions; read at each tool dispatch. */
  getConnectedDirs?: () => readonly string[];
  /** Per-agent scratch directory; defaults to a random /tmp/axiom-* directory. */
  tempDir?: string;
  /** Journal committed file writes and writable shell calls for the owning session. */
  workspaceChanges?: WorkspaceChanges;
  /** Objective for delegated writes that do not supply a narrower goal. */
  defaultChangeGoal?: string;
  /** Safety ceiling; defaults to agentDefaults.maxTurns. */
  maxTurns?: number;
  /** Tool execution concurrency; defaults to agentDefaults.executionMode. */
  executionMode?: "parallel" | "sequential";
  /** Trigger doom-loop nudge after N consecutive identical tool calls. */
  doomLoopThreshold?: number;
  /** Text injected after detecting repeated identical tool calls. */
  doomLoopReminder?: string;
  /** Optional final verification gate before finishing. */
  verificationGate?: VerificationGate;
  /** Max times the verification gate may bounce the agent back. */
  maxVerifyRetries?: number;
  /** Max consecutive commentary-only turns without tool calls to auto-continue. */
  maxCommentaryContinuations?: number;
  /** Text injected when continuing after a commentary-only turn. */
  commentaryContinuationReminder?: string;
  /** Max consecutive max_output_tokens incomplete turns to auto-continue. */
  maxIncompleteContinuations?: number;
  /** Text injected when continuing after a max_output_tokens truncation. */
  incompleteContinuationReminder?: string;
  /** Maximum grace period to wait for a tool to settle after cancellation. */
  cancelGraceMs?: number;
  /** Optional hook to prune/compact input items before each LLM call. */
  contextTransform?: ContextTransform;
  /** Optional forced toolChoice on the final turn (e.g. submit_answer). */
  finalTurnToolChoice?: ToolChoice;
  finalTurnReminder?: string;
  temperature?: number;
}

export interface TurnSummary {
  turn: number;
  usage: UsageStats;
  latencyMs: number;
  performance?: ResponsePerformance;
  toolCalls: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
    resultChars: number;
    imageCount?: number;
    imageBytes?: number;
    isError: boolean;
    truncated: boolean;
  }>;
}

export interface AgentFlowControls {
  tools: readonly AgentTool<any>[];
  connectedDirs(): readonly string[];
  writableRoot(): string | undefined;
  requiresForegroundCommands?(): boolean;
  instructions(): string;
  isBarrier(name: string): boolean;
  admit(name: string, args: Record<string, unknown>): string | undefined;
  onAcceptedCompletion?(context: VerificationContext): void | Promise<void>;
}

export interface AgentRunOptions {
  signal?: AbortSignal;
  /** Optional session-scoped file state tracker reused across prompts. */
  fileState?: FileStateTracker;
  /** A host-owned Flow for the current root run. */
  flow?: AgentFlowControls;
  /** Use the agent's restricted planning configuration for a new run. */
  planning?: boolean;
  /** Tools available for this run's input source and interaction mode. */
  additionalTools?: readonly AgentTool<any>[];
  /** Provenance of the initial user prompt, saved only in the local journal. */
  scheduledPrompt?: ScheduledPromptOrigin;
  /** A skill explicitly selected by the caller for this run. */
  skill?: string;
  /** Review tool permission requests when the session requires interactive approval. */
  requestApproval?: (
    request: ToolApprovalRequest,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  requestUserInput?: (
    questions: readonly UserInputQuestion[],
    signal?: AbortSignal,
    callId?: string,
  ) => Promise<UserInputResult>;
  /** Messages entered during a run; consumed before the next model request. */
  mailbox?: Pick<
    MessageMailbox,
    | "isPaused"
    | "onMessage"
    | "onPause"
    | "pauseVersion"
    | "peekAll"
    | "removeAt"
    | "size"
    | "takeFirst"
    | "waitUntilResumed"
  >;
  /** Parent instructions for a child task, including delivery IDs for its session journal. */
  taskMailbox?: MessageMailbox;
  /** Called after mailbox messages enter history, before the next model request. */
  onMailboxMessages?: (messages: readonly InputContent[]) => void;
  /** Peek at one bounded runtime notice per fresh request. The agent acknowledges it after appending it to internal history. */
  nextInternalNotice?: () =>
    { content: string; acknowledge(): void } | undefined;
  /**
   * Called in model call order after each new tool output enters history.
   * Includes saved results first committed during recovery.
   */
  onToolOutputCommitted?: (
    name: string,
    result: ToolResult,
  ) => void | Promise<void>;
  /** Observe each primary response request, including its provider retry backoff. */
  onModelRequest?: (event: "model_start" | "model_end") => void;
  /** Observe the committed writes made by this run. */
  onWorkspaceWrite?: (change: FileChange) => void;
  /** Journal requests and tool results in a session, or resume its outstanding turn. */
  recovery?: {
    session: SessionStore;
    retry?: boolean;
    /** Preserve the current turn when aborting for process shutdown. */
    retainOnAbort?: () => boolean;
  };
  /** Ask for a title from the same response as a new user message in the attached session. */
  nameSession?: boolean;
  /** Prior Responses API items from an existing session; preserved verbatim for KV-Cache prefix stability. */
  history?: readonly ResponseItem[];
  /** Persist new history items before the agent advances to the next model or tool action. */
  persistItems?: (
    items: readonly ResponseItem[],
    source?: "user_prompt" | "internal",
  ) => Promise<void> | void;
  /** Persist a completed turn's usage after its history items have been saved. */
  persistTurnStats?: (summary: TurnSummary) => Promise<void> | void;
  contextUsage?: import("./context_manager.ts").ContextUsageAnchor;
  contextCheckpoint?: ContextCheckpoint;
  persistContextCheckpoint?: (
    mode: ContextCheckpoint["mode"],
    throughItem: number,
    window: readonly ResponseItem[],
  ) => Promise<void> | void;
}

export interface AgentRunResult {
  stopReason:
    | "final_answer"
    | "terminating_tool"
    | "max_turns"
    | "verification_failed"
    | "empty_response"
    | "cancelled"
    | "provider_error";
  /** Present for cancelled or failed model requests; never used as a final answer. */
  error?: string;
  finalText: string | null;
  terminatingTool?: {
    name: string;
    args: Record<string, unknown>;
    result: ToolResult;
  };
  input: ResponseItem[];
  turns: TurnSummary[];
  hitMaxTurns: boolean;
  totalUsage: UsageStats;
  wallTimeMs: number;
}

export type AgentEvent =
  | {
      type: "run_start";
      modelId: string;
      connectedDirs: readonly string[];
      tempDir: string;
    }
  | { type: "turn_start"; turn: number }
  | {
      type: "context_usage";
      turn: number;
      inputTokens: number;
      exact: boolean;
      basedOnUsage?: boolean;
    }
  | { type: "context_activity"; turn: number; activity: ContextActivity }
  | {
      type: "reasoning_delta";
      turn: number;
      delta: string;
      kind: "text" | "summary";
      outputIndex?: number;
      partIndex?: number;
    }
  | { type: "text_delta"; turn: number; delta: string }
  | {
      type: "model_response";
      turn: number;
      response: ModelResponse;
      requestId?: string;
    }
  | (ModelRetryEvent & { turn: number; operation: "response" | "compaction" })
  | {
      type: "tool_call_start";
      turn: number;
      call: ToolCall;
      args: Record<string, unknown>;
    }
  | {
      type: "tool_image_preview";
      turn: number;
      call: ToolCall;
      preview: ToolImagePreview;
    }
  | { type: "tool_execution_end"; turn: number; call: ToolCall }
  | {
      type: "tool_call_end";
      turn: number;
      call: ToolCall;
      summary: ToolResultSummary;
      images?: readonly Extract<ContentPart, { kind: "image" }>[];
    }
  | { type: "plan_updated"; turn: number; plan: PlanSnapshot }
  | {
      type: "doom_loop_detected";
      turn: number;
      signature: string;
      count: number;
    }
  | { type: "verification_failed"; turn: number; feedback: string }
  | {
      type: "turn_end";
      summary: TurnSummary;
      response: ModelResponse;
      recoveredResponse?: boolean;
    }
  | {
      type: "run_end";
      summary: {
        wallTimeMs: number;
        turns: number;
        hitMaxTurns: boolean;
        stopReason: AgentRunResult["stopReason"];
        error?: string;
      };
    };

export type AgentSubscriber = (event: AgentEvent) => void;
