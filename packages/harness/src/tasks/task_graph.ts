import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { agentDefaults, taskGraphDefaults } from "@axiom/settings";
import { MessageMailbox } from "../agent/message_mailbox.ts";
import {
  isAncestor,
  resolveSafePath,
  type FileScope,
} from "../tools/files/fs_utils.ts";
import {
  artifactFileStillMatches,
  type ArtifactFileState,
} from "./task_acceptance.ts";
import { taskLiveActivityLimit, type TaskLiveInfo } from "./task_activity.ts";
import {
  TaskGraphMetricsTracker,
  type TaskGraphMetrics,
  type TaskQueueWait,
  type TaskRuntimeEvent,
} from "./task_graph_metrics.ts";
import {
  assertSlotLimit,
  errorMessage,
  graphIsActive,
  isTerminalTaskState,
  readyTasksByChainLength,
  settleTaskMessages,
  validateText,
  waitCanReturn,
  waitingBlocker,
  withTask,
  type GraphWaitOptions,
  type GraphWaiter,
  type RunTask,
  type TaskBlocker,
  type TaskBlockerNotice,
  type TaskGraphSnapshot,
  type TaskGraphStore,
  type TaskMessage,
  type TaskNode,
  type TaskOutcome,
  type TaskVerification,
  type TaskVerifier,
  type TaskWorker,
} from "./task_graph_types.ts";
import {
  buildCompletedTask,
  verifyArtifactInputs,
  verifyUpstreamArtifacts,
} from "./task_graph_artifacts.ts";
import {
  assertResumableWriteScopes,
  buildRetriedGraph,
  buildRevisedGraph,
  buildSubmittedGraph,
  buildTaskMessage,
  raceTaskWithCancelGrace,
  recoverTaskMessages,
  settleGraphTasks,
  validateWaitRequest,
} from "./task_graph_ops.ts";

export {
  isTerminalTaskState,
  validateTaskGraph,
  type ReportTaskBlocker,
  type TaskAcceptanceEvidence,
  type TaskArtifactInput,
  type TaskBlocker,
  type TaskBlockerNotice,
  type TaskCheck,
  type TaskDefinition,
  type TaskGraphSnapshot,
  type TaskGraphStore,
  type TaskMessage,
  type TaskNode,
  type TaskOutcome,
  type TaskState,
  type TaskVerification,
  type TaskVerifier,
  type TaskWaitMode,
} from "./task_graph_types.ts";

type LiveAttempt = TaskLiveInfo & { retryId?: string };

export class TaskGraphScheduler {
  private readonly graphs = new Map<string, TaskGraphSnapshot>();
  private readonly graphIdsByCall = new Map<string, string>();
  private readonly activeGraphs = new Map<
    string,
    { graph: TaskGraphSnapshot; activationOrder: number }
  >();
  private readonly workers = new Map<string, TaskWorker>();
  private readonly detachedWriteScopes = new Map<string, readonly string[]>();
  private readonly checkingInputs = new Map<string, AbortController>();
  private readonly waiters = new Map<string, Set<GraphWaiter>>();
  private readonly metrics = new TaskGraphMetricsTracker();
  private readonly listeners = new Set<(graph: TaskGraphSnapshot) => void>();
  private readonly settledListeners = new Set<
    (graph: TaskGraphSnapshot) => void
  >();
  private readonly liveAttempts = new Map<string, LiveAttempt>();
  private readonly liveListeners = new Set<
    (graphId: string, taskId: string) => void
  >();
  private readonly settled = new Set<string>();
  private readonly observed = new Set<string>();
  private readonly verifying = new Map<string, readonly string[]>();
  private readonly store: TaskGraphStore;
  private readonly scope: FileScope;
  private maxSlots: number;
  private readonly runTask: RunTask;
  private readonly cancelGraceMs: number;
  private nextActivationOrder = 0;
  private lastDispatchedOrder = -1;

