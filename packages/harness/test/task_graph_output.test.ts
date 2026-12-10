import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ToolRegistry, type ToolContext, type ToolResult } from "@axiom/core";
import { taskGraphDefaults, toolDefaults } from "@axiom/settings";
import { observeTaskCheck } from "../src/tasks/task_checks.ts";
import {
  TaskGraphScheduler,
  type TaskDefinition,
  type TaskGraphSnapshot,
} from "../src/tasks/task_graph.ts";
import {
  createConfirmGraphRepairTool,
  createTaskGraphTools,
} from "../src/tools/control/task_graph.ts";

const { maxOutputChars } = toolDefaults.registry;
const { maxResultPreviewChars } = taskGraphDefaults;

function task(id: string, dependsOn: string[] = []): TaskDefinition {
  return {
    id,
    goal: `Work ${id}`,
    dependsOn,
    inputs: ["Context"],
    deliverable: "Report",
    writeScope: [],
    acceptance: ["Report findings"],
    verification: ["Inspect report"],
  };
}

function fixture(
  t: TestContext,
  runTask: ConstructorParameters<typeof TaskGraphScheduler>[3],
  initial: TaskGraphSnapshot[] = [],
  maxSlots = 1,
) {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-graph-output-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scope = { connectedDirs: [root], tempDir: root };
  const scheduler = new TaskGraphScheduler(
    {
      getTaskGraphs: () => initial,
      getUserPromptCount: () => 1,
      appendTaskGraph() {},
    },
    scope,
    maxSlots,
    runTask,
  );
  const registry = new ToolRegistry().withTools(
    createTaskGraphTools(scheduler),
  );
  const call = async (
    tool: string,
    args: object,
    overrides: Partial<ToolContext> = {},
  ) => {
    const { result } = await registry.execute(tool, JSON.stringify(args), {
      ...scope,
      turn: 1,
      callId: "submit",
      ...overrides,
    });
    return result;
  };
  return { root, scheduler, call };
}

function parse(result: ToolResult) {
  assert.equal(result.isError, undefined, String(result.content));
  assert.ok(typeof result.content === "string");
  assert.ok(result.content.length <= maxOutputChars);
  assert.equal(result.truncated, false);
  return JSON.parse(result.content);
}

function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

test("graph tools preserve compact and detailed output when it fits", async (t) => {
  const definition = task("small");
  const { call } = fixture(t, async () => ({
    result: "Done",
    sessionPath: "child.jsonl",
  }));
  const submitted = parse(await call("submit_graph", { tasks: [definition] }));
  const graphId = submitted.id;
  assert.deepEqual(submitted, {
    id: graphId,
    revision: submitted.revision,
    definitionRevision: 1,
    status: "running",
    tasks: [{ id: "small", status: "running", dependsOn: [] }],
  });

  const waited = parse(await call("wait_graph", { graphId }));
  assert.deepEqual(waited, {
    id: graphId,
    revision: waited.revision,
    definitionRevision: 1,
    status: "completed",
    tasks: [
      {
        id: "small",
        status: "completed",
        dependsOn: [],
        result: "Done",
        sessionPath: "child.jsonl",
      },
    ],
  });
  const detailed = parse(await call("get_graph", { graphId }));
  assert.deepEqual(detailed, {
    ...waited,
    tasks: [{ ...definition, ...waited.tasks[0] }],
  });
  assert.deepEqual(
    parse(await call("get_graph", { graphId, taskId: "small" })),
    detailed,
  );
});

