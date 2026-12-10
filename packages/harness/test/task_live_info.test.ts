import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { SessionStore } from "../src/session/session.ts";
import {
  describeRequiredTaskCheck,
  describeTaskToolCall,
  taskActivityTextChars,
  type TaskLiveInfo,
} from "../src/tasks/task_activity.ts";
import {
  TaskGraphScheduler,
  type TaskDefinition,
  type TaskGraphSnapshot,
} from "../src/tasks/task_graph.ts";
import type { TaskRuntimeEvent } from "../src/tasks/task_graph_metrics.ts";
import {
  taskStatus,
  taskSummary,
} from "../src/tools/control/task_graph_format.ts";

function task(id: string, dependsOn: string[] = []): TaskDefinition {
  return {
    id,
    goal: id,
    dependsOn,
    writeScope: [],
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
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function memoryStore() {
  const saved: TaskGraphSnapshot[] = [];
  return {
    saved,
    store: {
      getTaskGraphs: () => [],
      getUserPromptCount: () => 1,
      appendTaskGraph: (graph: TaskGraphSnapshot) => {
        saved.push(structuredClone(graph));
      },
    },
  };
}

test("describeTaskToolCall summarizes each tool in one line", () => {
  const cases: Array<[string, unknown, string, string]> = [
    [
      "exec_command",
      { command: "npm test", purpose: "Run the unit tests" },
      "exec",
      "Run the unit tests",
    ],
    [
      "exec_command",
      { command: "npm run build\n  && npm test", purpose: "  " },
      "exec",
      "npm run build && npm test",
    ],
    [
      "read",
      {
        files: [{ path: "/repo/src/a.ts" }, { path: "b.ts" }, { path: "c.ts" }],
      },
      "read",
      "Read a.ts, b.ts, c.ts",
    ],
    [
      "read",
      {
        files: [
          { path: "src/a.ts", offset: 1 },
          { path: "C:\\repo\\b.ts" },
          { path: "c.ts" },
          { path: "d.ts" },
          { path: "e.ts" },
        ],
      },
      "read",
      "Read 5 files · a.ts, b.ts, c.ts…",
    ],
    ["list_dir", { path: "/Users/me/Projects/axiom/" }, "read", "List axiom"],
    ["list_dir", { path: null }, "read", "List directories"],
    [
      "edit",
      { files: [{ path: "/repo/x.ts", edits: [] }, { path: "y.ts" }] },
      "edit",
      "Edit x.ts, y.ts",
    ],
    ["write", { path: "/repo/new.ts", content: "" }, "edit", "Write new.ts"],
    [
      "grep",
      { patterns: ["foo", "bar(baz"], paths: ["/repo"] },
      "search",
      "Search foo | bar(baz",
    ],
    [
      "semble_search",
      { query: "how live info flows" },
      "search",
      "Search code · how live info flows",
    ],
    [
      "semble_find_related",
      { path: "packages/harness/src/tasks/task_graph.ts", line: 885 },
      "search",
      "Related code · task_graph.ts:885",
    ],
    [
      "report_task_blocker",
      { question: "Which API name?" },
      "ask",
      "Asked the parent a question",
    ],
    ["view_image", { path: "a.png" }, "other", "view image"],
  ];
  for (const [name, args, kind, text] of cases)
    assert.deepEqual(describeTaskToolCall(name, args), { kind, text }, name);
  assert.deepEqual(describeRequiredTaskCheck("npm test"), {
    kind: "check",
    text: "Required check · npm test",
  });
});

test("describeTaskToolCall never throws on malformed arguments", () => {
  const malformed: unknown[] = [
    undefined,
    null,
    "text",
    42,
    [],
    { files: "nope" },
    { files: [null, 3, { path: 5 }, { path: {} }] },
    { patterns: "single" },
    { patterns: [1, null, ""] },
    { query: 42, path: {}, line: "x", command: ["ls"], purpose: 7 },
    Object.create(null),
  ];
  const names = [
    "exec_command",
    "read",
    "list_dir",
    "edit",
    "write",
    "grep",
    "semble_search",
    "semble_find_related",
    "report_task_blocker",
    "custom_tool",
    "",
    undefined as unknown as string,
  ];
  for (const name of names)
    for (const args of malformed) {
      const activity = describeTaskToolCall(name, args);
      assert.equal(typeof activity.kind, "string");
      assert.ok(activity.text.length > 0, `${name} ${JSON.stringify(args)}`);
      assert.doesNotMatch(activity.text, /\n/);
    }
  assert.deepEqual(describeTaskToolCall("read", { files: [{ path: 5 }] }), {
    kind: "read",
    text: "Read files",
  });
  assert.deepEqual(describeTaskToolCall("grep", { patterns: "single" }), {
    kind: "search",
    text: "Search single",
  });
  assert.deepEqual(
    describeTaskToolCall("semble_find_related", { path: "a.ts", line: "x" }),
    { kind: "search", text: "Related code · a.ts" },
  );
});

test("activity text is clipped to one bounded line", () => {
  const long = describeTaskToolCall("exec_command", {
    purpose: "x".repeat(500),
  });
  assert.equal(long.text.length, taskActivityTextChars);
  assert.ok(long.text.endsWith("…"));
  const emoji = describeTaskToolCall("exec_command", {
    command: `${"a".repeat(taskActivityTextChars - 2)}😀😀`,
  });
  assert.ok(emoji.text.length <= taskActivityTextChars);
  assert.doesNotMatch(emoji.text, /[\ud800-\udbff](?![\udc00-\udfff])/);
});

test("scheduler records attempt times and live info, then resets both on retry", async (t) => {
  const { saved, store } = memoryStore();
  const attempts = [gate(), gate()];
  const reports: Array<(event: TaskRuntimeEvent) => void> = [];
  const scheduler = new TaskGraphScheduler(
    store,
    scope,
    1,
    async (_graph, node, _signal, report) => {
      const attempt = reports.push(report) - 1;
      report({ type: "model", id: "child-model" });
      report("model_start");
      const calls = attempt === 0 ? 10 : 1;
      for (let index = 0; index < calls; index++)
        report({ type: "tool", kind: "read", text: `Read f${index}.ts` });
      report("model_end");
      await attempts[attempt]!.pending;
      if (attempt === 0) throw new Error("first attempt failed");
      return { result: node.id, sessionPath: "/s/.agents/p/g-work.jsonl" };
    },
  );
  t.after(async () => {
    for (const attempt of attempts) attempt.release();
    await scheduler.waitAll();
  });
  const notified: string[] = [];
  const unsubscribe = scheduler.onLiveChange((graphId, taskId) =>
    notified.push(`${graphId}/${taskId}`),
  );

  const graph = scheduler.submit([task("work")], "live-call");
  const running = scheduler.get(graph.id).tasks[0]!;
  assert.equal(running.status, "running");
  assert.match(running.startedAt!, isoTime);
  assert.equal(running.finishedAt, undefined);
  assert.deepEqual(scheduler.getLiveInfo(graph.id, "work"), {
    activity: [],
    toolCalls: 0,
    modelRequests: 0,
  });

  await setImmediate();
  const live = scheduler.getLiveInfo(graph.id, "work")!;
  assert.equal(live.toolCalls, 10);
  assert.equal(live.model, "child-model");
  assert.equal(live.modelRequests, 1);
  assert.deepEqual(
    live.activity.map(({ kind, text }) => `${kind}:${text}`),
    [2, 3, 4, 5, 6, 7, 8, 9].map((index) => `read:Read f${index}.ts`),
  );
  assert.ok(live.activity.every(({ at }) => Number.isFinite(at)));
  // Reset, model, model_start and ten tool calls each notify once.
  assert.equal(notified.length, 13);
  reports[0]!({ type: "turn_end", outputTokens: 120 });
  reports[0]!({ type: "turn_end", outputTokens: 240 });
  assert.equal(scheduler.getLiveInfo(graph.id, "work")?.turns, 2);
  assert.equal(scheduler.getLiveInfo(graph.id, "work")?.outputTokens, 360);
  assert.ok(notified.every((key) => key === `${graph.id}/work`));

  attempts[0]!.release();
  const failed = (await scheduler.wait(graph.id)).tasks[0]!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.startedAt, running.startedAt);
  assert.match(failed.finishedAt!, isoTime);
  assert.ok(failed.finishedAt! >= failed.startedAt!);
  // Live info outlives the attempt that produced it.
  assert.equal(scheduler.getLiveInfo(graph.id, "work")?.toolCalls, 10);

  // The restarted attempt reports before retry() returns; read the reset state as it starts.
  let atRestart: TaskLiveInfo | undefined;
  const unsubscribeGraph = scheduler.subscribe((snapshot) => {
    const node = snapshot.tasks[0]!;
    if (node.status === "running" && node.retryId)
      atRestart ??= scheduler.getLiveInfo(snapshot.id, node.id);
  });
  const failedRevision = scheduler.get(graph.id).revision;
  const retried = await scheduler.retry(graph.id, failedRevision);
  unsubscribeGraph();
  // The retry is saved before the task starts again.
  const queued = saved.find(
    (snapshot) => snapshot.revision === failedRevision + 1,
  )!.tasks[0]!;
  assert.equal(queued.status, "ready");
  assert.equal(queued.startedAt, undefined);
  assert.equal(queued.finishedAt, undefined);
  const restarted = retried.tasks[0]!;
  assert.equal(restarted.status, "running");
  assert.match(restarted.startedAt!, isoTime);
  assert.ok(restarted.startedAt! >= failed.finishedAt!);
  assert.equal(restarted.finishedAt, undefined);
  assert.deepEqual(atRestart, {
    activity: [],
    toolCalls: 0,
    modelRequests: 0,
  });

  await setImmediate();
  // Events from an earlier attempt do not reach the current one.
  reports[0]!({ type: "tool", kind: "exec", text: "stale" });
  reports[0]!("model_start");
  reports[0]!({ type: "turn_end", outputTokens: 77 });
  const second = scheduler.getLiveInfo(graph.id, "work")!;
  assert.equal(second.modelRequests, 1);
  assert.equal(second.turns, undefined);
  assert.equal(second.outputTokens, undefined);
  assert.equal(second.toolCalls, 1);
  assert.deepEqual(
    second.activity.map(({ text }) => text),
    ["Read f0.ts"],
  );

  unsubscribe();
  const before = notified.length;
  attempts[1]!.release();
  const completed = (await scheduler.wait(graph.id)).tasks[0]!;
  assert.equal(notified.length, before);
  assert.equal(completed.status, "completed");
  assert.match(completed.finishedAt!, isoTime);
  assert.equal(scheduler.getLiveInfo(graph.id, "work")?.toolCalls, 1);
  assert.equal(scheduler.getLiveInfo(graph.id, "missing"), undefined);

  // Model-visible task output selects fields explicitly.
  for (const output of [
    taskStatus(completed),
    taskSummary(completed, true),
    taskSummary(completed, false),
  ])
    assert.doesNotMatch(JSON.stringify(output), /startedAt|finishedAt/);
});

test("attempt times survive a session reload while live info does not", async (t) => {
  const sessionsDir = mkdtempSync(path.join(os.tmpdir(), "axiom-live-info-"));
  const session = SessionStore.create({
    connectedDirs: [sessionsDir],
    modelId: "test",
    permission: "read-write",
    sessionsDir,
  });
  t.after(() => {
    session.close();
    rmSync(sessionsDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  const scheduler = new TaskGraphScheduler(
    session,
    { connectedDirs: [sessionsDir], tempDir: session.header.tempDir },
    1,
    async (_graph, node, _signal, report) => {
      report({ type: "tool", kind: "exec", text: "Build" });
      return { result: node.id };
    },
  );
  const graph = scheduler.submit(
    [task("first"), task("second", ["first"])],
    "call",
  );
  const finished = await scheduler.wait(graph.id);
  assert.equal(finished.status, "completed");
  for (const node of finished.tasks) {
    assert.match(node.startedAt!, isoTime);
    assert.match(node.finishedAt!, isoTime);
  }

  const reopened = SessionStore.open(session.filePath, { sessionsDir });
  assert.deepEqual(
    reopened.getTaskGraphs()[0]!.tasks.map(({ startedAt, finishedAt }) => ({
      startedAt,
      finishedAt,
    })),
    finished.tasks.map(({ startedAt, finishedAt }) => ({
      startedAt,
      finishedAt,
    })),
  );
  const restored = new TaskGraphScheduler(
    reopened,
    { connectedDirs: [sessionsDir], tempDir: session.header.tempDir },
    1,
    async () => ({ result: "unused" }),
  );
  assert.deepEqual(
    restored.get(graph.id).tasks,
    JSON.parse(JSON.stringify(finished.tasks)),
  );
  assert.equal(restored.getLiveInfo(graph.id, "first"), undefined);
  assert.equal(scheduler.getLiveInfo(graph.id, "first")?.toolCalls, 1);
});
