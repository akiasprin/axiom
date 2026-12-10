import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  ToolRegistry,
  type ResponseItem,
  type ToolCall,
  type ToolResult,
} from "@axiom/core";
import { WebAccess } from "@axiom/harness/tools";
import { createPlanningConfiguration } from "../src/app/planning.ts";
import { runOnePrompt } from "../src/app/run_prompt.ts";
import {
  Agent,
  SessionStore,
  createSketchGraphTools,
  readSketchGraph,
  renderSketchDiagram,
  sketchReviewNeeded,
} from "@axiom/harness";
import { attachConsoleSubscriber } from "../src/terminal/console_subscriber.ts";
import {
  parseEntryFileLink,
  readLinkedFile,
} from "../../bridge/src/entry_file.ts";

const model = {
  id: "test",
  baseUrl: "https://example.test/v1",
  apiKey: "test",
};
const outcome = {
  id: "fast_preview",
  kind: "outcome",
  title: "Fast preview",
  detail: "Preview updates while editing.",
  status: "tentative",
  priority: 1,
};
const offline = {
  id: "offline",
  kind: "constraint",
  title: "Offline access",
  detail: "Works on a disconnected laptop.",
  status: "confirmed",
};
const questions = [
  {
    id: "storage",
    header: "Storage",
    question: "Where should drafts live?",
    options: [
      {
        id: "local",
        label: "On this device",
        description: "Save to local disk.",
      },
      {
        id: "remote",
        label: "In the cloud",
        description: "Save to a remote service.",
      },
    ],
  },
];

function createSession(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-sketch-graph-"));
  const sessionsDir = path.join(root, "sessions");
  mkdirSync(sessionsDir);
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: model.id,
    permission: "read-write",
    sessionsDir,
  });
  t.after(() => {
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  return { session, sessionsDir };
}

function startCall(session: SessionStore, name: string, args: unknown) {
  const call: ToolCall = {
    id: `call-${session.getItems().length + 1}`,
    name,
    argumentsJson: JSON.stringify(args),
  };
  const turn = session.beginModelTurn(model, 1, undefined, true);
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
        name,
        call_id: call.id,
        arguments: call.argumentsJson,
      },
    ],
    toolCalls: [call],
  });
  session.startToolCall(turn.request.id, call.id);
  return {
    call,
    finish(result: ToolResult) {
      session.saveToolResult(turn.request.id, call.id, result);
      session.projectToolResult(turn.request.id, call.id);
      session.closeModelTurn(turn.request.id);
    },
  };
}

function context(session: SessionStore) {
  return {
    connectedDirs: session.connectedDirs,
    tempDir: session.header.tempDir,
    turn: 1,
  };
}

async function update(session: SessionStore, args: unknown) {
  const { call, finish } = startCall(session, "update_sketch", args);
  const registry = new ToolRegistry().withTools(
    createSketchGraphTools(session),
  );
  const { result } = await registry.execute(call.name, call.argumentsJson, {
    ...context(session),
    callId: call.id,
  });
  finish(result);
  return result;
}

async function inspect(session: SessionStore) {
  const registry = new ToolRegistry().withTools(
    createSketchGraphTools(session),
  );
  const { result } = await registry.execute(
    "read_sketch",
    "{}",
    context(session),
  );
  assert.equal(result.isError, undefined, String(result.content));
  assert.equal(result.truncated, false);
  return JSON.parse(String(result.content));
}

function answer(session: SessionStore, result: unknown, asked = questions) {
  startCall(session, "request_user_input", { questions: asked }).finish({
    content: JSON.stringify(result),
  });
}

function assertSuccess(result: ToolResult) {
  assert.equal(result.isError, undefined, String(result.content));
  assert.equal(result.truncated, false);
}

