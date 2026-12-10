import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry, type PermissionMode } from "@axiom/core";
import { tempDefaults } from "@axiom/settings";
import { emptyUsage } from "../src/agent/agent_helpers.ts";
import { completedResponse, eventStream } from "./helpers.ts";
import {
  Agent,
  buildSystemPrompt,
  createGetPlanTool,
  createUniversalTools,
  createUpdatePlanTool,
  replyRootIdentity,
  resolveSessionsDir,
  SessionStore,
} from "../src/index.ts";
import {
  appendJournalSync,
  atomicRewriteJournalSync,
} from "../src/session/journal_io.ts";

test("update_plan validates, journals, resumes and rewinds the latest checklist", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-plan-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "model/full",
    permission: "read-only",
    sessionsDir,
  });
  try {
    const registry = new ToolRegistry().register(createUpdatePlanTool(session));
    const ctx = {
      connectedDirs: [root],
      tempDir: session.header.tempDir,
      turn: 1,
      callId: "plan-1",
    };
    session.appendItems(
      [{ role: "user", content: "Complete the task" }],
      "user_prompt",
    );
    const invalid = await registry.execute(
      "update_plan",
      JSON.stringify({
        plan: [
          { step: "Inspect", status: "in_progress" },
          { step: "Verify", status: "in_progress" },
        ],
      }),
      ctx,
    );
    assert.equal(invalid.result.isError, true);
    assert.equal(session.getPlan(), undefined);
    const accepted = await registry.execute(
      "update_plan",
      JSON.stringify({
        plan: [
          { step: "Inspect", status: "completed" },
          { step: "Verify", status: "in_progress" },
        ],
      }),
      ctx,
    );
    assert.equal(accepted.result.isError, undefined);
    assert.deepEqual(session.getPlan()?.plan, [
      { step: "Inspect", status: "completed" },
      { step: "Verify", status: "in_progress" },
    ]);
    assert.equal(session.getPlan()?.revision, 1);
    assert.equal(session.getPlan()?.promptNumber, 1);
    assert.match(
      readFileSync(session.filePath, "utf8"),
      /"type":"plan_update".*"modelId":"model\/full"/,
    );
    const reopened = SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(reopened.getPlan()?.revision, 1);
    assert.equal(reopened.closeInterruptedToolCalls(), 0);
    assert.throws(() => reopened.appendPlanUpdate("plan-1", []), /duplicate/);
    reopened.appendItems(
      [{ role: "user", content: "A second request" }],
      "user_prompt",
    );
    reopened.appendPlanUpdate("plan-2", [
      { step: "Second task", status: "pending" },
    ]);
    assert.deepEqual(
      reopened.getPlanHistory().map((plan) => plan.revision),
      [1, 2],
    );
    reopened.rewindToUserMessage(2);
    assert.equal(reopened.getPlan()?.revision, 1);
    assert.deepEqual(
      reopened.getPlanHistory().map((plan) => plan.revision),
      [1],
    );
    assert.equal(
      SessionStore.open(session.filePath, { sessionsDir }).getPlan()?.plan[0]
        ?.step,
      "Inspect",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("get_plan reads the latest snapshot after compaction, resume, clear and rewind", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-get-plan-"));
  const sessionsDir = path.join(root, "sessions");
  const model = { id: "m", baseUrl: "https://example.test/v1" };
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: model.id,
    permission: "read-only",
    sessionsDir,
  });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  const ctx = {
    connectedDirs: [root],
    tempDir: session.header.tempDir,
    turn: 1,
  };
  const registry = new ToolRegistry().register(createGetPlanTool(session));
  assert.equal(registry.isParallelSafe("get_plan"), true);
  assert.equal(
    (await registry.execute("get_plan", "{}", ctx)).result.content,
    "null",
  );
  const invalid = await registry.execute("get_plan", '{"revision":1}', ctx);
  assert.equal(invalid.result.isError, true);

  session.appendItems(
    [{ role: "user", content: "Check the change" }],
    "user_prompt",
  );
  const snapshot = session.appendPlanUpdate(
    "plan-1",
    [{ step: "Verify", status: "in_progress" }],
    "Implementation is complete.",
  );
  const compacted = [
    { type: "compaction", encrypted_content: "opaque" },
  ] as const;
  session.appendContextCheckpoint(
    model,
    "server",
    session.getItems().length,
    compacted,
  );
  const reopened = SessionStore.open(session.filePath, { sessionsDir });
  assert.deepEqual(reopened.getRequestProjection(model), compacted);
  const resumed = new ToolRegistry().register(createGetPlanTool(reopened));
  const readPlan = async () => {
    const { result } = await resumed.execute("get_plan", "{}", ctx);
    assert.equal(result.isError, undefined);
    return JSON.parse(String(result.content));
  };
  const journal = readFileSync(session.filePath, "utf8");
  assert.deepEqual(await readPlan(), snapshot);
  assert.equal(readFileSync(session.filePath, "utf8"), journal);
  reopened.appendItems(
    [{ role: "user", content: "Clear the plan" }],
    "user_prompt",
  );
  const cleared = reopened.appendPlanUpdate("plan-2", []);
  assert.deepEqual(await readPlan(), cleared);
  reopened.rewindToUserMessage(2);
  assert.deepEqual(await readPlan(), snapshot);
});

