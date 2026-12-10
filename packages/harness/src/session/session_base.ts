import type { Hash } from "node:crypto";
import { constants, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import type { ReasoningEffort, ResponseItem } from "@axiom/core";
import type { FlowJournal } from "../flow/journal.ts";
import type { TaskGraphSnapshot } from "../tasks/task_graph.ts";
import { appendJournalSync } from "./journal_io.ts";
import { contextPath, type SessionContextFile } from "./session_context.ts";
import {
  createSourceHasher,
  type JournalConversation,
  type TaskChecksByItem,
} from "./session_helpers.ts";
import type { ParsedSessionData } from "./session_loader.ts";
import type {
  ContextCheckpoint,
  SessionHeader,
  SessionItemRecord,
  SessionPlanUpdateRecord,
  SessionServiceTierRecord,
  SessionTurnStatsRecord,
} from "./session_records.ts";
import type { SessionRewindState } from "./session_rewind.ts";
import {
  applyTurnRecoveryRecord,
  type TurnRecovery,
  type TurnRecoveryRecord,
} from "./turn_recovery.ts";

export abstract class SessionStoreBase {
  readonly filePath: string;
  readonly header: SessionHeader;
  protected readonly items: ResponseItem[];
  protected readonly itemSources: SessionItemRecord["source"][];
  protected readonly itemTimestamps: string[];
  protected defaultTitle?: string;
  protected titleScanIndex = 0;
  protected reasoningEffort?: ReasoningEffort;
  protected serviceTier?: SessionServiceTierRecord["tier"];
  protected checkpoint?: ContextCheckpoint;
  protected contextFile: SessionContextFile;
  protected activeDirectories: readonly string[];
  protected currentModelId: string;
  protected hasModelChanges: boolean;
  protected permissionChanged: boolean;
  protected planUpdates: SessionPlanUpdateRecord[];
  protected taskGraphs: Map<string, TaskGraphSnapshot>;
  protected flowJournal?: FlowJournal;
  protected taskChecks: TaskChecksByItem;
  protected taskMessageIds: Set<string>;
  protected scheduledPrompts: Map<
    number,
    NonNullable<SessionItemRecord["scheduledPrompt"]>
  >;
  protected totalBilledTokens: number;
  protected totalRawPromptTokens: number;
  protected totalCachedTokens: number;
  protected totalTurns: number;
  protected lastTurn?: { record: SessionTurnStatsRecord; end: number };
  protected lastResponseServiceTier?: string;
  protected turnRecovery?: TurnRecovery;
  protected journalConversation: JournalConversation;
  protected fileHash: Hash;
  protected checkpointHash = createSourceHasher();
  protected releaseLock?: () => void;
  protected discardEmptyOnClose = false;
  protected skippedRecords: Set<number>;
  /** Records skipped while opening because they no longer match the conversation; raw items are kept. */
  readonly warnings: string[];

  protected constructor(parsed: ParsedSessionData) {
    this.filePath = parsed.filePath;
    this.header = parsed.header;
    this.activeDirectories = Object.freeze([...parsed.header.connectedDirs]);
    this.items = parsed.items;
    this.itemSources = parsed.itemSources;
    this.itemTimestamps = parsed.itemTimestamps;
    this.reasoningEffort = parsed.reasoningEffort;
    this.serviceTier = parsed.serviceTier;
    this.checkpoint = parsed.checkpoint;
    this.contextFile = parsed.contextFile;
    this.currentModelId = parsed.currentModelId;
    this.hasModelChanges = parsed.hasModelChanges;
    this.permissionChanged = parsed.permissionChanged;
    this.totalBilledTokens = parsed.stats.billed;
    this.totalRawPromptTokens = parsed.stats.rawPrompt;
    this.totalCachedTokens = parsed.stats.cached;
    this.totalTurns = parsed.stats.turns;
    this.fileHash = parsed.fileHash;
    this.lastTurn = parsed.lastTurn;
    this.lastResponseServiceTier = parsed.lastResponseServiceTier;
    this.turnRecovery = parsed.turnRecovery;
    this.journalConversation = parsed.journalConversation;
    this.planUpdates = parsed.planUpdates;
    this.taskGraphs = parsed.taskGraphs;
    this.taskChecks = parsed.taskChecks;
    this.taskMessageIds = parsed.taskMessageIds;
    this.scheduledPrompts = parsed.scheduledPrompts;
    this.skippedRecords = parsed.skippedRecords;
    this.warnings = [...parsed.warnings];
  }

  /** Sync the appended session journal before relinquishing the writer lock. */
  async sync(): Promise<void> {
    const file = await open(
      this.filePath,
      constants.O_RDWR | constants.O_NOFOLLOW,
    );
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }

  get willDiscardOnClose(): boolean {
    return (
      this.discardEmptyOnClose &&
      this.releaseLock !== undefined &&
      !this.turnRecovery &&
      this.totalTurns === 0 &&
      this.taskGraphs.size === 0 &&
      this.planUpdates.length === 0 &&
      this.items.every((item) => "role" in item && item.role === "developer")
    );
  }

  retainOnClose(): void {
    this.discardEmptyOnClose = false;
  }

  /** Finish using the store and release its writer lock. */
  close(): void {
    try {
      if (this.willDiscardOnClose) {
        rmSync(contextPath(this.filePath), { force: true });
        rmSync(this.filePath, { force: true });
      }
    } finally {
      this.releaseLock?.();
      this.releaseLock = undefined;
    }
  }

  protected addItems(
    items: readonly ResponseItem[],
    ts: string,
    source?: SessionItemRecord["source"],
  ): void {
    this.items.push(...items);
    this.itemSources.push(...items.map(() => source));
    this.itemTimestamps.push(...items.map(() => ts));
  }

  protected appendDurable(serialized: string): void {
    appendJournalSync(this.filePath, serialized);
    this.fileHash.update(serialized);
  }

  protected appendRecoveryRecord(record: TurnRecoveryRecord): void {
    this.turnRecovery = applyTurnRecoveryRecord(
      this.turnRecovery,
      record,
      this.items.length,
      (items, ts) => this.addItems(items, ts),
      () => this.appendDurable(`${JSON.stringify(record)}\n`),
      this.journalConversation,
    );
  }

  protected applyTruncatedRewindState(state: SessionRewindState): void {
    this.skippedRecords = state.skippedRecords;
    this.fileHash = state.fileHash;
    this.checkpointHash = createSourceHasher();
    this.items.length = state.keptItems;
    this.itemSources.length = state.keptItems;
    this.itemTimestamps.length = state.keptItems;
    for (const index of this.scheduledPrompts.keys()) {
      if (index >= state.keptItems) this.scheduledPrompts.delete(index);
    }
    if (this.titleScanIndex > state.keptItems) {
      this.titleScanIndex = state.keptItems;
      this.defaultTitle = undefined;
    }
    this.reasoningEffort = state.reasoningEffort;
    this.permissionChanged = state.permissionChanged;
    this.serviceTier = state.serviceTier;
    this.lastTurn = state.lastTurn;
    this.lastResponseServiceTier = state.lastResponseServiceTier;
    this.checkpoint = state.checkpoint;
    this.currentModelId = state.currentModelId;
    this.hasModelChanges = state.hasModelChanges;
    this.planUpdates = state.planUpdates;
    this.taskGraphs = state.taskGraphs;
    this.taskChecks = state.taskChecks;
    this.taskMessageIds = state.taskMessageIds;
    this.totalTurns = state.keptTurns;
    this.totalBilledTokens = state.billed;
    this.totalRawPromptTokens = state.rawPrompt;
    this.totalCachedTokens = state.cached;
    this.turnRecovery = state.turnRecovery;
    this.journalConversation = state.journalConversation;
  }
}
