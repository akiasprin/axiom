import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type {
  ModelConfig,
  ModelResponse,
  ModelRetryEvent,
  ResponsePerformance,
} from "./provider_contract.ts";
import type { WebSocketResponseEvent } from "./model_transport.ts";

export function observeResponse(
  { id: modelId, onResponsePerformance }: ModelConfig,
  usesTransportOverride: boolean,
) {
  const file = process.env.AXIOM_DEBUG_LOG;

  const requestId = file ? randomUUID() : undefined;
  let startedAt: number | undefined;
  let firstOutputAt: number | undefined;
  let firstTextAt: number | undefined;
  let firstTextSource: "delta" | "completed" | undefined;
  let attempts = 0;
  let backoffStartedAt: number | undefined;
  let backoffMs = 0;
  let finished = false;
  let webSocketContinuations = 0;
  let webSocketReplays = 0;

  const write = (event: string, fields: string) => {
    if (!file) return;
    try {
      appendFileSync(
        file,
        `${new Date().toISOString()} ${event} request=${requestId} model=${JSON.stringify(modelId)} ${fields}\n`,
        { mode: 0o600 },
      );
    } catch {
      // Diagnostics must not change the outcome of a model request.
    }
  };
  const elapsed = (end: number | undefined) =>
    end === undefined || startedAt === undefined
      ? undefined
      : Math.round(end - startedAt);
  const endBackoff = (at: number) => {
    if (backoffStartedAt === undefined) return;
    backoffMs += at - backoffStartedAt;
    backoffStartedAt = undefined;
  };

  return {
    startAttempt(at: number) {
      startedAt ??= at;
      attempts++;
      endBackoff(at);
    },
    output(at: number, textSource?: "delta" | "completed") {
      firstOutputAt ??= at;
      if (textSource && firstTextAt === undefined) {
        firstTextAt = at;
        firstTextSource = textSource;
      }
    },
    retry(event: ModelRetryEvent) {
      backoffStartedAt = performance.now();
      write(
        "llm.retry",
        `retry=${event.attempt}/${event.maxRetries} phase=${event.phase} delayMs=${event.delayMs} reason=${JSON.stringify(event.reason)}`,
      );
    },
    webSocketEvent(event: WebSocketResponseEvent) {
      if (event === "continued") webSocketContinuations++;
      else if (event === "replayed") webSocketReplays++;
    },
    finish(
      outcome: ResponsePerformance["outcome"],
      at: number,
      response?: ModelResponse,
    ) {
      if (finished || startedAt === undefined) return;
      finished = true;
      endBackoff(at);
      const totalMs = Math.round(at - startedAt);
      const firstOutputMs = elapsed(firstOutputAt);
      const firstTextMs = elapsed(firstTextAt);
      const sample: ResponsePerformance = {
        usesTransportOverride,
        outcome,
        attempts,
        totalMs,
        firstOutputMs,
        firstTextMs,
        outputTokens: response?.usage.completionTokens,
        webSocketContinuations,
        webSocketReplays,
      };
      try {
        onResponsePerformance?.(sample);
      } catch {
        // Diagnostics must not change the outcome of a model request.
      }
      if (file) {
        const timing = `attempts=${attempts} retryWaitMs=${Math.round(backoffMs)} totalMs=${totalMs} firstOutputMs=${firstOutputMs ?? "-"} firstTextMs=${firstTextMs ?? "-"} firstTextSource=${firstTextSource ?? "-"}`;
        const usage = response
          ? ` attemptMs=${response.latencyMs} outputTokens=${response.usage.completionTokens}`
          : "";
        write("llm.finished", `outcome=${outcome} ${timing}${usage}`);
      }
      return sample;
    },
  };
}
