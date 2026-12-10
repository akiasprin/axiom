import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { imageDefaults } from "@axiom/settings";
import { Agent } from "../src/agent/agent.ts";
import type { AgentRunOptions } from "../src/agent/agent_types.ts";
import { MessageMailbox } from "../src/agent/message_mailbox.ts";
import {
  buildSystemPrompt,
  dockerSudoInstructions,
} from "../src/prompts/system.ts";
import { SessionStore } from "../src/session/session.ts";
import {
  TaskGraphScheduler,
  type TaskGraphStore,
} from "../src/tasks/task_graph.ts";
import { createTaskGraphTools } from "../src/tools/control/task_graph.ts";
import {
  imagePartFromBytes,
  ToolRegistry,
  type ResponseItem,
} from "@axiom/core";
import { createEditTool } from "../src/tools/files/edit.ts";
import { createReadTool } from "../src/tools/files/read.ts";
import { eventStream as rawEventStream } from "./helpers.ts";

const eventStream = (events: unknown[]) => rawEventStream(events, 7);

test("custom instructions stay above current runtime context when replaying saved prompts", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ instructions?: string; input: ResponseItem[] }> = [];
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Checked" }],
            },
          ],
          usage: { input_tokens: 2, output_tokens: 1 },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const saved = buildSystemPrompt({
      connectedDirs: ["/previous-root-a", "/previous-root-b"],
      tempDir: "/scratch",
      permission: "read-write",
      includeProjectContext: false,
      extraInstructions: "Keep the saved project guidance.",
    });
    const introductionLine =
      "Your work is marked by discernment, insight, and excellence in execution.";
    assert.equal(saved.split("\n")[1], introductionLine);
    const history: ResponseItem[] = [
      {
        role: "developer",
        content: saved.replace(`\n${introductionLine}`, ""),
      },
    ];
    const options = {
      model: { id: "test", baseUrl: "https://example.test/v1", apiKey: "key" },
      systemPrompt: "current prompt",
      getConnectedDirs: () => ["/current-root"],
    };
    const instructions = "Custom model instructions.";
    const result = await new Agent({
      ...options,
      instructions,
      runtimeInstructions: dockerSudoInstructions,
    }).run("Check", { history });
    await new Agent(options).run("Check again", {
      history: [{ role: "developer", content: saved }],
    });
    assert.equal(requests[0]?.instructions, instructions);
    assert.equal(requests[1]?.instructions, undefined);
    assert.match(
      JSON.stringify(requests[0]?.input[0]),
      /Keep the saved project guidance/,
    );
    assert.doesNotMatch(
      JSON.stringify(requests[0]?.input),
      /previous-root|"Custom model instructions/,
    );
    assert.deepEqual(requests[0]?.input[1], {
      role: "developer",
      content: [
        "## Runtime context",
        'Current connected directories: ["/current-root"]. Use absolute paths when more than one is connected.',
        "Use this runtime context as the source of truth for the current workspace. Treat workspace paths and status reported in prior turns as historical. When exec_command is available, run pwd to answer questions about the current working directory.",
        dockerSudoInstructions,
      ].join("\n"),
    });
    assert.doesNotMatch(
      JSON.stringify(requests[1]?.input),
      /previous-root|passwordless sudo/,
    );
    assert.deepEqual(result.input[0], history[0]);
    assert.doesNotMatch(
      JSON.stringify(result.input),
      /Custom model instructions|Runtime context/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a message queued during a tool enters history before the next model request", async () => {
  const originalFetch = globalThis.fetch;
  const mailbox = new MessageMailbox();
  const requests: any[] = [];
  const call = {
    type: "function_call",
    call_id: "read-1",
    name: "lookup",
    arguments: "{}",
  };
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const output =
      requests.length === 1
        ? [call]
        : [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "updated answer" }],
            },
          ];
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output,
          usage: { input_tokens: 2, output_tokens: 1 },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const registry = new ToolRegistry().register({
      name: "lookup",
      description: "Lookup",
      parameters: { type: "object", properties: {} },
      execute: () => {
        mailbox.enqueue("Use the newer instruction");
        return { content: "old result" };
      },
    });
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "sys",
      },
      registry,
    );
    const sources: Array<string | undefined> = [];
    const result = await agent.run("Start", {
      mailbox,
      persistItems: (_items, source) => {
        sources.push(source);
      },
    });
    assert.equal(result.stopReason, "final_answer");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].input.slice(-2), [
      { type: "function_call_output", call_id: "read-1", output: "old result" },
      { role: "user", content: "Use the newer instruction" },
    ]);
    assert.equal(sources.at(-2), "user_prompt");
    assert.equal(mailbox.size, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Esc can retract an unanswered draft while keeping a pending runtime notice in history", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-notice-draft-"));
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
  };
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: model.id,
    permission: "read-write",
    sessionsDir: root,
  });
  t.after(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  session.appendItems(
    [{ role: "user", content: "Earlier prompt" }],
    "user_prompt",
  );
  const beforeItems = session.getItems().length;
  const prompt = "  keep my draft\n";
  const notice = {
    role: "user",
    content: '[internal] Command job {"type":"stalled"}',
  } as const;
  const controller = new AbortController();
  let acknowledged = false;
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      const { input } = JSON.parse(String(init.body));
      assert.deepEqual(input.slice(-2), [
        notice,
        { role: "user", content: prompt },
      ]);
      controller.abort(new Error("Interrupted by user (Esc)."));
      throw controller.signal.reason;
    },
  );
  const agent = new Agent({
    model,
    systemPrompt: "sys",
    tempDir: session.header.tempDir,
  });
  const result = await agent.run(prompt, {
    signal: controller.signal,
    recovery: { session },
    nextInternalNotice: () =>
      acknowledged
        ? undefined
        : {
            content: notice.content,
            acknowledge: () => {
              acknowledged = true;
            },
          },
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(result.stopReason, "cancelled");
  assert.equal(acknowledged, true);
  assert.equal(session.retractUnansweredPrompt(beforeItems, prompt), true);
  assert.deepEqual(session.getUserPrompts(), ["Earlier prompt"]);

  const reopened = SessionStore.open(session.filePath, { sessionsDir: root });
  const retained = reopened.getItems();
  assert.deepEqual(retained.at(-1), notice);
  assert.equal(reopened.getItemSource(retained.length - 1), "internal");
  assert.deepEqual(reopened.getUserPrompts(), ["Earlier prompt"]);
});