  constructor(
    store: TaskGraphStore,
    scope: FileScope,
    maxSlots: number,
    runTask: RunTask,
    options?: { cancelGraceMs?: number },
  ) {
    assertSlotLimit(maxSlots);
    this.store = store;
    this.scope = scope;
    this.maxSlots = maxSlots;
    this.runTask = runTask;
    this.cancelGraceMs =
      options?.cancelGraceMs ?? taskGraphDefaults.cancelGraceMs;
    for (const saved of store.getTaskGraphs()) {
      const graph = structuredClone(saved);
      this.remember(graph);
      const interrupted = graphIsActive(graph);
      const tasks = graph.tasks.map((task) => {
        const recovered = recoverTaskMessages(this.store, graph.id, task, true);
        return task.status === "running"
          ? {
              ...recovered,
              status:
                graph.status === "cancelled"
                  ? ("cancelled" as const)
                  : ("failed" as const),
              error:
                "Interrupted by process exit; inspect file effects before retrying.",
            }
          : recovered;
      });
      if (
        !interrupted &&
        tasks.every((task, index) => task === graph.tasks[index])
      )
        continue;
      const recovered: TaskGraphSnapshot = { ...graph, tasks };
      settleGraphTasks(recovered);
      if (recovered.status === "running") recovered.status = "paused";
      this.save(recovered);
    }
  }

  get slotLimit(): number {
    return this.maxSlots;
  }

  setSlotLimit(slots: number): void {
    assertSlotLimit(slots);
    if (slots === this.maxSlots) return;
    this.maxSlots = slots;
    this.pump();
  }