test("Sketch replays cross-links, source evidence and acknowledgements after reopen and rewind", async (t) => {
  const { session, sessionsDir } = createSession(t);
  assert.equal(readSketchGraph(session).revision, 0);
  assert.equal(sketchReviewNeeded(session), false);
  session.appendItems(
    [{ role: "user", content: "I want fast previews, even offline." }],
    "sketch_prompt",
  );
  session.appendItems(
    [{ role: "user", content: "Internal reminder" }],
    "internal",
  );
  session.appendItems(
    [{ role: "user", content: "Scheduled reminder" }],
    "user_prompt",
    undefined,
    {
      id: "run",
      scheduleId: "schedule",
      scheduledAt: "2026-05-01T12:00:00.000Z",
    },
  );
  const firstSource = {
    item: 1,
    kind: "message",
    text: "I want fast previews, even offline.",
  };
  assert.deepEqual((await inspect(session)).pendingSource, firstSource);
  assert.equal(sketchReviewNeeded(session), true);

  const originalLink = { from: "offline", to: "fast_preview", kind: "affects" };
  const result = await update(session, {
    summary: "Set the initial outcome and constraint.",
    nodes: [outcome, offline],
    links: [{ ...originalLink, reason: "Preview must run on the device." }],
  });
  assertSuccess(result);
  assert.deepEqual(JSON.parse(String(result.content)).source, firstSource);
  assert.equal(sketchReviewNeeded(session), false);
  assert.deepEqual(readSketchGraph(session).changes, {
    addedNodes: ["fast_preview", "offline"],
    updatedNodes: [],
    linksChanged: 1,
  });

  answer(session, {
    status: "answered",
    answers: [{ id: "storage", selected: ["local"] }],
  });
  const picked = {
    item: session.getItems().length,
    kind: "choice",
    text: "Where should drafts live? → On this device",
  };
  assert.deepEqual((await inspect(session)).pendingSource, picked);
  const draft = {
    id: "local_drafts",
    kind: "decision",
    title: "Store drafts locally",
    detail: "No network needed.",
    status: "confirmed",
  };
  const links = [
    {
      from: "local_drafts",
      to: "offline",
      kind: "supports",
      reason: "Local writes work offline.",
    },
    {
      from: "fast_preview",
      to: "local_drafts",
      kind: "depends_on",
      reason: "Render from the locally cached draft.",
    },
    {
      from: "offline",
      to: "fast_preview",
      kind: "supports",
      reason: "No request round trip.",
    },
  ];
  assertSuccess(
    await update(session, {
      summary: "Use local draft storage and confirm fast previews.",
      nodes: [{ ...outcome, status: "confirmed" }, draft, offline],
      links,
      remove_links: [originalLink],
    }),
  );
  const pickedGraph = readSketchGraph(session);
  assert.deepEqual(pickedGraph.changes, {
    addedNodes: ["local_drafts"],
    updatedNodes: ["fast_preview"],
    linksChanged: 4,
  });
  assert.deepEqual(
    pickedGraph.nodes.map((node) => node.sources),
    [[picked, firstSource], [firstSource], [picked]],
  );
  assert.deepEqual(pickedGraph.links, links);

  session.appendItems(
    [{ role: "user", content: "That works for me." }],
    "sketch_prompt",
  );
  const latest = {
    item: session.getItems().length,
    kind: "message",
    text: "That works for me.",
  };
  answer(session, { status: "cancelled", reason: "Dismissed" });
  answer(session, {
    status: "answered",
    answers: [{ id: "storage", selected: ["never_offered"] }],
  });
  assert.deepEqual((await inspect(session)).pendingSource, latest);
  assertSuccess(
    await update(session, { summary: "Confirmed without graph changes." }),
  );
  const confirmed = readSketchGraph(session);
  assert.deepEqual(confirmed.reviewed, latest);
  assert.deepEqual(confirmed.changes, {
    addedNodes: [],
    updatedNodes: [],
    linksChanged: 0,
  });
  assert.deepEqual(confirmed.nodes, pickedGraph.nodes);
  assert.equal((await inspect(session)).pendingSource, null);

  const reopened = SessionStore.open(session.filePath, { sessionsDir });
  assert.deepEqual(readSketchGraph(reopened), confirmed);
  reopened.close();
  session.rewindToUserMessage(3);
  assert.deepEqual(readSketchGraph(session), pickedGraph);
  assert.equal(sketchReviewNeeded(session), false);
  session.appendItems(
    [{ role: "user", content: "I changed my mind." }],
    "sketch_prompt",
  );
  assert.equal(
    (await inspect(session)).pendingSource.text,
    "I changed my mind.",
  );
});

