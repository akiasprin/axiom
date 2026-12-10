/** Payload building, server compaction validation, and token-counting endpoints for Responses API. */

import { imageDefaults, providerDefaults } from "@axiom/settings";
import { detectImageMime, validateContent } from "./content.ts";
import { strictToolSchema } from "./tool_arguments.ts";
import {
  fetchModel,
  modelRequestUrl,
  type ModelRequest,
} from "./model_transport.ts";
import type {
  InputContent,
  ModelConfig,
  ResponseRequest,
  UsageStats,
} from "./provider_contract.ts";

export function normalizeUsage(
  rawUsage: any,
  overheadTokens: number = providerDefaults.gatewayOverheadTokens,
): UsageStats {
  const rawPrompt = Number(rawUsage?.input_tokens ?? 0);
  const completion = Number(rawUsage?.output_tokens ?? 0);
  const cached = Number(rawUsage?.input_tokens_details?.cached_tokens ?? 0);
  const reasoning = Number(
    rawUsage?.output_tokens_details?.reasoning_tokens ?? 0,
  );
  const netPrompt = Math.max(0, rawPrompt - overheadTokens);
  const uncachedPrompt = Math.max(0, rawPrompt - cached);
  const effectiveBilled = Math.round(
    uncachedPrompt +
      providerDefaults.cachedTokenBillingWeight * cached +
      completion,
  );
  return {
    rawPromptTokens: rawPrompt,
    netPromptTokens: netPrompt,
    cachedTokens: cached,
    uncachedPromptTokens: uncachedPrompt,
    completionTokens: completion,
    reasoningTokens: reasoning,
    effectiveBilledTokens: effectiveBilled,
  };
}

function isNativeContentParts(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((part) => part && typeof part === "object" && "type" in part)
  );
}

function encodeContent(
  content: InputContent,
): string | Record<string, unknown>[] {
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.kind === "text") return { type: "input_text", text: part.text };
    if (part.payload.kind !== "inline")
      throw new Error(
        "EXTERNAL_IMAGE_UNSUPPORTED: image references are not supported yet.",
      );
    return {
      type: "input_image",
      image_url: `data:${part.mimeType};base64,${part.payload.data}`,
      detail: part.detail ?? "auto",
    };
  });
}

export function buildResponsePayload(
  model: ModelConfig,
  req: ResponseRequest,
): Record<string, unknown> {
  let imageBytes = 0;
  const input = req.input.map((item) => {
    if ("role" in item && (item.role === "user" || item.role === "developer")) {
      // The compact endpoint may return native Responses input parts. Its entire
      // output is canonical and must be passed through, including unknown fields.
      if (isNativeContentParts(item.content)) return item;
      const summary = validateContent(item.content as InputContent);
      imageBytes += summary.imageBytes;
      return { ...item, content: encodeContent(item.content as InputContent) };
    }
    if ("type" in item && item.type === "function_call_output") {
      const content = item.output as InputContent;
      if (isNativeContentParts(content)) return item;
      const summary = validateContent(
        content,
        imageDefaults.maxImagesPerToolResult,
        imageDefaults.maxToolResultImageBytes,
      );
      imageBytes += summary.imageBytes;
      return { ...item, output: encodeContent(content) };
    }
    return item;
  });
  if (imageBytes > 0 && model.supportsImages === false)
    throw new Error(
      "IMAGE_INPUT_UNSUPPORTED: this model is configured without image input support.",
    );
  if (imageBytes > imageDefaults.maxRequestImageBytes)
    throw new Error(
      `IMAGE_BUDGET_EXCEEDED: request contains ${imageBytes} image bytes; limit is ${imageDefaults.maxRequestImageBytes}.`,
    );
  const payload: Record<string, unknown> = {
    model: model.id,
    input,
    stream: true,
    store: false,
  };
  if (req.instructions !== undefined) payload.instructions = req.instructions;
  if (req.tools?.length) {
    payload.tools = req.tools.map((tool) => {
      if ("type" in tool) return tool;
      return {
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.strict
          ? strictToolSchema(tool.parameters)
          : tool.parameters,
        ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
      };
    });
    payload.tool_choice = req.toolChoice ?? providerDefaults.toolChoice;
  }
  if (req.temperature !== undefined) payload.temperature = req.temperature;
  if (req.compactThreshold !== undefined) {
    if (
      !Number.isSafeInteger(req.compactThreshold) ||
      req.compactThreshold < 1000
    )
      throw new Error("Invalid compact threshold.");
    payload.context_management = [
      { type: "compaction", compact_threshold: req.compactThreshold },
    ];
  }
  if (req.maxOutputTokens !== undefined)
    payload.max_output_tokens = req.maxOutputTokens;
  const reasoningEffort =
    model.reasoningEffort ?? providerDefaults.reasoningEffort;
  if (reasoningEffort !== "none") {
    payload.reasoning = { effort: reasoningEffort, summary: "auto" };
    payload.include = ["reasoning.encrypted_content"];
  }
  if (model.serviceTier && model.serviceTier !== "none") {
    payload.service_tier = model.serviceTier;
  }
  return payload;
}

