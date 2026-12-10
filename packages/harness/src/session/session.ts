/**
 * JSONL Session Store (inspired by Pi's SessionManager).
 *
 * Stores exact Responses API `ResponseItem` entries (including reasoning items
 * with encrypted_content, function_call, and function_call_output) so resumed
 * sessions preserve KV-Cache prefixes byte-for-byte.
 */

import { randomBytes } from "node:crypto";
import { isPermissionMode } from "@axiom/core";
import type {
  InputContent,
  ModelConfig,
  ModelResponse,
  PermissionMode,
  ReasoningEffort,
  ResponseItem,
  ToolCall,
  ToolResult,
  UserInputQuestion,
} from "@axiom/core";
import type { TurnSummary } from "../agent/agent_types.ts";
import { FlowJournal } from "../flow/journal.ts";
import type { ActiveSkill, SkillRunState } from "../skills/run.ts";
import type { TaskGraphSnapshot, TaskNode } from "../tasks/task_graph.ts";
import type { PlanSnapshot, PlanStep } from "../tools/control/update_plan.ts";
import type {
  GeneratedImage,
  GeneratedImageEntry,
  GeneratedImageMeta,
  ImagePart,
  StoredToolResult,
} from "./generated_images.ts";
import {
  captureReplyWorkspace,
  type ReplyWorkspace,
} from "./reply_workspace.ts";
import { SessionStoreBase } from "./session_base.ts";
import {
  contextModelKey,
  contextPath,
  firstSentenceTitle,
  saveContextFile,
} from "./session_context.ts";
import {
  indexTaskCheck,
  isUserPrompt,
  type ConversationHistoryEntry,
  type ConversationToolActivity,
  type CreateSessionOptions,
  type RewindHistoryEntry,
  type RewindPoint,
  type RewindResult,
  type SessionSummary,
} from "./session_helpers.ts";
import type { ReadableReasoning } from "./response_reasoning.ts";
import * as sessionHistory from "./session_history.ts";
import * as sessionLoader from "./session_loader.ts";
import type {
  OpenReadOnlySessionOptions,
  OpenSessionOptions,
  ParsedSessionData,
} from "./session_loader.ts";
import * as sessionMedia from "./session_media.ts";
import type {
  ContextCheckpoint,
  SessionContextSettingsRecord,
  SessionItemRecord,
  SessionModelChangeRecord,
  SessionPermissionRecord,
  SessionReasoningEffortRecord,
  SessionServiceTierRecord,
  SessionTaskCheckRecord,
} from "./session_records.ts";
import * as sessionRecovery from "./session_recovery.ts";
import {
  canRetractUnansweredPrompt,
  executeSessionRewind,
} from "./session_rewind.ts";
import * as sessionState from "./session_state.ts";
import type { TurnRecovery } from "./turn_recovery.ts";

export {
  resolveSessionsDir,
  responseReasoningText,
  type ConversationHistoryEntry,
  type ConversationToolActivity,
  type CreateSessionOptions,
  type RewindHistoryEntry,
  type RewindPoint,
  type RewindResult,
  type SessionSummary,
} from "./session_helpers.ts";

export class SessionStore extends SessionStoreBase {
  private constructor(parsed: ParsedSessionData) {
    super(parsed);
  }

  static create(options: CreateSessionOptions): SessionStore {
    const { parsed, releaseLock, discardEmptyOnClose } =
      sessionLoader.createSessionData(options);
    const store = new SessionStore(parsed);
    store.releaseLock = releaseLock;
    store.discardEmptyOnClose = discardEmptyOnClose;
    return store;
  }

  static open(
    filePath: string,
    options: OpenSessionOptions = {},
  ): SessionStore {
    const { parsed, releaseLock } = sessionLoader.openSessionData(
      filePath,
      options,
    );
    const store = new SessionStore(parsed);
    store.releaseLock = releaseLock;
    return store;
  }

  static async openReadOnlyAsync(
    filePath: string,
    options: OpenReadOnlySessionOptions = {},
  ): Promise<SessionStore> {
    return new SessionStore(
      await sessionLoader.openSessionReadOnlyDataAsync(filePath, options),
    );
  }

