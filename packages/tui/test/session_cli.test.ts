import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { activeWorktree, SessionStore } from "@axiom/harness";
import { dockerGuestArgs, parseCliArgs, printHelp } from "../src/app/args.ts";
import { main } from "../src/cli.ts";

const workspace = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const cliUrl = pathToFileURL(
  path.join(workspace, "packages/tui/src/cli.ts"),
).href;

test("empty CLI sessions leave no saved files after EOF, /new, or /exit", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-cli-empty-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  const args = [
    "--connect",
    root,
    "--sessions-dir",
    sessionsDir,
    "--model",
    "test",
    "--model-transport=http",
    "--api-key",
    "key",
  ];
  const script = `
    import { setImmediate } from "node:timers/promises";
    import { main } from ${JSON.stringify(cliUrl)};
    const metadata = Promise.withResolvers();
    globalThis.fetch = (_url, init) => {
      if (init?.method === "POST") throw new Error("Unexpected model request");
      return metadata.promise.then(() => Response.json({ id: "test", context_length: 32_000 }));
    };
    await main(${JSON.stringify(args)});
    metadata.resolve();
    await setImmediate();
  `;
  for (const input of ["", "/fast on\n/new\n/exit\n"]) {
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        input,
        encoding: "utf8",
        timeout: 5_000,
        env: { ...process.env, AXIOM_TEMP_PARENT_DIR: root },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(
      result.stderr,
      /Saving conversation|Conversation saved/,
    );
    assert.deepEqual(readdirSync(sessionsDir), []);
  }
});

test("the TUI can supply, replace and clear top-level instructions", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-cli-instructions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = [
    "--connect",
    root,
    "--sessions-dir",
    path.join(root, "sessions"),
    "--model",
    "test-model",
    "--model-transport=http",
    "--api-key",
    "key",
    "--instructions",
    "Startup guidance",
  ];
  const run = (extra: string[], input?: string) => {
    const script = `
      import { main } from ${JSON.stringify(cliUrl)};
      globalThis.fetch = async (url, init) => {
        if (init?.method !== "POST") return Response.json({ id: "test-model" });
        if (String(url).endsWith("/input_tokens")) return Response.json({ input_tokens: 100 });
        const body = JSON.parse(String(init.body));
        console.log("PROMPT_REQUEST=" + JSON.stringify({ instructions: body.instructions, input: body.input }));
        const event = { type: "response.completed", response: {
          status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }],
        } };
        return new Response("data: " + JSON.stringify(event) + "\\n\\n");
      };
      await main(${JSON.stringify([...args, ...extra])});
    `;
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        encoding: "utf8",
        input,
        timeout: 5_000,
        env: { ...process.env, AXIOM_TEMP_PARENT_DIR: root },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const request = /PROMPT_REQUEST=(.+)$/m.exec(result.stdout)?.[1];
    assert.ok(request, result.stdout);
    return JSON.parse(request);
  };
  const startup = run(["-p", "Do the work"]);
  assert.equal(startup.instructions, "Startup guidance");
  assert.match(startup.input[0].content, /## Workspace access/);
  assert.ok(!startup.input[0].content.split("\n").includes(`- ${root}`));
  assert.match(
    startup.input[1].content,
    /^## Runtime context\nCurrent connected directories:/,
  );
  assert.doesNotMatch(JSON.stringify(startup.input), /Startup guidance/);
  assert.equal(
    run([], "/instructions set Interactive guidance\nDo the work\n")
      .instructions,
    "Interactive guidance",
  );
  assert.equal(
    run([], "/instructions clear\nDo the work\n").instructions,
    undefined,
  );
});

test("one-shot CLI exposes update_plan and get_plan without duplicating progress", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-cli-plan-"));
  const sessionsDir = path.join(root, "sessions");
  const script = `
    import { main } from ${JSON.stringify(cliUrl)};
    let turns = 0;
    globalThis.fetch = async (_url, init) => {
      if (init?.method !== "POST") return Response.json({ id: "test-model" });
      const body = JSON.parse(String(init.body));
      if (turns === 0) {
        console.log("PLAN_TOOLS=" + ["update_plan", "get_plan"].every((name) => body.tools.some((tool) => tool.name === name)));
        console.log("ASK_TOOL=" + body.tools.some((tool) => tool.name === "request_user_input"));
      }
      if (turns === 1) {
        const read = body.input.find((item) => item.type === "function_call_output" && item.call_id === "read-plan");
        console.log("PLAN_SNAPSHOT=" + read?.output);
      }
      const output = ++turns === 1
        ? [
          { type: "function_call", call_id: "plan-call", name: "update_plan", arguments: JSON.stringify({ plan: [
            { step: "Inspect", status: "in_progress" }, { step: "Verify", status: "pending" },
          ] }) },
          { type: "function_call", call_id: "read-plan", name: "get_plan", arguments: "{}" },
        ]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }];
      return new Response("event: response.completed\\ndata: " + JSON.stringify({ type: "response.completed",
        response: { status: "completed", output, usage: { input_tokens: 10, output_tokens: 2 } } }) + "\\n\\n");
    };
    await main(["--connect", ${JSON.stringify(root)}, "--sessions-dir", ${JSON.stringify(sessionsDir)},
      "--model", "test-model", "--model-transport=http", "--api-key", "key", "-p", "do the work"]);
  `;
  try {
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      { cwd: workspace, encoding: "utf8", timeout: 5000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /PLAN_TOOLS=true/);
    assert.match(result.stdout, /ASK_TOOL=false/);
    assert.equal(result.stdout.match(/\[plan\] 0\/2 completed/g)?.length, 1);
    const saved = SessionStore.open(
      SessionStore.list(sessionsDir)[0]!.filePath,
      { sessionsDir },
    );
    assert.equal(saved.getPlan()?.plan[0]?.step, "Inspect");
    assert.deepEqual(
      JSON.parse(result.stdout.match(/PLAN_SNAPSHOT=(.*)/)![1]!),
      saved.getPlan(),
    );
    rmSync(saved.header.tempDir, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI offers server web search by default and can disable it on resume", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-cli-search-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  const search = {
    type: "web_search_call",
    id: "ws_test",
    status: "completed",
  };
  const message = {
    type: "message",
    role: "assistant",
    content: [
      {
        type: "output_text",
        text: "Found a source",
        annotations: [{ type: "url_citation", url: "https://example.com" }],
      },
    ],
  };
  const run = (extra: string[]) => {
    const args = [
      "--connect",
      root,
      "--sessions-dir",
      sessionsDir,
      "--base-url",
      "https://example.test/v1",
      "--model",
      "test-model",
      "--model-transport=http",
      "--api-key",
      "key",
      "-p",
      "search the web",
      ...extra,
    ];
    const script = `
      import { main } from ${JSON.stringify(cliUrl)};
      globalThis.fetch = async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ id: "test-model" });
        const { tools, input } = JSON.parse(String(init.body));
        const enabled = tools.some((tool) => tool.type === "web_search");
        console.log("NATIVE_SEARCH=" + enabled);
        console.log("LOCAL_FETCH=" + tools.some((tool) => tool.type === "function" && tool.name === "web_fetch"));
        console.log("REPLAYED_SEARCH=" + input.some((item) => item.type === "web_search_call" && item.id === "ws_test"));
        const items = enabled ? ${JSON.stringify([search, message])} : [{
          type: "message", role: "assistant", content: [{ type: "output_text", text: "Follow-up" }],
        }];
        const frames = items.map((item, output_index) => ({ type: "response.output_item.done", output_index, item }));
        frames.push({ type: "response.completed", response: { status: "completed", output: [] } });
        return new Response(frames.map((frame) => "data: " + JSON.stringify(frame) + "\\n\\n").join(""));
      };
      await main(${JSON.stringify(args)});
    `;
    return spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        encoding: "utf8",
        timeout: 5000,
      },
    );
  };
  const first = run([]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /NATIVE_SEARCH=true/);
  assert.match(first.stdout, /Found a source/);
  const saved = SessionStore.list(sessionsDir)[0]!;
  const session = SessionStore.open(saved.filePath, { sessionsDir });
  t.after(() =>
    rmSync(session.header.tempDir, { recursive: true, force: true }),
  );
  assert.deepEqual(session.getItems().slice(-2), [search, message]);

  const resumed = run([`--resume=${saved.id}`, "--web-search=off"]);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /NATIVE_SEARCH=false/);
  assert.match(resumed.stdout, /LOCAL_FETCH=true/);
  assert.match(resumed.stdout, /REPLAYED_SEARCH=true/);
  assert.match(resumed.stdout, /Follow-up/);
});

