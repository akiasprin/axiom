import { createHash, type Hash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
} from "node:fs";
import path from "node:path";
import type { InputContent, ReasoningEffort, ResponseItem } from "@axiom/core";
import type { TaskGraphSnapshot } from "../tasks/task_graph.ts";
import {
  generatedImageReferences,
  removeGeneratedImage,
} from "./generated_images.ts";
import {
  assertSessionPath,
  indexTaskCheck,
  isUserPrompt,
  type JournalConversation,
  type RewindResult,
  type TaskChecksByItem,
} from "./session_helpers.ts";
import type {
  ContextCheckpoint,
  SessionHeader,
  SessionItemRecord,
  SessionPlanUpdateRecord,
  SessionRecord,
  SessionServiceTierRecord,
  SessionTurnStatsRecord,
} from "./session_records.ts";
import { replayTaskGraphRecord } from "./task_graph_journal.ts";
import {
  applyTurnRecoveryRecord,
  createJournalConversation,
  isTurnRecoveryRecord,
  type TurnRecovery,
} from "./turn_recovery.ts";

export interface SessionRewindParams {
  filePath: string;
  header: SessionHeader;
  fileHash: Hash;
  itemCount: number;
  totalTurns: number;
  skippedRecords: ReadonlySet<number>;
  journalConversation: JournalConversation;
  turnRecovery: TurnRecovery | undefined;
  number: number;
  pointCount: number;
  unansweredOnly: boolean;
  onTruncated: (state: SessionRewindState) => void;
}

export interface SessionRewindState {
  keptItems: number;
  keptTurns: number;
  billed: number;
  rawPrompt: number;
  cached: number;
  fileHash: Hash;
  skippedRecords: Set<number>;
  reasoningEffort: ReasoningEffort | undefined;
  /** Permission in effect at the rewind point; the caller keeps the current one. */
  permission: SessionHeader["permission"];
  permissionChanged: boolean;
  serviceTier: SessionServiceTierRecord["tier"] | undefined;
  lastTurn: { record: SessionTurnStatsRecord; end: number } | undefined;
  lastResponseServiceTier: string | undefined;
  checkpoint: ContextCheckpoint | undefined;
  currentModelId: string;
  hasModelChanges: boolean;
  planUpdates: SessionPlanUpdateRecord[];
  taskGraphs: Map<string, TaskGraphSnapshot>;
  taskChecks: TaskChecksByItem;
  taskMessageIds: Set<string>;
  turnRecovery: TurnRecovery | undefined;
  journalConversation: JournalConversation;
}

function hasUnansweredTail(tail: Buffer, throughItem: number): boolean {
  if (tail.length === 0) return true;
  const lines = tail.toString("utf8").split("\n");
  if (lines.pop() !== "") return false;
  let requestId: string | undefined;
  for (const line of lines) {
    const record = JSON.parse(line) as SessionRecord;
    if (
      record.type === "turn_request" &&
      requestId === undefined &&
      record.throughItem === throughItem
    ) {
      requestId = record.id;
    } else if (
      record.type === "context_checkpoint" &&
      requestId !== undefined &&
      record.throughItem <= throughItem
    ) {
      // Preventive compaction can run after turn_request and before a reply.
      // Truncating the prompt also restores the previous checkpoint.
      continue;
    } else if (
      record.type === "turn_closed" &&
      requestId !== undefined &&
      record.id === requestId
    ) {
      requestId = undefined;
    } else return false;
  }
  return requestId === undefined;
}

