/** Durable request projection and provider-aware context compaction. */

import {
  compactResponse,
  countInputTokens,
  streamResponse,
  type ModelConfig,
  type ModelRetryEvent,
  type ResponseItem,
  type ResponseToolDefinition,
  type UsageStats,
} from "@axiom/core";
import { contextDefaults } from "@axiom/settings";
import {
  contextSummaryPrompt,
  formatCompactedHistory,
  formatContextSummaryInput,
  retainedVerificationEvidenceHeader,
} from "../prompts/context.ts";
import { withoutSavedConnectedDirectoryList } from "../prompts/system.ts";
import { contextModelKey } from "../session/session_context.ts";
import type { ContextCheckpoint } from "../session/session_records.ts";
import { headTailTruncate } from "../tools/files/fs_utils.ts";
import { pruneContextImages } from "./context_images.ts";

export interface ContextPersistence {
  checkpoint?: ContextCheckpoint;
  usage?: ContextUsageAnchor;
  save?: (
    mode: ContextCheckpoint["mode"],
    throughItem: number,
    window: readonly ResponseItem[],
  ) => Promise<void> | void;
  /** Identify runtime messages by their position in the uncompressed conversation. */
  isInternal?: (rawIndex: number) => boolean;
}

interface RequestContext {
  instructions?: string;
  runtimeInstructions?: () => string | undefined;
  liveConnectedDirs?: boolean;
}

export interface ContextUsageAnchor {
  throughItem: number;
  tokens: number;
}

/** A conservative byte-based estimate for new text. Other input needs a gateway count. */
function estimateAddedTokens(
  raw: readonly ResponseItem[],
  start: number,
  budget: number,
): number {
  let tokens = 0;
  for (let index = start; index < raw.length && tokens < budget; index++) {
    const item = raw[index]!;
    let content: unknown;
    // Developer updates can also change the tool schema, so only estimate ordinary additions.
    if ("role" in item && item.role === "user") content = item.content;
    else if ("type" in item && item.type === "function_call_output")
      content = item.output;
    else return Infinity;

    tokens += contextDefaults.preflightItemOverheadTokens;
    if (typeof content === "string") tokens += Buffer.byteLength(content);
    else if (Array.isArray(content)) {
      for (const part of content) {
        if (
          (part?.kind !== "text" && part?.type !== "input_text") ||
          typeof part.text !== "string"
        )
          return Infinity;
        tokens +=
          contextDefaults.preflightItemOverheadTokens +
          Buffer.byteLength(part.text);
        if (tokens >= budget) break;
      }
    } else return Infinity;
  }
  return tokens;
}

export type ContextActivity =
  | { kind: "counting"; status: "started" | "finished" }
  | {
      kind: "compaction";
      mode: "server" | "client";
      status: "started" | "progress" | "completed" | "fallback" | "failed";
      completedChunks?: number;
      totalChunks?: number;
    };

function pendingCalls(items: readonly ResponseItem[]): boolean {
  const pending = new Set<string>();
  for (const item of items) {
    if (
      "type" in item &&
      item.type === "function_call" &&
      typeof item.call_id === "string"
    )
      pending.add(item.call_id);
    if (
      "type" in item &&
      item.type === "function_call_output" &&
      typeof item.call_id === "string"
    )
      pending.delete(item.call_id);
  }
  return pending.size > 0;
}

function userPromptSignature(
  content: unknown,
): { text: string; images: string[] } | undefined {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  const images: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const record = part as Record<string, unknown>;
    if (
      (record.kind === "text" || record.type === "input_text") &&
      typeof record.text === "string"
    ) {
      texts.push(record.text);
    } else if (
      record.kind === "image" &&
      record.payload &&
      typeof record.payload === "object"
    ) {
      const payload = record.payload as Record<string, unknown>;
      if (
        payload.kind === "inline" &&
        typeof record.mimeType === "string" &&
        typeof payload.data === "string"
      ) {
        images.push(`data:${record.mimeType};base64,${payload.data}`);
      }
    } else if (
      record.type === "input_image" &&
      typeof record.image_url === "string"
    ) {
      images.push(record.image_url);
    }
  }
  return { text: texts.join(""), images };
}

