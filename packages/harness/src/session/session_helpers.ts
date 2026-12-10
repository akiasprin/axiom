import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  InputContent,
  PermissionMode,
  ResponseItem,
  ToolCall,
  ToolResultSummary,
} from "@axiom/core";
import { dockerDefaults, sessionDefaults, tempDefaults } from "@axiom/settings";
import { resolveSafePath } from "../tools/files/fs_utils.ts";
import type { GeneratedImageMeta } from "./generated_images.ts";
import type {
  SessionItemRecord,
  SessionTaskCheckRecord,
} from "./session_records.ts";
import type { createJournalConversation } from "./turn_recovery.ts";

export type JournalConversation = ReturnType<typeof createJournalConversation>;

// Preserve SHA-256(JSON.stringify(items.slice(0, through))) byte for byte,
// without joining the full session or rehashing an append-only prefix.
export function createSourceHasher() {
  let prefix = createHash("sha256").update("[");
  let count = 0;
  let source: readonly ResponseItem[] | undefined;
  return (items: readonly ResponseItem[], through: number): string => {
    if (items !== source || through < count) {
      prefix = createHash("sha256").update("[");
      count = 0;
      source = items;
    }
    while (count < through) {
      if (count) prefix.update(",");
      prefix.update(JSON.stringify(items[count]) ?? "null");
      count++;
    }
    return prefix.copy().update("]").digest("hex");
  };
}

export type TaskChecksByItem = Map<number, SessionTaskCheckRecord[]>;

export function indexTaskCheck(
  checks: TaskChecksByItem,
  index: number,
  record: SessionTaskCheckRecord,
): void {
  if (
    typeof record.callId !== "string" ||
    typeof record.command !== "string" ||
    typeof record.cwd !== "string" ||
    typeof record.result?.content !== "string"
  )
    return;
  const atIndex = checks.get(index);
  if (atIndex) atIndex.push(record);
  else checks.set(index, [record]);
}

export interface SessionSummary {
  id: string;
  title?: string;
  filePath: string;
  createdAt: string;
  updatedAt: string;
  lastMessageAt?: string;
  modelId: string;
  permission: PermissionMode;
  connectedDirs: string[];
  itemCount: number;
  imageCount: number;
  imageBytes: number;
  /** Recovery failed. The journal is preserved and must not be automatically resumed. */
  recoveryError?: string;
}

export function isUserPrompt(
  item: ResponseItem,
  source?: SessionItemRecord["source"],
): boolean {
  return "role" in item && item.role === "user" && source !== "internal";
}

export function userPreview(content: InputContent): string {
  if (typeof content === "string")
    return content
      .replace(/\s+/g, " ")
      .slice(0, sessionDefaults.promptPreviewChars);
  if (!Array.isArray(content)) return "[unreadable message]";
  const text = content
    .filter((part) => part.kind === "text")
    .map((part) => part.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .slice(0, sessionDefaults.richPromptPreviewChars);
  const images = content.filter((part) => part.kind === "image").length;
  return (
    `${text}${text && images ? " " : ""}${images ? `[${images} image${images === 1 ? "" : "s"}]` : ""}` ||
    "[empty message]"
  );
}

export function visibleOutputText(
  parts: unknown,
  type: string,
  separator = "",
): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter(
      (part): part is { type: string; text: string } =>
        typeof part === "object" &&
        part !== null &&
        part.type === type &&
        typeof part.text === "string",
    )
    .map((part) => part.text)
    .join(separator);
}

export function isAssistantOutputMessage(
  item: ResponseItem,
): item is ResponseItem & {
  type: "message";
  role?: "assistant";
  content: unknown[];
} {
  return (
    "type" in item &&
    item.type === "message" &&
    (item.role === "assistant" || item.role === undefined) &&
    Array.isArray(item.content)
  );
}

export function assistantMessageText(item: ResponseItem): string {
  return isAssistantOutputMessage(item)
    ? visibleOutputText(item.content, "output_text")
    : "";
}