test("Sketch preserves older pending answers across restart and checks the oldest source ID", async (t) => {
  const { session, sessionsDir } = createSession(t);
  session.appendItems(
    [{ role: "user", content: "Legacy Sketch answer" }],
    "user_prompt",
  );
  const legacy = { summary: "Existing journal revision", nodes: [outcome] };
  startCall(session, "update_sketch", legacy).finish({
    content: JSON.stringify({
      version: 1,
      patch: legacy,
      source: { item: 1, kind: "message", text: "Legacy Sketch answer" },
    }),
  });
  assert.equal(readSketchGraph(session).revision, 1);
  session.appendItems(
    [{ role: "user", content: "First pending answer" }],
    "sketch_prompt",
  );
  const first = (await inspect(session)).pendingSource;
  session.appendItems(
    [{ role: "user", content: "Ordinary prompt" }],
    "user_prompt",
  );
  session.appendItems(
    [{ role: "user", content: "Second pending answer" }],
    "sketch_prompt",
  );
  const secondItem = session.getItems().length;
  const reopened = SessionStore.open(session.filePath, { sessionsDir });
  t.after(() => reopened.close());
  assert.equal((await inspect(reopened)).pendingCount, 2);
  assert.deepEqual((await inspect(reopened)).pendingSource, first);
  assert.match(
    String((await update(reopened, { summary: "Missing source" })).content),
    /oldest pending answer/,
  );
  assert.match(
    String(
      (
        await update(reopened, {
          summary: "Wrong source",
          source_item: secondItem,
        })
      ).content,
    ),
    /oldest pending answer/,
  );
  assertSuccess(
    await update(reopened, {
      summary: "The first answer changed the goal.",
      source_item: first.item,
    }),
  );
  assert.equal(
    readSketchGraph(reopened).reviewed?.text,
    "First pending answer",
  );
  assert.equal(
    (await inspect(reopened)).pendingSource.text,
    "Second pending answer",
  );
  assertSuccess(
    await update(reopened, {
      summary: "The second answer confirmed the constraint.",
      source_item: secondItem,
    }),
  );
  assert.equal(sketchReviewNeeded(reopened), false);
  assert.equal(readSketchGraph(reopened).revision, 3);
});

function modelReplies(t: TestContext, replies: ResponseItem[][]) {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => {
    const output = replies.shift();
    if (!output)
      return new Response("Unexpected model request", { status: 400 });
    const events = [];
    for (const item of output) {
      if (
        "type" in item &&
        item.type === "message" &&
        item.role === "assistant"
      ) {
        for (const { text } of item.content as { text: string }[])
          events.push({ type: "response.output_text.delta", delta: text });
      }
    }
    events.push({
      type: "response.completed",
      response: { status: "completed", output },
    });
    return new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    );
  };
}

const modelText = (text: string): ResponseItem => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text }],
});
const modelCall = (
  call_id: string,
  name: string,
  args: unknown,
): ResponseItem => ({
  type: "function_call",
  call_id,
  name,
  arguments: JSON.stringify(args),
});

function toolOutput(session: SessionStore, callId: string): string {
  const item = session
    .getItems()
    .find(
      (item) =>
        "type" in item &&
        item.type === "function_call_output" &&
        item.call_id === callId,
    );
  return item && "type" in item ? String(item.output) : "";
}

function sketchAgent(session: SessionStore) {
  return new Agent({
    model,
    systemPrompt: "Test Sketch",
    connectedDirs: session.connectedDirs,
    tempDir: session.header.tempDir,
    planning: createPlanningConfiguration(session, true),
  });
}

