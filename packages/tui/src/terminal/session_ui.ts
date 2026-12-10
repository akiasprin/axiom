import type { InputContent, PermissionMode } from "@axiom/core";
import type {
  ConversationHistoryEntry,
  ConversationToolActivity,
  SessionSummary,
} from "@axiom/harness";
import { terminalColors, terminalDefaults } from "@axiom/settings";
import type { LiveOutput } from "./interactive_input.ts";
import { renderMarkdownText } from "./terminal_markdown.ts";
import {
  formatToolEnd,
  formatToolStart,
  formatToolTarget,
  parseToolDisplayArgs,
  terminalLabel,
  terminalOutput,
} from "./tool_activity.ts";

const { RESET, DIM, CYAN, GREEN, MAGENTA, YELLOW } = terminalColors;
export const conversationSeparator = `${DIM}  ${"─".repeat(30)}${RESET}`;
const roleIcons = {
  user: `${CYAN}❯`,
  assistant: `${GREEN}✦`,
  interaction: `${CYAN}◆`,
  text: `${MAGENTA}◇`,
  summary: `${YELLOW}◈`,
} as const;

function localTimestamp(ts?: string): string | null {
  if (!ts) return null;
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (number: number) => String(number).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export function formatConversationHeader(
  role: ConversationHistoryEntry["role"],
  ts?: string,
  reasoningKind?: ConversationHistoryEntry["reasoningKind"],
  scheduledPrompt?: ConversationHistoryEntry["scheduledPrompt"],
): string {
  const time = localTimestamp(ts);
  const label =
    role === "user"
      ? scheduledPrompt
        ? "Scheduled prompt"
        : "You"
      : role === "assistant"
        ? "Axiom"
        : role === "interaction"
          ? "Choice"
          : reasoningKind === "text"
            ? "Thinking"
            : "Reasoning summary";
  const icon =
    role === "user"
      ? roleIcons.user
      : role === "assistant"
        ? roleIcons.assistant
        : role === "interaction"
          ? roleIcons.interaction
          : reasoningKind === "text"
            ? roleIcons.text
            : roleIcons.summary;
  return `${icon}${RESET} ${label}${time ? ` · ${time}` : ""}:`;
}

export function formatUserContent(content: InputContent): string {
  if (typeof content === "string") return content;
  let imageNumber = 0;
  return content
    .map((part) =>
      part.kind === "text" ? part.text : `[Image ${++imageNumber}]`,
    )
    .join("");
}

/** Keep large pasted messages readable in the transcript; the session retains the full text. */
export function visibleConversationText(
  entry: ConversationHistoryEntry,
): string {
  // Saved text is replayed into the terminal; a bare "\r" could overwrite the start of a line.
  const text = terminalOutput(entry.text);
  if (entry.role !== "user") return text;
  const lines = text.split("\n");
  const { maxChars, maxLines, headChars, headLines, tailChars, tailLines } =
    terminalDefaults.promptPreview;
  if (text.length <= maxChars && lines.length <= maxLines) return text;
  const head = lines.slice(0, headLines).join("\n").slice(0, headChars);
  const tail = lines.slice(-tailLines).join("\n").slice(-tailChars);
  const omitted = `[… ${text.length.toLocaleString("en-US")} characters, ${lines.length.toLocaleString("en-US")} lines; full message saved …]`;
  return `${head}\n${omitted}\n${tail}`;
}

export function conversationBody(entry: ConversationHistoryEntry): string {
  return visibleConversationText(entry)
    .split("\n")
    .map((line) => (line ? `  ${line}` : ""))
    .join("\n");
}

export function appendConversationEntry(
  output: LiveOutput,
  entry: ConversationHistoryEntry,
): void {
  output.write(
    `${conversationSeparator}\n${formatConversationHeader(entry.role, entry.ts, entry.reasoningKind, entry.scheduledPrompt)}\n`,
  );
  output.writeMarkdown(conversationBody(entry));
}

/** Format only visible messages; never print saved image bytes or terminal control sequences. */
export function formatConversationEntry(
  entry: ConversationHistoryEntry,
  connectedDirs?: readonly string[],
): string {
  const body = renderMarkdownText(
    conversationBody(entry),
    undefined,
    connectedDirs,
  );
  return `${conversationSeparator}\n${formatConversationHeader(entry.role, entry.ts, entry.reasoningKind, entry.scheduledPrompt)}\n${body}`;
}

export function writeConversationHistory(
  output: LiveOutput,
  history: readonly (ConversationHistoryEntry | ConversationToolActivity)[],
  connectedDirs: readonly string[],
  interactive: boolean,
  permission?: PermissionMode,
): void {
  for (const entry of history) {
    output.beginConversationEntry();
    if ("role" in entry) {
      if (interactive) appendConversationEntry(output, entry);
      else output.write(formatConversationEntry(entry, connectedDirs));
      continue;
    }
    const { name, argumentsJson } = entry.call;
    const args = parseToolDisplayArgs(argumentsJson);
    output.write(
      entry.type === "tool_start"
        ? `${DIM}  ${formatToolStart(name, args, connectedDirs, permission)}${RESET}\n`
        : formatToolEnd(
            name,
            formatToolTarget(name, args, connectedDirs),
            entry.summary,
          ),
    );
  }
}

export function formatConversationHistory(
  history: readonly ConversationHistoryEntry[],
): string {
  return history.map((entry) => formatConversationEntry(entry)).join("\n");
}

/** Choose a saved session. Canceling leaves the current session untouched. */
export async function selectSession<T extends SessionSummary>(
  sessions: readonly T[],
  question: (prompt: string) => Promise<string>,
  print: (line: string) => void = console.log,
  formatBadge?: (item: T) => string,
): Promise<string | null> {
  if (sessions.length === 0) {
    print("No matching saved sessions found.");
    return null;
  }

  const pageSize = terminalDefaults.pickerPageSize;
  const pageCount = Math.ceil(sessions.length / pageSize);
  let page = 0;
  while (true) {
    const first = page * pageSize;
    const shown = sessions.slice(first, first + pageSize);
    print(
      `\nSaved sessions ${first + 1}-${first + shown.length} of ${sessions.length} (page ${page + 1}/${pageCount})`,
    );
    for (const [index, item] of shown.entries()) {
      const badge = formatBadge?.(item);
      const prefix = badge ? `${badge} ` : "";
      const label = item.title
        ? `「${terminalLabel(item.title)}」 | ${item.id}`
        : item.id;
      print(
        `  ${first + index + 1}. ${prefix}${label} | ${item.itemCount} items | ${item.updatedAt}`,
      );
    }

    let choice: string;
    try {
      choice = (await question("Number, p=older, n=newer, Enter/q=cancel: "))
        .trim()
        .toLowerCase();
    } catch {
      return null;
    }
    if (!choice || choice === "q") return null;
    if (choice === "p" && page > 0) {
      page--;
      continue;
    }
    if (choice === "n" && page < pageCount - 1) {
      page++;
      continue;
    }
    if (/^\d+$/.test(choice)) {
      const number = Number(choice);
      if (number >= 1 && number <= sessions.length) {
        const session = sessions[number - 1]!;
        if (!session.recoveryError) return session.filePath;
        print(
          `${terminalLabel(session.recoveryError)} Journal: ${terminalLabel(session.filePath)}`,
        );
        continue;
      }
    }
    print("Invalid selection.");
  }
}
