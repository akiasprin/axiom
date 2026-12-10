import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { normalizeUsage, ToolRegistry } from "@axiom/core";
import { SessionStore } from "../src/session/session.ts";
import {
  TaskGraphScheduler,
  type TaskDefinition,
  type TaskGraphStore,
} from "../src/tasks/task_graph.ts";
import { createTaskGraphTools } from "../src/tools/control/task_graph.ts";
import { sha256 } from "../src/tools/files/fs_utils.ts";

function task(id: string, dependsOn: string[] = []): TaskDefinition {
  return {
    id,
    goal: `Work ${id}`,
    dependsOn,
    inputs: [],
    deliverable: id,
    writeScope: [],
    acceptance: ["Returns a report"],
    verification: ["Inspect result"],
  };
}
function taskExitGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-replan-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    sessionsDir,
    connectedDirs: [root],
    modelId: "m",
    permission: "read-write",
  });
  return {
    root,
    sessionsDir,
    session,
    scope: { connectedDirs: [root], tempDir: session.header.tempDir },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
      rmSync(session.header.tempDir, { recursive: true, force: true });
    },
  };
}

test("revise_graph accepts an earlier state of the same definitions and protects newly started tasks", async () => {
  const f = fixture();
  const first = taskExitGate();
  const second = taskExitGate();
  const secondStarted = taskExitGate();
  const scheduler = new TaskGraphScheduler(
    f.session,
    f.scope,
    1,
    async (_graph, node) => {
      if (node.id === "a") await first.promise;
      if (node.id === "b") {
        secondStarted.resolve();
        await second.promise;
      }
      return { result: node.id };
    },
  );
  try {
    const a = task("a");
    const b = task("b", ["a"]);
    const graph = scheduler.submit([a, b, task("c", ["b"])], "submit");
    const registry = new ToolRegistry();
    for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
    const ctx = {
      connectedDirs: [f.root],
      tempDir: f.session.header.tempDir,
      turn: 1,
    };
    const read = await registry.execute(
      "get_graph",
      JSON.stringify({ graphId: graph.id }),
      ctx,
    );
    const before = JSON.parse(read.result.content as string);
    assert.deepEqual(
      before.tasks.map((node: { status: string }) => node.status),
      ["running", "blocked", "blocked"],
    );
    assert.equal(before.definitionRevision, 1);
    const revisedTasks = [a, b, task("d", ["b"])];
    const revise = (expectedRevision: number, tasks = revisedTasks) =>
      registry.execute(
        "revise_graph",
        JSON.stringify({ graphId: graph.id, expectedRevision, tasks }),
        ctx,
      );
    const future = await revise(before.revision + 1);
    assert.equal(future.result.isError, true);
    assert.match(future.result.content as string, /STALE_GRAPH/);

    first.resolve();
    await secondStarted.promise;
    const progressed = scheduler.get(graph.id);
    assert.ok(progressed.revision > before.revision);
    assert.equal(progressed.definitionRevision, before.definitionRevision);
    const started = await revise(before.definitionRevision, [
      a,
      { ...b, goal: "Change a task that just started" },
      revisedTasks[2]!,
    ]);
    assert.equal(started.result.isError, true);
    assert.match(
      started.result.content as string,
      /Cannot remove or change started task b/,
    );
    const revised = await revise(before.revision);
    assert.equal(revised.result.isError, undefined);
    const after = JSON.parse(revised.result.content as string);
    assert.equal(after.definitionRevision, progressed.revision + 1);
    assert.deepEqual(
      scheduler.get(graph.id).tasks.map((node) => node.id),
      ["a", "b", "d"],
    );
    const stale = await revise(before.revision);
    assert.equal(stale.result.isError, true);
    assert.match(stale.result.content as string, /STALE_GRAPH/);

    second.resolve();
    const settled = await scheduler.wait(graph.id);
    assert.deepEqual(
      settled.tasks.map((node) => node.status),
      ["completed", "completed", "completed"],
    );
    assert.equal(settled.definitionRevision, after.definitionRevision);
    assert.ok(settled.revision > settled.definitionRevision);
    const [restored] = SessionStore.open(f.session.filePath, {
      sessionsDir: f.sessionsDir,
    }).getTaskGraphs();
    assert.equal(restored?.definitionRevision, after.definitionRevision);
    assert.equal(restored?.revision, settled.revision);
  } finally {
    first.resolve();
    second.resolve();
    await scheduler.cancelAll();
    f.cleanup();
  }
});

