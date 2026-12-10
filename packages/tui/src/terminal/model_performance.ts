import type { ResponsePerformance } from "@axiom/core";
import { terminalDefaults } from "@axiom/settings";

const historyLimit = terminalDefaults.modelPerformanceHistory;
const transportLabels = { http: "HTTP", websocket: "WebSocket" } as const;
type Transport = keyof typeof transportLabels;
type Timing = "firstOutputMs" | "firstTextMs" | "totalMs";

function latency(
  samples: readonly ResponsePerformance[],
  field: Timing,
): string {
  const values = samples
    .flatMap((sample) => sample[field] ?? [])
    .sort((a, b) => a - b);
  if (!values.length) return "—";
  const p50 = values[Math.ceil(values.length * 0.5) - 1];
  const p95 = values[Math.ceil(values.length * 0.95) - 1];
  return `${p50}/${p95} ms`;
}

export class ModelPerformanceHistory {
  private readonly samples: Record<Transport, ResponsePerformance[]> = {
    http: [],
    websocket: [],
  };

  record(transport: Transport, sample: ResponsePerformance): void {
    const samples = this.samples[transport];
    if (samples.length === historyLimit) samples.shift();
    samples.push(sample);
  }

  statusLines(configured: Transport): string[] {
    const lines = [
      `Model transport: ${transportLabels[configured]}`,
      `Model performance (in memory, last ${historyLimit} requests per transport):`,
    ];
    for (const transport of ["http", "websocket"] as const) {
      const samples = this.samples[transport];
      const label = transportLabels[transport];
      if (!samples.length) {
        lines.push(`  ${label}: no requests recorded`);
        continue;
      }
      const successful = samples.filter((sample) => sample.outcome === "ok");
      const failed = samples.filter(
        (sample) => sample.outcome === "error",
      ).length;
      const interrupted = samples.length - successful.length - failed;
      const retries = samples.reduce(
        (sum, sample) => sum + sample.attempts - 1,
        0,
      );
      lines.push(
        `  ${label}: ${samples.length} requests · ${successful.length} ok · ${failed} failed · ${interrupted} interrupted · ${retries} retries`,
      );
      if (successful.length) {
        lines.push(
          `    p50/p95 (ok) · First output ${latency(successful, "firstOutputMs")} · First text ${latency(successful, "firstTextMs")} · Total ${latency(successful, "totalMs")}`,
        );
        const tokens = successful.reduce(
          (sum, sample) => sum + (sample.outputTokens ?? 0),
          0,
        );
        const time = successful.reduce(
          (sum, sample) => sum + sample.totalMs,
          0,
        );
        if (tokens > 0 && time > 0)
          lines.push(
            `    Output rate over total request time: ${((tokens * 1000) / time).toFixed(1)} tok/s`,
          );
      }
      if (transport === "websocket") {
        const continuations = samples.reduce(
          (sum, sample) => sum + sample.webSocketContinuations,
          0,
        );
        const replays = samples.reduce(
          (sum, sample) => sum + sample.webSocketReplays,
          0,
        );
        lines.push(
          `    Response ID continuations: ${continuations} · Full replays: ${replays}`,
        );
      }
    }
    return lines;
  }
}
