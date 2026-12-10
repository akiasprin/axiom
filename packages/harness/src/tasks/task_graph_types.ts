import { taskGraphDefaults, toolDefaults } from "@axiom/settings";
import type { MessageMailbox } from "../agent/message_mailbox.ts";
import {
  isAncestor,
  resolveSafePath,
  type FileScope,
} from "../tools/files/fs_utils.ts";
import type { TaskRuntimeEvent } from "./task_graph_metrics.ts";

export type TaskState =
  "blocked" | "ready" | "running" | "completed" | "failed" | "cancelled";
export type TaskWaitMode = "all" | "any";

export interface TaskCheck {
  command: string;
  cwd?: string;
  inputs?: string[];
}

export interface TaskAcceptanceEvidence {
  artifacts: Array<{ path: string; revision: string }>;
  checks: Array<{
    command: string;
    cwd: string;
    callId: string;
    exitCode: 0;
    revision?: string;
  }>;
}

export interface TaskArtifactInput {
  graphId: string;
  taskId: string;
  path: string;
  revision: string;
}

export interface TaskDefinition {
  id: string;
  goal: string;
  dependsOn: string[];
  inputs: string[];
  deliverable: string;
  writeScope: string[];
  acceptance: string[];
  verification: string[];
  artifactInputs?: TaskArtifactInput[];
  requiredArtifacts?: string[];
  requiredChecks?: TaskCheck[];
}

export interface TaskNode extends TaskDefinition {
  status: TaskState;
  /** Identifies the retry that queued this task and its separate child transcript. */
  retryId?: string;
  previousError?: string;
  evidence?: TaskAcceptanceEvidence;
  result?: string;
  /** The stored result omits the end of the child's answer. Absent on older graphs. */
  resultTruncated?: boolean;
  error?: string;
  sessionPath?: string;
  /** ISO time the current attempt started running. Display only. */
  startedAt?: string;
  /** ISO time the current attempt settled. Display only. */
  finishedAt?: string;
  messages?: TaskMessage[];
  blocker?: TaskBlocker;
}

export interface TaskBlocker {
  id: string;
  question: string;
  retryId?: string;
  replyMessageId?: string;
}

export interface TaskBlockerNotice {
  graphId: string;
  taskId: string;
  blockerId: string;
  question: string;
  retryId?: string;
}

export type ReportTaskBlocker = (
  question: string,
) => Promise<{ blockerId: string; messageId: string }>;

export interface TaskMessage {
  id: string;
  callId: string;
  retryId?: string;
  /** Keep the question with its reply even when the next blocker replaces it. */
  replyTo?: Pick<TaskBlocker, "id" | "question">;
  preview?: string;
  status: "queued" | "delivered" | "undelivered" | "unconfirmed";
}

export interface TaskGraphSnapshot {
  id: string;
  callId: string;
  /** The latest applied retry tool call, used to recover an interrupted result. */
  retryCallId?: string;
  /** Increments for each persisted graph update. */
  revision: number;
  /** The journal revision of the latest task definition snapshot. */
  definitionRevision: number;
  promptNumber: number;
  createdAt: string;
  status: "running" | "paused" | "completed" | "failed" | "cancelled";
  /** A runtime failure that could not be added to the session journal. */
  persistenceError?: string;
  tasks: TaskNode[];
}

export interface TaskOutcome {
  result: string;
  sessionPath?: string;
  evidence?: TaskAcceptanceEvidence;
}

export interface TaskVerification {
  checks: Array<{
    index: number;
    status: "reused" | "rerun" | "failed" | "deferred";
    callId?: string;
    error?: string;
  }>;
  artifacts: Array<{ path: string; revision: string; changed: boolean }>;
}

export type TaskVerifier = (
  graph: TaskGraphSnapshot,
  task: TaskNode,
  turn: number,
  signal: AbortSignal | undefined,
  reserveWriteScope: () => boolean,
) => Promise<{
  verification: TaskVerification;
  checks: TaskAcceptanceEvidence["checks"];
}>;

export interface TaskGraphStore {
  getTaskGraphs(): TaskGraphSnapshot[];
  /** An unreadable journal returns undefined so delivery can be checked again later. */
  getDeliveredTaskMessageIds?(
    graphId: string,
    task: Pick<TaskNode, "id" | "retryId">,
  ): ReadonlySet<string> | undefined;
  getUserPromptCount(): number;
  /** State-only updates retain the existing task definitions and order. */
  appendTaskGraph(graph: TaskGraphSnapshot, mode?: "snapshot" | "state"): void;
}