test("retry_graph checks prior artifacts and reopens only the failed branch once", async (t) => {
  const f = fixture();
  const artifact = path.join(realpathSync(f.root), "upstream.txt");
  writeFileSync(artifact, "accepted");
  const retryGate = taskExitGate();
  const started: string[] = [];
  const statuses: string[] = [];
  const scheduler = new TaskGraphScheduler(
    f.session,
    f.scope,
    1,
    async (_graph, node) => {
      started.push(node.id);
      if (node.id === "upstream") {
        return {
          result: "Prepared",
          evidence: {
            artifacts: [{ path: artifact, revision: sha256("accepted") }],
            checks: [],
          },
        };
      }
      if (node.id === "repair") {
        if (!node.retryId) throw new Error("Initial failure");
        await retryGate.promise;
      }
      return { result: node.id };
    },
  );
  t.after(async () => {
    retryGate.resolve();
    await scheduler.cancelAll();
    f.cleanup();
  });
  scheduler.onSettled((graph) => statuses.push(graph.status));
  const graph = scheduler.submit(
    [
      {
        ...task("upstream"),
        writeScope: [artifact],
        requiredArtifacts: [artifact],
      },
      task("repair", ["upstream"]),
      task("verify", ["repair"]),
      task("independent"),
    ],
    "submit",
  );
  const failed = await scheduler.wait(graph.id);
  assert.deepEqual(
    failed.tasks.map((node) => node.status),
    ["completed", "failed", "cancelled", "completed"],
  );
  scheduler.markObserved(graph.id);
  const registry = new ToolRegistry();
  for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
  const retry = (expectedRevision: number) =>
    registry.execute(
      "retry_graph",
      JSON.stringify({ graphId: graph.id, expectedRevision }),
      { ...f.scope, turn: 1 },
    );
  const stale = await retry(failed.revision - 1);
  assert.equal(stale.result.isError, true);
  assert.match(String(stale.result.content), /STALE_GRAPH/);
  writeFileSync(artifact, "changed");
  const changed = await retry(failed.revision);
  assert.equal(changed.result.isError, true);
  assert.match(
    String(changed.result.content),
    /Cannot reuse task upstream: artifact .*upstream\.txt.*accepted revision/,
  );
  assert.deepEqual(scheduler.get(graph.id), failed);
  writeFileSync(artifact, "accepted");

  const responses = await Promise.all([
    retry(failed.revision),
    retry(failed.revision),
  ]);
  assert.equal(responses.filter(({ result }) => result.isError).length, 1);
  const resumed = scheduler.get(graph.id);
  assert.equal(resumed.definitionRevision, failed.definitionRevision);
  assert.equal(resumed.tasks[1]?.previousError, "Initial failure");
  assert.equal(resumed.tasks[1]?.error, undefined);
  assert.match(resumed.tasks[1]?.retryId ?? "", /^[a-f0-9]{16}$/);
  assert.equal(resumed.tasks[2]?.retryId, resumed.tasks[1]?.retryId);
  assert.equal(scheduler.getMetrics(graph.id)?.measuredFrom, "retry");
  assert.equal(scheduler.isObserved(graph.id), false);

  retryGate.resolve();
  const completed = await scheduler.wait(graph.id);
  assert.equal(completed.status, "completed");
  assert.deepEqual(started, [
    "upstream",
    "repair",
    "independent",
    "repair",
    "verify",
  ]);
  assert.deepEqual(statuses, ["failed", "completed"]);
  assert.deepEqual(completed.tasks[0]?.evidence, failed.tasks[0]?.evidence);
  const [reopened] = SessionStore.open(f.session.filePath, {
    sessionsDir: f.sessionsDir,
  }).getTaskGraphs();
  assert.equal(reopened?.id, graph.id);
  assert.equal(reopened?.tasks[1]?.retryId, resumed.tasks[1]?.retryId);
  assert.equal(reopened?.tasks[1]?.previousError, "Initial failure");
  assert.equal(reopened?.status, "completed");
});

