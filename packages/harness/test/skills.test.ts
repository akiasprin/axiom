import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Agent, loadBuiltinSkills, SessionStore } from "../src/index.ts";
import { contextSummaryPrompt } from "../src/prompts/context.ts";

const model = {
  id: "skills-test",
  baseUrl: "https://example.test/v1",
  apiKey: "test",
  contextWindowTokens: 20_000,
};
const designId = "builtin/frontend-design";
const releaseId = "builtin/release-notes";
const rubric = "references/visual-critique-rubric.md";
const designHeading = "# Frontend design";
const rubricHeading = "# Visual critique rubric";
const releaseHeading =
  "Summarize what changed for the intended audience in a specific release range.";
const templateHeading = "# Release note template";
const compaction = {
  type: "compaction",
  encrypted_content: "opaque-skills-response",
};
const answer = {
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: "Done." }],
};

function completed(...output: object[]) {
  const event = {
    type: "response.completed",
    response: {
      status: "completed",
      output,
      usage: { input_tokens: 30, output_tokens: 5 },
    },
  };
  return new Response(`data: ${JSON.stringify(event)}\n\n`);
}

function call(id: string, name: string, args: Record<string, string>) {
  return {
    type: "function_call",
    call_id: id,
    name,
    arguments: JSON.stringify(args),
  };
}

function skillAgent() {
  return new Agent({
    model: { ...model },
    systemPrompt: "Skill test permission",
    skills: loadBuiltinSkills(),
  });
}

function matchesOnce(text: string, marker: string) {
  assert.equal(
    text.split(marker).length - 1,
    1,
    `Expected one copy of ${marker}`,
  );
}

test("a matching task can load a workflow and its resource once per request", async (t) => {
  let turn = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/input_tokens"))
      return Response.json({ input_tokens: 60 });
    assert.ok(url.endsWith("/responses"));
    const body = JSON.parse(String(init.body));
    const input = JSON.stringify(body.input);
    turn++;
    if (turn === 1) {
      assert.match(JSON.stringify(body.tools), /builtin\/codebase-format/);
      assert.match(JSON.stringify(body.tools), /builtin\/frontend-design/);
      assert.match(JSON.stringify(body.tools), /builtin\/release-notes/);
      assert.doesNotMatch(
        JSON.stringify(body.tools),
        /builtin\/(?:claude-design|review-changes)|frontend_design_audit/,
      );
      assert.ok(body.context_management);
      assert.ok(
        !input.includes(designHeading) && !input.includes(releaseHeading),
      );
      return completed(call("design", "skill_load", { id: designId }));
    }
    assert.equal(body.context_management, undefined);
    matchesOnce(input, designHeading);
    assert.ok(!input.includes(releaseHeading));
    if (turn === 2) {
      assert.ok(!input.includes(rubricHeading));
      return completed(
        call("design-again", "skill_load", { id: designId }),
        call("rubric", "skill_read", { id: designId, path: rubric }),
        call("rubric-again", "skill_read", { id: designId, path: rubric }),
        call("outside", "skill_read", {
          id: designId,
          path: "../../session.jsonl",
        }),
      );
    }
    matchesOnce(input, rubricHeading);
    assert.match(
      input,
      /builtin\/frontend-design is already in Axiom skill context/,
    );
    assert.match(
      input,
      /visual-critique-rubric\.md from builtin\/frontend-design is already in Axiom skill context/,
    );
    assert.match(input, /Resource not found/);
    return completed(answer);
  });
  const result = await skillAgent().run("Design a dashboard for this project.");
  assert.equal(result.finalText, "Done.");
  assert.equal(turn, 3);
  assert.ok(!JSON.stringify(result.input).includes(designHeading));
  assert.ok(!JSON.stringify(result.input).includes(rubricHeading));
});