  static findFileById(id: string, customDir?: string): string | undefined {
    return sessionLoader.findSessionFileById(id, customDir);
  }

  static async findFileByIdAsync(
    id: string,
    customDir?: string,
  ): Promise<string | undefined> {
    return sessionLoader.findSessionFileByIdAsync(id, customDir);
  }

  static list(
    customDir?: string,
    options?: { includeDockerHistory?: boolean },
  ): SessionSummary[] {
    return sessionLoader.listSessionSummariesFromDir(customDir, options);
  }

  get hasSavedTitle(): boolean {
    return this.contextFile.title !== undefined;
  }

  get title(): string | undefined {
    if (this.contextFile.title !== undefined) return this.contextFile.title;
    if (!this.defaultTitle && this.titleScanIndex < this.items.length) {
      const scanned = sessionState.scanDefaultTitle(
        this.items,
        this.itemSources,
        this.titleScanIndex,
        (content) => firstSentenceTitle(content as InputContent),
      );
      this.titleScanIndex = scanned.nextIndex;
      this.defaultTitle = scanned.title;
    }
    return this.defaultTitle;
  }

  rename(title: string, options?: { automatic?: boolean }): boolean {
    const updated = sessionState.renameSessionTitle(
      this.filePath,
      this.contextFile,
      Boolean(this.releaseLock),
      title,
      options,
    );
    this.contextFile = updated.contextFile;
    return updated.changed;
  }

  get initialExtensionIds(): readonly string[] | undefined {
    return this.contextFile.initialExtensionIds;
  }

  saveInitialExtensionIds(ids: readonly string[]): void {
    this.contextFile = sessionState.saveSessionInitialExtensionIds(
      this.filePath,
      this.contextFile,
      Boolean(this.releaseLock),
      this.items.length,
      ids,
    );
  }

  get connectedDirs(): readonly string[] {
    return this.activeDirectories;
  }

  get rememberedDirectories(): string[] {
    return sessionState.filterRememberedDirectories(
      this.contextFile,
      this.connectedDirs,
    );
  }

  resolveDirectory(input: string): string {
    return sessionState.resolveSessionDirectory(this.connectedDirs, input);
  }

  /** Called by a direct user command or after the session permission authorizes the connection. */
  connectDirectory(input: string, approvedPath?: string): string {
    const updated = sessionState.connectSessionDirectory(
      this.filePath,
      this.contextFile,
      this.header.connectedDirs,
      this.connectedDirs,
      this.rememberedDirectories,
      input,
      approvedPath,
    );
    this.contextFile = updated.contextFile;
    this.activeDirectories = updated.activeDirectories;
    return updated.directory;
  }

  getItems(): readonly ResponseItem[] {
    return this.items;
  }

  getActiveBuiltinSkills(): readonly ActiveSkill[] {
    return [...this.journalConversation.activeBuiltinSkills.values()];
  }

  getLatestUserImages(): ImagePart[] {
    return sessionMedia.getLatestUserImagesFromItems(
      this.items,
      this.itemSources,
    );
  }

  getGeneratedImage(id?: string): GeneratedImage | undefined {
    return sessionMedia.getGeneratedImageFromSession(
      this.filePath,
      this.journalConversation,
      id,
    );
  }

  readGeneratedImage(
    id: string,
  ): { mimeType: "image/png"; buffer: Buffer } | undefined {
    return sessionMedia.readGeneratedImageFromSession(
      this.filePath,
      this.journalConversation,
      id,
    );
  }

  async readGeneratedImageAsync(
    id: string,
  ): Promise<{ mimeType: "image/png"; buffer: Buffer } | undefined> {
    return sessionMedia.readGeneratedImageFromSessionAsync(
      this.filePath,
      this.journalConversation,
      id,
    );
  }

  getGeneratedImageEntries(): Map<string, GeneratedImageEntry> {
    return sessionMedia.getGeneratedImageEntriesFromConversation(
      this.journalConversation,
    );
  }