test(
  "wait_graph returns the first selected result and exposes only the remaining task IDs to wait for",
  { timeout: 5000 },
  async (t) => {
    const gates = new Map([
      ["fast", gate()],
      ["fails", gate()],
      ["slow", gate()],
    ]);
    const { call, scheduler } = fixture(
      t,
      async (_graph, node) => {
        await gates.get(node.id)!.pending;
        if (node.id === "fails") throw new Error("Check failed");
        return { result: node.id };
      },
      [],
      gates.size,
    );
    t.after(() => {
      for (const { release } of gates.values()) release();
    });

    const taskIds = [...gates.keys()];
    const { id: graphId } = parse(
      await call("submit_graph", { tasks: taskIds.map((id) => task(id)) }),
    );
    const invalid = await call("wait_graph", { graphId, waitFor: "any" });
    assert.equal(invalid.isError, true);
    assert.match(String(invalid.content), /requires taskIds/);
    assert.equal(scheduler.getMetrics(graphId)?.parentWaitCount, 0);

    let allReturned = false;
    const all = call("wait_graph", { graphId, taskIds }).then((result) => {
      allReturned = true;
      return result;
    });
    const waitForAny = (taskIds: string[], overrides?: Partial<ToolContext>) =>
      call("wait_graph", { graphId, taskIds, waitFor: "any" }, overrides);

    const first = waitForAny(taskIds);
    gates.get("fast")!.release();
    const ready = parse(await first);
    assert.equal(ready.status, "running");
    assert.equal(ready.wait.waitFor, "any");
    assert.equal(ready.wait.completed, true);
    assert.equal(ready.wait.succeeded, true);
    assert.deepEqual(ready.wait.remainingTaskIds, ["fails", "slow"]);
    assert.equal(ready.tasks[0]?.result, "fast");
    assert.equal(allReturned, false);

    const interrupt = new AbortController();
    const interrupted = waitForAny(ready.wait.remainingTaskIds, {
      interruptSignal: interrupt.signal,
    });
    interrupt.abort(new Error("A user message is queued."));
    const yielded = parse(await interrupted);
    assert.equal(yielded.wait.interruptedBy, "user_message");
    assert.equal(yielded.wait.completed, false);
    assert.deepEqual(yielded.wait.remainingTaskIds, ["fails", "slow"]);

    const next = waitForAny(yielded.wait.remainingTaskIds);
    gates.get("fails")!.release();
    const failed = parse(await next);
    assert.equal(failed.status, "running");
    assert.equal(failed.wait.completed, true);
    assert.equal(failed.wait.succeeded, false);
    assert.deepEqual(failed.wait.remainingTaskIds, ["slow"]);
    assert.match(failed.tasks[0]?.error, /Check failed/);
    assert.equal(allReturned, false);

    const last = waitForAny(failed.wait.remainingTaskIds);
    gates.get("slow")!.release();
    const final = parse(await last);
    assert.equal(final.status, "failed");
    assert.deepEqual(final.wait.remainingTaskIds, []);
    const allResults = parse(await all);
    assert.equal(allResults.wait.completed, true);
    assert.equal(allResults.wait.succeeded, false);
    assert.equal(scheduler.isObserved(graphId), false);
  },
);

test("wait_graph gives a resume command for paused graphs before waiting for any remaining tasks", async (t) => {
  const graphId = "0123456789abcdef";
  const paused: TaskGraphSnapshot = {
    id: graphId,
    callId: "restored",
    revision: 4,
    definitionRevision: 1,
    promptNumber: 1,
    createdAt: new Date().toISOString(),
    status: "paused",
    tasks: [
      { ...task("done"), status: "completed", result: "Ready to use" },
      { ...task("pending", ["done"]), status: "ready" },
    ],
  };
  const started: string[] = [];
  const { call, scheduler } = fixture(
    t,
    async (_graph, node) => {
      started.push(node.id);
      return { result: "Resumed" };
    },
    [paused],
  );
  const resumeCommand = `/graphs resume ${graphId}`;

  const partial = parse(
    await call("wait_graph", {
      graphId,
      taskIds: ["done", "pending"],
      waitFor: "any",
    }),
  );
  assert.equal(partial.status, "paused");
  assert.equal(partial.wait.completed, true);
  assert.deepEqual(partial.wait.remainingTaskIds, ["pending"]);
  assert.ok(partial.wait.note.includes(resumeCommand));

  const interrupt = new AbortController();
  interrupt.abort();
  const whole = parse(await call("wait_graph", { graphId }));
  const interrupted = parse(
    await call(
      "wait_graph",
      { graphId },
      { interruptSignal: interrupt.signal },
    ),
  );
  assert.equal(whole.wait.completed, false);
  assert.ok(whole.wait.note.includes(resumeCommand));
  assert.equal(interrupted.wait.completed, false);
  assert.equal(interrupted.wait.interruptedBy, "user_message");
  assert.ok(interrupted.wait.note.includes(resumeCommand));
  assert.deepEqual(started, []);

  scheduler.resume(graphId);
  const finished = parse(
    await call("wait_graph", {
      graphId,
      taskIds: partial.wait.remainingTaskIds,
      waitFor: "any",
    }),
  );
  assert.equal(finished.wait.completed, true);
  assert.deepEqual(finished.wait.remainingTaskIds, []);
  assert.equal(finished.wait.note, undefined);
  assert.deepEqual(started, ["pending"]);
});

