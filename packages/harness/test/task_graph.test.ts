import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  existsSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  ToolRegistry,
  type PermissionMode,
  type ToolDefinition,
} from "@axiom/core";
import {
  childTaskSessionPath,
  createTaskRunner,
} from "../src/tasks/task_runner.ts";
import type { TaskRuntimeEvent } from "../src/tasks/task_graph_metrics.ts";
import { sha256 } from "../src/tools/files/fs_utils.ts";
import {
  TaskGraphScheduler,
  validateTaskGraph,
  type TaskDefinition,
  type TaskGraphSnapshot,
  type TaskGraphStore,
} from "../src/tasks/task_graph.ts";
import { SessionStore } from "../src/session/session.ts";
import { formatGraphNotice } from "../src/prompts/tasks.ts";
import type { SessionRecord } from "../src/session/session_records.ts";
import { WorkspaceChanges } from "../src/changes/workspace_changes.ts";
import { createTaskGraphTools } from "../src/tools/control/task_graph.ts";
import { createTaskVerifier } from "../src/tasks/task_verifier.ts";
import { supportsSandboxedCommands } from "../src/tools/command/exec_command.ts";
import { taskPermission } from "../src/tasks/task_checks.ts";

function node(
  id: string,
  dependsOn: string[] = [],
  writeScope: string[] = [],
): TaskDefinition {
  return {
    id,
    goal: `Implement ${id}`,
    dependsOn,
    inputs: [],
    deliverable: `Result ${id}`,
    writeScope,
    acceptance: ["Produces result"],
    verification: ["Inspect output"],
  };
}
function fixture(
  parentDir = os.tmpdir(),
  permission: PermissionMode = "read-write",
) {
  const root = mkdtempSync(path.join(parentDir, "axiom-dag-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    permission,
    modelId: "m",
    sessionsDir,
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

function stream(events: unknown[]): Response {
  const bytes = new TextEncoder().encode(
    events
      .map(
        (event) =>
          `event: ${(event as { type: string }).type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
      )
      .join(""),
  );
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

const childFinal = {
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: "Task complete" }],
};
const childCall = (name: string, id: string, args: object) => ({
  type: "function_call",
  call_id: id,
  name,
  arguments: JSON.stringify(args),
});

function releaseGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

async function runAcceptance(
  t: TestContext,
  f: ReturnType<typeof fixture>,
  definition: TaskDefinition,
  turns: (unknown[] | (() => unknown[]))[],
  { virtualized = true } = {},
) {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  let firstRequest: { tools: ToolDefinition[]; input: unknown } | undefined;
  globalThis.fetch = (async (_input, init) => {
    firstRequest ??= JSON.parse(String(init?.body));
    const next = turns[requests++];
    return stream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: typeof next === "function" ? next() : (next ?? [childFinal]),
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ]);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    f.cleanup();
  });

  const started: string[] = [];
  const events: TaskRuntimeEvent[] = [];
  const changes = new WorkspaceChanges({
    sessionFile: f.session.filePath,
    connectedDirs: () => f.session.connectedDirs,
  });
  const runner = createTaskRunner({
    parent: f.session,
    workspaceChanges: changes,
    tools: { virtualized },
    model: () => ({
      id: "m",
      baseUrl: "https://example.test/v1",
      apiKey: "key",
    }),
  });
  const scheduler = new TaskGraphScheduler(
    f.session,
    f.scope,
    2,
    (graph, task, signal) => {
      started.push(task.id);
      return task.id === definition.id
        ? runner(graph, task, signal, (event) => events.push(event))
        : Promise.resolve({ result: "consumed artifact" });
    },
  );
  const registry = new ToolRegistry();
  for (const tool of createTaskGraphTools(
    scheduler,
    createTaskVerifier({
      parent: f.session,
      virtualized,
      workspaceChanges: changes,
    }),
  ))
    registry.register(tool);
  const ctx = { ...f.scope, turn: 1, callId: "required-evidence" };
  const submitted = await registry.execute(
    "submit_graph",
    JSON.stringify({ tasks: [definition, node("consumer", [definition.id])] }),
    ctx,
  );
  assert.equal(
    submitted.result.isError,
    undefined,
    String(submitted.result.content),
  );
  const graphId = JSON.parse(String(submitted.result.content)).id as string;
  const result = await scheduler.wait(graphId);
  const child = SessionStore.open(
    childTaskSessionPath(f.session, graphId, definition.id),
    { sessionsDir: f.sessionsDir },
  );
  t.after(() => rmSync(child.header.tempDir, { recursive: true, force: true }));
  const detailed = await registry.execute(
    "get_graph",
    JSON.stringify({ graphId }),
    ctx,
  );
  return {
    result,
    started,
    events,
    requests,
    firstRequest,
    child,
    changes,
    registry,
    detailed: JSON.parse(String(detailed.result.content)),
  };
}

function sessionRecords(child: SessionStore) {
  return readFileSync(child.filePath, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as SessionRecord);
}

function automaticChecks(child: SessionStore) {
  return sessionRecords(child).filter((record) => record.type === "task_check");
}

function childScratchPath(f: ReturnType<typeof fixture>): string {
  const sessions = path.join(f.sessionsDir, ".agents", f.session.header.id);
  const transcript = readdirSync(sessions).find((file) =>
    file.endsWith(".jsonl"),
  )!;
  const firstLine = readFileSync(path.join(sessions, transcript), "utf8").split(
    "\n",
    1,
  )[0]!;
  return JSON.parse(firstLine).tempDir;
}

test("retry uses a fresh child transcript even after the parent rewinds", async (t) => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () =>
    stream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: requests++ === 0 ? [] : [childFinal],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ])) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    f.cleanup();
  });
  const makeScheduler = () =>
    new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      createTaskRunner({
        parent: f.session,
        model: () => ({
          id: "m",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        }),
      }),
    );
  f.session.appendItems([{ role: "user", content: "Start" }], "user_prompt");
  const scheduler = makeScheduler();
  const graph = scheduler.submit([node("worker")], "submit");
  const failed = await scheduler.wait(graph.id);
  assert.equal(failed.status, "failed");
  const originalPath = childTaskSessionPath(f.session, graph.id, "worker");
  const originalTranscript = readFileSync(originalPath, "utf8");
  const openChild = (filePath: string) => {
    const child = SessionStore.open(filePath, { sessionsDir: f.sessionsDir });
    t.after(() =>
      rmSync(child.header.tempDir, { recursive: true, force: true }),
    );
    return child;
  };
  openChild(originalPath);

  f.session.appendItems(
    [{ role: "user", content: "Try again" }],
    "user_prompt",
  );
  await scheduler.retry(graph.id, failed.revision);
  const completed = await scheduler.wait(graph.id);
  assert.equal(completed.status, "completed", completed.tasks[0]?.error);
  const retryPath = childTaskSessionPath(
    f.session,
    graph.id,
    "worker",
    completed.tasks[0]?.retryId,
  );
  assert.equal(completed.tasks[0]?.sessionPath, retryPath);
  assert.notEqual(retryPath, originalPath);
  const retryChild = openChild(retryPath);
  const prompt = String(retryChild.getUserPrompts()[0]);
  assert.ok(
    prompt.includes(`Previous attempt failed:\n${failed.tasks[0]?.error}`),
  );
  assert.equal(readFileSync(originalPath, "utf8"), originalTranscript);

  f.session.rewindToUserMessage(2);
  const rewound = makeScheduler();
  assert.equal(rewound.get(graph.id).status, "failed");
  await rewound.retry(graph.id, failed.revision);
  const retriedAgain = await rewound.wait(graph.id);
  assert.equal(retriedAgain.status, "completed", retriedAgain.tasks[0]?.error);
  const freshPath = retriedAgain.tasks[0]!.sessionPath!;
  assert.notEqual(freshPath, retryPath);
  assert.equal(existsSync(retryPath), true);
  openChild(freshPath);
  assert.equal(requests, 3);
});

test(
  "a task blocker returns graph waits early and a correlated reply resumes the same child attempt",
  { timeout: 5000 },
  async (t) => {
    const f = fixture();
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    const question = "May I use the offline fixture?";
    globalThis.fetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      assert.ok(
        body.tools.some(
          ({ name }: { name: string }) => name === "report_task_blocker",
        ),
      );
      requests.push(JSON.stringify(body.input));
      return stream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output:
              requests.length === 1
                ? [
                    childCall("report_task_blocker", "blocked", { question }),
                    childCall("read", "premature-read", {
                      files: [{ path: "fixture.json" }],
                    }),
                  ]
                : [childFinal],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
      ]);
    }) as typeof fetch;
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      createTaskRunner({
        parent: f.session,
        model: () => ({
          id: "m",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        }),
      }),
    );
    t.after(async () => {
      await scheduler.cancelAll();
      globalThis.fetch = originalFetch;
      for (const graph of scheduler.list())
        for (const task of graph.tasks) {
          const childPath = childTaskSessionPath(
            f.session,
            graph.id,
            task.id,
            task.retryId,
          );
          if (existsSync(childPath))
            rmSync(
              SessionStore.open(childPath, { sessionsDir: f.sessionsDir })
                .header.tempDir,
              { recursive: true, force: true },
            );
        }
      f.cleanup();
    });
    const registry = new ToolRegistry().withTools(
      createTaskGraphTools(scheduler),
    );
    const graph = scheduler.submit(
      [node("worker"), node("downstream", ["worker"])],
      "submit",
    );
    const other = scheduler.submit([node("other")], "submit-other");
    const execute = async (tool: string, args: object, callId = tool) =>
      (
        await registry.execute(tool, JSON.stringify(args), {
          ...f.scope,
          turn: 1,
          callId,
        })
      ).result;
    const call = async (tool: string, args: object, callId?: string) => {
      const result = await execute(tool, args, callId);
      assert.equal(result.isError, undefined, String(result.content));
      return JSON.parse(String(result.content));
    };
    const waits = await Promise.all([
      call("wait_graph", { graphId: graph.id }),
      call("wait_graph", {
        graphId: graph.id,
        taskIds: ["downstream"],
        waitFor: "any",
      }),
      call("wait_graph", { graphId: other.id }),
    ]);
    const task = scheduler.get(graph.id).tasks[0]!;
    const blockerId = task.blocker?.id;
    assert.ok(blockerId);
    for (const { wait } of waits) {
      assert.equal(wait.completed, false);
      assert.equal(wait.interruptedBy, "task_blocker");
      assert.deepEqual(wait.blockers, [
        { graphId: graph.id, taskId: "worker", blockerId, question },
      ]);
    }
    assert.equal(task.status, "running");
    assert.equal(requests.length, 1);
    const reply = {
      graphId: graph.id,
      taskId: "worker",
      message: "Use the offline fixture.",
    };
    const wrong = await execute(
      "message_task",
      { ...reply, blockerId: "fedcba9876543210" },
      "wrong-blocker",
    );
    assert.equal(wrong.isError, true);
    await call(
      "message_task",
      { ...reply, message: "Keep the original checks." },
      "general-note",
    );
    assert.equal(scheduler.pendingBlockers()[0]?.blockerId, blockerId);
    assert.equal(requests.length, 1);
    const { messageId } = await call(
      "message_task",
      { ...reply, blockerId },
      "parent-reply",
    );
    assert.deepEqual(scheduler.pendingBlockers(), []);
    await scheduler.waitAll();
    const saved = SessionStore.open(f.session.filePath, {
      sessionsDir: f.sessionsDir,
    });
    const finished = saved.getTaskGraphs().find(({ id }) => id === graph.id)!;
    assert.equal(finished.tasks[0]?.status, "completed");
    assert.equal(finished.tasks[0]?.retryId, task.retryId);
    assert.equal(finished.tasks[0]?.blocker?.replyMessageId, messageId);
    const messages = finished.tasks[0]!.messages!;
    assert.equal(
      messages.find((m) => m.callId === "general-note")?.replyTo,
      undefined,
    );
    assert.deepEqual(messages.find((m) => m.id === messageId)?.replyTo, {
      id: blockerId,
      question: finished.tasks[0]!.blocker!.question,
    });
    assert.equal(
      finished.tasks[0]?.messages?.find(({ id }) => id === messageId)?.status,
      "delivered",
    );
    assert.ok(
      requests[1]!.includes(
        `Reply from the parent session to blocker ${blockerId}:\\nUse the offline fixture.`,
      ),
    );
    assert.match(requests[1]!, /Keep the original checks/);
    assert.match(requests[1]!, /reply_queued/);
    assert.match(
      requests[1]!,
      /Tool call skipped because it was issued after report_task_blocker/,
    );
  },
);

test(
  "cancelling a graph releases a child awaiting a blocker reply",
  { timeout: 5000 },
  async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async (_graph, _task, _signal, _event, _mailbox, reportBlocker) => {
        await reportBlocker("Which fixture should I use?");
        assert.fail("The cancelled child received a reply");
      },
    );
    const graph = scheduler.submit([node("worker")], "submit");
    await scheduler.wait(graph.id, undefined, undefined, {
      returnOnBlocker: true,
    });
    await scheduler.cancelAll();
    const final = scheduler.get(graph.id);
    assert.equal(final.status, "cancelled");
    assert.equal(final.tasks[0]?.status, "cancelled");
    assert.equal(
      final.tasks[0]?.blocker?.question,
      "Which fixture should I use?",
    );
    assert.deepEqual(scheduler.pendingBlockers(), []);
  },
);

test(
  "wait_graph can wait past a seen blocker and still wake for a new one",
  { timeout: 5000 },
  async (t) => {
    const f = fixture();
    const finish = releaseGate();
    const reportNext = releaseGate();
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      3,
      async (_graph, task, signal, _event, _mailbox, reportBlocker) => {
        if (task.id === "first") await reportBlocker("First question");
        else if (task.id === "later") {
          await reportNext.promise;
          signal.throwIfAborted();
          await reportBlocker("Later question");
        } else await finish.promise;
        return { result: "Done" };
      },
    );
    t.after(async () => {
      finish.resolve();
      reportNext.resolve();
      await scheduler.cancelAll();
      f.cleanup();
    });
    scheduler.submit([node("first")], "first");
    scheduler.submit([node("later")], "later");
    const independent = scheduler.submit([node("work")], "independent");
    const registry = new ToolRegistry().withTools(
      createTaskGraphTools(scheduler),
    );
    const wait = async (seenBlockerIds: string[] = []) => {
      const { result } = await registry.execute(
        "wait_graph",
        JSON.stringify({
          graphId: independent.id,
          taskIds: ["work"],
          waitFor: "any",
          seenBlockerIds,
        }),
        { ...f.scope, turn: 1 },
      );
      assert.equal(result.isError, undefined, String(result.content));
      return JSON.parse(String(result.content)).wait;
    };
    const first = await wait();
    const seen = [first.blockers[0].blockerId];
    const waiting = wait(seen);
    reportNext.resolve();
    const later = await waiting;
    assert.deepEqual(
      later.blockers.map(({ question }: { question: string }) => question),
      ["Later question"],
    );
    seen.push(later.blockers[0].blockerId);
    const finishing = wait(seen);
    finish.resolve();
    const completed = await finishing;
    assert.equal(completed.completed, true);
    assert.equal(completed.interruptedBy, undefined);
  },
);

test(
  "wait_graph reports the captured blocker if a concurrent reply resolves it",
  { timeout: 5000 },
  async (t) => {
    const f = fixture();
    const finish = releaseGate();
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async (_graph, _task, _signal, _event, _mailbox, reportBlocker) => {
        await reportBlocker("Which fixture?");
        await finish.promise;
        return { result: "Done" };
      },
    );
    t.after(async () => {
      finish.resolve();
      await scheduler.cancelAll();
      f.cleanup();
    });
    const graph = scheduler.submit([node("worker")], "submit");
    let blockerId: string | undefined;
    scheduler.subscribe(({ tasks }) => {
      const blocker = tasks[0]?.blocker;
      if (!blocker || blockerId) return;
      blockerId = blocker.id;
      scheduler.sendMessage(
        graph.id,
        "worker",
        "Use the offline fixture",
        "reply",
        blockerId,
      );
    });
    const registry = new ToolRegistry().withTools(
      createTaskGraphTools(scheduler),
    );
    const { result } = await registry.execute(
      "wait_graph",
      JSON.stringify({ graphId: graph.id }),
      { ...f.scope, turn: 1 },
    );
    assert.equal(result.isError, undefined, String(result.content));
    const { status, wait } = JSON.parse(String(result.content));
    assert.equal(status, "running");
    assert.equal(wait.completed, false);
    assert.equal(wait.interruptedBy, "task_blocker");
    assert.deepEqual(wait.blockers, []);
    assert.ok(blockerId);
    assert.deepEqual(wait.resolvedBlockerIds, [blockerId]);
  },
);

test(
  "message_task delivers parent instructions before the next model request and after the active tool",
  { timeout: 5000 },
  async (t) => {
    const f = fixture();
    const originalFetch = globalThis.fetch;
    const toolStarted = releaseGate();
    const releaseTool = releaseGate();
    const requests: unknown[] = [];
    globalThis.fetch = (async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)).input);
      const output =
        requests.length === 1 ? [childCall("hold", "hold", {})] : [childFinal];
      return stream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output,
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
      ]);
    }) as typeof fetch;
    const runner = createTaskRunner({
      parent: f.session,
      model: () => ({
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "key",
      }),
      controlTools: [
        {
          name: "hold",
          description: "Wait for the test to release this tool",
          parameters: { type: "object", properties: {} },
          async execute(_args, ctx) {
            toolStarted.resolve();
            await releaseTool.promise;
            assert.equal(ctx.interruptSignal, undefined);
            assert.equal(ctx.signal?.aborted, false);
            return { content: "Existing tool finished" };
          },
        },
      ],
    });
    const scheduler = new TaskGraphScheduler(f.session, f.scope, 1, runner);
    t.after(async () => {
      releaseTool.resolve();
      await scheduler.cancelAll();
      globalThis.fetch = originalFetch;
      f.cleanup();
    });
    const registry = new ToolRegistry().withTools(
      createTaskGraphTools(scheduler),
    );
    const graph = scheduler.submit([node("worker")], "submit");
    const call = async (args: object, callId: string) => {
      const { result } = await registry.execute(
        "message_task",
        JSON.stringify({ graphId: graph.id, taskId: "worker", ...args }),
        { ...f.scope, turn: 1, callId },
      );
      assert.equal(result.isError, undefined, String(result.content));
      return JSON.parse(String(result.content));
    };
    await call({ message: "Use the local fixture" }, "before-first-request");
    await toolStarted.promise;
    assert.equal(requests.length, 1);
    assert.match(JSON.stringify(requests[0]), /Use the local fixture/);

    const args = {
      message: `Read the updated field name\n${"x".repeat(140)} after the preview`,
    };
    const queued = await call(args, "parent-clarification");
    assert.equal(queued.status, "queued");
    assert.deepEqual(await call(args, "parent-clarification"), queued);
    assert.equal(
      (await call({ messageId: queued.messageId }, "peek")).status,
      "queued",
    );
    assert.equal(requests.length, 1);
    releaseTool.resolve();
    const completed = await scheduler.wait(graph.id);
    assert.equal(completed.status, "completed", completed.tasks[0]?.error);
    assert.equal(requests.length, 2);
    assert.equal(
      JSON.stringify(requests[1]).match(/Read the updated field name/g)?.length,
      1,
    );
    assert.match(JSON.stringify(requests[1]), /Existing tool finished/);
    assert.equal(
      (await call({ messageId: queued.messageId }, "confirm")).status,
      "delivered",
    );

    const child = SessionStore.open(completed.tasks[0]!.sessionPath!, {
      sessionsDir: f.sessionsDir,
    });
    t.after(() =>
      rmSync(child.header.tempDir, { recursive: true, force: true }),
    );
    assert.match(
      String(child.getUserPrompts().at(-1)),
      /Message from the parent session:\nRead the updated field name\nx+ after the preview/,
    );
    assert.equal(
      f.session
        .getDeliveredTaskMessageIds(graph.id, completed.tasks[0]!)
        ?.has(queued.messageId),
      true,
    );
    const reopened = SessionStore.open(f.session.filePath, {
      sessionsDir: f.sessionsDir,
    });
    const savedMessage = reopened
      .getTaskGraphs()[0]
      ?.tasks[0]?.messages?.at(-1);
    assert.equal(savedMessage?.status, "delivered");
    assert.equal(savedMessage.preview?.length, 120);
    assert.match(
      savedMessage.preview ?? "",
      /^Read the updated field name x+…$/,
    );
  },
);

test("a queued task message becomes undelivered when its attempt ends and never enters a retry", async (t) => {
  const f = fixture();
  const firstAttempt = releaseGate();
  const scheduler = new TaskGraphScheduler(
    f.session,
    f.scope,
    1,
    async (_graph, task, _signal, _report, mailbox) => {
      if (!task.retryId) {
        await firstAttempt.promise;
        throw new Error("Attempt ended before delivery");
      }
      assert.equal(mailbox.size, 0);
      return { result: "Retry complete" };
    },
  );
  t.after(async () => {
    firstAttempt.resolve();
    await scheduler.cancelAll();
    f.cleanup();
  });
  const graph = scheduler.submit([node("worker")], "submit");
  const message = scheduler.sendMessage(
    graph.id,
    "worker",
    "Only for the current attempt",
    "send",
  );
  firstAttempt.resolve();
  const failed = await scheduler.wait(graph.id);
  assert.equal(failed.status, "failed");
  assert.equal(
    scheduler.getMessage(graph.id, "worker", message.id).status,
    "undelivered",
  );
  assert.throws(
    () => scheduler.sendMessage(graph.id, "worker", "Already ended", "late"),
    /no longer accepting/,
  );

  await scheduler.retry(graph.id, failed.revision);
  assert.equal((await scheduler.wait(graph.id)).status, "completed");
  assert.deepEqual(scheduler.getMessage(graph.id, "worker", message.id), {
    ...message,
    status: "undelivered",
  });
});

for (const recheck of ["when queried", "on next restart"] as const) {
  test(`task message recovery rechecks an unreadable journal ${recheck}`, (t) => {
    const f = fixture();
    t.after(f.cleanup);
    const graphId = "0123456789abcdef";
    const graph: TaskGraphSnapshot = {
      id: graphId,
      callId: "submit",
      revision: 1,
      definitionRevision: 1,
      promptNumber: 0,
      createdAt: new Date().toISOString(),
      status: "running",
      tasks: [
        {
          ...node("worker"),
          status: "running",
          messages: [
            { id: "q_received", callId: "first", status: "queued" },
            { id: "q_missed", callId: "second", status: "queued" },
          ],
        },
        {
          ...node("not_started"),
          status: "running",
          messages: [{ id: "q_no_file", callId: "third", status: "queued" }],
        },
      ],
    };
    f.session.appendTaskGraph(graph);
    const child = SessionStore.create({
      filePath: childTaskSessionPath(f.session, graphId, "worker"),
      sessionsDir: f.sessionsDir,
      connectedDirs: [f.root],
      modelId: "m",
      permission: "read-only",
    });
    t.after(() =>
      rmSync(child.header.tempDir, { recursive: true, force: true }),
    );
    child.appendItems(
      [{ role: "user", content: "Received before exit" }],
      "user_prompt",
      ["q_received"],
    );
    const reopen = () =>
      SessionStore.open(f.session.filePath, { sessionsDir: f.sessionsDir });
    const restore = () =>
      new TaskGraphScheduler(reopen(), f.scope, 2, async () =>
        assert.fail("Interrupted task started again"),
      );
    const backup = `${child.filePath}.backup`;
    renameSync(child.filePath, backup);
    mkdirSync(child.filePath);
    const interrupted = restore();
    assert.equal(interrupted.get(graphId).status, "failed");
    assert.equal(
      interrupted.getMessage(graphId, "worker", "q_received").status,
      "unconfirmed",
    );
    assert.equal(
      interrupted.getMessage(graphId, "not_started", "q_no_file").status,
      "undelivered",
    );
    assert.equal(
      reopen().getTaskGraphs()[0]?.tasks[0]?.messages?.[0]?.status,
      "unconfirmed",
    );

    rmSync(child.filePath, { recursive: true });
    renameSync(backup, child.filePath);
    assert.equal(
      JSON.parse(
        String(reopen().getInterruptedToolResult("first", true).content),
      ).status,
      "delivered",
    );
    const scheduler = recheck === "on next restart" ? restore() : interrupted;
    if (recheck === "on next restart")
      assert.equal(
        scheduler.get(graphId).tasks[0]?.messages?.[0]?.status,
        "delivered",
      );
    assert.equal(
      scheduler.getMessage(graphId, "worker", "q_received").status,
      "delivered",
    );
    assert.equal(
      scheduler.getMessage(graphId, "worker", "q_missed").status,
      "undelivered",
    );
    assert.deepEqual(
      reopen()
        .getTaskGraphs()[0]
        ?.tasks[0]?.messages?.map(({ status }) => status),
      ["delivered", "undelivered"],
    );
  });
}

test("missing required artifact gives retry feedback and never starts the dependent", async (t) => {
  const f = fixture();
  const artifact = path.join(f.root, "missing.txt");
  const { result, started, requests, child } = await runAcceptance(
    t,
    f,
    { ...node("producer", [], [artifact]), requiredArtifacts: [artifact] },
    [],
  );
  assert.deepEqual(started, ["producer"]);
  assert.deepEqual(
    result.tasks.map((task) => task.status),
    ["failed", "cancelled"],
  );
  assert.match(
    result.tasks[0]!.error!,
    /verification_failed: Required artifact .*missing\.txt/,
  );
  assert.ok(requests > 1);
  assert.ok(
    child
      .getItems()
      .some(
        (item) =>
          "role" in item &&
          item.role === "user" &&
          String(item.content).includes("Ensure it exists as a regular file"),
      ),
  );
});

test("a child reports one activity per tool call and automatic required check", async (t) => {
  const { result, events } = await runAcceptance(
    t,
    fixture(),
    { ...node("producer"), requiredChecks: [{ command: "true" }] },
    [
      [
        childCall("exec_command", "probe", {
          command: "printf ok",
          purpose: "Probe the workspace",
        }),
      ],
      [
        childCall("read", "files", {
          files: [
            { path: "src/a.ts" },
            { path: "src/nested/b.ts" },
            { path: "c.ts" },
            { path: "d.ts" },
          ],
        }),
      ],
      [childCall("list_dir", "list", { path: "src/nested/" })],
    ],
  );
  assert.equal(result.status, "completed", result.tasks[0]?.error);
  assert.equal(
    events.filter(
      (event) => typeof event === "object" && event.type === "turn_end",
    ).length,
    4,
  );
  assert.deepEqual(
    events.filter(
      (event) => typeof event !== "string" && event.type !== "turn_end",
    ),
    [
      { type: "model", id: "m" },
      { type: "tool", kind: "exec", text: "Probe the workspace" },
      {
        type: "tool",
        kind: "read",
        text: "Read 4 files · a.ts, b.ts, c.ts…",
      },
      { type: "tool", kind: "read", text: "List nested" },
      // The harness runs the check through exec_command without a second event.
      { type: "tool", kind: "check", text: "Required check · true" },
    ],
  );
  assert.ok(events.includes("model_start"));
});

test("a known failed check is reported before retrying it on the next submission", async (t) => {
  const command = "printf 'check failed' >&2; exit 3";
  const { result, started, child } = await runAcceptance(
    t,
    fixture(),
    { ...node("producer"), requiredChecks: [{ command }] },
    [[childCall("exec_command", "check", { command })]],
  );
  assert.deepEqual(started, ["producer"]);
  assert.deepEqual(
    result.tasks.map((task) => task.status),
    ["failed", "cancelled"],
  );
  assert.match(result.tasks[0]!.error!, /exit code 3[\s\S]*check failed/);
  assert.equal(result.tasks[0]!.evidence, undefined);
  assert.deepEqual(
    automaticChecks(child).map((check) => [
      check.turn,
      check.result.meta?.exitCode,
    ]),
    [[3, 3]],
  );
});

test(
  "required checks fail before requesting the model if the child has no command tool",
  { skip: supportsSandboxedCommands() },
  async (t) => {
    const { result, requests } = await runAcceptance(
      t,
      fixture(),
      { ...node("producer"), requiredChecks: [{ command: "true" }] },
      [],
      { virtualized: false },
    );
    assert.match(result.tasks[0]!.error!, /no exec_command tool/);
    assert.equal(requests, 0);
  },
);

test("a child's permission follows the parent's current permission and never exceeds it", () => {
  const scoped = { writeScope: ["/workspace/out"] };
  const unscoped = { writeScope: [] };
  assert.equal(
    taskPermission("bypass-permissions", unscoped),
    "bypass-permissions",
  );
  assert.equal(taskPermission("read-write", scoped), "read-write");
  assert.equal(taskPermission("read-write", unscoped), "read-only");
  assert.equal(taskPermission("read-only", scoped), "read-only");
});

test("a read-only parent cannot start a task with a write scope", async (t) => {
  const f = fixture(undefined, "read-only");
  t.after(() => f.cleanup());
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return new Response("{}", { status: 500 });
  });
  const runner = createTaskRunner({
    parent: f.session,
    tools: { virtualized: true },
    model: () => ({
      id: "m",
      baseUrl: "https://example.test/v1",
      apiKey: "key",
    }),
  });
  const scheduler = new TaskGraphScheduler(f.session, f.scope, 1, runner);
  const graph = scheduler.submit(
    [node("producer", [], [path.join(f.root, "output")])],
    "read-only-parent",
  );
  const result = await scheduler.wait(graph.id);
  assert.equal(result.status, "failed");
  assert.match(result.tasks[0]!.error!, /permission is read-only/);
  assert.equal(requests, 0);
});

test("verification uses the parent's current permission, not a saved child header", async (t) => {
  const f = fixture();
  const { result, child } = await runAcceptance(
    t,
    f,
    {
      ...node("producer", [], [path.join(f.root, "output")]),
      requiredChecks: [{ command: "true" }],
    },
    [[childFinal]],
  );
  assert.equal(result.status, "completed", result.tasks[0]?.error);
  const [header, ...records] = readFileSync(child.filePath, "utf8").split("\n");
  writeFileSync(
    child.filePath,
    [
      JSON.stringify({
        ...JSON.parse(header!),
        permission: "bypass-permissions",
      }),
      ...records,
    ].join("\n"),
  );
  const verify = createTaskVerifier({ parent: f.session, virtualized: true });
  const verified = await verify(
    result,
    result.tasks[0]!,
    1,
    undefined,
    () => true,
  );
  const statuses = verified.verification.checks.map((check) => check.status);
  assert.equal(statuses.length, 1);
  assert.notEqual(statuses[0], "failed");
});

for (const virtualized of [false, true]) {
  test(
    `acceptance evidence is reused and only the changed input's check reruns (${virtualized ? "Docker execution" : "local sandbox"})`,
    { skip: !virtualized && !supportsSandboxedCommands() },
    async (t) => {
      const f = fixture();
      const artifact = path.join(f.root, "bundle.txt");
      const shared = path.join(f.root, "shared.cfg");
      const independent = path.join(f.root, "independent.cfg");
      writeFileSync(artifact, "accepted bundle");
      writeFileSync(shared, "shared input");
      writeFileSync(independent, "independent input");
      const checks = [
        { command: "test -s shared.cfg", inputs: [shared] },
        { command: "test -s independent.cfg", inputs: [independent] },
      ];
      const { result, started, child, registry, requests } =
        await runAcceptance(
          t,
          f,
          {
            ...node("producer", [], [artifact]),
            requiredArtifacts: [artifact],
            requiredChecks: checks,
          },
          [[childFinal]],
          { virtualized },
        );
      assert.equal(result.status, "completed", result.tasks[0]?.error);
      assert.deepEqual(started, ["producer", "consumer"]);
      assert.equal(requests, 1);
      const args = { graphId: result.id, taskId: "producer" };
      const execute = (name: string, args: object) =>
        registry.execute(name, JSON.stringify(args), { ...f.scope, turn: 1 });
      const waited = await execute("wait_graph", {
        graphId: result.id,
        taskIds: ["producer"],
        waitFor: "any",
      });
      const evidence = result.tasks[0]!.evidence!;
      assert.equal(evidence.artifacts[0]?.revision, sha256("accepted bundle"));
      assert.deepEqual(
        JSON.parse(String(waited.result.content)).tasks[0].evidence,
        evidence,
      );
      const notice = formatGraphNotice(result, (text) => text);
      assert.ok(notice.includes(evidence.artifacts[0]!.revision));
      for (const proof of evidence.checks) {
        assert.ok(notice.includes(proof.command));
        assert.ok(notice.includes(proof.callId));
      }
      assert.equal(automaticChecks(child).length, 2);

      const unchanged = await execute("verify_task", args);
      assert.equal(
        unchanged.result.isError,
        false,
        String(unchanged.result.content),
      );
      const readReport = (outcome: typeof unchanged) =>
        JSON.parse(String(outcome.result.content));
      assert.deepEqual(
        readReport(unchanged).checks,
        evidence.checks.map(({ callId }, index) => ({
          index,
          status: "reused",
          callId,
        })),
      );
      assert.deepEqual(automaticChecks(f.session), []);

      writeFileSync(shared, "changed shared input");
      const changed = await execute("verify_task", args);
      assert.equal(
        changed.result.isError,
        false,
        String(changed.result.content),
      );
      const rerun = readReport(changed).checks;
      assert.deepEqual(
        rerun.map(({ status }: { status: string }) => status),
        ["rerun", "reused"],
      );
      assert.notEqual(rerun[0].callId, evidence.checks[0]!.callId);
      assert.equal(rerun[1].callId, evidence.checks[1]!.callId);
      assert.deepEqual(
        automaticChecks(f.session).map(({ command, callId }) => ({
          command,
          callId,
        })),
        [{ command: checks[0]!.command, callId: rerun[0].callId }],
      );
      const persisted = SessionStore.open(f.session.filePath, {
        sessionsDir: f.sessionsDir,
      }).getTaskGraphs()[0]!.tasks[0]!.evidence!;
      assert.equal(persisted.checks[0]!.callId, rerun[0].callId);
      assert.deepEqual(persisted.artifacts, evidence.artifacts);
      assert.deepEqual(
        readReport(await execute("verify_task", args)).checks.map(
          ({ status }: { status: string }) => status,
        ),
        ["reused", "reused"],
      );

      writeFileSync(shared, "");
      const failed = await execute("verify_task", args);
      assert.equal(failed.result.isError, true);
      assert.deepEqual(
        readReport(failed).checks.map(
          ({ status }: { status: string }) => status,
        ),
        ["failed", "reused"],
      );
      assert.deepEqual(
        automaticChecks(f.session).map(({ command }) => command),
        [checks[0]!.command, checks[0]!.command],
      );
      const afterFailure = SessionStore.open(f.session.filePath, {
        sessionsDir: f.sessionsDir,
      }).getTaskGraphs()[0]!.tasks[0]!.evidence!;
      assert.deepEqual(afterFailure.checks, [evidence.checks[1]]);
    },
  );
}

test(
  "Docker verification defers overlapping writes and reserves only the declared paths on retry",
  { timeout: 5000 },
  async (t) => {
    const f = fixture();
    const artifact = path.join(f.root, "artifact.txt");
    const input = path.join(f.root, "mode.txt");
    const independent = path.join(f.root, "independent.txt");
    writeFileSync(artifact, "accepted");
    writeFileSync(input, "initial");
    const check = {
      command:
        "if grep -qx overwrite mode.txt; then printf overwritten > artifact.txt; fi",
      inputs: [input],
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      stream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [childFinal],
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        },
      ])) as typeof fetch;
    const runner = createTaskRunner({
      parent: f.session,
      tools: { virtualized: true },
      model: () => ({
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "key",
      }),
    });
    const consumerStarted = releaseGate();
    const releaseConsumer = releaseGate();
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      2,
      async (graph, task, signal) => {
        if (task.id === "producer") return runner(graph, task, signal);
        if (task.id === "consumer") {
          writeFileSync(artifact, "owned by consumer");
          consumerStarted.resolve();
          await releaseConsumer.promise;
        }
        return { result: "Done" };
      },
    );
    t.after(async () => {
      releaseConsumer.resolve();
      await scheduler.cancelAll();
      globalThis.fetch = originalFetch;
      f.cleanup();
    });
    const graph = scheduler.submit(
      [
        {
          ...node("producer", [], [artifact]),
          requiredArtifacts: [artifact],
          requiredChecks: [check],
        },
        node("consumer", ["producer"], [artifact]),
      ],
      "submit",
    );
    const verifier = createTaskVerifier({
      parent: f.session,
      virtualized: true,
    });
    let queuedGraphId: string | undefined;
    let queueAfterReservation = false;
    const registry = new ToolRegistry().withTools(
      createTaskGraphTools(scheduler, (graph, task, turn, signal, reserve) =>
        verifier(graph, task, turn, signal, () => {
          const reserved = reserve();
          if (reserved && queueAfterReservation) {
            const queued = scheduler.submit(
              [
                node("overlap", [], [artifact]),
                node("independent", [], [independent]),
              ],
              "during-verification",
            );
            queuedGraphId = queued.id;
            assert.deepEqual(
              queued.tasks.map(({ status }) => status),
              ["ready", "running"],
            );
          }
          return reserved;
        }),
      ),
    );
    const verify = async () =>
      (
        await registry.execute(
          "verify_task",
          JSON.stringify({ graphId: graph.id, taskId: "producer" }),
          { ...f.scope, turn: 1 },
        )
      ).result;
    await consumerStarted.promise;
    const child = SessionStore.open(
      childTaskSessionPath(f.session, graph.id, "producer"),
      { sessionsDir: f.sessionsDir },
    );
    t.after(() =>
      rmSync(child.header.tempDir, { recursive: true, force: true }),
    );

    writeFileSync(input, "overwrite\n");
    const deferred = await verify();
    assert.equal(deferred.isError, true);
    assert.equal(
      JSON.parse(String(deferred.content)).checks[0].status,
      "deferred",
    );
    assert.equal(readFileSync(artifact, "utf8"), "owned by consumer");
    assert.deepEqual(automaticChecks(f.session), []);

    releaseConsumer.resolve();
    await scheduler.wait(graph.id);
    writeFileSync(input, "safe\n");
    queueAfterReservation = true;
    const rerun = await verify();
    assert.equal(rerun.isError, false, String(rerun.content));
    assert.equal(JSON.parse(String(rerun.content)).checks[0].status, "rerun");
    assert.equal(automaticChecks(f.session).length, 1);
    assert.ok(queuedGraphId);
    assert.equal((await scheduler.wait(queuedGraphId)).status, "completed");
  },
);

