/** Stateless Responses client for OpenAI and compatible gateways. */

import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { providerDefaults } from "@axiom/settings";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { observeResponse } from "./provider_debug.ts";
import {
  fetchModel,
  modelRequestUrl,
  type ModelRequest,
} from "./model_transport.ts";
import { normalizeUsage, prepareResponsePayload } from "./provider_compact.ts";
import type {
  MessagePhase,
  ModelConfig,
  ModelResponse,
  ModelRetryEvent,
  ResponseOutputItem,
  ResponseRequest,
  ResponseStreamTransport,
  StreamEvent,
  ToolCall,
} from "./provider_contract.ts";

export {
  compactResponse,
  countInputTokens,
  normalizeUsage,
  prepareResponsePayload,
} from "./provider_compact.ts";

/** Gateways may put the event type in the SSE header, or send only an error envelope. */
export function parseResponseEvent(data: string, name?: string, atEof = false) {
  const namedFailure = name === "error" || name === "response.failed";
  const text = data.trim();
  if (!namedFailure && (!text || text === "[DONE]" || text === "ping")) return;
  let event;
  try {
    event = JSON.parse(text);
  } catch {
    if (namedFailure) return { type: name, error: plainErrorBody(text) };
    // A final frame without its delimiter can be truncated mid-JSON.
    if (atEof) return;
    // JSON.parse errors can contain a verbatim sample of the gateway payload.
    throw new Error("Responses stream returned invalid JSON.");
  }
  if (name && event && typeof event === "object" && !event.type)
    event.type = name;
  if (
    event?.type === "error" ||
    event?.type === "response.failed" ||
    event?.type === "response.incomplete"
  )
    return event;

  // Some gateways send the error code as the JSON type (even under event: error).
  const code = event?.code ?? event?.type;
  if (
    namedFailure ||
    event?.error != null ||
    event?.response?.error != null ||
    event?.object === "error" ||
    (typeof event?.code === "string" && typeof event.message === "string") ||
    (typeof code === "string" &&
      (retryableStreamCodes.has(code) ||
        permanentGatewayFailure(code) ||
        code.endsWith("_error")))
  ) {
    return {
      type: namedFailure ? name : "error",
      error: event?.response?.error ?? event?.error ?? event,
    };
  }
  return event;
}

async function* readResponseEvents(
  body: ReadableStream<Uint8Array>,
  url: string,
  apiKey: string,
) {
  const { maxBufferedChars, nonStreamPreviewChars } = providerDefaults.sse;
  const decoder = new TextDecoder();
  const pending: EventSourceMessage[] = [];
  let bufferError: Error | undefined;
  const parser = createParser({
    maxBufferSize: maxBufferedChars,
    onEvent: (message) => pending.push(message),
    onError(error) {
      if (error.type === "max-buffer-size-exceeded") bufferError = error;
    },
  });
  // Keep a short sample of non-SSE gateway replies for error reporting.
  let sample = "";
  let sawEvent = false;
  function* feed(text: string, atEof: boolean) {
    parser.feed(text);
    for (const { data, event: name } of pending) {
      sawEvent = true;
      const event = parseResponseEvent(data, name, atEof);
      if (event) yield { event, atEof };
    }
    pending.length = 0;
    if (bufferError) throw bufferError;
  }
  for await (const chunk of body) {
    const text = decoder.decode(chunk, { stream: true });
    if (!sawEvent && sample.length < nonStreamPreviewChars)
      sample += text.slice(0, nonStreamPreviewChars - sample.length);
    yield* feed(text, false);
  }

  // Some gateways omit the final blank line. Let the parser finish the last
  // event, even if a trailing CR consumes the first LF of this delimiter.
  yield* feed(decoder.decode() + "\n\n\n", true);
  if (!sawEvent && sample.trim()) throw nonStreamError(url, sample, apiKey);
}