test("/retry resumes one saved model turn and rejects a second retry in flight", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-cli-retry-"));
  const sessionsDir = path.join(root, "sessions");
  let tempDir: string | undefined;
  const run = (input: string, sessionId?: string) => {
    const args = [
      "--connect",
      root,
      "--sessions-dir",
      sessionsDir,
      "--model",
      "test",
      "--model-transport=http",
      "--api-key",
      "key",
    ];
    if (sessionId) args.push("--resume", sessionId);
    const script = `
      import { main } from ${JSON.stringify(cliUrl)};
      await mainWithFixture();
      async function mainWithFixture() {
        globalThis.fetch = async (_url, init) => {
          if (init?.method !== "POST") return Response.json({ id: "test" });
          const { input } = JSON.parse(String(init.body));
          console.log("USER_PROMPTS=" + JSON.stringify(input.filter((item) => item.role === "user").map((item) => item.content)));
          if (!${Boolean(sessionId)}) return new Response('data: {"type":"response.output_text.delta","delta":"partial"}\\n\\n');
          await new Promise((resolve) => setTimeout(resolve, 50));
          return new Response("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "Complete after retry" }] },
          ] } }) + "\\n\\n");
        };
        await main(${JSON.stringify(args)});
      }
    `;
    return spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      { input, cwd: workspace, encoding: "utf8", timeout: 8_000 },
    );
  };
  try {
    const first = run("original prompt\n");
    // A piped run that ends with an interrupted stream reports failure to the calling script.
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stdout, /model output interrupted/);
    assert.equal(first.stderr.match(/Retrying model/g)?.length, 2);
    assert.equal(first.stdout.match(/USER_PROMPTS=/g)?.length, 3);
    assert.match(first.stdout, /Use \/retry to continue/);
    const saved = SessionStore.list(sessionsDir)[0]!;
    tempDir = SessionStore.open(saved.filePath, { sessionsDir }).header.tempDir;

    const resumed = run("/retry\n/retry\n", saved.id);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.match(
      resumed.stdout,
      /Wait for the current run to finish before retrying/,
    );
    assert.match(resumed.stdout, /Complete after retry/);
    assert.deepEqual(resumed.stdout.match(/USER_PROMPTS=[^\n]+/g), [
      'USER_PROMPTS=["original prompt"]',
    ]);
    const reopened = SessionStore.open(saved.filePath, { sessionsDir });
    assert.deepEqual(
      reopened.getConversationHistory().map((entry) => entry.text),
      ["original prompt", "Complete after retry"],
    );
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal startup asks before retrying a saved turn or reopening its tool question", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-startup-retry-"));
  const sessionsDir = path.join(root, "sessions");
  const model = { id: "test", baseUrl: "https://example.test/v1" };
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: model.id,
    permission: "read-write",
    sessionsDir,
  });
  try {
    session.appendItems([
      { role: "developer", content: "Axiom extension state: []" },
      { role: "user", content: "original prompt" },
    ]);
    const turn = session.beginModelTurn(model, 1);
    const questions = [
      {
        id: "storage",
        header: "Storage",
        question: "Which store?",
        options: [
          {
            id: "jsonl",
            label: "JSONL",
            description: "Use the session journal",
          },
          { id: "sqlite", label: "SQLite", description: "Use a database" },
        ],
      },
    ];
    const argumentsJson = JSON.stringify({ questions });
    session.saveModelResponse(turn.request.id, {
      text: null,
      latencyMs: 0,
      usage: {
        rawPromptTokens: 0,
        netPromptTokens: 0,
        cachedTokens: 0,
        uncachedPromptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        effectiveBilledTokens: 0,
      },
      output: [
        {
          type: "function_call",
          name: "request_user_input",
          call_id: "choice",
          arguments: argumentsJson,
        },
      ],
      toolCalls: [{ id: "choice", name: "request_user_input", argumentsJson }],
    });
    session.startToolCall(turn.request.id, "choice");

    const terminalUrl = new URL(
      "../src/terminal/interactive_input.ts",
      import.meta.url,
    ).href;
    const args = [
      "--connect",
      root,
      "--sessions-dir",
      sessionsDir,
      "--model",
      model.id,
      "--base-url",
      model.baseUrl,
      "--model-transport=http",
      "--api-key",
      "key",
      "--resume",
      session.header.id,
    ];
    const run = (accept: boolean) => {
      const script = `
        import { setImmediate } from "node:timers/promises";
        import { SessionStore } from "@axiom/harness";
        import { main } from ${JSON.stringify(cliUrl)};
        import { InteractiveTerminal } from ${JSON.stringify(terminalUrl)};
        Object.defineProperty(process.stdin, "isTTY", { value: true });
        Object.defineProperty(process.stdout, "isTTY", { value: true });
        InteractiveTerminal.prototype.confirmRetry = async () => {
          console.log("STARTUP_CHOICE");
          return ${accept};
        };
        InteractiveTerminal.prototype.requestUserInput = async () => {
          console.log("TOOL_QUESTION");
          return { status: "answered", answers: [{ id: "storage", selected: ["jsonl"] }] };
        };
        InteractiveTerminal.prototype.read = async () => {
          if (${accept}) {
            const open = () => SessionStore.open(${JSON.stringify(session.filePath)}, { sessionsDir: ${JSON.stringify(sessionsDir)}, repair: false });
            while (open().getConversationHistory().at(-1)?.text !== "complete") await setImmediate();
          }
          return "/exit";
        };
        globalThis.fetch = async (_url, init) => {
          if (init?.method !== "POST") return Response.json({ id: "test" });
          console.log("MODEL_REQUEST");
          const text = "complete";
          return new Response("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
          ] } }) + "\\n\\n");
        };
        await main(${JSON.stringify(args)});
      `;
      return spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script],
        { cwd: workspace, encoding: "utf8", timeout: 5_000 },
      );
    };
    const declined = run(false);
    assert.equal(declined.status, 0, declined.stderr);
    assert.deepEqual(
      declined.stdout.match(/STARTUP_CHOICE|TOOL_QUESTION|MODEL_REQUEST/g),
      ["STARTUP_CHOICE"],
    );
    assert.ok(
      SessionStore.open(session.filePath, { sessionsDir }).getRecoverableTurn(
        model,
      ),
    );

    const accepted = run(true);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(
      accepted.stdout.match(/STARTUP_CHOICE|TOOL_QUESTION|MODEL_REQUEST/g),
      ["STARTUP_CHOICE", "TOOL_QUESTION", "MODEL_REQUEST"],
    );
    const saved = SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(saved.getUserPromptCount(), 1);
    assert.equal(saved.getRecoverableTurn(model), undefined);
    const complete = run(false);
    assert.equal(complete.status, 0, complete.stderr);
    assert.doesNotMatch(
      complete.stdout,
      /STARTUP_CHOICE|TOOL_QUESTION|MODEL_REQUEST/,
    );
  } finally {
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("headless resume resolves an unfinished question as unavailable before adding the next prompt", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-headless-question-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test",
    permission: "read-write",
    sessionsDir,
  });
  const questions = [
    {
      id: "storage",
      header: "Storage",
      question: "Where to save?",
      options: [
        { id: "jsonl", label: "JSONL", description: "Reuses the journal" },
        { id: "sqlite", label: "SQLite", description: "Adds a dependency" },
      ],
    },
  ];
  session.appendItems([
    { role: "developer", content: "sys" },
    { role: "user", content: "Choose" },
    {
      type: "function_call",
      call_id: "pending-question",
      name: "request_user_input",
      arguments: JSON.stringify({ questions }),
    },
  ]);
  const originalFetch = globalThis.fetch;
  const requests: any[] = [];
  globalThis.fetch = (async (_url, init) => {
    if (init?.method !== "POST") return Response.json({ id: "test" });
    requests.push(JSON.parse(String(init.body)));
    return new Response(
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Done" }],
            },
          ],
          usage: { input_tokens: 2, output_tokens: 1 },
        },
      })}\n\n`,
    );
  }) as typeof fetch;
  try {
    await main([
      "--resume",
      session.header.id,
      "--sessions-dir",
      sessionsDir,
      "--connect",
      root,
      "--model",
      "test",
      "--model-transport=http",
      "--api-key",
      "key",
      "-p",
      "Continue",
    ]);
    assert.equal(requests.length, 1);
    const input = requests[0].input as Array<{
      type?: string;
      role?: string;
      call_id?: string;
      output?: string;
    }>;
    const call = input.findIndex(
      (item) =>
        item.type === "function_call" && item.call_id === "pending-question",
    );
    const output = input.findIndex(
      (item) =>
        item.type === "function_call_output" &&
        item.call_id === "pending-question",
    );
    const nextUser = input.findIndex(
      (item, index) => index > output && item.role === "user",
    );
    assert.ok(call >= 0 && output > call && nextUser > output);
    assert.equal(JSON.parse(input[output]!.output!).status, "unavailable");
    assert.equal(
      requests[0].tools.some(
        (tool: { name: string }) => tool.name === "request_user_input",
      ),
      false,
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI resume favors saved settings over environment defaults and records explicit overrides", async (t) => {
  const previousModel = process.env.AXIOM_MODEL;
  const previousBase = process.env.AXIOM_BASE_URL;
  process.env.AXIOM_MODEL = "environment-model";
  process.env.AXIOM_BASE_URL = "https://environment.test/v1";
  t.after(() => {
    if (previousModel === undefined) delete process.env.AXIOM_MODEL;
    else process.env.AXIOM_MODEL = previousModel;
    if (previousBase === undefined) delete process.env.AXIOM_BASE_URL;
    else process.env.AXIOM_BASE_URL = previousBase;
  });
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-resume-id-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  session.appendReasoningEffort("low");
  session.appendContextSettings({
    id: "test-model",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "key",
    contextWindowTokens: 10000,
  });
  const originalFetch = globalThis.fetch;
  const requests: Array<{
    url: string;
    model: string;
    reasoning?: unknown;
    context_management?: unknown;
  }> = [];
  const event = {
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
      usage: { input_tokens: 10, output_tokens: 2 },
    },
  };
  globalThis.fetch = (async (url, init) => {
    if (String(url).includes("/models")) return Response.json({ data: [] });
    if (String(url).endsWith("/responses/input_tokens"))
      return Response.json({ input_tokens: 10 });
    requests.push({ url: String(url), ...JSON.parse(String(init?.body)) });
    return new Response(
      `event: response.completed\ndata: ${JSON.stringify(event)}\n\n`,
      {
        headers: { "Content-Type": "text/event-stream" },
      },
    );
  }) as typeof fetch;
  try {
    const resumeSession = (resume: string, ...overrides: string[]) =>
      main([
        "--resume",
        resume,
        "--sessions-dir",
        sessionsDir,
        "--connect",
        tmpDir,
        "--model-transport=http",
        "--api-key",
        "key",
        "-p",
        "continue",
        ...overrides,
      ]);
    for (const resume of [
      session.header.id,
      path.basename(session.filePath),
      session.filePath,
    ])
      await resumeSession(resume);
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.equal(request.url, "https://api.openai.com/v1/responses");
      assert.equal(request.model, "test-model");
      assert.deepEqual(request.reasoning, { effort: "low", summary: "auto" });
      assert.deepEqual(request.context_management, [
        { type: "compaction", compact_threshold: 7726 },
      ]);
    }

    await resumeSession(
      session.header.id,
      "--base-url",
      "https://override.test/v1",
    );
    await resumeSession(session.header.id);
    await resumeSession(session.header.id, "--model", "override-model");
    await resumeSession(session.header.id);
    assert.deepEqual(
      requests.slice(3).map(({ url, model }) => [url, model]),
      [
        ["https://override.test/v1/responses", "test-model"],
        ["https://override.test/v1/responses", "test-model"],
        ["https://override.test/v1/responses", "override-model"],
        ["https://override.test/v1/responses", "override-model"],
      ],
    );
    assert.equal(
      SessionStore.open(session.filePath, { sessionsDir }).getRewindPoints()
        .length,
      7,
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("/models lists and switches by full ID, refreshes gateway capacity, and persists the model on resume", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-model-switch-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const initialScript = `
    import { main } from ${JSON.stringify(cliUrl)};
    const releaseSpecs = Promise.withResolvers();
    globalThis.fetch = async (url, init) => {
      if (init?.method !== "POST") {
        if (String(url).endsWith("/models")) return Response.json({ data: [
          { id: "org/old:full" }, { id: "org/new:full" }, { id: "org/new:full" }, { id: "invalid model" },
        ] });
        const id = decodeURIComponent(String(url).split("/models/")[1] ?? "");
        if (id === "org/new:full") await releaseSpecs.promise;
        return Response.json({ data: { id, context_length: id === "org/new:full" ? 48000 : 32000,
          top_provider: { max_completion_tokens: 4096 } } });
      }
      const request = JSON.parse(String(init.body));
      console.log("POST=" + JSON.stringify({ model: request.model, threshold: request.context_management?.[0]?.compact_threshold }));
      releaseSpecs.resolve();
      const event = { type: "response.completed", response: { status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
        usage: { input_tokens: 10, output_tokens: 2 } } };
      return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n");
    };
    await main(["--connect", ${JSON.stringify(tmpDir)}, "--sessions-dir", ${JSON.stringify(sessionsDir)},
      "--model", "org/old:full", "--base-url", "https://gateway.test/v1", "--model-transport=http", "--api-key", "k"]);
    await new Promise((resolve) => setTimeout(resolve, 30));
  `;
  try {
    const first = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        initialScript,
      ],
      {
        cwd: workspace,
        input: "/models\n/models org/new:full\n/status\nhello\n",
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.equal(first.status, 0, first.stderr);
    assert.match(
      first.stdout,
      /Available models:\n  org\/new:full\n  org\/old:full \(current\)\nUse \/models <full-model-id>/,
    );
    assert.match(
      first.stdout,
      /Model: org\/new:full\. Context: unknown\. Refreshing gateway specifications/,
    );
    assert.match(first.stdout, /POST=\{"model":"org\/new:full"\}/);
    const summary = SessionStore.list(sessionsDir)[0]!;
    assert.equal(summary.modelId, "org/new:full");
    const session = SessionStore.open(summary.filePath, { sessionsDir });
    assert.equal(session.getCurrentModelSettings()?.contextWindowTokens, 48000);
    const resumedScript = `
      import { main } from ${JSON.stringify(cliUrl)};
      globalThis.fetch = async (url, init) => {
        if (init?.method !== "POST") {
          await new Promise((resolve) => setTimeout(resolve, 80));
          return Response.json({ id: "org/new:full", context_length: 64000 });
        }
        const request = JSON.parse(String(init.body));
        console.log("RESUMED=" + JSON.stringify({ model: request.model, threshold: request.context_management?.[0]?.compact_threshold }));
        const event = { type: "response.completed", response: { status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
          usage: { input_tokens: 10, output_tokens: 2 } } };
        return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n");
      };
      await main(["--resume", ${JSON.stringify(summary.id)}, "--connect", ${JSON.stringify(tmpDir)},
        "--sessions-dir", ${JSON.stringify(sessionsDir)}, "--base-url", "https://gateway.test/v1", "--model-transport=http", "--api-key", "k", "-p", "again"]);
    `;
    const second = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        resumedScript,
      ],
      { cwd: workspace, encoding: "utf8", timeout: 5000 },
    );
    assert.equal(second.status, 0, second.stderr);
    assert.match(
      second.stdout,
      /RESUMED=\{"model":"org\/new:full","threshold":38400\}/,
    );
    rmSync(session.header.tempDir, { recursive: true, force: true });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("new sessions default to the user's last /models selection over AXIOM_MODEL while --model still overrides", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-last-model-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const runCli = (args: string[], input: string, envModel?: string) => {
    const script = `
      import { main } from ${JSON.stringify(cliUrl)};
      globalThis.fetch = async (url, init) => {
        if (init?.method !== "POST") {
          if (String(url).endsWith("/models")) {
            return Response.json({ data: [{ id: "aaa/first" }, { id: "zzz/chosen" }] });
          }
          return Response.json({ data: { id: "zzz/chosen", context_length: 32000 } });
        }
        const request = JSON.parse(String(init.body));
        console.log("POST_MODEL=" + request.model);
        const event = {
          type: "response.completed",
          response: {
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
            usage: { input_tokens: 5, output_tokens: 1 },
          },
        };
        return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n");
      };
      await main(${JSON.stringify([
        "--connect",
        tmpDir,
        "--sessions-dir",
        sessionsDir,
        "--base-url",
        "https://gateway.test/v1",
        "--model-transport=http",
        "--api-key",
        "k",
        ...args,
      ])});
    `;
    return spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        input,
        encoding: "utf8",
        timeout: 5000,
        env: {
          ...process.env,
          ...(envModel ? { AXIOM_MODEL: envModel } : {}),
        },
      },
    );
  };
  try {
    const first = runCli(["--model", "aaa/first"], "/models zzz/chosen\n");
    assert.equal(first.status, 0, first.stderr);

    // A new session without --model uses the user's last /models choice even if AXIOM_MODEL differs.
    const next = runCli(["-p", "hi"], "", "env/fallback");
    assert.equal(next.status, 0, next.stderr);
    assert.match(next.stdout, /POST_MODEL=zzz\/chosen/);

    // Explicit --model still wins over the saved preference.
    const explicit = runCli(
      ["--model", "explicit/override", "-p", "hi"],
      "",
      "env/fallback",
    );
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.match(explicit.stdout, /POST_MODEL=explicit\/override/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI advertises all permissions and rejects unknown names before starting a runtime", async () => {
  printHelp((help) =>
    assert.match(
      help,
      /--permission .*bypass-permissions.*default: read-write/,
    ),
  );
  for (const runtime of [[], ["--docker"], ["--ssh", "devbox"]]) {
    for (const permission of ["bypass", "unknown", "", "__proto__"]) {
      await assert.rejects(
        main([...runtime, "--permission", permission]),
        /Invalid --permission .*bypass-permissions/,
      );
    }
  }
});

test("CLI persists bypass permission, restores it on resume, and records an explicit change", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-resume-permission-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  const run = (...args: string[]) =>
    main([
      "--sessions-dir",
      sessionsDir,
      "--model-transport=http",
      "--model=test",
      "--api-key=key",
      "-p",
      "continue",
      ...args,
    ]);
  const requests: string[] = [];
  const bodies: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/input_tokens"))
        return Response.json({ input_tokens: 10 });
      if (!String(url).endsWith("/responses"))
        return Response.json({ id: "test" });
      bodies.push(String(init?.body));
      requests.push(JSON.parse(String(init?.body)).input[0].content);
      const event = {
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
        },
      };
      return new Response(`data: ${JSON.stringify(event)}\n\n`);
    },
  );
  await run("--permission", "bypass-permissions", "--connect", root);
  const [saved] = SessionStore.list(sessionsDir);
  assert.ok(saved);
  const store = SessionStore.open(saved.filePath, { sessionsDir });
  store.close();
  t.after(() => rmSync(store.header.tempDir, { recursive: true, force: true }));
  assert.equal(saved.permission, "bypass-permissions");
  await run("--resume", saved.id);
  await run(
    `--resume=${saved.filePath}`,
    "--permission=bypass-permissions",
    "--virtualized",
  );
  assert.equal(requests.length, 3);
  for (const body of bodies)
    assert.doesNotMatch(body, /changed the session permission/);
  // An explicit --permission on resume is the user's change, recorded like /permission.
  await run("--resume", saved.id, "--permission=read-write");
  assert.equal(requests.length, 4);
  // The saved system prompt keeps the original level; the runtime context names the current one.
  for (const prompt of requests)
    assert.match(prompt, /Permission: bypass-permissions/);
  assert.match(bodies[3]!, /Current permission: read-write/);
  const [changed] = SessionStore.list(sessionsDir);
  assert.equal(changed?.permission, "read-write");
  assert.match(
    readFileSync(changed!.filePath, "utf8"),
    /"type":"session_permission"/,
  );
  assert.equal(SessionStore.list(sessionsDir).length, 1);
});

test("CLI rejects unsupported model transports before launching Docker", async () => {
  await assert.rejects(
    main(["--docker", "--model-transport=ws"]),
    /Invalid --model-transport 'ws'\. Expected 'http' or 'websocket'\./,
  );
});

test("CLI rejects latest resume before selecting a session or launching a runtime", async () => {
  for (const runtime of [[], ["--docker"], ["--ssh", "devbox"]]) {
    for (const resume of [["--resume", "latest"], ["--resume=latest"]]) {
      await assert.rejects(
        main([...runtime, ...resume]),
        /--resume latest is no longer supported.*explicit session ID or path/,
      );
    }
  }
});

test("/fast changes the request tier, persists on resume, and follows conversation boundaries", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-cli-fast-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  const args = [
    "--connect",
    root,
    "--sessions-dir",
    sessionsDir,
    "--model",
    "test",
    "--model-transport=http",
    "--api-key",
    "key",
  ];
  const run = (input: string, extra: string[] = []) => {
    const script = `
      import { main } from ${JSON.stringify(cliUrl)};
      globalThis.fetch = async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ id: "test" });
        const request = JSON.parse(String(init.body));
        console.log("REQUEST_TIER=" + (request.service_tier ?? "omitted"));
        const service_tier = request.service_tier === "ultrafast" ? "priority" : request.service_tier;
        const event = { type: "response.completed", response: { status: "completed", service_tier,
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
          usage: { input_tokens: 10, output_tokens: 2 } } };
        return new Response("data: " + JSON.stringify(event) + "\\n\\n");
      };
      await main(${JSON.stringify([...args, ...extra])});
    `;
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        input,
        encoding: "utf8",
        timeout: 5_000,
        env: {
          ...process.env,
          AXIOM_TEMP_PARENT_DIR: root,
          AXIOM_SERVICE_TIER: "flex",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const output = stripTerminalSequences(result.stdout);
    assert.equal((output.match(/REQUEST_TIER=/g) ?? []).length, 1, output);
    return output;
  };

  const enabled = run(
    "/fast\n/fast on\n/fast status\n/status\n/fast invalid\nfirst\n",
  );
  const journals = () =>
    readdirSync(sessionsDir).filter((file) => file.endsWith(".jsonl"));
  const [fastJournal] = journals();
  assert.ok(fastJournal);
  const resume = ["--resume", fastJournal];
  assert.match(
    enabled,
    /Fast mode: on \(requested tier: fast\)\. Applies to the next model request\./,
  );
  assert.match(enabled, /Fast mode: on \(requested tier: fast\)\.\n/);
  assert.match(enabled, /Requested service tier: fast/);
  assert.match(enabled, /Usage: \/fast \[on\|off\|ultra\|status\]/);
  assert.match(enabled, /REQUEST_TIER=fast\b/);
  assert.match(run("second\n", resume), /REQUEST_TIER=fast\b/);
  assert.match(
    run("/fast\n/fast off\nthird\n", resume),
    /REQUEST_TIER=default\b/,
  );
  assert.match(run("fourth\n", resume), /REQUEST_TIER=default\b/);
  const override = run("/fast status\nhello\n", [
    ...resume,
    "--service-tier=priority",
  ]);
  assert.match(override, /Fast mode: on \(requested tier: priority\)/);
  assert.match(override, /REQUEST_TIER=priority\b/);
  assert.match(
    run("/rewind 3\nafter rewind\n", resume),
    /REQUEST_TIER=default\b/,
  );
  const rewound = run(
    "/rewind 2\n/fast status\nafter earlier rewind\n",
    resume,
  );
  assert.match(rewound, /Last effective tier: fast\./);
  assert.match(rewound, /REQUEST_TIER=fast\b/);
  const fresh = run("/new\n/fast status\nfresh\n", resume);
  assert.match(fresh, /Fast mode: off \(requested tier: flex\)\.\n/);
  assert.doesNotMatch(fresh, /Last effective tier/);
  assert.match(fresh, /REQUEST_TIER=flex\b/);
  assert.match(
    run("/fast\nhello\n", ["--service-tier=priority"]),
    /REQUEST_TIER=default\b/,
  );

  const existingJournals = new Set(journals());
  const ultrafast = run("/fast ultra\n/fast status\nhello\n");
  assert.match(ultrafast, /Fast mode: on \(requested tier: ultrafast\)\.\n/);
  assert.match(ultrafast, /REQUEST_TIER=ultrafast\b/);
  const [ultrafastJournal] = journals().filter(
    (file) => !existingJournals.has(file),
  );
  assert.ok(ultrafastJournal);
  const resumeUltrafast = ["--resume", ultrafastJournal];
  const resumed = run("/fast status\nagain\n", resumeUltrafast);
  assert.match(
    resumed,
    /Fast mode: on \(requested tier: ultrafast\)\. Last effective tier: priority\./,
  );
  assert.match(resumed, /REQUEST_TIER=ultrafast\b/);
  assert.match(
    run("/fast on\nhello\n", resumeUltrafast),
    /REQUEST_TIER=fast\b/,
  );
  assert.match(
    run("/fast\nhello\n", ["--service-tier=ultrafast"]),
    /REQUEST_TIER=default\b/,
  );
  assert.match(
    run("hello\n", ["--service-tier=ultrafast"]),
    /REQUEST_TIER=ultrafast\b/,
  );
});

test("resume ignores a legacy fallback window and waits for gateway capacity", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-startup-specs-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const saved = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "org/start:full",
    permission: "read-write",
    sessionsDir,
  });
  saved.appendContextSettings(
    {
      id: "org/start:full",
      apiKey: "k",
      baseUrl: "https://gateway.test/v1",
      contextWindowTokens: 200_000,
    },
    "fallback",
  );
  const script = `
    import { main } from ${JSON.stringify(cliUrl)};
    globalThis.fetch = async (_url, init) => {
      if (init?.method !== "POST") {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return Response.json({ id: "org/start:full", context_length: 96000, max_output_tokens: 2048 });
      }
      const request = JSON.parse(String(init.body));
      console.log("FIRST_THRESHOLD=" + request.context_management?.[0]?.compact_threshold);
      const event = { type: "response.completed", response: { status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
        usage: { input_tokens: 10, output_tokens: 2 } } };
      return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n");
    };
    await main(["--resume", ${JSON.stringify(saved.header.id)}, "--connect", ${JSON.stringify(tmpDir)}, "--sessions-dir", ${JSON.stringify(sessionsDir)},
      "--model", "org/start:full", "--base-url", "https://gateway.test/v1", "--model-transport=http", "--api-key", "k", "-p", "hello"]);
    await new Promise((resolve) => setTimeout(resolve, 60));
  `;
  try {
    const run = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      { cwd: workspace, encoding: "utf8", timeout: 5000 },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /FIRST_THRESHOLD=undefined/);
    const session = SessionStore.open(
      SessionStore.list(sessionsDir)[0]!.filePath,
      { sessionsDir },
    );
    assert.equal(session.getCurrentModelId(), "org/start:full");
    assert.equal(session.getCurrentModelSettings()?.contextWindowTokens, 96000);
    assert.equal(session.getCurrentModelSettings()?.source, "gateway");
    rmSync(session.header.tempDir, { recursive: true, force: true });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("bare --resume selects history at startup and uses the saved session settings", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-resume-picker-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "saved-model",
    permission: "read-only",
    sessionsDir,
    writer: true,
  });
  try {
    session.rename("修复登录超时");
    session.close();
    const script = `
      import { main } from ${JSON.stringify(cliUrl)};
      globalThis.fetch = async () => {
        const event = { type: "response.completed", response: {
          status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
          usage: { input_tokens: 1, output_tokens: 1 },
        } };
        return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      };
      await main(["--resume", "--sessions-dir", ${JSON.stringify(sessionsDir)}, "--model-transport=http", "--api-key", "key", "-p", "continue"]);
    `;
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        input: "1\n",
        encoding: "utf8",
        timeout: 5_000,
        env: { ...process.env, AXIOM_BRIDGE_DIR: path.join(tmpDir, "bridge") },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Saved sessions 1-1 of 1/);
    assert.ok(
      result.stdout.includes(`1. 「修复登录超时」 | ${session.header.id}`),
    );
    assert.deepEqual(
      SessionStore.open(session.filePath, { sessionsDir }).getRewindPoints(),
      [{ number: 1, preview: "continue" }],
    );
    assert.equal(SessionStore.list(sessionsDir).length, 1);
  } finally {
    session.close();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("interactive resume prints saved user and assistant messages before the prompt", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-resume-history-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
    writer: true,
  });
  try {
    session.appendItems(
      [{ role: "developer", content: "hidden developer instructions" }],
      "internal",
    );
    session.appendItems(
      [{ role: "user", content: "A full question\nwith a second line" }],
      "user_prompt",
    );
    session.appendItems([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "A complete answer" }],
      },
    ]);
    session.rename("登录超时排查");
    session.close();
    const script = `
      import { main } from ${JSON.stringify(cliUrl)};
      globalThis.fetch = async () => Response.json({ id: "test-model" });
      await main(["--resume", process.env.RESUME_ID, "--sessions-dir", ${JSON.stringify(sessionsDir)},
        "--connect", ${JSON.stringify(tmpDir)}, "--model", "test-model", "--api-key", "key"]);
    `;
    for (const resume of [session.header.id, session.filePath]) {
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script],
        {
          cwd: workspace,
          input: "/exit\n",
          encoding: "utf8",
          timeout: 5_000,
          env: { ...process.env, RESUME_ID: resume },
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const visible = stripTerminalSequences(result.stdout);
      assert.ok(
        visible.includes(`Session: 「登录超时排查」 | ${session.filePath}`),
      );
      assert.match(visible, /Restored conversation \(2 messages\):/);
      assert.match(
        visible,
        /❯ You · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d:\n  A full question\n  with a second line/,
      );
      assert.match(
        visible,
        /✦ Axiom · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d:\n  A complete answer/,
      );
      assert.ok(
        result.stdout.indexOf("A complete answer") <
          result.stdout.indexOf("axiom>"),
      );
      assert.doesNotMatch(result.stdout, /hidden developer instructions/);
    }
  } finally {
    session.close();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("Docker forwards both the Worktree picker and an explicit base to the guest", () => {
  for (const [worktreeOptions, expected] of [
    [["--worktree"], "--worktree"],
    [["-w", "main"], "--worktree=main"],
    [["--worktree=__choose__"], "--worktree=__choose__"],
  ] as const) {
    const { tokens, chooseResume, chooseWorktree } = parseCliArgs([
      "--docker",
      "--bridge-headless",
      ...worktreeOptions,
    ]);
    assert.deepEqual(dockerGuestArgs(tokens, chooseResume, chooseWorktree), [
      "--bridge-headless",
      expected,
    ]);
  }
});

test("--resume restores interrupted Setup and Exit across terminal and headless Bridge processes", (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "axiom-wt-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const sessionsDir = path.join(root, "sessions");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  const base = git("rev-parse", "main");
  const terminal = new URL(
    "../src/terminal/interactive_input.ts",
    import.meta.url,
  ).href;
  const bridge = new URL("../src/app/bridge_host.ts", import.meta.url).href;
  const run = (phase: string, ...args: string[]) => {
    const script = `
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { WorktreeFlow } from "@axiom/harness";
      import { main } from ${JSON.stringify(cliUrl)};
      import { InteractiveTerminal } from ${JSON.stringify(terminal)};
      import { BridgeHost } from ${JSON.stringify(bridge)};
      const phase = ${JSON.stringify(phase)};
      const questions = [];
      const interrupt = async () => {
        const stopped = once(process, "SIGINT", { signal: AbortSignal.timeout(3000) });
        const keepAlive = setTimeout(() => {}, 3100);
        process.kill(process.pid, "SIGINT");
        await stopped;
        clearTimeout(keepAlive);
      };
      if (phase === "header") WorktreeFlow.prototype.start = () => process.exit(0);
      if (phase === "bridge") {
        const ask = BridgeHost.prototype.arbitrateUserInput;
        BridgeHost.prototype.arbitrateUserInput = async function (...args) {
          const pending = ask.apply(this, args);
          const snapshot = this.getSnapshot();
          const question = snapshot.interactions.find(item => item.status === "pending");
          questions.push(question.questions[0].id);
          assert.equal(snapshot.docket.stage, "Exit");
          await interrupt();
          return pending;
        };
      } else {
        Object.defineProperty(process.stdin, "isTTY", { value: true });
        Object.defineProperty(process.stdout, "isTTY", { value: true });
      }
      let reads = 0;
      InteractiveTerminal.prototype.read = async function () {
        if (phase === "deliver" && reads++ === 0) return "/worktree discard";
        return "/exit";
      };
      InteractiveTerminal.prototype.requestUserInput = async ([question]) => {
        questions.push(question.id);
        if (phase === "deliver") {
          await interrupt();
          return { status: "cancelled", reason: "Interrupted" };
        }
        return { status: "answered", answers: [{ id: question.id, selected: ["keep"] }] };
      };
      await main(${JSON.stringify(["--sessions-dir", sessionsDir, "--model", "test", "--model-transport=http", "--api-key", "key", ...args])});
      assert.deepEqual(questions, phase === "work" || phase === "entry" ? [] : ["discard_worktree"]);
    `;
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, AXIOM_BRIDGE_DIR: path.join(root, "b") },
      },
    );
    assert.equal(
      result.status,
      0,
      `${phase} ${result.error ?? ""} ${result.stderr} ${result.stdout}`,
    );
  };
  run("header", "--connect", repo, "--worktree=main");
  const file = path.join(
    sessionsDir,
    readdirSync(sessionsDir).find((name) => name.endsWith(".jsonl"))!,
  );
  const saved = () =>
    SessionStore.open(file, { sessionsDir, repair: false, restoreTemp: false });
  const initial = saved();
  t.after(() =>
    rmSync(initial.header.tempDir, { recursive: true, force: true }),
  );
  assert.equal(initial.header.initialWorktreeBase, "main");
  assert.equal(activeWorktree(initial), undefined);
  run("entry", "--resume", file);
  const work = activeWorktree(saved())!;
  assert.equal(work.state, "work");
  assert.equal(work.data.branch, "");
  assert.equal(git("branch", "--list", "worktree/*"), "");
  writeFileSync(
    path.join(String(work.data.checkout), "isolated.txt"),
    "pending change\n",
  );
  run("deliver", "--resume", file);
  const review = activeWorktree(saved())!;
  assert.equal(review.state, "confirm_discard");
  run("bridge", "--bridge-headless", "--resume", file);
  assert.deepEqual(activeWorktree(saved()), review);
  run("revise", "--resume", file);
  run("work", "--resume", file);
  const revised = activeWorktree(saved())!;
  assert.equal(revised.state, "work");
  assert.equal(revised.data.checkout, work.data.checkout);
  assert.equal(git("rev-parse", "main"), base);
  assert.equal(git("status", "--porcelain"), "");
});

test("worktree enters detached immediately without picker and resumes exit decisions cleanly", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-tui-worktree-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const sessionsDir = path.join(root, "sessions");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  git("branch", "target");
  const base = git("rev-parse", "HEAD");
  const terminalUrl = new URL(
    "../src/terminal/interactive_input.ts",
    import.meta.url,
  ).href;
  const script = `
    import assert from "node:assert/strict";
    import { readdirSync, writeFileSync } from "node:fs";
    import path from "node:path";
    import { activeWorktree, SessionStore } from "@axiom/harness";
    import { main } from ${JSON.stringify(cliUrl)};
    import { InteractiveTerminal } from ${JSON.stringify(terminalUrl)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    const repo = ${JSON.stringify(repo)};
    const sessionsDir = ${JSON.stringify(sessionsDir)};
    function active() {
      const file = readdirSync(sessionsDir).find((name) => name.endsWith(".jsonl"));
      const saved = SessionStore.open(path.join(sessionsDir, file), { sessionsDir, repair: false, restoreTemp: false });
      return activeWorktree(saved);
    }
    const commands = [
      "/status", "/worktree", "/status", "/plan",
      "/worktree discard", "/status", "/plan", "/worktree resume", "/status", "/exit",
    ];
    let reads = 0;
    InteractiveTerminal.prototype.read = async function () {
      const status = this.options.status(false);
      assert.doesNotMatch(status, /\\bPWD\\b|Worktree ·|· isolated/);
      if (reads === 0 || reads === 8)
        assert.equal(this.options.graphPanel.loadChanges, undefined);
      if (reads === 2 || reads === 5) {
        const flow = active();
        assert.ok(!status.includes(flow.data.checkout));
        assert.equal(flow.state, reads === 2 ? "work" : "confirm_discard");
        assert.equal(flow.data.branch, "");
        if (reads === 2)
          writeFileSync(path.join(flow.data.checkout, "deliverable.txt"), "from worktree\\n");
        const changes = await this.options.graphPanel.loadChanges();
        assert.equal(changes.files.length, 1);
        assert.match(changes.summary.join(""), /Workspace vs base/);
        assert.equal(changes.files[0].label, "deliverable.txt");
        assert.match((await changes.fileDiff(0)).join("\\n"), /\\+from worktree/);
      }
      if (reads === 8) assert.equal(active(), undefined);
      return commands[reads++];
    };
    const choices = [];
    InteractiveTerminal.prototype.requestUserInput = async ([question]) => {
      choices.push(question.id);
      if (choices.length === 1)
        return { status: "cancelled", reason: "Cancelled by user." };
      return { status: "answered", answers: [{ id: question.id, selected: ["discard"] }] };
    };
    await main(["--connect", repo, "--sessions-dir", sessionsDir, "--model", "test", "--model-transport=http", "--api-key", "key"]);
    assert.deepEqual(choices, ["discard_worktree", "discard_worktree"]);
  `;
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      cwd: workspace,
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, AXIOM_TEMP_PARENT_DIR: root },
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const output = stripTerminalSequences(result.stdout);
  assert.match(output, /Worktree · main/);
  assert.match(output, /Worktree · Review deletion · main/);
  const reports = Array.from(
    output.matchAll(/^PWD: (.+)\nWorktree state: (.+)$/gm),
    ([, cwd, state]) => ({ cwd, state }),
  );
  const checkout = reports[1]?.cwd;
  assert.ok(checkout && path.isAbsolute(checkout));
  assert.equal(path.basename(checkout), "checkout");
  assert.equal(reports.length, 4);
  assert.deepEqual(reports[0], { cwd: realpathSync(repo), state: "Inactive" });
  assert.equal(reports[1]?.cwd, checkout);
  assert.match(reports[1]!.state, /^Work · main/);
  assert.equal(reports[2]?.cwd, checkout);
  assert.match(reports[2]!.state, /^Exit · Review deletion · main/);
  assert.deepEqual(reports[3], { cwd: realpathSync(repo), state: "Inactive" });
  assert.doesNotMatch(output, /· Docket ·|Work in the selected checkout/);
  assert.equal(git("branch", "--list", "worktree/*"), "");
  assert.equal(git("rev-parse", "main"), base);
});

test("the TUI replays Markdown and tool activity in the original conversation order", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-tui-resume-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, "fixture.txt"), "fixture text\n");
  const terminalUrl = new URL(
    "../src/terminal/interactive_input.ts",
    import.meta.url,
  ).href;
  const args = [
    "--connect",
    root,
    "--sessions-dir",
    path.join(root, "sessions"),
    "--model",
    "test",
    "--model-transport=http",
    "--api-key",
    "key",
  ];
  const run = (resumeFile?: string) => {
    const resume = resumeFile !== undefined;
    const script = `
      import { setImmediate } from "node:timers/promises";
      import { main } from ${JSON.stringify(cliUrl)};
      import { InteractiveTerminal, LiveOutput } from ${JSON.stringify(terminalUrl)};
      Object.defineProperty(process.stdin, "isTTY", { value: true });
      Object.defineProperty(process.stdout, "isTTY", { value: true });
      let output;
      const write = LiveOutput.prototype.write;
      LiveOutput.prototype.write = function (text) {
        output = this;
        this.attach(() => {});
        return write.call(this, text);
      };
      let reads = 0;
      InteractiveTerminal.prototype.read = async () => {
        if (!${resume} && reads++ === 0) return "Read the fixture";
        while (!output?.render(64).some((line) => line.includes("Final answer"))) await setImmediate();
        console.log("TRANSCRIPT=" + JSON.stringify(output.render(64)));
        return "/exit";
      };
      let turns = 0;
      const text = (value) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: value }] });
      const read = (id, file) => ({ type: "function_call", name: "read", call_id: id, arguments: JSON.stringify({ files: [{ path: file }] }) });
      globalThis.fetch = async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ id: "test" });
        if (${resume}) throw new Error("Resume should display history without requesting the model");
        const output = turns++ === 0 ? [
          { type: "reasoning", content: [{ type: "reasoning_text", text: "Inspect the file" }] },
          text("**Checking** the "), text("[fixture.txt](" + ${JSON.stringify(root)} + "/fixture.txt:1)"),
          read("read-fixture", "fixture.txt"), read("read-missing", "missing.txt"),
        ] : [text("Final answer\\n\\n| Result | State |\\n| --- | --- |\\n| 检查 | OK |")];
        const completed = { type: "response.completed", response: { status: "completed", output } };
        const frames = turns === 1 ? [completed] : [{ type: "response.output_text.delta", delta: "Final " }, completed];
        return new Response(frames.map((frame) => "data: " + JSON.stringify(frame) + "\\n\\n").join(""));
      };
      await main(${JSON.stringify(resume ? [...args, "--resume", resumeFile] : args)});
    `;
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        encoding: "utf8",
        timeout: 5_000,
        env: { ...process.env, AXIOM_TEMP_PARENT_DIR: root },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const snapshot = /^TRANSCRIPT=(.+)$/m.exec(result.stdout);
    assert.ok(snapshot, result.stdout);
    const lines = JSON.parse(snapshot[1]!) as string[];
    if (resume)
      assert.match(
        stripTerminalSequences(lines.shift()!),
        /^Restored conversation/,
      );
    return lines
      .join("\n")
      .replace(/ · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?=:)/g, "")
      .trimEnd();
  };

  const live = run();
  const sessionFile = readdirSync(path.join(root, "sessions")).find((file) =>
    file.endsWith(".jsonl"),
  );
  assert.ok(sessionFile);
  const visible = stripTerminalSequences(live);
  assert.match(
    visible,
    /Thinking:\n  Inspect the file[\s\S]*Checking the fixture\.txt:1\n  ╶> read fixture\.txt/,
  );
  assert.match(visible, /<╴ read fixture\.txt \[ok,/);
  assert.match(visible, /<╴ read missing\.txt \[err,/);
  assert.match(visible, /Final answer\n\n  ┌/);
  assert.equal(run(sessionFile), live);
});

test("resuming by ID adopts the session's permission and directories, and an explicit permission changes it", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-resume-settings-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const session = SessionStore.create({
    connectedDirs: [tmpDir],
    modelId: "test-model",
    permission: "read-only",
    sessionsDir,
  });
  const originalFetch = globalThis.fetch;
  let requests = 0;
  const event = {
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
      usage: { input_tokens: 10, output_tokens: 2 },
    },
  };
  globalThis.fetch = (async (url) => {
    if (String(url).endsWith("/responses/input_tokens"))
      return Response.json({ input_tokens: 10 });
    if (!String(url).endsWith("/responses"))
      return new Response("{}", { status: 404 });
    requests++;
    return new Response(
      `event: response.completed\ndata: ${JSON.stringify(event)}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } },
    );
  }) as typeof fetch;
  try {
    // Neither --permission nor --connect: the current directory differs from the session's, and the default permission is read-write.
    await main([
      "--resume",
      session.header.id,
      "--sessions-dir",
      sessionsDir,
      "--model-transport=http",
      "--api-key",
      "key",
      "-p",
      "continue",
    ]);
    assert.equal(requests, 1);
    const permissionOf = () =>
      SessionStore.list(sessionsDir).find(
        (item) => item.id === session.header.id,
      )?.permission;
    assert.equal(permissionOf(), "read-only");
    for (const permission of ["read-write", "bypass-permissions"]) {
      await main([
        "--resume",
        session.header.id,
        "--sessions-dir",
        sessionsDir,
        "--model-transport=http",
        `--permission=${permission}`,
        "--api-key=key",
        "-p",
        "again",
      ]);
      assert.equal(permissionOf(), permission);
    }
    assert.equal(requests, 3);
    // Passing a different --connect directory on resume still adopts the session's saved directories.
    const otherDir = mkdtempSync(path.join(os.tmpdir(), "axiom-resume-other-"));
    try {
      await main([
        "--resume",
        session.header.id,
        "--sessions-dir",
        sessionsDir,
        "--connect",
        otherDir,
        "--model-transport=http",
        "--api-key=key",
        "-p",
        "still saved dir",
      ]);
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
    assert.equal(requests, 4);
    assert.deepEqual(
      SessionStore.open(session.filePath, {
        sessionsDir,
        repair: false,
        restoreTemp: false,
      }).header.connectedDirs,
      [realpathSync(tmpDir)],
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