test("a large wait_graph retains per-task evidence summaries and full evidence stays readable", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const revision = "a".repeat(64);
  const tasks = Array.from({ length: 16 }, (_, index) => ({
    ...node(`task${index}`),
    requiredChecks: Array.from({ length: 12 }, (_, check) => ({
      command: `printf '%s' '${"long evidence ".repeat(25)} ${index}:${check}'`,
    })),
  }));
  const scheduler = new TaskGraphScheduler(
    f.session,
    f.scope,
    4,
    async (_graph, task) => ({
      result: "Checked",
      evidence: {
        artifacts: [],
        checks: task.requiredChecks!.map((check, index) => ({
          command: check.command,
          cwd: check.cwd!,
          callId: `check-${index}`,
          exitCode: 0,
          revision,
        })),
      },
    }),
  );
  const graph = scheduler.submit(tasks, "submit");
  const registry = new ToolRegistry().withTools(
    createTaskGraphTools(scheduler),
  );
  const ctx = { ...f.scope, turn: 1 };
  const { result: waited } = await registry.execute(
    "wait_graph",
    JSON.stringify({ graphId: graph.id }),
    ctx,
  );
  assert.equal(waited.truncated, false);
  const response = JSON.parse(String(waited.content));
  assert.equal(response.status, "completed");
  assert.equal(response.evidenceOmitted, true);
  assert.equal(response.tasks.length, 16);
  for (const { evidenceSummary } of response.tasks) {
    assert.equal(evidenceSummary.checkCount, 12);
    assert.equal(evidenceSummary.check.callId, "check-0");
    assert.equal(evidenceSummary.check.revision, revision);
    assert.match(evidenceSummary.check.commandPreview, /…$/);
  }
  const { result: detail } = await registry.execute(
    "get_graph",
    JSON.stringify({ graphId: graph.id, taskId: "task0" }),
    ctx,
  );
  const full = JSON.parse(String(detail.content)).tasks[0].evidence.checks;
  assert.equal(full.length, 12);
  assert.equal(full[0].command, tasks[0]!.requiredChecks[0]!.command);
});

