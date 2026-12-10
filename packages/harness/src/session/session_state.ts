import os from "node:os";
import path from "node:path";
import type {
  ModelConfig,
  ResponseItem,
  ToolCall,
  ToolResult,
} from "@axiom/core";
import { planLimits, resolveConnectedDirs } from "@axiom/settings";
import type { TaskGraphSnapshot } from "../tasks/task_graph.ts";
import {
  validatePlan,
  type PlanSnapshot,
  type PlanStep,
} from "../tools/control/update_plan.ts";
import {
  contextModelKey,
  contextPath,
  InvalidSessionTitleError,
  normalizeSessionTitle,
  saveContextFile,
  type SessionContextFile,
} from "./session_context.ts";
import type { TaskChecksByItem } from "./session_helpers.ts";
import type {
  ContextCheckpoint,
  SessionContextSettingsRecord,
  SessionPlanUpdateRecord,
  SessionTaskGraphRecord,
  SessionTaskGraphStateRecord,
  SessionTurnStatsRecord,
} from "./session_records.ts";
import { createTaskGraphState } from "./task_graph_journal.ts";

export function isValidWorktreeDir(dir: unknown): dir is string {
  return (
    typeof dir === "string" &&
    path.isAbsolute(dir) &&
    !/[\x00-\x1f\x7f-\x9f]/.test(dir)
  );
}

export function resolveSessionDirectory(
  connectedDirs: readonly string[],
  input: string,
): string {
  if (!input.trim() || /[\x00-\x1f\x7f-\x9f]/.test(input))
    throw new Error("Enter a directory path.");
  const expanded =
    input === "~"
      ? os.homedir()
      : input.startsWith("~/")
        ? path.join(os.homedir(), input.slice(2))
        : input;
  if (!path.isAbsolute(expanded) && connectedDirs.length > 1)
    throw new Error(
      "Use an absolute directory path or ~/ when multiple directories are connected.",
    );
  const [directory] = resolveConnectedDirs([
    path.resolve(connectedDirs[0]!, expanded),
  ]);
  if (/[\x00-\x1f\x7f-\x9f]/.test(directory!))
    throw new Error("Directory name contains control characters.");
  return directory!;
}

export function buildTaskCheckActivity(
  taskChecks: TaskChecksByItem,
  index: number,
): { call: ToolCall; result: ToolResult }[] {
  return (taskChecks.get(index) ?? []).map((check) => {
    const result = structuredClone(check.result);
    if (!result.isError && typeof check.verificationError === "string") {
      result.isError = true;
      result.content = `${result.content}\n${check.verificationError}`;
    }
    return {
      call: {
        id: check.callId,
        name: "exec_command",
        argumentsJson: JSON.stringify({
          command: check.command,
          cwd: check.cwd,
          purpose: "Automatic acceptance check",
        }),
      },
      result,
    };
  });
}

export function buildTaskGraphRecord(
  taskGraphs: ReadonlyMap<string, TaskGraphSnapshot>,
  graph: TaskGraphSnapshot,
  mode: "snapshot" | "state",
): {
  record: SessionTaskGraphRecord | SessionTaskGraphStateRecord;
  saved: TaskGraphSnapshot;
} {
  const previous = taskGraphs.get(graph.id);
  if (graph.revision !== (previous?.revision ?? 0) + 1)
    throw new Error("Invalid task graph revision.");
  const ts = new Date().toISOString();
  if (mode === "state") {
    if (!previous)
      throw new Error("Task graph state requires an initial snapshot.");
    const { record, graph: saved } = createTaskGraphState(previous, graph, ts);
    return { record, saved };
  }
  const { definitionRevision, ...snapshot } = structuredClone(graph);
  if (definitionRevision !== snapshot.revision)
    throw new Error(
      "Task graph snapshot requires the current definition revision.",
    );
  return {
    saved: { ...snapshot, definitionRevision },
    record: { type: "task_graph", ts, graph: snapshot },
  };
}

export function createPlanUpdateRecord(
  planUpdates: readonly SessionPlanUpdateRecord[],
  currentModelId: string,
  userPromptCount: number,
  callId: string,
  steps: readonly PlanStep[],
  explanation?: string,
): SessionPlanUpdateRecord {
  if (!callId || planUpdates.some((record) => record.callId === callId))
    throw new Error("Invalid or duplicate plan call ID.");
  const plan = validatePlan(steps);
  if (
    explanation !== undefined &&
    (typeof explanation !== "string" ||
      explanation.length > planLimits.explanationChars)
  )
    throw new Error("Invalid plan explanation.");
  const ts = new Date().toISOString();
  return {
    type: "plan_update",
    ts,
    updatedAt: ts,
    modelId: currentModelId,
    callId,
    revision: planUpdates.length + 1,
    promptNumber: userPromptCount,
    plan,
    ...(explanation !== undefined ? { explanation } : {}),
  };
}