function windowRetainsUserPrompt(
  window: readonly ResponseItem[],
  prompt: ResponseItem,
): boolean {
  if (!("role" in prompt) || prompt.role !== "user") return true;
  const expected = userPromptSignature(prompt.content);
  if (!expected) return true;
  return window.some((item) => {
    if (!("role" in item) || item.role !== "user") return false;
    const actual = userPromptSignature(item.content);
    return (
      actual !== undefined &&
      actual.text === expected.text &&
      actual.images.length === expected.images.length &&
      actual.images.every((img, idx) => img === expected.images[idx])
    );
  });
}

function unsupported(error: unknown, feature: RegExp): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const [, status, url, body] =
    /^HTTP (400|404|405|422|501) from (\S+):\s*([\s\S]*)/.exec(message) ?? [];
  if (!body && status !== "405" && status !== "501") return false;
  if (
    url &&
    /\/responses\/(?:compact|input_tokens)$/.test(url) &&
    (status === "405" ||
      status === "501" ||
      (status === "404" &&
        /^(?:404\s+(?:page\s+)?)?not found\.?\s*$/i.test(body ?? "")))
  )
    return true;
  return (
    !!body &&
    feature.test(body) &&
    /\b(?:unknown|unsupported|unrecognized|unexpected|not (?:supported|implemented|found))\b/i.test(
      body,
    )
  );
}

export function isContextOverflow(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = /\b(?:context_(?:length|window)|input_token_limit)_exceeded\b/i;
  const contextError =
    /\bcontext (?:window|length)(?: (?:was|is))? exceeded\b|\bexceed(?:s|ed)? (?:the )?(?:maximum )?context (?:window|length)\b/i;
  const inputError =
    /\b(?:input|prompt) tokens exceed(?:s|ed)? (?:the )?(?:maximum |allowed )?(?:limit|budget)\b/i;
  if (
    code.test(message) ||
    contextError.test(message) ||
    inputError.test(message)
  )
    return true;
  return (
    reportedContextLimit(error) !== undefined &&
    /\b(?:you (?:requested|provided)|your (?:request|input) (?:has|contains|has used))\b/i.test(
      message,
    )
  );
}

