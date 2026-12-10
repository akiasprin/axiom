import assert from "node:assert/strict";
import test from "node:test";
import { streamResponse } from "../src/provider.ts";

const model = {
  id: "test",
  baseUrl: "https://example.test/v1",
  apiKey: "key",
};
const request = { input: [{ role: "user" as const, content: "hi" }] };

function eventStream(events: unknown[]): Response {
  const bytes = new TextEncoder().encode(
    events
      .map(
        (event) =>
          `event: ${(event as { type: string }).type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
      )
      .join(""),
  );
  return new Response(bytes, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("streamResponse extracts message phase from the last assistant message", async (t) => {
  const cases = [
    {
      name: "commentary",
      output: [
        {
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "Checking files now." }],
        },
      ],
      expectedPhase: "commentary",
    },
    {
      name: "final_answer after commentary",
      output: [
        {
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "Checking..." }],
        },
        {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "All done." }],
        },
      ],
      expectedPhase: "final_answer",
    },
    {
      name: "absent phase",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Plain answer." }],
        },
      ],
      expectedPhase: undefined,
    },
  ] as const;

  for (const entry of cases) {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      eventStream([
        {
          type: "response.completed",
          response: { status: "completed", output: entry.output },
        },
      ]),
    );
    const events = [];
    for await (const ev of streamResponse(model, request)) events.push(ev);
    const done = events.at(-1);
    assert.equal(done?.type, "done", entry.name);
    assert.equal(done.response.phase, entry.expectedPhase, entry.name);
    fetch.mock.restore();
  }
});

test("EOF-flushed response.output_item.done items are preserved when terminal output is empty", async (t) => {
  const callItem = {
    type: "function_call",
    call_id: "call_eof",
    name: "lookup",
    arguments: '{"q":"status"}',
  };
  const payload =
    `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: callItem })}\n\n` +
    `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}`;
  // Send the entire body in one chunk without a trailing blank line so EOF flushes the final frame.
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(new TextEncoder().encode(payload), {
        headers: { "Content-Type": "text/event-stream" },
      }),
  );

  // Also test when output_item.done itself is flushed at EOF alongside response.completed.
  const events = [];
  for await (const ev of streamResponse(model, request)) events.push(ev);
  const done = events.at(-1);
  assert.equal(done?.type, "done");
  assert.deepEqual(done.response.output, [callItem]);
  assert.deepEqual(done.response.toolCalls, [
    { id: "call_eof", name: "lookup", argumentsJson: '{"q":"status"}' },
  ]);
});

test("response.incomplete with max_output_tokens preserves completed items and drops truncated function calls", async (t) => {
  const completedMsg = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "Partial progress before limit" }],
  };
  const truncatedCall = {
    type: "function_call",
    status: "incomplete",
    call_id: "call_cut",
    name: "edit",
    arguments: '{"path":"src/a.ts"',
  };
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    eventStream([
      {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [completedMsg, truncatedCall],
          usage: { input_tokens: 100, output_tokens: 4096 },
        },
      },
    ]),
  );

  const events = [];
  for await (const ev of streamResponse(model, request)) events.push(ev);
  const done = events.at(-1);
  assert.equal(done?.type, "done");
  assert.equal(done.response.incompleteReason, "max_output_tokens");
  assert.equal(done.response.text, "Partial progress before limit");
  assert.deepEqual(done.response.output, [completedMsg]);
  assert.deepEqual(done.response.toolCalls, []);
  fetch.mock.restore();

  // Non-max_output_tokens incomplete responses must still throw.
  t.mock.method(globalThis, "fetch", async () =>
    eventStream([
      {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
          output: [],
        },
      },
    ]),
  );
  await assert.rejects(async () => {
    for await (const _ev of streamResponse(model, request)) {
      /* drain */
    }
  }, /response\.incomplete.*content_filter/);
});
