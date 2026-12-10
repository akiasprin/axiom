import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ToolRegistry, type ResponseItem } from "@axiom/core";
import { Agent, SessionStore } from "../src/index.ts";

const model = {
  id: "recovery-test",
  baseUrl: "https://example.test/v1",
  apiKey: "test",
};
const answer = {
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: "complete" }],
};
const parameters = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

function createSession(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-turn-recovery-"));
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: model.id,
    permission: "read-write",
    sessionsDir: root,
  });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  return { root, session };
}

function makeAgent(session: SessionStore, registry?: ToolRegistry) {
  return new Agent(
    {
      model,
      systemPrompt: "test",
      connectedDirs: session.connectedDirs,
      tempDir: session.header.tempDir,
    },
    registry,
  );
}

function stream(...events: object[]) {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
  );
}

function completed(...output: object[]) {
  return stream({
    type: "response.completed",
    response: {
      status: "completed",
      output,
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  });
}

function call(id: string, name = id) {
  return { type: "function_call", call_id: id, name, arguments: "{}" };
}

for (const event of [
  { type: "response.output_text.delta", delta: "partial" },
  { type: "response.reasoning_summary_text.delta", delta: "partial" },
  { type: "response.function_call_arguments.delta", delta: '{"partial":' },
]) {
  test(`automatic retry after ${event.type} reuses prior output and commits only the complete response`, async (t) => {
    const { root, session } = createSession(t);
    let executions = 0;
    const registry = new ToolRegistry().register({
      name: "effect",
      description: "Count executions",
      parameters,
      execute: () => {
        executions++;
        return { content: "applied" };
      },
    });
    const requests: ResponseItem[][] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)).input);
        if (requests.length === 1) return completed(call("effect"));
        if (requests.length === 2)
          return stream(
            {
              type: "response.output_item.added",
              item: call("unfinished", "effect"),
            },
            event,
          );
        return completed(answer);
      },
    );
    const agent = makeAgent(session, registry);
    const retries: number[] = [];
    agent.subscribe((event) => {
      if (event.type === "model_retry" && event.afterOutput)
        retries.push(event.turn);
    });
    const result = await agent.run("apply", {
      recovery: { session },
    });
    assert.equal(result.finalText, "complete");
    assert.deepEqual(retries, [2]);
    assert.equal(executions, 1);
    assert.deepEqual(requests[1]?.at(-1), {
      type: "function_call_output",
      call_id: "effect",
      output: "applied",
    });
    const reopened = SessionStore.open(session.filePath, { sessionsDir: root });
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1], requests[2]);
    assert.equal(reopened.getUserPromptCount(), 1);
    assert.deepEqual(
      reopened
        .getItems()
        .filter((item) => "type" in item && item.type === "message"),
      [answer],
    );
    assert.equal(reopened.getRecoverableTurn(model), undefined);
    assert.equal(
      SessionStore.open(session.filePath, { sessionsDir: root }).getStats()
        .turns,
      2,
    );
  });
}