export function serializeResponsePayload(
  payload: Record<string, unknown>,
): string {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > providerDefaults.maxRequestBodyBytes)
    throw new Error(
      `REQUEST_TOO_LARGE: Responses request exceeds ${providerDefaults.maxRequestBodyBytes} bytes.`,
    );
  return body;
}

export function prepareResponsePayload(
  model: ModelConfig,
  req: ResponseRequest,
): string {
  return serializeResponsePayload(buildResponsePayload(model, req));
}

/** Caller cancellation plus a deadline covering headers and body; the abort reason names the endpoint. */
async function withDeadline<T>(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  label: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(new Error(`${label} timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function postModelJson(
  model: ModelConfig,
  request: ModelRequest,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const url = modelRequestUrl(model.baseUrl, request);
  return withDeadline(signal, timeoutMs, `POST ${url}`, async (deadline) => {
    const res = await fetchModel(model, request, deadline);
    if (!res.ok)
      throw new Error(
        `HTTP ${res.status} from ${url}: ${(await res.text()).slice(0, providerDefaults.httpErrorChars)}`,
      );
    return res.json();
  });
}

/** Stateless, server-owned checkpoint. The returned window must be replayed without pruning. */
export async function compactResponse(
  model: ModelConfig,
  input: ResponseRequest["input"],
  signal?: AbortSignal,
  onUsage?: (usage: UsageStats) => void,
): Promise<ResponseRequest["input"]> {
  const prepared = buildResponsePayload(model, { input });
  const request: ModelRequest = {
    route: "compact",
    body: serializeResponsePayload({ model: model.id, input: prepared.input }),
  };
  // Compaction is a model call; it shares the request timeout instead of waiting forever on a stalled gateway.
  const data = await postModelJson(
    model,
    request,
    model.timeoutMs ?? providerDefaults.timeoutMs,
    signal,
  );
  if (!data || typeof data !== "object" || !("output" in data)) {
    throw new Error(
      "Compact endpoint did not return a complete compaction window.",
    );
  }
  if (
    onUsage &&
    "usage" in data &&
    data.usage &&
    typeof data.usage === "object"
  ) {
    onUsage(
      normalizeUsage(
        data.usage,
        model.gatewayOverheadTokens ?? providerDefaults.gatewayOverheadTokens,
      ),
    );
  }
  return validateCompactionWindow(model, input, data.output);
}

function normalizedUserSignature(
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

function validateCompactionContent(
  value: unknown,
  isToolOutput: boolean,
  model: ModelConfig,
): number {
  const maxImages = isToolOutput
    ? imageDefaults.maxImagesPerToolResult
    : imageDefaults.maxImagesPerMessage;
  const maxTotalBytes = isToolOutput
    ? imageDefaults.maxToolResultImageBytes
    : imageDefaults.maxRequestImageBytes;
  if (typeof value === "string") return 0;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("Compact endpoint returned an item with invalid content.");
  }
  const isNative = value.every(
    (part) =>
      part &&
      typeof part === "object" &&
      !Array.isArray(part) &&
      typeof (part as { type?: unknown }).type === "string",
  );
  if (!isNative) {
    return validateContent(value as InputContent, maxImages, maxTotalBytes)
      .imageBytes;
  }
  let imageCount = 0;
  let imageBytes = 0;
  for (const part of value as Array<Record<string, unknown>>) {
    if (
      (part.type === "input_text" || part.type === "output_text") &&
      typeof part.text !== "string"
    ) {
      throw new Error(
        "Compact endpoint returned a text part without string text.",
      );
    }
    if (part.type === "input_image") {
      if (model.supportsImages === false) {
        throw new Error(
          "IMAGE_INPUT_UNSUPPORTED: this model is configured without image input support.",
        );
      }
      if (typeof part.image_url !== "string" || part.image_url.length === 0) {
        throw new Error("INVALID_IMAGE: compact window image_url is invalid.");
      }
      const match = /^data:([^;]+);base64,(.*)$/s.exec(part.image_url);
      if (!match) {
        throw new Error(
          "EXTERNAL_IMAGE_UNSUPPORTED: image references are not supported yet.",
        );
      }
      const [, mimeType, b64] = match;
      if (!b64 || b64.length > 4 * Math.ceil(imageDefaults.maxImageBytes / 3)) {
        throw new Error("INVALID_IMAGE: compact window image exceeds limit.");
      }
      const bytes = Buffer.from(b64, "base64");
      if (
        bytes.length === 0 ||
        bytes.length > imageDefaults.maxImageBytes ||
        bytes.toString("base64") !== b64 ||
        detectImageMime(bytes) !== mimeType
      ) {
        throw new Error(
          "INVALID_IMAGE: compact window contains invalid or oversized image data.",
        );
      }
      imageCount++;
      imageBytes += bytes.length;
      if (imageCount > maxImages || imageBytes > maxTotalBytes) {
        throw new Error(
          "IMAGE_BUDGET_EXCEEDED: compact window exceeds image limits.",
        );
      }
    }
  }
  return imageBytes;
}

const validRoles = new Set(["user", "developer", "assistant", "system"]);

function validateCompactionWindow(
  model: ModelConfig,
  input: ResponseRequest["input"],
  rawOutput: unknown,
): ResponseRequest["input"] {
  if (!Array.isArray(rawOutput) || rawOutput.length === 0) {
    throw new Error(
      "Compact endpoint did not return a complete compaction window.",
    );
  }
  let hasCompaction = false;
  let totalImageBytes = 0;
  const seenCalls = new Set<string>();
  const pendingCalls = new Set<string>();

  for (const entry of rawOutput) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("Compact endpoint returned a malformed item.");
    }
    const item = entry as Record<string, unknown>;
    const hasType = typeof item.type === "string" && item.type.length > 0;
    const hasRole = typeof item.role === "string" && validRoles.has(item.role);
    if (!hasType && !hasRole) {
      throw new Error("Compact endpoint returned an unrecognized item.");
    }
    if (item.type === "compaction") {
      if (
        item.encrypted_content !== undefined &&
        (typeof item.encrypted_content !== "string" ||
          item.encrypted_content.length === 0)
      ) {
        throw new Error(
          "Compact endpoint returned a malformed compaction item.",
        );
      }
      hasCompaction = true;
    } else if (item.type === "function_call") {
      if (
        typeof item.call_id !== "string" ||
        item.call_id.length === 0 ||
        typeof item.name !== "string" ||
        item.name.length === 0 ||
        typeof item.arguments !== "string"
      ) {
        throw new Error(
          "Compact endpoint returned an incomplete function_call item.",
        );
      }
      if (seenCalls.has(item.call_id)) {
        throw new Error(
          "Compact endpoint returned a duplicate function_call id.",
        );
      }
      seenCalls.add(item.call_id);
      pendingCalls.add(item.call_id);
    } else if (item.type === "function_call_output") {
      if (typeof item.call_id !== "string" || item.call_id.length === 0) {
        throw new Error(
          "Compact endpoint returned a function_call_output without call_id.",
        );
      }
      if (!pendingCalls.delete(item.call_id)) {
        throw new Error(
          "Compact endpoint returned an unpaired function_call_output.",
        );
      }
      totalImageBytes += validateCompactionContent(item.output, true, model);
    } else if (item.role === "user" || item.role === "developer") {
      totalImageBytes += validateCompactionContent(item.content, false, model);
    }
  }

  if (!hasCompaction) {
    throw new Error(
      "Compact endpoint did not return a complete compaction window.",
    );
  }
  if (pendingCalls.size > 0) {
    throw new Error("Compact endpoint returned an unpaired function_call.");
  }
  if (totalImageBytes > imageDefaults.maxRequestImageBytes) {
    throw new Error(
      `IMAGE_BUDGET_EXCEEDED: compact window contains ${totalImageBytes} image bytes; limit is ${imageDefaults.maxRequestImageBytes}.`,
    );
  }

  const latestInputUser = input.findLast(
    (item) => "role" in item && item.role === "user",
  );
  if (latestInputUser && "content" in latestInputUser) {
    const expected = normalizedUserSignature(latestInputUser.content);
    if (expected) {
      const retained = rawOutput.some((entry) => {
        const item = entry as Record<string, unknown>;
        if (item.role !== "user") return false;
        const actual = normalizedUserSignature(item.content);
        return (
          actual !== undefined &&
          actual.text === expected.text &&
          actual.images.length === expected.images.length &&
          actual.images.every((img, idx) => img === expected.images[idx])
        );
      });
      if (!retained) {
        throw new Error("Compact endpoint dropped the latest user prompt.");
      }
    }
  }

  const validated = rawOutput as ResponseRequest["input"];
  serializeResponsePayload(buildResponsePayload(model, { input: validated }));
  return validated;
}

/** Exact request token count when the provider implements the Responses counting endpoint. */
export async function countInputTokens(
  model: ModelConfig,
  input: ResponseRequest["input"],
  tools?: ResponseRequest["tools"],
  signal?: AbortSignal,
  instructions?: string,
): Promise<number> {
  const payload = buildResponsePayload(model, { input, tools, instructions });
  delete payload.stream;
  delete payload.store;
  delete payload.include;
  delete payload.service_tier;
  const request: ModelRequest = {
    route: "inputTokens",
    body: serializeResponsePayload(payload),
  };
  const timeoutMs = Math.min(
    model.timeoutMs ?? providerDefaults.timeoutMs,
    providerDefaults.countTimeoutMs,
  );
  const data = await postModelJson(model, request, timeoutMs, signal);
  if (
    !data ||
    typeof data !== "object" ||
    !("input_tokens" in data) ||
    !Number.isSafeInteger(data.input_tokens) ||
    (data.input_tokens as number) < 0
  )
    throw new Error("Invalid input token count.");
  return data.input_tokens as number;
}
