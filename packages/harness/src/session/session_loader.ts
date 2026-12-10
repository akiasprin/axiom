import { createHash, type Hash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import {
  isPermissionMode,
  type ReasoningEffort,
  type ResponseItem,
} from "@axiom/core";
import {
  createTempDir,
  resolveConnectedDirs,
  sessionDefaults,
} from "@axiom/settings";
import type { TaskGraphSnapshot, TaskNode } from "../tasks/task_graph.ts";
import { childTaskSessionPath } from "../tasks/task_session_path.ts";
import { validatePlan } from "../tools/control/update_plan.ts";
import {
  readJournal,
  readJournalSync,
  repairJournal,
  type JournalRead,
} from "./journal_reader.ts";
import {
  contextPath,
  loadContextFile,
  saveContextFile,
  type SessionContextFile,
} from "./session_context.ts";
import { readSessionSummary } from "./session_summary.ts";
import {
  assertSessionPath,
  indexTaskCheck,
  isDockerHistoryTempDir,
  isUserPrompt,
  makeSessionId,
  resolveSessionsDir,
  createSourceHasher,
  validateSessionTempDir,
  type CreateSessionOptions,
  type JournalConversation,
  type SessionSummary,
  type TaskChecksByItem,
} from "./session_helpers.ts";
import { acquireWriterLock } from "./writer_lock.ts";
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

export interface ParsedSessionData {
  filePath: string;
  header: SessionHeader;
  items: ResponseItem[];
  itemSources: SessionItemRecord["source"][];
  itemTimestamps: string[];
  reasoningEffort: ReasoningEffort | undefined;
  serviceTier: SessionServiceTierRecord["tier"] | undefined;
  checkpoint: ContextCheckpoint | undefined;
  contextFile: SessionContextFile;
  currentModelId: string;
  hasModelChanges: boolean;
  /** True when a user changed the permission after the session was created. */
  permissionChanged: boolean;
  stats: { billed: number; rawPrompt: number; cached: number; turns: number };
  fileHash: Hash;
  lastTurn: { record: SessionTurnStatsRecord; end: number } | undefined;
  lastResponseServiceTier: string | undefined;
  turnRecovery: TurnRecovery | undefined;
  journalConversation: JournalConversation;
  planUpdates: SessionPlanUpdateRecord[];
  taskGraphs: Map<string, TaskGraphSnapshot>;
  taskChecks: TaskChecksByItem;
  taskMessageIds: Set<string>;
  scheduledPrompts: Map<
    number,
    NonNullable<SessionItemRecord["scheduledPrompt"]>
  >;
  skippedRecords: Set<number>;
  warnings: string[];
}

function sessionParser(absPath: string, options: OpenSessionOptions) {
  const sourceHash = createSourceHasher();
  const warnings: string[] = [];
  // Indices among non-empty lines, matched by rewind so it never reinstates an ignored record.
  const skippedRecords = new Set<number>();
  const skip = (line: number, warning: string) => {
    skippedRecords.add(line);
    warnings.push(warning);
  };

  let header: SessionHeader | null = null;
  let sessionPermission: SessionHeader["permission"] | undefined;
  const items: ResponseItem[] = [];
  const itemSources: SessionItemRecord["source"][] = [];
  const itemTimestamps: string[] = [];
  let userPromptCount = 0;
  let lastTurn: { record: SessionTurnStatsRecord; end: number } | undefined;
  let lastResponseServiceTier: string | undefined;
  let billed = 0;
  let rawPrompt = 0;
  let cached = 0;
  let turns = 0;
  let reasoningEffort: ReasoningEffort | undefined;
  let serviceTier: SessionServiceTierRecord["tier"] | undefined;
  let checkpoint: ContextCheckpoint | undefined;
  let currentModelId: string | undefined;
  let hasModelChanges = false;
  let permissionChanged = false;
  const planUpdates: SessionPlanUpdateRecord[] = [];
  const taskGraphs = new Map<string, TaskGraphSnapshot>();
  const taskChecks: TaskChecksByItem = new Map();
  const taskMessageIds = new Set<string>();
  const scheduledPrompts = new Map<
    number,
    NonNullable<SessionItemRecord["scheduledPrompt"]>
  >();
  let turnRecovery: TurnRecovery | undefined;
  const journalConversation = createJournalConversation();

  function accept(rec: SessionRecord, i: number): void {
    if (rec.type === "session_header") {
      if (header) throw new Error(`Duplicate session_header in '${absPath}'.`);
      if (!isPermissionMode(rec.permission))
        throw new Error(`Invalid permission in '${absPath}'.`);
      header = rec;
      sessionPermission = rec.permission;
      currentModelId = rec.modelId;
    } else if (rec.type === "item") {
      items.push(rec.item);
      itemSources.push(rec.source);
      itemTimestamps.push(rec.ts);
      if (isUserPrompt(rec.item, rec.source)) {
        userPromptCount++;
        if (typeof rec.taskMessageId === "string")
          taskMessageIds.add(rec.taskMessageId);
        const origin = rec.scheduledPrompt;
        if (
          origin &&
          typeof origin.id === "string" &&
          typeof origin.scheduleId === "string" &&
          typeof origin.scheduledAt === "string"
        )
          scheduledPrompts.set(items.length - 1, origin);
      }
    } else if (isTurnRecoveryRecord(rec)) {
      try {
        turnRecovery = applyTurnRecoveryRecord(
          turnRecovery,
          rec,
          items.length,
          (added, ts) => {
            items.push(...added);
            itemSources.push(...added.map(() => undefined));
            itemTimestamps.push(...added.map(() => ts));
            for (const item of added) if (isUserPrompt(item)) userPromptCount++;
          },
          undefined,
          journalConversation,
        );
      } catch (error) {
        throw new Error(
          `Cannot replay '${absPath}' at record ${i + 1}. ${(error as Error).message} The journal is unchanged. Back it up before restoring a known good copy.`,
          { cause: error },
        );
      }
      if (rec.type === "turn_response")
        lastResponseServiceTier = rec.response.serviceTier;
    } else if (rec.type === "turn_stats") {
      if (turnRecovery && rec.recoveryId === turnRecovery.request.id)
        turnRecovery.statsSaved = true;
      lastTurn = { record: rec, end: items.length };
      turns++;
      billed += Number(rec.usage?.effectiveBilledTokens ?? 0);
      rawPrompt += Number(rec.usage?.rawPromptTokens ?? 0);
      cached += Number(rec.usage?.cachedTokens ?? 0);
    } else if (rec.type === "reasoning_effort") {
      reasoningEffort = rec.effort;
    } else if (rec.type === "session_permission") {
      if (!isPermissionMode(rec.permission))
        throw new Error(`Invalid permission in '${absPath}'.`);
      sessionPermission = rec.permission;
      permissionChanged = true;
    } else if (rec.type === "service_tier") {
      if (
        rec.tier === "fast" ||
        rec.tier === "default" ||
        rec.tier === "ultrafast"
      )
        serviceTier = rec.tier;
    } else if (rec.type === "context_checkpoint") {
      // Checkpoints, plans and graphs are derived state. A record that no longer matches the
      // conversation (for example after two writers interleaved) is ignored, not fatal.
      if (
        !Number.isSafeInteger(rec.throughItem) ||
        rec.throughItem < 0 ||
        rec.throughItem > items.length ||
        !Array.isArray(rec.window) ||
        rec.window.length === 0 ||
        sourceHash(items, rec.throughItem) !== rec.sourceHash
      ) {
        skip(
          i,
          `Ignored a context checkpoint at line ${i + 1} that does not match the conversation; the full history is used instead.`,
        );
        return;
      }
      lastTurn = undefined;
      checkpoint = rec;
    } else if (rec.type === "model_change") {
      if (!rec.modelId || typeof rec.modelId !== "string")
        throw new Error(`Invalid model change at line ${i + 1}.`);
      currentModelId = rec.modelId;
      lastResponseServiceTier = undefined;
      hasModelChanges = true;
      lastTurn = undefined;
      checkpoint = undefined;
    } else if (rec.type === "plan_update") {
      try {
        validatePlan(rec.plan);
        if (
          !rec.callId ||
          typeof rec.callId !== "string" ||
          !Number.isSafeInteger(rec.revision) ||
          rec.revision !== planUpdates.length + 1 ||
          !Number.isSafeInteger(rec.promptNumber) ||
          rec.promptNumber < 0 ||
          rec.promptNumber > userPromptCount ||
          planUpdates.some((update) => update.callId === rec.callId)
        )
          throw new Error("Invalid plan update.");
      } catch {
        skip(i, `Ignored an inconsistent plan update at line ${i + 1}.`);
        return;
      }
      planUpdates.push(rec);
    } else if (rec.type === "task_graph" || rec.type === "task_graph_state") {
      if (!replayTaskGraphRecord(taskGraphs, rec, userPromptCount))
        skip(i, `Ignored an inconsistent task graph record at line ${i + 1}.`);
    } else if (rec.type === "task_check") {
      indexTaskCheck(taskChecks, items.length, rec);
    }
  }

  function finish(read: JournalRead): ParsedSessionData {
    warnings.push(...read.warnings);
    if (!header) {
      throw new Error(`Session file '${absPath}' is missing a session_header.`);
    }
    if (
      header.version !== sessionDefaults.version ||
      !Array.isArray(header.connectedDirs) ||
      typeof header.tempDir !== "string"
    ) {
      throw new Error(
        `Session file '${absPath}' uses an unsupported session format.`,
      );
    }
    // The in-memory header carries the current permission: the latest user change.
    const effectiveHeader =
      sessionPermission === undefined || sessionPermission === header.permission
        ? header
        : { ...header, permission: sessionPermission };
    options.validateHeader?.(effectiveHeader);
    if (!(
      validateSessionTempDir(header.tempDir, options.restoreTemp ?? true) ||
      (options.includeDockerHistory && isDockerHistoryTempDir(header.tempDir))
    )) {
      throw new Error(
        `Session file '${absPath}' uses an unsupported session format.`,
      );
    }

    const fileHash = options.repair ? repairJournal(absPath, read) : read.hash;

    const contextFile = loadContextFile(contextPath(absPath), header.id) ?? {
      version: sessionDefaults.contextFileVersion,
      sessionId: header.id,
      models: {},
    };

    return {
      filePath: absPath,
      header: effectiveHeader,
      items,
      itemSources,
      itemTimestamps,
      reasoningEffort,
      serviceTier,
      checkpoint,
      contextFile,
      currentModelId: currentModelId ?? header.modelId,
      hasModelChanges,
      permissionChanged,
      stats: { billed, rawPrompt, cached, turns },
      fileHash,
      lastTurn,
      lastResponseServiceTier,
      turnRecovery,
      journalConversation,
      planUpdates,
      taskGraphs,
      taskChecks,
      taskMessageIds,
      scheduledPrompts,
      skippedRecords,
      warnings,
    };
  }
  return { accept, finish };
}

/** Locate a saved journal by ID, reading only headers for custom filenames. */
export function findSessionFileById(
  id: string,
  customDir?: string,
): string | undefined {
  if (!id || path.basename(id) !== id) return undefined;
  const dir = resolveSessionsDir(customDir);
  const defaultName = `${id}${sessionDefaults.fileExt}`;
  const matches = (name: string): boolean => {
    try {
      const journal = assertSessionPath(path.join(dir, name), dir);
      const fd = openSync(
        journal,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
      try {
        if (!fstatSync(fd).isFile()) return false;
        const chunk = Buffer.allocUnsafe(4096);
        const header: Buffer[] = [];
        for (;;) {
          const length = readSync(fd, chunk);
          if (!length) return false;
          const newline = chunk.subarray(0, length).indexOf(10);
          if (newline !== -1) {
            header.push(chunk.subarray(0, newline));
            const record = JSON.parse(Buffer.concat(header).toString("utf8"));
            return record?.type === "session_header" && record.id === id;
          }
          header.push(Buffer.from(chunk.subarray(0, length)));
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  };
  if (matches(defaultName)) return path.join(dir, defaultName);
  if (!existsSync(dir)) return undefined;
  const name = readdirSync(dir).find(
    (candidate) =>
      candidate !== defaultName &&
      candidate.endsWith(sessionDefaults.fileExt) &&
      matches(candidate),
  );
  return name === undefined ? undefined : path.join(dir, name);
}

/** Async variant of findSessionFileById for non-blocking server lookups. */
export async function findSessionFileByIdAsync(
  id: string,
  customDir?: string,
): Promise<string | undefined> {
  if (!id || path.basename(id) !== id) return undefined;
  const dir = resolveSessionsDir(customDir);
  const defaultName = `${id}${sessionDefaults.fileExt}`;
  const matches = async (name: string): Promise<boolean> => {
    try {
      const journal = assertSessionPath(path.join(dir, name), dir);
      const handle = await open(
        journal,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
      try {
        if (!(await handle.stat()).isFile()) return false;
        const chunk = Buffer.allocUnsafe(4096);
        const header: Buffer[] = [];
        let position = 0;
        for (;;) {
          const { bytesRead } = await handle.read(
            chunk,
            0,
            chunk.length,
            position,
          );
          if (!bytesRead) return false;
          position += bytesRead;
          const newline = chunk.subarray(0, bytesRead).indexOf(10);
          if (newline !== -1) {
            header.push(chunk.subarray(0, newline));
            const record = JSON.parse(Buffer.concat(header).toString("utf8"));
            return record?.type === "session_header" && record.id === id;
          }
          header.push(Buffer.from(chunk.subarray(0, bytesRead)));
        }
      } finally {
        await handle.close();
      }
    } catch {
      return false;
    }
  };
  if (await matches(defaultName)) return path.join(dir, defaultName);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return undefined;
  }
  for (const candidate of names) {
    if (
      candidate !== defaultName &&
      candidate.endsWith(sessionDefaults.fileExt) &&
      (await matches(candidate))
    ) {
      return path.join(dir, candidate);
    }
  }
  return undefined;
}

export function createSessionData(options: CreateSessionOptions): {
  parsed: ParsedSessionData;
  releaseLock: (() => void) | undefined;
  discardEmptyOnClose: boolean;
} {
  if (!isPermissionMode(options.permission))
    throw new TypeError("Invalid permission.");
  const connectedDirs = resolveConnectedDirs(options.connectedDirs);
  const id = makeSessionId();
  const sessionsDir = resolveSessionsDir(options.sessionsDir);
  const filePath = assertSessionPath(
    options.filePath
      ? path.resolve(options.filePath)
      : path.join(sessionsDir, `${id}${sessionDefaults.fileExt}`),
    sessionsDir,
  );
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const releaseLock = options.writer
    ? acquireWriterLock(filePath, filePath)
    : undefined;
  try {
    const tempDir = createTempDir();
    const header: SessionHeader = {
      type: "session_header",
      version: sessionDefaults.version,
      id,
      createdAt: new Date().toISOString(),
      connectedDirs,
      tempDir,
      modelId: options.modelId,
      permission: options.permission,
      ...(options.initialWorktreeBase !== undefined
        ? { initialWorktreeBase: options.initialWorktreeBase }
        : {}),
    };
    const serializedFile = `${JSON.stringify(header)}\n`;
    writeFileSync(filePath, serializedFile, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    const contextFile: SessionContextFile = {
      version: sessionDefaults.contextFileVersion,
      sessionId: id,
      models: {},
    };
    saveContextFile(contextPath(filePath), contextFile);
    return {
      parsed: {
        filePath,
        header,
        items: [],
        itemSources: [],
        itemTimestamps: [],
        reasoningEffort: undefined,
        serviceTier: undefined,
        checkpoint: undefined,
        contextFile,
        currentModelId: options.modelId,
        hasModelChanges: false,
        permissionChanged: false,
        stats: { billed: 0, rawPrompt: 0, cached: 0, turns: 0 },
        fileHash: createHash("sha256").update(serializedFile),
        lastTurn: undefined,
        lastResponseServiceTier: undefined,
        turnRecovery: undefined,
        journalConversation: createJournalConversation(),
        planUpdates: [],
        taskGraphs: new Map(),
        taskChecks: new Map(),
        taskMessageIds: new Set(),
        scheduledPrompts: new Map(),
        skippedRecords: new Set(),
        warnings: [],
      },
      releaseLock,
      discardEmptyOnClose:
        options.initialWorktreeBase === undefined &&
        Boolean(options.discardEmptyOnClose),
    };
  } catch (error) {
    releaseLock?.();
    throw error;
  }
}

export interface OpenSessionOptions {
  repair?: boolean;
  restoreTemp?: boolean;
  sessionsDir?: string;
  writer?: boolean;
  includeDockerHistory?: boolean;
  validateHeader?: (header: SessionHeader) => void;
}

export interface OpenReadOnlySessionOptions {
  sessionsDir?: string;
  includeDockerHistory?: boolean;
  validateHeader?: (header: SessionHeader) => void;
}

export function openSessionData(
  filePath: string,
  options: OpenSessionOptions = {},
): { parsed: ParsedSessionData; releaseLock: (() => void) | undefined } {
  if (
    options.includeDockerHistory &&
    (options.writer ||
      options.repair !== false ||
      options.restoreTemp !== false)
  ) {
    throw new Error(
      "Docker history requires a read-only session with repair and scratch restoration disabled.",
    );
  }
  if (options.repair === true && !options.writer) {
    throw new Error("Repairing a session requires its writer lock.");
  }
  const repair = options.repair ?? Boolean(options.writer);
  const absPath = assertSessionPath(
    path.resolve(filePath),
    resolveSessionsDir(options.sessionsDir),
  );
  if (!existsSync(absPath)) {
    throw new Error(`Session file not found: '${absPath}'`);
  }
  const releaseLock = options.writer
    ? acquireWriterLock(absPath, absPath)
    : undefined;
  try {
    const parser = sessionParser(absPath, { ...options, repair });
    return {
      parsed: parser.finish(readJournalSync(absPath, parser.accept)),
      releaseLock,
    };
  } catch (error) {
    releaseLock?.();
    throw error;
  }
}

export async function openSessionReadOnlyDataAsync(
  filePath: string,
  options: OpenReadOnlySessionOptions = {},
): Promise<ParsedSessionData> {
  const absPath = assertSessionPath(
    path.resolve(filePath),
    resolveSessionsDir(options.sessionsDir),
  );
  const parser = sessionParser(absPath, {
    ...options,
    repair: false,
    restoreTemp: false,
  });
  try {
    return parser.finish(await readJournal(absPath, parser.accept));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Session file not found: '${absPath}'`);
    }
    throw error;
  }
}

export function listSessionSummariesFromDir(
  customDir?: string,
  { includeDockerHistory = false } = {},
): SessionSummary[] {
  const dir = resolveSessionsDir(customDir);
  if (!existsSync(dir)) return [];
  const summaries: SessionSummary[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(sessionDefaults.fileExt)) continue;
    const fullPath = path.join(dir, name);
    try {
      const summary = readSessionSummary(
        assertSessionPath(fullPath, dir),
        includeDockerHistory,
      );
      if (summary) summaries.push({ ...summary, filePath: fullPath });
    } catch {
      // Skip unreadable or malformed files when listing
    }
  }
  summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return summaries;
}

export function readDeliveredTaskMessageIds(
  parentSession: { filePath: string; header: SessionHeader },
  graphId: string,
  task: Pick<TaskNode, "id" | "retryId">,
): ReadonlySet<string> | undefined {
  try {
    const filePath = childTaskSessionPath(
      parentSession,
      graphId,
      task.id,
      task.retryId,
    );
    const sessionsDir = path.dirname(parentSession.filePath);
    statSync(assertSessionPath(filePath, sessionsDir));
    return openSessionData(filePath, {
      sessionsDir,
      repair: false,
      restoreTemp: false,
    }).parsed.taskMessageIds;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? new Set()
      : undefined;
  }
}