test("Agent emits plan_updated after the tool output has been persisted", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-plan-event-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "m",
    permission: "read-only",
    sessionsDir,
  });
  const originalFetch = globalThis.fetch;
  let requestNumber = 0;
  globalThis.fetch = (async () => {
    const output =
      ++requestNumber === 1
        ? [
            {
              type: "function_call",
              call_id: "plan-1",
              name: "update_plan",
              arguments: JSON.stringify({
                plan: [
                  { step: "Inspect", status: "in_progress" },
                  { step: "Verify", status: "pending" },
                ],
              }),
            },
          ]
        : [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Done" }],
            },
          ];
    return eventStream([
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
    const registry = new ToolRegistry().register(createUpdatePlanTool(session));
    const agent = new Agent(
      {
        model: { id: "m", baseUrl: "https://example.test/v1", apiKey: "key" },
        systemPrompt: "sys",
        connectedDirs: [root],
        tempDir: session.header.tempDir,
      },
      registry,
    );
    let observed = 0;
    agent.subscribe((event) => {
      if (event.type !== "plan_updated") return;
      observed++;
      assert.equal(event.plan.revision, 1);
      assert.deepEqual(session.getItems().at(-1), {
        type: "function_call_output",
        call_id: "plan-1",
        output: "Plan updated",
      });
    });
    const result = await agent.run("Do work", {
      persistItems: (items, source) => session.appendItems(items, source),
    });
    assert.equal(result.stopReason, "final_answer");
    assert.equal(observed, 1);
    assert.equal(requestNumber, 2);
    assert.equal(
      SessionStore.open(session.filePath, { sessionsDir }).getPlan()?.plan
        .length,
      2,
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("session titles derive from the first user sentence and persist independently of rewind", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-title-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "m",
    permission: "read-only",
    sessionsDir,
    writer: true,
  });
  t.after(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  session.appendItems(
    [{ role: "user", content: "Internal reminder." }],
    "internal",
  );
  assert.equal(session.title, undefined);
  session.appendItems(
    [{ role: "user", content: "你好！我有两个问题。" }],
    "user_prompt",
  );
  assert.equal(session.title, "你好！");
  assert.equal(SessionStore.list(sessionsDir)[0]?.title, "你好！");
  session.rewindToUserMessage(1);
  assert.equal(session.title, undefined);
  session.appendItems(
    [{ role: "user", content: "Upgrade Node.js. Then run the tests." }],
    "user_prompt",
  );
  assert.equal(session.title, "Upgrade Node.js.");
  const log = readFileSync(session.filePath, "utf8");
  const updatedAt = SessionStore.list(sessionsDir)[0]?.updatedAt;
  assert.throws(() => session.rename("multi\nline"), /single line/);
  assert.equal(session.rename("  Runtime update  "), true);
  assert.equal(session.rename("Conflicting title", { automatic: true }), false);
  assert.equal(readFileSync(session.filePath, "utf8"), log);
  assert.equal(SessionStore.list(sessionsDir)[0]?.updatedAt, updatedAt);
  session.rewindToUserMessage(1);
  assert.equal(session.title, "Runtime update");
  assert.equal(
    SessionStore.open(session.filePath, { sessionsDir }).title,
    "Runtime update",
  );
});

test("buildSystemPrompt includes connections, permission, tools, and optional AGENTS.md", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-prompt-"));
  try {
    const p1 = buildSystemPrompt({
      connectedDirs: [tmpDir],
      tempDir: path.join(tmpDir, "scratch"),
      permission: "read-only",
      toolNames: ["read", "list_dir"],
    });
    assert.match(p1, /Permission: read-only/);
    assert.match(p1, /Available tools: read, list_dir/);
    assert.doesNotMatch(p1, /get_plan/);
    assert.match(p1, /supported by sufficient evidence/);
    assert.match(
      p1,
      /Answer directly when the conversation contains enough evidence/,
    );
    assert.match(
      p1,
      /Match the user's language for plans, progress updates, task questions, and task reports/,
    );
    assert.doesNotMatch(p1, /edit\.files/);
    assert.match(p1, /When writing Chinese, use 「」 for quotation marks/);
    assert.doesNotMatch(p1, /## Planning code changes/);
    assert.equal(p1.includes("Project context"), false);

    writeFileSync(
      path.join(tmpDir, "AGENTS.md"),
      "Always run npm run typecheck before finishing.\n",
    );
    writeFileSync(path.join(tmpDir, "AXIOM.md"), "Keep edits focused.\n");
    const p2 = buildSystemPrompt({
      connectedDirs: [tmpDir],
      tempDir: path.join(tmpDir, "scratch"),
      permission: "read-write",
      toolNames: [
        "read",
        "edit",
        "update_plan",
        "get_plan",
        "submit_graph",
        "wait_graph",
      ],
    });
    assert.match(p2, /Project context \(.*AGENTS\.md\)/);
    assert.match(p2, /Always run npm run typecheck/);
    assert.match(p2, /Keep edits focused/);
    assert.match(p2, /## Planning code changes/);
    assert.match(p2, /Use get_plan .*context compaction/);
    assert.match(p2, /Use the smallest available check/);
    assert.match(
      p2,
      /Run broader checks when the user or repository requires them/,
    );
    assert.match(
      p2,
      /Before changing a shared interface or crossing module boundaries/,
    );
    assert.match(p2, /Delegate independent work when the gain justifies it/);
    assert.match(p2, /order overlapping write scopes through dependencies/);
    assert.match(p2, /List expected file deliverables in requiredArtifacts/);
    assert.match(p2, /run integration checks in the parent/);
    assert.match(
      p2,
      /A routine inspect, change, and check sequence can be handled directly/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SessionStore persists JSONL items, resumes multi-turn history, and ignores truncated tail", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-session-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const requests: any[] = [];
  const originalFetch = globalThis.fetch;
  let session: SessionStore | undefined;

  const reasoning1 = {
    type: "reasoning",
    id: "rs_1",
    encrypted_content: "enc_1",
  };
  const msg1 = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "first answer" }],
  };
  const msg2 = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "second answer" }],
  };
  const responses = [
    {
      status: "completed",
      output: [reasoning1, msg1],
      usage: {
        input_tokens: 100,
        output_tokens: 10,
        input_tokens_details: { cached_tokens: 0 },
      },
    },
    {
      status: "completed",
      output: [msg2],
      usage: {
        input_tokens: 150,
        output_tokens: 12,
        input_tokens_details: { cached_tokens: 100 },
      },
    },
  ];

  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return eventStream([
      { type: "response.completed", response: responses[requests.length - 1] },
    ]);
  }) as typeof fetch;

  try {
    session = SessionStore.create({
      connectedDirs: [tmpDir],
      modelId: "test-model",
      permission: "read-write",
      sessionsDir,
    });
    assert.equal(
      resolveSessionsDir(),
      path.join(os.homedir(), ".axiom", "sessions"),
    );
    assert.equal(path.dirname(session.filePath), realpathSync(sessionsDir));
    assert.equal(statSync(sessionsDir).mode & 0o077, 0);
    assert.equal(statSync(session.filePath).mode & 0o077, 0);
    assert.equal(path.dirname(session.header.tempDir), tempDefaults.parentDir);
    assert.match(path.basename(session.header.tempDir), /^axiom-[^/]+$/);
    const systemPrompt = buildSystemPrompt({
      connectedDirs: [tmpDir],
      tempDir: session.header.tempDir,
      permission: "read-write",
    });
    const agent = new Agent(
      {
        model: {
          id: "test-model",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt,
        connectedDirs: [tmpDir],
        tempDir: session.header.tempDir,
      },
      new ToolRegistry(),
    );

    // Turn 1
    const r1 = await agent.run("hello", {
      history: session.getItems(),
      persistItems: (items) => session!.appendItems(items),
      persistTurnStats: (turn) => session!.appendTurnStats(turn),
    });
    assert.equal(r1.finalText, "first answer");

    // Simulate a crash leaving a half-written JSON line at the tail
    appendFileSync(session.filePath, '{"type":"item","ts":"2026', "utf8");

    // Reopen from disk with writer ownership to repair the truncated tail and resume Turn 2
    const reopened = SessionStore.open(session.filePath, {
      sessionsDir,
      writer: true,
    });
    try {
      assert.equal(reopened.getItems().length, 4); // developer, user, reasoning1, msg1

      const r2 = await agent.run("follow up", {
        history: reopened.getItems(),
        persistItems: (items) => reopened.appendItems(items),
        persistTurnStats: (turn) => reopened.appendTurnStats(turn),
      });

      assert.equal(r2.finalText, "second answer");
      // Turn 2 must preserve Turn 1's exact prefix (including developer & encrypted reasoning)
      assert.deepEqual(requests[1].input.slice(0, 4), [
        { role: "developer", content: systemPrompt },
        { role: "user", content: "hello" },
        reasoning1,
        msg1,
      ]);
      assert.deepEqual(requests[1].input[4], {
        role: "user",
        content: "follow up",
      });

      const stats = reopened.getStats();
      assert.equal(stats.turns, 2);
      assert.equal(stats.cachedTokens, 100);
      assert.equal(SessionStore.list(sessionsDir).length, 1);
    } finally {
      reopened.close();
    }

    rmSync(session.header.tempDir, { recursive: true, force: true });
    assert.equal(SessionStore.list(sessionsDir).length, 1);
    assert.equal(existsSync(session.header.tempDir), false);
    SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(existsSync(session.header.tempDir), true);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmpDir, { recursive: true, force: true });
    if (session)
      rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("restored conversation includes complete visible messages and image markers only", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-history-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test",
    permission: "read-write",
    sessionsDir,
  });
  try {
    session.appendItems(
      [{ role: "developer", content: "secret system prompt" }],
      "internal",
    );
    session.appendItems(
      [
        {
          role: "user",
          content: [
            { kind: "text", text: "Describe " },
            {
              kind: "image",
              mimeType: "image/png",
              payload: {
                kind: "inline",
                encoding: "base64",
                data: "SECRET_IMAGE_BYTES",
              },
            },
            { kind: "text", text: " please" },
          ],
        },
      ],
      "user_prompt",
    );
    session.appendItems(
      [{ role: "user", content: "internal reminder" }],
      "internal",
    );
    session.appendItems([
      { type: "reasoning", encrypted_content: "SECRET_REASONING" },
      {
        type: "reasoning",
        summary: [
          { type: "summary_text", text: "Checked the image." },
          { type: "summary_text", text: "Compared details." },
        ],
      },
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "Prepared answer." }],
      },
      {
        type: "reasoning",
        content: [
          { type: "reasoning_text", text: "Visible gateway reasoning." },
          { type: "reasoning_text", text: "Checked tools." },
        ],
      },
      {
        type: "message",
        role: "assistant",
        content: [
          { type: "output_text", text: "First line\n" },
          { type: "output_text", text: "second line" },
        ],
      },
    ]);
    const history = SessionStore.open(session.filePath, {
      sessionsDir,
    }).getConversationHistory();
    assert.deepEqual(
      history.map(({ role, text }) => ({ role, text })),
      [
        { role: "user", text: "Describe [Image 1] please" },
        {
          role: "reasoning",
          text: "Visible gateway reasoning.\nChecked tools.",
        },
        { role: "assistant", text: "First line\nsecond line" },
      ],
    );
    assert.ok(history.every(({ ts }) => ts && !Number.isNaN(Date.parse(ts))));
    assert.deepEqual(
      history
        .filter(({ role }) => role === "reasoning")
        .map(({ reasoningKind }) => reasoningKind),
      ["text"],
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("streamed reasoning survives reopening and rewind without entering model input", async (t) => {
  const sessionsDir = mkdtempSync(path.join(os.tmpdir(), "axiom-reasoning-"));
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "test",
  };
  const session = SessionStore.create({
    sessionsDir,
    connectedDirs: [sessionsDir],
    modelId: model.id,
    permission: "read-only",
  });
  t.after(() => {
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(sessionsDir, { recursive: true, force: true });
  });
  const agent = new Agent({
    model,
    systemPrompt: "Test",
    connectedDirs: [sessionsDir],
  });
  const message = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "Answer" }],
  };
  const summary = {
    type: "reasoning",
    summary: [{ type: "summary_text", text: "Less detail" }],
    encrypted_content: "ENCRYPTED",
  };
  const first = "Stream only " + "中文".repeat(2500);
  let requests = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init: RequestInit) => {
      assert.doesNotMatch(String(init.body), /Stream only|Second part/);
      if (++requests === 1)
        return eventStream([
          {
            type: "response.reasoning_summary_text.delta",
            delta: "Provisional",
          },
          {
            type: "response.reasoning_text.delta",
            output_index: 0,
            content_index: 0,
            delta: first,
          },
          {
            type: "response.reasoning_text.delta",
            output_index: 0,
            content_index: 1,
            delta: "Second part",
          },
          {
            type: "response.completed",
            response: {
              status: "completed",
              output: [summary, message],
              usage: { input_tokens: 2, output_tokens: 4 },
            },
          },
        ]);
      return completedResponse([
        summary,
        message,
        {
          type: "reasoning",
          content: [{ type: "reasoning_text", text: "Late text" }],
        },
      ]);
    },
  );
  for (const prompt of ["first", "second"]) {
    const result = await agent.run(prompt, { recovery: { session } });
    assert.equal(result.stopReason, "final_answer");
  }
  const check = (store: SessionStore, rewound = false) => {
    const expected = ["first", `${first}\nSecond part`, "Answer"];
    if (!rewound) expected.push("second", "Late text", "Answer");
    assert.deepEqual(
      store.getConversationHistory().map(({ text }) => text),
      expected,
    );
    assert.deepEqual(
      store
        .getConversationHistory({ terminal: true })
        .map((item) => "role" in item && item.text),
      expected,
    );
    assert.doesNotMatch(
      JSON.stringify(store.getItems()),
      /Stream only|Second part|Provisional/,
    );
    assert.match(JSON.stringify(store.getItems()), /ENCRYPTED/);
  };
  check(session);
  check(
    await SessionStore.openReadOnlyAsync(session.filePath, { sessionsDir }),
  );
  session.rewindToUserMessage(2);
  check(session, true);
  check(
    await SessionStore.openReadOnlyAsync(session.filePath, { sessionsDir }),
    true,
  );
});