const readOnlyProbe = {
  workspace_access: "read_only",
  allow_stale_reads: true,
  purpose: "Inspect the command environment",
};

for (const scoped of [false, true]) {
  const scope = scoped ? "with assigned paths" : "with an empty write scope";
  test(`ordinary child ${scope} keeps scope-based permissions`, async (t) => {
    const { child, result, firstRequest } = await runAcceptance(
      t,
      fixture(),
      node("producer", [], scoped ? ["output.txt"] : []),
      [[childFinal]],
    );
    assert.equal(result.status, "completed", result.tasks[0]?.error);
    assert.equal(child.header.permission, scoped ? "read-write" : "read-only");
    assert.ok(firstRequest);
    for (const name of ["write", "edit"])
      assert.equal(
        firstRequest.tools.some((tool) => tool.name === name),
        scoped,
      );
  });

  for (const virtualized of [false, true]) {
    const backend = virtualized ? "virtualized" : "host";
    test(`bypass child ${scope} inherits writable tools and direct Bash on ${backend}`, async (t) => {
      const permission = "bypass-permissions";
      const f = fixture(os.tmpdir(), permission);
      const output = () =>
        path.join(scoped ? f.root : childScratchPath(f), "output.txt");
      const blocked = path.join(f.root, "blocked.txt");
      const shellFile = path.join(f.root, "shell.txt");
      const command = "printf direct > shell.txt";
      const { child, result, firstRequest, changes, registry } =
        await runAcceptance(
          t,
          f,
          {
            ...node("producer", [], scoped ? [output()] : []),
            requiredChecks: [
              { command },
              { command: "test -s shell.txt", inputs: [shellFile] },
            ],
          },
          [
            [
              childCall("write", "blocked", {
                path: blocked,
                content: "denied",
              }),
            ],
            () => [
              childCall("write", "write", {
                path: output(),
                content: "before",
              }),
            ],
            () => [
              childCall("edit", "edit", {
                files: [
                  {
                    path: output(),
                    edits: [{ old_text: "before", new_text: "after" }],
                  },
                ],
              }),
            ],
            [
              childCall("exec_command", "direct", {
                command,
                ...readOnlyProbe,
              }),
            ],
            [childFinal],
          ],
          { virtualized },
        );
      assert.equal(result.status, "completed", result.tasks[0]?.error);
      assert.equal(child.header.permission, permission);
      assert.ok(firstRequest);
      const shell = firstRequest.tools.find(
        (tool) => tool.name === "exec_command",
      );
      assert.ok(shell);
      assert.match(shell.description, /Run Bash directly/);
      assert.doesNotMatch(
        JSON.stringify(shell.parameters),
        /workspace_access|sandbox_permissions/,
      );
      const prompt = JSON.stringify(firstRequest.input);
      assert.match(prompt, /Permission: bypass-permissions/);
      assert.match(
        prompt,
        /Bash runs directly and can write outside that scope/,
      );
      assert.doesNotMatch(
        prompt,
        /Local checks use the read-only command sandbox/,
      );
      const calls = sessionRecords(child).filter(
        (record) => record.type === "tool_result",
      );
      const call = (id: string) =>
        calls.find(({ callId }) => callId === id)?.result;
      assert.match(
        String(call("blocked")?.content),
        /outside this task's write scope/,
      );
      assert.equal(existsSync(blocked), false);
      assert.equal(readFileSync(output(), "utf8"), "after");
      assert.equal(readFileSync(shellFile, "utf8"), "direct");
      assert.equal(call("direct")?.meta?.commandPermission, permission);
      assert.ok(
        String(call("direct")?.content).includes(
          `exec_command (${permission}, ${backend})`,
        ),
      );
      assert.equal(result.tasks[0]?.evidence?.checks[0]?.callId, "direct");
      assert.deepEqual(
        automaticChecks(child).map(
          ({ result }) => result.meta?.commandPermission,
        ),
        [permission],
      );
      assert.equal(changes.sessionReport().untrackedCommands, 2);

      writeFileSync(shellFile, "changed input");
      const verified = await registry.execute(
        "verify_task",
        JSON.stringify({ graphId: result.id, taskId: "producer" }),
        { ...f.scope, turn: 2 },
      );
      assert.equal(
        verified.result.isError,
        false,
        String(verified.result.content),
      );
      assert.deepEqual(
        automaticChecks(f.session).map(
          ({ result }) => result.meta?.commandPermission,
        ),
        [permission],
      );
      assert.equal(readFileSync(shellFile, "utf8"), "changed input");
    });
  }
}