test("built-in skills and their references stay active through follow-ups and reopening until rewound", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-skill-follow-up-"));
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: model.id,
    permission: "read-only",
    sessionsDir: root,
  });
  t.after(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  let requests = 0;
  let previousFollowUp: { input: unknown[]; tools: unknown } | undefined;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/input_tokens"))
      return Response.json({ input_tokens: 60 });
    assert.ok(url.endsWith("/responses"));
    const body = JSON.parse(String(init.body));
    const input = JSON.stringify(body.input);
    const tools = JSON.stringify(body.tools);
    requests++;
    if (requests === 1 || requests === 8) {
      assert.ok(
        !input.includes(designHeading) && !input.includes(rubricHeading),
      );
      assert.ok(tools.includes(designId));
      assert.ok(body.context_management);
      return requests === 1
        ? completed(call("initial-design", "skill_load", { id: designId }))
        : completed(answer);
    }
    matchesOnce(input, designHeading);
    if (requests === 2)
      return completed(
        call("initial-rubric", "skill_read", { id: designId, path: rubric }),
      );
    matchesOnce(input, rubricHeading);
    if (requests >= 4) {
      assert.ok(!tools.includes(designId));
      assert.ok(tools.includes(releaseId));
      assert.equal(body.context_management, undefined);
    }
    if (requests === 4) previousFollowUp = body;
    if (requests === 5) {
      assert.ok(previousFollowUp);
      assert.deepEqual(body.tools, previousFollowUp.tools);
      assert.deepEqual(body.input, [
        ...previousFollowUp.input,
        answer,
        { role: "user", content: "Make the typing a little slower." },
      ]);
    }
    return completed(answer);
  });
  const agent = skillAgent();
  const options = { recovery: { session } };
  const first = await agent.run("Add a small reply animation.", options);
  assert.equal(first.finalText, "Done.", first.error);
  assert.equal(requests, 3);
  const followUp = await agent.run("Make the reply look like typing.", options);
  assert.equal(followUp.finalText, "Done.", followUp.error);
  assert.equal(requests, 4);
  const next = await agent.run("Make the typing a little slower.", options);
  assert.equal(next.finalText, "Done.", next.error);
  assert.equal(requests, 5);
  const log = readFileSync(session.filePath, "utf8");
  assert.ok(!log.includes(designHeading) && !log.includes(rubricHeading));

  session.close();
  const reopened = SessionStore.open(session.filePath, {
    sessionsDir: root,
    writer: true,
  });
  t.after(() => reopened.close());
  const restarted = skillAgent();
  const reopenedOptions = { recovery: { session: reopened } };
  const afterReopen = await restarted.run(
    "Keep the animation subtle.",
    reopenedOptions,
  );
  assert.equal(afterReopen.finalText, "Done.", afterReopen.error);
  assert.equal(requests, 6);

  reopened.rewindToUserMessage(3);
  const retained = await restarted.run(
    "Use the typing effect on mobile.",
    reopenedOptions,
  );
  assert.equal(retained.finalText, "Done.", retained.error);
  assert.equal(requests, 7);

  reopened.rewindToUserMessage(1);
  const cleared = await restarted.run(
    "What is the working directory?",
    reopenedOptions,
  );
  assert.equal(cleared.finalText, "Done.", cleared.error);
  assert.equal(requests, 8);
});