test("Agent binds assistant outputs to request-time roots across reopen and rewind", async (t) => {
  const dir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-replies-")),
  );
  const roots = [path.join(dir, "one"), path.join(dir, "two")];
  for (const root of roots) mkdirSync(root);
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "test",
  };
  const session = SessionStore.create({
    connectedDirs: roots,
    modelId: model.id,
    permission: "read-only",
    sessionsDir: dir,
  });
  t.after(() => {
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  const live = roots.slice(0, 1);
  const agent = new Agent({
    model,
    systemPrompt: "test",
    connectedDirs: roots,
    getConnectedDirs: () => live,
  });
  const ids: string[] = [];
  agent.subscribe((event) => {
    if (event.type !== "model_response") return;
    assert.ok(event.requestId);
    assert.deepEqual(Object.keys(event).sort(), [
      "requestId",
      "response",
      "turn",
      "type",
    ]);
    ids.push(event.requestId);
  });
  const message = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "same" }],
  };
  t.mock.method(globalThis, "fetch", async () => {
    if (!ids.length) {
      live.push(roots[1]!);
      return completedResponse([
        { type: "reasoning", summary: [] },
        message,
        message,
      ]);
    }
    return completedResponse([message]);
  });
  const send = async (prompt: string) => {
    const result = await agent.run(prompt, { recovery: { session } });
    assert.equal(result.stopReason, "final_answer");
    return ids.at(-1)!;
  };
  const first = await send("first");
  const second = await send("second");
  assert.notEqual(first, second);
  const captured = roots.map((path) => ({
    path,
    identity: replyRootIdentity(path),
  }));
  const single = { version: 1, kind: "workspace", roots: captured.slice(0, 1) };
  const multiple = { version: 1, kind: "workspace", roots: captured };
  const stored = session.getReplyWorkspace(first);
  assert.ok(stored?.kind === "workspace");
  stored.roots.length = 0;
  const bindings = (store: SessionStore) =>
    store
      .getConversationHistory()
      .filter((entry) => entry.role === "assistant")
      .map(({ requestId, outputIndex }) => [requestId, outputIndex]);
  const reopen = () =>
    SessionStore.openReadOnlyAsync(session.filePath, { sessionsDir: dir });
  for (const store of [session, await reopen()]) {
    assert.deepEqual(store.getReplyWorkspace(first), single);
    assert.deepEqual(store.getReplyWorkspace(second), multiple);
    assert.deepEqual(bindings(store), [
      [first, 1],
      [first, 2],
      [second, 0],
    ]);
    assert.ok(
      store
        .getConversationHistory({ terminal: true })
        .every((entry) => !("requestId" in entry) && !("outputIndex" in entry)),
    );
  }
  session.rewindToUserMessage(2);
  assert.equal(session.getReplyWorkspace(second), undefined);
  live.length = 0;
  const replacement = await send("replacement");
  for (const store of [session, await reopen()]) {
    assert.deepEqual(store.getReplyWorkspace(first), single);
    assert.equal(store.getReplyWorkspace(second), undefined);
    assert.deepEqual(store.getReplyWorkspace(replacement), {
      version: 1,
      kind: "unavailable",
    });
    assert.deepEqual(bindings(store), [
      [first, 1],
      [first, 2],
      [replacement, 0],
    ]);
  }
});