export type GraphWaiter = {
  taskIds?: readonly string[];
  waitFor: TaskWaitMode;
  seenBlockerIds?: ReadonlySet<string>;
  finish: (graph: TaskGraphSnapshot, blockers?: TaskBlockerNotice[]) => void;
};

export type GraphWaitOptions = {
  measureParentWait?: boolean;
  waitFor?: TaskWaitMode;
  returnOnBlocker?: boolean;
  seenBlockerIds?: readonly string[];
};

export type TaskWorker = {
  controller: AbortController;
  writeScope: readonly string[];
  mailbox: MessageMailbox;
  delivered: Set<string>;
  resolveBlockerReply?: (messageId: string) => void;
};

export type RunTask = (
  graph: TaskGraphSnapshot,
  task: TaskNode,
  signal: AbortSignal,
  report: (event: TaskRuntimeEvent) => void,
  mailbox: MessageMailbox,
  reportBlocker: ReportTaskBlocker,
) => Promise<TaskOutcome>;

export function validateText(
  value: unknown,
  field: string,
  max: number = taskGraphDefaults.maxTaskTextChars,
): asserts value is string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    /[\x00-\x08\x0b-\x1f\x7f]/.test(value)
  ) {
    throw new Error(`Invalid ${field}.`);
  }
}

export function validateStrings(
  value: unknown,
  field: string,
  {
    minItems,
    maxItems = Infinity,
    maxItemChars = taskGraphDefaults.maxListItemChars,
    maxTotalChars,
  }: {
    minItems: number;
    maxItems?: number;
    maxItemChars?: number;
    maxTotalChars?: number;
  },
): asserts value is string[] {
  if (
    !Array.isArray(value) ||
    value.length < minItems ||
    value.length > maxItems
  )
    throw new Error(`Invalid ${field}.`);
  let totalChars = 0;
  for (const [index, item] of value.entries()) {
    validateText(item, `${field}[${index}]`, maxItemChars);
    totalChars += item.length;
  }
  if (maxTotalChars !== undefined && totalChars > maxTotalChars) {
    throw new Error(
      `${field} allows at most ${maxTotalChars} characters total; received ${totalChars}.`,
    );
  }
}