test("an explicit built-in selection and its resources survive retry and stay in the session", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-skill-retry-"));
  const started = SessionStore.create({
    connectedDirs: [root],
    modelId: model.id,
    permission: "read-only",
    sessionsDir: root,
  });
  t.after(() => {
    started.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(started.header.tempDir, { recursive: true, force: true });
  });
  let turn = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/input_tokens"))
      return Response.json({ input_tokens: 90 });
    assert.ok(url.endsWith("/responses"));
    const body = JSON.parse(String(init.body));
    const input = JSON.stringify(body.input);
    turn++;
    if (turn === 4) {
      const tools = JSON.stringify(body.tools);
      assert.ok(!tools.includes(releaseId));
      assert.match(input, /How many directories are connected/);
    }
    matchesOnce(input, releaseHeading);
    assert.ok(!input.includes(designHeading));
    assert.equal(body.context_management, undefined);
    if (turn === 1) {
      assert.ok(!input.includes(templateHeading));
      return completed(
        compaction,
        call("notes", "skill_read", {
          id: releaseId,
          path: "references/release-note-template.md",
        }),
      );
    }
    matchesOnce(input, templateHeading);
    assert.ok(!input.includes(compaction.encrypted_content));
    if (turn === 2)
      return new Response("fixture interruption", { status: 400 });
    return completed(answer);
  });
  const stopped = await skillAgent().run("Draft notes from v1 to v2.", {
    skill: "release-notes",
    recovery: { session: started },
  });
  assert.equal(stopped.stopReason, "provider_error");
  assert.match(stopped.error ?? "", /fixture interruption/);
  assert.equal(
    started.getRecoverableTurn(model)?.request.skills?.active[0]?.id,
    releaseId,
  );
  started.close();
  const reopened = SessionStore.open(started.filePath, {
    sessionsDir: root,
    writer: true,
  });
  t.after(() => reopened.close());
  const changed = new Map(loadBuiltinSkills());
  const release = changed.get(releaseId)!;
  changed.set(releaseId, { ...release, revision: "a".repeat(64) });
  const differentAgent = new Agent({
    model,
    systemPrompt: "Skill test permission",
    skills: changed,
  });
  await assert.rejects(
    differentAgent.run(null, { recovery: { session: reopened, retry: true } }),
    /has changed or is unavailable/,
  );
  assert.equal(turn, 2);
  const restarted = skillAgent();
  const retried = await restarted.run(null, {
    recovery: { session: reopened, retry: true },
  });
  assert.equal(retried.finalText, "Done.", retried.error);
  assert.equal(reopened.getContextUsage(model), undefined);
  const ordinary = await restarted.run("How many directories are connected?", {
    recovery: { session: reopened },
  });
  assert.equal(ordinary.finalText, "Done.", ordinary.error);
  assert.equal(turn, 4);
  const log = readFileSync(reopened.filePath, "utf8");
  assert.ok(
    !log.includes(releaseHeading) &&
      !log.includes(templateHeading) &&
      !log.includes(compaction.encrypted_content),
  );
});

test("client compaction counts active skill text without adding it to the summary or checkpoint", async (t) => {
  let counts = 0;
  let summaries = 0;
  let checkpoints = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const input = JSON.stringify(body.input);
    if (url.endsWith("/input_tokens")) {
      matchesOnce(input, designHeading);
      return Response.json({ input_tokens: ++counts === 1 ? 17_000 : 300 });
    }
    assert.ok(url.endsWith("/responses"), `Unexpected context endpoint ${url}`);
    if (String(body.input[0]?.content).startsWith(contextSummaryPrompt)) {
      summaries++;
      assert.ok(!input.includes(designHeading));
      assert.match(input, /Earlier unrelated prompt/);
      return completed(answer);
    }
    matchesOnce(input, designHeading);
    assert.match(input, /Compacted conversation history/);
    assert.equal(body.context_management, undefined);
    return completed(answer);
  });
  const result = await skillAgent().run("Design a dashboard.", {
    skill: designId,
    history: [
      { role: "developer", content: "Skill test permission" },
      { role: "user", content: "Earlier unrelated prompt" },
    ],
    persistContextCheckpoint: (mode, _throughItem, window) => {
      checkpoints++;
      assert.equal(mode, "client");
      assert.ok(!JSON.stringify(window).includes(designHeading));
    },
  });
  assert.equal(result.finalText, "Done.", result.error);
  assert.equal(counts, 2);
  assert.equal(summaries, 1);
  assert.equal(checkpoints, 1);
});