test("legacy replies stay unbound and malformed workspace records fail closed", (t) => {
  const dir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-old-replies-")),
  );
  const model = { id: "test", baseUrl: "https://example.test/v1" };
  const session = SessionStore.create({
    connectedDirs: [dir],
    modelId: model.id,
    permission: "read-write",
    sessionsDir: dir,
  });
  t.after(() => {
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  const reply = (roots?: string[]) => {
    const { id } = session.beginModelTurn(
      model,
      1,
      undefined,
      false,
      roots,
    ).request;
    session.saveModelResponse(id, {
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "reply" }],
        },
      ],
      text: "reply",
      toolCalls: [],
      usage: emptyUsage(),
      latencyMs: 1,
    });
    session.closeModelTurn(id);
    return id;
  };
  const legacy = reply();
  const invalid = reply([dir]);
  session.close();
  const records = readFileSync(session.filePath, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const requests = records.filter((record) => record.type === "turn_request");
  assert.ok(!("replyWorkspace" in requests[0]));
  assert.deepEqual(requests[1].replyWorkspace, {
    version: 1,
    kind: "workspace",
    roots: [{ path: dir, identity: replyRootIdentity(dir) }],
  });
  requests[1].replyWorkspace.roots.push("relative");
  writeFileSync(
    session.filePath,
    records.map((record) => JSON.stringify(record) + "\n").join(""),
  );
  const reopened = SessionStore.open(session.filePath, { sessionsDir: dir });
  const [old, malformed] = reopened.getConversationHistory();
  assert.ok(!("requestId" in old) && !("outputIndex" in old));
  assert.equal(malformed.requestId, invalid);
  assert.equal(malformed.outputIndex, 0);
  for (const id of [legacy, invalid]) {
    assert.deepEqual(reopened.getReplyWorkspace(id), {
      version: 1,
      kind: "unavailable",
    });
  }
  assert.equal(reopened.getReplyWorkspace("missing"), undefined);
});

