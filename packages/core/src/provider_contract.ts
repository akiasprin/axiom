/** Types shared by the agent loop and the Responses provider. */

import type {
  ModelTransport,
  WebSocketResponseObserver,
} from "./model_transport.ts";

export type ReasoningEffort =
  "none" | "low" | "medium" | "high" | "xhigh" | "max";
export type ServiceTier =
  "none" | "auto" | "default" | "flex" | "fast" | "priority" | "ultrafast";

export interface ModelConfig {
  id: string;
  baseUrl: string;
  apiKey: string;
  /** Optional runtime-owned transport, including authentication. */
  transport?: ModelTransport;
  /** Observe each finished Responses generation, including retries and backoff. */
  onResponsePerformance?: (sample: ResponsePerformance) => void;
  reasoningEffort?: ReasoningEffort;
  serviceTier?: ServiceTier;
  /** Longest wait for response headers or model progress in the stream. */
  timeoutMs?: number;
  /** Fixed gateway-injected input tokens (measured via calibrateGatewayOverhead). */
  gatewayOverheadTokens?: number;
  /** Set false when the configured model or gateway has no image input support. */
  supportsImages?: boolean;
  /** Maximum total context tokens, including input, output, and reasoning. */
  contextWindowTokens?: number;
  /** Maximum input tokens, when distinct from the total context window. */
  maxInputTokens?: number;
  /** Maximum output capability reported by the gateway, not a per-turn reservation. */
  maxOutputTokens?: number;
  /** Explicitly disable server compaction for a gateway that rejects it. */
  supportsServerCompaction?: boolean;
}

export type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export type ImagePayload =
  | { kind: "inline"; encoding: "base64"; data: string }
  | {
      kind: "external";
      reference:
        | { kind: "file_id"; provider: string; id: string }
        | { kind: "url"; url: string };
    };
export type ContentPart =
  | { kind: "text"; text: string }
  | {
      kind: "image";
      mimeType: ImageMime;
      payload: ImagePayload;
      detail?: "auto" | "low" | "high" | "original";
    };
export type InputContent = string | ContentPart[];

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}

/** Tools executed by the Responses provider. */
export type ServerToolDefinition = { type: "web_search" };

export type ResponseToolDefinition = ToolDefinition | ServerToolDefinition;

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string from the model; parsed safely by ToolRegistry. */
  argumentsJson: string;
}

export interface ResponseOutputItem {
  type: string;
  [key: string]: unknown;
}

export type ResponseItem =
  | { role: "developer" | "user"; content: InputContent }
  | { type: "function_call_output"; call_id: string; output: InputContent }
  | ResponseOutputItem;

export type ToolChoice = "auto" | "none" | { type: "function"; name: string };

export type ResponseStreamTransport = (
  body: string,
  signal: AbortSignal,
  observeWebSocket?: WebSocketResponseObserver,
) => Promise<Response>;

export interface ResponsePerformance {
  usesTransportOverride: boolean;
  outcome: "ok" | "error" | "cancelled" | "closed";
  attempts: number;
  totalMs: number;
  firstOutputMs?: number;
  firstTextMs?: number;
  outputTokens?: number;
  webSocketContinuations: number;
  webSocketReplays: number;
}

export interface ResponseRequest {
  input: ResponseItem[];
  /** Override transport for this generation only. */
  transport?: ResponseStreamTransport;
  /** Current authoritative developer instructions after an opaque server checkpoint. */
  instructions?: string;
  tools?: readonly ResponseToolDefinition[];
  toolChoice?: ToolChoice;
  temperature?: number;
  signal?: AbortSignal;
  compactThreshold?: number;
  maxOutputTokens?: number;
}

export interface UsageStats {
  rawPromptTokens: number;
  netPromptTokens: number;
  cachedTokens: number;
  uncachedPromptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  /** Estimated billed tokens using providerDefaults.cachedTokenBillingWeight. */
  effectiveBilledTokens: number;
}

export type MessagePhase = "commentary" | "final_answer";

export interface ModelResponse {
  /** Preserve output items, including reasoning and encrypted content, for the next request. */
  output: ResponseOutputItem[];
  text: string | null;
  toolCalls: ToolCall[];
  /** Phase of the last assistant message item when provided by the Responses API. */
  phase?: MessagePhase;
  /** Reason reported by response.incomplete when partial output is returned for continuation. */
  incompleteReason?: string;
  usage: UsageStats;
  /** Client-observed time from request start to the completed response. */
  latencyMs: number;
  performance?: ResponsePerformance;
  serviceTier?: string;
}

export interface ModelRetryEvent {
  type: "model_retry";
  phase: "request" | "stream";
  reason: string;
  /** The failed attempt produced output. The next attempt starts a new generation. */
  afterOutput?: true;
  /** One-based retry number, excluding the initial request. */
  attempt: number;
  maxRetries: number;
  delayMs: number;
  /** Wall-clock time in milliseconds for display. */
  retryAt: number;
}

export type StreamEvent =
  | ModelRetryEvent
  | { type: "text_delta"; delta: string }
  | {
      type: "reasoning_delta";
      delta: string;
      kind: "text" | "summary";
      outputIndex?: number;
      partIndex?: number;
    }
  | { type: "compaction_status"; status: "started" | "progress" | "completed" }
  | { type: "tool_call_delta"; index: number; argumentsDelta: string }
  | { type: "done"; response: ModelResponse };