test("Sketch hides premature text, gates writes and edits, and offers one choice at a time", async (t) => {
  const { session } = createSession(t);
  const agent = sketchAgent(session);
  const shown: string[] = [];
  const display = attachConsoleSubscriber(
    agent,
    (text) => shown.push(text),
    true,
  );
  t.after(() => display.unsubscribe());
  const draft = path.join(
    session.filePath.replace(/\.jsonl$/, ".docs"),
    "review.html",
  );
  const earlyEdit = {
    files: [
      {
        path: "review.html",
        edits: [{ old_text: "draft", new_text: "premature" }],
      },
    ],
  };
  const twoQuestions = [...questions, { ...questions[0], id: "backup" }];
  modelReplies(t, [
    [modelText("Premature open question?")],
    [
      modelText("Premature draft or question."),
      modelCall("early-write", "write", {
        path: "review.html",
        content: "premature",
      }),
      modelCall("early-edit", "edit", earlyEdit),
    ],
    [
      modelCall("review", "update_sketch", { summary: "Reviewed the answer" }),
      modelCall("multiple", "request_user_input", { questions: twoQuestions }),
    ],
    [modelCall("one-question", "request_user_input", { questions })],
    [
      modelCall("review-choice", "update_sketch", {
        summary: "Reviewed the choice",
        source_item: null,
        nodes: null,
        links: null,
        remove_links: null,
      }),
      modelCall("save", "write", { path: "review.html", content: "reviewed" }),
    ],
    [modelText("Reviewed choice and saved draft.")],
  ]);
  let asked = 0;
  const result = await agent.run("I want offline drafts", {
    planning: true,
    recovery: { session },
    requestUserInput: async (offered) => {
      asked++;
      assert.equal(existsSync(draft), false);
      assert.deepEqual(offered, questions);
      return {
        status: "answered",
        answers: [{ id: "storage", selected: ["local"] }],
      };
    },
  });
  assert.equal(result.stopReason, "final_answer");
  assert.equal(asked, 1);
  assert.equal(readFileSync(draft, "utf8"), "reviewed");
  assert.doesNotMatch(shown.join(""), /Premature/);
  assert.match(shown.join(""), /Reviewed choice and saved draft/);
  assert.match(toolOutput(session, "early-write"), /Call update_sketch/);
  assert.match(toolOutput(session, "early-edit"), /Call update_sketch/);
  assert.match(toolOutput(session, "multiple"), /exactly one question/);
  assert.equal(readSketchGraph(session).revision, 2);
  assert.doesNotMatch(
    JSON.stringify(session.getConversationHistory()),
    /Premature/,
  );
});

test("a new prompt dismisses an interrupted Sketch picker and keeps its pending answer", async (t) => {
  const { session, sessionsDir } = createSession(t);
  session.appendItems(
    [{ role: "user", content: "Keep drafts on this device" }],
    "sketch_prompt",
  );
  const { call } = startCall(session, "request_user_input", { questions });
  session.close();
  const reopened = SessionStore.open(session.filePath, { sessionsDir });
  t.after(() => reopened.close());
  assert.equal(reopened.getPendingUserInputCalls()[0]?.planning, true);
  modelReplies(t, [[modelText("Ordinary reply")]]);
  let asked = 0;
  const result = await runOnePrompt(
    sketchAgent(reopened),
    reopened,
    "A new ordinary request",
    new WebAccess(),
    undefined,
    undefined,
    () => {},
    undefined,
    async () => {
      asked++;
      return { status: "cancelled", reason: "Unexpected picker" };
    },
  );
  assert.equal(result.stopReason, "final_answer");
  assert.equal(asked, 0);
  assert.equal(reopened.getPendingUserInputCalls().length, 0);
  assert.equal(JSON.parse(toolOutput(reopened, call.id)).status, "cancelled");
  assert.equal(
    (await inspect(reopened)).pendingSource.text,
    "Keep drafts on this device",
  );
});

test("Sketch retry checks a restored picker against the journal before opening it", async (t) => {
  for (const reviewed of [false, true]) {
    await t.test(
      reviewed ? "reopens a valid picker" : "blocks an early picker",
      async (t) => {
        const { session, sessionsDir } = createSession(t);
        session.appendItems(
          [{ role: "user", content: "Keep drafts local" }],
          "sketch_prompt",
        );
        if (reviewed)
          assertSuccess(
            await update(session, { summary: "Reviewed storage requirement." }),
          );
        const { call } = startCall(session, "request_user_input", {
          questions,
        });
        session.close();
        const reopened = SessionStore.open(session.filePath, { sessionsDir });
        t.after(() => reopened.close());
        modelReplies(t, [
          [
            modelCall("review-after-retry", "update_sketch", {
              summary: "Reviewed after retry.",
            }),
          ],
          [modelText("Ready to continue.")],
        ]);
        let pickerOpened = false;
        const result = await sketchAgent(reopened).run(null, {
          recovery: { session: reopened, retry: true },
          requestUserInput: async () => {
            pickerOpened = true;
            return {
              status: "answered",
              answers: [{ id: "storage", selected: ["local"] }],
            };
          },
        });
        assert.equal(result.stopReason, "final_answer");
        assert.equal(pickerOpened, reviewed);
        const output = toolOutput(reopened, call.id);
        if (reviewed) assert.equal(JSON.parse(output).status, "answered");
        else assert.match(output, /Call update_sketch/);
      },
    );
  }
});