test("a process crash preserves a faster parallel result, and recovery only dispatches the unstarted tool", async (t) => {
  const { root, session } = createSession(t);
  const effectFile = path.join(root, "effects");
  const harnessUrl = new URL("../src/index.ts", import.meta.url).href;
  const output = [call("slow"), call("fast"), call("next")];
  const fixture = `
    import { appendFileSync } from "node:fs";
    import { ToolRegistry } from "@axiom/core";
    import { Agent, SessionStore } from ${JSON.stringify(harnessUrl)};
    const file = ${JSON.stringify(effectFile)};
    const session = SessionStore.open(${JSON.stringify(session.filePath)}, { sessionsDir: ${JSON.stringify(root)}, writer: true });
    const parameters = ${JSON.stringify(parameters)};
    const registry = new ToolRegistry()
      .register({ name: "slow", description: "Start and wait", parameters, parallelSafe: true, execute: () => {
        appendFileSync(file, "slow\\n");
        return new Promise(() => {});
      } })
      .register({ name: "fast", description: "Return quickly", parameters, parallelSafe: true, execute: () => {
        appendFileSync(file, "fast\\n");
        return { content: "fast result" };
      } })
      .register({ name: "next", description: "Finish remaining work", parameters, execute: () => {
        appendFileSync(file, "next\\n");
        return { content: "next result" };
      } });
    globalThis.fetch = async () => new Response(${JSON.stringify(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output } })}\n\n`)});
    const agent = new Agent({ model: ${JSON.stringify(model)}, systemPrompt: "test", tempDir: session.header.tempDir }, registry);
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end" && event.call.id === "fast") process.kill(process.pid, "SIGKILL");
    });
    await agent.run("execute tools", { recovery: { session } });
  `;
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", fixture],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
      timeout: 5_000,
    },
  );
  assert.equal(child.signal, "SIGKILL", child.stderr);
  appendFileSync(session.filePath, '{"type":"tool_result"');
  const reopened = SessionStore.open(session.filePath, {
    sessionsDir: root,
    writer: true,
  });
  t.after(() => reopened.close());
  const saved = reopened.getRecoverableTurn(model)!;
  assert.equal(saved.outputs.size, 0);
  assert.deepEqual([...saved.started], ["slow", "fast"]);
  assert.equal(saved.results.get("fast")?.content, "fast result");
  assert.deepEqual(
    reopened
      .getConversationHistory({ terminal: true })
      .flatMap((entry) =>
        "type" in entry ? [[entry.type, entry.call.id]] : [],
      ),
    [
      ["tool_start", "slow"],
      ["tool_start", "fast"],
    ],
  );

  const registry = new ToolRegistry().register({
    name: "next",
    description: "Finish remaining work",
    parameters,
    execute: () => {
      appendFileSync(effectFile, "next\n");
      return { content: "next result" };
    },
  });
  let input: ResponseItem[] = [];
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      input = JSON.parse(String(init.body)).input;
      return completed(answer);
    },
  );
  const result = await makeAgent(reopened, registry).run(null, {
    recovery: { session: reopened, retry: true },
  });
  assert.equal(result.finalText, "complete");
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(readFileSync(effectFile, "utf8"), "slow\nfast\nnext\n");
  const results = input.flatMap((item) =>
    "type" in item && item.type === "function_call_output"
      ? [{ call_id: item.call_id, output: item.output }]
      : [],
  );
  assert.deepEqual(
    results.map((item) => item.call_id),
    ["slow", "fast", "next"],
  );
  assert.match(String(results[0]?.output), /Tool outcome unknown/);
  assert.equal(results[1]?.output, "fast result");
  assert.equal(results[2]?.output, "next result");
  const transcript = reopened.getConversationHistory({ terminal: true });
  reopened.appendItems(
    [{ role: "user", content: "Before rewind" }],
    "user_prompt",
  );
  reopened.appendItems([
    call("legacy"),
    {
      type: "function_call_output",
      call_id: "legacy",
      output: "legacy result",
    },
  ]);
  const legacy = reopened.getConversationHistory({ terminal: true }).at(-1);
  assert.ok(legacy && "type" in legacy && legacy.type === "tool_result");
  assert.equal(legacy.summary, undefined);
  reopened.rewindToUserMessage(2);
  assert.deepEqual(
    reopened.getConversationHistory({ terminal: true }),
    transcript,
  );
  const reloaded = SessionStore.open(reopened.filePath, { sessionsDir: root });
  assert.deepEqual(
    reloaded.getConversationHistory({ terminal: true }),
    transcript,
  );
  assert.deepEqual(reloaded.getItems(), [...input, answer]);
});

test("a gateway that reuses call IDs gets fresh IDs, so each call runs once under its own key", async (t) => {
  const { root, session } = createSession(t);
  const executions: string[] = [];
  const registry = new ToolRegistry().register({
    name: "effect",
    description: "Count executions",
    parameters,
    execute: (_args, ctx) => {
      executions.push(String(ctx.callId));
      return { content: "applied" };
    },
  });
  // Every response numbers its calls from call_0, and the second one repeats the ID inside itself too.
  const responses = [
    completed(call("call_0", "effect")),
    completed(call("call_0", "effect"), call("call_0", "effect")),
    completed(answer),
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    responses.shift()!,
  );
  const result = await makeAgent(session, registry).run("apply", {
    recovery: { session },
  });
  assert.equal(result.stopReason, "final_answer");
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(executions.length, 3);
  assert.equal(new Set(executions).size, 3);
  assert.equal(executions[0], "call_0");
  const items = SessionStore.open(session.filePath, {
    sessionsDir: root,
  }).getItems();
  const callIds = items.flatMap((item) =>
    "type" in item && item.type === "function_call" ? [item.call_id] : [],
  );
  const outputIds = items.flatMap((item) =>
    "type" in item && item.type === "function_call_output"
      ? [item.call_id]
      : [],
  );
  assert.deepEqual(callIds, executions);
  assert.deepEqual(outputIds, executions);
});

test("a saved final response is reused without a second request or a second turn statistic", async (t) => {
  const { root, session } = createSession(t);
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    completed(answer),
  );
  const agent = makeAgent(session);
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_end")
      throw new Error("Interrupted after saving turn statistics");
  });
  await assert.rejects(
    agent.run("reply", { recovery: { session } }),
    /Interrupted after saving turn statistics/,
  );
  unsubscribe();
  const reopened = SessionStore.open(session.filePath, { sessionsDir: root });
  assert.equal(reopened.getRecoverableTurn(model)?.statsSaved, true);
  const result = await makeAgent(reopened).run(null, {
    recovery: { session: reopened, retry: true },
  });
  assert.equal(result.finalText, "complete");
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(reopened.getStats().turns, 1);
  assert.equal(reopened.getConversationHistory().length, 2);
});

test("cancellation and rewind invalidate recovery, while an incompatible gateway cannot reuse the saved turn", async (t) => {
  const { root, session } = createSession(t);
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort(new Error("Cancelled"));
    return completed(answer);
  });
  assert.equal(
    (
      await makeAgent(session).run("cancel me", {
        signal: controller.signal,
        recovery: { session },
      })
    ).stopReason,
    "cancelled",
  );
  assert.equal(session.getRecoverableTurn(model), undefined);
  fetch.mock.mockImplementation(async () =>
    stream(
      { type: "response.output_text.delta", delta: "partial" },
      {
        type: "response.incomplete",
        response: { incomplete_details: { reason: "max_output_tokens" } },
      },
    ),
  );
  const incomplete = await makeAgent(session).run("rewind me", {
    recovery: { session },
  });
  assert.equal(incomplete.stopReason, "provider_error");
  assert.equal(fetch.mock.callCount(), 2);
  assert.ok(session.getRecoverableTurn(model));
  assert.equal(
    session.getRecoverableTurn({ ...model, baseUrl: "https://other.test/v1" }),
    undefined,
  );
  assert.equal(session.rewindToUserMessage(2).removedItems, 1);
  const reopened = SessionStore.open(session.filePath, { sessionsDir: root });
  assert.equal(reopened.getUserPromptCount(), 1);
  assert.equal(reopened.getRecoverableTurn(model), undefined);
});

test("subscriber failure mid-turn leaves a recoverable turn and allows either retry or a fresh next run", async (t) => {
  // Case 1: subscriber throws after model_response with a tool call -> retry recovers cleanly.
  {
    const { root, session } = createSession(t);
    let executions = 0;
    const registry = new ToolRegistry().register({
      name: "effect",
      description: "Count executions",
      parameters,
      execute: () => {
        executions++;
        return { content: "applied" };
      },
    });
    const requests: ResponseItem[][] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)).input);
        return requests.length === 1
          ? completed(call("effect"))
          : completed(answer);
      },
    );
    const agent = makeAgent(session, registry);
    const unsubscribe = agent.subscribe((event) => {
      if (event.type === "model_response") {
        throw new Error("subscriber crashed on model_response");
      }
    });
    await assert.rejects(
      agent.run("apply", { recovery: { session } }),
      /subscriber crashed on model_response/,
    );
    unsubscribe();
    assert.equal(executions, 0);
    assert.ok(session.getRecoverableTurn(model)?.response);

    const retried = await agent.run(null, {
      recovery: { session, retry: true },
    });
    assert.equal(retried.finalText, "complete");
    assert.equal(executions, 1);
    assert.equal(requests.length, 2);
    assert.equal(
      SessionStore.open(session.filePath, {
        sessionsDir: root,
      }).getRecoverableTurn(model),
      undefined,
    );
  }

  // Case 2: subscriber throws on tool_execution_end -> starting a new prompt closes the interrupted turn cleanly.
  {
    const { root, session } = createSession(t);
    let executions = 0;
    const registry = new ToolRegistry().register({
      name: "effect",
      description: "Count executions",
      parameters,
      execute: () => {
        executions++;
        return { content: "applied" };
      },
    });
    const requests: ResponseItem[][] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)).input);
        return requests.length === 1
          ? completed(call("effect"))
          : completed(answer);
      },
    );
    const agent = makeAgent(session, registry);
    const unsubscribe = agent.subscribe((event) => {
      if (event.type === "tool_execution_end") {
        throw new Error("subscriber crashed after tool execution");
      }
    });
    await assert.rejects(
      agent.run("apply", { recovery: { session } }),
      /subscriber crashed after tool execution/,
    );
    unsubscribe();
    assert.equal(executions, 1);
    assert.equal(
      session.getRecoverableTurn(model)?.results.has("effect"),
      true,
    );
    assert.equal(
      session.getRecoverableTurn(model)?.outputs.has("effect"),
      false,
    );

    const nextRun = await agent.run("new prompt instead", {
      recovery: { session },
    });
    assert.equal(nextRun.stopReason, "final_answer");
    assert.equal(nextRun.finalText, "complete");
    assert.equal(executions, 1);
    assert.deepEqual(requests[1]?.slice(-2), [
      { type: "function_call_output", call_id: "effect", output: "applied" },
      { role: "user", content: "new prompt instead" },
    ]);
    const reopened = SessionStore.open(session.filePath, { sessionsDir: root });
    assert.equal(reopened.getRecoverableTurn(model), undefined);
    assert.equal(reopened.getUserPromptCount(), 2);
  }
});

test("persistence failure mid-turn leaves a recoverable turn and a usable next run once storage recovers", async (t) => {
  const { root, session } = createSession(t);
  const backup = `${session.filePath}.backup`;
  let blockJournal = true;
  let executions = 0;
  const registry = new ToolRegistry().register({
    name: "effect",
    description: "Count executions",
    parameters,
    execute: () => {
      executions++;
      if (blockJournal) {
        blockJournal = false;
        renameSync(session.filePath, backup);
        mkdirSync(session.filePath);
      }
      return { content: "applied" };
    },
  });
  const requests: ResponseItem[][] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)).input);
      if (requests.length === 1) return completed(call("effect"));
      return completed(answer);
    },
  );
  const agent = makeAgent(session, registry);
  try {
    await assert.rejects(agent.run("apply", { recovery: { session } }), {
      code: "EISDIR",
    });
  } finally {
    if (existsSync(backup)) {
      rmSync(session.filePath, { recursive: true, force: true });
      renameSync(backup, session.filePath);
    }
  }

  // tool_dispatch was persisted before execute(), saveToolResult failed cleanly.
  const recoverable = session.getRecoverableTurn(model);
  assert.ok(recoverable);
  assert.equal(recoverable.started.has("effect"), true);
  assert.equal(recoverable.results.has("effect"), false);
  assert.equal(executions, 1);

  // Retrying recovers without re-executing the already-dispatched tool.
  const retried = await agent.run(null, {
    recovery: { session, retry: true },
  });
  assert.equal(retried.stopReason, "final_answer");
  assert.equal(retried.finalText, "complete");
  assert.equal(executions, 1);
  const toolOutputs = (requests[1] ?? []).flatMap((item) =>
    "type" in item && item.type === "function_call_output" ? [item.output] : [],
  );
  assert.match(String(toolOutputs[0]), /Tool outcome unknown/);

  // A subsequent fresh run works cleanly on the recovered session.
  const next = await agent.run("follow up", { recovery: { session } });
  assert.equal(next.stopReason, "final_answer");
  assert.equal(next.finalText, "complete");
  const reopened = SessionStore.open(session.filePath, { sessionsDir: root });
  assert.equal(reopened.getRecoverableTurn(model), undefined);
  assert.equal(reopened.getUserPromptCount(), 2);
});