function extractOutput(
  output: ResponseOutputItem[],
): Pick<ModelResponse, "text" | "toolCalls" | "phase"> {
  const text: string[] = [];
  const toolCalls: ToolCall[] = [];
  let phase: MessagePhase | undefined;
  for (const item of output) {
    if (item.type === "message" && Array.isArray(item.content)) {
      phase =
        item.phase === "commentary" || item.phase === "final_answer"
          ? item.phase
          : undefined;
      for (const part of item.content) {
        if (!part) continue;
        if (part.type === "output_text" && typeof part.text === "string")
          text.push(part.text);
        else if (part.type === "refusal" && typeof part.refusal === "string")
          text.push(part.refusal);
      }
    } else if (item.type === "function_call") {
      if (
        typeof item.call_id !== "string" ||
        typeof item.name !== "string" ||
        typeof item.arguments !== "string"
      ) {
        throw new Error("Response contained an incomplete function call.");
      }
      toolCalls.push({
        id: item.call_id,
        name: item.name,
        argumentsJson: item.arguments,
      });
    }
  }
  return {
    text: text.length ? text.join("") : null,
    toolCalls,
    ...(phase ? { phase } : {}),
  };
}

const retryableStatuses = new Set([408, 425, 429, 500, 502, 503, 504, 529]);
const retryableStreamCodes = new Set([
  "server_error",
  "internal_server_error",
  "server_is_overloaded",
  "overloaded_error",
  "rate_limit_exceeded",
  "websocket_connection_limit_reached",
]);
const quotaOrBilling =
  /insufficient[_ -](?:quota|credits?|balance)|billing|spend[_ -]limit|quota[_ -]exceeded|exceeded (?:your )?(?:current )?quota/i;
const contextOverflow =
  /\b(?:context_(?:length|window)|input_token_limit)_exceeded\b|\bcontext (?:window|length)(?: (?:was|is))? exceeded\b|\bexceed(?:s|ed)? (?:the )?(?:maximum )?context (?:window|length)\b|\b(?:input|prompt) tokens exceed(?:s|ed)? (?:the )?(?:maximum |allowed )?(?:limit|budget)\b/i;
// Refused connections and unknown hosts are configuration errors.
const transientNetworkCodes = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
]);

type ResponsePhase = ModelRetryEvent["phase"];

class RetryableResponseError extends Error {
  readonly phase: ResponsePhase;
  readonly reason: string;
  readonly retryAfter: string | null;
  readonly stalled: boolean;
  afterOutput = false;

  constructor(
    message: string,
    phase: ResponsePhase,
    reason: string,
    retryAfter: string | null = null,
    stalled = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.phase = phase;
    this.reason = reason;
    this.retryAfter = retryAfter;
    this.stalled = stalled;
  }
}

export function transientNetworkCode(error: unknown): string | undefined {
  for (
    let current = error, depth = 0;
    current && typeof current === "object" && depth < 4;
    depth++
  ) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && transientNetworkCodes.has(code))
      return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function retryDelayMs(attempt: number, retryAfter: string | null): number {
  const stated = retryAfter?.trim() ?? "";
  const serverDelay = /^\d+$/.test(stated)
    ? Number(stated) * 1000
    : Date.parse(stated) - Date.now();
  const backoff = Math.min(
    providerDefaults.maxRetryDelayMs,
    Math.floor(
      providerDefaults.retryBaseDelayMs *
        2 ** attempt *
        (0.5 + Math.random() / 2),
    ),
  );
  return Math.max(backoff, Number.isNaN(serverDelay) ? 0 : serverDelay);
}

function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function permanentGatewayFailure(text: string): boolean {
  return quotaOrBilling.test(text) || contextOverflow.test(text);
}