test("get_graph recovers complete definitions and evidence for single oversized tasks", async (t) => {
  for (const largeField of ["requiredChecks", "writeScope"]) {
    await t.test(largeField, async (t) => {
      const { pending, release } = gate();
      t.after(release);
      const { call, root, scheduler } = fixture(t, async (_graph, node) => {
        await pending;
        return {
          result: "Verified",
          evidence: {
            artifacts: [
              {
                path: node.requiredArtifacts![0]!,
                revision: "artifact-revision",
              },
            ],
            checks: node.requiredChecks!.map(({ command, cwd }, index) => ({
              command,
              cwd: cwd!,
              callId: `check-${index}`,
              exitCode: 0,
            })),
          },
        };
      });
      const largeCommand = '"\\😀x'.repeat(1_600);
      const definition: TaskDefinition = {
        ...task("large"),
        writeScope:
          largeField === "writeScope"
            ? [
                "out",
                ...Array.from(
                  { length: 100 },
                  (_, index) =>
                    `${"a".repeat(200)}/${"b".repeat(200)}/${index}`,
                ),
              ]
            : ["out"],
        requiredArtifacts: ["out/report.txt"],
        requiredChecks:
          largeField === "requiredChecks"
            ? Array.from({ length: 5 }, (_, index) => ({
                command: `# ${index} ${largeCommand}`,
              }))
            : [{ command: "true" }],
      };
      const { id: graphId } = parse(
        await call("submit_graph", { tasks: [definition] }),
      );
      const running = scheduler.get(graphId);
      assert.ok(JSON.stringify(running.tasks[0]).length > maxOutputChars);
      assert.deepEqual(parse(await call("get_graph", { graphId })), {
        id: graphId,
        revision: running.revision,
        definitionRevision: running.definitionRevision,
        status: "running",
        tasks: [{ id: "large", status: "running", dependsOn: [] }],
        detailsOmitted: true,
      });

      const args = { graphId, taskId: "large" };
      const first = parse(await call("get_graph", args));
      assert.equal(typeof first.nextContinuation, "string");
      release();
      await scheduler.wait(graphId);
      const stale = await call("get_graph", {
        ...args,
        continuation: first.nextContinuation,
      });
      assert.equal(stale.isError, true);
      assert.match(String(stale.content), /continuation is stale or invalid/);

      const chunks: string[] = [];
      let continuation: string | undefined;
      do {
        const page = parse(await call("get_graph", { ...args, continuation }));
        assert.equal(page.taskId, "large");
        assert.equal(page.status, "completed");
        assert.ok(
          typeof page.taskJsonChunk === "string" &&
            page.taskJsonChunk.length > 0,
        );
        assert.doesNotMatch(page.taskJsonChunk, /[\uD800-\uDFFF]/u);
        chunks.push(page.taskJsonChunk);
        assert.notEqual(
          page.nextContinuation,
          continuation,
          "continuation must advance",
        );
        continuation = page.nextContinuation;
      } while (continuation !== undefined);
      assert.ok(chunks.length > 1);
      const completed = scheduler.get(graphId).tasks[0]!;
      assert.equal(
        completed.requiredArtifacts![0],
        path.join(root, "out/report.txt"),
      );
      // Attempt times are display-only and never reach the model.
      const { startedAt, finishedAt, ...modelVisible } = completed;
      assert.equal(typeof startedAt, "string");
      assert.equal(typeof finishedAt, "string");
      assert.doesNotMatch(chunks.join(""), /startedAt|finishedAt/);
      assert.deepEqual(
        JSON.parse(chunks.join("")),
        JSON.parse(JSON.stringify(modelVisible)),
      );
    });
  }
});