/** Normalize paths and reject cycles and concurrent writers before starting any agent. */
export function validateTaskGraph(
  value: unknown,
  scope: FileScope,
  previous?: ReadonlyMap<string, TaskNode>,
): TaskDefinition[] {
  const { minItems, maxItems } = taskGraphDefaults.tasks;
  if (
    !Array.isArray(value) ||
    value.length < minItems ||
    value.length > maxItems
  ) {
    throw new Error(`A graph needs ${minItems} to ${maxItems} tasks.`);
  }
  const ids = new Set<string>();
  const tasks: TaskDefinition[] = value.map((candidate: unknown) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate))
      throw new Error("Invalid task.");
    const task = candidate as Record<string, unknown>;
    if (
      typeof task.id !== "string" ||
      !taskGraphDefaults.taskIdPattern.test(task.id) ||
      ids.has(task.id)
    ) {
      throw new Error(`Invalid or duplicate task id: ${String(task.id)}.`);
    }
    ids.add(task.id);
    validateText(task.goal, `${task.id}.goal`);
    validateText(
      task.deliverable,
      `${task.id}.deliverable`,
      taskGraphDefaults.maxDeliverableChars,
    );
    const dependsOn = Object.hasOwn(task, "dependsOn")
      ? task.dependsOn
      : (previous?.get(task.id)?.dependsOn ?? []);
    validateStrings(
      dependsOn,
      `${task.id}.dependsOn`,
      taskGraphDefaults.dependsOn,
    );
    validateStrings(task.inputs, `${task.id}.inputs`, taskGraphDefaults.inputs);
    validateStrings(task.writeScope, `${task.id}.writeScope`, { minItems: 0 });
    validateStrings(
      task.acceptance,
      `${task.id}.acceptance`,
      taskGraphDefaults.acceptance,
    );
    validateStrings(
      task.verification,
      `${task.id}.verification`,
      taskGraphDefaults.verification,
    );
    const paths = task.writeScope.map(
      (file) => resolveSafePath(scope, file).canonicalPath,
    );
    if (new Set(paths).size !== paths.length)
      throw new Error(`Duplicate write path in ${task.id}.`);
    if (new Set(dependsOn).size !== dependsOn.length)
      throw new Error(`Duplicate dependency in ${task.id}.`);
    const definition: TaskDefinition = {
      id: task.id,
      goal: task.goal,
      deliverable: task.deliverable,
      dependsOn: [...dependsOn],
      inputs: [...task.inputs],
      writeScope: paths,
      acceptance: [...task.acceptance],
      verification: [...task.verification],
    };
    if (task.artifactInputs !== undefined) {
      const field = `${task.id}.artifactInputs`;
      if (
        !Array.isArray(task.artifactInputs) ||
        task.artifactInputs.length > taskGraphDefaults.artifactInputs.maxItems
      )
        throw new Error(`Invalid ${field}.`);
      const seen = new Set<string>();
      definition.artifactInputs = task.artifactInputs.map((item: unknown) => {
        if (!item || typeof item !== "object" || Array.isArray(item))
          throw new Error(`Invalid ${field}.`);
        const { graphId, taskId, path, revision } = item as Record<
          string,
          unknown
        >;
        if (
          typeof graphId !== "string" ||
          !taskGraphDefaults.graphIdPattern.test(graphId) ||
          typeof taskId !== "string" ||
          !taskGraphDefaults.taskIdPattern.test(taskId) ||
          typeof revision !== "string" ||
          !taskGraphDefaults.artifactRevisionPattern.test(revision)
        )
          throw new Error(`Invalid ${field}.`);
        validateText(
          path,
          `${field}.path`,
          taskGraphDefaults.artifactInputPathChars,
        );
        const { absPath, canonicalPath } = resolveSafePath(scope, path);
        if (seen.has(canonicalPath))
          throw new Error(`Duplicate artifact input '${path}' in ${task.id}.`);
        seen.add(canonicalPath);
        return { graphId, taskId, path: absPath, revision };
      });
    }
    if (task.requiredArtifacts !== undefined) {
      const field = `${task.id}.requiredArtifacts`;
      validateStrings(
        task.requiredArtifacts,
        field,
        taskGraphDefaults.requiredArtifacts,
      );
      const seen = new Set<string>();
      definition.requiredArtifacts = task.requiredArtifacts.map((file) => {
        const { absPath, canonicalPath } = resolveSafePath(scope, file);
        if (!paths.some((allowed) => isAncestor(allowed, canonicalPath))) {
          throw new Error(
            `Required artifact '${file}' is outside ${task.id}'s write scope.`,
          );
        }
        if (seen.has(canonicalPath))
          throw new Error(
            `Duplicate required artifact '${file}' in ${task.id}.`,
          );
        seen.add(canonicalPath);
        return absPath;
      });
    }
    if (task.requiredChecks !== undefined) {
      const field = `${task.id}.requiredChecks`;
      if (
        !Array.isArray(task.requiredChecks) ||
        task.requiredChecks.length > taskGraphDefaults.requiredChecks.maxItems
      ) {
        throw new Error(`Invalid ${field}.`);
      }
      const seen = new Set<string>();
      definition.requiredChecks = task.requiredChecks.map((item: unknown) => {
        if (
          !item ||
          typeof item !== "object" ||
          Array.isArray(item) ||
          Object.keys(item).some(
            (key) => !["command", "cwd", "inputs"].includes(key),
          )
        )
          throw new Error(`Invalid ${field}.`);
        const { command, cwd, inputs } = item as Record<string, unknown>;
        validateText(
          command,
          `${field}.command`,
          taskGraphDefaults.maxCheckCommandChars,
        );
        if (cwd !== undefined)
          validateText(cwd, `${field}.cwd`, taskGraphDefaults.maxListItemChars);
        const resolvedCwd = resolveSafePath(
          scope,
          cwd ?? scope.connectedDirs[0]!,
        ).canonicalPath;
        const key = JSON.stringify([command, resolvedCwd]);
        if (seen.has(key))
          throw new Error(`Duplicate required check in ${task.id}.`);
        seen.add(key);
        if (inputs === undefined) return { command, cwd: resolvedCwd };
        validateStrings(
          inputs,
          `${field}.inputs`,
          taskGraphDefaults.checkInputs,
        );
        return {
          command,
          cwd: resolvedCwd,
          inputs: [
            ...new Set(
              inputs.map((file) => resolveSafePath(scope, file).absPath),
            ),
          ],
        };
      });
    }
    return definition;
  });
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ancestors = new Map<string, Set<string>>();
  const visit = (id: string): Set<string> => {
    if (visiting.has(id)) throw new Error("Task graph contains a cycle.");
    if (visited.has(id)) return ancestors.get(id)!;
    visiting.add(id);
    const result = new Set<string>();
    for (const dep of byId.get(id)!.dependsOn) {
      if (!byId.has(dep))
        throw new Error(`Unknown dependency ${dep} in ${id}.`);
      result.add(dep);
      for (const parent of visit(dep)) result.add(parent);
    }
    visiting.delete(id);
    visited.add(id);
    ancestors.set(id, result);
    return result;
  };
  for (const task of tasks) visit(task.id);
  for (let i = 0; i < tasks.length; i++)
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i]!,
        b = tasks[j]!;
      if (ancestors.get(a.id)!.has(b.id) || ancestors.get(b.id)!.has(a.id))
        continue;
      if (
        a.writeScope.some((left) =>
          b.writeScope.some(
            (right) => isAncestor(left, right) || isAncestor(right, left),
          ),
        )
      ) {
        throw new Error(
          `Parallel tasks ${a.id} and ${b.id} have overlapping write scopes; add a dependency or separate their paths.`,
        );
      }
    }
  return tasks;
}