  subscribe(listener: (graph: TaskGraphSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Fires once when a graph reaches a terminal status, after its tasks settle. */
  onSettled(listener: (graph: TaskGraphSnapshot) => void): () => void {
    this.settledListeners.add(listener);
    return () => this.settledListeners.delete(listener);
  }
  /** Fires when a task attempt's live info changes. Not called for graph updates. */
  onLiveChange(
    listener: (graphId: string, taskId: string) => void,
  ): () => void {
    this.liveListeners.add(listener);
    return () => this.liveListeners.delete(listener);
  }
  /** In-memory progress of the task's current attempt, kept after it settles. */
  getLiveInfo(graphId: string, taskId: string): TaskLiveInfo | undefined {
    const live = this.liveAttempts.get(`${graphId}/${taskId}`);
    const task = this.graphs
      .get(graphId)
      ?.tasks.find((node) => node.id === taskId);
    if (!live || !task || live.retryId !== task.retryId) return undefined;
    // Do not include the private attempt identifier in the public snapshot.
    const { retryId: _, ...info } = live;
    return { ...info, activity: live.activity.map((entry) => ({ ...entry })) };
  }
  /** Record that the model has already received this graph's terminal result. */
  markObserved(id: string): void {
    const graph = this.graphs.get(id);
    if (
      graph &&
      (graph.status === "completed" ||
        graph.status === "failed" ||
        graph.status === "cancelled")
    ) {
      this.observed.add(id);
    }
  }
  isObserved(id: string): boolean {
    return this.observed.has(id);
  }
  list(): TaskGraphSnapshot[] {
    return [...this.graphs.values()].map((graph) => structuredClone(graph));
  }
  hasActiveGraphs(): boolean {
    return this.activeGraphs.size > 0;
  }
  getMetrics(id: string): TaskGraphMetrics | undefined {
    return this.metrics.get(id);
  }
  recordParentWait(id: string, elapsedMs: number): void {
    this.metrics.parentWait(id, elapsedMs);
  }
  hasRunningWriter(inputPath?: string): boolean {
    const target =
      inputPath === undefined
        ? undefined
        : resolveSafePath(this.scope, inputPath).canonicalPath;
    return this.hasRunningWriterAt(target);
  }
  private *activeWriteScopes(): Iterable<readonly string[]> {
    for (const { writeScope } of this.workers.values()) yield writeScope;
    yield* this.detachedWriteScopes.values();
    yield* this.verifying.values();
  }
  private hasRunningWriterAt(target?: string): boolean {
    for (const writeScope of this.activeWriteScopes()) {
      if (target === undefined) {
        if (writeScope.length > 0) return true;
      } else if (
        writeScope.some(
          (scope) => isAncestor(scope, target) || isAncestor(target, scope),
        )
      ) {
        return true;
      }
    }
    return false;
  }
  private conflictsWithRunning(task: TaskNode): boolean {
    for (const scope of task.writeScope) {
      const { canonicalPath } = resolveSafePath(this.scope, scope);
      if (canonicalPath !== scope)
        throw new Error(
          `Write scope '${scope}' now resolves to '${canonicalPath}'.`,
        );
      if (this.hasRunningWriterAt(scope)) return true;
    }
    return false;
  }
  get(id: string): TaskGraphSnapshot {
    const graph = this.graphs.get(id);
    if (!graph) throw new Error(`Unknown graph ${id}.`);
    return structuredClone(graph);
  }

  private getTask(
    id: string,
    taskId: string,
  ): { graph: TaskGraphSnapshot; task: TaskNode } {
    const graph = this.graphs.get(id);
    if (!graph) throw new Error(`Unknown graph ${id}.`);
    const task = graph.tasks.find((node) => node.id === taskId);
    if (!task) throw new Error(`Unknown task ${taskId} in graph ${id}.`);
    return { graph, task };
  }

  async verifyTask(
    id: string,
    taskId: string,
    verify: TaskVerifier,
    turn: number,
    signal?: AbortSignal,
  ): Promise<TaskVerification> {
    signal?.throwIfAborted();
    const { graph, task } = this.getTask(id, taskId);
    if (graph.persistenceError) throw new Error(graph.persistenceError);
    if (task.status !== "completed")
      throw new Error("Only a completed task can be verified.");
    const key = `${id}/${taskId}`;
    if (this.verifying.has(key))
      throw new Error("This task is already being verified.");
    this.verifying.set(key, []);
    const reserveWriteScope = () => {
      signal?.throwIfAborted();
      if (!task.writeScope.length || this.verifying.get(key)?.length)
        return true;
      if (this.conflictsWithRunning(task)) return false;
      this.verifying.set(key, task.writeScope);
      return true;
    };
    try {
      const { verification, checks } = await verify(
        structuredClone(graph),
        structuredClone(task),
        turn,
        signal,
        reserveWriteScope,
      );
      signal?.throwIfAborted();
      const current = this.getTask(id, taskId);
      if (current.graph.persistenceError)
        throw new Error(current.graph.persistenceError);
      if (current.task !== task)
        throw new Error("The task changed while it was being verified.");
      if (!isDeepStrictEqual(task.evidence?.checks ?? [], checks)) {
        // Keep the accepted artifact revisions used by downstream tasks on retry.
        const evidence = { artifacts: task.evidence?.artifacts ?? [], checks };
        const next = this.commit(
          withTask(current.graph, { ...task, evidence }),
        );
        if (!next) throw new Error(this.graphs.get(id)!.persistenceError);
        this.publish(next);
      }
      return verification;
    } finally {
      const reserved = this.verifying.get(key)?.length;
      this.verifying.delete(key);
      if (reserved) this.pump();
    }
  }

  getMessage(id: string, taskId: string, messageId: string): TaskMessage {
    const { graph, task } = this.getTask(id, taskId);
    const message = task.messages?.find((entry) => entry.id === messageId);
    if (!message)
      throw new Error(`Unknown message ${messageId} for task ${taskId}.`);
    if (message.status === "unconfirmed" && !graph.persistenceError) {
      const recovered = recoverTaskMessages(this.store, id, task);
      if (recovered !== task) {
        const next = this.commit(withTask(graph, recovered));
        if (next) {
          this.publish(next);
          return {
            ...recovered.messages!.find((entry) => entry.id === messageId)!,
          };
        }
      }
    }
    return { ...message };
  }

  sendMessage(
    id: string,
    taskId: string,
    text: string,
    callId: string,
    blockerId?: string,
  ): TaskMessage {
    validateText(text, "task message", taskGraphDefaults.maxMessageChars);
    if (!callId) throw new Error("Sending a task message requires a call ID.");
    const { graph, task } = this.getTask(id, taskId);
    const existing = task.messages?.find(
      (message) => message.callId === callId,
    );
    if (existing) return { ...existing };
    const worker = this.workers.get(`${id}/${taskId}`);
    if (
      graph.status !== "running" ||
      task.status !== "running" ||
      !worker ||
      worker.controller.signal.aborted
    )
      throw new Error(
        `Task ${taskId} is no longer accepting messages. Send to a running task.`,
      );

    const blocker = waitingBlocker(task);
    if (
      blockerId !== undefined &&
      (blockerId !== blocker?.id || !worker.resolveBlockerReply)
    )
      throw new Error(
        "This blocker is no longer waiting for a reply in the current task attempt.",
      );
    if (
      blockerId === undefined &&
      blocker &&
      worker.mailbox.size >= agentDefaults.maxPendingMessages - 1
    )
      throw new Error(
        `The task is waiting for a reply. Pass blockerId ${blocker.id} to answer it.`,
      );

    const { id: messageId } = worker.mailbox.enqueue(
      blockerId === undefined
        ? `Message from the parent session:\n${text}`
        : `Reply from the parent session to blocker ${blockerId}:\n${text}`,
    );
    const message = buildTaskMessage(messageId, callId, text, task.retryId);
    if (blockerId !== undefined && blocker)
      message.replyTo = { id: blocker.id, question: blocker.question };
    const next = this.commit(
      withTask(graph, {
        ...task,
        messages: [...(task.messages ?? []), message],
        ...(blockerId !== undefined && blocker
          ? { blocker: { ...blocker, replyMessageId: messageId } }
          : {}),
      }),
    );
    if (!next) {
      worker.mailbox.removeById(messageId);
      throw new Error(this.graphs.get(id)!.persistenceError);
    }
    this.publish(next);
    if (blockerId !== undefined) worker.resolveBlockerReply?.(messageId);
    return { ...message };
  }

  pendingBlockers(): TaskBlockerNotice[] {
    const blockers: TaskBlockerNotice[] = [];
    for (const { graph } of this.activeGraphs.values()) {
      if (graph.status !== "running") continue;
      for (const task of graph.tasks) {
        const blocker = waitingBlocker(task);
        if (blocker)
          blockers.push({
            graphId: graph.id,
            taskId: task.id,
            blockerId: blocker.id,
            question: blocker.question,
            retryId: blocker.retryId,
          });
      }
    }
    return blockers;
  }

  private async reportBlocker(
    id: string,
    taskId: string,
    worker: TaskWorker,
    question: string,
  ): Promise<{ blockerId: string; messageId: string }> {
    validateText(
      question,
      "blocker question",
      taskGraphDefaults.maxBlockerQuestionChars,
    );
    const { signal } = worker.controller;
    signal.throwIfAborted();
    const { graph, task } = this.getTask(id, taskId);
    if (
      graph.status !== "running" ||
      task.status !== "running" ||
      this.workers.get(`${id}/${taskId}`) !== worker
    )
      throw new Error("The task attempt is no longer running.");
    if (worker.resolveBlockerReply)
      throw new Error("This task already has a blocker awaiting a reply.");
    if (worker.mailbox.size >= agentDefaults.maxPendingMessages)
      throw new Error(
        "Continue to read the queued parent messages before reporting a blocker.",
      );

    const blocker: TaskBlocker = {
      id: randomBytes(taskGraphDefaults.graphIdBytes).toString("hex"),
      question: question.trim(),
      retryId: task.retryId,
    };
    const next = this.commit(withTask(graph, { ...task, blocker }));
    if (!next) throw new Error(this.graphs.get(id)!.persistenceError);
    let onAbort!: () => void;
    const reply = new Promise<string>((resolve, reject) => {
      worker.resolveBlockerReply = resolve;
      onAbort = () => reject(signal.reason ?? new Error("Task cancelled."));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      this.publish(next);
      return { blockerId: blocker.id, messageId: await reply };
    } finally {
      signal.removeEventListener("abort", onAbort);
      delete worker.resolveBlockerReply;
    }
  }

  /** A restored graph starts only after the user explicitly resumes it. */
  resume(id: string): TaskGraphSnapshot {
    const graph = this.graphs.get(id);
    if (!graph) throw new Error(`Unknown graph ${id}.`);
    if (graph.status !== "paused")
      throw new Error("Only a paused graph can be resumed.");
    assertResumableWriteScopes(graph, this.scope);
    this.save({ ...graph, status: "running" });
    this.pump();
    const resumed = this.get(id);
    if (resumed.persistenceError) throw new Error(resumed.persistenceError);
    return resumed;
  }

  async retry(
    id: string,
    expectedRevision: number,
    { signal, callId }: { signal?: AbortSignal; callId?: string } = {},
  ): Promise<TaskGraphSnapshot> {
    signal?.throwIfAborted();
    const graph = this.graphs.get(id);
    if (!graph) throw new Error(`Unknown graph ${id}.`);
    if (graph.revision !== expectedRevision)
      throw new Error(
        `STALE_GRAPH: current revision is ${graph.revision}. Read get_graph before retrying.`,
      );
    if (graph.persistenceError) throw new Error(graph.persistenceError);
    if (graph.status !== "failed" || graphIsActive(graph))
      throw new Error("Only a settled failed graph can be retried.");

    const restarting = graph.tasks.filter(
      (task) => task.status !== "completed",
    );
    await verifyUpstreamArtifacts(this.scope, graph, restarting, signal);
    signal?.throwIfAborted();
    if (this.graphs.get(id) !== graph)
      throw new Error(
        "STALE_GRAPH: the graph changed during retry validation. Read get_graph before retrying.",
      );

    this.settleAndSave(buildRetriedGraph(graph, callId));
    this.pump();
    const current = this.get(id);
    if (current.persistenceError) throw new Error(current.persistenceError);
    return current;
  }

  submit(value: unknown, callId: string): TaskGraphSnapshot {
    if (!callId) throw new Error("submit_graph requires a call ID.");
    const existing = this.graphIdsByCall.get(callId);
    if (existing !== undefined) return this.get(existing);
    const graph = buildSubmittedGraph(
      value,
      callId,
      this.scope,
      this.store.getUserPromptCount(),
    );
    this.store.appendTaskGraph(graph);
    this.publish(graph);
    this.pump();
    return this.get(graph.id);
  }
  /** Replace unstarted work while preserving the IDs, definitions and results of started tasks. */
  revise(
    id: string,
    value: unknown,
    expectedRevision: number,
  ): TaskGraphSnapshot {
    const graph = this.graphs.get(id);
    if (!graph) throw new Error(`Unknown graph ${id}.`);
    const revised = buildRevisedGraph(
      graph,
      value,
      expectedRevision,
      this.scope,
    );
    this.save(revised, "snapshot");
    this.pump();
    return this.get(id);
  }
  cancel(id: string): TaskGraphSnapshot {
    const graph = this.graphs.get(id);
    if (!graph) throw new Error(`Unknown graph ${id}.`);
    if (graph.status !== "running" && graph.status !== "paused")
      return structuredClone(graph);
    this.save({
      ...graph,
      status: "cancelled",
      tasks: graph.tasks.map((task) =>
        task.status === "ready" || task.status === "blocked"
          ? { ...task, status: "cancelled" }
          : task,
      ),
    });
    this.abortRunning(graph, new Error("Graph cancelled."));
    return this.get(id);
  }
  async cancelAll(): Promise<void> {
    await Promise.all(
      [...this.activeGraphs.values()].map(({ graph }) => {
        if (graph.status === "running") this.cancel(graph.id);
        return this.wait(graph.id);
      }),
    );
  }
  async waitAll({ returnOnBlocker = false } = {}): Promise<
    TaskGraphSnapshot[]
  > {
    return Promise.all(
      [...this.activeGraphs.keys()].map((id) =>
        this.wait(id, undefined, undefined, { returnOnBlocker }),
      ),
    );
  }
  async wait(
    id: string,
    signal?: AbortSignal,
    taskIds?: readonly string[],
    options?: GraphWaitOptions,
  ): Promise<TaskGraphSnapshot> {
    return (await this.waitWithReason(id, signal, taskIds, options)).graph;
  }

  waitWithReason(
    id: string,
    signal?: AbortSignal,
    taskIds?: readonly string[],
    {
      measureParentWait = false,
      waitFor = "all",
      returnOnBlocker = false,
      seenBlockerIds = [],
    }: GraphWaitOptions = {},
  ): Promise<{ graph: TaskGraphSnapshot; blockers: TaskBlockerNotice[] }> {
    const graph = this.graphs.get(id);
    if (!graph) return Promise.reject(new Error(`Unknown graph ${id}.`));
    const invalid = validateWaitRequest(graph, id, taskIds, waitFor, signal);
    if (invalid) return Promise.reject(invalid);
    const startedAt = measureParentWait ? performance.now() : undefined;
    const recordWait =
      startedAt === undefined
        ? undefined
        : () => this.recordParentWait(id, performance.now() - startedAt);
    const completed = waitCanReturn(graph, taskIds, waitFor);
    const seen = returnOnBlocker ? new Set(seenBlockerIds) : undefined;
    const blockers =
      !completed && seen
        ? this.pendingBlockers().filter(({ blockerId }) => !seen.has(blockerId))
        : [];
    if (completed || blockers.length) {
      const snapshot = structuredClone(graph);
      recordWait?.();
      return Promise.resolve({ graph: snapshot, blockers });
    }
    return new Promise((resolve, reject) => {
      const waiters = this.waiters.get(id) ?? new Set<GraphWaiter>();
      const cleanup = () => {
        waiters.delete(waiter);
        if (waiters.size === 0) this.waiters.delete(id);
        signal?.removeEventListener("abort", abort);
        recordWait?.();
      };
      const abort = () => {
        cleanup();
        reject(signal!.reason ?? new Error("Wait cancelled."));
      };
      const waiter: GraphWaiter = {
        taskIds: taskIds && [...taskIds],
        waitFor,
        seenBlockerIds: seen,
        finish: (result, foundBlockers = []) => {
          cleanup();
          resolve({ graph: structuredClone(result), blockers: foundBlockers });
        },
      };
      waiters.add(waiter);
      this.waiters.set(id, waiters);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  private commit(
    graph: TaskGraphSnapshot,
    mode: "snapshot" | "state" = "state",
  ): TaskGraphSnapshot | undefined {
    const revision = graph.revision + 1;
    const next = {
      ...graph,
      revision,
      definitionRevision:
        mode === "snapshot" ? revision : graph.definitionRevision,
    };
    try {
      this.store.appendTaskGraph(next, mode);
      return next;
    } catch (error) {
      this.failPersistence(graph.id, next.revision, error);
    }
  }
  private save(graph: TaskGraphSnapshot, mode?: "snapshot" | "state"): void {
    const next = this.commit(graph, mode);
    if (next) this.publish(next);
  }
  private failPersistence(id: string, revision: number, error: unknown): void {
    const graph = this.graphs.get(id)!;
    const persistenceError =
      `Could not save task graph revision ${revision}: ${errorMessage(error)}`.slice(
        0,
        taskGraphDefaults.maxErrorPreviewChars,
      );
    // Keep the committed revision and hold live workers' scopes until they exit.
    this.publish({
      ...graph,
      status: "failed",
      persistenceError,
      tasks: graph.tasks.map((task) => {
        if (isTerminalTaskState(task.status)) return task;
        if (task.status !== "running") return { ...task, status: "cancelled" };
        if (this.workers.has(`${id}/${task.id}`)) return task;
        return {
          ...task,
          status: "failed",
          error: persistenceError,
          finishedAt: new Date().toISOString(),
        };
      }),
    });
    this.abortRunning(graph, new Error(persistenceError));
  }
  private abortRunning(graph: TaskGraphSnapshot, reason: Error): void {
    for (const task of graph.tasks) {
      if (task.status === "running")
        this.workers.get(`${graph.id}/${task.id}`)?.controller.abort(reason);
    }
  }
  private remember(graph: TaskGraphSnapshot): void {
    this.graphs.set(graph.id, graph);
    if (!this.graphIdsByCall.has(graph.callId))
      this.graphIdsByCall.set(graph.callId, graph.id);
    // Cancelled or failed graphs remain active while their workers exit.
    if (graphIsActive(graph)) {
      const activationOrder =
        this.activeGraphs.get(graph.id)?.activationOrder ??
        this.nextActivationOrder++;
      this.activeGraphs.set(graph.id, { graph, activationOrder });
    } else {
      this.activeGraphs.delete(graph.id);
    }
  }
  private queuedReason(task: TaskNode): TaskQueueWait | undefined {
    if (this.workers.size + this.checkingInputs.size >= this.maxSlots)
      return "slot";
    if (task.writeScope.some((scope) => this.hasRunningWriterAt(scope)))
      return "write_scope";
  }
  private observeMetrics(graph: TaskGraphSnapshot): void {
    this.metrics.observe(graph, (task) => this.queuedReason(task));
  }
  private refreshQueueMetrics(): void {
    for (const { graph } of this.activeGraphs.values())
      this.observeMetrics(graph);
  }
  private publish(graph: TaskGraphSnapshot): void {
    const previous = this.graphs.get(graph.id);
    if (
      this.checkingInputs.size &&
      previous &&
      (graph.status !== "running" ||
        graph.definitionRevision !== previous.definitionRevision)
    ) {
      for (const task of previous.tasks)
        this.checkingInputs.get(`${graph.id}/${task.id}`)?.abort();
    }
    if (!previous) this.metrics.start(graph.id, "submission");
    else if (previous.status === "paused" && graph.status === "running")
      this.metrics.start(graph.id, "resume");
    else if (previous.status === "failed" && graph.status === "running") {
      this.settled.delete(graph.id);
      this.observed.delete(graph.id);
      this.metrics.start(graph.id, "retry");
    }
    this.remember(graph);
    this.observeMetrics(graph);
    for (const waiter of this.waiters.get(graph.id) ?? []) {
      if (waitCanReturn(graph, waiter.taskIds, waiter.waitFor))
        waiter.finish(graph);
    }
    const hasBlocker =
      graph.status === "running" && graph.tasks.some(waitingBlocker);
    if (hasBlocker && this.waiters.size) {
      const pending = this.pendingBlockers();
      for (const [id, waiters] of this.waiters) {
        const waitingGraph = this.graphs.get(id)!;
        for (const waiter of waiters) {
          const seen = waiter.seenBlockerIds;
          if (!seen) continue;
          const blockers = pending.filter(
            ({ blockerId }) => !seen.has(blockerId),
          );
          if (blockers.length) waiter.finish(waitingGraph, blockers);
        }
      }
    }
    for (const listener of this.listeners) listener(structuredClone(graph));
    this.notifySettled(graph);
  }
  private notifySettled(graph: TaskGraphSnapshot): void {
    if (graphIsActive(graph) || this.settled.has(graph.id)) return;
    if (
      graph.status !== "completed" &&
      graph.status !== "failed" &&
      graph.status !== "cancelled"
    )
      return;
    this.settled.add(graph.id);
    for (const listener of this.settledListeners)
      listener(structuredClone(graph));
  }
  private settleAndSave(graph: TaskGraphSnapshot): void {
    settleGraphTasks(graph);
    this.save(graph);
  }
  private pump(): void {
    dispatch: while (
      this.workers.size + this.checkingInputs.size <
      this.maxSlots
    ) {
      const graphs = [...this.activeGraphs.values()].filter(
        ({ graph }) => graph.status === "running",
      );
      // Keep the cursor at the last dispatch even after that graph leaves the queue.
      const start = Math.max(
        0,
        graphs.findIndex(
          ({ activationOrder }) => activationOrder > this.lastDispatchedOrder,
        ),
      );
      for (let i = 0; i < graphs.length; i++) {
        const { graph, activationOrder } = graphs[(start + i) % graphs.length]!;
        for (const task of readyTasksByChainLength(graph.tasks)) {
          if (this.checkingInputs.has(`${graph.id}/${task.id}`)) continue;
          try {
            if (this.conflictsWithRunning(task)) continue;
          } catch (error) {
            this.settleAndSave(
              withTask(graph, {
                ...task,
                status: "failed",
                error:
                  `Cannot start task because its write scope changed: ${errorMessage(error)}`.slice(
                    0,
                    taskGraphDefaults.maxErrorPreviewChars,
                  ),
              }),
            );
            continue dispatch;
          }
          this.lastDispatchedOrder = activationOrder;
          if (task.artifactInputs?.length)
            void this.checkInputsAndStart(graph.id, task);
          else this.startTask(graph, task);
          continue dispatch;
        }
      }
      break;
    }
    this.refreshQueueMetrics();
  }

  private async checkInputsAndStart(
    graphId: string,
    task: TaskNode,
  ): Promise<void> {
    const key = `${graphId}/${task.id}`;
    const controller = new AbortController();
    this.checkingInputs.set(key, controller);
    let failure: string | undefined;
    let verified: Map<string, ArtifactFileState> | undefined;
    try {
      verified = await verifyArtifactInputs(
        this.scope,
        this.graphs,
        graphId,
        task.artifactInputs!,
        controller.signal,
      );
    } catch (error) {
      failure = errorMessage(error);
    }
    this.checkingInputs.delete(key);
    try {
      const graph = this.graphs.get(graphId);
      if (
        controller.signal.aborted ||
        graph?.status !== "running" ||
        !graph.tasks.includes(task)
      )
        return;
      if (failure === undefined) {
        try {
          if (this.conflictsWithRunning(task)) return;
        } catch (error) {
          failure = `Cannot start task because its write scope changed: ${errorMessage(error)}`;
        }
      }
      if (verified && failure === undefined) {
        for (const [file, state] of verified) {
          if (artifactFileStillMatches(this.scope, file, state)) continue;
          failure = `Artifact input changed during verification: ${JSON.stringify(file)}. Expected ${state.revision}; inspect the source before dispatching this task again.`;
          break;
        }
      }
      if (failure === undefined) {
        // The slot limit can drop while artifact verification is in progress.
        if (this.workers.size < this.maxSlots) this.startTask(graph, task);
      } else
        this.settleAndSave(
          withTask(graph, {
            ...task,
            status: "failed",
            error: failure.slice(0, taskGraphDefaults.maxErrorPreviewChars),
          }),
        );
    } finally {
      this.pump();
    }
  }

  private notifyLive(graphId: string, taskId: string): void {
    // Display listeners run inside child tool calls and must not fail them.
    for (const listener of this.liveListeners) {
      try {
        listener(graphId, taskId);
      } catch {
        /* Live info is display only. */
      }
    }
  }
  private recordWorkerEvent(
    graphId: string,
    taskId: string,
    worker: TaskWorker,
    event: TaskRuntimeEvent,
  ): void {
    const key = `${graphId}/${taskId}`;
    // A cancelled worker may outlive its attempt. Ignore even its metrics on retry.
    if (this.workers.get(key) !== worker) return;
    const live = this.liveAttempts.get(key);
    if (!live) return;
    if (typeof event === "string") {
      this.metrics.workerEvent(graphId, taskId, event);
      if (event !== "model_start") return;
      live.modelRequests = this.metrics.modelRequests(graphId, taskId);
    } else if (event.type === "turn_end") {
      live.turns = (live.turns ?? 0) + 1;
      live.outputTokens = (live.outputTokens ?? 0) + event.outputTokens;
    } else if (event.type === "model") {
      if (typeof event.id !== "string" || live.model === event.id) return;
      live.model = event.id;
    } else if (event.type === "tool") {
      if (typeof event.text !== "string") return;
      live.toolCalls++;
      live.activity.push({
        at: Date.now(),
        kind: event.kind,
        text: event.text,
      });
      if (live.activity.length > taskLiveActivityLimit)
        live.activity.splice(0, live.activity.length - taskLiveActivityLimit);
    } else return;
    this.notifyLive(graphId, taskId);
  }

  private startTask(graph: TaskGraphSnapshot, task: TaskNode): void {
    const started: TaskNode = {
      ...task,
      status: "running",
      startedAt: new Date().toISOString(),
    };
    delete started.finishedAt;
    const next = this.commit(withTask(graph, started));
    if (!next) return;
    const key = `${graph.id}/${task.id}`;
    this.liveAttempts.set(key, {
      ...(started.retryId ? { retryId: started.retryId } : {}),
      activity: [],
      toolCalls: 0,
      modelRequests: 0,
    });
    const worker: TaskWorker = {
      controller: new AbortController(),
      writeScope: started.writeScope,
      mailbox: new MessageMailbox(),
      delivered: new Set(),
    };
    this.workers.set(key, worker);
    worker.mailbox.onTake((_count, entries) => {
      const deliveredIds = new Set(entries.map(({ id }) => id));
      for (const id of deliveredIds) worker.delivered.add(id);
      const { graph: current, task: node } = this.getTask(graph.id, task.id);
      if (current.persistenceError) return;
      this.save(
        withTask(current, {
          ...node,
          messages: node.messages?.map((message) =>
            deliveredIds.has(message.id)
              ? { ...message, status: "delivered" }
              : message,
          ),
        }),
      );
    });
    this.publish(next);
    this.notifyLive(graph.id, task.id);
    void Promise.resolve().then(() =>
      this.runStartedTask(graph.id, started, worker),
    );
  }
  private async runStartedTask(
    id: string,
    task: TaskNode,
    worker: TaskWorker,
  ): Promise<void> {
    const { signal } = worker.controller;
    const key = `${id}/${task.id}`;
    const execute = (async (): Promise<TaskOutcome> => {
      signal.throwIfAborted();
      const graph = this.get(id);
      if (task.retryId && task.dependsOn.length) {
        await verifyUpstreamArtifacts(this.scope, graph, [task], signal);
        signal.throwIfAborted();
      }
      return await this.runTask(
        graph,
        structuredClone(task),
        signal,
        (event) => this.recordWorkerEvent(id, task.id, worker, event),
        worker.mailbox,
        (question) => this.reportBlocker(id, task.id, worker, question),
      );
    })();
    const raced = await raceTaskWithCancelGrace(
      execute,
      signal,
      this.cancelGraceMs,
    );
    let updated: TaskNode;
    if (raced.timedOut) {
      if (worker.writeScope.length > 0) {
        const detachKey = `${key}#${randomBytes(6).toString("hex")}`;
        this.detachedWriteScopes.set(detachKey, worker.writeScope);
        void execute
          .catch(() => {})
          .finally(() => {
            this.detachedWriteScopes.delete(detachKey);
            this.pump();
          });
      } else {
        void execute.catch(() => {});
      }
      updated = {
        ...task,
        status: "cancelled",
        error: `Task did not respond to cancellation within ${this.cancelGraceMs}ms; write scope remains reserved until in-flight work exits.`,
      };
    } else if (raced.ok) {
      updated = signal.aborted
        ? { ...task, status: "cancelled" }
        : buildCompletedTask(this.scope, task, raced.outcome);
    } else {
      updated = {
        ...task,
        status: signal.aborted ? "cancelled" : "failed",
        error: raced.error.slice(0, taskGraphDefaults.maxErrorPreviewChars),
      };
    }
    this.workers.delete(key);
    worker.mailbox.clear();
    const { graph, task: current } = this.getTask(id, task.id);
    const next = withTask(
      graph,
      settleTaskMessages(
        {
          ...updated,
          messages: current.messages,
          blocker: current.blocker,
          finishedAt: new Date().toISOString(),
        },
        worker.delivered,
      ),
    );
    if (next.persistenceError) this.publish(next);
    else this.settleAndSave(next);
    this.pump();
  }
}
