import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry, type UserInputQuestion } from "@axiom/core";
import { Agent } from "../src/agent/agent.ts";
import { SessionStore } from "../src/session/session.ts";
import { createRequestUserInputTool } from "../src/tools/control/request_user_input.ts";

const questions: UserInputQuestion[] = [
  {
    id: "storage",
    header: "Storage",
    question: "Where should state go?",
    options: [
      {
        id: "jsonl",
        label: "JSONL",
        description: "Reuses the existing journal.",
        recommended: true,
      },
      {
        id: "sqlite",
        label: "SQLite",
        description: "Adds a database dependency.",
      },
    ],
  },
];

function reply(output: unknown[]): Response {
  return new Response(
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        status: "completed",
        output,
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    })}\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

test("request_user_input validates options, custom answers and reserved multi-select", async () => {
  const registry = new ToolRegistry().register(createRequestUserInputTool());
  const ctx = {
    connectedDirs: [process.cwd()],
    tempDir: os.tmpdir(),
    turn: 1,
    requestUserInput: async () => ({
      status: "answered" as const,
      answers: [
        { id: "storage", selected: [], customText: "Keep it in memory" },
      ],
    }),
  };
  const result = await registry.execute(
    "request_user_input",
    JSON.stringify({ questions }),
    ctx,
  );
  assert.equal(result.result.isError, undefined);
  assert.deepEqual(JSON.parse(result.result.content as string), {
    status: "answered",
    answers: [{ id: "storage", selected: [], customText: "Keep it in memory" }],
  });
  const multi = await registry.execute(
    "request_user_input",
    JSON.stringify({ questions: [{ ...questions[0], multiSelect: true }] }),
    ctx,
  );
  assert.equal(multi.result.isError, true);
  assert.match(multi.result.content as string, /Multi-select is not supported/);
  const bad = await registry.execute(
    "request_user_input",
    JSON.stringify({
      questions: [
        {
          ...questions[0],
          options: [
            { id: "same", label: "One", description: "Fast" },
            { id: "same", label: "Two", description: "Slow" },
          ],
        },
      ],
    }),
    ctx,
  );
  assert.equal(bad.result.isError, true);
  const invalidResponse = await registry.execute(
    "request_user_input",
    JSON.stringify({ questions }),
    {
      ...ctx,
      requestUserInput: async () => ({
        status: "answered" as const,
        answers: [{ id: "storage", selected: ["absent"] }],
      }),
    },
  );
  assert.equal(invalidResponse.result.isError, true);
});