export function isTerminalTaskState(state: TaskState): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

export function hasStarted(task: TaskNode): boolean {
  return (
    task.status === "running" ||
    task.status === "completed" ||
    task.status === "failed" ||
    task.previousError !== undefined
  );
}

export function waitingBlocker(task: TaskNode): TaskBlocker | undefined {
  const blocker = task.blocker;
  if (
    task.status === "running" &&
    blocker &&
    blocker.retryId === task.retryId &&
    !blocker.replyMessageId
  )
    return blocker;
}

export function settleTaskMessages(
  task: TaskNode,
  delivered: ReadonlySet<string>,
): TaskNode {
  if (!task.messages?.some((message) => message.status === "queued"))
    return task;
  return {
    ...task,
    messages: task.messages.map((message) =>
      message.status === "queued"
        ? {
            ...message,
            status: delivered.has(message.id) ? "delivered" : "undelivered",
          }
        : message,
    ),
  };
}

export function graphIsActive(graph: TaskGraphSnapshot): boolean {
  return (
    graph.status === "running" ||
    graph.tasks.some((task) => task.status === "running")
  );
}

export function waitCanReturn(
  graph: TaskGraphSnapshot,
  taskIds: readonly string[] | undefined,
  waitFor: TaskWaitMode,
): boolean {
  if (!graphIsActive(graph)) return true;
  if (!taskIds) return false;
  const selected = graph.tasks.filter((task) => taskIds.includes(task.id));
  if (selected.length < taskIds.length) return true;
  return waitFor === "any"
    ? selected.some((task) => isTerminalTaskState(task.status))
    : selected.every((task) => isTerminalTaskState(task.status));
}

export function withTask(
  graph: TaskGraphSnapshot,
  updated: TaskNode,
): TaskGraphSnapshot {
  return {
    ...graph,
    tasks: graph.tasks.map((task) => (task.id === updated.id ? updated : task)),
  };
}

export function readyTasksByChainLength(
  tasks: readonly TaskNode[],
): TaskNode[] {
  const ready = tasks.filter((task) => task.status === "ready");
  if (ready.length < 2) return ready;

  const pending = new Map(
    tasks
      .filter((task) => task.status === "ready" || task.status === "blocked")
      .map((task) => [
        task.id,
        { task, remainingDependents: 0, chainLength: 1 },
      ]),
  );
  for (const { task } of pending.values()) {
    for (const dependency of task.dependsOn) {
      const parent = pending.get(dependency);
      if (parent) parent.remainingDependents++;
    }
  }

  // Walk in reverse topological order so each task sees its longest downstream chain.
  const leaves = [...pending.values()].filter(
    (node) => node.remainingDependents === 0,
  );
  while (leaves.length) {
    const { task, chainLength } = leaves.pop()!;
    for (const dependency of task.dependsOn) {
      const parent = pending.get(dependency);
      if (!parent) continue;
      parent.chainLength = Math.max(parent.chainLength, chainLength + 1);
      parent.remainingDependents--;
      if (parent.remainingDependents === 0) leaves.push(parent);
    }
  }
  return ready.sort(
    (a, b) => pending.get(b.id)!.chainLength - pending.get(a.id)!.chainLength,
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function assertSlotLimit(slots: number): void {
  const { minSlots, maxSlots } = taskGraphDefaults;
  if (!Number.isSafeInteger(slots) || slots < minSlots || slots > maxSlots)
    throw new Error(
      `Subagent slots must be an integer from ${minSlots} to ${maxSlots}.`,
    );
}