test(
  "a local child rejects a shell command without read-only access and accepts a stale-read probe",
  { skip: !supportsSandboxedCommands() },
  async (t) => {
    const { child, result } = await runAcceptance(
      t,
      fixture(),
      node("producer"),
      [
        [
          childCall("exec_command", "reserved", {
            command: "true",
          }),
        ],
        [
          childCall("exec_command", "probe", {
            command: "printf probe-ok",
            ...readOnlyProbe,
          }),
        ],
        [childFinal],
      ],
      { virtualized: false },
    );
    const outputFor = (callId: string) =>
      child
        .getItems()
        .find(
          (item) =>
            "type" in item &&
            item.type === "function_call_output" &&
            item.call_id === callId,
        );
    assert.match(
      JSON.stringify(outputFor("reserved")),
      /local child tasks can only run exec_command with workspace_access=read_only/,
    );
    assert.match(JSON.stringify(outputFor("probe")), /exit_code=0.*probe-ok/);
    assert.equal(result.status, "completed");
  },
);

test(
  "a local child reuses a passing strict read-only check",
  { skip: !supportsSandboxedCommands() },
  async (t) => {
    const f = fixture();
    const command = "printf probe-ok";
    const { result, started, child, requests } = await runAcceptance(
      t,
      f,
      { ...node("producer"), requiredChecks: [{ command }] },
      [
        [childCall("exec_command", "probe", { command, ...readOnlyProbe })],
        [
          childCall("exec_command", "check", {
            command,
            workspace_access: "read_only",
          }),
          childCall("exec_command", "other-read", {
            command: "printf another-probe",
            workspace_access: "read_only",
          }),
        ],
        [childFinal],
      ],
      { virtualized: false },
    );
    assert.equal(result.status, "completed", result.tasks[0]?.error);
    assert.deepEqual(started, ["producer", "consumer"]);
    const [proof] = result.tasks[0]!.evidence!.checks;
    assert.match(proof!.revision!, /^[a-f0-9]{64}$/);
    assert.deepEqual(proof, {
      command,
      cwd: realpathSync(f.root),
      callId: "check",
      exitCode: 0,
      revision: proof!.revision,
    });
    assert.equal(requests, 3);
    assert.deepEqual(automaticChecks(child), []);
  },
);

