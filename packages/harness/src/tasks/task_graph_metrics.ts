import type { TaskActivityKind } from "./task_activity.ts";
import type { TaskGraphSnapshot, TaskNode } from "./task_graph.ts";

/** Worker events that feed the graph metrics. */
export type TaskMetricEvent =
  "model_start" | "model_end" | "model_retry" | "file_lock_timeout";

export type TaskRuntimeEvent =
  | TaskMetricEvent
  /** One child tool call or automatic required check, summarized for display. */
  | { type: "tool"; kind: TaskActivityKind; text: string }
  | { type: "turn_end"; outputTokens: number }
  | { type: "model"; id: string };

export type TaskQueueWait = "dependencies" | "slot" | "write_scope";

type WorkerMetrics = {
  modelRequests: number;
  modelRetries: number;
  modelMs: number;
  toolLockConflicts: number;
};

type TaskMetrics = WorkerMetrics & {
  id: string;
  waitReason?: TaskQueueWait | "model";
  queueWaitMs: Record<TaskQueueWait, number>;
};

export type TaskGraphMetrics = WorkerMetrics & {
  measuredFrom: "submission" | "resume" | "retry";
  elapsedMs: number;
  parentWaitCount: number;
  parentWaitMs: number;
  tasks: TaskMetrics[];
};

type TaskTiming = WorkerMetrics & {
  queueWait?: { reason: TaskQueueWait; since: number };
  queueWaitMs: Record<TaskQueueWait, number>;
  modelSince?: number;
};

type GraphTiming = {
  measuredFrom: TaskGraphMetrics["measuredFrom"];
  startedAt: number;
  endedAt?: number;
  parentWaitCount: number;
  parentWaitMs: number;
  tasks: Map<string, TaskTiming>;
};

function closeQueueWait(task: TaskTiming, now: number): void {
  if (!task.queueWait) return;
  task.queueWaitMs[task.queueWait.reason] += now - task.queueWait.since;
  task.queueWait = undefined;
}

function closeModelRequest(task: TaskTiming, now: number): void {
  if (task.modelSince === undefined) return;
  task.modelMs += now - task.modelSince;
  task.modelSince = undefined;
}

/** In-memory timing for the current scheduler, independent of journal revisions. */
export class TaskGraphMetricsTracker {
  private readonly graphs = new Map<string, GraphTiming>();
  private readonly now: () => number;

  constructor(now = () => performance.now()) {
    this.now = now;
  }

  start(id: string, measuredFrom: GraphTiming["measuredFrom"]): void {
    this.graphs.set(id, {
      measuredFrom,
      startedAt: this.now(),
      parentWaitCount: 0,
      parentWaitMs: 0,
      tasks: new Map(),
    });
  }

  observe(
    graph: TaskGraphSnapshot,
    readyReason: (task: TaskNode) => TaskQueueWait | undefined,
  ): void {
    const timing = this.graphs.get(graph.id);
    if (!timing || timing.endedAt !== undefined) return;
    const now = this.now();
    if (
      graph.status !== "running" &&
      graph.status !== "paused" &&
      !graph.tasks.some((task) => task.status === "running")
    ) {
      timing.endedAt = now;
    }
    for (const node of graph.tasks) {
      let task = timing.tasks.get(node.id);
      if (!task) {
        task = {
          modelRequests: 0,
          modelRetries: 0,
          modelMs: 0,
          toolLockConflicts: 0,
          queueWaitMs: {
            dependencies: 0,
            slot: 0,
            write_scope: 0,
          },
        };
        timing.tasks.set(node.id, task);
      }
      let reason: TaskQueueWait | undefined;
      if (graph.status === "running") {
        if (node.status === "blocked") reason = "dependencies";
        if (node.status === "ready") reason = readyReason(node);
      }
      if (task.queueWait?.reason !== reason) {
        closeQueueWait(task, now);
        if (reason) task.queueWait = { reason, since: now };
      }
      if (node.status !== "running") closeModelRequest(task, now);
    }
    if (timing.tasks.size > graph.tasks.length) {
      for (const id of timing.tasks.keys()) {
        if (!graph.tasks.some((task) => task.id === id))
          timing.tasks.delete(id);
      }
    }
  }

  workerEvent(graphId: string, taskId: string, event: TaskMetricEvent): void {
    const task = this.graphs.get(graphId)?.tasks.get(taskId);
    if (!task) return;
    switch (event) {
      case "model_start":
        task.modelSince = this.now();
        task.modelRequests++;
        break;
      case "model_end":
        closeModelRequest(task, this.now());
        break;
      case "model_retry":
        task.modelRetries++;
        break;
      case "file_lock_timeout":
        task.toolLockConflicts++;
        break;
    }
  }

  /** Model requests of one task in the current measurement period. */
  modelRequests(graphId: string, taskId: string): number | undefined {
    return this.graphs.get(graphId)?.tasks.get(taskId)?.modelRequests;
  }

  parentWait(id: string, elapsedMs: number): void {
    const timing = this.graphs.get(id);
    if (!timing) return;
    timing.parentWaitCount++;
    timing.parentWaitMs += elapsedMs;
  }

  get(id: string): TaskGraphMetrics | undefined {
    const timing = this.graphs.get(id);
    if (!timing) return;
    const now = this.now();
    const result: TaskGraphMetrics = {
      measuredFrom: timing.measuredFrom,
      elapsedMs: Math.round((timing.endedAt ?? now) - timing.startedAt),
      parentWaitCount: timing.parentWaitCount,
      parentWaitMs: Math.round(timing.parentWaitMs),
      modelRequests: 0,
      modelRetries: 0,
      modelMs: 0,
      toolLockConflicts: 0,
      tasks: [],
    };
    for (const [id, task] of timing.tasks) {
      const queueWaitMs = { ...task.queueWaitMs };
      if (task.queueWait)
        queueWaitMs[task.queueWait.reason] += now - task.queueWait.since;
      for (const reason of Object.keys(queueWaitMs) as TaskQueueWait[]) {
        queueWaitMs[reason] = Math.round(queueWaitMs[reason]);
      }
      const modelMs = Math.round(
        task.modelMs +
          (task.modelSince === undefined ? 0 : now - task.modelSince),
      );
      result.tasks.push({
        id,
        waitReason:
          task.modelSince === undefined ? task.queueWait?.reason : "model",
        queueWaitMs,
        modelRequests: task.modelRequests,
        modelRetries: task.modelRetries,
        modelMs,
        toolLockConflicts: task.toolLockConflicts,
      });
      result.modelRequests += task.modelRequests;
      result.modelRetries += task.modelRetries;
      result.modelMs += modelMs;
      result.toolLockConflicts += task.toolLockConflicts;
    }
    return result;
  }
}