  getGeneratedImagesForCall(callId: string): GeneratedImageMeta[] {
    return sessionMedia.getGeneratedImagesForCallFromSession(
      this.filePath,
      this.items,
      this.journalConversation,
      callId,
    );
  }

  restoreToolResult(result: StoredToolResult): ToolResult {
    return sessionMedia.restoreSessionToolResult(this.filePath, result);
  }

  hasDeliveredAttachmentSinceLatestUser(): boolean {
    return sessionMedia.hasDeliveredAttachmentSinceUser(
      this.items,
      this.itemSources,
      this.journalConversation,
    );
  }

  getItemSource(index: number): SessionItemRecord["source"] {
    return this.itemSources[index];
  }

  getScheduledPromptOrigin(
    index: number,
  ): SessionItemRecord["scheduledPrompt"] {
    return this.scheduledPrompts.get(index);
  }

  isPlanningToolCall(callId: string): boolean {
    return this.journalConversation.planningCalls.has(callId);
  }

  isPlanningPrompt(index: number): boolean {
    return (
      this.itemSources[index] === "sketch_prompt" ||
      this.journalConversation.planningRequestBoundaries.has(index + 1)
    );
  }

  isToolOutputTruncated(index: number): boolean {
    return this.journalConversation.toolResults.get(index)?.truncated === true;
  }

  isToolOutputError(index: number): boolean {
    return this.journalConversation.toolResults.get(index)?.isError === true;
  }

  /** Unanswered questions survive a crash and retain the original model call ID. */
  getPendingUserInputCalls(): Array<{
    callId: string;
    questions: UserInputQuestion[];
    planning?: true;
  }> {
    return sessionRecovery.findPendingUserInputCalls(
      this.items,
      this.turnRecovery,
      (callId) => this.isPlanningToolCall(callId),
    );
  }

  getPlan(): PlanSnapshot | undefined {
    const latest = this.planUpdates.at(-1);
    return latest && sessionState.toPlanSnapshot(latest);
  }

  getPlanHistory(): PlanSnapshot[] {
    return this.planUpdates.map(sessionState.toPlanSnapshot);
  }

  getFlowJournal(): FlowJournal {
    return (this.flowJournal ??= new FlowJournal(
      `${this.filePath}.flow-journal`,
      () => {
        if (!this.releaseLock)
          throw new Error("Flow execution requires the session writer lock.");
        this.retainOnClose();
      },
    ));
  }

  getTaskGraphs(): TaskGraphSnapshot[] {
    return [...this.taskGraphs.values()].map((graph) => structuredClone(graph));
  }

  getDeliveredTaskMessageIds(
    graphId: string,
    task: Pick<TaskNode, "id" | "retryId">,
  ): ReadonlySet<string> | undefined {
    return sessionLoader.readDeliveredTaskMessageIds(this, graphId, task);
  }

  appendTaskCheck(check: Omit<SessionTaskCheckRecord, "type" | "ts">): void {
    const record: SessionTaskCheckRecord = {
      type: "task_check",
      ts: new Date().toISOString(),
      ...check,
    };
    this.appendDurable(`${JSON.stringify(record)}\n`);
    indexTaskCheck(this.taskChecks, this.items.length, record);
  }

  /** Present harness-run checks alongside model activity without adding model items. */
  getTaskCheckActivity(
    index: number,
  ): { call: ToolCall; result: ToolResult }[] {
    return sessionState.buildTaskCheckActivity(this.taskChecks, index);
  }

  appendTaskGraph(
    graph: TaskGraphSnapshot,
    mode: "snapshot" | "state" = "snapshot",
  ): void {
    const { record, saved } = sessionState.buildTaskGraphRecord(
      this.taskGraphs,
      graph,
      mode,
    );
    this.appendDurable(`${JSON.stringify(record)}\n`);
    this.taskGraphs.set(graph.id, saved);
  }

  getUserPromptCount(): number {
    return this.items.filter((item, index) =>
      isUserPrompt(item, this.itemSources[index]),
    ).length;
  }