export function executeSessionRewind(
  params: SessionRewindParams,
): { result: RewindResult; warnings: string[] } | null {
  const { number, pointCount, unansweredOnly } = params;
  if (!Number.isSafeInteger(number) || number < 1 || number > pointCount) {
    throw new Error(
      `Invalid rewind point ${number}; choose a user message from 1 to ${pointCount}.`,
    );
  }

  assertSessionPath(params.filePath, path.dirname(params.filePath));
  const fd = openSync(params.filePath, constants.O_RDWR | constants.O_NOFOLLOW);
  let keepBytes = -1;
  let keptItems = 0;
  let keptTurns = 0;
  let billed = 0;
  let rawPrompt = 0;
  let cached = 0;
  try {
    const file = fstatSync(fd);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      (typeof process.getuid === "function" && file.uid !== process.getuid())
    ) {
      throw new Error(
        "Rewind requires a regular session file owned by the current user with no hard links.",
      );
    }
    const bytes = readFileSync(fd);
    if (
      createHash("sha256").update(bytes).digest("hex") !==
      params.fileHash.copy().digest("hex")
    ) {
      throw new Error(
        "Session file changed since it was loaded; reopen it before rewinding.",
      );
    }
    let offset = 0;
    let userNumber = 0;
    let recoveredUserPrompts = 0;
    let retainedEffort: ReasoningEffort | undefined;
    let retainedPermission = params.header.permission;
    let retainedPermissionChanged = false;
    let retainedServiceTier: SessionServiceTierRecord["tier"] | undefined;
    let retainedTurn:
      { record: SessionTurnStatsRecord; end: number } | undefined;
    let retainedResponseServiceTier: string | undefined;
    let retainedCheckpoint: ContextCheckpoint | undefined;
    let retainedModelId = params.header.modelId;
    let retainedModelChanges = false;
    const retainedPlanUpdates: SessionPlanUpdateRecord[] = [];
    const retainedGraphs = new Map<string, TaskGraphSnapshot>();
    const retainedTaskChecks: TaskChecksByItem = new Map();
    const retainedTaskMessageIds = new Set<string>();
    let retainedRecovery: TurnRecovery | undefined;
    const retainedConversation = createJournalConversation();
    let recordIndex = -1;
    while (offset < bytes.length) {
      const end = bytes.indexOf(10, offset);
      if (end < 0)
        throw new Error(
          "Session has an incomplete trailing record; reopen it before rewinding.",
        );
      const line = bytes.subarray(offset, end).toString("utf8").trim();
      if (line && !params.skippedRecords.has(++recordIndex)) {
        const rec = JSON.parse(line) as SessionRecord;
        if (rec.type === "session_header") {
          retainedPermission = rec.permission;
        } else if (rec.type === "session_permission") {
          retainedPermission = rec.permission;
          retainedPermissionChanged = true;
        } else if (rec.type === "item") {
          if (isUserPrompt(rec.item, rec.source)) {
            userNumber++;
            if (userNumber === number) {
              if (
                unansweredOnly &&
                !hasUnansweredTail(bytes.subarray(end + 1), keptItems + 1)
              )
                return null;
              keepBytes = offset;
              break;
            }
            if (typeof rec.taskMessageId === "string")
              retainedTaskMessageIds.add(rec.taskMessageId);
          }
          keptItems++;
        } else if (isTurnRecoveryRecord(rec)) {
          retainedRecovery = applyTurnRecoveryRecord(
            retainedRecovery,
            rec,
            keptItems,
            (added) => {
              keptItems += added.length;
              for (const item of added)
                if (isUserPrompt(item)) recoveredUserPrompts++;
            },
            undefined,
            retainedConversation,
          );
          if (rec.type === "turn_response")
            retainedResponseServiceTier = rec.response.serviceTier;
        } else if (rec.type === "turn_stats") {
          if (
            retainedRecovery &&
            rec.recoveryId === retainedRecovery.request.id
          )
            retainedRecovery.statsSaved = true;
          retainedTurn = { record: rec, end: keptItems };
          keptTurns++;
          billed += Number(rec.usage?.effectiveBilledTokens ?? 0);
          rawPrompt += Number(rec.usage?.rawPromptTokens ?? 0);
          cached += Number(rec.usage?.cachedTokens ?? 0);
        } else if (rec.type === "reasoning_effort") {
          retainedEffort = rec.effort;
        } else if (rec.type === "service_tier") {
          if (
            rec.tier === "fast" ||
            rec.tier === "default" ||
            rec.tier === "ultrafast"
          )
            retainedServiceTier = rec.tier;
        } else if (rec.type === "context_checkpoint") {
          retainedTurn = undefined;
          retainedCheckpoint = rec;
        } else if (rec.type === "model_change") {
          retainedModelId = rec.modelId;
          retainedResponseServiceTier = undefined;
          retainedModelChanges = true;
          retainedTurn = undefined;
          retainedCheckpoint = undefined;
        } else if (rec.type === "plan_update") {
          retainedPlanUpdates.push(rec);
        } else if (
          rec.type === "task_graph" ||
          rec.type === "task_graph_state"
        ) {
          replayTaskGraphRecord(
            retainedGraphs,
            rec,
            userNumber + recoveredUserPrompts,
          );
        } else if (rec.type === "task_check") {
          indexTaskCheck(retainedTaskChecks, keptItems, rec);
        }
      }
      offset = end + 1;
    }
    if (keepBytes < 0)
      throw new Error("Rewind point does not match the current session file.");
    if (fstatSync(fd).size !== bytes.length) {
      throw new Error(
        "Session file changed during rewind; reopen it before retrying.",
      );
    }
    const result: RewindResult = {
      removedItems: params.itemCount - keptItems,
      removedTurns: params.totalTurns - keptTurns,
    };
    const retainedImages = new Set<string>();
    for (const toolResult of retainedConversation.toolResults.values())
      for (const image of generatedImageReferences(toolResult))
        retainedImages.add(image.id);
    const removedImages = new Set<string>();
    for (const toolResult of [
      ...params.journalConversation.toolResults.values(),
      ...(params.turnRecovery?.results.values() ?? []),
    ]) {
      for (const image of generatedImageReferences(toolResult))
        if (!retainedImages.has(image.id)) removedImages.add(image.id);
    }
    ftruncateSync(fd, keepBytes);
    params.onTruncated({
      keptItems,
      keptTurns,
      billed,
      rawPrompt,
      cached,
      fileHash: createHash("sha256").update(bytes.subarray(0, keepBytes)),
      skippedRecords: new Set(
        [...params.skippedRecords].filter((index) => index < recordIndex),
      ),
      reasoningEffort: retainedEffort,
      permission: retainedPermission,
      permissionChanged: retainedPermissionChanged,
      serviceTier: retainedServiceTier,
      lastTurn: retainedTurn,
      lastResponseServiceTier: retainedResponseServiceTier,
      checkpoint: retainedCheckpoint,
      currentModelId: retainedModelId,
      hasModelChanges: retainedModelChanges,
      planUpdates: retainedPlanUpdates,
      taskGraphs: retainedGraphs,
      taskChecks: retainedTaskChecks,
      taskMessageIds: retainedTaskMessageIds,
      turnRecovery: retainedRecovery,
      journalConversation: retainedConversation,
    });
    fsyncSync(fd);
    const warnings: string[] = [];
    for (const id of removedImages) {
      try {
        removeGeneratedImage(params.filePath, id);
      } catch (error) {
        warnings.push(
          `Could not remove generated image ${id} after rewind: ${(error as Error).message}`,
        );
      }
    }
    return { result, warnings };
  } finally {
    closeSync(fd);
  }
}

export function canRetractUnansweredPrompt(
  items: readonly ResponseItem[],
  itemSources: readonly SessionItemRecord["source"][],
  turnRecovery: TurnRecovery | undefined,
  beforeItems: number,
  prompt: InputContent,
): boolean {
  const index = items.length - 1;
  const item = items[index];
  if (
    index < beforeItems ||
    !item ||
    !("role" in item) ||
    item.role !== "user" ||
    (itemSources[index] !== "user_prompt" &&
      itemSources[index] !== "sketch_prompt") ||
    item.content !== prompt ||
    turnRecovery ||
    items.slice(beforeItems, index).some((earlier, offset) => {
      if (!("role" in earlier)) return true;
      return (
        earlier.role !== "developer" &&
        (earlier.role !== "user" ||
          itemSources[beforeItems + offset] !== "internal")
      );
    })
  ) {
    return false;
  }
  return true;
}
