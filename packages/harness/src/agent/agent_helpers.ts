import { randomBytes } from "node:crypto";
import {
  summarizeContent,
  type InputContent,
  type ModelResponse,
  type ResponseItem,
  type UsageStats,
} from "@axiom/core";
import type { AgentRunOptions } from "./agent_types.ts";

/**
 * Some gateways number tool calls per response (call_0, call_1, ...). Call IDs key replayed
 * outputs, plans, task graphs and questions, so a reused ID gets a fresh one in both the replayed
 * output item and the parsed call before anything is saved or executed.
 */
export function withUniqueCallIds(
  response: ModelResponse,
  history: readonly ResponseItem[],
): ModelResponse {
  const used = new Set<string>();
  for (const item of history) {
    if (
      "type" in item &&
      item.type === "function_call" &&
      typeof item.call_id === "string"
    )
      used.add(item.call_id);
  }
  const toolCalls = [...response.toolCalls];
  let index = 0;
  let changed = false;
  const output = response.output.map((item) => {
    if (item.type !== "function_call") return item;
    const call = toolCalls[index];
    if (!call) return item;
    let id = call.id;
    if (used.has(id)) {
      do id = `call_${randomBytes(12).toString("hex")}`;
      while (used.has(id));
      toolCalls[index] = { ...call, id };
      item = { ...item, call_id: id };
      changed = true;
    }
    used.add(id);
    index++;
    return item;
  });
  return changed ? { ...response, output, toolCalls } : response;
}

export function emptyUsage(): UsageStats {
  return {
    rawPromptTokens: 0,
    netPromptTokens: 0,
    cachedTokens: 0,
    uncachedPromptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    effectiveBilledTokens: 0,
  };
}

export function addUsage(acc: UsageStats, u: UsageStats): void {
  acc.rawPromptTokens += u.rawPromptTokens;
  acc.netPromptTokens += u.netPromptTokens;
  acc.cachedTokens += u.cachedTokens;
  acc.uncachedPromptTokens += u.uncachedPromptTokens;
  acc.completionTokens += u.completionTokens;
  acc.reasoningTokens += u.reasoningTokens;
  acc.effectiveBilledTokens += u.effectiveBilledTokens;
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function abortErrorMessage(signal: AbortSignal | undefined): string {
  return signal?.reason instanceof Error
    ? signal.reason.message
    : "Run cancelled.";
}

export async function waitUntilResumedOrCancel(
  mailbox: AgentRunOptions["mailbox"] | AgentRunOptions["taskMailbox"],
  signal: AbortSignal | undefined,
): Promise<{ cancelled: false } | { cancelled: true; error: string }> {
  if (!mailbox) return { cancelled: false };
  try {
    await mailbox.waitUntilResumed(signal);
    return { cancelled: false };
  } catch (error) {
    return { cancelled: true, error: errorMessageOf(error) };
  }
}

export function countProjectedImageBytes(
  projected: readonly ResponseItem[],
): number {
  return projected.reduce((sum, item) => {
    if ("role" in item && (item.role === "user" || item.role === "developer")) {
      return sum + summarizeContent(item.content as InputContent).imageBytes;
    }
    if ("type" in item && item.type === "function_call_output") {
      return sum + summarizeContent(item.output as InputContent).imageBytes;
    }
    return sum;
  }, 0);
}

/** Wait for a promise, bounding how long it may linger after `signal` aborts. */
export async function awaitWithCancelGrace<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  graceMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  if (!signal) return { timedOut: false, value: await promise };
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    const arm = () => {
      if (timer) return;
      timer = setTimeout(() => resolve({ timedOut: true }), graceMs);
      timer.unref?.();
    };
    if (signal.aborted) arm();
    else {
      onAbort = arm;
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    const outcome = await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      timeout,
    ]);
    if (outcome.timedOut) promise.catch(() => {});
    return outcome;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function assertWithinImageBudget(
  totalImageBytes: number,
  maxRequestImageBytes: number,
): void {
  if (totalImageBytes > maxRequestImageBytes) {
    throw new Error(
      `IMAGE_BUDGET_EXCEEDED: active conversation images exceed ${maxRequestImageBytes} bytes. Rewind or start a new session before adding more images.`,
    );
  }
}