  getUserPrompts(): InputContent[] {
    return this.items.flatMap((item, index) =>
      "role" in item &&
      item.role === "user" &&
      this.itemSources[index] !== "internal"
        ? [item.content as InputContent]
        : [],
    );
  }

  appendPlanUpdate(
    callId: string,
    steps: readonly PlanStep[],
    explanation?: string,
  ): PlanSnapshot {
    const record = sessionState.createPlanUpdateRecord(
      this.planUpdates,
      this.currentModelId,
      this.getUserPromptCount(),
      callId,
      steps,
      explanation,
    );
    this.appendDurable(`${JSON.stringify(record)}\n`);
    this.planUpdates.push(record);
    return this.getPlan()!;
  }

  getContextCheckpoint(model: {
    id: string;
    baseUrl: string;
  }): ContextCheckpoint | undefined {
    return this.checkpoint?.modelKey === contextModelKey(model)
      ? this.checkpoint
      : undefined;
  }

  getContextSettings(model: {
    id: string;
    baseUrl: string;
  }): SessionContextSettingsRecord | undefined {
    return this.contextFile.models[contextModelKey(model)];
  }

  getContextUsage(model: { id: string; baseUrl: string }) {
    return sessionState.computeContextUsage(
      this.items,
      this.lastTurn,
      this.currentModelId,
      this.getCurrentModelSettings(),
      model,
    );
  }

  getCurrentModelId(): string {
    return this.currentModelId;
  }

  hasSwitchedModels(): boolean {
    return this.hasModelChanges;
  }

  getCurrentModelSettings(): SessionContextSettingsRecord | undefined {
    return sessionState.findCurrentModelSettings(
      this.contextFile,
      this.currentModelId,
    );
  }

  appendModelChange(modelId: string): void {
    if (!modelId.trim() || /[\r\n\0]/.test(modelId))
      throw new Error("Invalid model ID.");
    if (modelId === this.currentModelId) return;
    if (this.turnRecovery)
      this.closeInterruptedToolCalls({ reason: "model_change" });
    const record: SessionModelChangeRecord = {
      type: "model_change",
      ts: new Date().toISOString(),
      modelId,
    };
    this.appendDurable(`${JSON.stringify(record)}\n`);
    this.currentModelId = modelId;
    this.lastResponseServiceTier = undefined;
    this.lastTurn = undefined;
    this.hasModelChanges = true;
    this.checkpoint = undefined;
    delete this.contextFile.activeModelKey;
    saveContextFile(contextPath(this.filePath), this.contextFile);
  }

  appendContextSettings(
    model: ModelConfig,
    source: SessionContextSettingsRecord["source"] = "manual",
  ): void {
    const record = sessionState.createContextSettingsRecord(
      this.currentModelId,
      model,
      source,
    );
    this.contextFile.models[record.modelKey] = record;
    this.contextFile.activeModelKey = record.modelKey;
    saveContextFile(contextPath(this.filePath), this.contextFile);
  }

  getRequestProjection(model: { id: string; baseUrl: string }): ResponseItem[] {
    const checkpoint = this.getContextCheckpoint(model);
    return checkpoint
      ? [...checkpoint.window, ...this.items.slice(checkpoint.throughItem)]
      : [...this.items];
  }

  appendContextCheckpoint(
    model: { id: string; baseUrl: string },
    mode: ContextCheckpoint["mode"],
    throughItem: number,
    window: readonly ResponseItem[],
  ): ContextCheckpoint {
    const record = sessionState.createContextCheckpointRecord(
      this.items,
      this.currentModelId,
      model,
      mode,
      throughItem,
      window,
      this.checkpointHash,
    );
    this.appendDurable(`${JSON.stringify(record)}\n`);
    this.lastTurn = undefined;
    this.checkpoint = record;
    return record;
  }

  /**
   * Record the user's new permission. `header.permission` always holds the
   * current value. Only user channels call this; the model has no route to it.
   */
  setPermission(permission: PermissionMode): boolean {
    if (!isPermissionMode(permission))
      throw new TypeError("Invalid permission.");
    if (permission === this.header.permission) return false;
    this.writePermission(permission);
    return true;
  }