export function isRequestBodyOverflow(error: unknown): boolean {
  return /^(?:HTTP 413\b|REQUEST_TOO_LARGE:)/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

/** Use a numeric limit only when the provider states one. */
export function reportedContextLimit(error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const inputLimit =
    /\binput token limit(?: is)?[\s:]*(\d+(?:,\d{3})*)(?=\s|[.";}]|$)/i.exec(
      message,
    )?.[1];
  const contextLimit =
    /\b(?:maximum context length is|context window(?: size)? (?:is|of))[\s:]*(\d+(?:,\d{3})*)\s+tokens\b/i.exec(
      message,
    )?.[1];
  const limit = Number((inputLimit ?? contextLimit)?.replaceAll(",", ""));
  return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

function displayItem(item: ResponseItem): string {
  return JSON.stringify(item, (key, value) => {
    if (
      key === "encrypted_content" ||
      (key === "data" &&
        typeof value === "string" &&
        value.length > contextDefaults.maxInlineDataChars)
    )
      return "[opaque content]";
    if (
      key === "image_url" &&
      typeof value === "string" &&
      value.startsWith("data:")
    )
      return "[image]";
    return value;
  });
}

const verificationTools = new Set(["exec_command", "get_graph", "wait_graph"]);

function retainedVerificationEvidence(
  raw: readonly ResponseItem[],
  recent: readonly ResponseItem[],
): ResponseItem[] {
  const outputs = new Map<string, string>();
  const recentCallIds = new Set(
    recent.flatMap((item) =>
      "type" in item && item.type === "function_call_output"
        ? [item.call_id]
        : [],
    ),
  );
  const retained: string[] = [];
  let verificationResults = 0;
  for (
    let index = raw.length - 1;
    index >= 0 &&
    verificationResults < contextDefaults.retainedVerificationResults;
    index--
  ) {
    const item = raw[index]!;
    if (!("type" in item) || typeof item.call_id !== "string") continue;
    if (
      item.type === "function_call_output" &&
      typeof item.output === "string"
    ) {
      outputs.set(item.call_id, item.output);
    } else if (item.type === "function_call") {
      const result = outputs.get(item.call_id);
      outputs.delete(item.call_id);
      if (
        result === undefined ||
        typeof item.name !== "string" ||
        !verificationTools.has(item.name)
      )
        continue;
      verificationResults++;
      if (recentCallIds.has(item.call_id)) continue;
      const args =
        typeof item.arguments === "string"
          ? headTailTruncate(
              item.arguments,
              contextDefaults.retainedVerificationArgsChars,
            ).text
          : "{}";
      const output = headTailTruncate(
        result,
        contextDefaults.retainedVerificationOutputChars,
      ).text;
      retained.push(
        JSON.stringify({ callId: item.call_id, tool: item.name, args, output }),
      );
    }
  }
  return retained.length
    ? [
        {
          role: "user",
          content: `${retainedVerificationEvidenceHeader}\n${retained.reverse().join("\n")}`,
        },
      ]
    : [];
}

export class ContextManager {
  /** Count of the prepared input, or the last reported usage when based on usage. */
  lastInputTokens = 0;
  private lastInputTokensExact = false;
  get inputTokensExact(): boolean {
    return this.lastInputTokensExact;
  }
  private checkpoint?: ContextCheckpoint;
  private serverSupported: boolean;
  private countingSupported = true;
  private usage?: ContextUsageAnchor;
  private preparedContext?: {
    runtime?: string;
    tools: readonly ResponseToolDefinition[];
    transient?: string;
  };
  inputBasedOnUsage = false;
  private readonly model: ModelConfig;
  private readonly systemPrompt?: string;
  private readonly requestContext?: RequestContext;
  private readonly transientContext?: () => string | undefined;
  private readonly persist: ContextPersistence["save"];
  private readonly isInternal: ContextPersistence["isInternal"];
  private readonly onActivity?: (activity: ContextActivity) => void;
  private readonly onRetry?: (event: ModelRetryEvent) => void;
  private readonly onUsage?: (usage: UsageStats) => void;

  constructor(
    model: ModelConfig,
    persistence: ContextPersistence = {},
    systemPrompt?: string,
    onActivity?: (activity: ContextActivity) => void,
    requestContext?: RequestContext,
    onRetry?: (event: ModelRetryEvent) => void,
    transientContext?: () => string | undefined,
    onUsage?: (usage: UsageStats) => void,
  ) {
    this.model = model;
    this.systemPrompt = systemPrompt;
    this.requestContext = requestContext;
    this.transientContext = transientContext;
    // A saved measurement may have used different caller-supplied instructions.
    this.usage =
      requestContext?.instructions === undefined
        ? persistence.usage
        : undefined;
    this.checkpoint =
      persistence.checkpoint?.modelKey === contextModelKey(model)
        ? persistence.checkpoint
        : undefined;
    this.persist = persistence.save;
    this.isInternal = persistence.isInternal;
    this.onActivity = onActivity;
    this.onRetry = onRetry;
    this.onUsage = onUsage;
    this.serverSupported = model.supportsServerCompaction !== false;
  }

  /** The request input: the active window, with older images replaced by a note. */
  project(raw: readonly ResponseItem[]): ResponseItem[] {
    return pruneContextImages(this.activeWindow(raw));
  }

  private activeWindow(raw: readonly ResponseItem[]): readonly ResponseItem[] {
    const start =
      this.checkpoint && this.checkpoint.throughItem <= raw.length
        ? this.checkpoint.throughItem
        : 0;
    for (let i = raw.length - 1; i >= start; i--) {
      const item = raw[i];
      if ("type" in item && item.type === "compaction") return raw.slice(i);
    }
    if (!this.checkpoint || this.checkpoint.throughItem > raw.length)
      return raw;
    return [
      ...this.checkpoint.window,
      ...raw.slice(this.checkpoint.throughItem),
    ];
  }

  private async save(
    mode: ContextCheckpoint["mode"],
    raw: readonly ResponseItem[],
    window: ResponseItem[],
    measuredTokens?: number,
  ): Promise<void> {
    if (pendingCalls(raw))
      throw new Error("Cannot compact while tool calls are unfinished.");
    await this.persist?.(mode, raw.length, window);
    this.usage =
      measuredTokens === undefined
        ? undefined
        : { tokens: measuredTokens, throughItem: raw.length };
    this.checkpoint = {
      type: "context_checkpoint",
      ts: new Date().toISOString(),
      mode,
      modelKey: contextModelKey(this.model),
      throughItem: raw.length,
      sourceHash: "",
      window,
    };
  }

  /** Automatic compaction is returned as a normal output item, sometimes before tool calls. */
  async captureServerOutput(raw: readonly ResponseItem[]): Promise<void> {
    if (pendingCalls(raw)) return;
    const start = this.checkpoint?.throughItem ?? 0;
    let last = -1;
    for (let i = start; i < raw.length; i++) {
      const item = raw[i];
      if ("type" in item && item.type === "compaction") last = i;
    }
    if (last >= 0) await this.save("server", raw, [...raw.slice(last)]);
  }

  get compactThreshold(): number | undefined {
    const context = this.model.contextWindowTokens;
    const input = this.model.maxInputTokens ?? context;
    const {
      minWindowTokens,
      compactionTargetRatio,
      minCompactThresholdTokens,
      maxOutputReserveTokens,
      outputReserveRatio,
      minInputReserveTokens,
      inputReserveRatio,
    } = contextDefaults;
    if (input === undefined || (context ?? input) < minWindowTokens)
      return undefined;
    if (context === undefined) return Math.floor(input * compactionTargetRatio);
    // Gateway maxOutputTokens is a model capability, not the output budget requested for every turn.
    const reserve = Math.min(
      this.model.maxOutputTokens ?? Infinity,
      maxOutputReserveTokens,
      Math.floor(context * outputReserveRatio),
    );
    return Math.max(
      minCompactThresholdTokens,
      Math.floor(
        Math.min(
          context * compactionTargetRatio,
          input * compactionTargetRatio,
          context -
            reserve -
            Math.max(minInputReserveTokens, context * inputReserveRatio),
        ),
      ),
    );
  }

  get serverThreshold(): number | undefined {
    return this.serverSupported && !this.transientContext?.()
      ? this.compactThreshold
      : undefined;
  }

  withTransientContext(input: ResponseItem[]): ResponseItem[] {
    if (this.requestContext?.liveConnectedDirs) {
      input = input.map((item) => {
        if (!(
          "role" in item &&
          item.role === "developer" &&
          typeof item.content === "string"
        ))
          return item;
        const content = withoutSavedConnectedDirectoryList(item.content);
        return content === item.content ? item : { ...item, content };
      });
    }
    const compacted = input.findLastIndex(
      (item) => "type" in item && item.type === "compaction",
    );
    const runtime = this.requestContext?.runtimeInstructions?.();
    const systemPrompt =
      this.systemPrompt && this.requestContext?.liveConnectedDirs
        ? withoutSavedConnectedDirectoryList(this.systemPrompt)
        : this.systemPrompt;
    const replaySystemPrompt =
      compacted >= 0 &&
      systemPrompt &&
      !input.some(
        (item) =>
          "role" in item &&
          item.role === "developer" &&
          item.content === systemPrompt,
      );
    const contextItems: ResponseItem[] = [];
    if (replaySystemPrompt)
      contextItems.push({ role: "developer", content: systemPrompt });
    if (runtime)
      contextItems.push({
        role: "developer",
        content: `## Runtime context\n${runtime}`,
      });
    const content = this.transientContext?.();
    // Keep unchanged skill text at the same input index as the conversation grows.
    if (content !== undefined) contextItems.push({ role: "user", content });
    if (!contextItems.length) return input;
    const index =
      compacted >= 0
        ? compacted + 1
        : input[0] && "role" in input[0] && input[0].role === "developer"
          ? 1
          : 0;
    return [...input.slice(0, index), ...contextItems, ...input.slice(index)];
  }

  disableServer(): void {
    this.serverSupported = false;
    this.model.supportsServerCompaction = false;
  }
  serverRejected(error: unknown): boolean {
    return (
      this.serverSupported &&
      unsupported(
        error,
        /\b(?:context_management|compact_threshold|compaction)\b|\/responses\/compact\b/i,
      )
    );
  }

  observeUsage(tokens: number, throughItem: number): void {
    if (Number.isSafeInteger(tokens) && tokens > 0)
      this.usage = { tokens, throughItem };
  }

  private async count(
    input: ResponseItem[],
    tools: readonly ResponseToolDefinition[],
    signal?: AbortSignal,
  ): Promise<number | undefined> {
    if (!this.countingSupported) return undefined;
    this.onActivity?.({ kind: "counting", status: "started" });
    try {
      return await countInputTokens(
        this.model,
        this.withTransientContext(input),
        tools,
        signal,
        this.requestContext?.instructions,
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      if (unsupported(error, /\binput_tokens\b/i))
        this.countingSupported = false;
      return undefined;
    } finally {
      this.onActivity?.({ kind: "counting", status: "finished" });
    }
  }

  private reportInput(count?: number, lastUsage?: number): void {
    this.lastInputTokensExact = count !== undefined;
    this.inputBasedOnUsage = count === undefined && lastUsage !== undefined;
    this.lastInputTokens = count ?? lastUsage ?? 0;
  }

  async prepare(
    raw: readonly ResponseItem[],
    tools: readonly ResponseToolDefinition[],
    signal?: AbortSignal,
    countBeforeRequest = true,
  ): Promise<ResponseItem[]> {
    await this.captureServerOutput(raw);
    const input = this.project(raw);
    const runtime = this.requestContext?.runtimeInstructions?.();
    const previous = this.preparedContext;
    const transient = this.transientContext?.();
    if (
      previous?.transient !== transient ||
      (previous &&
        (previous.runtime !== runtime ||
          (previous.tools !== tools &&
            JSON.stringify(previous.tools) !== JSON.stringify(tools))))
    )
      this.usage = undefined;
    this.preparedContext = { runtime, tools, transient };
    const usage = this.usage;
    const anchor =
      usage &&
      Number.isSafeInteger(usage.tokens) &&
      usage.tokens >= 0 &&
      Number.isSafeInteger(usage.throughItem) &&
      usage.throughItem <= raw.length &&
      usage.throughItem >= (this.checkpoint?.throughItem ?? 0)
        ? usage
        : undefined;
    const lastUsage = anchor?.tokens;
    this.reportInput(undefined, lastUsage);
    const threshold = this.compactThreshold;
    if (!countBeforeRequest || !threshold) return input;
    if (anchor) {
      // Use the estimate only to schedule a count. Display the last measured value until the gateway responds.
      const budget =
        threshold * contextDefaults.preflightThresholdRatio - anchor.tokens;
      if (
        budget > 0 &&
        estimateAddedTokens(raw, anchor.throughItem, budget) < budget
      )
        return input;
    }
    const firstConversationItem = input.findIndex(
      (item) => !("role" in item && item.role === "developer"),
    );
    const lastConversationItem = input.findLastIndex(
      (item) => !("role" in item && item.role === "developer"),
    );
    if (!transient && firstConversationItem === lastConversationItem)
      return input;
    const size = await this.count(input, tools, signal);
    this.reportInput(size, lastUsage);
    if (size === undefined) return input;
    this.usage = { tokens: size, throughItem: raw.length };
    if (size < threshold) return input;

    const inputLimit =
      this.model.maxInputTokens ?? this.model.contextWindowTokens;
    if (
      this.serverSupported &&
      !transient &&
      inputLimit !== undefined &&
      size < inputLimit
    ) {
      this.onActivity?.({
        kind: "compaction",
        mode: "server",
        status: "started",
      });
      let outcome: "completed" | "fallback" | "failed" = "fallback";
      try {
        const window = await compactResponse(
          this.model,
          input,
          signal,
          this.onUsage,
        );
        const latestPrompt = raw.findLast(
          (item, index) =>
            "role" in item && item.role === "user" && !this.isInternal?.(index),
        );
        if (latestPrompt && !windowRetainsUserPrompt(window, latestPrompt)) {
          throw new Error("Compact endpoint dropped the latest user prompt.");
        }
        const remaining = await this.count(window, tools, signal);
        if (remaining === undefined || remaining < threshold) {
          await this.save("server", raw, window, remaining);
          this.reportInput(remaining);
          outcome = "completed";
          return this.project(raw);
        }
      } catch (error) {
        if (signal?.aborted) {
          outcome = "failed";
          throw error;
        }
        // An unsupported endpoint is disabled; a transient failure (5xx, timeout, malformed window)
        // falls back to client compaction for this request only.
        if (this.serverRejected(error)) this.disableServer();
      } finally {
        this.onActivity?.({
          kind: "compaction",
          mode: "server",
          status: outcome,
        });
      }
    }
    try {
      await this.compactClient(raw, threshold, signal, tools);
    } catch (error) {
      // Below the hard limit compaction is only preventive: send the request uncompacted rather than
      // failing the turn. An actual overflow is still handled after the request.
      if (signal?.aborted || inputLimit === undefined || size >= inputLimit)
        throw error;
      return input;
    }
    return this.project(raw);
  }

  /** Compact only the current projection. Replay the provider's opaque prefix verbatim. */
  async compactClient(
    raw: readonly ResponseItem[],
    limit?: number,
    signal?: AbortSignal,
    tools: readonly ResponseToolDefinition[] = [],
  ): Promise<void> {
    const source = this.project(raw);
    if (pendingCalls(source))
      throw new Error("Cannot compact while tool calls are unfinished.");
    const prefixEnd =
      source.findLastIndex(
        (item) => "type" in item && item.type === "compaction",
      ) + 1;
    const prefix = source.slice(0, prefixEnd);
    const active = source.slice(prefixEnd);
    const developers = active.filter(
      (item) => "role" in item && item.role === "developer",
    );
    const developer = developers[0];
    const latestDeveloper = developers.at(-1);
    const original = active.filter(
      (item) => !("role" in item && item.role === "developer"),
    );
    // Pick the actual user prompt from the journal, even when the projection contains internal user-role messages.
    const latestPrompt = raw.findLast(
      (item, index) =>
        "role" in item && item.role === "user" && !this.isInternal?.(index),
    );
    let promptIndex = latestPrompt ? original.lastIndexOf(latestPrompt) : -1;
    if (latestPrompt && promptIndex < 0 && this.checkpoint?.mode === "client") {
      // A reopened checkpoint holds its own deserialized copy of a retained prompt.
      const serialized = JSON.stringify(latestPrompt);
      promptIndex = original.findLastIndex(
        (item) =>
          "role" in item &&
          item.role === "user" &&
          JSON.stringify(item) === serialized,
      );
    }
    const pending = new Set<string>();
    let keepFrom = 0;
    let lastCompleteBatch = 0;
    for (const [index, item] of original.entries()) {
      if (index === promptIndex && !pending.size) keepFrom = index;
      if ("type" in item && item.type === "function_call")
        pending.add(String(item.call_id));
      if (
        "type" in item &&
        item.type === "function_call_output" &&
        pending.delete(String(item.call_id)) &&
        !pending.size
      ) {
        keepFrom = Math.max(keepFrom, lastCompleteBatch);
        lastCompleteBatch = index + 1;
      }
    }
    let old = original
      .slice(0, keepFrom)
      .filter((_item, index) => index !== promptIndex);
    if (old.length === 0 && lastCompleteBatch > keepFrom) {
      // A single completed batch may be the source of overflow. Compact it as a unit and keep its bounded evidence.
      keepFrom = lastCompleteBatch;
      old = original
        .slice(0, keepFrom)
        .filter((_item, index) => index !== promptIndex);
    }
    const recent = original.slice(keepFrom);
    if (old.length === 0)
      throw new Error(
        "CONTEXT_SINGLE_TURN_TOO_LARGE: no older completed items can be summarized.",
      );
    const evidence = retainedVerificationEvidence(raw, recent);

    const contextWindow = this.model.contextWindowTokens;
    const summaryTarget = Math.min(
      contextDefaults.summaryTargetTokens,
      this.model.maxOutputTokens ?? Infinity,
      contextWindow
        ? Math.max(
            1,
            Math.floor(contextWindow * contextDefaults.summaryWindowRatio),
          )
        : Infinity,
    );
    const chunks = [old.map(displayItem).join("\n")];
    const summaryModel: ModelConfig = {
      ...this.model,
      reasoningEffort:
        this.model.reasoningEffort === "none"
          ? "none"
          : contextDefaults.summaryReasoningEffort,
    };
    this.onActivity?.({
      kind: "compaction",
      mode: "client",
      status: "started",
    });
    try {
      let summary = "";
      for (let index = 0; index < chunks.length;) {
        const chunk = chunks[index]!;
        const request: ResponseItem[] = [
          {
            role: "developer",
            content: `${contextSummaryPrompt} Aim for a summary within ${summaryTarget} tokens.`,
          },
          { role: "user", content: formatContextSummaryInput(summary, chunk) },
        ];
        let next = "";
        try {
          for await (const event of streamResponse(summaryModel, {
            input: request,
            signal,
          })) {
            if (event.type === "done") {
              next = event.response.text ?? "";
              this.onUsage?.(event.response.usage);
            } else if (event.type === "model_retry") this.onRetry?.(event);
          }
        } catch (error) {
          // Split only when the actual request does not fit. Keep earlier accepted summaries.
          if (
            signal?.aborted ||
            !(isContextOverflow(error) || isRequestBodyOverflow(error)) ||
            chunk.length < 2
          )
            throw error;
          let cut = Math.floor(chunk.length / 2);
          if (
            chunk.charCodeAt(cut) >= 0xdc00 &&
            chunk.charCodeAt(cut) <= 0xdfff
          )
            cut++;
          if (cut === chunk.length) throw error;
          chunks.splice(index, 1, chunk.slice(0, cut), chunk.slice(cut));
          this.onActivity?.({
            kind: "compaction",
            mode: "client",
            status: "progress",
            completedChunks: index,
            totalChunks: chunks.length,
          });
          continue;
        }
        if (!next.trim())
          throw new Error("Client compaction returned an empty summary.");
        summary = next.trim();
        index++;
        this.onActivity?.({
          kind: "compaction",
          mode: "client",
          status: "progress",
          completedChunks: index,
          totalChunks: chunks.length,
        });
      }
      const window: ResponseItem[] = [
        ...prefix,
        ...(developer ? [developer] : []),
        {
          role: "user",
          content: formatCompactedHistory(summary),
        },
        ...(latestDeveloper && latestDeveloper !== developer
          ? [latestDeveloper]
          : []),
        ...evidence,
        ...(latestPrompt && (promptIndex < 0 || promptIndex < keepFrom)
          ? [latestPrompt]
          : []),
        ...recent,
      ];
      const remaining =
        limit === undefined
          ? undefined
          : await this.count(window, tools, signal);
      if (
        remaining !== undefined &&
        limit !== undefined &&
        remaining >= limit
      ) {
        throw new Error(
          `CONTEXT_BUDGET_EXCEEDED: gateway counted ${remaining} input tokens after compaction (budget ${limit}).`,
        );
      }
      await this.save("client", raw, window, remaining);
      this.reportInput(remaining);
      this.onActivity?.({
        kind: "compaction",
        mode: "client",
        status: "completed",
        totalChunks: chunks.length,
        completedChunks: chunks.length,
      });
    } catch (error) {
      this.onActivity?.({
        kind: "compaction",
        mode: "client",
        status: "failed",
      });
      throw error;
    }
  }
}