test("submission validates required paths and check definitions", async () => {
  const f = fixture();
  try {
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async () => {
        assert.fail("invalid task was started");
      },
    );
    const registry = new ToolRegistry();
    for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
    const ctx = { ...f.scope, turn: 1, callId: "invalid-acceptance" };
    const definition = { ...task("a"), writeScope: ["src"] };
    const invalid = [
      [{ requiredArtifacts: ["elsewhere.txt"] }, /outside a's write scope/],
      [
        { requiredArtifacts: ["src/file", "src/./file"] },
        /Duplicate required artifact/,
      ],
      [{ requiredArtifacts: [{ path: "src/file" }] }, /invalid arguments/],
      [
        { requiredChecks: [{ command: "true", cwd: "../outside" }] },
        /outside connected directories/,
      ],
      [
        {
          requiredChecks: [{ command: "true" }, { command: "true", cwd: "." }],
        },
        /Duplicate required check/,
      ],
      [
        { requiredChecks: [{ command: "true", timeout_ms: 1000 }] },
        /invalid arguments/,
      ],
    ] as const;
    for (const [fields, issue] of invalid) {
      const submitted = await registry.execute(
        "submit_graph",
        JSON.stringify({ tasks: [{ ...definition, ...fields }] }),
        ctx,
      );
      assert.equal(submitted.result.isError, true);
      assert.match(String(submitted.result.content), issue);
    }
    assert.deepEqual(scheduler.list(), []);
  } finally {
    f.cleanup();
  }
});

test("revise_graph preserves started requirements and accepts new requirements for queued tasks", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const started: string[] = [];
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async (_graph, node) => {
        started.push(node.id);
        await gate;
        return { result: "completion without evidence" };
      },
    );
    const registry = new ToolRegistry();
    for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
    const ctx = { ...f.scope, turn: 1, callId: "revise-evidence" };
    const a = {
      ...task("a"),
      writeScope: ["src"],
      requiredArtifacts: ["src/out.txt"],
      requiredChecks: [{ command: "true" }],
    };
    const graph = scheduler.submit([a, task("b", ["a"])], "revise-evidence");
    const read = await registry.execute(
      "get_graph",
      JSON.stringify({ graphId: graph.id }),
      ctx,
    );
    const before = JSON.parse(String(read.result.content));
    assert.deepEqual(before.tasks[0].requiredChecks, [
      { command: "true", cwd: realpathSync(f.root) },
    ]);
    assert.deepEqual(before.tasks[0].requiredArtifacts, [
      path.join(realpathSync(f.root), "src/out.txt"),
    ]);
    const next = { ...task("b", ["a"]), requiredChecks: [{ command: "pwd" }] };
    const revise = (definition: TaskDefinition) =>
      registry.execute(
        "revise_graph",
        JSON.stringify({
          graphId: graph.id,
          expectedRevision: before.revision,
          tasks: [definition, next],
        }),
        ctx,
      );
    for (const { result } of [
      await revise({ ...a, requiredArtifacts: undefined }),
      await revise({ ...a, requiredChecks: undefined }),
    ]) {
      assert.equal(result.isError, true);
      assert.match(
        String(result.content),
        /Cannot remove or change started task a/,
      );
    }
    assert.equal((await revise(a)).result.isError, undefined);
    assert.deepEqual(scheduler.get(graph.id).tasks[1]!.requiredChecks, [
      { command: "pwd", cwd: realpathSync(f.root) },
    ]);
    release();
    const result = await scheduler.wait(graph.id);
    assert.deepEqual(started, ["a"]);
    assert.match(
      result.tasks[0]!.error!,
      /missing required artifact or command evidence/,
    );
    assert.equal(result.tasks[1]!.status, "cancelled");
  } finally {
    release();
    f.cleanup();
  }
});