export function toPlanSnapshot(update: SessionPlanUpdateRecord): PlanSnapshot {
  return {
    revision: update.revision,
    updatedAt: update.updatedAt,
    promptNumber: update.promptNumber,
    plan: update.plan.map((step) => ({ ...step })),
    ...(update.explanation !== undefined
      ? { explanation: update.explanation }
      : {}),
  };
}

export function computeContextUsage(
  items: readonly ResponseItem[],
  lastTurn: { record: SessionTurnStatsRecord; end: number } | undefined,
  currentModelId: string,
  currentSettings: SessionContextSettingsRecord | undefined,
  model: { id: string; baseUrl: string },
) {
  if (
    !lastTurn ||
    lastTurn.record.transientContext ||
    model.id !== (lastTurn.record.modelId ?? currentModelId)
  )
    return undefined;
  if (
    currentSettings?.baseUrl &&
    contextModelKey(model) !== currentSettings.modelKey
  )
    return undefined;
  const usage = lastTurn.record.usage;
  if (!(usage.rawPromptTokens > 0)) return undefined;
  // Usage covers model output, but tool results are appended after the request.
  let end = lastTurn.end;
  while (end > 0) {
    const item = items[end - 1]!;
    if (!("type" in item) || item.type !== "function_call_output") break;
    end--;
  }
  return {
    throughItem: end,
    tokens: usage.rawPromptTokens + usage.completionTokens,
  };
}

export function createContextCheckpointRecord(
  items: readonly ResponseItem[],
  currentModelId: string,
  model: { id: string; baseUrl: string },
  mode: ContextCheckpoint["mode"],
  throughItem: number,
  window: readonly ResponseItem[],
  sourceHash: (items: readonly ResponseItem[], through: number) => string,
): ContextCheckpoint {
  if (
    !Number.isSafeInteger(throughItem) ||
    throughItem < 0 ||
    throughItem > items.length ||
    window.length === 0
  ) {
    throw new Error("Invalid context checkpoint boundary.");
  }
  const pending = new Set<string>();
  for (const item of items.slice(0, throughItem)) {
    if (
      "type" in item &&
      item.type === "function_call" &&
      typeof item.call_id === "string"
    )
      pending.add(item.call_id);
    if (
      "type" in item &&
      item.type === "function_call_output" &&
      typeof item.call_id === "string"
    )
      pending.delete(item.call_id);
  }
  if (pending.size > 0)
    throw new Error("Cannot checkpoint an unfinished tool call.");
  return {
    type: "context_checkpoint",
    ts: new Date().toISOString(),
    modelId: currentModelId,
    mode,
    modelKey: contextModelKey(model),
    throughItem,
    sourceHash: sourceHash(items, throughItem),
    window: [...window],
  };
}

export function createContextSettingsRecord(
  currentModelId: string,
  model: ModelConfig,
  source: SessionContextSettingsRecord["source"],
): SessionContextSettingsRecord {
  if (model.id !== currentModelId)
    throw new Error("Cannot save specifications for an inactive model.");
  return {
    type: "context_settings",
    ts: new Date().toISOString(),
    modelKey: contextModelKey(model),
    modelId: model.id,
    baseUrl: model.baseUrl,
    source,
    ...(model.contextWindowTokens !== undefined
      ? { contextWindowTokens: model.contextWindowTokens }
      : {}),
    ...(model.maxInputTokens !== undefined
      ? { maxInputTokens: model.maxInputTokens }
      : {}),
    ...(model.maxOutputTokens !== undefined
      ? { maxOutputTokens: model.maxOutputTokens }
      : {}),
    ...(model.supportsServerCompaction !== undefined
      ? { supportsServerCompaction: model.supportsServerCompaction }
      : {}),
  };
}

export function updateSessionWorktreeDir(
  filePath: string,
  contextFile: SessionContextFile,
  hasWriterLock: boolean,
  current: string | undefined,
  history: ReadonlySet<string>,
  dir: string | null,
): { changed: boolean; contextFile: SessionContextFile } {
  if (dir !== null && !isValidWorktreeDir(dir))
    throw new Error(
      "Worktree directory must be an absolute path without control characters.",
    );
  if (!hasWriterLock)
    throw new Error(
      "Changing the worktree directory requires the session writer lock.",
    );
  const nextHistory = new Set(history);
  if (dir === null) {
    if (current === undefined) return { changed: false, contextFile };
    const { worktreeDir: _removed, ...rest } = contextFile;
    const next: SessionContextFile = {
      ...rest,
      ...(nextHistory.size > 0
        ? { authorizedWorktreeDirs: [...nextHistory] }
        : {}),
    };
    saveContextFile(contextPath(filePath), next);
    return { changed: true, contextFile: next };
  }
  if (current === dir && nextHistory.has(dir))
    return { changed: false, contextFile };
  nextHistory.add(dir);
  const next: SessionContextFile = {
    ...contextFile,
    worktreeDir: dir,
    authorizedWorktreeDirs: [...nextHistory],
  };
  saveContextFile(contextPath(filePath), next);
  return { changed: true, contextFile: next };
}