test("escaped results trigger bounded summaries and preserve interrupted waits", async (t) => {
  const { pending, release } = gate();
  const { pending: started, release: markStarted } = gate();
  t.after(release);
  const result = "\u0001".repeat(maxResultPreviewChars);
  const { call, scheduler } = fixture(t, async (_graph, node) => {
    if (node.id === "last") {
      markStarted();
      await pending;
    }
    return { result };
  });
  const tasks = [
    ...Array.from({ length: 6 }, (_, index) => task(`task-${index}`)),
    task("last", ["task-5"]),
  ];
  assert.ok(6 * result.length < maxOutputChars);
  assert.ok(
    JSON.stringify(Array.from({ length: 6 }, () => ({ result }))).length >
      maxOutputChars,
  );
  const { id: graphId } = parse(await call("submit_graph", { tasks }));
  await started;

  const snapshot = scheduler.get(graphId);
  const retried = parse(await call("submit_graph", { tasks }));
  assert.equal(retried.detailsOmitted, true);
  assert.equal(retried.revision, snapshot.revision);
  const revised = parse(
    await call("revise_graph", {
      graphId,
      tasks,
      expectedRevision: snapshot.definitionRevision,
    }),
  );
  assert.equal(revised.detailsOmitted, true);
  assert.ok(revised.revision > snapshot.revision);
  assert.equal(revised.definitionRevision, revised.revision);

  const interrupt = new AbortController();
  const waiting = call(
    "wait_graph",
    { graphId },
    { interruptSignal: interrupt.signal },
  );
  interrupt.abort();
  const interrupted = parse(await waiting);
  assert.equal(interrupted.detailsOmitted, true);
  assert.equal(interrupted.status, "running");
  assert.deepEqual(
    interrupted.tasks,
    tasks.map(({ id, dependsOn }) => ({
      id,
      dependsOn,
      status: id === "last" ? "running" : "completed",
    })),
  );
  assert.equal(interrupted.wait.completed, false);
  assert.equal(interrupted.wait.interruptedBy, "user_message");
  assert.ok(interrupted.wait.elapsedMs >= 0);
  assert.match(interrupted.wait.note, /A user message is queued/);
  const detail = parse(await call("get_graph", { graphId, taskId: "task-0" }));
  assert.equal(detail.tasks[0].result, result);

  const cancelling = call("cancel_graph", { graphId });
  release();
  const cancelled = parse(await cancelling);
  assert.equal(cancelled.detailsOmitted, true);
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(parse(await call("wait_graph", { graphId })), cancelled);
});

test("graph outputs include persistence failures in detailed and bounded responses", async (t) => {
  const graphId = "0123456789abcdef";
  const persistenceError = "Could not save task graph revision 10: disk full";
  const { call } = fixture(
    t,
    async () => assert.fail("unexpected task execution"),
    [
      {
        id: graphId,
        callId: "old-submit",
        revision: 9,
        definitionRevision: 1,
        promptNumber: 1,
        createdAt: new Date().toISOString(),
        status: "failed",
        persistenceError,
        tasks: Array.from({ length: 6 }, (_, index) => ({
          ...task(`task-${index}`),
          status: "completed",
          result: "\u0001".repeat(maxResultPreviewChars),
        })),
      },
    ],
  );
  const detail = parse(await call("get_graph", { graphId, taskId: "task-0" }));
  assert.equal(detail.persistenceError, persistenceError);
  const bounded = parse(await call("wait_graph", { graphId }));
  assert.equal(bounded.detailsOmitted, true);
  assert.equal(bounded.persistenceError, persistenceError);
});

