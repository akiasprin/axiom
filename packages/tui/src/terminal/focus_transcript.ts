import { statSync } from "node:fs";
import { summarizeContent, type InputContent } from "@axiom/core";
import {
  SessionStore,
  type ConversationHistoryEntry,
  type ConversationToolActivity,
} from "@axiom/harness";
import { terminalColors } from "@axiom/settings";
import { formatToolTarget, terminalText } from "./tool_activity.ts";

const { RED, RESET } = terminalColors;

export interface FocusToolRecord {
  readonly name: string;
  readonly target: string;
  readonly purpose?: string;
  readonly arguments?: string;
  /** Undefined until a matching result is saved. */
  readonly output?: unknown;
  readonly truncated?: boolean;
  readonly errorTextChars?: number;
}

export interface FocusTranscript {
  readonly history: readonly (
    ConversationHistoryEntry | ConversationToolActivity
  )[];
  readonly tools: readonly FocusToolRecord[];
  readonly connectedDirs: readonly string[];
}

function clip(text: string, chars: number): string {
  return text.length <= chars
    ? text
    : `${text.slice(0, chars - 1).replace(/[\ud800-\udbff]$/, "")}…`;
}

function inlinePreview(text: string, chars: number): string {
  return clip(terminalText(text).replace(/\s+/g, " ").trim(), chars);
}

function readArguments(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return undefined;
  if (!raw.trim()) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    /* A malformed request can still have a saved tool result. */
  }
  return undefined;
}

export function toolOutputText(output: unknown, preserveTabs = false): string {
  if (typeof output === "string") return terminalText(output, preserveTabs);
  if (!Array.isArray(output)) return "[unavailable]";

  let images = 0;
  const text: string[] = [];
  for (const part of output) {
    if (!part || typeof part !== "object") continue;
    if (
      part.kind === "image" ||
      part.type === "input_image" ||
      part.type === "output_image"
    )
      images++;
    else if (
      (part.kind === "text" ||
        part.type === "input_text" ||
        part.type === "output_text") &&
      typeof part.text === "string"
    ) {
      text.push(part.text);
    }
  }
  const attachments = images
    ? `[${images} image${images === 1 ? "" : "s"}]\n`
    : "";
  return attachments + terminalText(text.join("\n"), preserveTabs);
}

function webSearchTarget(action: unknown): string {
  if (!action || typeof action !== "object") return "";
  const { queries, query, url, type } = action as Record<string, unknown>;
  const searched = Array.isArray(queries)
    ? queries.filter((value) => typeof value === "string").join(" · ")
    : "";
  const target = [searched, query, url, type].find(
    (value): value is string =>
      typeof value === "string" && value.trim() !== "",
  );
  return target === undefined ? "" : inlinePreview(target, 120);
}

function focusToolCall(
  rawName: string,
  rawArguments: unknown,
  connectedDirs: readonly string[],
): FocusToolRecord {
  const name = inlinePreview(rawName, 64) || "Tool";
  const args = readArguments(rawArguments);
  const isCommand = name === "exec_command";
  const key = isCommand ? "command" : name === "web_fetch" ? "url" : "path";
  const value = args?.[key];
  return {
    name,
    target:
      formatToolTarget(name, args ?? {}, connectedDirs) ||
      (typeof value === "string" ? inlinePreview(value, 120) : ""),
    purpose:
      isCommand && typeof args?.purpose === "string"
        ? inlinePreview(args.purpose, 120)
        : undefined,
    arguments: typeof rawArguments === "string" ? rawArguments : undefined,
  };
}

function readTools(session: SessionStore): FocusToolRecord[] {
  const records: FocusToolRecord[] = [];
  const pending = new Map<string, number>();
  const items = session.getItems();
  for (let itemIndex = 0; itemIndex <= items.length; itemIndex++) {
    for (const { call, result } of session.getTaskCheckActivity(itemIndex)) {
      records.push({
        ...focusToolCall(call.name, call.argumentsJson, session.connectedDirs),
        output: result.content,
        truncated: result.truncated,
        errorTextChars: result.isError
          ? summarizeContent(result.content).textChars
          : undefined,
      });
    }
    const item = items[itemIndex];
    if (!item || !("type" in item)) continue;
    if (item.type === "web_search_call") {
      records.push({
        name: "web_search",
        target: webSearchTarget(item.action),
        output: JSON.stringify(item),
      });
      continue;
    }
    if (typeof item.call_id !== "string") continue;
    if (item.type === "function_call" && typeof item.name === "string") {
      pending.set(item.call_id, records.length);
      records.push(
        focusToolCall(item.name, item.arguments, session.connectedDirs),
      );
    } else if (item.type === "function_call_output") {
      const index = pending.get(item.call_id);
      if (index === undefined) continue;
      records[index] = {
        ...records[index]!,
        output: item.output,
        truncated: session.isToolOutputTruncated(itemIndex),
        errorTextChars: session.isToolOutputError(itemIndex)
          ? summarizeContent(item.output as InputContent).textChars
          : undefined,
      };
      pending.delete(item.call_id);
    }
  }
  return records;
}

/** Read the latest saved child transcript for a path supplied by the parent graph. */
export function createChildTranscriptReader(): (
  filePath: string,
  sessionsDir: string,
) => FocusTranscript | undefined {
  let cached:
    | {
        filePath: string;
        sessionsDir: string;
        version: string;
        data: FocusTranscript;
      }
    | undefined;
  return (filePath, sessionsDir) => {
    try {
      const stat = statSync(filePath, { bigint: true });
      if (stat.isFile()) {
        // A change during open will invalidate this pre-read version on the next redraw.
        const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
        if (
          cached?.filePath === filePath &&
          cached.sessionsDir === sessionsDir &&
          cached.version === version
        )
          return cached.data;
        const session = SessionStore.open(filePath, {
          sessionsDir,
          repair: false,
          restoreTemp: false,
          writer: false,
        });
        const data: FocusTranscript = {
          history: session
            .getConversationHistory({ terminal: true })
            .map((entry) =>
              "role" in entry
                ? { ...entry, text: terminalText(entry.text, true) }
                : entry,
            ),
          tools: readTools(session),
          connectedDirs: session.connectedDirs,
        };
        cached = { filePath, sessionsDir, version, data };
        return data;
      }
    } catch {
      /* The child may not exist yet, or the saved snapshot may be unreadable. */
    }
    cached = undefined;
    return undefined;
  };
}

export function focusToolLabel(tool: FocusToolRecord): string {
  const name =
    tool.errorTextChars === undefined
      ? tool.name
      : `${tool.name} ${RED}[err, ${tool.errorTextChars} chars]${RESET}`;
  const status = tool.output === undefined ? " (pending)" : "";
  if (tool.purpose) return `${name} (${tool.purpose})${status}`;
  return `${name}${status}${tool.target ? ` ${tool.target}` : ""}`;
}