const supportsDockerReadOnly =
  process.platform === "linux" &&
  existsSync("/usr/local/bin/axiom-readonly-exec");

test(
  "a Docker child automatically checks the final state after a stale-read probe",
  { skip: !supportsDockerReadOnly },
  async (t) => {
    const command = "printf probe-ok";
    const { child, result, requests, started } = await runAcceptance(
      t,
      fixture("/dev/shm"),
      { ...node("producer"), requiredChecks: [{ command }] },
      [
        [childCall("exec_command", "probe", { command, ...readOnlyProbe })],
        [childFinal],
      ],
    );
    assert.ok(
      child
        .getItems()
        .some(
          (item) =>
            "type" in item &&
            item.type === "function_call_output" &&
            item.call_id === "probe" &&
            /exit_code=0[\s\S]*probe-ok/.test(String(item.output)),
        ),
    );
    assert.equal(result.status, "completed", result.tasks[0]?.error);
    assert.equal(requests, 2);
    assert.deepEqual(started, ["producer", "consumer"]);
    const checks = automaticChecks(child);
    assert.equal(checks.length, 1);
    assert.equal(checks[0]?.result.meta?.exitCode, 0);
    assert.match(
      String(checks[0]?.result.content),
      /exec_command \(session read-only; environment read-write\)/,
    );
    assert.equal(
      result.tasks[0]?.evidence?.checks[0]?.callId,
      checks[0]?.callId,
    );
  },
);

test(
  "a Docker child's strict read-only check records evidence",
  { skip: !supportsDockerReadOnly },
  async (t) => {
    const command = "printf probe-ok";
    const { result, started } = await runAcceptance(
      t,
      fixture("/dev/shm"),
      { ...node("producer"), requiredChecks: [{ command }] },
      [
        [
          childCall("exec_command", "check", {
            command,
            workspace_access: "read_only",
          }),
        ],
      ],
    );
    assert.equal(result.status, "completed");
    assert.deepEqual(started, ["producer", "consumer"]);
    assert.equal(result.tasks[0]!.evidence?.checks[0]?.callId, "check");
  },
);

test(
  "child acceptance runs missing and stale checks and persists evidence for the final artifact",
  { skip: !supportsSandboxedCommands() },
  async (t) => {
    const fixtureDir = mkdtempSync(path.join(os.tmpdir(), "axiom-dag-alias-"));
    t.after(() => rmSync(fixtureDir, { recursive: true, force: true }));
    const alias = path.join(fixtureDir, "alias");
    symlinkSync(realpathSync(fixtureDir), alias, "dir");
    const f = fixture(alias);
    const root = realpathSync(f.root);
    const artifact = path.join(root, "artifact.txt");
    const command = "test -s artifact.txt";
    const checks = [
      { command, cwd: root },
      { command: "test -f artifact.txt", cwd: root },
    ];
    const { result, started, child, detailed, requests } = await runAcceptance(
      t,
      f,
      {
        ...node("producer", [], [root]),
        requiredArtifacts: [artifact],
        requiredChecks: [checks[0]!, { command: checks[1]!.command }],
      },
      [
        [childCall("write", "write", { path: artifact, content: "original" })],
        [
          childCall("exec_command", "first-check", {
            ...checks[0]!,
            workspace_access: "read_only",
          }),
        ],
        [
          childCall("edit", "edit", {
            files: [
              {
                path: artifact,
                edits: [{ old_text: "original", new_text: "final" }],
              },
            ],
          }),
        ],
        [childFinal],
      ],
      { virtualized: false },
    );
    assert.deepEqual(started, ["producer", "consumer"]);
    assert.equal(result.status, "completed", result.tasks[0]?.error);
    assert.equal(requests, 4);
    const recorded = automaticChecks(child);
    assert.deepEqual(
      recorded.map(({ command, cwd }) => ({ command, cwd })),
      checks,
    );
    const evidence = {
      artifacts: [{ path: artifact, revision: sha256("final") }],
      checks: recorded.map(({ command, cwd, callId }, index) => ({
        command,
        cwd,
        callId,
        exitCode: 0,
        revision: result.tasks[0]!.evidence!.checks[index]?.revision,
      })),
    };
    for (const { revision } of evidence.checks)
      assert.match(revision!, /^[a-f0-9]{64}$/);
    assert.deepEqual(result.tasks[0]!.evidence, evidence);
    assert.deepEqual(detailed.tasks[0].requiredArtifacts, [artifact]);
    assert.deepEqual(detailed.tasks[0].requiredChecks, checks);
    assert.deepEqual(detailed.tasks[0].evidence, evidence);
    assert.deepEqual(
      SessionStore.open(f.session.filePath, {
        sessionsDir: f.sessionsDir,
      }).getTaskGraphs()[0]!.tasks[0]!.evidence,
      evidence,
    );
  },
);