test("Sketch rejects invalid patches and skips failed or mismatched historical results", async (t) => {
  const { session, sessionsDir } = createSession(t);
  session.appendItems(
    [{ role: "user", content: "Keep it offline." }],
    "sketch_prompt",
  );
  const initial = { summary: "Capture the first outcome.", nodes: [outcome] };
  const ok = await update(session, initial);
  assertSuccess(ok);
  const graph = readSketchGraph(session);
  const source = graph.reviewed;
  session.appendItems(
    [{ role: "user", content: "Also require fast previews." }],
    "sketch_prompt",
  );
  const pending = (await inspect(session)).pendingSource;

  const dangling = {
    summary: "Add a dangling relationship.",
    nodes: [offline],
    links: [
      {
        from: "offline",
        to: "missing",
        kind: "supports",
        reason: "There is no target.",
      },
    ],
  };
  assert.match(
    String((await update(session, dangling)).content),
    /must connect existing nodes/,
  );
  assert.match(
    String(
      (
        await update(session, {
          summary: "duplicate",
          nodes: [offline, offline],
        })
      ).content,
    ),
    /Duplicate node ID/,
  );
  const edge = { from: "offline", to: "fast_preview", kind: "affects" };
  assert.match(
    String(
      (
        await update(session, {
          summary: "conflicting edge operations",
          nodes: [offline],
          links: [{ ...edge, reason: "duplicate" }],
          remove_links: [edge],
        })
      ).content,
    ),
    /Duplicate link identity/,
  );
  assert.match(
    String(
      (
        await update(session, {
          summary: "Too much UTF-8 text for a single patch.",
          nodes: Array.from({ length: 12 }, (_, index) => ({
            ...outcome,
            id: `node${index}`,
            detail: "界".repeat(420),
          })),
        })
      ).content,
    ),
    /10000 UTF-8 bytes/,
  );

  const second = { summary: "Capture the constraint.", nodes: [offline] };
  const saved = JSON.parse(String(ok.content));
  const receipt = {
    ...saved,
    patch: second,
    source: pending,
  };
  const writeResult = (
    patch: unknown,
    output: unknown,
    flags?: Pick<ToolResult, "isError" | "truncated">,
    name = "update_sketch",
  ) =>
    startCall(session, name, patch).finish({
      content: JSON.stringify(output),
      ...flags,
    });
  writeResult(second, receipt, undefined, "read_sketch");
  writeResult(second, receipt, { isError: true });
  writeResult(second, receipt, { truncated: true });
  writeResult(second, { ...receipt, version: 17 });
  writeResult(second, { ...receipt, source });
  writeResult(initial, receipt);
  writeResult(dangling, { ...receipt, patch: dangling });
  session.appendItems([
    {
      type: "function_call_output",
      call_id: "unmatched",
      output: JSON.stringify(receipt),
    },
  ]);
  assert.deepEqual(readSketchGraph(session), graph);
  assert.equal(sketchReviewNeeded(session), true);

  assertSuccess(await update(session, second));
  const expected = readSketchGraph(session);
  assert.equal(expected.revision, 2);
  assert.deepEqual(expected.reviewed, pending);
  const reopened = SessionStore.open(session.filePath, { sessionsDir });
  assert.deepEqual(readSketchGraph(reopened), expected);
  reopened.close();
});

test("Sketch document results show the path a reply links to", async (t) => {
  // A canonical root, so the documents folder has one spelling on every platform.
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-sketch-links-")),
  );
  const sessionsDir = path.join(root, "sessions");
  mkdirSync(sessionsDir);
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: model.id,
    permission: "read-write",
    sessionsDir,
  });
  t.after(() => {
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const registry = new ToolRegistry().withTools(
    createPlanningConfiguration(session, false).tools,
  );
  const docs = session.filePath.replace(/\.jsonl$/, ".docs");
  const scratch = path.join(session.header.tempDir, "draft.md");
  for (const [target, file] of [
    ["plan.md", path.join(docs, "plan.md")],
    [scratch, scratch],
  ] as const) {
    const content = `# ${path.basename(file)}`;
    const { result } = await registry.execute(
      "write",
      JSON.stringify({ path: target, content }),
      context(session),
    );
    const shown = /^Wrote .+ to (.+) \| revision=/.exec(
      String(result.content),
    )?.[1];
    assert.equal(shown, file, String(result.content));
    // A reply that links the shown path opens the file just written.
    const text = `[${path.basename(file)}](${shown})`;
    const linked = await readLinkedFile(
      session,
      { id: "reply", kind: "agent", ts: new Date().toISOString(), text },
      parseEntryFileLink(shown)!.filePath,
      false,
    );
    assert.equal(linked?.buffer.toString(), content);
  }
});