  /** Whether the permission differs from the one the session was created with at any point. */
  hasPermissionChanges(): boolean {
    return this.permissionChanged;
  }

  private writePermission(permission: PermissionMode): void {
    const record: SessionPermissionRecord = {
      type: "session_permission",
      ts: new Date().toISOString(),
      permission,
    };
    this.appendDurable(`${JSON.stringify(record)}\n`);
    this.header.permission = permission;
    this.permissionChanged = true;
  }

  getReasoningEffort(): ReasoningEffort | undefined {
    return this.reasoningEffort;
  }

  appendReasoningEffort(effort: ReasoningEffort): void {
    const record: SessionReasoningEffortRecord = {
      type: "reasoning_effort",
      ts: new Date().toISOString(),
      modelId: this.currentModelId,
      effort,
    };
    this.appendDurable(`${JSON.stringify(record)}\n`);
    this.reasoningEffort = effort;
  }

  getServiceTier(): SessionServiceTierRecord["tier"] | undefined {
    return this.serviceTier;
  }

  getLastResponseServiceTier(): string | undefined {
    return typeof this.lastResponseServiceTier === "string"
      ? this.lastResponseServiceTier
      : undefined;
  }

  appendServiceTier(tier: SessionServiceTierRecord["tier"]): void {
    const record: SessionServiceTierRecord = {
      type: "service_tier",
      ts: new Date().toISOString(),
      tier,
    };
    this.appendDurable(`${JSON.stringify(record)}\n`);
    this.serviceTier = tier;
  }

  getWorktreeDir(): string | undefined {
    return sessionState.isValidWorktreeDir(this.contextFile.worktreeDir)
      ? this.contextFile.worktreeDir
      : undefined;
  }

  getWorktreeDirHistory(): ReadonlySet<string> {
    return sessionState.buildWorktreeDirHistory(
      this.contextFile,
      this.getWorktreeDir(),
    );
  }

  setWorktreeDir(dir: string | null): boolean {
    const updated = sessionState.updateSessionWorktreeDir(
      this.filePath,
      this.contextFile,
      Boolean(this.releaseLock),
      this.getWorktreeDir(),
      this.getWorktreeDirHistory(),
      dir,
    );
    this.contextFile = updated.contextFile;
    return updated.changed;
  }

  /** User-visible messages and returned reasoning text, without internal prompts or image bytes. */
  getConversationHistory(): ConversationHistoryEntry[];
  getConversationHistory(options: {
    terminal: true;
  }): (ConversationHistoryEntry | ConversationToolActivity)[];
  getConversationHistory(options?: {
    terminal: true;
  }): (ConversationHistoryEntry | ConversationToolActivity)[] {
    return sessionHistory.buildConversationHistory(
      {
        filePath: this.filePath,
        items: this.items,
        itemSources: this.itemSources,
        itemTimestamps: this.itemTimestamps,
        scheduledPrompts: this.scheduledPrompts,
        journalConversation: this.journalConversation,
        getTaskCheckActivity: (index) => this.getTaskCheckActivity(index),
      },
      options,
    );
  }

  getRewindPoints(): RewindPoint[] {
    return sessionHistory.collectRewindPoints(this.items, this.itemSources);
  }

  getRewindHistory(): RewindHistoryEntry[] {
    return sessionHistory.collectRewindHistory(
      this.items,
      this.itemSources,
      this.journalConversation,
    );
  }

  /** Remove the prompt from the cancelled run if its only successors are closed, unanswered requests. */
  retractUnansweredPrompt(beforeItems: number, prompt: InputContent): boolean {
    if (
      !canRetractUnansweredPrompt(
        this.items,
        this.itemSources,
        this.turnRecovery,
        beforeItems,
        prompt,
      )
    )
      return false;
    return this.rewind(this.getUserPromptCount(), true) !== null;
  }

  rewindToUserMessage(number: number): RewindResult {
    return this.rewind(number)!;
  }