test("Agent saves each response and tool result before advancing, even if the next request fails", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-session-step-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  const originalFetch = globalThis.fetch;
  const call = {
    type: "function_call",
    call_id: "call-1",
    name: "probe",
    arguments: "{}",
  };
  const usage = {
    input_tokens: 40,
    output_tokens: 5,
    input_tokens_details: { cached_tokens: 0 },
  };
  let requestCount = 0;

  globalThis.fetch = (async () => {
    requestCount++;
    const saved = SessionStore.open(session.filePath, { sessionsDir });
    if (requestCount === 1) {
      assert.deepEqual(saved.getItems(), [
        { role: "developer", content: "System" },
        { role: "user", content: "inspect" },
      ]);
      return eventStream([
        {
          type: "response.completed",
          response: { status: "completed", output: [call], usage },
        },
      ]);
    }
    assert.deepEqual(saved.getItems().slice(2), [
      call,
      { type: "function_call_output", call_id: "call-1", output: "observed" },
    ]);
    assert.equal(saved.getStats().turns, 1);
    throw new Error("simulated network failure");
  }) as typeof fetch;

  try {
    const registry = new ToolRegistry().register({
      name: "probe",
      description: "Read a local fact",
      parameters: { type: "object", properties: {} },
      execute: () => {
        assert.deepEqual(
          SessionStore.open(session.filePath, { sessionsDir }).getItems()[2],
          call,
        );
        return { content: "observed" };
      },
    });
    const agent = new Agent(
      {
        model: {
          id: "test-model",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "System",
        connectedDirs: [tmpDir],
        tempDir: session.header.tempDir,
      },
      registry,
    );
    const result = await agent.run("inspect", {
      history: session.getItems(),
      persistItems: (items) => session.appendItems(items),
      persistTurnStats: (turn) => session.appendTurnStats(turn),
    });
    assert.equal(result.stopReason, "provider_error");
    assert.match(result.error ?? "", /simulated network failure/);
    assert.equal(requestCount, 2);
    assert.equal(session.getItems().length, 4);
    assert.equal(session.getStats().turns, 1);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("Parallel tool results are saved in model call order", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-session-parallel-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  const originalFetch = globalThis.fetch;
  const calls = [
    { type: "function_call", call_id: "first", name: "first", arguments: "{}" },
    {
      type: "function_call",
      call_id: "second",
      name: "second",
      arguments: "{}",
    },
  ];
  const finished: string[] = [];
  let requestCount = 0;
  globalThis.fetch = (async () => {
    requestCount++;
    const usage = {
      input_tokens: 20,
      output_tokens: 4,
      input_tokens_details: { cached_tokens: 0 },
    };
    if (requestCount === 1) {
      return eventStream([
        {
          type: "response.completed",
          response: { status: "completed", output: calls, usage },
        },
      ]);
    }
    assert.deepEqual(
      SessionStore.open(session.filePath, { sessionsDir }).getItems().slice(2),
      [
        ...calls,
        { type: "function_call_output", call_id: "first", output: "one" },
        { type: "function_call_output", call_id: "second", output: "two" },
      ],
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
          usage,
        },
      },
    ]);
  }) as typeof fetch;

  try {
    const registry = new ToolRegistry()
      .register({
        name: "first",
        description: "First",
        parallelSafe: true,
        parameters: { type: "object", properties: {} },
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          finished.push("first");
          return { content: "one" };
        },
      })
      .register({
        name: "second",
        description: "Second",
        parallelSafe: true,
        parameters: { type: "object", properties: {} },
        execute: () => {
          finished.push("second");
          return { content: "two" };
        },
      });
    const agent = new Agent(
      {
        model: {
          id: "test-model",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "System",
        connectedDirs: [tmpDir],
        tempDir: session.header.tempDir,
      },
      registry,
    );
    const result = await agent.run("run both", {
      history: session.getItems(),
      persistItems: (items) => session.appendItems(items),
      persistTurnStats: (turn) => session.appendTurnStats(turn),
    });
    assert.deepEqual(finished, ["second", "first"]);
    assert.equal(result.finalText, "done");
    assert.equal(session.getStats().turns, 2);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("SessionStore closes interrupted tool calls without replaying them", () => {
  const tmpDir = mkdtempSync(
    path.join(os.tmpdir(), "axiom-session-interrupted-"),
  );
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  try {
    session.appendItems([
      { role: "developer", content: "System" },
      { role: "user", content: "run a tool" },
      {
        type: "function_call",
        call_id: "call-1",
        name: "write",
        arguments: "{}",
      },
    ]);
    assert.equal(session.closeInterruptedToolCalls(), 1);
    const saved = SessionStore.open(session.filePath, { sessionsDir });
    assert.deepEqual(saved.getItems().at(-1), {
      type: "function_call_output",
      call_id: "call-1",
      output:
        "ERROR: The previous run stopped before this tool result was recorded. The tool may have run; inspect current state before retrying.",
    });
    assert.equal(saved.closeInterruptedToolCalls(), 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("resume closes only the unrecorded result after a tool side effect and never replays it", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-session-crash-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  const originalFetch = globalThis.fetch;
  const sideEffects: string[] = [];
  const calls = ["first", "second"].map((id) => ({
    type: "function_call",
    call_id: id,
    name: "effect",
    arguments: JSON.stringify({ id }),
  }));
  let requests = 0;
  globalThis.fetch = (async (_url, init) => {
    requests++;
    if (requests === 1)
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
    const input = JSON.parse(String(init?.body)).input;
    assert.deepEqual(input.slice(2, 6), [
      ...calls,
      {
        type: "function_call_output",
        call_id: "first",
        output: "effect first",
      },
      {
        type: "function_call_output",
        call_id: "second",
        output:
          "ERROR: The previous run stopped before this tool result was recorded. The tool may have run; inspect current state before retrying.",
      },
    ]);
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "recovered" }],
            },
          ],
          usage: { input_tokens: 5, output_tokens: 5 },
        },
      },
    ]);
  }) as typeof fetch;
  try {
    const registry = new ToolRegistry().register({
      name: "effect",
      description: "Record an effect",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      execute: ({ id }: { id: string }) => {
        sideEffects.push(id);
        return { content: `effect ${id}` };
      },
    });
    const agent = new Agent(
      {
        model: {
          id: "test-model",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "System",
        connectedDirs: [tmpDir],
        tempDir: session.header.tempDir,
      },
      registry,
    );
    await assert.rejects(
      agent.run("apply", {
        history: session.getItems(),
        persistItems: (items) => {
          if (
            items.some(
              (item) =>
                "type" in item &&
                item.type === "function_call_output" &&
                item.call_id === "second",
            )
          ) {
            throw new Error("simulated crash before result commit");
          }
          session.appendItems(items);
        },
      }),
      /simulated crash before result commit/,
    );
    assert.deepEqual(sideEffects, ["first", "second"]);
    const reopened = SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(reopened.closeInterruptedToolCalls(), 1);
    assert.equal(reopened.closeInterruptedToolCalls(), 0);
    const result = await agent.run("check current state", {
      history: reopened.getItems(),
      persistItems: (items) => reopened.appendItems(items),
    });
    assert.equal(result.stopReason, "final_answer");
    assert.equal(result.finalText, "recovered");
    assert.equal(requests, 2);
    assert.deepEqual(sideEffects, ["first", "second"]);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("bypass metadata round-trips and exposes the writable file tools", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-permission-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test",
    permission: "bypass-permissions",
    sessionsDir,
  });
  t.after(() =>
    rmSync(session.header.tempDir, { recursive: true, force: true }),
  );
  const { header } = await SessionStore.openReadOnlyAsync(session.filePath, {
    sessionsDir,
  });
  assert.equal(header.permission, "bypass-permissions");
  assert.equal(
    SessionStore.list(sessionsDir)[0]?.permission,
    header.permission,
  );
  const tools = createUniversalTools({ permission: header.permission }).map(
    (tool) => tool.name,
  );
  assert.ok(tools.includes("write") && tools.includes("edit"));
  const prompt = buildSystemPrompt({ ...header, toolNames: tools });
  assert.match(prompt, /Permission: bypass-permissions/);
  assert.match(prompt, /Shell commands run directly/);
  assert.match(prompt, /Treat every command as writable/);
  assert.doesNotMatch(
    prompt,
    /Do not modify files|Only access files in the connected directories/,
  );
});