test("agent persists a choice under the original call ID and continues without a new user turn", async () => {
  const originalFetch = globalThis.fetch;
  const requests: any[] = [];
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return requests.length === 1
      ? reply([
          {
            type: "function_call",
            call_id: "choice-1",
            name: "request_user_input",
            arguments: JSON.stringify({ questions }),
          },
        ])
      : reply([
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Using SQLite." }],
          },
        ]);
  }) as typeof fetch;
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-question-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test",
    permission: "read-only",
    sessionsDir,
  });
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
      },
      new ToolRegistry().register(createRequestUserInputTool()),
    );
    const result = await agent.run("Choose storage", {
      requestUserInput: async () => ({
        status: "answered",
        answers: [{ id: "storage", selected: ["sqlite"] }],
      }),
      persistItems: (items, source) => session.appendItems(items, source),
    });
    assert.equal(result.finalText, "Using SQLite.");
    assert.equal(requests.length, 2);
    assert.deepEqual(JSON.parse(requests[1].input.at(-1).output), {
      status: "answered",
      answers: [{ id: "storage", selected: ["sqlite"] }],
    });
    assert.equal(
      requests[1].input.filter(
        (item: { role?: string }) => item.role === "user",
      ).length,
      1,
    );
    const reopened = SessionStore.open(session.filePath, { sessionsDir });
    assert.match(
      reopened
        .getConversationHistory()
        .find((entry) => entry.role === "interaction")?.text ?? "",
      /Where should state go\? → SQLite/,
    );
    assert.deepEqual(reopened.getPendingUserInputCalls(), []);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("tools emitted after a question wait for a new model decision", async () => {
  const originalFetch = globalThis.fetch;
  const requests: any[] = [];
  let writes = 0;
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return requests.length === 1
      ? reply([
          {
            type: "function_call",
            call_id: "choice",
            name: "request_user_input",
            arguments: JSON.stringify({ questions }),
          },
          {
            type: "function_call",
            call_id: "write",
            name: "write_after_answer",
            arguments: "{}",
          },
        ])
      : reply([
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Done" }],
          },
        ]);
  }) as typeof fetch;
  try {
    const registry = new ToolRegistry()
      .register(createRequestUserInputTool())
      .register({
        name: "write_after_answer",
        description: "Side effect",
        parameters: { type: "object", properties: {} },
        execute: () => {
          writes++;
          return { content: "written" };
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
    assert.equal(
      (
        await agent.run("Choose", {
          requestUserInput: async () => ({
            status: "cancelled",
            reason: "Not decided",
          }),
        })
      ).finalText,
      "Done",
    );
    assert.equal(writes, 0);
    assert.match(
      requests[1].input.at(-1).output,
      /issued after request_user_input, whose result must be read/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a pending question can be answered after reopening, then resumed without adding a prompt", async () => {
  const originalFetch = globalThis.fetch;
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-question-resume-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test",
    permission: "read-only",
    sessionsDir,
  });
  session.appendItems([
    { role: "developer", content: "sys" },
    { role: "user", content: "Choose storage" },
    {
      type: "function_call",
      call_id: "pending-1",
      name: "request_user_input",
      arguments: JSON.stringify({
        questions: questions.map((question) => ({
          ...question,
          multiSelect: null,
          options: question.options.map((option) => ({
            ...option,
            recommended: option.recommended ?? null,
          })),
        })),
      }),
    },
  ]);
  try {
    const reopened = SessionStore.open(session.filePath, { sessionsDir });
    assert.deepEqual(reopened.getPendingUserInputCalls(), [
      { callId: "pending-1", questions },
    ]);
    reopened.appendItems([
      {
        type: "function_call_output",
        call_id: "pending-1",
        output: JSON.stringify({
          status: "answered",
          answers: [{ id: "storage", selected: [], customText: "In memory" }],
        }),
      },
    ]);
    const requests: any[] = [];
    globalThis.fetch = (async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return reply([
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Done" }],
        },
      ]);
    }) as typeof fetch;
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "sys",
        connectedDirs: [root],
      },
      new ToolRegistry().register(createRequestUserInputTool()),
    );
    assert.equal(
      (
        await agent.run(null, {
          history: reopened.getItems(),
          persistItems: (items, source) => reopened.appendItems(items, source),
        })
      ).finalText,
      "Done",
    );
    assert.equal(requests.length, 1);
    assert.equal(
      requests[0].input.filter(
        (item: { role?: string }) => item.role === "user",
      ).length,
      1,
    );
    assert.match(
      reopened
        .getConversationHistory()
        .find((entry) => entry.role === "interaction")?.text ?? "",
      /In memory/,
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid or unavailable request_user_input still holds later calls without claiming an answer exists", async () => {
  const originalFetch = globalThis.fetch;
  let probes = 0;
  let userPromptCalls = 0;
  const requests: any[] = [];
  let turn = 0;
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    turn++;
    if (turn === 1) {
      return reply([
        {
          type: "function_call",
          call_id: "bad-q",
          name: "request_user_input",
          arguments: JSON.stringify({ questions: [] }),
        },
        {
          type: "function_call",
          call_id: "probe-1",
          name: "probe",
          arguments: "{}",
        },
      ]);
    }
    if (turn === 2) {
      return reply([
        {
          type: "function_call",
          call_id: "unavail-q",
          name: "request_user_input",
          arguments: JSON.stringify({ questions }),
        },
        {
          type: "function_call",
          call_id: "probe-2",
          name: "probe",
          arguments: "{}",
        },
      ]);
    }
    return reply([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Done" }],
      },
    ]);
  }) as typeof fetch;
  try {
    const registry = new ToolRegistry()
      .register(createRequestUserInputTool())
      .register({
        name: "probe",
        description: "Probe tool",
        parameters: { type: "object", properties: {} },
        execute: () => {
          probes++;
          return { content: "probed" };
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
    const run = await agent.run("Ask first", {
      requestUserInput: async () => {
        userPromptCalls++;
        return { status: "unavailable", reason: "No TTY" };
      },
    });
    assert.equal(run.finalText, "Done");
    assert.equal(probes, 0);
    // Turn 1 failed validation before prompting; only turn 2 reached the callback.
    assert.equal(userPromptCalls, 1);

    const turn1Skipped = requests[1].input.find(
      (item: any) =>
        item.type === "function_call_output" && item.call_id === "probe-1",
    )?.output;
    assert.match(
      turn1Skipped,
      /issued after request_user_input, whose result must be read/,
    );
    assert.doesNotMatch(turn1Skipped, /answer/i);

    const turn2Skipped = requests[2].input.find(
      (item: any) =>
        item.type === "function_call_output" && item.call_id === "probe-2",
    )?.output;
    assert.match(
      turn2Skipped,
      /issued after request_user_input, whose result must be read/,
    );
    assert.doesNotMatch(turn2Skipped, /answer/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