test("graph tools default new tasks to no dependencies and preserve omitted edges on revision", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async () => {
        await gate;
        return { result: "done" };
      },
    );
    const registry = new ToolRegistry();
    for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
    const ctx = { ...f.scope, turn: 1, callId: "dependency-defaults" };
    const { dependsOn: _a, ...first } = task("first");
    const second = task("second", ["first"]);
    const { dependsOn: _b, ...omitSecond } = second;
    const { dependsOn: _c, ...third } = task("third");
    const submit = await registry.execute(
      "submit_graph",
      JSON.stringify({ tasks: [first, second] }),
      ctx,
    );
    assert.equal(
      submit.result.isError,
      undefined,
      String(submit.result.content),
    );
    const { id } = JSON.parse(String(submit.result.content));
    const revise = (tasks: object[]) =>
      registry.execute(
        "revise_graph",
        JSON.stringify({
          graphId: id,
          expectedRevision: scheduler.get(id).revision,
          tasks,
        }),
        ctx,
      );
    const preserved = await revise([first, omitSecond, third]);
    assert.equal(
      preserved.result.isError,
      undefined,
      String(preserved.result.content),
    );
    assert.deepEqual(
      scheduler.get(id).tasks.map((node) => node.dependsOn),
      [[], ["first"], []],
    );
    const cleared = await revise([
      first,
      { ...omitSecond, dependsOn: [] },
      third,
    ]);
    assert.equal(
      cleared.result.isError,
      undefined,
      String(cleared.result.content),
    );
    assert.deepEqual(scheduler.get(id).tasks[1]?.dependsOn, []);
    release();
    assert.equal((await scheduler.wait(id)).status, "completed");
  } finally {
    release();
    f.cleanup();
  }
});

test("graph submission and revision enforce input and deliverable budgets before changing task state", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const started: string[] = [];
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async (_graph, node) => {
        started.push(node.id);
        if (node.id === "a") await gate;
        return { result: node.id };
      },
    );
    const registry = new ToolRegistry();
    for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
    const ctx = { ...f.scope, turn: 1, callId: "input-budgets" };
    const submit = (tasks: TaskDefinition[]) =>
      registry.execute("submit_graph", JSON.stringify({ tasks }), ctx);

    const atLimit = ["a".repeat(4_000), "b".repeat(4_000), "c".repeat(4_000)];
    const tooLong = ["a".repeat(4_001)];
    const tooMuch = [...atLimit, "x"];
    const deliverable = "交".repeat(4_000);
    const overlongDeliverable = deliverable + "付";
    const invalidInputs = [
      {
        inputs: tooLong,
        toolError: /\$\.tasks\[0\]\.inputs\[0\] is too long/,
        schedulerError: /Invalid a\.inputs\[0\]/,
      },
      {
        inputs: tooMuch,
        toolError: /12000 characters total; received 12001/,
        schedulerError: /12000 characters total/,
      },
    ];
    for (const { inputs, toolError, schedulerError } of invalidInputs) {
      const tasks = [{ ...task("a"), inputs }];
      assert.throws(
        () => scheduler.submit(tasks, "direct-invalid"),
        schedulerError,
      );
      const { result } = await submit(tasks);
      assert.equal(result.isError, true);
      assert.match(String(result.content), toolError);
    }
    const overlongTasks = [
      task("a"),
      task("b"),
      { ...task("c"), deliverable: overlongDeliverable },
    ];
    assert.throws(
      () => scheduler.submit(overlongTasks, "direct-invalid-deliverable"),
      /Invalid c\.deliverable/,
    );
    const { result: rejected } = await submit(overlongTasks);
    assert.equal(rejected.isError, true);
    assert.match(
      String(rejected.content),
      /\$\.tasks\[2\]\.deliverable is too long/,
    );
    assert.deepEqual(scheduler.list(), []);
    assert.deepEqual(started, []);

    const first = { ...task("a"), inputs: atLimit, deliverable };
    const second = task("b", ["a"]);
    const { result: submitted } = await submit([first, second]);
    assert.equal(submitted.isError, undefined, String(submitted.content));
    const { id: graphId, revision: expectedRevision } = JSON.parse(
      String(submitted.content),
    );
    const before = scheduler.get(graphId);
    assert.deepEqual(before.tasks[0]!.inputs, atLimit);
    assert.equal(before.tasks[0]!.deliverable, deliverable);
    const revise = (inputs: string[], deliverable = second.deliverable) =>
      registry.execute(
        "revise_graph",
        JSON.stringify({
          graphId,
          expectedRevision,
          tasks: [first, { ...second, inputs, deliverable }],
        }),
        ctx,
      );

    const tooLongRevision = await revise(tooLong);
    assert.equal(tooLongRevision.result.isError, true);
    assert.match(
      String(tooLongRevision.result.content),
      /\$\.tasks\[1\]\.inputs\[0\] is too long/,
    );
    const tooMuchRevision = await revise(tooMuch);
    assert.equal(tooMuchRevision.result.isError, true);
    assert.match(
      String(tooMuchRevision.result.content),
      /b\.inputs allows at most 12000 characters total/,
    );
    const rejectedRevision = await revise(atLimit, overlongDeliverable);
    assert.equal(rejectedRevision.result.isError, true);
    assert.match(
      String(rejectedRevision.result.content),
      /\$\.tasks\[1\]\.deliverable is too long/,
    );
    assert.deepEqual(scheduler.get(graphId), before);
    assert.deepEqual(started, ["a"]);

    const { result: revised } = await revise(atLimit, deliverable);
    assert.equal(revised.isError, undefined, String(revised.content));
    assert.deepEqual(scheduler.get(graphId).tasks[1]!.inputs, atLimit);
    assert.equal(scheduler.get(graphId).tasks[1]!.deliverable, deliverable);
    release();
    assert.equal((await scheduler.wait(graphId)).status, "completed");
  } finally {
    release();
    f.cleanup();
  }
});