function safeGatewayText(text: string, apiKey: string): string {
  const cleaned = stripVTControlCharacters(text)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(/<[^<>]*(?:>|$)|>/g, " ")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/\b(Bearer|Basic)\s+[^\s,"']+/gi, "$1 [redacted]")
    .replace(
      /\b((?:authorization|api[_-]?key|access_token|auth_token|auth|token|secret|password|key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,&]+)/gi,
      "$1[redacted]",
    )
    .replace(/\bsk-[\w-]+/gi, "[redacted]")
    .trim();
  if (!apiKey) return cleaned;
  // Short local credentials such as "k" must not corrupt "unknown" or other
  // diagnostic keywords that the context manager needs for recovery.
  return cleaned.replaceAll(apiKey, (key, index) => {
    if (
      key.length < 8 &&
      /\w/.test(cleaned.charAt(index - 1) + cleaned.charAt(index + key.length))
    )
      return key;
    return "[redacted]";
  });
}

// Only surface diagnostic fields. Error envelopes can also contain request headers and input.
function gatewayErrorDetails(
  error:
    | string
    | {
        type?: unknown;
        code?: unknown;
        message?: unknown;
        reason?: unknown;
        param?: unknown;
      }
    | null,
  apiKey: string,
  limit: number,
) {
  if (typeof error === "string") error = { message: error };
  const type =
    typeof error?.type === "string" &&
    error.type !== "error" &&
    !error.type.startsWith("response.")
      ? error.type
      : undefined;
  const code = typeof error?.code === "string" ? error.code : type;
  const detail = [
    code,
    type !== code && type,
    error?.reason,
    error?.message,
    error?.param,
  ]
    .filter((field) => typeof field === "string" && field)
    .join(": ");
  const permanent = permanentGatewayFailure(detail);
  return {
    detail:
      safeGatewayText(detail, apiKey).slice(0, limit) ||
      "Unknown gateway error",
    permanent,
    retryCode:
      !permanent && code && retryableStreamCodes.has(code) ? code : undefined,
  };
}

function plainErrorBody(text: string): string {
  // A clipped JSON body may include private input. Never echo a partial envelope.
  return /^\s*[{\[]/.test(text)
    ? "Invalid JSON response"
    : text.trim() || "(empty body)";
}

export function gatewayBodyError(body: string, apiKey: string) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = plainErrorBody(body);
  }
  const error =
    parsed?.response?.error ??
    parsed?.error ??
    (Array.isArray(parsed?.output)
      ? "a complete JSON response; the gateway ignored stream: true, which Axiom requires"
      : parsed);
  return gatewayErrorDetails(error, apiKey, providerDefaults.httpErrorChars);
}

function streamFailure(event: any, apiKey: string): Error {
  const { detail, retryCode } = gatewayErrorDetails(
    event.response?.error ??
      event.response?.incomplete_details ??
      event.error ??
      event,
    apiKey,
    providerDefaults.streamErrorChars,
  );
  const message = `Responses stream ${event.type}: ${detail}`;
  if (event.type !== "response.incomplete" && retryCode) {
    return new RetryableResponseError(
      message,
      "stream",
      `Stream error (${retryCode})`,
    );
  }
  return new Error(message);
}

/** A gateway can report an error or ignore stream: true even with HTTP 200. */
function nonStreamError(url: string, body: string, apiKey: string): Error {
  const { detail, retryCode } = gatewayBodyError(body, apiKey);
  if (retryCode) {
    return new RetryableResponseError(
      `Gateway error from ${url}: ${detail}`,
      "stream",
      `Stream error (${retryCode})`,
    );
  }
  return new Error(
    `Gateway returned a non-stream response from ${url}: ${detail}`,
  );
}

function isModelOutput(event: {
  type?: unknown;
  item?: { type?: unknown };
}): boolean {
  if (event.type === "response.output_item.added") {
    return (
      event.item?.type === "function_call" ||
      event.item?.type === "compaction" ||
      event.item?.type === "web_search_call"
    );
  }
  if (event.type === "response.output_item.done")
    return typeof event.item?.type === "string";
  return (
    typeof event.type === "string" &&
    /^response\.(?:output_|refusal\.|reasoning_|function_call_arguments\.|compaction\.|web_search_call\.)/.test(
      event.type,
    )
  );
}

export async function* streamResponse(
  model: ModelConfig,
  req: ResponseRequest,
): AsyncGenerator<StreamEvent> {
  const { signal } = req;
  signal?.throwIfAborted();
  const request = {
    route: "responses",
    body: prepareResponsePayload(model, req),
    clientRequestId: randomUUID(),
  } as const;
  const observation = observeResponse(model, req.transport !== undefined);
  let retriedStall = false;
  let retriesAfterOutput = 0;
  try {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        yield* streamResponseAttempt(
          model,
          request,
          req.transport,
          signal,
          observation,
        );
        return;
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof RetryableResponseError)) throw error;
        const message = error.afterOutput
          ? `Responses stream interrupted after model output: ${error.message}`
          : error.message;
        if (error.stalled && retriedStall) {
          throw new Error(`${message} (stall retry already used)`, {
            cause: error,
          });
        }
        if (attempt >= providerDefaults.maxRetries) {
          throw new Error(`${message} (${attempt} retries exhausted)`, {
            cause: error,
          });
        }
        if (
          error.afterOutput &&
          retriesAfterOutput >= providerDefaults.maxRetriesAfterOutput
        ) {
          throw new Error(
            `${message} (${retriesAfterOutput} retries after output exhausted)`,
            { cause: error },
          );
        }
        const delayMs = retryDelayMs(attempt, error.retryAfter);
        if (delayMs > providerDefaults.maxRetryDelayMs) {
          throw new Error(
            `${message} (server requested a retry in ${Math.ceil(delayMs / 1000)}s, beyond the automatic wait limit)`,
            { cause: error },
          );
        }
        retriedStall ||= error.stalled;
        if (error.afterOutput) retriesAfterOutput++;
        const retry: ModelRetryEvent = {
          type: "model_retry",
          phase: error.phase,
          reason: error.reason,
          ...(error.afterOutput ? { afterOutput: true } : {}),
          attempt: attempt + 1,
          maxRetries: providerDefaults.maxRetries,
          delayMs,
          retryAt: Date.now() + delayMs,
        };
        const deadline = performance.now() + delayMs;
        observation.retry(retry);
        yield retry;
        await waitFor(Math.max(0, deadline - performance.now()), signal);
      }
    }
  } catch (error) {
    observation.finish(
      signal?.aborted ? "cancelled" : "error",
      performance.now(),
    );
    throw error;
  } finally {
    observation.finish(
      signal?.aborted ? "cancelled" : "closed",
      performance.now(),
    );
  }
}