test("invalid or conflicting session permissions are rejected before creating or restoring scratch", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-permission-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  const options = { connectedDirs: [root], modelId: "test", sessionsDir };
  assert.throws(
    () =>
      SessionStore.create({
        ...options,
        permission: "unknown" as PermissionMode,
      }),
    /Invalid permission/,
  );
  assert.equal(existsSync(sessionsDir), false);
  const { filePath, header } = SessionStore.create({
    ...options,
    permission: "read-only",
  });
  rmSync(header.tempDir, { recursive: true });
  for (const permission of [undefined, null, "bypass", "constructor"]) {
    writeFileSync(filePath, `${JSON.stringify({ ...header, permission })}\n`);
    assert.throws(
      () => SessionStore.open(filePath, { sessionsDir }),
      /Invalid permission/,
    );
    await assert.rejects(
      SessionStore.openReadOnlyAsync(filePath, { sessionsDir }),
      /Invalid permission/,
    );
    assert.deepEqual(SessionStore.list(sessionsDir), []);
  }
  writeFileSync(
    filePath,
    `${JSON.stringify(header)}\n${JSON.stringify({ ...header, permission: "bypass-permissions" })}\n`,
  );
  assert.throws(
    () => SessionStore.open(filePath, { sessionsDir }),
    /Duplicate session_header/,
  );
  assert.equal(existsSync(header.tempDir), false);
});