test("different graphs share slots and hold overlapping writes until the first child finishes", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  try {
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      2,
      async (_graph, node) => {
        started.push(node.id);
        if (node.id === "a") await gate;
        return { result: node.id };
      },
    );
    const first = scheduler.submit(
      [{ ...task("a"), writeScope: ["src/file.ts"] }],
      "first",
    );
    const second = scheduler.submit(
      [{ ...task("b"), writeScope: ["src/file.ts"] }],
      "second",
    );
    const third = scheduler.submit(
      [{ ...task("c"), writeScope: ["src/other.ts"] }],
      "third",
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(started, ["a", "c"]);
    assert.equal(scheduler.hasRunningWriter("src/file.ts"), true);
    assert.equal(scheduler.get(second.id).tasks[0]!.status, "ready");
    assert.equal((await scheduler.wait(third.id)).status, "completed");
    release();
    assert.equal((await scheduler.wait(first.id)).status, "completed");
    assert.equal((await scheduler.wait(second.id)).status, "completed");
    assert.deepEqual(started, ["a", "c", "b"]);
  } finally {
    release();
    f.cleanup();
  }
});

test(
  "an invalid queued write scope fails that task and leaves other graphs runnable",
  { timeout: 5000 },
  async (t) => {
    const f = fixture();
    const firstCanExit = taskExitGate();
    t.after(() => {
      firstCanExit.resolve();
      f.cleanup();
    });
    const started: string[] = [];
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async (_graph, node) => {
        started.push(node.id);
        if (node.id === "first") await firstCanExit.promise;
        return { result: node.id };
      },
    );
    scheduler.submit([task("first")], "first");
    const independent = scheduler.submit([task("independent")], "independent");
    const invalid = scheduler.submit(
      [
        { ...task("stale"), writeScope: ["target"] },
        task("dependent", ["stale"]),
      ],
      "invalid",
    );
    symlinkSync("missing-target", path.join(f.root, "target"));
    firstCanExit.resolve();

    const [failed, completed] = await Promise.all([
      scheduler.wait(invalid.id),
      scheduler.wait(independent.id),
    ]);
    assert.equal(failed.status, "failed");
    assert.deepEqual(
      failed.tasks.map((node) => node.status),
      ["failed", "cancelled"],
    );
    assert.match(failed.tasks[0]!.error!, /write scope changed/);
    assert.equal(completed.status, "completed");
    assert.deepEqual(started, ["first", "independent"]);
    assert.deepEqual(
      f.session.getTaskGraphs().find((graph) => graph.id === failed.id),
      failed,
    );
  },
);