async function* streamResponseAttempt(
  model: ModelConfig,
  request: Extract<ModelRequest, { route: "responses" }>,
  transport: ResponseStreamTransport | undefined,
  signal: AbortSignal | undefined,
  observation: ReturnType<typeof observeResponse>,
): AsyncGenerator<StreamEvent> {
  const endpoint = URL.parse(modelRequestUrl(model.baseUrl, request));
  const url = endpoint
    ? safeGatewayText(endpoint.origin + endpoint.pathname, model.apiKey)
    : "the model gateway";
  const controller = new AbortController();
  const timeoutMs = model.timeoutMs ?? providerDefaults.timeoutMs;
  let phase: ResponsePhase = "request";
  let outputStarted = false;
  let timer: NodeJS.Timeout | undefined;
  const resetIdleTimer = () => {
    clearTimeout(timer);
    const waitingFor = phase === "request" ? "response" : "stream data";
    const reason = phase === "request" ? "Response timeout" : "Stream stalled";
    timer = setTimeout(
      () =>
        controller.abort(
          new RetryableResponseError(
            `LLM request timed out: no ${waitingFor} for ${timeoutMs}ms`,
            phase,
            reason,
            null,
            true,
          ),
        ),
      timeoutMs,
    );
  };
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  const t0 = performance.now();
  resetIdleTimer();
  try {
    controller.signal.throwIfAborted();
    observation.startAttempt(t0);
    const res = await (
      transport
        ? transport(request.body, controller.signal, observation.webSocketEvent)
        : fetchModel(model, request, controller.signal)
    ).catch((error) => {
      throw controller.signal.reason ?? error;
    });
    controller.signal.throwIfAborted();
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { detail, permanent } = gatewayBodyError(text, model.apiKey);
      const message = `HTTP ${res.status} from ${url}: ${detail}`;
      if (!retryableStatuses.has(res.status) || permanent)
        throw new Error(message);
      controller.signal.throwIfAborted();
      throw new RetryableResponseError(
        message,
        phase,
        `HTTP ${res.status}`,
        res.headers.get("retry-after"),
      );
    }
    phase = "stream";
    if (!res.body)
      throw new RetryableResponseError(
        `Empty response body from ${url}`,
        phase,
        "Empty stream",
      );
    const contentType = res.headers.get("content-type") ?? "";
    if (/json/i.test(contentType) && !/event-stream/i.test(contentType))
      throw nonStreamError(url, await res.text().catch(() => ""), model.apiKey);

    let completed: any = null;
    let completedAt: number | undefined;
    let incompleteReason: string | undefined;
    const completedItems = new Map<number, ResponseOutputItem>();
    let compactionOpen = false;
    let sawCompaction = false;
    resetIdleTimer();
    for await (const { event, atEof } of readResponseEvents(
      res.body,
      url,
      model.apiKey,
    )) {
      if (
        event.type === "response.output_item.done" &&
        typeof event.item?.type === "string" &&
        Number.isInteger(event.output_index) &&
        event.output_index >= 0
      ) {
        completedItems.set(event.output_index, event.item);
      }
      if (atEof && isModelOutput(event)) {
        outputStarted = true;
        continue;
      }
      if (isModelOutput(event)) {
        outputStarted = true;
        resetIdleTimer();
        if (typeof event.delta !== "string" || event.delta.trim()) {
          observation.output(
            performance.now(),
            (event.type === "response.output_text.delta" ||
              event.type === "response.refusal.delta") &&
              typeof event.delta === "string"
              ? "delta"
              : undefined,
          );
        }
      }
      if (
        (event.type === "response.output_text.delta" ||
          event.type === "response.refusal.delta") &&
        typeof event.delta === "string"
      ) {
        yield { type: "text_delta", delta: event.delta };
      } else if (
        event.type === "response.reasoning_summary_text.delta" &&
        typeof event.delta === "string"
      ) {
        yield {
          type: "reasoning_delta",
          delta: event.delta,
          kind: "summary",
          ...(Number.isInteger(event.output_index)
            ? { outputIndex: event.output_index }
            : {}),
          ...(Number.isInteger(event.summary_index)
            ? { partIndex: event.summary_index }
            : {}),
        };
      } else if (
        event.type === "response.reasoning_text.delta" &&
        typeof event.delta === "string"
      ) {
        yield {
          type: "reasoning_delta",
          delta: event.delta,
          kind: "text",
          ...(Number.isInteger(event.output_index)
            ? { outputIndex: event.output_index }
            : {}),
          ...(Number.isInteger(event.content_index)
            ? { partIndex: event.content_index }
            : {}),
        };
      } else if (
        event.type === "response.output_item.added" &&
        event.item?.type === "compaction"
      ) {
        if (!compactionOpen) {
          compactionOpen = true;
          yield { type: "compaction_status", status: "started" };
        }
      } else if (event.type === "response.compaction.compacting") {
        if (!compactionOpen) {
          compactionOpen = true;
          yield { type: "compaction_status", status: "started" };
        }
        yield { type: "compaction_status", status: "progress" };
      } else if (
        event.type === "response.output_item.done" &&
        event.item?.type === "compaction"
      ) {
        if (!compactionOpen)
          yield { type: "compaction_status", status: "started" };
        yield { type: "compaction_status", status: "completed" };
        compactionOpen = false;
        sawCompaction = true;
      } else if (
        event.type === "response.function_call_arguments.delta" &&
        typeof event.delta === "string"
      ) {
        yield {
          type: "tool_call_delta",
          index: Number(event.output_index ?? 0),
          argumentsDelta: event.delta,
        };
      } else if (event.type === "response.completed") {
        completed = event.response;
        completedAt = performance.now();
        break;
      } else if (
        event.type === "response.incomplete" &&
        event.response?.incomplete_details?.reason === "max_output_tokens" &&
        Array.isArray(event.response?.output)
      ) {
        completed = event.response;
        completedAt = performance.now();
        incompleteReason = "max_output_tokens";
        break;
      } else if (
        event.type === "response.failed" ||
        event.type === "response.incomplete" ||
        event.type === "error"
      ) {
        throw streamFailure(event, model.apiKey);
      }
    }
    controller.signal.throwIfAborted();
    if (completedAt === undefined) {
      throw new RetryableResponseError(
        "Responses stream ended without a completed response.",
        phase,
        "Stream ended early",
      );
    }
    const validTerminal =
      incompleteReason !== undefined
        ? completed?.status === "incomplete" && Array.isArray(completed.output)
        : completed?.status === "completed" && Array.isArray(completed.output);
    if (!validTerminal) {
      throw new Error("Responses stream ended without a completed response.");
    }
    // Some gateways send the finalized items only in response.output_item.done events.
    const rawOutput: ResponseOutputItem[] =
      completed.output.length > 0
        ? completed.output
        : [...completedItems]
            .sort(([left], [right]) => left - right)
            .map(([, item]) => item);
    // Drop truncated function_call items when a response stops at max_output_tokens.
    const output: ResponseOutputItem[] =
      incompleteReason === undefined
        ? rawOutput
        : rawOutput.filter(
            (item) =>
              item?.type !== "function_call" ||
              (item.status !== "incomplete" &&
                typeof item.call_id === "string" &&
                typeof item.name === "string" &&
                typeof item.arguments === "string"),
          );
    if (output.some((item) => item?.type === "compaction") && !sawCompaction) {
      if (!compactionOpen)
        yield { type: "compaction_status", status: "started" };
      yield { type: "compaction_status", status: "completed" };
    }
    const response: ModelResponse = {
      output,
      ...extractOutput(output),
      ...(incompleteReason ? { incompleteReason } : {}),
      usage: normalizeUsage(
        completed.usage,
        model.gatewayOverheadTokens ?? providerDefaults.gatewayOverheadTokens,
      ),
      latencyMs: Math.round(completedAt - t0),
      serviceTier:
        typeof completed.service_tier === "string"
          ? completed.service_tier
          : undefined,
    };
    if (output.length)
      observation.output(
        completedAt,
        response.text?.trim() ? "completed" : undefined,
      );
    response.performance = observation.finish("ok", completedAt, response);
    yield { type: "done", response };
  } catch (error) {
    signal?.throwIfAborted();
    const failure =
      phase === "stream" && controller.signal.aborted
        ? controller.signal.reason
        : error;
    const code = transientNetworkCode(failure);
    const retryable =
      failure instanceof RetryableResponseError
        ? failure
        : code &&
          new RetryableResponseError(
            failure instanceof Error ? failure.message : String(failure),
            phase,
            `Network error (${code})`,
            null,
            false,
            { cause: failure },
          );
    if (retryable) retryable.afterOutput = outputStarted;
    throw retryable ?? failure;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    controller.abort();
  }
}

export async function calibrateGatewayOverhead(
  model: ModelConfig,
): Promise<number> {
  let inputTokens = 0;
  for await (const event of streamResponse(
    {
      ...model,
      reasoningEffort: "none",
      gatewayOverheadTokens: providerDefaults.gatewayOverheadTokens,
    },
    { input: [{ role: "user", content: "hi" }] },
  )) {
    if (event.type === "done")
      inputTokens = event.response.usage.rawPromptTokens;
  }
  return inputTokens > providerDefaults.calibrationThresholdTokens
    ? Math.max(0, inputTokens - providerDefaults.calibrationBaselineTokens)
    : providerDefaults.gatewayOverheadTokens;
}