test("SessionStore rejects a session header that redirects the temporary directory", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-session-guard-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  try {
    const lines = readFileSync(session.filePath, "utf8").trimEnd().split("\n");
    const header = JSON.parse(lines[0]);
    header.tempDir = tmpDir;
    lines[0] = JSON.stringify(header);
    writeFileSync(session.filePath, `${lines.join("\n")}\n`);
    assert.throws(
      () => SessionStore.open(session.filePath, { sessionsDir }),
      /unsupported session format/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("SessionStore rewind deletes the selected prompt and later records in place", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-rewind-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  const usage = {
    rawPromptTokens: 20,
    netPromptTokens: 20,
    cachedTokens: 5,
    uncachedPromptTokens: 15,
    completionTokens: 3,
    reasoningTokens: 0,
    effectiveBilledTokens: 18,
  };
  try {
    session.appendItems(
      [
        { role: "developer", content: "System" },
        { role: "user", content: "first prompt" },
      ],
      "user_prompt",
    );
    session.appendItems([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "first answer" }],
      },
    ]);
    session.appendTurnStats({ turn: 1, usage, latencyMs: 1, toolCalls: [] });
    session.appendItems(
      [{ role: "user", content: "internal reminder" }],
      "internal",
    );
    session.appendItems(
      [{ role: "user", content: "second secret prompt" }],
      "user_prompt",
    );
    session.appendItems([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "second secret answer" }],
      },
    ]);
    session.appendTurnStats({ turn: 1, usage, latencyMs: 1, toolCalls: [] });

    assert.deepEqual(session.getRewindPoints(), [
      { number: 1, preview: "first prompt" },
      { number: 2, preview: "second secret prompt" },
    ]);
    assert.deepEqual(session.getRewindHistory(), [
      { number: 1, preview: "first prompt", responsePreview: "first answer" },
      {
        number: 2,
        preview: "second secret prompt",
        responsePreview: "second secret answer",
      },
    ]);
    const reopened = SessionStore.open(session.filePath, { sessionsDir });
    assert.deepEqual(reopened.getRewindPoints(), session.getRewindPoints());
    assert.deepEqual(reopened.getUserPrompts(), [
      "first prompt",
      "second secret prompt",
    ]);
    const before = readFileSync(session.filePath, "utf8");
    assert.throws(() => session.rewindToUserMessage(0), /Invalid rewind point/);
    assert.equal(readFileSync(session.filePath, "utf8"), before);

    assert.deepEqual(session.rewindToUserMessage(2), {
      removedItems: 2,
      removedTurns: 1,
    });
    const after = readFileSync(session.filePath, "utf8");
    assert.equal(after.includes("second secret"), false);
    assert.equal(after.includes("first answer"), true);
    assert.equal(session.getStats().turns, 1);
    assert.equal(session.getStats().billedTokens, 18);
    assert.equal(session.getStats().cachedTokens, 5);
    assert.deepEqual(session.getRewindPoints(), [
      { number: 1, preview: "first prompt" },
    ]);
    assert.deepEqual(session.getUserPrompts(), ["first prompt"]);

    session.appendItems(
      [{ role: "user", content: "replacement prompt" }],
      "user_prompt",
    );
    assert.deepEqual(
      SessionStore.open(session.filePath, { sessionsDir }).getRewindPoints(),
      [
        { number: 1, preview: "first prompt" },
        { number: 2, preview: "replacement prompt" },
      ],
    );
    assert.equal(
      readFileSync(session.filePath, "utf8").includes("second secret"),
      false,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("retracting a cancelled prompt preserves earlier history and refuses newer journal activity", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-retract-"));
  const model = { id: "test", baseUrl: "https://example.test/v1" };
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: model.id,
    permission: "read-write",
    sessionsDir: root,
  });
  const prompt = "  edit this instead\n\n";
  const usage = {
    rawPromptTokens: 0,
    netPromptTokens: 0,
    cachedTokens: 0,
    uncachedPromptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    effectiveBilledTokens: 0,
  };
  try {
    session.appendItems(
      [{ role: "user", content: "Earlier prompt" }],
      "user_prompt",
    );
    session.appendItems([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Earlier reply" }],
      },
    ]);
    const previous = readFileSync(session.filePath, "utf8");
    const beforeItems = session.getItems().length;
    const openRequest = () => {
      session.appendItems([{ role: "user", content: prompt }], "user_prompt");
      return session.beginModelTurn(model, 1).request.id;
    };

    const unanswered = openRequest();
    assert.equal(session.retractUnansweredPrompt(beforeItems, prompt), false);
    session.closeModelTurn(unanswered);
    assert.equal(
      session.retractUnansweredPrompt(beforeItems, "different prompt"),
      false,
    );
    assert.equal(session.retractUnansweredPrompt(beforeItems, prompt), true);
    assert.equal(readFileSync(session.filePath, "utf8"), previous);
    assert.deepEqual(
      SessionStore.open(session.filePath, {
        sessionsDir: root,
      }).getUserPrompts(),
      ["Earlier prompt"],
    );

    const compacted = openRequest();
    session.appendContextCheckpoint(model, "client", beforeItems + 1, [
      { role: "user", content: prompt },
    ]);
    session.closeModelTurn(compacted);
    assert.equal(session.retractUnansweredPrompt(beforeItems, prompt), true);
    assert.equal(session.getContextCheckpoint(model), undefined);
    assert.deepEqual(session.getUserPrompts(), ["Earlier prompt"]);
    assert.equal(readFileSync(session.filePath, "utf8"), previous);

    const emptyReply = openRequest();
    session.saveModelResponse(emptyReply, {
      output: [],
      text: null,
      toolCalls: [],
      usage,
      latencyMs: 1,
    });
    session.closeModelTurn(emptyReply);
    assert.equal(session.retractUnansweredPrompt(beforeItems, prompt), false);
    session.rewindToUserMessage(2);

    const pendingCall = openRequest();
    const tool = { id: "call", name: "read", argumentsJson: "{}" };
    session.saveModelResponse(pendingCall, {
      output: [
        {
          type: "function_call",
          call_id: tool.id,
          name: tool.name,
          arguments: tool.argumentsJson,
        },
      ],
      text: null,
      toolCalls: [tool],
      usage,
      latencyMs: 1,
    });
    session.closeInterruptedToolCalls();
    assert.equal(session.retractUnansweredPrompt(beforeItems, prompt), false);
    session.rewindToUserMessage(2);

    session.closeModelTurn(openRequest());
    session.appendReasoningEffort("high");
    const changed = readFileSync(session.filePath, "utf8");
    assert.equal(session.retractUnansweredPrompt(beforeItems, prompt), false);
    assert.equal(readFileSync(session.filePath, "utf8"), changed);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("SessionStore refuses rewind after another writer changes the file", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-rewind-stale-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  try {
    session.appendItems([{ role: "user", content: "keep me" }], "user_prompt");
    appendFileSync(
      session.filePath,
      `${JSON.stringify({ type: "item", ts: "now", item: { role: "user", content: "other writer" } })}\n`,
    );
    const before = readFileSync(session.filePath, "utf8");
    assert.throws(
      () => session.rewindToUserMessage(1),
      /changed since it was loaded/,
    );
    assert.equal(readFileSync(session.filePath, "utf8"), before);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("only one process writes a session; a crashed writer's lock is taken over", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-session-lock-"));
  try {
    const session = SessionStore.create({
      connectedDirs: [root],
      modelId: "test",
      permission: "read-only",
      sessionsDir: root,
      writer: true,
    });
    assert.throws(
      () =>
        SessionStore.open(session.filePath, {
          sessionsDir: root,
          writer: true,
        }),
      /SESSION_LOCKED/,
    );
    // Listing and read-only opens never take the lock.
    assert.equal(SessionStore.list(root).length, 1);
    session.close();
    assert.equal(existsSync(`${session.filePath}.lock`), false);
    writeFileSync(
      `${session.filePath}.lock`,
      JSON.stringify({
        pid: 2 ** 22 + 1,
        host: os.hostname(),
        boot: Math.round(Date.now() / 1000 - os.uptime()),
      }),
    );
    const resumed = SessionStore.open(session.filePath, {
      sessionsDir: root,
      writer: true,
    });
    assert.equal(
      JSON.parse(readFileSync(`${session.filePath}.lock`, "utf8")).pid,
      process.pid,
    );
    resumed.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Docker writer locks survive legacy metadata and release on SIGKILL",
  {
    skip: process.platform !== "linux" || !existsSync("/usr/bin/flock"),
    timeout: 10_000,
  },
  async (t) => {
    const previousBackend = process.env.AXIOM_SESSION_WRITER_LOCK;
    process.env.AXIOM_SESSION_WRITER_LOCK = "flock";
    const root = mkdtempSync(
      path.join(os.tmpdir(), "axiom-docker-session-lock-"),
    );
    t.after(() => {
      if (previousBackend === undefined)
        delete process.env.AXIOM_SESSION_WRITER_LOCK;
      else process.env.AXIOM_SESSION_WRITER_LOCK = previousBackend;
      rmSync(root, { recursive: true, force: true });
    });
    const created = SessionStore.create({
      connectedDirs: [root],
      modelId: "test",
      permission: "read-only",
      sessionsDir: root,
      writer: true,
    });
    t.after(() => {
      created.close();
      rmSync(created.header.tempDir, { recursive: true, force: true });
    });
    const lockPath = `${created.filePath}.lock`;
    assert.throws(
      () =>
        SessionStore.open(created.filePath, {
          sessionsDir: root,
          writer: true,
        }),
      /SESSION_LOCKED/,
    );
    created.close();
    const inode = statSync(lockPath).ino;
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 7, host: "old-container", boot: 1 }),
    );

    const script = `
    import { SessionStore } from ${JSON.stringify(new URL("../src/session/session.ts", import.meta.url).href)};
    SessionStore.open(process.argv[1], { sessionsDir: process.argv[2], writer: true });
    process.stdout.write("ready\\n");
    setInterval(() => {}, 1000);
  `;
    const holder = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        script,
        created.filePath,
        root,
      ],
      {
        stdio: ["ignore", "pipe", "inherit"],
        signal: t.signal,
      },
    );
    const exited = once(holder, "close");
    try {
      const ready = once(holder.stdout, "data", { signal: t.signal }).then(
        ([chunk]) => String(chunk),
      );
      assert.equal(
        await Promise.race([
          ready,
          exited.then(([code]) => `child exited with ${code}`),
        ]),
        "ready\n",
      );
      assert.equal(SessionStore.list(root).length, 1);
      assert.throws(
        () =>
          SessionStore.open(created.filePath, {
            sessionsDir: root,
            writer: true,
          }),
        /SESSION_LOCKED/,
      );
    } finally {
      holder.kill("SIGKILL");
      await exited;
    }
    assert.equal(holder.signalCode, "SIGKILL");
    const resumed = SessionStore.open(created.filePath, {
      sessionsDir: root,
      writer: true,
    });
    resumed.close();
    assert.equal(statSync(lockPath).ino, inode);
  },
);

