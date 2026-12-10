/** Display-only summaries of child tool calls. Never part of model-visible output. */

export type TaskActivityKind =
  "exec" | "read" | "edit" | "search" | "check" | "ask" | "other";

export interface TaskActivity {
  kind: TaskActivityKind;
  /** One line of at most `taskActivityTextChars` characters. */
  text: string;
}

/** A recorded activity. `at` is the epoch time in milliseconds when the call started. */
export interface TaskLiveActivity extends TaskActivity {
  at: number;
}

/** In-memory progress of a task's current attempt. Lost when the process exits. */
export interface TaskLiveInfo {
  /** The latest activities, oldest first, at most `taskLiveActivityLimit`. */
  activity: TaskLiveActivity[];
  /** Tool events reported by the attempt, including automatic required checks. */
  toolCalls: number;
  /** The model the child runs on. */
  model?: string;
  /** Model requests in the current metrics period. Absent without metrics. */
  modelRequests?: number;
  /** Finished turns and their cumulative completion tokens for this attempt. */
  turns?: number;
  outputTokens?: number;
}

export const taskActivityTextChars = 140;
export const taskLiveActivityLimit = 8;
const listedFiles = 3;

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= taskActivityTextChars) return line;
  return `${line.slice(0, taskActivityTextChars - 1).replace(/[\ud800-\udbff]$/, "")}…`;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function basename(value: string): string {
  const trimmed = value.trim().replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).at(-1) || value.trim();
}

function filePaths(args: Record<string, unknown>): string[] {
  const files = Array.isArray(args.files) ? args.files : [args];
  return files.flatMap((file: unknown) => {
    const path =
      file && typeof file === "object"
        ? text((file as { path?: unknown }).path)
        : undefined;
    return path ? [basename(path)] : [];
  });
}

function fileList(
  verb: string,
  files: readonly string[],
  fallback: string,
): string {
  if (!files.length) return `${verb} ${fallback}`;
  if (files.length <= listedFiles) return `${verb} ${files.join(", ")}`;
  return `${verb} ${files.length} files · ${files.slice(0, listedFiles).join(", ")}…`;
}

function describe(name: string, args: Record<string, unknown>): TaskActivity {
  switch (name) {
    case "exec_command": {
      const line = text(args.purpose) ?? text(args.command);
      return { kind: "exec", text: line ?? "Run a command" };
    }
    case "read":
      return { kind: "read", text: fileList("Read", filePaths(args), "files") };
    case "list_dir": {
      const path = text(args.path);
      return {
        kind: "read",
        text: path ? `List ${basename(path)}` : "List directories",
      };
    }
    case "edit":
      return { kind: "edit", text: fileList("Edit", filePaths(args), "files") };
    case "write":
      return {
        kind: "edit",
        text: fileList("Write", filePaths(args), "a file"),
      };
    case "grep": {
      const patterns = (
        Array.isArray(args.patterns) ? args.patterns : [args.patterns]
      ).filter((pattern): pattern is string => text(pattern) !== undefined);
      return {
        kind: "search",
        text: patterns.length
          ? `Search ${patterns.join(" | ")}`
          : "Search files",
      };
    }
    case "semble_search": {
      const query = text(args.query);
      return {
        kind: "search",
        text: query ? `Search code · ${query}` : "Search code",
      };
    }
    case "semble_find_related": {
      const path = text(args.path);
      const line =
        typeof args.line === "number" && Number.isFinite(args.line)
          ? `:${args.line}`
          : "";
      return {
        kind: "search",
        text: path ? `Related code · ${basename(path)}${line}` : "Related code",
      };
    }
    case "report_task_blocker":
      return { kind: "ask", text: "Asked the parent a question" };
    default:
      return { kind: "other", text: name.replace(/_/g, " ") || "Tool call" };
  }
}

/** Summarize one child tool call in a single line. Malformed arguments never throw. */
export function describeTaskToolCall(
  name: string,
  args: unknown,
): TaskActivity {
  const toolName = typeof name === "string" ? name : "";
  const record =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  let activity: TaskActivity;
  try {
    activity = describe(toolName, record);
  } catch {
    activity = {
      kind: "other",
      text: toolName.replace(/_/g, " ") || "Tool call",
    };
  }
  return { kind: activity.kind, text: oneLine(activity.text) };
}

/** Summarize a required check that the harness runs on the child's behalf. */
export function describeRequiredTaskCheck(command: string): TaskActivity {
  return { kind: "check", text: oneLine(`Required check · ${command}`) };
}
