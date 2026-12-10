import { randomBytes } from "node:crypto";
import { taskGraphDefaults } from "@axiom/settings";
import { resolveSafePath, type FileScope } from "../tools/files/fs_utils.ts";
import {
  errorMessage,
  hasStarted,
  isTerminalTaskState,
  validateTaskGraph,
  type TaskDefinition,
  type TaskGraphSnapshot,
  type TaskGraphStore,
  type TaskMessage,
  type TaskNode,
  type TaskOutcome,
  type TaskState,
  type TaskWaitMode,
} from "./task_graph_types.ts";

export function settleGraphTasks(graph: TaskGraphSnapshot): void {
  if (graph.status !== "running") return;
  const byId = new Map(graph.tasks.map((task) => [task.id, task]));
  let changed: boolean;
  do {
    changed = false;
    for (const [index, task] of graph.tasks.entries()) {
      if (task.status !== "blocked") continue;
      const deps = task.dependsOn.map((id) => byId.get(id)!);
      let status: TaskState;
      if (
        deps.some(
          (dep) => dep.status === "failed" || dep.status === "cancelled",
        )
      )
        status = "cancelled";
      else if (deps.every((dep) => dep.status === "completed"))
        status = "ready";
      else continue;
      const updated = { ...task, status };
      graph.tasks[index] = updated;
      byId.set(task.id, updated);
      changed = true;
    }
  } while (changed);
  if (graph.tasks.every((task) => isTerminalTaskState(task.status))) {
    graph.status = graph.tasks.every((task) => task.status === "completed")
      ? "completed"
      : "failed";
  }
}

export function buildSubmittedGraph(
  value: unknown,
  callId: string,
  scope: FileScope,
  promptNumber: number,
): TaskGraphSnapshot {
  const tasks = validateTaskGraph(value, scope);
  return {
    id: randomBytes(taskGraphDefaults.graphIdBytes).toString("hex"),
    callId,
    revision: 1,
    definitionRevision: 1,
    promptNumber,
    createdAt: new Date().toISOString(),
    status: "running",
    tasks: tasks.map((task) => ({
      ...task,
      status: task.dependsOn.length ? "blocked" : "ready",
    })),
  };
}

export function buildRevisedGraph(
  graph: TaskGraphSnapshot,
  value: unknown,
  expectedRevision: number,
  scope: FileScope,
): TaskGraphSnapshot {
  if (graph.status !== "running")
    throw new Error("Only a running graph can be revised.");
  // Every revision since the latest full snapshot shares the same definitions.
  if (
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < graph.definitionRevision ||
    expectedRevision > graph.revision
  )
    throw new Error(
      `STALE_GRAPH: current definitionRevision is ${graph.definitionRevision}. Read get_graph before replanning.`,
    );
  const previous = new Map(graph.tasks.map((task) => [task.id, task]));
  const definitions = validateTaskGraph(value, scope, previous);
  const byId = new Map(definitions.map((task) => [task.id, task]));
  const started = graph.tasks.filter(hasStarted);
  for (const task of started) {
    const updated = byId.get(task.id);
    const keys = [
      ...Object.keys(updated ?? {}),
      "artifactInputs",
      "requiredArtifacts",
      "requiredChecks",
    ] as Array<keyof TaskDefinition>;
    if (
      !updated ||
      keys.some(
        (key) => JSON.stringify(updated[key]) !== JSON.stringify(task[key]),
      )
    ) {
      throw new Error(`Cannot remove or change started task ${task.id}.`);
    }
  }
  const tasks = definitions.map((definition) => {
    const existing = previous.get(definition.id);
    return existing && hasStarted(existing)
      ? existing
      : {
          ...definition,
          ...(existing?.retryId ? { retryId: existing.retryId } : {}),
          status: definition.dependsOn.length
            ? ("blocked" as const)
            : ("ready" as const),
        };
  });
  const revised: TaskGraphSnapshot = { ...graph, tasks };
  settleGraphTasks(revised);
  return revised;
}