test(
  "an automatic check sends diagnostics and reruns after the child repairs the files",
  { skip: !supportsSandboxedCommands() },
  async (t) => {
    const f = fixture();
    const artifact = path.join(f.root, "artifact.txt");
    const command =
      "grep -qx good artifact.txt || { printf 'Expected good\\n' >&2; exit 3; }";
    const { result, started, child, requests } = await runAcceptance(
      t,
      f,
      { ...node("producer", [], [artifact]), requiredChecks: [{ command }] },
      [
        [childCall("write", "write", { path: artifact, content: "bad\n" })],
        [childFinal],
        [
          childCall("edit", "repair", {
            files: [
              {
                path: artifact,
                edits: [{ old_text: "bad", new_text: "good" }],
              },
            ],
          }),
        ],
        [childFinal],
      ],
      { virtualized: false },
    );
    assert.equal(result.status, "completed", result.tasks[0]?.error);
    assert.equal(requests, 4);
    assert.deepEqual(started, ["producer", "consumer"]);
    assert.ok(
      child
        .getItems()
        .some(
          (item) =>
            "role" in item &&
            item.role === "user" &&
            /exit code 3[\s\S]*Expected good/.test(String(item.content)),
        ),
    );
    const recorded = automaticChecks(child);
    assert.deepEqual(
      recorded.map((entry) => entry.result.meta?.exitCode),
      [3, 0],
    );
    assert.equal(
      result.tasks[0]?.evidence?.checks[0]?.callId,
      recorded[1]?.callId,
    );
  },
);

test("a child can write and edit its own scratch files without invalidating a passed check", async (t) => {
  const f = fixture();
  const required = { command: "test -f artifact.txt" };
  writeFileSync(path.join(f.root, "artifact.txt"), "artifact");
  const scratchFile = () => path.join(childScratchPath(f), "check.txt");
  const { result, child, requests } = await runAcceptance(
    t,
    f,
    { ...node("producer", [], ["artifact.txt"]), requiredChecks: [required] },
    [
      [childCall("exec_command", "check", required)],
      () => [
        childCall("write", "scratch-write", {
          path: scratchFile(),
          content: "before",
        }),
      ],
      () => [
        childCall("edit", "scratch-edit", {
          files: [
            {
              path: scratchFile(),
              edits: [{ old_text: "before", new_text: "after" }],
            },
          ],
        }),
      ],
      [childFinal],
    ],
  );
  assert.equal(result.status, "completed", result.tasks[0]?.error);
  assert.equal(requests, 4);
  assert.equal(result.tasks[0]?.evidence?.checks[0]?.callId, "check");
  assert.equal(
    readFileSync(path.join(child.header.tempDir, "check.txt"), "utf8"),
    "after",
  );
});

test(
  "changes to a declared check input outside write scope require new evidence",
  { skip: !supportsSandboxedCommands() },
  async (t) => {
    const f = fixture();
    const dependency = path.join(f.root, "dependency.txt");
    writeFileSync(dependency, "ready");
    const command = "test -s dependency.txt";
    const { result, child } = await runAcceptance(
      t,
      f,
      {
        ...node("producer", [], ["artifact.txt"]),
        requiredChecks: [{ command, inputs: [dependency] }],
      },
      [
        [
          childCall("exec_command", "check", {
            command,
            workspace_access: "read_only",
          }),
        ],
        () => {
          writeFileSync(dependency, "updated input");
          return [childFinal];
        },
      ],
      { virtualized: false },
    );
    assert.equal(result.status, "completed", result.tasks[0]?.error);
    const recorded = automaticChecks(child);
    assert.equal(recorded.length, 1);
    assert.equal(
      result.tasks[0]?.evidence?.checks[0]?.callId,
      recorded[0]?.callId,
    );
  },
);

test("a child batch edit checks every target before modifying its permitted files", async (t) => {
  const f = fixture();
  const allowed = path.join(f.root, "allowed.txt");
  const outside = path.join(f.root, "outside.txt");
  writeFileSync(allowed, "before");
  writeFileSync(outside, "before");
  const change = {
    edits: [{ old_text: "before", new_text: "blocked" }],
  };
  const { result, child } = await runAcceptance(
    t,
    f,
    node("producer", [], [allowed]),
    [
      [childCall("read", "read-allowed", { files: [{ path: allowed }] })],
      [
        childCall("edit", "outside", {
          files: [
            { path: allowed, ...change },
            { path: outside, ...change },
          ],
        }),
      ],
      [
        childCall("edit", "inside", {
          files: [
            {
              path: allowed,
              edits: [{ old_text: "before", new_text: "allowed" }],
            },
          ],
        }),
      ],
      [childFinal],
    ],
  );
  assert.equal(result.status, "completed");
  assert.ok(
    child
      .getItems()
      .some(
        (item) =>
          "type" in item &&
          item.type === "function_call_output" &&
          item.call_id === "outside" &&
          String(item.output).includes("outside this task's write scope"),
      ),
  );
  assert.equal(readFileSync(outside, "utf8"), "before");
  assert.equal(readFileSync(allowed, "utf8"), "allowed");
});

test("graph validation checks dependencies, cycles, paths, and concurrent writers", () => {
  const f = fixture();
  try {
    assert.throws(
      () => validateTaskGraph([node("a", ["missing"])], f.scope),
      /Unknown dependency/,
    );
    assert.throws(
      () => validateTaskGraph([node("a", ["b"]), node("b", ["a"])], f.scope),
      /cycle/,
    );
    assert.throws(
      () => validateTaskGraph([node("a"), node("a")], f.scope),
      /duplicate/,
    );
    assert.throws(
      () => validateTaskGraph([node("a", [], ["../outside"])], f.scope),
      /outside connected/,
    );
    assert.throws(
      () =>
        validateTaskGraph(
          [node("a", [], ["src"]), node("b", [], ["src/x.ts"])],
          f.scope,
        ),
      /overlapping write scopes/,
    );
    assert.equal(
      validateTaskGraph(
        [node("a", [], ["src"]), node("b", ["a"], ["src/x.ts"])],
        f.scope,
      ).length,
      2,
    );
  } finally {
    f.cleanup();
  }
});

test("slot scheduler starts independent tasks, unblocks out-of-order dependencies, and persists final state", async () => {
  const f = fixture();
  const gates = new Map<string, () => void>();
  const started: string[] = [];
  let active = 0,
    peak = 0;
  try {
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      2,
      async (_graph, task) => {
        started.push(task.id);
        peak = Math.max(peak, ++active);
        if (task.id !== "c")
          await new Promise<void>((resolve) => gates.set(task.id, resolve));
        active--;
        return { result: task.id };
      },
    );
    const graph = scheduler.submit(
      [node("c", ["a", "b"]), node("a"), node("b")],
      "call-1",
    );
    assert.equal(scheduler.submit([node("a")], "call-1").id, graph.id);
    await setImmediate();
    assert.deepEqual(started, ["a", "b"]);
    assert.equal(peak, 2);
    assert.equal(scheduler.get(graph.id).tasks[0]!.status, "blocked");
    gates.get("a")!();
    await setImmediate();
    assert.deepEqual(started, ["a", "b"]);
    gates.get("b")!();
    const final = await scheduler.wait(graph.id);
    assert.deepEqual(started, ["a", "b", "c"]);
    assert.equal(final.status, "completed");
    assert.equal(final.tasks[0]!.result, "c");
    assert.equal(
      SessionStore.open(f.session.filePath, {
        sessionsDir: f.sessionsDir,
      }).getTaskGraphs()[0]!.status,
      "completed",
    );
  } finally {
    f.cleanup();
  }
});

test("live concurrency limits apply across graphs without stopping running children", async (t) => {
  const f = fixture();
  const gates = new Map(["a", "b", "c", "d"].map((id) => [id, releaseGate()]));
  const started: string[] = [];
  const scheduler = new TaskGraphScheduler(
    f.session,
    f.scope,
    2,
    async (_graph, task, signal) => {
      started.push(task.id);
      await gates.get(task.id)!.promise;
      assert.equal(signal.aborted, false);
      return { result: task.id };
    },
  );
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    await scheduler.cancelAll();
    f.cleanup();
  });
  const first = scheduler.submit([node("a"), node("b"), node("c")], "first");
  const second = scheduler.submit([node("d")], "second");
  await setImmediate();
  assert.deepEqual(started, ["a", "b"]);

  assert.throws(() => scheduler.setSlotLimit(0), /integer from 1 to 32/);
  assert.equal(scheduler.slotLimit, 2);
  scheduler.setSlotLimit(1);
  gates.get("a")!.resolve();
  await setImmediate();
  assert.deepEqual(started, ["a", "b"]);
  assert.equal(scheduler.get(first.id).tasks[1]!.status, "running");

  scheduler.setSlotLimit(3);
  await setImmediate();
  assert.equal(scheduler.slotLimit, 3);
  assert.deepEqual(started, ["a", "b", "d", "c"]);
  for (const gate of gates.values()) gate.resolve();
  for (const graph of [first, second])
    assert.equal((await scheduler.wait(graph.id)).status, "completed");
});