export function responseReasoningText(
  output: readonly ResponseItem[],
  kind: "text" | "summary",
): string {
  const partType = kind === "text" ? "reasoning_text" : "summary_text";
  let text = "";
  for (const item of output) {
    if (!("type" in item) || item.type !== "reasoning") continue;
    const parts = kind === "text" ? item.content : item.summary;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (
        part?.type !== partType ||
        typeof part.text !== "string" ||
        !part.text
      )
        continue;
      if (text && !text.endsWith("\n")) text += "\n";
      text += part.text;
    }
  }
  return text;
}

export interface RewindPoint {
  number: number;
  preview: string;
}

export interface RewindHistoryEntry extends RewindPoint {
  responsePreview?: string;
}

export interface ConversationHistoryEntry {
  role: "user" | "assistant" | "reasoning" | "interaction";
  text: string;
  ts?: string;
  /** Present together for individual assistant messages with recorded provenance. */
  requestId?: string;
  outputIndex?: number;
  reasoningKind?: "text" | "summary";
  scheduledPrompt?: SessionItemRecord["scheduledPrompt"];
  generatedImages?: GeneratedImageMeta[];
}

export type ConversationToolActivity =
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_result"; call: ToolCall; summary?: ToolResultSummary };

export interface RewindResult {
  removedItems: number;
  removedTurns: number;
}

export interface CreateSessionOptions {
  connectedDirs: readonly string[];
  modelId: string;
  permission: PermissionMode;
  /** Empty string opens the base picker without a hint. */
  initialWorktreeBase?: string;
  /** Override session directory (default: `~/.axiom/sessions`). */
  sessionsDir?: string;
  /** Explicit JSONL file path (overrides sessionsDir + generated filename). */
  filePath?: string;
  /** Hold the exclusive writer lock until close() or process exit. */
  writer?: boolean;
  /** Discard a new session with no conversation activity when its writer closes. */
  discardEmptyOnClose?: boolean;
}

export function makeSessionId(): string {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..+/, "")
    .replace("T", "_");
  const rand = randomBytes(3).toString("hex");
  return `${stamp}_${rand}`;
}

const sessionTempName = new RegExp(`^${tempDefaults.prefix}[A-Za-z0-9]{6}$`);

export function validateSessionTempDir(
  tempDir: string,
  restoreIfMissing: boolean,
): boolean {
  let realParent: string;
  try {
    realParent = realpathSync(tempDefaults.parentDir);
  } catch {
    return false;
  }
  const parent = path.dirname(tempDir);
  if (
    !path.isAbsolute(tempDir) ||
    (parent !== tempDefaults.parentDir && parent !== realParent) ||
    !sessionTempName.test(path.basename(tempDir))
  )
    return false;
  try {
    if (restoreIfMissing) {
      // /tmp may be cleared between runs; recreate this session's scratch path.
      try {
        mkdirSync(tempDir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      }
    } else {
      try {
        lstatSync(tempDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
        return false;
      }
    }
    const info = statSync(tempDir);
    return (
      info.isDirectory() &&
      (typeof process.getuid !== "function" || info.uid === process.getuid()) &&
      (info.mode & 0o077) === 0 &&
      realpathSync(tempDir) === path.join(realParent, path.basename(tempDir))
    );
  } catch {
    return false;
  }
}

export function isDockerHistoryTempDir(tempDir: string): boolean {
  return (
    path.posix.dirname(tempDir) ===
      path.posix.join(dockerDefaults.guestStateDir, ".scratch") &&
    sessionTempName.test(path.posix.basename(tempDir))
  );
}

export function resolveSessionsDir(customDir?: string): string {
  return path.resolve(
    customDir ?? path.join(os.homedir(), sessionDefaults.dirName),
  );
}

export function assertSessionPath(
  filePath: string,
  sessionsDir: string,
): string {
  return resolveSafePath(
    { connectedDirs: [sessionsDir], tempDir: sessionsDir },
    filePath,
  ).canonicalPath;
}