export function findCurrentModelSettings(
  contextFile: SessionContextFile,
  currentModelId: string,
): SessionContextSettingsRecord | undefined {
  const key = contextFile.activeModelKey;
  const active = key ? contextFile.models[key] : undefined;
  if (active?.modelId === currentModelId) return active;
  let latest: SessionContextSettingsRecord | undefined;
  for (const entry of Object.values(contextFile.models)) {
    if (entry.modelId === currentModelId && (!latest || entry.ts >= latest.ts))
      latest = entry;
  }
  return latest;
}

export function connectSessionDirectory(
  filePath: string,
  contextFile: SessionContextFile,
  headerConnectedDirs: readonly string[],
  connectedDirs: readonly string[],
  rememberedDirectories: readonly string[],
  input: string,
  approvedPath?: string,
): {
  directory: string;
  contextFile: SessionContextFile;
  activeDirectories: readonly string[];
} {
  const directory = resolveSessionDirectory(connectedDirs, input);
  if (approvedPath !== undefined && directory !== approvedPath)
    throw new Error(
      "Directory changed during approval. Request the new path separately.",
    );
  if (connectedDirs.includes(directory)) {
    return { directory, contextFile, activeDirectories: connectedDirs };
  }
  const nextRemembered = [
    ...new Set([
      ...rememberedDirectories,
      ...connectedDirs.filter((dir) => !headerConnectedDirs.includes(dir)),
      directory,
    ]),
  ];
  const next = { ...contextFile, rememberedDirectories: nextRemembered };
  saveContextFile(contextPath(filePath), next);
  return {
    directory,
    contextFile: next,
    activeDirectories: Object.freeze([...connectedDirs, directory]),
  };
}

export function filterRememberedDirectories(
  contextFile: SessionContextFile,
  connectedDirs: readonly string[],
): string[] {
  const dirs = contextFile.rememberedDirectories;
  return Array.isArray(dirs)
    ? dirs.filter(
        (dir) =>
          typeof dir === "string" &&
          path.isAbsolute(dir) &&
          !/[\x00-\x1f\x7f-\x9f]/.test(dir) &&
          !connectedDirs.includes(dir),
      )
    : [];
}

export function renameSessionTitle(
  filePath: string,
  contextFile: SessionContextFile,
  hasWriterLock: boolean,
  title: string,
  options?: { automatic?: boolean },
): { changed: boolean; contextFile: SessionContextFile } {
  if (options?.automatic && contextFile.title !== undefined)
    return { changed: false, contextFile };
  const normalized = normalizeSessionTitle(title);
  if (!normalized) throw new InvalidSessionTitleError();
  if (normalized === contextFile.title) return { changed: false, contextFile };
  if (!hasWriterLock)
    throw new Error("Renaming a session requires its writer lock.");
  const next = { ...contextFile, title: normalized };
  saveContextFile(contextPath(filePath), next);
  return { changed: true, contextFile: next };
}

export function saveSessionInitialExtensionIds(
  filePath: string,
  contextFile: SessionContextFile,
  hasWriterLock: boolean,
  itemCount: number,
  ids: readonly string[],
): SessionContextFile {
  if (!hasWriterLock || itemCount)
    throw new Error(
      "Initial extensions require an empty session with its writer lock.",
    );
  const current = contextFile.initialExtensionIds;
  if (
    current?.length === ids.length &&
    current.every((id, index) => id === ids[index])
  )
    return contextFile;
  const next = { ...contextFile, initialExtensionIds: [...ids] };
  saveContextFile(contextPath(filePath), next);
  return next;
}

export function buildWorktreeDirHistory(
  contextFile: SessionContextFile,
  current: string | undefined,
): ReadonlySet<string> {
  const history = new Set<string>();
  for (const dir of contextFile.authorizedWorktreeDirs ?? []) {
    if (isValidWorktreeDir(dir)) history.add(dir);
  }
  if (current) history.add(current);
  return history;
}

export function scanDefaultTitle(
  items: readonly ResponseItem[],
  itemSources: readonly (string | undefined)[],
  startIndex: number,
  extractTitle: (content: unknown) => string | undefined,
): { title: string | undefined; nextIndex: number } {
  let index = startIndex;
  while (index < items.length) {
    const item = items[index]!;
    index++;
    if (
      "role" in item &&
      item.role === "user" &&
      itemSources[index - 1] !== "internal"
    ) {
      const title = extractTitle(item.content);
      if (title) return { title, nextIndex: index };
    }
  }
  return { title: undefined, nextIndex: index };
}
