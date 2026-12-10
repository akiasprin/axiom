import assert from "node:assert/strict";
import test from "node:test";
import {
  compactResponse,
  streamResponse,
  type ModelConfig,
  type UsageStats,
} from "../src/index.ts";

const model: ModelConfig = {
  id: "gpt-5.4",
  baseUrl: "https://example.test/v1",
  apiKey: "test-key",
  gatewayOverheadTokens: 0,
};

function sseResponse(events: unknown[]): Response {
  const body =
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
    "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("streamResponse preserves streamed and final refusal output", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    sseResponse([
      { type: "response.refusal.delta", delta: "I cannot assist " },
      { type: "response.refusal.delta", delta: "with that request." },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "refusal",
                  refusal: "I cannot assist with that request.",
                },
              ],
            },
          ],
          usage: { input_tokens: 12, output_tokens: 7 },
        },
      },
    ]),
  );

  const deltas: string[] = [];
  let finalText: string | null = null;
  for await (const event of streamResponse(model, {
    input: [{ role: "user", content: "test" }],
  })) {
    if (event.type === "text_delta") deltas.push(event.delta);
    if (event.type === "done") finalText = event.response.text;
  }

  assert.equal(deltas.join(""), "I cannot assist with that request.");
  assert.equal(finalText, "I cannot assist with that request.");
});

test("streamResponse sends a consistent X-Client-Request-Id across retries", async (t) => {
  const seenIds: (string | null)[] = [];
  let attempts = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init?: RequestInit) => {
      attempts++;
      const headers = new Headers(init?.headers);
      seenIds.push(headers.get("x-client-request-id"));
      if (attempts === 1) {
        return new Response("overloaded", {
          status: 503,
          headers: { "retry-after": "0" },
        });
      }
      return sseResponse([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "ok" }],
              },
            ],
            usage: { input_tokens: 5, output_tokens: 2 },
          },
        },
      ]);
    },
  );

  let doneText: string | null = null;
  for await (const event of streamResponse(model, {
    input: [{ role: "user", content: "hi" }],
  })) {
    if (event.type === "done") doneText = event.response.text;
  }

  assert.equal(doneText, "ok");
  assert.equal(seenIds.length, 2);
  assert.ok(seenIds[0], "expected non-empty X-Client-Request-Id");
  assert.equal(seenIds[0], seenIds[1]);
});

test("compactResponse reports server compaction usage via onUsage", async (t) => {
  const input = [{ role: "user" as const, content: "keep going" }];
  const output = [
    { type: "compaction", encrypted_content: "opaque" },
    { role: "user", content: "keep going" },
  ];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      object: "response.compaction",
      output,
      usage: { input_tokens: 400, output_tokens: 50 },
    }),
  );

  let recorded: UsageStats | undefined;
  const compacted = await compactResponse(model, input, undefined, (usage) => {
    recorded = usage;
  });

  assert.deepEqual(compacted, output);
  assert.equal(recorded?.rawPromptTokens, 400);
  assert.equal(recorded?.completionTokens, 50);
});