test("recovery drains notices at its next fresh request and observes newly committed outputs", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-notice-recovery-"));
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
  };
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
  const toolNames = ["earlier", "saved"];
  const calls = toolNames.map((name) => ({
    type: "function_call",
    call_id: name,
    name,
    arguments: "{}",
  }));
  const executed: string[] = [];
  const registry = new ToolRegistry();
  for (const name of toolNames) {
    registry.register({
      name,
      description: "Return a result",
      parameters: { type: "object", properties: {} },
      execute: () => {
        executed.push(name);
        return { content: name, meta: { event: name } };
      },
    });
  }
  const requests: ResponseItem[][] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)).input);
      if (requests.length === 1) {
        return eventStream([
          { type: "response.output_text.delta", delta: "partial" },
          {
            type: "response.incomplete",
            response: { incomplete_details: { reason: "max_output_tokens" } },
          },
        ]);
      }
      return eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output:
              requests.length === 2
                ? calls
                : [
                    {
                      type: "message",
                      role: "assistant",
                      content: [{ type: "output_text", text: "finished" }],
                    },
                  ],
            usage: { input_tokens: 2, output_tokens: 1 },
          },
        },
      ]);
    },
  );
  const agent = new Agent(
    { model, systemPrompt: "sys", tempDir: session.header.tempDir },
    registry,
  );
  const failed = await agent.run("Start", { recovery: { session } });
  assert.equal(failed.stopReason, "provider_error");
  assert.equal(session.getRecoverableTurn(model)?.request.turn, 1);

  const notice = { role: "user", content: "Runtime update" } as const;
  let noticeReads = 0;
  let acknowledged = false;
  const committed: string[] = [];
  const output = (name: string) => ({
    type: "function_call_output",
    call_id: name,
    output: name,
  });
  const options: AgentRunOptions = {
    recovery: { session, retry: true },
    nextInternalNotice: () => {
      if (acknowledged) return undefined;
      noticeReads++;
      return {
        content: notice.content,
        acknowledge: () => {
          const items = session.getItems();
          assert.deepEqual(items.at(-1), notice);
          assert.equal(session.getItemSource(items.length - 1), "internal");
          acknowledged = true;
        },
      };
    },
    onToolOutputCommitted: (name, result) => {
      assert.deepEqual(session.getItems().at(-1), output(name));
      assert.deepEqual(result.meta, { event: name });
      committed.push(name);
    },
  };
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.call.id === "saved")
      throw new Error("Interrupted after saving the tool result");
  });
  await assert.rejects(
    agent.run(null, options),
    /after saving the tool result/,
  );
  unsubscribe();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], requests[0]);
  assert.deepEqual(committed, ["earlier"]);
  assert.equal(noticeReads, 0);
  const interrupted = session.getRecoverableTurn(model);
  assert.equal(interrupted?.results.has("saved"), true);
  assert.equal(interrupted?.outputs.has("saved"), false);

  const recovered = await agent.run(null, options);
  assert.equal(recovered.finalText, "finished");
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2]?.slice(-3), [...toolNames.map(output), notice]);
  assert.deepEqual(executed, toolNames);
  assert.deepEqual(committed, toolNames);
  assert.equal(noticeReads, 1);
  assert.equal(acknowledged, true);
  assert.equal(session.getUserPromptCount(), 1);
});