test("Sketch export preserves all relationships and escapes diagram and Markdown syntax", async (t) => {
  const { session } = createSession(t);
  const text =
    "Use <b>evidence</b> and [links](https://example.test)\n```\n%%{init}%%";
  session.appendItems([{ role: "user", content: text }], "sketch_prompt");
  assertSuccess(
    await update(session, {
      summary: text,
      nodes: [{ ...outcome, title: 'end"] & <b>\n```', detail: text }, offline],
      links: [
        { from: "offline", to: "fast_preview", kind: "supports", reason: text },
        {
          from: "offline",
          to: "fast_preview",
          kind: "conflicts_with",
          reason: "Offline work adds a caching dependency.",
        },
        {
          from: "fast_preview",
          to: "offline",
          kind: "affects",
          reason: "Preview scope changes storage needs.",
        },
      ],
    }),
  );
  const diagram = renderSketchDiagram(readSketchGraph(session));
  assert.match(diagram, /^# Sketch decision graph\n/);
  assert.deepEqual(diagram.match(/^```.*$/gm), ["```mermaid", "```"]);
  assert.match(diagram, /n1\["end#34;#93; #38; #60;b#62; #96;#96;#96;"\]/);
  assert.match(diagram, /n2 -->\|supports\| n1/);
  assert.match(diagram, /n2 -->\|conflicts with\| n1/);
  assert.match(diagram, /n1 -->\|affects\| n2/);
  assert.match(diagram, /## Nodes and evidence/);
  assert.match(diagram, /User message \(item 1\) — Use &#60;b&#62;evidence/);
  assert.match(
    diagram,
    /## Relationships\n[\s\S]+Offline work adds a caching dependency\./,
  );
  assert.doesNotMatch(diagram, /<b>|\[links\]\(|%%\{|https:\/\//);
});

test("Sketch picker evidence keeps a bounded excerpt of each answer", async (t) => {
  const { session } = createSession(t);
  const asked = questions.concat([
    { ...questions[0]!, id: "location", question: "Which location?" },
  ]);
  answer(
    session,
    {
      status: "answered",
      answers: [
        {
          id: "storage",
          selected: [],
          customText: `Custom location ${"📚".repeat(980)}`,
        },
        { id: "location", selected: ["remote"] },
      ],
    },
    asked,
  );
  const pending = (await inspect(session)).pendingSource;
  assert.equal(pending.kind, "choice");
  assert.ok(pending.text.length <= 400);
  assert.ok(pending.text.isWellFormed());
  assert.match(
    pending.text,
    /Where should drafts live\? → Custom location .*…\nWhich location\? → In the cloud/,
  );
});

test("Sketch read keeps graph identities when full evidence exceeds the output budget", async (t) => {
  const { session } = createSession(t);
  session.appendItems(
    [{ role: "user", content: '"'.repeat(1000) }],
    "sketch_prompt",
  );
  const nodes = Array.from({ length: 48 }, (_, index) => ({
    ...outcome,
    id: `node${index}`,
    title: '"'.repeat(100),
    detail: "\\".repeat(420),
  }));
  for (let start = 0; start < nodes.length; start += 8) {
    assertSuccess(
      await update(session, {
        summary: "Record a batch of outcomes.",
        nodes: nodes.slice(start, start + 8),
      }),
    );
  }
  const link = { from: "node47", to: "node0", kind: "depends_on" };
  assertSuccess(
    await update(session, {
      summary: "Connect the last outcome to the first.",
      links: [{ ...link, reason: "The last outcome uses the first." }],
    }),
  );
  assert.match(
    String(
      (
        await update(session, {
          summary: "Add another node.",
          nodes: [offline],
        })
      ).content,
    ),
    /supports up to 48 nodes/,
  );
  const result = await inspect(session);
  assert.equal(result.abbreviated, true);
  assert.deepEqual(
    result.nodes.map((node: { id: string }) => node.id),
    nodes.map((node) => node.id),
  );
  assert.deepEqual(result.links, [link]);
  assert.equal(readSketchGraph(session).nodes[0]?.sources[0]?.text.length, 400);
});
