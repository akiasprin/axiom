import { statSync } from "node:fs";
import {
  isPermissionMode,
  type InputContent,
  type ResponseItem,
} from "@axiom/core";
import { sessionDefaults } from "@axiom/settings";
import { readJournalSync } from "./journal_reader.ts";
import {
  contextPath,
  firstSentenceTitle,
  loadContextFile,
} from "./session_context.ts";
import {
  assistantMessageText,
  isDockerHistoryTempDir,
  isUserPrompt,
  validateSessionTempDir,
  type SessionSummary,
} from "./session_helpers.ts";
import { computeSessionStats } from "./session_history.ts";
import type { SessionItemRecord } from "./session_records.ts";
import {
  applyTurnRecoveryRecord,
  createJournalConversation,
  isTurnRecoveryRecord,
  type TurnRecovery,
} from "./turn_recovery.ts";

// Display metadata only. Never use this cache to authorize opening a journal.
// Changes to the title and scratch directory are checked separately on every list.
const summaries = new Map<
  string,
  { version: string; tempDir: string; summary: SessionSummary }
>();

function scan(file: string, version: string, updatedAt: string) {
  const summary: SessionSummary = {
    filePath: file,
    updatedAt,
    id: "",
    createdAt: "",
    permission: "read-only",
    modelId: "",
    connectedDirs: [],
    itemCount: 0,
    imageCount: 0,
    imageBytes: 0,
  };
  let tempDir = "";
  let turn: TurnRecovery | undefined;
  const conversation = createJournalConversation();
  // Keep only the current turn. Listing must not materialize historical image
  // payloads, reconstruct task graphs or re-hash compaction checkpoints.
  function add(
    items: readonly ResponseItem[],
    ts: string,
    source?: SessionItemRecord["source"],
  ) {
    for (const item of items) {
      const user = isUserPrompt(item, source);
      if (user && "role" in item)
        summary.title ??= firstSentenceTitle(item.content as InputContent);
      if (
        ts &&
        (!summary.lastMessageAt || ts > summary.lastMessageAt) &&
        (user || assistantMessageText(item))
      )
        summary.lastMessageAt = ts;
    }
    const stats = computeSessionStats(items, conversation, {
      turns: 0,
      billedTokens: 0,
      rawPromptTokens: 0,
      cachedTokens: 0,
    });
    summary.imageCount += stats.images;
    summary.imageBytes += stats.imageBytes;
    summary.itemCount += items.length;
    conversation.toolResults.clear();
  }

  try {
    readJournalSync(file, (record, index) => {
      if (record.type === "session_header") {
        if (
          index !== 0 ||
          record.version !== sessionDefaults.version ||
          !isPermissionMode(record.permission) ||
          !Array.isArray(record.connectedDirs) ||
          !record.connectedDirs.every((dir) => typeof dir === "string") ||
          typeof record.id !== "string" ||
          typeof record.tempDir !== "string" ||
          typeof record.modelId !== "string"
        )
          throw new Error("Invalid session header.");
        summary.id = record.id;
        summary.createdAt = record.createdAt;
        summary.permission = record.permission;
        summary.modelId = record.modelId;
        summary.connectedDirs = record.connectedDirs;
        tempDir = record.tempDir;
      } else if (record.type === "session_permission") {
        if (!isPermissionMode(record.permission))
          throw new Error("Invalid permission.");
        summary.permission = record.permission;
      } else if (record.type === "model_change") {
        if (!record.modelId || typeof record.modelId !== "string")
          throw new Error("Invalid model.");
        summary.modelId = record.modelId;
      } else if (!summary.recoveryError && record.type === "item") {
        add([record.item], record.ts, record.source);
      } else if (!summary.recoveryError && isTurnRecoveryRecord(record)) {
        try {
          turn = applyTurnRecoveryRecord(
            turn,
            record,
            summary.itemCount,
            add,
            undefined,
            record.type === "tool_output" ? conversation : undefined,
          );
        } catch {
          summary.recoveryError = `Inconsistent turn at record ${index + 1}. Back up the journal before restoring a known good copy.`;
        }
      }
    });
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.startsWith("Corrupted JSONL record")
    )
      throw error;
    summary.recoveryError =
      "Invalid journal record. Back up the journal before restoring a known good copy.";
  }
  if (!summary.id || !tempDir) throw new Error("Missing session header.");
  return { version, tempDir, summary };
}

export function readSessionSummary(
  file: string,
  includeDockerHistory: boolean,
): SessionSummary | undefined {
  const stat = statSync(file, { bigint: true });
  if (!stat.isFile()) return undefined;
  const version = `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}`;
  let cached = summaries.get(file);
  if (cached?.version !== version) {
    cached = scan(file, version, stat.mtime.toISOString());
    summaries.set(file, cached);
    if (summaries.size > sessionDefaults.maxCachedSummaries)
      summaries.delete(summaries.keys().next().value!);
  }
  const { tempDir, summary } = cached;
  if (
    !validateSessionTempDir(tempDir, false) &&
    !(includeDockerHistory && isDockerHistoryTempDir(tempDir))
  )
    return undefined;
  const title =
    loadContextFile(contextPath(file), summary.id)?.title ?? summary.title;
  return {
    ...summary,
    connectedDirs: [...summary.connectedDirs],
    title: summary.recoveryError
      ? `[Needs recovery] ${title ?? summary.id}`
      : title,
  };
}
