import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  prepareResponsePayload,
  ToolRegistry,
  type ResponseItem,
} from "@axiom/core";
import { Agent } from "../src/agent/agent.ts";
import {
  ContextManager,
  isContextOverflow,
  isRequestBodyOverflow,
  reportedContextLimit,
} from "../src/agent/context_manager.ts";
import { portableModelProjection } from "../src/agent/model_projection.ts";
import { contextSummaryPrompt } from "../src/prompts/context.ts";
import { SessionStore } from "../src/session/session.ts";
import {
  completedResponse as eventStream,
  eventStream as sseStream,
} from "./helpers.ts";
import {
  contextModelKey,
  contextPath,
} from "../src/session/session_context.ts";

test("checkpoint restores a canonical projection and rewind invalidates covered history", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "axiom-context-"));
  const model = { id: "m", baseUrl: "https://example.test/v1" };
  const session = SessionStore.create({
    connectedDirs: [tmp],
    sessionsDir: path.join(tmp, "sessions"),
    modelId: "m",
    permission: "read-write",
  });
  const compacted: ResponseItem[] = [
    { type: "compaction", encrypted_content: "opaque" },
  ];
  try {
    session.appendContextSettings({
      ...model,
      apiKey: "k",
      contextWindowTokens: 10000,
    });
    session.appendItems([
      { role: "developer", content: "permission" },
      { role: "user", content: "first" },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "answer" }],
      },
    ]);
    session.appendContextCheckpoint(model, "server", 3, compacted);
    session.appendItems([{ role: "user", content: "second" }]);
    const reopened = SessionStore.open(session.filePath, {
      sessionsDir: path.join(tmp, "sessions"),
    });
    assert.equal(
      reopened.getContextSettings(model)?.contextWindowTokens,
      10000,
    );
    assert.deepEqual(reopened.getRequestProjection(model), [
      ...compacted,
      { role: "user", content: "second" },
    ]);
    reopened.rewindToUserMessage(2);
    assert.deepEqual(reopened.getRequestProjection(model), compacted);
    reopened.rewindToUserMessage(1);
    assert.deepEqual(reopened.getRequestProjection(model), [
      { role: "developer", content: "permission" },
    ]);
    assert.equal(reopened.getContextCheckpoint(model), undefined);
    assert.equal(
      reopened.getContextSettings(model)?.contextWindowTokens,
      10000,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("overflow handling distinguishes confirmed token limits from transport and image errors", () => {
  assert.equal(
    reportedContextLimit(new Error("maximum context length is 8,192 tokens")),
    8192,
  );
  assert.equal(
    reportedContextLimit(new Error("context window exceeded")),
    undefined,
  );
  assert.equal(
    isContextOverflow(
      new Error('Responses stream error: {"code":"context_length_exceeded"}'),
    ),
    true,
  );
  assert.equal(isContextOverflow(new Error("context window exceeded")), true);
  assert.equal(
    isContextOverflow(
      new Error(
        "HTTP 400 from https://example.test/v1/responses: invalid context window configuration",
      ),
    ),
    false,
  );
  assert.equal(
    isContextOverflow(new Error("IMAGE_BUDGET_EXCEEDED: too many image bytes")),
    false,
  );
  const bodyError = new Error(
    "HTTP 413 from https://example.test/v1/responses: payload too large",
  );
  assert.equal(isContextOverflow(bodyError), false);
  assert.equal(isRequestBodyOverflow(bodyError), true);
});

test("checkpoint refuses pending tool calls and resume closes them before compaction", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "axiom-context-"));
  const model = { id: "m", baseUrl: "https://example.test/v1" };
  const session = SessionStore.create({
    connectedDirs: [tmp],
    sessionsDir: path.join(tmp, "sessions"),
    modelId: "m",
    permission: "read-write",
  });
  try {
    session.appendItems([
      { type: "function_call", call_id: "one", name: "edit", arguments: "{}" },
    ]);
    assert.throws(
      () =>
        session.appendContextCheckpoint(model, "server", 1, [
          { type: "compaction" },
        ]),
      /unfinished tool/,
    );
    assert.equal(session.closeInterruptedToolCalls(), 1);
    session.appendContextCheckpoint(model, "server", 2, [
      { type: "compaction", encrypted_content: "opaque" },
    ]);
    assert.equal(
      SessionStore.open(session.filePath, {
        sessionsDir: path.join(tmp, "sessions"),
      }).getRequestProjection(model).length,
      1,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("each conversation line identifies its model; a context JSON restores specs and rewind restores selection", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "axiom-model-context-"));
  const sessionsDir = path.join(tmp, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmp],
    sessionsDir,
    modelId: "org/old:full",
    permission: "read-write",
  });
  const oldModel = {
    id: "org/old:full",
    baseUrl: "https://gateway.test/v1",
    apiKey: "k",
    contextWindowTokens: 200000,
  };
  const newModel = {
    ...oldModel,
    id: "org/new:full",
    contextWindowTokens: 48000,
  };
  try {
    session.appendContextSettings(oldModel, "fallback");
    session.appendItems([
      { role: "developer", content: "permission" },
      { role: "user", content: "first" },
      { type: "reasoning", encrypted_content: "old opaque" },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "answer" }],
      },
    ]);
    session.appendModelChange(newModel.id);
    session.appendContextSettings(newModel, "gateway");
    session.appendContextCheckpoint(
      newModel,
      "client",
      session.getItems().length,
      portableModelProjection(session.getItems()),
    );
    session.appendItems([{ role: "user", content: "second" }]);
    const records = readFileSync(session.filePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(
      records.every(
        (record) =>
          typeof record.modelId === "string" && record.modelId.length > 0,
      ),
    );
    assert.equal(
      records.filter((record) => record.type === "item").at(-1).modelId,
      newModel.id,
    );
    assert.ok(!records.some((record) => record.type === "context_settings"));
    const sidecar = contextPath(session.filePath);
    const context = JSON.parse(readFileSync(sidecar, "utf8"));
    assert.equal(context.activeModelKey, contextModelKey(newModel));
    assert.equal(Object.hasOwn(context, "activeModelId"), false);
    assert.equal(
      context.models[`${newModel.baseUrl}|${newModel.id}`].contextWindowTokens,
      48000,
    );
    writeFileSync(
      sidecar,
      JSON.stringify({ ...context, activeModelId: oldModel.id }),
    );
    const restored = SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(restored.getCurrentModelId(), newModel.id);
    assert.equal(
      restored.getContextSettings(newModel)?.contextWindowTokens,
      48000,
    );
    assert.ok(
      !JSON.stringify(restored.getRequestProjection(newModel)).includes(
        "old opaque",
      ),
    );
    restored.rewindToUserMessage(2);
    assert.equal(restored.getCurrentModelId(), newModel.id);
    restored.rewindToUserMessage(1);
    assert.equal(restored.getCurrentModelId(), oldModel.id);
    const rewoundContext = JSON.parse(readFileSync(sidecar, "utf8"));
    assert.equal(rewoundContext.activeModelKey, contextModelKey(oldModel));
    assert.equal(Object.hasOwn(rewoundContext, "activeModelId"), false);
    assert.equal(
      restored.getContextSettings(oldModel)?.contextWindowTokens,
      200000,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("a model change invalidates an earlier opaque checkpoint, including after reopening", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "axiom-model-boundary-"));
  const sessionsDir = path.join(tmp, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmp],
    sessionsDir,
    modelId: "org/first",
    permission: "read-write",
  });
  const first = { id: "org/first", baseUrl: "https://gateway.test/v1" };
  const second = { ...first, id: "org/second" };
  try {
    session.appendItems([
      { role: "developer", content: "permission" },
      { role: "user", content: "hello" },
      { type: "compaction", encrypted_content: "first secret" },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "hi" }],
      },
    ]);
    session.appendContextCheckpoint(first, "server", 4, [
      { type: "compaction", encrypted_content: "first secret" },
    ]);
    session.appendModelChange(second.id);
    assert.equal(session.getContextCheckpoint(first), undefined);
    const reopened = SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(reopened.hasSwitchedModels(), true);
    assert.equal(reopened.getContextCheckpoint(second), undefined);
    reopened.appendContextCheckpoint(
      second,
      "client",
      reopened.getItems().length,
      portableModelProjection(reopened.getItems()),
    );
    assert.ok(
      !JSON.stringify(reopened.getRequestProjection(second)).includes(
        "first secret",
      ),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("automatic server compaction is persisted after paired tools and replayed on resume", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "axiom-context-"));
  const session = SessionStore.create({
    connectedDirs: [tmp],
    sessionsDir: path.join(tmp, "sessions"),
    modelId: "m",
    permission: "read-write",
  });
  const model = {
    id: "m",
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    contextWindowTokens: 10000,
  };
  const requests: any[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return eventStream(
      requests.length === 1
        ? [
            { type: "compaction", encrypted_content: "opaque" },
            {
              type: "function_call",
              call_id: "one",
              name: "lookup",
              arguments: "{}",
            },
          ]
        : [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "done" }],
            },
          ],
    );
  }) as typeof fetch;
  try {
    const registry = new ToolRegistry().register({
      name: "lookup",
      description: "lookup",
      parameters: { type: "object", properties: {} },
      execute: () => ({ content: "found" }),
    });
    const agent = new Agent(
      {
        model,
        systemPrompt: "permission",
        connectedDirs: [tmp],
        tempDir: session.header.tempDir,
      },
      registry,
    );
    const statuses: string[] = [];
    agent.subscribe((event) => {
      if (
        event.type === "context_activity" &&
        event.activity.kind === "compaction"
      )
        statuses.push(`${event.activity.mode}:${event.activity.status}`);
    });
    const result = await agent.run("first", {
      history: session.getItems(),
      persistItems: (items) => session.appendItems(items),
      contextCheckpoint: session.getContextCheckpoint(model),
      persistContextCheckpoint: (mode, through, window) => {
        session.appendContextCheckpoint(model, mode, through, window);
      },
    });
    assert.equal(result.finalText, "done");
    assert.deepEqual(statuses, ["server:started", "server:completed"]);
    assert.deepEqual(requests[0].context_management, [
      { type: "compaction", compact_threshold: 7726 },
    ]);
    assert.deepEqual(requests[1].input.slice(0, 4), [
      { type: "compaction", encrypted_content: "opaque" },
      { role: "developer", content: "permission" },
      {
        type: "function_call",
        call_id: "one",
        name: "lookup",
        arguments: "{}",
      },
      { type: "function_call_output", call_id: "one", output: "found" },
    ]);
    assert.equal(requests[1].instructions, undefined);
    assert.deepEqual(
      SessionStore.open(session.filePath, {
        sessionsDir: path.join(tmp, "sessions"),
      }).getRequestProjection(model),
      [
        requests[1].input[0],
        ...requests[1].input.slice(2),
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "done" }],
        },
      ],
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmp, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("unsupported server context management retries without duplicating the user prompt", async () => {
  const originalFetch = globalThis.fetch;
  const requests: any[] = [];
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 1)
      return new Response("unknown context_management", { status: 400 });
    return eventStream([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "ok" }],
      },
    ]);
  }) as typeof fetch;
  try {
    const agent = new Agent({
      model: {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "k",
        contextWindowTokens: 10000,
      },
      systemPrompt: "permission",
    });
    const saved: ResponseItem[] = [];
    const result = await agent.run("first", {
      persistItems: (items) => {
        saved.push(...items);
      },
    });
    assert.equal(result.finalText, "ok");
    assert.equal(requests.length, 2);
    assert.equal(requests[1].context_management, undefined);
    assert.equal(
      saved.filter((item) => "role" in item && item.role === "user").length,
      1,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("client fallback summarizes complete older items without changing the raw log", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    eventStream([
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "Goal: finish the refactor. Tool output was inspected.",
          },
        ],
      },
    ])) as typeof fetch;
  const raw: ResponseItem[] = [
    { role: "developer", content: "permission" },
    { role: "user", content: "old request " + "x".repeat(2000) },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "old answer" }],
    },
    { role: "user", content: "new request" },
  ];
  let saved: ResponseItem[] = [];
  const statuses: string[] = [];
  try {
    const manager = new ContextManager(
      {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "k",
        contextWindowTokens: 3000,
        supportsServerCompaction: false,
      },
      {
        save: (_mode, _through, window) => {
          saved = [...window];
        },
      },
      undefined,
      (activity) => {
        if (activity.kind === "compaction")
          statuses.push(
            `${activity.status}:${activity.completedChunks ?? ""}/${activity.totalChunks ?? ""}`,
          );
      },
    );
    await manager.compactClient(raw);
    assert.match(statuses[0] ?? "", /^started:\/$/);
    assert.ok(statuses.some((status) => /^progress:\d+\/\d+$/.test(status)));
    assert.match(statuses.at(-1) ?? "", /^completed:\d+\/\d+$/);
    assert.deepEqual(manager.project(raw), saved);
    assert.deepEqual(raw.at(-1), { role: "user", content: "new request" });
    assert.deepEqual(saved[0], raw[0]);
    assert.deepEqual(saved.at(-1), raw.at(-1));
    assert.match(
      String((saved[1] as { content: string }).content),
      /finish the refactor/,
    );
    assert.equal(
      JSON.parse(
        prepareResponsePayload(
          { id: "m", baseUrl: "https://example.test/v1", apiKey: "k" },
          { input: saved },
        ),
      ).input.length,
      saved.length,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("client compaction preserves real user prompts and command evidence across session resume", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-context-fidelity-"));
  const session = SessionStore.create({
    connectedDirs: [root],
    sessionsDir: root,
    modelId: "m",
    permission: "read-write",
  });
  const requests: Array<{ input: ResponseItem[]; max_output_tokens?: number }> =
    [];
  let overflows = 0;
  const model = {
    id: "m",
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    supportsServerCompaction: false,
    transport: async (request: import("@axiom/core").ModelRequest) => {
      assert.equal(request.route, "responses");
      const body = JSON.parse(request.body) as (typeof requests)[number];
      requests.push(body);
      if (
        "content" in body.input[0]! &&
        String(body.input[0].content).startsWith(contextSummaryPrompt)
      ) {
        assert.equal(body.max_output_tokens, undefined);
        return eventStream([
          {
            type: "message",
            content: [{ type: "output_text", text: "Generic history summary" }],
          },
        ]);
      }
      if (overflows++ % 2 === 0)
        return new Response("context_length_exceeded", { status: 400 });
      return eventStream([
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ok" }],
        },
      ]);
    },
  };
  const commandOutput = `[exec_command | exit_code=1, 5ms]\n${"x".repeat(3_000)}\napi.test.ts: expected legacy output`;
  const prompt = "Preserve the public output format for existing clients.";
  const update = "Use the new output format for callers that opt in.";
  const resume = (current: SessionStore) =>
    new Agent({ model, systemPrompt: "permission", connectedDirs: [root] }).run(
      null,
      {
        recovery: { session: current },
        contextCheckpoint: current.getContextCheckpoint(model),
        persistContextCheckpoint: (mode, through, window) => {
          current.appendContextCheckpoint(model, mode, through, window);
        },
      },
    );
  try {
    session.appendItems([{ role: "user", content: prompt }], "user_prompt");
    session.appendItems([
      {
        type: "function_call",
        call_id: "check",
        name: "exec_command",
        arguments: '{"command":"npm test"}',
      },
      { type: "function_call_output", call_id: "check", output: commandOutput },
      {
        type: "function_call",
        call_id: "inspect",
        name: "read",
        arguments: '{"path":"api.ts"}',
      },
      {
        type: "function_call_output",
        call_id: "inspect",
        output: "RECENT_SOURCE",
      },
    ]);
    session.appendItems(
      [{ role: "user", content: "[internal] Inspection done." }],
      "internal",
    );
    assert.equal((await resume(session)).finalText, "ok");
    const checkpoint = session.getContextCheckpoint(model)!;
    assert.equal(checkpoint.throughItem, 6);
    const first = JSON.stringify(requests.at(-1)!.input);
    assert.match(first, /Preserve the public output format/);
    assert.match(first, /npm test/);
    assert.match(first, /exit_code=1/);
    assert.match(first, /api\.test\.ts: expected legacy output/);
    assert.match(first, /RECENT_SOURCE/);
    assert.doesNotMatch(first, /x{1500}/);
    assert.equal(
      requests
        .at(-1)!
        .input.some(
          (item) =>
            "type" in item &&
            item.type === "function_call" &&
            item.call_id === "check",
        ),
      false,
    );
    session.close();

    const reopened = SessionStore.open(session.filePath, { sessionsDir: root });
    try {
      reopened.appendItems([{ role: "user", content: update }], "user_prompt");
      reopened.appendItems(
        [{ role: "user", content: "[internal] Graph finished." }],
        "internal",
      );
      assert.equal((await resume(reopened)).finalText, "ok");
      const second = JSON.stringify(requests.at(-1)!.input);
      assert.match(second, /Use the new output format for callers that opt in/);
      assert.match(second, /api\.test\.ts: expected legacy output/);
      assert.equal(
        second.match(/Recent verification evidence from the session log/g)
          ?.length,
        1,
      );
      assert.equal(
        reopened
          .getItems()
          .some(
            (item) =>
              "type" in item &&
              item.type === "function_call_output" &&
              item.output === commandOutput,
          ),
        true,
      );
    } finally {
      reopened.close();
    }
  } finally {
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("unsupported token counting waits for provider overflow before attempting compaction", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: any }> = [];
  globalThis.fetch = (async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push({ url: String(url), body });
    if (String(url).endsWith("/input_tokens"))
      return new Response("unknown input_tokens endpoint", { status: 404 });
    if (
      body.input.some(
        (item: ResponseItem) =>
          "content" in item && String(item.content).includes("OLD_RESULT"),
      )
    ) {
      if (!String(body.input[0]?.content).startsWith(contextSummaryPrompt))
        return new Response('{"error":{"code":"context_length_exceeded"}}', {
          status: 400,
        });
      return eventStream([
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "Goal and checked files retained." },
          ],
        },
      ]);
    }
    return eventStream([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "finished" }],
      },
    ]);
  }) as typeof fetch;
  const raw: ResponseItem[] = [
    { role: "developer", content: "permission" },
    { role: "user", content: `OLD_RESULT ${"x".repeat(8000)}` },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "old result" }],
    },
  ];
  try {
    const agent = new Agent({
      model: {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "k",
        contextWindowTokens: 3000,
        supportsServerCompaction: false,
        reasoningEffort: "xhigh",
      },
      systemPrompt: "permission",
    });
    const result = await agent.run("continue", { history: raw });
    assert.equal(result.finalText, "finished");
    assert.deepEqual(
      requests.map(({ url }) => new URL(url).pathname),
      [
        "/v1/responses/input_tokens",
        "/v1/responses",
        "/v1/responses",
        "/v1/responses",
      ],
    );
    assert.deepEqual(requests[1]?.body.input, [
      ...raw,
      { role: "user", content: "continue" },
    ]);
    // Keep the summary concise without setting a request-level token ceiling.
    assert.equal(requests[2]?.body.reasoning.effort, "low");
    assert.equal(requests[2]?.body.max_output_tokens, undefined);
    assert.match(requests[2]?.body.input[0].content, /within 1500 tokens/);
    assert.match(
      requests[3]?.body.input[1].content,
      /Goal and checked files retained/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not compact or retry after output has already been streamed before an overflow error", async () => {
  const originalFetch = globalThis.fetch;
  let responseCalls = 0;
  globalThis.fetch = (async (url) => {
    if (String(url).endsWith("/input_tokens"))
      return new Response("unknown input_tokens endpoint", { status: 404 });
    responseCalls++;
    return sseStream([
      { type: "response.output_text.delta", delta: "partial answer" },
      {
        type: "response.failed",
        response: {
          error: {
            code: "context_length_exceeded",
            message: "context_length_exceeded",
          },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const streamed: string[] = [];
    const agent = new Agent({
      model: {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "k",
        contextWindowTokens: 3000,
        supportsServerCompaction: false,
      },
      systemPrompt: "permission",
    });
    agent.subscribe((ev) => {
      if (ev.type === "text_delta") streamed.push(ev.delta);
    });
    const result = await agent.run("continue");
    assert.equal(result.stopReason, "provider_error");
    assert.match(result.error ?? "", /context_length_exceeded/);
    assert.deepEqual(streamed, ["partial answer"]);
    assert.equal(responseCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recovering from overflow within one prompt retains the prompt and latest complete tool batch", async () => {
  const prompt: ResponseItem = { role: "user", content: "CURRENT_PROMPT" };
  const latestBatch: ResponseItem[] = [
    { type: "reasoning", encrypted_content: "LATEST_REASONING" },
    { type: "function_call", name: "lookup", arguments: "{}", call_id: "new" },
    { type: "function_call_output", call_id: "new", output: "LATEST_RESULT" },
  ];
  const raw: ResponseItem[] = [
    prompt,
    { type: "function_call", name: "lookup", arguments: "{}", call_id: "old" },
    { type: "function_call_output", call_id: "old", output: "OLDER_RESULT" },
    ...latestBatch,
  ];
  const originalFetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)).input[1].content);
    return eventStream([
      { type: "message", content: [{ type: "output_text", text: "summary" }] },
    ]);
  };
  try {
    const manager = new ContextManager({
      id: "m",
      baseUrl: "https://example.test/v1",
      apiKey: "k",
    });
    await manager.compactClient(raw);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /OLDER_RESULT/);
    assert.doesNotMatch(sent[0]!, /LATEST_RESULT/);
    assert.deepEqual(manager.project(raw).slice(1), [prompt, ...latestBatch]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("later client compaction reuses the saved projection instead of summarizing old raw turns again", async () => {
  const originalFetch = globalThis.fetch;
  const prompts: string[] = [];
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/input_tokens"))
      return Response.json({ input_tokens: 100 });
    const body = JSON.parse(String(init?.body));
    prompts.push(String(body.input[1].content));
    return eventStream([
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "Updated compacted goal and recent work.",
          },
        ],
      },
    ]);
  }) as typeof fetch;
  const model = {
    id: "m",
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    contextWindowTokens: 16000,
    supportsServerCompaction: false,
  };
  const raw: ResponseItem[] = [
    { role: "developer", content: "permission" },
    { role: "user", content: `RAW_ONLY_MARKER ${"x".repeat(100_000)}` },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "old result" }],
    },
    { role: "user", content: `recent work ${"y".repeat(6000)}` },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "recent result" }],
    },
    { role: "user", content: "continue" },
  ];
  try {
    const manager = new ContextManager(model, {
      checkpoint: {
        type: "context_checkpoint",
        ts: new Date().toISOString(),
        mode: "client",
        modelKey: contextModelKey(model),
        throughItem: 3,
        sourceHash: "",
        window: [
          { role: "developer", content: "permission" },
          {
            role: "user",
            content: "prior summary: the original request was reviewed",
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "old result" }],
          },
        ],
      },
    });
    await manager.compactClient(raw, 1500);
    assert.ok(prompts.length > 0);
    assert.match(prompts.join("\n"), /prior summary/);
    assert.doesNotMatch(prompts.join("\n"), /RAW_ONLY_MARKER/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("near the budget, a supported provider compacts before any client summary", async () => {
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];
  const canonical: ResponseItem[] = [
    {
      role: "user",
      content: [{ type: "input_text", text: "new" }],
    } as unknown as ResponseItem,
    { type: "compaction", encrypted_content: "opaque" },
  ];
  globalThis.fetch = (async (url, init) => {
    paths.push(String(url));
    if (String(url).endsWith("/input_tokens")) {
      const body = JSON.parse(String(init?.body));
      return Response.json({
        input_tokens: body.input.some(
          (item: { type?: string }) => item.type === "compaction",
        )
          ? 30
          : 2000,
      });
    }
    if (String(url).endsWith("/compact"))
      return Response.json({
        object: "response.compaction",
        output: canonical,
      });
    throw new Error(`Unexpected request: ${String(url)}`);
  }) as typeof fetch;
  const raw: ResponseItem[] = [
    { role: "developer", content: "permission" },
    { role: "user", content: "old " + "x".repeat(7500) },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "old answer" }],
    },
    { role: "user", content: "new" },
  ];
  let saved: ResponseItem[] = [];
  const statuses: string[] = [];
  try {
    const manager = new ContextManager(
      {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "k",
        contextWindowTokens: 3000,
      },
      {
        save: (mode, through, window) => {
          assert.equal(mode, "server");
          assert.equal(through, raw.length);
          saved = [...window];
        },
      },
      undefined,
      (activity) => {
        statuses.push(`${activity.kind}:${activity.status}`);
      },
    );
    const projection = await manager.prepare(raw, []);
    assert.ok(statuses.includes("counting:started"));
    assert.ok(statuses.includes("counting:finished"));
    assert.ok(statuses.includes("compaction:started"));
    assert.ok(statuses.includes("compaction:completed"));
    assert.deepEqual(projection, canonical);
    assert.ok(
      manager.lastInputTokens > 0 &&
        manager.lastInputTokens < manager.compactThreshold!,
    );
    assert.deepEqual(saved, canonical);
    assert.ok(paths.some((url) => url.endsWith("/responses/compact")));
    assert.ok(!paths.some((url) => url.endsWith("/responses")));

    const callsAfterCompaction = paths.length;
    const followUp: ResponseItem = { role: "user", content: "Continue" };
    assert.deepEqual(await manager.prepare([...raw, followUp], []), [
      ...canonical,
      followUp,
    ]);
    assert.equal(paths.length, callsAfterCompaction);
    assert.equal(manager.lastInputTokens, 30);
    assert.equal(manager.inputBasedOnUsage, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("known window proactively counts tokens and falls back to client summary", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{
    url: string;
    input: any[];
    contextManagement: unknown;
  }> = [];
  globalThis.fetch = (async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push({
      url: String(url),
      input: body.input,
      contextManagement: body.context_management,
    });
    if (String(url).endsWith("/input_tokens")) {
      const needsCompaction = body.input.some(
        (item: ResponseItem) =>
          "content" in item && String(item.content).startsWith("refactor "),
      );
      return Response.json({
        object: "response.input_tokens",
        input_tokens: needsCompaction ? 2000 : 100,
      });
    }
    const summary =
      body.input[0]?.content?.includes("Summarize this coding-agent") === true;
    return eventStream([
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: summary
              ? "Prior user requested a refactor; the first answer was reviewed."
              : "finished",
          },
        ],
      },
    ]);
  }) as typeof fetch;
  const history: ResponseItem[] = [
    { role: "developer", content: "permission" },
    { role: "user", content: "refactor " + "x".repeat(7500) },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "first answer" }],
    },
  ];
  const saved: ResponseItem[] = [];
  try {
    const agent = new Agent({
      model: {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "k",
        contextWindowTokens: 3000,
        supportsServerCompaction: false,
      },
      systemPrompt: "permission",
    });
    const result = await agent.run("next", {
      history,
      persistItems: (items) => {
        saved.push(...items);
      },
    });
    assert.equal(result.finalText, "finished");
    const generated = requests.filter((request) =>
      request.url.endsWith("/responses"),
    );
    const final = generated.at(-1)!;
    assert.equal(final.contextManagement, undefined);
    assert.equal(final.input.at(-1).content, "next");
    assert.ok(
      final.input.some(
        (item) =>
          typeof item.content === "string" &&
          item.content.includes("Prior user requested a refactor"),
      ),
    );
    assert.ok(
      !final.input.some(
        (item) =>
          typeof item.content === "string" &&
          item.content.includes("x".repeat(100)),
      ),
    );
    assert.equal(
      history[1] &&
        "role" in history[1] &&
        typeof history[1].content === "string" &&
        history[1].content.includes("x".repeat(100)),
      true,
    );
    assert.deepEqual(saved[0], { role: "user", content: "next" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reopening a 272k session reuses measured usage without summarizing its opaque history", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-window-"));
  const session = SessionStore.create({
    connectedDirs: [root],
    sessionsDir: root,
    modelId: "m",
    permission: "read-write",
  });
  const model = {
    id: "m",
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    contextWindowTokens: 272000,
  };
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    throw new Error("unexpected request");
  };
  try {
    const prefix: ResponseItem = {
      type: "compaction",
      encrypted_content: "x".repeat(700000),
    };
    session.appendItems([{ role: "user", content: "already covered" }]);
    session.appendContextCheckpoint(model, "server", 1, [prefix]);
    session.appendItems([
      { role: "user", content: "query" },
      { type: "function_call", call_id: "1", name: "lookup", arguments: "{}" },
      { type: "function_call_output", call_id: "1", output: "x".repeat(6000) },
    ]);
    session.appendTurnStats({
      turn: 1,
      latencyMs: 100,
      toolCalls: [],
      usage: {
        rawPromptTokens: 99384,
        netPromptTokens: 99384,
        cachedTokens: 0,
        uncachedPromptTokens: 99384,
        completionTokens: 625,
        reasoningTokens: 470,
        effectiveBilledTokens: 100009,
      },
    });
    for (let i = 0; i < 6; i++)
      session.appendItems([{ role: "user", content: "continue" }]);
    const restored = SessionStore.open(session.filePath, { sessionsDir: root });
    const cm = new ContextManager(model, {
      checkpoint: restored.getContextCheckpoint(model),
      usage: restored.getContextUsage(model),
    });
    const projection = await cm.prepare(restored.getItems(), []);
    assert.deepEqual(projection[0], prefix);
    assert.equal(cm.lastInputTokens, 100009);
    assert.equal(cm.inputBasedOnUsage, true);
    assert.equal(cm.inputTokensExact, false);
    assert.deepEqual(requests, []);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("client fallback retains the native prefix and sends only active records, splitting on actual overflow", async () => {
  const model = {
    id: "m",
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    contextWindowTokens: 16000,
  };
  const prefix = { type: "compaction", encrypted_content: "OPAQUE_NATIVE" };
  const raw: ResponseItem[] = [
    { role: "user", content: "ARCHIVED_ONLY" },
    { role: "user", content: "active-" + "y".repeat(6000) },
    { role: "user", content: "newest" },
  ];
  const cm = new ContextManager(model, {
    checkpoint: {
      type: "context_checkpoint",
      mode: "server",
      ts: "",
      modelKey: contextModelKey(model),
      throughItem: 1,
      sourceHash: "",
      window: [prefix],
    },
  });
  const originalFetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/input_tokens"))
      return Response.json({ input_tokens: 100 });
    sent.push(String(init?.body));
    if (sent.length === 1)
      return new Response("maximum context length exceeded", { status: 400 });
    return eventStream([
      { type: "message", content: [{ type: "output_text", text: "summary" }] },
    ]);
  };
  try {
    await cm.compactClient(raw, 1500);
    assert.equal(sent.length, 3);
    assert.match(sent[0]!, /active-/);
    assert.doesNotMatch(sent.join(""), /ARCHIVED_ONLY|OPAQUE_NATIVE|newest/);
    assert.deepEqual(cm.project(raw)[0], prefix);
    assert.deepEqual(cm.project(raw).at(-1), raw.at(-1));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a failing compact endpoint falls back to a client summary, and below the hard limit to an uncompacted request", async () => {
  const originalFetch = globalThis.fetch;
  const raw: ResponseItem[] = [
    { role: "developer", content: "permission" },
    { role: "user", content: "old " + "x".repeat(7500) },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "old answer" }],
    },
    { role: "user", content: "new" },
  ];
  const model = {
    id: "m",
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    contextWindowTokens: 3000,
  };
  // The preflight count (2000) is above the compaction threshold but below the 3000-token hard limit.
  const gateway = (summary: "works" | "fails") =>
    (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/input_tokens")) {
        return Response.json({
          input_tokens: String(init?.body).includes(
            "[Compacted conversation history",
          )
            ? 30
            : 2000,
        });
      }
      if (url.endsWith("/compact"))
        return new Response("Bad Gateway", { status: 502 });
      if (summary === "fails")
        return new Response("invalid summary request", { status: 400 });
      return eventStream([
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "short summary" }],
        },
      ]);
    }) as typeof fetch;
  try {
    globalThis.fetch = gateway("works");
    let mode: string | undefined;
    const summarized = new ContextManager(
      { ...model },
      {
        save: (saved) => {
          mode = saved;
        },
      },
    );
    const projection = await summarized.prepare(raw, []);
    assert.equal(mode, "client");
    assert.match(JSON.stringify(projection), /short summary/);
    // A transient 502 must not switch off server compaction for later requests.
    assert.notEqual(summarized.serverThreshold, undefined);

    globalThis.fetch = gateway("fails");
    const uncompacted = new ContextManager(
      { ...model },
      { save: () => assert.fail("nothing should be saved") },
    );
    assert.deepEqual(await uncompacted.prepare(raw, []), raw);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("malformed server compaction windows fall back to client compaction with a fake gateway", async (t) => {
  const raw: ResponseItem[] = [
    { role: "developer", content: "permission" },
    { role: "user", content: "old " + "x".repeat(7500) },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "old answer" }],
    },
    { role: "user", content: "real latest prompt" },
    { role: "user", content: "[internal] background note" },
  ];
  const model = {
    id: "m",
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    contextWindowTokens: 3000,
  };
  const malformedWindows: Array<{ name: string; output: unknown[] }> = [
    {
      name: "unpaired tool call",
      output: [
        { type: "compaction", encrypted_content: "opaque" },
        { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
        { role: "user", content: "real latest prompt" },
        { role: "user", content: "[internal] background note" },
      ],
    },
    {
      name: "dropped real user prompt behind internal message",
      output: [
        { type: "compaction", encrypted_content: "opaque" },
        { role: "user", content: "[internal] background note" },
      ],
    },
    {
      name: "invalid image in native part",
      output: [
        { type: "compaction", encrypted_content: "opaque" },
        { role: "user", content: "real latest prompt" },
        {
          role: "user",
          content: [
            { type: "input_text", text: "[internal] background note" },
            { type: "input_image", image_url: "data:image/png;base64,AA==" },
          ],
        },
      ],
    },
  ];

  for (const { name, output } of malformedWindows) {
    const fetch = t.mock.method(
      globalThis,
      "fetch",
      async (url: string, init?: RequestInit) => {
        if (url.endsWith("/input_tokens")) {
          return Response.json({
            input_tokens: String(init?.body).includes(
              "[Compacted conversation history",
            )
              ? 30
              : 2000,
          });
        }
        if (url.endsWith("/compact")) {
          return Response.json({ object: "response.compaction", output });
        }
        return eventStream([
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "fallback summary" }],
          },
        ]);
      },
    );
    let savedMode: string | undefined;
    const activities: string[] = [];
    const manager = new ContextManager(
      { ...model },
      {
        save: (mode) => {
          savedMode = mode;
        },
        isInternal: (index) => index === 4,
      },
      undefined,
      (activity) => {
        if (activity.kind === "compaction")
          activities.push(`${activity.mode}:${activity.status}`);
      },
    );
    const projection = await manager.prepare(raw, []);
    assert.equal(savedMode, "client", name);
    assert.ok(activities.includes("server:fallback"), name);
    assert.ok(activities.includes("client:completed"), name);
    assert.match(JSON.stringify(projection), /fallback summary/, name);
    assert.match(JSON.stringify(projection), /real latest prompt/, name);
    // A malformed window is transient and must not disable server compaction.
    assert.notEqual(manager.serverThreshold, undefined, name);
    fetch.mock.restore();
  }
});