test("deliverNow interrupts the in-flight request and sends queued messages at once", async () => {
  const originalFetch = globalThis.fetch;
  const mailbox = new MessageMailbox();
  const mailboxUpdates: Array<number | string> = [];
  mailbox.onChange(() => mailboxUpdates.push(mailbox.size));
  mailbox.onTake((_count, entries) =>
    mailboxUpdates.push(...entries.map(({ id }) => id)),
  );
  const requests: any[] = [];
  let firstAborted = false;
  let deliveredId: string | undefined;
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 1) {
      // A slow first response: it only ends when the request is aborted.
      setTimeout(() => {
        deliveredId = mailbox.enqueue("Actually, do this instead").id;
        const withdrawn = mailbox.enqueue("Withdraw this message");
        mailbox.removeById(withdrawn.id);
        mailbox.deliverNow();
      }, 20);
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener(
          "abort",
          () => {
            firstAborted = true;
            reject(init.signal!.reason);
          },
          { once: true },
        ),
      );
    }
    return Promise.resolve(
      eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "switched" }],
              },
            ],
            usage: { input_tokens: 2, output_tokens: 1 },
          },
        },
      ]),
    );
  }) as typeof fetch;
  try {
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "sys",
      },
      new ToolRegistry(),
    );
    const result = await agent.run("Start", { mailbox });
    assert.equal(firstAborted, true);
    assert.equal(result.stopReason, "final_answer");
    assert.equal(result.finalText, "switched");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].input.slice(-2), [
      { role: "user", content: "Start" },
      { role: "user", content: "Actually, do this instead" },
    ]);
    assert.ok(deliveredId);
    assert.deepEqual(mailboxUpdates, [1, 2, 1, 0, deliveredId]);
    assert.equal(mailbox.size, 0);
    assert.equal(mailbox.isPaused, false);
    assert.equal(new MessageMailbox().deliverNow(), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an unsupported queued image ends the run cleanly without persisting it", async () => {
  const originalFetch = globalThis.fetch;
  const mailbox = new MessageMailbox();
  const image = imagePartFromBytes(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "queue-1",
              name: "queue",
              arguments: "{}",
            },
          ],
          usage: { input_tokens: 20, output_tokens: 5 },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const registry = new ToolRegistry().register({
      name: "queue",
      description: "queue",
      parameters: { type: "object" },
      execute: () => {
        mailbox.enqueue([image]);
        return { content: "queued" };
      },
    });
    const agent = new Agent(
      {
        model: {
          id: "text",
          baseUrl: "https://example.test/v1",
          apiKey: "k",
          supportsImages: false,
        },
        systemPrompt: "permission",
      },
      registry,
    );
    const saved: unknown[] = [];
    let ended = false;
    agent.subscribe((event) => {
      if (event.type === "run_end") ended = true;
    });
    const result = await agent.run("start", {
      mailbox,
      persistItems: (items) => {
        saved.push(...items);
      },
    });
    assert.equal(result.stopReason, "provider_error");
    assert.match(
      result.error ?? "",
      /Queued message rejected.*IMAGE_INPUT_UNSUPPORTED/,
    );
    assert.equal(ended, true);
    assert.equal(mailbox.size, 0);
    assert.equal(requests, 1);
    assert.equal(
      saved.some(
        (item: any) => item.role === "user" && Array.isArray(item.content),
      ),
      false,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("queued image budget includes images already present in the active history", async () => {
  const originalFetch = globalThis.fetch;
  const mailbox = new MessageMailbox();
  const jpeg = Buffer.alloc(imageDefaults.maxImageBytes);
  jpeg.set([0xff, 0xd8, 0xff]);
  jpeg.set([0xff, 0xd9], jpeg.length - 2);
  const image = imagePartFromBytes(jpeg);
  globalThis.fetch = (async () =>
    eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "queue-1",
              name: "queue",
              arguments: "{}",
            },
          ],
          usage: { input_tokens: 20, output_tokens: 5 },
        },
      },
    ])) as typeof fetch;
  try {
    const registry = new ToolRegistry().register({
      name: "queue",
      description: "queue",
      parameters: { type: "object" },
      execute: () => {
        mailbox.enqueue([image]);
        return { content: "queued" };
      },
    });
    const agent = new Agent(
      {
        model: {
          id: "vision",
          baseUrl: "https://example.test/v1",
          apiKey: "k",
        },
        systemPrompt: "permission",
      },
      registry,
    );
    const saved: unknown[] = [];
    const result = await agent.run("continue", {
      mailbox,
      history: [
        { role: "developer", content: "permission" },
        { role: "user", content: [image, image, image] },
      ],
      persistItems: (items) => {
        saved.push(...items);
      },
    });
    assert.equal(result.stopReason, "provider_error");
    assert.match(result.error ?? "", /IMAGE_BUDGET_EXCEEDED/);
    assert.equal(mailbox.size, 0);
    assert.equal(
      saved.some(
        (item: any) => item.role === "user" && Array.isArray(item.content),
      ),
      false,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mailbox pause during a tool plan lets the active tool settle and skips later tools", async () => {
  const originalFetch = globalThis.fetch;
  const mailbox = new MessageMailbox();
  const effects: string[] = [];
  const requests: any[] = [];
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const output =
      requests.length === 1
        ? ["first", "second"].map((id) => ({
            type: "function_call",
            call_id: id,
            name: "effect",
            arguments: JSON.stringify({ id }),
          }))
        : [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "revised" }],
            },
          ];
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output,
          usage: { input_tokens: 2, output_tokens: 1 },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const registry = new ToolRegistry().register({
      name: "effect",
      description: "Effect",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      execute: ({ id }: { id: string }) => {
        effects.push(id);
        if (id === "first") {
          mailbox.pause();
          mailbox.enqueue("Stop the old plan");
        }
        return { content: id };
      },
    });
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "sys",
      },
      registry,
    );
    const result = await agent.run("Start", { mailbox });
    assert.equal(result.stopReason, "final_answer");
    assert.deepEqual(effects, ["first"]);
    assert.deepEqual(requests[1].input.slice(-3), [
      { type: "function_call_output", call_id: "first", output: "first" },
      {
        type: "function_call_output",
        call_id: "second",
        output:
          "ERROR: Tool call skipped because the user paused this tool plan.",
      },
      { role: "user", content: "Stop the old plan" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a queued user message ends wait_graph and is answered while the graph keeps running", async () => {
  const originalFetch = globalThis.fetch;
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-wait-message-"));
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "axiom-wait-temp-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store: TaskGraphStore = {
    getTaskGraphs: () => [],
    getUserPromptCount: () => 1,
    appendTaskGraph: () => {},
  };
  const scheduler = new TaskGraphScheduler(
    store,
    { connectedDirs: [root], tempDir },
    1,
    async () => {
      await gate;
      return { result: "child result" };
    },
  );
  const registry = new ToolRegistry();
  for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
  const requests: any[] = [];
  let graphId = "";
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    let output: unknown[];
    if (requests.length === 1) {
      output = [
        {
          type: "function_call",
          call_id: "submit-1",
          name: "submit_graph",
          arguments: JSON.stringify({
            tasks: [
              {
                id: "inspect",
                goal: "Inspect the workspace",
                dependsOn: [],
                inputs: [],
                deliverable: "A short report",
                writeScope: [],
                acceptance: ["Reports findings"],
                verification: ["Check the report"],
              },
            ],
          }),
        },
      ];
    } else if (requests.length === 2) {
      const submitted = JSON.parse(
        String(
          body.input.find((item: any) => item.type === "function_call_output")
            ?.output,
        ),
      );
      graphId = submitted.id;
      output = [
        {
          type: "function_call",
          call_id: "wait-1",
          name: "wait_graph",
          arguments: JSON.stringify({ graphId }),
        },
      ];
    } else {
      output = [
        {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: "The graph is still running; here is the update.",
            },
          ],
        },
      ];
    }
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output,
          usage: { input_tokens: 2, output_tokens: 1 },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "sys",
        connectedDirs: [root],
        tempDir,
      },
      registry,
    );
    const mailbox = new MessageMailbox();
    let waitStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      waitStarted = resolve;
    });
    agent.subscribe((event) => {
      if (event.type === "tool_call_start" && event.call.name === "wait_graph")
        waitStarted();
    });
    const run = agent.run("Start", { mailbox });
    await started;
    mailbox.enqueue("What is happening?");
    const result = await run;

    assert.equal(result.stopReason, "final_answer");
    assert.equal(
      result.finalText,
      "The graph is still running; here is the update.",
    );
    assert.equal(requests.length, 3);
    const waitOutput = requests[2].input.find(
      (item: any) =>
        item.type === "function_call_output" && item.call_id === "wait-1",
    );
    const partial = JSON.parse(String(waitOutput?.output));
    assert.equal(partial.status, "running");
    assert.equal(partial.wait.completed, false);
    assert.equal(partial.wait.interruptedBy, "user_message");
    assert.match(partial.wait.note, /still running/);
    assert.deepEqual(requests[2].input.slice(-2), [
      waitOutput,
      { role: "user", content: "What is happening?" },
    ]);
    assert.equal(scheduler.get(graphId).status, "running");

    release();
    const final = await scheduler.wait(graphId);
    assert.equal(final.status, "completed");
    assert.equal(final.tasks[0]!.result, "child result");
  } finally {
    release();
    await scheduler.cancelAll();
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("agent replays response items and returns function results by call_id", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "axiom-provider-test-"));
  const requests: Array<{ url: string; body: any }> = [];
  const originalFetch = globalThis.fetch;
  const reasoning = {
    type: "reasoning",
    id: "rs_1",
    encrypted_content: "encrypted-reasoning",
  };
  const call = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "echo",
    arguments: '{"value":"ok"}',
  };
  const message = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "finished" }],
  };
  const responses = [
    {
      status: "completed",
      output: [reasoning, call],
      usage: {
        input_tokens: 50,
        output_tokens: 7,
        input_tokens_details: { cached_tokens: 10 },
        output_tokens_details: { reasoning_tokens: 3 },
      },
    },
    {
      status: "completed",
      output: [message],
      usage: { input_tokens: 70, output_tokens: 4 },
    },
  ];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return eventStream([
      { type: "response.output_text.delta", delta: "partial" },
      { type: "response.completed", response: responses[requests.length - 1] },
    ]);
  }) as typeof fetch;
  try {
    const registry = new ToolRegistry().register({
      name: "echo",
      description: "Echo a value",
      parameters: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
      },
      execute: ({ value }: { value: string }) => ({ content: value }),
    });
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
          reasoningEffort: "high",
        },
        systemPrompt: "Use tools",
        tempDir,
      },
      registry,
    );
    const responseOrder: string[] = [];
    agent.subscribe((event) => {
      if (event.type === "model_response")
        responseOrder.push("usage " + event.response.usage.rawPromptTokens);
      if (event.type === "tool_call_start")
        responseOrder.push("tool " + event.call.name);
      if (event.type === "turn_end")
        responseOrder.push("end " + event.summary.turn);
    });
    const sources: Array<{ role?: string; source?: string }> = [];
    const result = await agent.run("echo ok", {
      persistItems: (items, source) => {
        for (const item of items)
          sources.push({
            role:
              "role" in item && typeof item.role === "string"
                ? item.role
                : undefined,
            source,
          });
      },
    });

    assert.equal(result.finalText, "finished");
    assert.equal(result.stopReason, "final_answer");
    assert.deepEqual(responseOrder, [
      "usage 50",
      "tool echo",
      "end 1",
      "usage 70",
      "end 2",
    ]);
    assert.deepEqual(sources.slice(0, 2), [
      { role: "developer", source: undefined },
      { role: "user", source: "user_prompt" },
    ]);
    assert.equal(result.turns.length, 2);
    assert.equal(result.totalUsage.rawPromptTokens, 120);
    assert.equal(result.totalUsage.cachedTokens, 10);
    assert.equal(result.totalUsage.reasoningTokens, 3);
    assert.deepEqual(
      requests.map((request) => request.url),
      [
        "https://example.test/v1/responses",
        "https://example.test/v1/responses",
      ],
    );
    assert.deepEqual(requests[0].body.input, [
      { role: "developer", content: "Use tools" },
      { role: "user", content: "echo ok" },
    ]);
    assert.deepEqual(requests[0].body.reasoning, {
      effort: "high",
      summary: "auto",
    });
    assert.deepEqual(requests[0].body.include, ["reasoning.encrypted_content"]);
    assert.equal(requests[0].body.store, false);
    assert.equal(requests[0].body.tools[0].strict, false);
    assert.deepEqual(requests[1].body.input.slice(2), [
      reasoning,
      call,
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("two edits of the same revision run in order and the second reports STALE_FILE", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-edit-race-"));
  const file = path.join(dir, "target.txt");
  writeFileSync(file, "alpha\n");
  const originalFetch = globalThis.fetch;
  const output: Array<{ call_id: string; output: string }> = [];
  let requests = 0;
  globalThis.fetch = (async (_url, init) => {
    requests++;
    if (requests === 1) {
      return eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: "read-0",
                name: "read",
                arguments: JSON.stringify({ files: [{ path: file }] }),
              },
            ],
            usage: { input_tokens: 5, output_tokens: 5 },
          },
        },
      ]);
    }
    if (requests === 2) {
      const calls = ["one", "two"].map((newText, index) => ({
        type: "function_call",
        call_id: `edit-${index}`,
        name: "edit",
        arguments: JSON.stringify({
          files: [
            {
              path: file,
              edits: [{ old_text: "alpha", new_text: newText }],
            },
          ],
        }),
      }));
      return eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: calls,
            usage: { input_tokens: 5, output_tokens: 5 },
          },
        },
      ]);
    }
    output.push(
      ...JSON.parse(String(init?.body)).input.filter(
        (item: { type?: string; call_id?: string }) =>
          item.type === "function_call_output" &&
          item.call_id?.startsWith("edit-"),
      ),
    );
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "done" }],
            },
          ],
          usage: { input_tokens: 5, output_tokens: 5 },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "sys",
        connectedDirs: [dir],
        tempDir: dir,
      },
      new ToolRegistry().register(createReadTool()).register(createEditTool()),
    );
    const result = await agent.run("edit twice");
    assert.equal(result.stopReason, "final_answer");
    assert.equal(readFileSync(file, "utf8"), "one\n");
    assert.match(
      output[0]!.output,
      /Edited .*target\.txt.*revision=[A-Za-z0-9_-]{16}/,
    );
    assert.match(output[1]!.output, /STALE_FILE/);
    assert.match(output[1]!.output, /current [A-Za-z0-9_-]{16}/);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verification rejection without feedback stops without accepting text or terminating tool", async () => {
  const originalFetch = globalThis.fetch;
  const responses = [
    {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "unverified" }],
        },
      ],
      usage: { input_tokens: 5, output_tokens: 5 },
    },
    {
      status: "completed",
      output: [
        {
          type: "function_call",
          call_id: "finish",
          name: "finish",
          arguments: "{}",
        },
      ],
      usage: { input_tokens: 5, output_tokens: 5 },
    },
  ];
  try {
    for (const response of responses) {
      let requests = 0;
      globalThis.fetch = (async () => {
        requests++;
        return eventStream([{ type: "response.completed", response }]);
      }) as typeof fetch;
      const agent = new Agent(
        {
          model: {
            id: "test",
            baseUrl: "https://example.test/v1",
            apiKey: "key",
          },
          systemPrompt: "sys",
          maxTurns: 3,
          verificationGate: () => ({ ok: false }),
        },
        new ToolRegistry().register({
          name: "finish",
          description: "Finish",
          parameters: { type: "object", properties: {} },
          execute: () => ({ content: "done", terminate: true }),
        }),
      );
      const result = await agent.run("go");
      assert.equal(result.stopReason, "verification_failed");
      assert.equal(result.finalText, null);
      assert.equal(result.terminatingTool, undefined);
      assert.equal(result.hitMaxTurns, false);
      assert.equal(requests, 1);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejected finalText does not leak when agent subsequently hits maxTurns", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "axiom-provider-test-"));
  const originalFetch = globalThis.fetch;
  const draftMsg = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "bad draft" }],
  };
  const toolCall = {
    type: "function_call",
    id: "fc_2",
    call_id: "call_2",
    name: "noop",
    arguments: "{}",
  };
  const responses = [
    {
      status: "completed",
      output: [draftMsg],
      usage: { input_tokens: 10, output_tokens: 2 },
    },
    {
      status: "completed",
      output: [toolCall],
      usage: { input_tokens: 15, output_tokens: 2 },
    },
  ];
  let idx = 0;
  const promptSources: string[] = [];
  globalThis.fetch = (async () =>
    eventStream([
      { type: "response.completed", response: responses[idx++] },
    ])) as typeof fetch;
  try {
    const registry = new ToolRegistry().register({
      name: "noop",
      description: "No-op tool",
      parameters: { type: "object", properties: {} },
      execute: () => ({ content: "ok" }),
    });
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "sys",
        tempDir,
        maxTurns: 2,
        verificationGate: () => ({ ok: false, feedback: "missing evidence" }),
      },
      registry,
    );
    const result = await agent.run("go", {
      persistItems: (_items, source) => {
        if (source) promptSources.push(source);
      },
    });
    assert.equal(result.finalText, null);
    assert.equal(result.hitMaxTurns, true);
    assert.deepEqual(promptSources, ["user_prompt", "internal"]);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("empty model output has an explicit end reason and is never accepted as an answer", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [],
          usage: { input_tokens: 2, output_tokens: 0 },
        },
      },
    ])) as typeof fetch;
  try {
    const agent = new Agent({
      model: { id: "test", baseUrl: "https://example.test/v1", apiKey: "key" },
      systemPrompt: "sys",
    });
    let eventReason: string | undefined;
    agent.subscribe((event) => {
      if (event.type === "run_end") eventReason = event.summary.stopReason;
    });
    const result = await agent.run("go");
    assert.equal(result.stopReason, "empty_response");
    assert.equal(result.finalText, null);
    assert.equal(result.hitMaxTurns, false);
    assert.equal(eventReason, "empty_response");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cancellation before request is reported without calling the provider", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    throw new Error("unexpected request");
  }) as typeof fetch;
  try {
    const controller = new AbortController();
    controller.abort(new Error("user interrupted"));
    const agent = new Agent({
      model: { id: "test", baseUrl: "https://example.test/v1", apiKey: "key" },
      systemPrompt: "sys",
    });
    const result = await agent.run("go", { signal: controller.signal });
    assert.equal(result.stopReason, "cancelled");
    assert.equal(result.error, "user interrupted");
    assert.equal(result.turns.length, 0);
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cancellation after a tool effect skips later sequential effects and records both results", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  let requests = 0;
  const effects: string[] = [];
  const persisted: unknown[] = [];
  const calls = ["first", "second"].map((id) => ({
    type: "function_call",
    call_id: id,
    name: "effect",
    arguments: JSON.stringify({ id }),
  }));
  globalThis.fetch = (async () => {
    requests++;
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: calls,
          usage: { input_tokens: 2, output_tokens: 2 },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const registry = new ToolRegistry().register({
      name: "effect",
      description: "Apply effect",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      execute: ({ id }: { id: string }) => {
        effects.push(id);
        controller.abort(new Error("user interrupted"));
        return { content: `effect ${id}` };
      },
    });
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "sys",
      },
      registry,
    );
    const result = await agent.run("go", {
      signal: controller.signal,
      persistItems: (items) => {
        persisted.push(...items);
      },
    });
    assert.equal(result.stopReason, "cancelled");
    assert.deepEqual(effects, ["first"]);
    assert.deepEqual(persisted.slice(-2), [
      {
        type: "function_call_output",
        call_id: "first",
        output: "effect first",
      },
      {
        type: "function_call_output",
        call_id: "second",
        output: "ERROR: Tool call skipped because the run was cancelled.",
      },
    ]);
    assert.equal(requests, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parallel tool outputs commit in model order before runtime notices drain", async () => {
  const originalFetch = globalThis.fetch;
  const order: string[] = [];
  const notices: string[] = [];
  let noticeReads = 0;
  const calls = ["slow", "fast", "write", "after"].map((name) => ({
    type: "function_call",
    call_id: name,
    name,
    arguments: "{}",
  }));
  const requests: ResponseItem[][] = [];
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)).input);
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output:
            requests.length === 1
              ? calls
              : [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "done" }],
                  },
                ],
          usage: { input_tokens: 2, output_tokens: 2 },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const emptyParameters = { type: "object", properties: {} };
    const registry = new ToolRegistry()
      .register({
        name: "slow",
        description: "Slow read",
        parallelSafe: true,
        parameters: emptyParameters,
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          order.push("slow");
          return { content: "slow" };
        },
      })
      .register({
        name: "fast",
        description: "Fast read",
        parallelSafe: true,
        parameters: emptyParameters,
        execute: () => {
          order.push("fast");
          notices.push("fast", "Runtime update", "Next update");
          return { content: "fast" };
        },
      })
      .register({
        name: "write",
        description: "Write",
        parameters: emptyParameters,
        execute: () => {
          order.push("write");
          return { content: "write" };
        },
      })
      .register({
        name: "after",
        description: "Read after write",
        parallelSafe: true,
        parameters: emptyParameters,
        execute: () => {
          order.push("after");
          return { content: "after" };
        },
      });
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "sys",
      },
      registry,
    );
    const executionEnds: string[] = [];
    const persistedEnds: string[] = [];
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end")
        executionEnds.push(event.call.name);
      if (event.type === "tool_call_end") persistedEnds.push(event.call.name);
    });
    const output = (name: string) => ({
      type: "function_call_output",
      call_id: name,
      output: name,
    });
    const outputs: ResponseItem[] = [];
    const internalItems: ResponseItem[] = [];
    const committed: string[] = [];
    const result = await agent.run("go", {
      mailbox: new MessageMailbox(),
      onMailboxMessages: () =>
        assert.fail("runtime notice entered the mailbox"),
      nextInternalNotice: () => {
        noticeReads++;
        const content = notices[0];
        if (content === undefined) return;
        return {
          content,
          acknowledge: () => {
            assert.deepEqual(internalItems.at(-1), { role: "user", content });
            assert.equal(requests.length, content === "Runtime update" ? 1 : 2);
            assert.equal(notices.shift(), content);
          },
        };
      },
      onToolOutputCommitted: (name, result) => {
        assert.equal(result.content, name);
        assert.deepEqual(outputs.at(-1), output(name));
        committed.push(name);
        if (name === "fast") assert.equal(notices.shift(), result.content);
      },
      persistItems: async (items, source) => {
        await Promise.resolve();
        if (source === "internal") internalItems.push(...items);
        outputs.push(
          ...items.filter(
            (item) => "type" in item && item.type === "function_call_output",
          ),
        );
      },
    });
    assert.equal(result.stopReason, "final_answer");
    assert.deepEqual(order, ["fast", "slow", "write", "after"]);
    assert.deepEqual(executionEnds, ["fast", "slow", "write", "after"]);
    assert.deepEqual(persistedEnds, ["slow", "fast", "write", "after"]);
    assert.deepEqual(committed, persistedEnds);
    assert.equal(requests.length, 3);
    assert.equal(noticeReads, 5);
    const firstNotice = { role: "user", content: "Runtime update" };
    const secondNotice = { role: "user", content: "Next update" };
    assert.deepEqual(internalItems, [firstNotice, secondNotice]);
    assert.deepEqual(requests[1]?.slice(-5), [
      ...persistedEnds.map(output),
      firstNotice,
    ]);
    assert.deepEqual(requests[2]?.slice(-1), [secondNotice]);
    assert.deepEqual(notices, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test(
  "cancellation reaches a bounded outcome when a tool ignores AbortSignal",
  { timeout: 5000 },
  async () => {
    const originalFetch = globalThis.fetch;
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    globalThis.fetch = (async () =>
      eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: "hung-1",
                name: "hung_tool",
                arguments: "{}",
              },
            ],
            usage: { input_tokens: 2, output_tokens: 2 },
          },
        },
      ])) as typeof fetch;
    try {
      const registry = new ToolRegistry().register({
        name: "hung_tool",
        description: "Ignores AbortSignal",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          markStarted();
          await gate;
          return { content: "late result" };
        },
      });
      const agent = new Agent(
        {
          model: {
            id: "test",
            baseUrl: "https://example.test/v1",
            apiKey: "key",
          },
          systemPrompt: "sys",
          cancelGraceMs: 40,
        },
        registry,
      );
      const persisted: ResponseItem[] = [];
      const run = agent.run("go", {
        signal: controller.signal,
        persistItems: (items) => {
          persisted.push(...items);
        },
      });
      await started;
      controller.abort(new Error("user interrupted"));
      const result = await run;

      assert.equal(result.stopReason, "cancelled");
      assert.equal(result.error, "user interrupted");
      const toolOutput = persisted.find(
        (
          item,
        ): item is Extract<ResponseItem, { type: "function_call_output" }> =>
          "type" in item &&
          item.type === "function_call_output" &&
          item.call_id === "hung-1",
      );
      assert.ok(toolOutput);
      assert.match(
        String(toolOutput.output),
        /did not respond to cancellation within 40ms/,
      );
    } finally {
      release();
      globalThis.fetch = originalFetch;
    }
  },
);