  private rewind(number: number, unansweredOnly = false): RewindResult | null {
    const permission = this.header.permission;
    const outcome = executeSessionRewind({
      filePath: this.filePath,
      header: this.header,
      fileHash: this.fileHash,
      itemCount: this.items.length,
      totalTurns: this.totalTurns,
      skippedRecords: this.skippedRecords,
      journalConversation: this.journalConversation,
      turnRecovery: this.turnRecovery,
      number,
      pointCount: this.getRewindPoints().length,
      unansweredOnly,
      onTruncated: (state) => {
        this.applyTruncatedRewindState(state);
        // Rewind removes conversation, not the user's permission.
        if (state.permission !== permission) this.writePermission(permission);
        if (!unansweredOnly) {
          this.contextFile.activeModelKey =
            this.getCurrentModelSettings()?.modelKey;
          saveContextFile(contextPath(this.filePath), this.contextFile);
        }
        if (state.turnRecovery)
          this.closeModelTurn(state.turnRecovery.request.id, {
            reason: "rewind",
          });
      },
    });
    if (!outcome) return null;
    this.warnings.push(...outcome.warnings);
    return outcome.result;
  }

  getStats() {
    return sessionHistory.computeSessionStats(
      this.items,
      this.journalConversation,
      {
        turns: this.totalTurns,
        billedTokens: this.totalBilledTokens,
        rawPromptTokens: this.totalRawPromptTokens,
        cachedTokens: this.totalCachedTokens,
      },
    );
  }

  appendItems(
    newItems: readonly ResponseItem[],
    source?: SessionItemRecord["source"],
    taskMessageIds?: readonly string[],
    scheduledPrompt?: SessionItemRecord["scheduledPrompt"],
  ): void {
    if (newItems.length === 0) return;
    const { ts, serialized } = sessionRecovery.serializeSessionItems(
      newItems,
      this.currentModelId,
      isUserPrompt,
      source,
      taskMessageIds,
      scheduledPrompt,
    );
    this.appendDurable(serialized);
    for (const id of taskMessageIds ?? []) this.taskMessageIds.add(id);
    if (scheduledPrompt)
      this.scheduledPrompts.set(this.items.length, scheduledPrompt);
    this.addItems(newItems, ts, source);
  }

  getRecoverableTurn(model: {
    id: string;
    baseUrl: string;
  }): TurnRecovery | undefined {
    return sessionRecovery.getRecoverableTurnForModel(
      this.turnRecovery,
      contextModelKey(model),
      this.items.length,
    );
  }

  discardIncompatibleTurn(model: { id: string; baseUrl: string }): void {
    if (
      this.turnRecovery &&
      this.turnRecovery.request.modelKey !== contextModelKey(model)
    ) {
      this.closeInterruptedToolCalls({
        preserveUserInput: true,
        reason: "incompatible_model",
      });
    }
  }

  private getPendingQuestionIds(preserve?: boolean): Set<string> {
    return new Set(
      preserve ? this.getPendingUserInputCalls().map((c) => c.callId) : [],
    );
  }

  /** Unknown IDs have no request in the current (possibly rewound) journal. */
  getReplyWorkspace(requestId: string): ReplyWorkspace | undefined {
    return structuredClone(
      this.journalConversation.replyWorkspaces.get(requestId),
    );
  }

  beginModelTurn(
    model: { id: string; baseUrl: string },
    turn: number,
    skills?: SkillRunState,
    planning = false,
    roots?: readonly string[],
  ): TurnRecovery {
    this.appendRecoveryRecord({
      type: "turn_request",
      id: randomBytes(12).toString("hex"),
      ts: new Date().toISOString(),
      modelKey: contextModelKey(model),
      turn,
      throughItem: this.items.length,
      ...(skills ? { skills } : {}),
      ...(planning ? { planning: true } : {}),
      ...(roots !== undefined
        ? { replyWorkspace: captureReplyWorkspace(this, roots) }
        : {}),
    });
    return this.turnRecovery!;
  }

