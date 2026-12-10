import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  TaskGraphMetricsTracker,
  type TaskRuntimeEvent,
} from "../src/tasks/task_graph_metrics.ts";
import {
  TaskGraphScheduler,
  type TaskDefinition,
  type TaskGraphSnapshot,
} from "../src/tasks/task_graph.ts";

function task(
  id: string,
  dependsOn: string[] = [],
  writeScope: string[] = [],
): TaskDefinition {
  return {
    id,
    goal: id,
    dependsOn,
    writeScope,
    inputs: [],
    deliverable: id,
    acceptance: ["Produce result"],
    verification: ["Inspect result"],
  };
}

function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

const scope = { connectedDirs: [process.cwd()], tempDir: process.cwd() };

function snapshot(status: TaskGraphSnapshot["status"]): TaskGraphSnapshot {
  return {
    id: "deadbeefdeadbeef",
    callId: "saved",
    createdAt: "2026-01-01T00:00:00.000Z",
    promptNumber: 1,
    revision: 1,
    definitionRevision: 1,
    status,
    tasks: [{ ...task("work"), status: "ready" }],
  };
}

test("graph timings account for changes in queue reason and close on settlement", () => {
  let time = 1;
  const tracker = new TaskGraphMetricsTracker(() => time);
  const graph = snapshot("running");
  tracker.start(graph.id, "submission");
  graph.tasks[0]!.status = "blocked";
  tracker.observe(graph, () => undefined);
  time = 21;
  graph.tasks[0]!.status = "ready";
  tracker.observe(graph, () => "write_scope");
  time = 34;
  tracker.observe(graph, () => "slot");
  time = 45;
  assert.deepEqual(tracker.get(graph.id)?.tasks[0]?.queueWaitMs, {
    dependencies: 20,
    slot: 11,
    write_scope: 13,
  });
  graph.tasks[0]!.status = "running";
  tracker.observe(graph, () => undefined);
  tracker.workerEvent(graph.id, "work", "model_start");
  tracker.workerEvent(graph.id, "work", "model_retry");
  time = 68;
  assert.equal(tracker.get(graph.id)?.tasks[0]?.waitReason, "model");
  assert.equal(tracker.get(graph.id)?.modelMs, 23);
  tracker.workerEvent(graph.id, "work", "model_end");
  tracker.workerEvent(graph.id, "work", "file_lock_timeout");
  tracker.parentWait(graph.id, 15);
  graph.tasks[0]!.status = "completed";
  graph.status = "completed";
  time = 70;
  tracker.observe(graph, () => undefined);
  time = 100;
  assert.deepEqual(tracker.get(graph.id), {
    measuredFrom: "submission",
    elapsedMs: 69,
    parentWaitCount: 1,
    parentWaitMs: 15,
    modelRequests: 1,
    modelRetries: 1,
    modelMs: 23,
    toolLockConflicts: 1,
    tasks: [
      {
        id: "work",
        waitReason: undefined,
        queueWaitMs: {
          dependencies: 20,
          slot: 11,
          write_scope: 13,
        },
        modelRequests: 1,
        modelRetries: 1,
        modelMs: 23,
        toolLockConflicts: 1,
      },
    ],
  });
});

test(
  "scheduler measures live dependency, slot and write scope waits without new revisions",
  { timeout: 5000 },
  async (t) => {
    const writer = gate();
    const other = gate();
    const saved: TaskGraphSnapshot[] = [];
    let reportWriter: ((event: TaskRuntimeEvent) => void) | undefined;
    const scheduler = new TaskGraphScheduler(
      {
        getTaskGraphs: () => [],
        getUserPromptCount: () => 1,
        appendTaskGraph: (graph) => {
          saved.push(graph);
        },
      },
      scope,
      2,
      async (_graph, node, _signal, report) => {
        if (node.id === "writer") {
          reportWriter = report;
          report("model_start");
          await writer.pending;
          report("model_end");
        }
        if (node.id === "other") await other.pending;
        return { result: node.id };
      },
    );
    t.after(async () => {
      writer.release();
      other.release();
      await scheduler.waitAll();
    });
    const owner = scheduler.submit(
      [
        task("writer", [], ["metric-owned-path"]),
        task("dependent", ["writer"]),
      ],
      "owner",
    );
    const conflict = scheduler.submit(
      [task("conflict", [], ["metric-owned-path"])],
      "conflict",
    );
    const reason = (id: string, taskId: string) =>
      scheduler.getMetrics(id)?.tasks.find((task) => task.id === taskId)
        ?.waitReason;
    assert.equal(reason(owner.id, "dependent"), "dependencies");
    assert.equal(reason(conflict.id, "conflict"), "write_scope");

    const occupying = scheduler.submit([task("other")], "other");
    await setImmediate();
    assert.equal(reason(owner.id, "writer"), "model");
    assert.equal(reason(conflict.id, "conflict"), "slot");
    const revision = scheduler.get(owner.id).revision;
    const writes = saved.length;
    reportWriter!("file_lock_timeout");
    scheduler.recordParentWait(owner.id, 12);
    assert.equal(scheduler.get(owner.id).revision, revision);
    assert.equal(saved.length, writes);
    assert.equal(scheduler.getMetrics(owner.id)?.parentWaitMs, 12);
    assert.equal(scheduler.getMetrics(owner.id)?.modelRequests, 1);
    assert.equal(scheduler.getMetrics(owner.id)?.toolLockConflicts, 1);

    other.release();
    await scheduler.wait(occupying.id);
    assert.equal(reason(conflict.id, "conflict"), "write_scope");
    writer.release();
    await scheduler.waitAll();
    assert.equal(reason(owner.id, "writer"), undefined);
    assert.equal(scheduler.getMetrics(owner.id)?.modelRequests, 1);
    reportWriter!("file_lock_timeout");
    assert.equal(scheduler.getMetrics(owner.id)?.toolLockConflicts, 1);
  },
);

test("restored pauses return from targeted waits and start a new metrics window on resume", async () => {
  const graph = snapshot("paused");
  const scheduler = new TaskGraphScheduler(
    {
      getTaskGraphs: () => [graph],
      getUserPromptCount: () => 1,
      appendTaskGraph() {},
    },
    scope,
    1,
    async () => ({ result: "done" }),
  );
  assert.equal(scheduler.getMetrics(graph.id), undefined);
  assert.equal(
    (await scheduler.wait(graph.id, undefined, ["work"])).status,
    "paused",
  );
  await assert.rejects(
    scheduler.wait(graph.id, undefined, ["unknown"]),
    /Unknown task IDs/,
  );
  await assert.rejects(
    scheduler.wait(graph.id, undefined, ["work", "work"]),
    /without duplicates/,
  );
  scheduler.resume(graph.id);
  assert.equal(scheduler.getMetrics(graph.id)?.measuredFrom, "resume");
  assert.equal(
    (await scheduler.wait(graph.id, undefined, ["work"])).tasks[0]?.status,
    "completed",
  );
});