test("failure propagates to transitive dependents and cancellation aborts running children", async () => {
  const f = fixture();
  try {
    const failed = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async (_graph, task) => {
        if (task.id === "a") throw new Error("failed check");
        return { result: task.id };
      },
    );
    const graph = failed.submit(
      [node("d", ["c"]), node("c", ["b"]), node("b", ["a"]), node("a")],
      "failure",
    );
    const final = await failed.wait(graph.id);
    assert.deepEqual(
      final.tasks.map((task) => task.status),
      ["cancelled", "cancelled", "cancelled", "failed"],
    );
    assert.equal(final.status, "failed");

    const cancelled = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async (_graph, _task, signal) =>
        new Promise((_resolve, reject) => {
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const other = cancelled.submit([node("a"), node("b", ["a"])], "cancel");
    await setImmediate();
    cancelled.cancel(other.id);
    const ended = await cancelled.wait(other.id);
    assert.deepEqual(
      ended.tasks.map((task) => task.status),
      ["cancelled", "cancelled"],
    );
    assert.equal(ended.status, "cancelled");
  } finally {
    f.cleanup();
  }
});

test("cancel_graph and shutdown wait for a cancelled child to actually exit", async () => {
  const f = fixture();
  let release!: () => void;
  const exiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let aborted = false;
  try {
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async (_graph, _task, signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          ),
        );
        await exiting; // Simulate cleanup after receiving the cancellation signal.
        return { result: "must not be accepted" };
      },
    );
    const graph = scheduler.submit(
      [node("a"), node("b", ["a"])],
      "cancel-and-wait",
    );
    await setImmediate();
    const registry = new ToolRegistry();
    for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
    let toolDone = false,
      shutdownDone = false,
      waitAllDone = false;
    const ctx = {
      connectedDirs: [f.root],
      tempDir: f.session.header.tempDir,
      turn: 1,
    };
    const cancelling = registry
      .execute("cancel_graph", JSON.stringify({ graphId: graph.id }), ctx)
      .then((value) => {
        toolDone = true;
        return value;
      });
    const shutdown = scheduler.cancelAll().then(() => {
      shutdownDone = true;
    });
    const waiting = scheduler.waitAll().then((value) => {
      waitAllDone = true;
      return value;
    });
    await setImmediate();
    assert.equal(aborted, true);
    assert.equal(scheduler.get(graph.id).tasks[0]!.status, "running");
    assert.equal(toolDone, false);
    assert.equal(shutdownDone, false);
    assert.equal(waitAllDone, false);
    release();
    const [output, , waited] = await Promise.all([
      cancelling,
      shutdown,
      waiting,
    ]);
    const ended = JSON.parse(output.result.content as string);
    assert.deepEqual(
      ended.tasks.map((task: { status: string }) => task.status),
      ["cancelled", "cancelled"],
    );
    assert.equal(ended.status, "cancelled");
    assert.equal(waited[0]!.tasks[0]!.status, "cancelled");
  } finally {
    release();
    f.cleanup();
  }
});

test("interrupting a wait_graph run cancels its graph and settles the wait", async () => {
  const store: TaskGraphStore = {
    getTaskGraphs: () => [],
    getUserPromptCount: () => 1,
    appendTaskGraph: () => {},
  };
  const root = process.cwd();
  const scheduler = new TaskGraphScheduler(
    store,
    { connectedDirs: [root], tempDir: os.tmpdir() },
    1,
    async (_graph, _task, signal) =>
      new Promise((_resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  const registry = new ToolRegistry();
  for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
  const controller = new AbortController();
  const ctx = {
    connectedDirs: [root],
    tempDir: os.tmpdir(),
    turn: 1,
    callId: "interrupt-wait",
    signal: controller.signal,
  };
  const submitted = await registry.execute(
    "submit_graph",
    JSON.stringify({ tasks: [node("inspect")] }),
    ctx,
  );
  const graphId = JSON.parse(String(submitted.result.content)).id as string;
  const waiting = registry.execute(
    "wait_graph",
    JSON.stringify({ graphId }),
    ctx,
  );
  await setImmediate();

  controller.abort(new Error("Interrupted by user (Esc)."));
  await scheduler.cancelAll();
  const result = await waiting;
  assert.equal(result.result.isError, true);
  assert.match(String(result.result.content), /Interrupted by user \(Esc\)/);
  assert.equal(scheduler.get(graphId).status, "cancelled");
  assert.equal(scheduler.getMetrics(graphId)?.parentWaitCount, 1);
});

test("a queued user message ends wait_graph without cancelling its graph", async () => {
  const store: TaskGraphStore = {
    getTaskGraphs: () => [],
    getUserPromptCount: () => 1,
    appendTaskGraph: () => {},
  };
  const root = process.cwd();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const scheduler = new TaskGraphScheduler(
      store,
      { connectedDirs: [root], tempDir: os.tmpdir() },
      1,
      async () => {
        await gate;
        return { result: "child finished" };
      },
    );
    const registry = new ToolRegistry();
    for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
    const ctx = {
      connectedDirs: [root],
      tempDir: os.tmpdir(),
      turn: 1,
      callId: "interrupt-message",
    };
    const submitted = await registry.execute(
      "submit_graph",
      JSON.stringify({ tasks: [node("inspect")] }),
      ctx,
    );
    const graphId = JSON.parse(String(submitted.result.content)).id as string;
    for (const taskIds of [["missing"], ["inspect", "inspect"]]) {
      const invalid = await registry.execute(
        "wait_graph",
        JSON.stringify({ graphId, taskIds }),
        ctx,
      );
      assert.equal(invalid.result.isError, true);
    }
    assert.equal(scheduler.getMetrics(graphId)?.parentWaitCount, 0);
    assert.equal(scheduler.getMetrics(graphId)?.parentWaitMs, 0);
    const interrupt = new AbortController();
    const waiting = registry.execute(
      "wait_graph",
      JSON.stringify({ graphId }),
      { ...ctx, interruptSignal: interrupt.signal },
    );
    await setImmediate();

    interrupt.abort(new Error("A user message is queued."));
    const result = await waiting;
    assert.equal(result.result.isError, undefined);
    const partial = JSON.parse(String(result.result.content));
    assert.equal(partial.status, "running");
    assert.equal(partial.tasks[0].status, "running");
    assert.equal(partial.wait.completed, false);
    assert.equal(partial.wait.interruptedBy, "user_message");
    assert.match(partial.wait.note, /still running/);
    assert.equal(scheduler.get(graphId).status, "running");
    assert.equal(scheduler.getMetrics(graphId)?.parentWaitCount, 1);

    release();
    const final = await scheduler.wait(graphId);
    assert.equal(final.status, "completed");
    assert.equal(final.tasks[0]!.result, "child finished");
  } finally {
    release();
  }
});

test("a settled graph notifies once and terminal reads mark it observed", async () => {
  const store: TaskGraphStore = {
    getTaskGraphs: () => [],
    getUserPromptCount: () => 1,
    appendTaskGraph: () => {},
  };
  const root = process.cwd();
  const scheduler = new TaskGraphScheduler(
    store,
    { connectedDirs: [root], tempDir: os.tmpdir() },
    1,
    async () => ({ result: "finished" }),
  );
  const registry = new ToolRegistry();
  for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
  const ctx = {
    connectedDirs: [root],
    tempDir: os.tmpdir(),
    turn: 1,
    callId: "settled",
  };
  const settled: string[] = [];
  scheduler.onSettled((graph) => settled.push(graph.status));

  const first = await registry.execute(
    "submit_graph",
    JSON.stringify({ tasks: [node("inspect")] }),
    ctx,
  );
  const firstId = JSON.parse(String(first.result.content)).id as string;
  const waited = await registry.execute(
    "wait_graph",
    JSON.stringify({ graphId: firstId }),
    ctx,
  );
  assert.equal(JSON.parse(String(waited.result.content)).status, "completed");
  assert.deepEqual(settled, ["completed"]);
  assert.equal(scheduler.isObserved(firstId), true);

  scheduler.cancel(firstId);
  assert.deepEqual(settled, ["completed"]);

  const second = await registry.execute(
    "submit_graph",
    JSON.stringify({ tasks: [node("review"), node("audit")] }),
    { ...ctx, callId: "settled-2" },
  );
  const secondId = JSON.parse(String(second.result.content)).id as string;
  await scheduler.wait(secondId);
  assert.equal(scheduler.isObserved(secondId), false);
  const selected = await registry.execute(
    "get_graph",
    JSON.stringify({ graphId: secondId, taskId: "review" }),
    ctx,
  );
  assert.deepEqual(
    JSON.parse(String(selected.result.content)).tasks.map(
      (task: { id: string }) => task.id,
    ),
    ["review"],
  );
  assert.equal(scheduler.isObserved(secondId), false);
  for (const args of [
    { taskId: "missing" },
    { taskId: "review", continuation: `1:${"0".repeat(64)}` },
  ]) {
    const invalid = await registry.execute(
      "get_graph",
      JSON.stringify({ graphId: secondId, ...args }),
      ctx,
    );
    assert.equal(invalid.result.isError, true);
    assert.equal(scheduler.isObserved(secondId), false);
  }
  await registry.execute(
    "get_graph",
    JSON.stringify({ graphId: secondId }),
    ctx,
  );
  assert.equal(scheduler.isObserved(secondId), true);
});

test("restart marks interrupted writes failed, retains results and rewind removes graph records", async () => {
  const f = fixture();
  try {
    f.session.appendItems(
      [{ role: "user", content: "modify files" }],
      "user_prompt",
    );
    const interrupted = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      async () => new Promise(() => {}),
    );
    const submitted = interrupted.submit(
      [node("a", [], ["src/file.ts"]), node("b", ["a"])],
      "crashed",
    );
    await setImmediate();
    const reopened = SessionStore.open(f.session.filePath, {
      sessionsDir: f.sessionsDir,
    });
    const recovered = new TaskGraphScheduler(reopened, f.scope, 1, async () => {
      throw new Error("must not retry");
    });
    const graph = recovered.get(submitted.id);
    assert.equal(graph.status, "failed");
    assert.match(graph.tasks[0]!.error!, /inspect file effects/);
    assert.equal(graph.tasks[1]!.status, "cancelled");
    reopened.rewindToUserMessage(1);
    assert.deepEqual(reopened.getTaskGraphs(), []);
  } finally {
    f.cleanup();
  }
});

test("restored ready graph waits for an explicit resume before launching children", async () => {
  const f = fixture();
  const extra = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-graph-extra-")),
  );
  try {
    const original = new TaskGraphScheduler(
      f.session,
      {
        get connectedDirs() {
          return f.session.connectedDirs;
        },
        tempDir: f.scope.tempDir,
      },
      1,
      async () => new Promise(() => {}),
    );
    f.session.connectDirectory(extra);
    original.submit([node("occupying")], "occupy-slot");
    const submitted = original.submit(
      [node("ready", [], [path.join(extra, "file.ts")])],
      "resume-ready",
    );
    assert.equal(original.get(submitted.id).tasks[0]!.status, "ready");
    const reopened = SessionStore.open(f.session.filePath, {
      sessionsDir: f.sessionsDir,
    });
    const started: string[] = [];
    const restored = new TaskGraphScheduler(
      reopened,
      {
        get connectedDirs() {
          return reopened.connectedDirs;
        },
        tempDir: f.scope.tempDir,
      },
      1,
      async (_graph, task) => {
        started.push(task.id);
        return { result: "done" };
      },
    );
    assert.equal(restored.get(submitted.id).status, "paused");
    await setImmediate();
    assert.deepEqual(started, []);
    assert.throws(
      () => restored.resume(submitted.id),
      /Reconnect the directory/,
    );
    assert.equal(restored.get(submitted.id).status, "paused");
    reopened.connectDirectory(extra);
    restored.resume(submitted.id);
    const completed = await restored.wait(submitted.id);
    assert.equal(completed.status, "completed");
    assert.deepEqual(started, ["ready"]);
  } finally {
    f.cleanup();
    rmSync(extra, { recursive: true, force: true });
  }
});