  saveModelResponse(
    id: string,
    response: ModelResponse,
    streamedReasoning?: ReadableReasoning,
  ): void {
    sessionRecovery.assertNoDuplicateToolCallIds(
      this.items,
      new Set(response.toolCalls.map((c) => c.id)),
    );
    this.appendRecoveryRecord({
      type: "turn_response",
      id,
      ts: new Date().toISOString(),
      response,
      ...(streamedReasoning ? { streamedReasoning } : {}),
    });
    this.lastResponseServiceTier = response.serviceTier;
  }

  startToolCall(id: string, callId: string): void {
    this.appendRecoveryRecord({
      type: "tool_dispatch",
      id,
      ts: new Date().toISOString(),
      callId,
    });
  }

  saveToolResult(id: string, callId: string, result: StoredToolResult): void {
    const normalized = sessionRecovery.normalizeStoredToolResult(
      this.turnRecovery,
      callId,
      result,
    );
    this.appendRecoveryRecord({
      type: "tool_result",
      id,
      ts: new Date().toISOString(),
      callId,
      result: normalized,
    });
  }

  projectToolResult(
    id: string,
    callId: string,
    replacement?: ToolResult,
  ): void {
    this.appendRecoveryRecord({
      type: "tool_output",
      id,
      ts: new Date().toISOString(),
      callId,
      ...(replacement ? { replacement } : {}),
    });
  }

  closeModelTurn(
    id: string,
    details?: { reason?: string; error?: string },
  ): void {
    const reason = details?.reason?.trim() || undefined;
    const error = details?.error?.trim()?.slice(0, 500) || undefined;
    this.appendRecoveryRecord({
      type: "turn_closed",
      id,
      ts: new Date().toISOString(),
      ...(reason ? { reason } : {}),
      ...(error ? { error } : {}),
    });
  }

  appendTurnStats(summary: TurnSummary, recoveryId?: string): void {
    const record = sessionRecovery.buildTurnStatsRecord(
      this.currentModelId,
      summary,
      this.turnRecovery,
      recoveryId,
    );
    if (!record) return;
    this.appendDurable(`${JSON.stringify(record)}\n`);
    if (recoveryId && this.turnRecovery) this.turnRecovery.statsSaved = true;
    this.lastTurn = { record, end: this.items.length };
    this.totalTurns++;
    this.totalBilledTokens += summary.usage.effectiveBilledTokens;
    this.totalRawPromptTokens += summary.usage.rawPromptTokens;
    this.totalCachedTokens += summary.usage.cachedTokens;
  }

  getInterruptedToolResult(callId: string, started?: boolean): ToolResult {
    return sessionRecovery.buildInterruptedToolResult(
      callId,
      started,
      this.planUpdates,
      this.taskGraphs,
      (graphId, task) => this.getDeliveredTaskMessageIds(graphId, task),
    );
  }

  /** Retire a journaled turn while keeping any results that have already been saved. */
  abandonModelTurn(
    options: {
      preserveUserInput?: boolean;
      reason?: string;
      error?: string;
    } = {},
  ): number {
    return sessionRecovery.abandonTurnRecovery(
      this.turnRecovery,
      this.getPendingQuestionIds(options.preserveUserInput),
      (callId, started) => this.getInterruptedToolResult(callId, started),
      (id, callId, result) => this.saveToolResult(id, callId, result),
      (id, callId) => this.projectToolResult(id, callId),
      (id) =>
        this.closeModelTurn(id, {
          reason: options.reason,
          error: options.error,
        }),
    );
  }

  /** Close the remaining calls when continuing with a new prompt or changing the session. */
  closeInterruptedToolCalls(
    options: {
      preserveUserInput?: boolean;
      reason?: string;
      error?: string;
    } = {},
  ): number {
    const interrupted = this.abandonModelTurn(options);
    const outputs = sessionRecovery.buildInterruptedToolOutputItems(
      this.items,
      this.getPendingQuestionIds(options.preserveUserInput),
      (callId) => this.getInterruptedToolResult(callId),
    );
    this.appendItems(outputs);
    return interrupted + outputs.length;
  }
}