test(
  "an unrecorded dispatch fails the graph without starting a worker",
  { timeout: 5000 },
  async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    const store: TaskGraphStore = {
      getTaskGraphs: () => f.session.getTaskGraphs(),
      getUserPromptCount: () => f.session.getUserPromptCount(),
      appendTaskGraph(graph, mode) {
        if (graph.callId === "broken" && graph.revision === 2)
          throw new Error("ENOSPC");
        f.session.appendTaskGraph(graph, mode);
      },
    };
    const started: string[] = [];
    const scheduler = new TaskGraphScheduler(
      store,
      f.scope,
      1,
      async (_graph, node) => {
        started.push(node.id);
        return { result: node.id };
      },
    );
    const failed = scheduler.submit([task("unrecorded")], "broken");
    assert.equal(failed.status, "failed");
    assert.match(failed.persistenceError!, /revision 2: ENOSPC/);
    assert.equal(failed.revision, 1);
    assert.equal(failed.tasks[0]!.status, "cancelled");
    assert.deepEqual(await scheduler.wait(failed.id), failed);
    await scheduler.cancelAll();
    const prior = store.getTaskGraphs()[0]!;
    assert.equal(prior.revision, 1);
    assert.equal(prior.tasks[0]!.status, "ready");

    const independent = scheduler.submit([task("independent")], "independent");
    assert.equal((await scheduler.wait(independent.id)).status, "completed");
    assert.deepEqual(started, ["independent"]);
  },
);

test(
  "a completion journal failure keeps worker scopes until cleanup and withholds dependents",
  { timeout: 5000 },
  async (t) => {
    const f = fixture();
    const firstCanExit = taskExitGate();
    const siblingCanExit = taskExitGate();
    t.after(() => {
      firstCanExit.resolve();
      siblingCanExit.resolve();
      f.cleanup();
    });
    const store: TaskGraphStore = {
      getTaskGraphs: () => f.session.getTaskGraphs(),
      getUserPromptCount: () => f.session.getUserPromptCount(),
      appendTaskGraph(graph, mode) {
        if (graph.callId === "broken" && graph.revision === 4)
          throw new Error("ENOSPC");
        f.session.appendTaskGraph(graph, mode);
      },
    };
    const started: string[] = [];
    let siblingSignal: AbortSignal | undefined;
    const scheduler = new TaskGraphScheduler(
      store,
      f.scope,
      2,
      async (_graph, node, signal) => {
        started.push(node.id);
        if (node.id === "first") await firstCanExit.promise;
        if (node.id === "sibling") {
          siblingSignal = signal;
          await siblingCanExit.promise;
        }
        return { result: node.id };
      },
    );
    const broken = scheduler.submit(
      [
        task("first"),
        { ...task("sibling"), writeScope: ["shared-file"] },
        task("dependent", ["first"]),
      ],
      "broken",
    );
    const successor = scheduler.submit(
      [{ ...task("successor"), writeScope: ["shared-file"] }],
      "successor",
    );
    let returned = false;
    const waiting = scheduler.wait(broken.id).then((graph) => {
      returned = true;
      return graph;
    });
    await nextTurn();
    firstCanExit.resolve();
    await nextTurn();
    assert.equal(siblingSignal?.aborted, true);
    assert.equal(returned, false);
    assert.equal(scheduler.hasRunningWriter("shared-file"), true);
    assert.equal(scheduler.get(successor.id).tasks[0]!.status, "ready");
    assert.equal(
      store.getTaskGraphs().find((graph) => graph.id === broken.id)?.revision,
      3,
    );

    siblingCanExit.resolve();
    const [failed, completed] = await Promise.all([
      waiting,
      scheduler.wait(successor.id),
    ]);
    assert.equal(failed.status, "failed");
    assert.equal(failed.revision, 3);
    assert.match(failed.persistenceError!, /revision 4: ENOSPC/);
    assert.deepEqual(
      failed.tasks.map((node) => node.status),
      ["failed", "cancelled", "cancelled"],
    );
    assert.equal(failed.tasks[0]!.result, undefined);
    assert.equal(completed.status, "completed");
    assert.deepEqual(started, ["first", "sibling", "successor"]);
  },
);

test("a graph journal entry repairs an interrupted submit_graph tool result", async () => {
  const f = fixture();
  try {
    f.session.appendItems(
      [{ role: "user", content: "start graph" }],
      "user_prompt",
    );
    f.session.appendItems([
      {
        type: "function_call",
        call_id: "submit",
        name: "submit_graph",
        arguments: "{}",
      },
    ]);
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async () => new Promise(() => {}),
    );
    const graph = scheduler.submit([task("a")], "submit");
    const restored = SessionStore.open(f.session.filePath, {
      sessionsDir: f.sessionsDir,
    });
    assert.equal(restored.closeInterruptedToolCalls(), 1);
    const output = restored.getItems().at(-1);
    assert.equal("type" in output! && output.type, "function_call_output");
    assert.equal(
      JSON.parse((output as { output: string }).output).id,
      graph.id,
    );
    assert.equal(restored.closeInterruptedToolCalls(), 0);
  } finally {
    f.cleanup();
  }
});