test("cancel_graph stops an active child Agent model request", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  let started!: () => void;
  const requestStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let requestAborted = false;
  globalThis.fetch = (async (_url, init) => {
    started();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        requestAborted = true;
        reject(signal.reason);
        return;
      }
      signal?.addEventListener(
        "abort",
        () => {
          requestAborted = true;
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }) as typeof fetch;
  try {
    const events: TaskRuntimeEvent[] = [];
    const runner = createTaskRunner({
      parent: f.session,
      model: () => ({
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "key",
      }),
    });
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      (graph, task, signal) =>
        runner(graph, task, signal, (event) => events.push(event)),
    );
    const graph = scheduler.submit(
      [node("a"), node("b", ["a"])],
      "cancel-real-child",
    );
    await requestStarted;
    assert.deepEqual(events, [{ type: "model", id: "m" }, "model_start"]);
    const registry = new ToolRegistry();
    for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
    const output = await registry.execute(
      "cancel_graph",
      JSON.stringify({ graphId: graph.id }),
      { connectedDirs: [f.root], tempDir: f.session.header.tempDir, turn: 1 },
    );
    assert.equal(requestAborted, true);
    assert.deepEqual(events, [
      { type: "model", id: "m" },
      "model_start",
      "model_end",
    ]);
    assert.deepEqual(
      scheduler.get(graph.id).tasks.map((task) => task.status),
      ["cancelled", "cancelled"],
    );
    assert.deepEqual(
      JSON.parse(output.result.content as string).tasks.map(
        (task: { status: string }) => task.status,
      ),
      ["cancelled", "cancelled"],
    );
    const childPath = path.join(
      f.sessionsDir,
      ".agents",
      f.session.header.id,
      `${graph.id}-a.jsonl`,
    );
    const child = SessionStore.open(childPath, { sessionsDir: f.sessionsDir });
    rmSync(child.header.tempDir, { recursive: true, force: true });
  } finally {
    globalThis.fetch = originalFetch;
    f.cleanup();
  }
});

test("a child can deliver a claimed artifact in the parent's scratch directory", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  const artifact = path.join(f.session.header.tempDir, "artifact.txt");
  let requests = 0;
  globalThis.fetch = (async () =>
    stream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output:
            ++requests === 1
              ? [
                  {
                    type: "function_call",
                    call_id: "write-temp",
                    name: "write",
                    arguments: JSON.stringify({
                      path: artifact,
                      content: "result",
                    }),
                  },
                ]
              : [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "Wrote artifact" }],
                  },
                ],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ])) as typeof fetch;
  try {
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      createTaskRunner({
        parent: f.session,
        model: () => ({
          id: "m",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        }),
      }),
    );
    const graph = scheduler.submit(
      [node("artifact", [], [artifact])],
      "artifact-call",
    );
    const ended = await scheduler.wait(graph.id);
    assert.equal(ended.status, "completed");
    const child = SessionStore.open(ended.tasks[0]!.sessionPath!, {
      sessionsDir: f.sessionsDir,
    });
    assert.equal(
      existsSync(artifact),
      true,
      JSON.stringify(
        child
          .getItems()
          .filter(
            (item) => "type" in item && item.type === "function_call_output",
          ),
      ),
    );
    assert.equal(readFileSync(artifact, "utf8"), "result");
    assert.equal(
      child.header.connectedDirs.includes(
        realpathSync(f.session.header.tempDir),
      ),
      true,
    );
    rmSync(child.header.tempDir, { recursive: true, force: true });
  } finally {
    globalThis.fetch = originalFetch;
    f.cleanup();
  }
});

test("a child cannot claim success after its only scoped file edit failed", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  const artifact = path.join(f.root, "artifact.txt");
  let requests = 0;
  globalThis.fetch = (async () =>
    stream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output:
            ++requests === 1
              ? [
                  {
                    type: "function_call",
                    call_id: "bad-edit",
                    name: "edit",
                    arguments: JSON.stringify({
                      files: [
                        {
                          path: artifact,
                          edits: [{ old_text: "old", new_text: "new" }],
                        },
                      ],
                    }),
                  },
                ]
              : [
                  {
                    type: "message",
                    role: "assistant",
                    content: [
                      { type: "output_text", text: "I edited the artifact" },
                    ],
                  },
                ],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ])) as typeof fetch;
  try {
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      createTaskRunner({
        parent: f.session,
        model: () => ({
          id: "m",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        }),
      }),
    );
    const graph = scheduler.submit(
      [node("artifact", [], [artifact])],
      "failed-artifact-call",
    );
    const ended = await scheduler.wait(graph.id);
    assert.equal(ended.status, "failed");
    assert.match(
      ended.tasks[0]!.error!,
      /verification_failed: No write or edit succeeded/,
    );
    assert.equal(existsSync(artifact), false);
  } finally {
    globalThis.fetch = originalFetch;
    f.cleanup();
  }
});

test("a child can recover a failed scoped edit with a successful write", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  const artifact = path.join(f.root, "artifact.txt");
  let requests = 0;
  globalThis.fetch = (async () =>
    stream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output:
            ++requests === 1
              ? [
                  {
                    type: "function_call",
                    call_id: "bad-edit",
                    name: "edit",
                    arguments: JSON.stringify({
                      files: [
                        {
                          path: artifact,
                          edits: [{ old_text: "old", new_text: "new" }],
                        },
                      ],
                    }),
                  },
                ]
              : requests === 2
                ? [
                    {
                      type: "function_call",
                      call_id: "good-write",
                      name: "write",
                      arguments: JSON.stringify({
                        path: artifact,
                        content: "result",
                      }),
                    },
                  ]
                : [
                    {
                      type: "message",
                      role: "assistant",
                      content: [
                        { type: "output_text", text: "Wrote artifact" },
                      ],
                    },
                  ],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ])) as typeof fetch;
  try {
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      createTaskRunner({
        parent: f.session,
        model: () => ({
          id: "m",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        }),
      }),
    );
    const graph = scheduler.submit(
      [node("artifact", [], [artifact])],
      "recovered-artifact-call",
    );
    const ended = await scheduler.wait(graph.id);
    assert.equal(ended.status, "completed");
    assert.equal(readFileSync(artifact, "utf8"), "result");
  } finally {
    globalThis.fetch = originalFetch;
    f.cleanup();
  }
});

test("tool submission launches a real child Agent with its own transcript and enforced write scope", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  let requests = 0;
  const inside = path.join(f.root, "allowed.txt");
  const outside = path.join(f.root, "outside.txt");
  globalThis.fetch = (async () => {
    const output =
      ++requests <= 2
        ? [
            {
              type: "function_call",
              call_id: `write-${requests}`,
              name: "write",
              arguments: JSON.stringify({
                path: requests === 1 ? outside : inside,
                content: "created",
              }),
            },
          ]
        : [
            {
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "output_text",
                  text: "Created allowed.txt. The outside write was denied.",
                },
              ],
            },
          ];
    return stream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const scheduler = new TaskGraphScheduler(
      f.session,
      f.scope,
      1,
      createTaskRunner({
        parent: f.session,
        model: () => ({
          id: "m",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        }),
      }),
    );
    const registry = new ToolRegistry();
    for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
    const submitted = await registry.execute(
      "submit_graph",
      JSON.stringify({ tasks: [node("writer", [], [inside])] }),
      {
        connectedDirs: [f.root],
        tempDir: f.session.header.tempDir,
        turn: 1,
        callId: "submit-1",
      },
    );
    assert.equal(submitted.result.isError, undefined);
    const id = (
      JSON.parse(submitted.result.content as string) as { id: string }
    ).id;
    const waited = await registry.execute(
      "wait_graph",
      JSON.stringify({ graphId: id }),
      { connectedDirs: [f.root], tempDir: f.session.header.tempDir, turn: 2 },
    );
    assert.equal(waited.result.isError, undefined);
    const finished = scheduler.get(id);
    assert.equal(finished.status, "completed");
    assert.equal(requests, 3);
    assert.equal(existsSync(outside), false);
    assert.equal(readFileSync(inside, "utf8"), "created");
    const child = SessionStore.open(finished.tasks[0]!.sessionPath!, {
      sessionsDir: f.sessionsDir,
    });
    assert.equal(
      child
        .getItems()
        .some(
          (item) =>
            "type" in item &&
            item.type === "function_call_output" &&
            typeof item.output === "string" &&
            item.output.includes("outside this task's write scope"),
        ),
      true,
    );
    rmSync(child.header.tempDir, { recursive: true, force: true });
  } finally {
    globalThis.fetch = originalFetch;
    f.cleanup();
  }
});
