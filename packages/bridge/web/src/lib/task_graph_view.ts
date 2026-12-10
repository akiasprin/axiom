import type {
  BridgeTaskGraphActivity,
  BridgeTaskGraphNode,
  BridgeTaskGraphSnapshot,
} from "../types.ts";
import { formatNumber, UI_LOCALE } from "./format.ts";

/** How a task reads in the panel; `reply` is a running task waiting for its parent. */
export type TaskKind =
  "done" | "fail" | "cancel" | "reply" | "run" | "ready" | "wait";

export type TaskTone = "ok" | "danger" | "warn" | "accent" | "muted";

export function taskKind(node: BridgeTaskGraphNode): TaskKind {
  switch (node.status) {
    case "completed":
      return "done";
    case "failed":
      return "fail";
    case "cancelled":
      return "cancel";
    case "running":
      return node.blocker?.status === "needs_reply" ? "reply" : "run";
    case "ready":
      return "ready";
    default:
      return "wait";
  }
}

export const TASK_KIND_LABEL: Record<TaskKind, string> = {
  done: "Completed",
  fail: "Failed",
  cancel: "Cancelled",
  reply: "Waiting for parent",
  run: "Running",
  ready: "Queued",
  wait: "Waiting",
};

export const TASK_KIND_TONE: Record<TaskKind, TaskTone> = {
  done: "ok",
  fail: "danger",
  cancel: "muted",
  reply: "warn",
  run: "accent",
  ready: "muted",
  wait: "muted",
};

export interface TaskGraphCounts {
  total: number;
  done: number;
  running: number;
  reply: number;
  failed: number;
  queued: number;
}

export function countTasks(
  nodes: readonly BridgeTaskGraphNode[],
): TaskGraphCounts {
  const counts = {
    total: nodes.length,
    done: 0,
    running: 0,
    reply: 0,
    failed: 0,
    queued: 0,
  };
  for (const node of nodes) {
    const kind = taskKind(node);
    if (kind === "done") counts.done++;
    else if (kind === "fail") counts.failed++;
    else if (kind === "run" || kind === "reply") {
      counts.running++;
      if (kind === "reply") counts.reply++;
    } else if (kind === "ready" || kind === "wait") counts.queued++;
  }
  return counts;
}

const parseTime = (iso?: string) => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
};

/** Running time of the current attempt, or its full duration once settled. */
export function taskElapsed(
  node: BridgeTaskGraphNode,
  now: number,
): number | undefined {
  const start = parseTime(node.startedAt);
  if (start === undefined) return undefined;
  const end =
    parseTime(node.finishedAt) ?? (node.status === "running" ? now : undefined);
  return end === undefined ? undefined : Math.max(0, end - start);
}

/** Time since submission; settled graphs stop at their last finished task. */
export function graphElapsed(
  graph: BridgeTaskGraphSnapshot,
  now: number,
): number | undefined {
  const start = parseTime(graph.createdAt);
  if (start === undefined) return undefined;
  if (
    graph.status === "running" ||
    graph.nodes.some((node) => node.status === "running")
  )
    return Math.max(0, now - start);
  const ends = graph.nodes
    .map((node) => parseTime(node.finishedAt))
    .filter((ms): ms is number => ms !== undefined);
  return ends.length ? Math.max(0, Math.max(...ends) - start) : undefined;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A ticking timer: `4:07` or `1:02:09`. */
export function formatTimer(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** A settled duration: `45s`, `11m 56s`, `1h 02m`. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${pad(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
}

export function formatAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return "now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
}

export function formatClock(iso: string, seconds = false): string {
  const ms = parseTime(iso);
  if (ms === undefined) return "";
  return new Date(ms).toLocaleTimeString(UI_LOCALE, {
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
    hour12: false,
  });
}

/** First readable line of a Markdown result, without heading or list markers. */
export function firstLine(markdown?: string): string {
  for (const raw of String(markdown || "").split("\n")) {
    const line = raw
      .replace(/^\s*(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/, "")
      .replace(/\*\*|__|`/g, "")
      .trim();
    if (line && !/^[-|:\s]+$/.test(line) && !line.startsWith("|")) return line;
  }
  return "";
}

export interface TaskErrorView {
  title: string;
  message: string;
  raw: string;
}

/** Turns child errors, including provider JSON payloads, into a title and one readable line. */
export function describeTaskError(error: string): TaskErrorView {
  const raw = error.trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (/provider_error/.test(raw) && start >= 0 && end > start) {
    try {
      const body = JSON.parse(raw.slice(start, end + 1)) as Record<
        string,
        unknown
      >;
      const inner =
        body.error && typeof body.error === "object"
          ? (body.error as Record<string, unknown>)
          : body;
      const type = String(inner.type ?? inner.code ?? "");
      const message =
        typeof inner.message === "string" ? inner.message.trim() : "";
      if (message) {
        return {
          title:
            type === "usage_limit_reached" || type === "insufficient_quota"
              ? "Usage limit reached"
              : "Provider error",
          message,
          raw,
        };
      }
    } catch {
      // Not JSON after all; fall through to the plain message.
    }
  }
  const lines = raw.split("\n").filter((line) => line.trim());
  const first = (lines[0] ?? "").replace(
    /^Child \S+ ended with [a-z_]+:\s*/,
    "",
  );
  return { title: "Task failed", message: first || raw, raw };
}

export interface TaskNowLine {
  text: string;
  tone: TaskTone | "";
  activity?: BridgeTaskGraphActivity["kind"];
}

/** The single line that best explains what a task is doing right now. */
export function taskNowLine(
  node: BridgeTaskGraphNode,
  graph: BridgeTaskGraphSnapshot,
  busyWorkers: number,
): TaskNowLine {
  const kind = taskKind(node);
  if (kind === "fail") {
    if (!node.error) return { text: "Failed", tone: "danger" };
    const error = describeTaskError(node.error);
    return { text: `${error.title} · ${error.message}`, tone: "danger" };
  }
  if (kind === "cancel")
    return {
      text: node.error ? describeTaskError(node.error).message : "Cancelled",
      tone: "",
    };
  if (kind === "reply")
    return {
      text: node.blocker?.question || "Waiting for parent",
      tone: "warn",
    };
  if (kind === "done")
    return { text: firstLine(node.summary) || "Completed", tone: "" };
  if (kind === "run") {
    const last = node.activity?.at(-1);
    if (node.blocker?.status === "answered" && (!last || last.kind === "ask"))
      return { text: "Reply delivered · continuing", tone: "" };
    if (last) return { text: last.text, tone: "", activity: last.kind };
    return { text: "Running", tone: "" };
  }
  if (graph.status === "paused") return { text: "Paused", tone: "" };
  if (kind === "ready") {
    if (graph.slots && busyWorkers >= graph.slots)
      return {
        text: `Waiting for a free worker · ${formatNumber(busyWorkers)} of ${formatNumber(graph.slots)} busy`,
        tone: "",
      };
    return { text: "Queued", tone: "" };
  }
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const open = node.dependsOn.filter(
    (id) => byId.has(id) && byId.get(id)!.status !== "completed",
  );
  return {
    text: open.length ? `Waiting on ${open.join(", ")}` : "Waiting",
    tone: "",
  };
}