export function buildRetriedGraph(
  graph: TaskGraphSnapshot,
  callId?: string,
): TaskGraphSnapshot {
  const retryId = randomBytes(taskGraphDefaults.graphIdBytes).toString("hex");
  return {
    ...graph,
    status: "running",
    ...(callId ? { retryCallId: callId } : {}),
    tasks: graph.tasks.map((task) =>
      task.status === "completed"
        ? task
        : {
            ...task,
            status: "blocked",
            retryId,
            previousError:
              task.status === "failed"
                ? task.error || "The previous attempt failed."
                : task.previousError,
            error: undefined,
            result: undefined,
            resultTruncated: undefined,
            evidence: undefined,
            sessionPath: undefined,
            startedAt: undefined,
            finishedAt: undefined,
          },
    ),
  };
}

export function assertResumableWriteScopes(
  graph: TaskGraphSnapshot,
  scope: FileScope,
): void {
  for (const task of graph.tasks) {
    if (task.status !== "ready" && task.status !== "blocked") continue;
    for (const target of task.writeScope) {
      try {
        resolveSafePath(scope, target);
      } catch (error) {
        throw new Error(
          `Reconnect the directory for '${target}' with /connect before resuming this graph.`,
          { cause: error },
        );
      }
    }
  }
}

export async function raceTaskWithCancelGrace(
  execute: Promise<TaskOutcome>,
  signal: AbortSignal,
  cancelGraceMs: number,
): Promise<
  | { timedOut: true }
  | { timedOut: false; ok: true; outcome: TaskOutcome }
  | { timedOut: false; ok: false; error: string }
> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const cancelTimeout = new Promise<{ timedOut: true }>((resolve) => {
    const arm = () => {
      if (timer) return;
      timer = setTimeout(() => resolve({ timedOut: true }), cancelGraceMs);
      timer.unref?.();
    };
    if (signal.aborted) arm();
    else {
      onAbort = arm;
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([
      execute.then(
        (outcome) => ({
          timedOut: false as const,
          ok: true as const,
          outcome,
        }),
        (error) => ({
          timedOut: false as const,
          ok: false as const,
          error: errorMessage(error),
        }),
      ),
      cancelTimeout,
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function recoverTaskMessages(
  store: TaskGraphStore,
  graphId: string,
  task: TaskNode,
  afterRestart = false,
): TaskNode {
  if (!task.messages?.length) return task;
  const receipts = new Map<
    string | undefined,
    ReadonlySet<string> | undefined
  >();
  let changed = false;
  const messages = task.messages.map((message): TaskMessage => {
    if (
      message.status !== "unconfirmed" &&
      !(afterRestart && message.status === "queued")
    )
      return message;
    const { retryId } = message;
    if (!receipts.has(retryId))
      receipts.set(
        retryId,
        store.getDeliveredTaskMessageIds?.(graphId, {
          id: task.id,
          retryId,
        }),
      );
    const delivered = receipts.get(retryId);
    const status =
      delivered === undefined
        ? "unconfirmed"
        : delivered.has(message.id)
          ? "delivered"
          : "undelivered";
    if (status === message.status) return message;
    changed = true;
    return { ...message, status };
  });
  return changed ? { ...task, messages } : task;
}

export function validateWaitRequest(
  graph: TaskGraphSnapshot,
  id: string,
  taskIds: readonly string[] | undefined,
  waitFor: TaskWaitMode,
  signal?: AbortSignal,
): Error | undefined {
  if (waitFor === "any" && taskIds === undefined)
    return new Error('waitFor "any" requires taskIds.');
  if (taskIds) {
    if (!taskIds.length || new Set(taskIds).size !== taskIds.length)
      return new Error("Provide at least one task ID without duplicates.");
    const unknown = taskIds.filter(
      (taskId) => !graph.tasks.some((task) => task.id === taskId),
    );
    if (unknown.length)
      return new Error(
        `Unknown task IDs in graph ${id}: ${unknown.join(", ")}.`,
      );
  }
  if (signal?.aborted)
    return signal.reason instanceof Error
      ? signal.reason
      : new Error(String(signal.reason ?? "Wait cancelled."));
}

export function buildTaskMessage(
  messageId: string,
  callId: string,
  text: string,
  retryId?: string,
): TaskMessage {
  const preview = text.trim().replace(/\s+/g, " ");
  const maxPreview = taskGraphDefaults.maxMessagePreviewChars;
  return {
    id: messageId,
    callId,
    ...(retryId ? { retryId } : {}),
    preview:
      preview.length <= maxPreview
        ? preview
        : `${preview.slice(0, maxPreview - 1).replace(/[\ud800-\udbff]$/, "")}…`,
    status: "queued",
  };
}