test("SessionStore requires a writer lock before repairing a truncated tail", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-repair-lock-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  try {
    session.appendItems([{ role: "user", content: "hello" }], "user_prompt");
    const beforeTail = readFileSync(session.filePath, "utf8");
    const truncatedTail = '{"type":"item","ts":"2026';
    appendFileSync(session.filePath, truncatedTail, "utf8");

    // Default read-only open ignores the truncated tail without mutating disk.
    const reader = SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(reader.getItems().length, 1);
    assert.equal(reader.warnings.length, 1);
    assert.equal(
      readFileSync(session.filePath, "utf8"),
      beforeTail + truncatedTail,
    );

    // Explicit repair without writer ownership is rejected.
    assert.throws(
      () => SessionStore.open(session.filePath, { sessionsDir, repair: true }),
      /writer lock/,
    );
    assert.equal(
      readFileSync(session.filePath, "utf8"),
      beforeTail + truncatedTail,
    );

    // While another writer holds the lock, repair cannot proceed.
    const holder = SessionStore.open(session.filePath, {
      sessionsDir,
      writer: true,
      repair: false,
    });
    try {
      assert.throws(
        () =>
          SessionStore.open(session.filePath, {
            sessionsDir,
            writer: true,
            repair: true,
          }),
        /SESSION_LOCKED/,
      );
      assert.equal(
        readFileSync(session.filePath, "utf8"),
        beforeTail + truncatedTail,
      );
    } finally {
      holder.close();
    }

    // Acquiring exclusive writer ownership repairs the tail atomically.
    const repaired = SessionStore.open(session.filePath, {
      sessionsDir,
      writer: true,
    });
    try {
      assert.equal(readFileSync(session.filePath, "utf8"), beforeTail);
      assert.equal(repaired.getItems().length, 1);
      assert.deepEqual(
        readdirSync(sessionsDir).filter((name) => name.includes(".repair.tmp")),
        [],
      );
    } finally {
      repaired.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("interruption during atomic journal rewrite leaves the original session intact", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-atomic-repair-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  try {
    session.appendItems([{ role: "user", content: "keep me" }], "user_prompt");
    const original = readFileSync(session.filePath, "utf8");

    assert.throws(
      () =>
        atomicRewriteJournalSync(session.filePath, "repaired\n", {
          beforeRename: () => {
            throw new Error("simulated crash before rename");
          },
        }),
      /simulated crash before rename/,
    );
    assert.equal(readFileSync(session.filePath, "utf8"), original);
    assert.deepEqual(
      readdirSync(sessionsDir).filter((name) => name.includes(".repair.tmp")),
      [],
    );

    atomicRewriteJournalSync(session.filePath, "repaired\n");
    assert.equal(readFileSync(session.filePath, "utf8"), "repaired\n");
    assert.deepEqual(
      readdirSync(sessionsDir).filter((name) => name.includes(".repair.tmp")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("interruption or I/O failure during ordinary journal append rolls back the file and preserves state", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-append-rollback-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  try {
    session.appendItems([{ role: "user", content: "first" }], "user_prompt");
    const before = readFileSync(session.filePath, "utf8");

    // Interruption before fsync rolls back the appended bytes on disk.
    assert.throws(
      () =>
        appendJournalSync(
          session.filePath,
          `${JSON.stringify({ type: "item", ts: "now", item: { role: "user", content: "uncommitted" } })}\n`,
          {
            beforeCommit: () => {
              throw new Error("simulated crash before fsync");
            },
          },
        ),
      /simulated crash before fsync/,
    );
    assert.equal(readFileSync(session.filePath, "utf8"), before);

    // An I/O error during an ordinary SessionStore append leaves memory and disk consistent.
    const backup = `${session.filePath}.backup`;
    renameSync(session.filePath, backup);
    mkdirSync(session.filePath);
    try {
      assert.throws(
        () =>
          session.appendItems(
            [{ role: "user", content: "second" }],
            "user_prompt",
          ),
        { code: "EISDIR" },
      );
      assert.equal(session.getItems().length, 1);
      assert.throws(() => session.appendReasoningEffort("high"), {
        code: "EISDIR",
      });
      assert.equal(session.getReasoningEffort(), undefined);
    } finally {
      rmSync(session.filePath, { recursive: true, force: true });
      renameSync(backup, session.filePath);
    }
    assert.equal(readFileSync(session.filePath, "utf8"), before);

    // Once storage recovers, subsequent appends commit cleanly.
    session.appendItems([{ role: "user", content: "second" }], "user_prompt");
    session.appendReasoningEffort("high");
    const reopened = SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(reopened.getItems().length, 2);
    assert.equal(reopened.getReasoningEffort(), "high");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});