test("observeTaskCheck shows the runner's output when exitCode=0 checks are rejected", async () => {
  const heldOpen = await observeTaskCheck(
    { command: "npm test", cwd: "/tmp", callId: "call-1" },
    async () => "rev-1",
    () => true,
    () => ({
      content:
        "[exec_command | exit_code=0, 12ms]\nall tests passed\n[exec_command: a background process kept the output open after the command exited.]",
      isError: false,
      meta: { exitCode: 0, outputHeldOpen: true },
    }),
  );
  assert.equal("error" in heldOpen.attempt, true);
  if ("error" in heldOpen.attempt) {
    assert.match(
      heldOpen.attempt.error,
      /background process kept the output open/i,
    );
    assert.match(heldOpen.attempt.error, /all tests passed/);
  }

  const missingCallId = await observeTaskCheck(
    { command: "npm test", cwd: "/tmp" },
    async () => "rev-1",
    () => true,
    () => ({
      content: "[exec_command | exit_code=0, 5ms]\nok",
      isError: false,
      meta: { exitCode: 0 },
    }),
  );
  assert.equal("error" in missingCallId.attempt, true);
  if ("error" in missingCallId.attempt) {
    assert.match(missingCallId.attempt.error, /did not complete successfully/);
  }
});

test("confirm_graph_repair distinguishes pre-execution rejections from post-check graph changes", async (t) => {
  const sourceId = "1111111111111111";
  const repairId = "2222222222222222";
  const now = new Date().toISOString();
  const graphs: TaskGraphSnapshot[] = [
    {
      id: sourceId,
      callId: "c1",
      revision: 2,
      definitionRevision: 1,
      promptNumber: 1,
      createdAt: now,
      status: "failed",
      tasks: [{ ...task("t1"), status: "failed", retryId: "retry-1" }],
    },
    {
      id: repairId,
      callId: "c2",
      revision: 2,
      definitionRevision: 1,
      promptNumber: 1,
      createdAt: now,
      status: "completed",
      tasks: [{ ...task("r1"), status: "completed", retryId: "retry-1" }],
    },
  ];
  const { root, scheduler } = fixture(
    t,
    async () => ({ result: "ok" }),
    graphs,
  );
  let execCount = 0;
  let mutateSourceDuringCheck = false;
  const registry = new ToolRegistry().register({
    name: "exec_command",
    description: "stub",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
    execute: () => {
      execCount++;
      if (mutateSourceDuringCheck) {
        // Simulate the original graph changing while integration verification ran.
        (scheduler as any).graphs.set(sourceId, {
          ...scheduler.get(sourceId),
          tasks: [{ ...task("t1"), status: "failed", retryId: "retry-2" }],
        });
      }
      return { content: "integration check output ok", meta: { exitCode: 0 } };
    },
  });
  const confirmTool = createConfirmGraphRepairTool(scheduler, registry)!;
  registry.register(confirmTool);
  const ctx = { connectedDirs: [root], tempDir: root, turn: 1 };

  // Pre-execution validation failure: command never ran.
  const preFail = await registry.execute(
    "confirm_graph_repair",
    JSON.stringify({
      graphId: sourceId,
      repairGraphId: sourceId,
      taskIds: ["t1"],
      integrationCheck: { command: "npm test" },
    }),
    ctx,
  );
  assert.equal(execCount, 0);
  assert.equal(preFail.result.isError, true);
  assert.match(
    String(preFail.result.content),
    /separate completed repair graph is required/,
  );

  // Post-execution graph mutation: command ran and passed, confirmation was not recorded.
  mutateSourceDuringCheck = true;
  const postFail = await registry.execute(
    "confirm_graph_repair",
    JSON.stringify({
      graphId: sourceId,
      repairGraphId: repairId,
      taskIds: ["t1"],
      integrationCheck: { command: "npm test" },
    }),
    ctx,
  );
  assert.equal(execCount, 1);
  assert.equal(postFail.result.isError, true);
  assert.match(
    String(postFail.result.content),
    /integration check ran and passed.*NOT recorded.*integration check output ok/s,
  );
});
