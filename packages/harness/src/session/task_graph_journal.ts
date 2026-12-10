import { isDeepStrictEqual } from "node:util";
import { taskGraphDefaults } from "@axiom/settings";
import type {
  TaskBlocker,
  TaskGraphSnapshot,
  TaskMessage,
  TaskNode,
} from "../tasks/task_graph.ts";
import type {
  SessionTaskGraphRecord,
  SessionTaskGraphStateRecord,
  TaskGraphTaskStateChange,
} from "./session_records.ts";

const graphStatuses = new Set([
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);
const taskStatuses = new Set([
  "blocked",
  "ready",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
const textFields = [
  "result",
  "error",
  "sessionPath",
  "retryId",
  "previousError",
  "startedAt",
  "finishedAt",
] as const;

const taskStateFields = new Set([
  "id",
  "status",
  "evidence",
  "resultTruncated",
  "messages",
  "blocker",
  ...textFields,
]);
const graphStateFields = new Set([
  "type",
  "ts",
  "id",
  "revision",
  "status",
  "retryCallId",
  "tasks",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validOptionalCallId(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length > 0);
}

function isTaskBlocker(value: unknown): value is TaskBlocker {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    taskGraphDefaults.graphIdPattern.test(value.id) &&
    typeof value.question === "string" &&
    value.question.trim().length > 0 &&
    value.question.length <= taskGraphDefaults.maxBlockerQuestionChars &&
    (value.retryId === undefined ||
      (typeof value.retryId === "string" &&
        taskGraphDefaults.graphIdPattern.test(value.retryId))) &&
    validOptionalCallId(value.replyMessageId)
  );
}

function isTaskMessageList(value: unknown): value is TaskMessage[] {
  return (
    Array.isArray(value) &&
    value.every(
      (message: unknown) =>
        isObject(message) &&
        typeof message.id === "string" &&
        message.id.length > 0 &&
        typeof message.callId === "string" &&
        message.callId.length > 0 &&
        (message.replyTo === undefined || isTaskBlocker(message.replyTo)) &&
        (message.preview === undefined ||
          (typeof message.preview === "string" &&
            message.preview.length <=
              taskGraphDefaults.maxMessagePreviewChars)) &&
        (message.retryId === undefined ||
          (typeof message.retryId === "string" &&
            taskGraphDefaults.graphIdPattern.test(message.retryId))) &&
        (message.status === "queued" ||
          message.status === "delivered" ||
          message.status === "undelivered" ||
          message.status === "unconfirmed"),
    ) &&
    new Set(value.map((message: TaskMessage) => message.id)).size ===
      value.length
  );
}

function isEvidence(value: unknown): boolean {
  return (
    isObject(value) &&
    Array.isArray(value.artifacts) &&
    value.artifacts.every(
      (artifact: unknown) =>
        isObject(artifact) &&
        typeof artifact.path === "string" &&
        typeof artifact.revision === "string",
    ) &&
    Array.isArray(value.checks) &&
    value.checks.every(
      (check: unknown) =>
        isObject(check) &&
        typeof check.command === "string" &&
        typeof check.cwd === "string" &&
        typeof check.callId === "string" &&
        (check.revision === undefined ||
          (typeof check.revision === "string" &&
            /^[a-f0-9]{64}$/.test(check.revision))) &&
        check.exitCode === 0,
    )
  );
}

function isTaskStateChange(value: unknown): value is TaskGraphTaskStateChange {
  if (!isObject(value) || typeof value.id !== "string") return false;
  const keys = Object.keys(value);
  return (
    keys.length > 1 &&
    keys.every((key) => taskStateFields.has(key)) &&
    (value.status === undefined ||
      (typeof value.status === "string" && taskStatuses.has(value.status))) &&
    textFields.every((field) => {
      const text = value[field];
      return text === undefined || text === null || typeof text === "string";
    }) &&
    (typeof value.retryId !== "string" ||
      taskGraphDefaults.graphIdPattern.test(value.retryId)) &&
    (value.resultTruncated === undefined ||
      value.resultTruncated === null ||
      typeof value.resultTruncated === "boolean") &&
    (value.messages === undefined || isTaskMessageList(value.messages)) &&
    (value.blocker === undefined || isTaskBlocker(value.blocker)) &&
    (value.evidence === undefined ||
      value.evidence === null ||
      isEvidence(value.evidence))
  );
}

function applyTaskState(
  task: TaskNode,
  change: TaskGraphTaskStateChange,
): TaskNode {
  const next = { ...task };
  if (change.status !== undefined) next.status = change.status;
  for (const field of textFields) {
    const value = change[field];
    if (value === null) delete next[field];
    else if (value !== undefined) next[field] = value;
  }
  if (change.resultTruncated === null) delete next.resultTruncated;
  else if (change.resultTruncated !== undefined)
    next.resultTruncated = change.resultTruncated;
  if (change.evidence === null) delete next.evidence;
  else if (change.evidence !== undefined) next.evidence = change.evidence;
  if (change.blocker !== undefined) next.blocker = change.blocker;
  if (change.messages?.length) {
    const messages = new Map(
      task.messages?.map((message) => [message.id, message]),
    );
    for (const message of change.messages) messages.set(message.id, message);
    next.messages = [...messages.values()];
  }
  return next;
}

function applyGraphState(
  previous: TaskGraphSnapshot,
  record: SessionTaskGraphStateRecord,
): TaskGraphSnapshot | undefined {
  if (
    typeof record.ts !== "string" ||
    !graphStatuses.has(record.status) ||
    !validOptionalCallId(record.retryCallId) ||
    !Array.isArray(record.tasks) ||
    !Object.keys(record).every((key) => graphStateFields.has(key))
  )
    return;
  const changes = new Map<string, TaskGraphTaskStateChange>();
  for (const change of record.tasks) {
    if (!isTaskStateChange(change) || changes.has(change.id)) return;
    changes.set(change.id, change);
  }
  const tasks =
    changes.size === 0
      ? previous.tasks
      : previous.tasks.map((task) => {
          const change = changes.get(task.id);
          if (!change) return task;
          changes.delete(task.id);
          return applyTaskState(task, change);
        });
  if (changes.size > 0) return;
  return {
    ...previous,
    ...(record.retryCallId ? { retryCallId: record.retryCallId } : {}),
    revision: record.revision,
    status: record.status,
    tasks,
  };
}

/** Replay one graph record without changing any prior state if its validation fails. */
export function replayTaskGraphRecord(
  graphs: Map<string, TaskGraphSnapshot>,
  record: SessionTaskGraphRecord | SessionTaskGraphStateRecord,
  userPromptCount: number,
): boolean {
  const graph = record.type === "task_graph" ? record.graph : record;
  if (
    typeof graph?.id !== "string" ||
    !taskGraphDefaults.graphIdPattern.test(graph.id)
  )
    return false;
  const previous = graphs.get(graph.id);
  if (
    !Number.isSafeInteger(graph.revision) ||
    graph.revision !== (previous?.revision ?? 0) + 1
  )
    return false;

  if (record.type === "task_graph_state") {
    const next = previous && applyGraphState(previous, record);
    if (!next) return false;
    graphs.set(next.id, next);
  } else {
    const snapshot = record.graph;
    if (
      typeof snapshot.callId !== "string" ||
      !snapshot.callId ||
      !validOptionalCallId(snapshot.retryCallId) ||
      !graphStatuses.has(snapshot.status) ||
      !Number.isSafeInteger(snapshot.promptNumber) ||
      snapshot.promptNumber < 0 ||
      snapshot.promptNumber > userPromptCount ||
      !Array.isArray(snapshot.tasks) ||
      !snapshot.tasks.every(
        (task) =>
          typeof task?.id === "string" &&
          (task.resultTruncated === undefined ||
            typeof task.resultTruncated === "boolean") &&
          (task.startedAt === undefined ||
            typeof task.startedAt === "string") &&
          (task.finishedAt === undefined ||
            typeof task.finishedAt === "string") &&
          (task.messages === undefined || isTaskMessageList(task.messages)) &&
          (task.blocker === undefined || isTaskBlocker(task.blocker)) &&
          (task.retryId === undefined ||
            (typeof task.retryId === "string" &&
              taskGraphDefaults.graphIdPattern.test(task.retryId))),
      ) ||
      new Set(snapshot.tasks.map((task) => task.id)).size !==
        snapshot.tasks.length
    )
      return false;
    graphs.set(snapshot.id, {
      ...snapshot,
      definitionRevision: snapshot.revision,
    });
  }
  return true;
}

/** State appends inherit metadata and definitions from the preceding revision. */
export function createTaskGraphState(
  previous: TaskGraphSnapshot,
  graph: TaskGraphSnapshot,
  ts: string,
): { record: SessionTaskGraphStateRecord; graph: TaskGraphSnapshot } {
  if (
    graph.definitionRevision !== previous.definitionRevision ||
    graph.callId !== previous.callId ||
    graph.createdAt !== previous.createdAt ||
    graph.promptNumber !== previous.promptNumber ||
    graph.persistenceError !== previous.persistenceError ||
    graph.tasks.length !== previous.tasks.length
  )
    throw new Error("Task graph state requires the previous graph definition.");

  const record: SessionTaskGraphStateRecord = {
    type: "task_graph_state",
    ts,
    id: graph.id,
    revision: graph.revision,
    status: graph.status,
    ...(graph.retryCallId !== previous.retryCallId
      ? { retryCallId: graph.retryCallId }
      : {}),
    tasks: [],
  };
  for (const [index, task] of graph.tasks.entries()) {
    const prior = previous.tasks[index]!;
    if (task.id !== prior.id)
      throw new Error(
        "Task graph state requires the previous graph definition.",
      );
    const change: TaskGraphTaskStateChange = { id: task.id };
    if (task.status !== prior.status) change.status = task.status;
    for (const field of textFields) {
      if (task[field] !== prior[field]) change[field] = task[field] ?? null;
    }
    if (task.resultTruncated !== prior.resultTruncated)
      change.resultTruncated = task.resultTruncated ?? null;
    if (!isDeepStrictEqual(task.evidence, prior.evidence))
      change.evidence =
        task.evidence === undefined ? null : structuredClone(task.evidence);
    if (task.blocker && !isDeepStrictEqual(task.blocker, prior.blocker))
      change.blocker = structuredClone(task.blocker);
    if (task.messages) {
      const previousMessages = new Map(
        prior.messages?.map((message) => [message.id, message]),
      );
      const changed = task.messages.filter(
        (message) =>
          !isDeepStrictEqual(previousMessages.get(message.id), message),
      );
      if (changed.length) change.messages = structuredClone(changed);
    }
    if (Object.keys(change).length > 1) record.tasks.push(change);
  }
  const next = applyGraphState(previous, record);
  if (!next) throw new Error("Invalid task graph state.");
  return { record, graph: next };
}