test("a reopened session recovers an applied retry_graph call from the graph journal", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const scheduler = new TaskGraphScheduler(
    f.session,
    f.scope,
    1,
    async (_graph, node) => {
      if (!node.retryId) throw new Error("Initial failure");
      return { result: "Repaired" };
    },
  );
  const graph = scheduler.submit([task("a")], "submit");
  const failed = await scheduler.wait(graph.id);
  f.session.appendItems(
    [{ role: "user", content: "Retry the graph" }],
    "user_prompt",
  );
  const { id: requestId } = f.session.beginModelTurn(
    { id: "m", baseUrl: "https://example.test/v1" },
    1,
  ).request;
  const call = {
    id: "retry",
    name: "retry_graph",
    argumentsJson: JSON.stringify({
      graphId: graph.id,
      expectedRevision: failed.revision,
    }),
  };
  f.session.saveModelResponse(requestId, {
    output: [
      {
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: call.argumentsJson,
      },
    ],
    text: null,
    toolCalls: [call],
    latencyMs: 1,
    usage: normalizeUsage({}),
  });
  f.session.startToolCall(requestId, call.id);
  const registry = new ToolRegistry();
  for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
  const retried = await registry.execute(call.name, call.argumentsJson, {
    ...f.scope,
    callId: call.id,
    turn: 1,
  });
  assert.equal(retried.result.isError, undefined);
  const completed = await scheduler.wait(graph.id);
  assert.equal(completed.status, "completed");

  const reopened = SessionStore.open(f.session.filePath, {
    sessionsDir: f.sessionsDir,
  });
  assert.equal(reopened.closeInterruptedToolCalls(), 1);
  const output = reopened.getItems().at(-1);
  assert.ok(
    output && "type" in output && output.type === "function_call_output",
  );
  assert.deepEqual(JSON.parse(String(output.output)), {
    id: graph.id,
    status: "completed",
    revision: completed.revision,
    definitionRevision: completed.definitionRevision,
    tasks: [{ id: "a", status: "completed" }],
  });
  assert.equal(reopened.closeInterruptedToolCalls(), 0);
  reopened.rewindToUserMessage(1);
  assert.equal(reopened.getTaskGraphs()[0]?.status, "failed");
  assert.equal(reopened.getTaskGraphs()[0]?.retryCallId, undefined);
});

test(
  "cancellation reaches a bounded outcome for non-cooperative children while reserving write scopes",
  { timeout: 5000 },
  async (t) => {
    const f = fixture();
    const hungStarted = taskExitGate();
    const hungExit = taskExitGate();
    t.after(async () => {
      hungExit.resolve();
      f.cleanup();
    });
    const started: string[] = [];
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      2,
      async (_graph, node) => {
        started.push(node.id);
        if (node.id === "hung") {
          hungStarted.resolve();
          await hungExit.promise;
          return { result: "late" };
        }
        return { result: node.id };
      },
      { cancelGraceMs: 40 },
    );

    const first = scheduler.submit(
      [{ ...task("hung"), writeScope: ["shared.ts"] }],
      "hung",
    );
    await hungStarted.promise;
    await scheduler.cancelAll();

    const cancelled = scheduler.get(first.id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.tasks[0]!.status, "cancelled");
    assert.match(
      cancelled.tasks[0]!.error ?? "",
      /did not respond to cancellation within 40ms/,
    );
    assert.equal(scheduler.hasRunningWriter("shared.ts"), true);

    const overlapping = scheduler.submit(
      [{ ...task("overlap"), writeScope: ["shared.ts"] }],
      "overlap",
    );
    const independent = scheduler.submit(
      [{ ...task("other"), writeScope: ["other.ts"] }],
      "other",
    );
    assert.equal((await scheduler.wait(independent.id)).status, "completed");
    assert.equal(scheduler.get(overlapping.id).tasks[0]!.status, "ready");

    hungExit.resolve();
    assert.equal((await scheduler.wait(overlapping.id)).status, "completed");
    assert.equal(scheduler.hasRunningWriter("shared.ts"), false);
    assert.deepEqual(started, ["hung", "other", "overlap"]);
  },
);
