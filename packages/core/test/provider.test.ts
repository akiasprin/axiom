import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  compactResponse,
  countInputTokens,
  prepareResponsePayload,
  streamResponse,
} from "../src/provider.ts";

function eventStream(events: unknown[]): Response {
  const bytes = new TextEncoder().encode(
    events
      .map(
        (event) =>
          `event: ${(event as { type: string }).type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
      )
      .join(""),
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7)
        controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    },
  });
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("SSE accepts bare CR, split UTF-8, and a final completion without a blank line", async (t) => {
  const bytes = new TextEncoder().encode(
    ': heartbeat\r\rdata: {"type":"response.output_text.delta",\rdata: "delta":"你好"}\r\r' +
      'data: {"type":"response.completed","response":{"status":"completed","output":[],"service_tier":"ultrafast"}}',
  );
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const events = [];
  for await (const event of streamResponse(
    { id: "fixture", baseUrl: "https://example.test/v1", apiKey: "key" },
    { input: [] },
  ))
    events.push(event);
  assert.deepEqual(events[0], { type: "text_delta", delta: "你好" });
  assert.equal(
    events[1]?.type === "done" && events[1].response.serviceTier,
    "ultrafast",
  );
});

test("SSE accepts a fragmented completion with 32 MiB of escaped text", async () => {
  const encoder = new TextEncoder();
  const chunk = '"\\\n\t'.repeat(256 * 1024);
  const escaped = encoder.encode(JSON.stringify(chunk).slice(1, -1));
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          'data: {"type":"response.completed","response":{"status":"completed","output":[' +
            '{"type":"message","role":"assistant","content":[{"type":"output_text","text":"',
        ),
      );
      for (let i = 0; i < 32; i++) controller.enqueue(escaped);
      controller.enqueue(encoder.encode('"}]}]}}\n\n'));
      controller.close();
    },
  });
  const response = new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  });
  let text: string | null = null;
  for await (const event of streamResponse(
    { id: "test", baseUrl: "https://example.test/v1", apiKey: "key" },
    { input: [], transport: async () => response },
  )) {
    if (event.type === "done") text = event.response.text;
  }
  assert.ok(text === chunk.repeat(32));
});

test("server_error after output retries the same request and discards unfinished output items", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const output = {
    type: "message",
    content: [{ type: "output_text", text: "Complete" }],
  };
  const bodies: RequestInit["body"][] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      bodies.push(init.body);
      if (bodies.length === 1) {
        return eventStream([
          { type: "response.output_text.delta", delta: "Partial" },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "function_call", call_id: "abandoned" },
          },
          {
            type: "response.failed",
            response: {
              error: { code: "server_error", message: "StatusServiceRestart" },
            },
          },
        ]);
      }
      return eventStream([
        { type: "response.output_item.done", output_index: 0, item: output },
        {
          type: "response.completed",
          response: { status: "completed", output: [] },
        },
      ]);
    },
  );
  const stream = streamResponse(retryModel, retryRequest);
  assert.deepEqual((await stream.next()).value, {
    type: "text_delta",
    delta: "Partial",
  });
  const retry = (await stream.next()).value;
  assert.equal(retry?.type, "model_retry");
  assert.equal(retry.afterOutput, true);
  const next = stream.next();
  t.mock.timers.tick(retry.delayMs);
  const done = (await next).value;
  assert.equal(done?.type, "done");
  assert.deepEqual(done.response.output, [output]);
  assert.equal(done.response.text, "Complete");
  assert.deepEqual(done.response.toolCalls, []);
  await stream.next();
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1], bodies[0]);
});

test("early EOF after model output retries twice before reporting the interruption", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    eventStream([
      {
        type: "response.web_search_call.in_progress",
        output_index: 0,
        item_id: "ws_test",
      },
    ]),
  );
  const stream = streamResponse(retryModel, {
    ...retryRequest,
    tools: [{ type: "web_search" }],
  });
  let next = stream.next();
  for (const attempt of [1, 2]) {
    const retry = (await next).value;
    assert.equal(retry?.type, "model_retry");
    assert.equal(retry.afterOutput, true);
    assert.equal(retry.attempt, attempt);
    next = stream.next();
    t.mock.timers.tick(retry.delayMs);
  }
  await assert.rejects(
    next,
    /interrupted after model output.*2 retries after output exhausted/,
  );
  assert.equal(fetch.mock.callCount(), 3);
});

test("completed Responses usage arrives before the stream closes", async () => {
  const originalFetch = globalThis.fetch;
  let closed = false;
  let cancelled = false;
  let closeTimer: ReturnType<typeof setTimeout>;
  globalThis.fetch = async () => {
    const events = [
      { type: "response.reasoning_summary_text.delta", delta: "summary only" },
      { type: "response.output_text.delta", delta: "answer" },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [],
          usage: { input_tokens: 12, output_tokens: 4 },
        },
      },
    ];
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of events)
            controller.enqueue(
              new TextEncoder().encode(
                "data: " + JSON.stringify(event) + "\n\n",
              ),
            );
          closeTimer = setTimeout(() => {
            closed = true;
            controller.close();
          }, 100);
        },
        cancel() {
          cancelled = true;
          clearTimeout(closeTimer);
        },
      }),
    );
  };
  try {
    const stream = streamResponse(
      { id: "test", baseUrl: "https://example.test/v1", apiKey: "key" },
      { input: [{ role: "user", content: "hi" }] },
    );
    const events = [];
    for await (const event of stream) events.push(event);
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    assert.equal(done.response.usage.completionTokens, 4);
    assert.equal(closed, false);
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reasoning requests summaries and emits available summary and text", async () => {
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
    reasoningEffort: "xhigh" as const,
  };
  const input = [{ role: "user" as const, content: "hi" }];
  const payload = JSON.parse(prepareResponsePayload(model, { input }));
  assert.deepEqual(payload.reasoning, { effort: "xhigh", summary: "auto" });
  assert.deepEqual(payload.include, ["reasoning.encrypted_content"]);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    eventStream([
      {
        type: "response.reasoning_text.delta",
        output_index: 0,
        content_index: 0,
        delta: "raw step",
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        summary_index: 1,
        delta: "summary",
      },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "reasoning",
              content: [{ type: "reasoning_text", text: "raw step" }],
              summary: [{ type: "summary_text", text: "summary" }],
            },
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "answer" }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 2 },
        },
      },
    ])) as typeof fetch;
  try {
    const events = [];
    for await (const event of streamResponse(model, { input }))
      events.push(event);
    assert.deepEqual(events.slice(0, 2), [
      {
        type: "reasoning_delta",
        delta: "raw step",
        kind: "text",
        outputIndex: 0,
        partIndex: 0,
      },
      {
        type: "reasoning_delta",
        delta: "summary",
        kind: "summary",
        outputIndex: 0,
        partIndex: 1,
      },
    ]);
    assert.equal(events.at(-1)?.type, "done");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("stream reports server compaction as it happens", async () => {
  const originalFetch = globalThis.fetch;
  const compaction = { type: "compaction", encrypted_content: "opaque" };
  globalThis.fetch = (async () =>
    eventStream([
      { type: "response.output_item.added", item: { type: "compaction" } },
      { type: "response.compaction.compacting" },
      { type: "response.output_item.done", item: compaction },
      {
        type: "response.completed",
        response: { status: "completed", output: [compaction] },
      },
    ])) as typeof fetch;
  try {
    const statuses: string[] = [];
    for await (const event of streamResponse(
      { id: "test", baseUrl: "https://example.test/v1", apiKey: "key" },
      { input: [{ role: "user", content: "hi" }] },
    ))
      if (event.type === "compaction_status") statuses.push(event.status);
    assert.deepEqual(statuses, ["started", "progress", "completed"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider defaults to xhigh and allows reasoning to be disabled", () => {
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
  };
  const request = { input: [{ role: "user" as const, content: "hi" }] };
  assert.deepEqual(
    JSON.parse(prepareResponsePayload(model, request)).reasoning,
    { effort: "xhigh", summary: "auto" },
  );
  const disabled = JSON.parse(
    prepareResponsePayload(
      { ...model, reasoningEffort: "none" as const },
      request,
    ),
  );
  assert.equal(disabled.reasoning, undefined);
});

test("finalized stream items supply search citations and local calls when the terminal output is empty", async (t) => {
  const search = {
    type: "web_search_call",
    id: "ws_test",
    status: "completed",
  };
  const localCall = {
    type: "function_call",
    call_id: "call_test",
    name: "lookup",
    arguments: "{}",
  };
  const answer = {
    type: "message",
    role: "assistant",
    content: [
      {
        type: "output_text",
        text: "Answer",
        annotations: [{ type: "url_citation", url: "https://example.com" }],
      },
    ],
  };
  const events = [
    { type: "response.output_item.done", output_index: 1, item: answer },
    { type: "response.output_item.done", output_index: 0, item: search },
    { type: "response.output_item.done", output_index: 2, item: localCall },
  ];
  const outputs = [
    { terminal: [], expected: [search, answer, localCall] },
    {
      terminal: [search, answer, localCall],
      expected: [search, answer, localCall],
    },
  ];
  for (const { terminal, expected } of outputs) {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      eventStream([
        ...events,
        {
          type: "response.completed",
          response: { status: "completed", output: terminal },
        },
      ]),
    );
    const request = {
      ...retryRequest,
      tools: [
        {
          name: "lookup",
          description: "Read a fixture",
          parameters: { type: "object" },
        },
        { type: "web_search" as const },
      ],
    };
    const stream = streamResponse(retryModel, request);
    const event = (await stream.next()).value;
    assert.equal(event?.type, "done");
    assert.deepEqual(event.response.output, expected);
    assert.equal(event.response.text, "Answer");
    assert.equal(event.response.performance?.usesTransportOverride, false);
    assert.equal(event.response.performance?.attempts, 1);
    assert.ok(Number.isFinite(event.response.performance?.firstOutputMs));
    assert.deepEqual(event.response.toolCalls, [
      { id: "call_test", name: "lookup", argumentsJson: "{}" },
    ]);
    assert.equal((await stream.next()).done, true);
    assert.deepEqual(
      JSON.parse(String(fetch.mock.calls[0]?.arguments[1]?.body)).tools,
      [
        {
          type: "function",
          name: "lookup",
          description: "Read a fixture",
          parameters: { type: "object" },
        },
        { type: "web_search" },
      ],
    );
    fetch.mock.restore();
  }
});

test("strict function schemas close nested objects and make optional fields nullable", () => {
  const parameters = {
    type: "object",
    properties: {
      files: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            path: { type: "string", minLength: 1 },
            mode: { type: "string", enum: ["read", "write"] },
          },
          required: ["path"],
        },
      },
    },
  };
  const tool = { name: "fixture", description: "A test tool", parameters };
  const payload = JSON.parse(
    prepareResponsePayload(retryModel, {
      ...retryRequest,
      tools: [{ ...tool, strict: true }],
    }),
  );
  assert.deepEqual(payload.tools, [
    {
      ...tool,
      type: "function",
      strict: true,
      parameters: {
        type: "object",
        required: ["files"],
        additionalProperties: false,
        properties: {
          files: {
            type: ["array", "null"],
            description: "Constraints: min 1 item.",
            items: {
              type: "object",
              required: ["path", "mode"],
              additionalProperties: false,
              properties: {
                path: {
                  type: "string",
                  description: "Constraints: non-empty.",
                },
                mode: {
                  type: ["string", "null"],
                  enum: ["read", "write", null],
                },
              },
            },
          },
        },
      },
    },
  ]);
  assert.equal(parameters.properties.files.items.properties.path.minLength, 1);
  assert.equal(payload.text, undefined);
  const chat = JSON.parse(prepareResponsePayload(retryModel, retryRequest));
  assert.equal(chat.tools, undefined);
  assert.equal(chat.text, undefined);
});

test("server compaction and exact counting preserve canonical native input parts", async () => {
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
  };
  const native = {
    role: "user",
    content: [{ type: "input_text", text: "prior text" }],
  };
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; body: any }> = [];
  globalThis.fetch = (async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json(
      calls.length === 1
        ? {
            object: "response.compaction",
            output: [
              native,
              { type: "compaction", encrypted_content: "opaque" },
            ],
          }
        : { object: "response.input_tokens", input_tokens: 12 },
    );
  }) as typeof fetch;
  try {
    const window = await compactResponse(model, [
      { role: "user", content: "prior text" },
    ]);
    assert.deepEqual(window[0], native);
    assert.deepEqual(
      JSON.parse(prepareResponsePayload(model, { input: window })).input[0],
      native,
    );
    assert.equal(
      await countInputTokens(
        model,
        window,
        [{ type: "web_search" }],
        undefined,
        "current permission",
      ),
      12,
    );
    assert.equal(calls[0].url, "https://example.test/v1/responses/compact");
    assert.equal(
      calls[1].url,
      "https://example.test/v1/responses/input_tokens",
    );
    assert.deepEqual(calls[1].body.input, window);
    assert.deepEqual(calls[1].body.tools, [{ type: "web_search" }]);
    assert.equal(calls[1].body.instructions, "current permission");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** A body that follows the request signal the way a real fetch body does. */
function pacedStream(
  init: RequestInit | undefined,
  frames: string[],
  gapMs: number,
  finish: boolean,
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      init?.signal?.addEventListener(
        "abort",
        () => controller.error(init.signal!.reason),
        { once: true },
      );
      for (const frame of frames) {
        await new Promise((resolve) => setTimeout(resolve, gapMs));
        if (init?.signal?.aborted) return;
        controller.enqueue(encoder.encode(frame));
      }
      if (finish) controller.close();
    },
  });
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("the request timeout is an idle limit: a stream that keeps arriving is not cut off, a stalled one fails", async () => {
  const originalFetch = globalThis.fetch;
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
    timeoutMs: 120,
  };
  const delta = `data: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "." })}\n\n`;
  const done = `data: ${JSON.stringify({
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
      usage: {},
    },
  })}\n\n`;
  try {
    // 12 chunks 40ms apart: about 480ms in total, four times the 120ms limit.
    globalThis.fetch = (async (_url, init) =>
      pacedStream(
        init,
        [...Array(12).fill(delta), done],
        40,
        true,
      )) as typeof fetch;
    let text = "";
    for await (const event of streamResponse(model, {
      input: [{ role: "user", content: "hi" }],
    })) {
      if (event.type === "done") text = event.response.text ?? "";
    }
    assert.equal(text, "ok");

    globalThis.fetch = (async (_url, init) =>
      pacedStream(init, [delta], 10, false)) as typeof fetch;
    await assert.rejects(async () => {
      for await (const _event of streamResponse(model, {
        input: [{ role: "user", content: "hi" }],
      })) {
        /* drain */
      }
    }, /no stream data for 120ms/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("compaction and token counting give up on a stalled gateway", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal!.reason),
        { once: true },
      );
    })) as typeof fetch;
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
    timeoutMs: 100,
  };
  try {
    await assert.rejects(
      compactResponse(model, [{ role: "user", content: "hi" }]),
      /responses\/compact timed out after 100ms/,
    );
    await assert.rejects(
      countInputTokens(model, [{ role: "user", content: "hi" }]),
      /input_tokens timed out after 100ms/,
    );
    // The caller's own cancellation still wins.
    const controller = new AbortController();
    const pending = compactResponse(
      { ...model, timeoutMs: 60_000 },
      [{ role: "user", content: "hi" }],
      controller.signal,
    );
    controller.abort(new Error("paused"));
    await assert.rejects(pending, /paused/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("transient gateway failures are retried before streaming starts; quota errors are not", async () => {
  const originalFetch = globalThis.fetch;
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
  };
  const completed = eventStream([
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
        usage: {},
      },
    },
  ]);
  const run = async () => {
    let text = "";
    for await (const event of streamResponse(model, {
      input: [{ role: "user", content: "hi" }],
    })) {
      if (event.type === "done") text = event.response.text ?? "";
    }
    return text;
  };
  try {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1)
        return new Response("overloaded", {
          status: 503,
          headers: { "retry-after": "0" },
        });
      if (calls === 2)
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("socket hang up"), {
            code: "ECONNRESET",
          }),
        });
      return completed;
    }) as typeof fetch;
    assert.equal(await run(), "ok");
    assert.equal(calls, 3);

    calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('{"error":{"code":"insufficient_quota"}}', {
        status: 429,
        headers: { "retry-after": "0" },
      });
    }) as typeof fetch;
    await assert.rejects(run, /HTTP 429/);
    assert.equal(calls, 1);

    calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ECONNREFUSED",
        }),
      });
    }) as typeof fetch;
    await assert.rejects(run, /fetch failed/);
    assert.equal(
      calls,
      1,
      "a refused connection is a configuration error, not retried",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const retryModel = {
  id: "test",
  baseUrl: "https://example.test/v1",
  apiKey: "key",
};
const retryRequest = { input: [{ role: "user" as const, content: "hi" }] };

test("SSE reports gateway rejections on the first read, including a final undelimited error", async () => {
  for (const [frame, expected] of [
    [
      'data: {"error":{"code":"insufficient_quota","message":"No credit left"}}\n\ndata: [DONE]\n\n',
      /insufficient_quota.*No credit left/,
    ],
    [
      'data: {"type":"insufficient_quota","message":"Account depleted"}\n\n',
      /insufficient_quota.*Account depleted/,
    ],
    [
      'event: error\r\ndata: {"message":"Maximum context length is 4,096 tokens",\r\ndata: "code":"context_length_exceeded"}',
      /context_length_exceeded.*Maximum context length is 4,096 tokens/,
    ],
    [
      'event: response.failed\ndata: {"response":{"error":{"type":"insufficient_quota","code":"rate_limit_exceeded","message":"Contact support"}}}\n\n',
      /insufficient_quota.*Contact support/,
    ],
    [
      'data: {"type":"error","code":"rate_limit_exceeded","message":"Billing hard limit reached"}\n\n',
      /Billing hard limit reached/,
    ],
    [
      'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"Context window exceeded"}}}\n\n',
      /Context window exceeded/,
    ],
    [
      'event: error\ndata: {"type":"invalid_request_error","code":"bad_model","message":"Unknown model"}\n\ndata: invalid\n\n',
      /bad_model.*Unknown model/,
    ],
  ] as const) {
    let attempts = 0;
    const stream = streamResponse(retryModel, {
      ...retryRequest,
      transport: async () => {
        attempts++;
        return new Response(frame, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    await assert.rejects(stream.next(), expected);
    assert.equal(attempts, 1);
  }
});

test("SSE ignores ping, retries untyped overloads and accepts a normal completion", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const stream = streamResponse(retryModel, {
    ...retryRequest,
    transport: async () =>
      new Response(
        "data: ping\n\n" +
          (++attempts === 1
            ? 'data: {"error":{"type":"overloaded_error","message":"busy"}}\n\n'
            : 'data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: ping\n\ndata: {"type":"response.completed","response":{"status":"completed","output":[],"error":null}}\n\n'),
      ),
  });
  const retry = (await stream.next()).value;
  assert.equal(retry?.type, "model_retry");
  assert.equal(retry.reason, "Stream error (overloaded_error)");
  assert.equal(retry.afterOutput, undefined);
  const next = stream.next();
  t.mock.timers.tick(retry.delayMs);
  assert.deepEqual((await next).value, { type: "text_delta", delta: "ok" });
  assert.equal((await stream.next()).value?.type, "done");
  await stream.next();
  assert.equal(attempts, 2);
});

test("gateway errors retain actionable details without markup, credentials or unrelated fields", async () => {
  const model = {
    ...retryModel,
    baseUrl: "https://user:hidden-password@example.test/v1?token=hidden-query",
    apiKey: "hidden-key",
  };
  const error = {
    code: "context_length_exceeded",
    message:
      "<b>Too long</b> hidden-key Authorization: Bearer hidden-token <script>hidden-script</script>",
    request: "hidden-input",
  };
  for (const response of [
    new Response(`data: ${JSON.stringify({ error })}\n\n`),
    Response.json({ error }),
    Response.json({ error }, { status: 503 }),
    new Response(
      "event: error\ndata: <html>context_length_exceeded Too long ?key=hidden-value</html>\n\n",
    ),
  ]) {
    const stream = streamResponse(model, {
      ...retryRequest,
      transport: async () => response,
    });
    await assert.rejects(stream.next(), (failure: Error) => {
      assert.match(failure.message, /context_length_exceeded.*Too long/);
      assert.doesNotMatch(failure.message, /hidden-|<|>/);
      return true;
    });
  }
});

test("short credentials do not corrupt error keywords used for context recovery", async () => {
  const stream = streamResponse(
    { ...retryModel, apiKey: "k" },
    {
      ...retryRequest,
      transport: async () =>
        new Response("unknown context_management (k)", { status: 400 }),
    },
  );
  await assert.rejects(
    stream.next(),
    /HTTP 400 .*unknown context_management \(\[redacted\]\)/,
  );
});

test("malformed gateway frames do not expose a JSON parser's input preview", async () => {
  for (const frame of [
    "data: hidden-input\n\n",
    'event: error\ndata: {"request":"hidden-input"',
  ]) {
    const stream = streamResponse(retryModel, {
      ...retryRequest,
      transport: async () => new Response(frame),
    });
    await assert.rejects(stream.next(), (error: Error) => {
      assert.match(error.message, /invalid JSON/i);
      assert.doesNotMatch(error.message, /hidden-input/);
      return true;
    });
  }
});

test("HTTP and SSE failures before and after output share ten retries with capped exponential backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0);
  const bodies: RequestInit["body"][] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      bodies.push(init.body);
      if (bodies.length === 2 || bodies.length === 10) {
        return eventStream([{ type: "response.web_search_call.in_progress" }]);
      }
      return bodies.length % 2 === 1
        ? new Response("overloaded", {
            status: 529,
            headers: { "Retry-After": "0" },
          })
        : eventStream([{ type: "response.created" }]);
    },
  );
  const stream = streamResponse(retryModel, retryRequest);
  let next = stream.next();
  const backoffs = [
    500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000,
  ];
  for (const [index, delay] of backoffs.entries()) {
    const event = (await next).value;
    assert.equal(event?.type, "model_retry");
    assert.equal(event.attempt, index + 1);
    assert.equal(event.maxRetries, 10);
    assert.equal(event.delayMs, delay);
    assert.equal(event.phase, index % 2 === 0 ? "request" : "stream");
    assert.equal(
      event.afterOutput,
      index === 1 || index === 9 ? true : undefined,
    );
    assert.equal(
      event.reason,
      index % 2 === 0 ? "HTTP 529" : "Stream ended early",
    );
    assert.equal(bodies.length, index + 1);
    next = stream.next();
    t.mock.timers.tick(delay);
  }
  await assert.rejects(next, /HTTP 529.*10 retries exhausted/);
  assert.equal(bodies.length, 11);
  assert.equal(new Set(bodies).size, 1);
});

test(
  "a timeout before headers retries once and heartbeats do not hide a second stall",
  { timeout: 3000 },
  async (t) => {
    t.mock.method(Math, "random", () => 0);
    const signals: AbortSignal[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: string, init: RequestInit) => {
        const signal = init.signal!;
        signals.push(signal);
        if (signals.length === 1)
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        return pacedStream(
          init,
          Array(300).fill(": keep-alive\n\n"),
          10,
          false,
        );
      },
    );
    const stream = streamResponse(
      { ...retryModel, timeoutMs: 100 },
      retryRequest,
    );
    const event = (await stream.next()).value;
    assert.equal(event?.type, "model_retry");
    assert.equal(event.reason, "Response timeout");
    assert.equal(signals.length, 1);
    await assert.rejects(
      stream.next(),
      /no stream data for 100ms.*stall retry already used/,
    );
    assert.equal(signals.length, 2);
    assert.notEqual(signals[0], signals[1]);
    assert.ok(signals.every((signal) => signal.aborted));
  },
);

test("server retry advice is a lower bound and waiting stops on cancellation", async (t) => {
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response("slow down", {
        status: 429,
        headers: { "Retry-After": "8" },
      }),
  );
  const controller = new AbortController();
  const stream = streamResponse(retryModel, {
    ...retryRequest,
    signal: controller.signal,
  });
  const event = (await stream.next()).value;
  assert.equal(event?.type, "model_retry");
  assert.equal(event.delayMs, 8000);
  const waiting = stream.next();
  controller.abort(new Error("cancelled during backoff"));
  await assert.rejects(waiting, /cancelled during backoff/);
  assert.equal(fetch.mock.callCount(), 1);

  fetch.mock.mockImplementation(
    async () =>
      new Response("slow down", {
        status: 429,
        headers: { "Retry-After": "120" },
      }),
  );
  await assert.rejects(
    streamResponse(retryModel, retryRequest).next(),
    /server requested a retry in 120s/,
  );
  assert.equal(fetch.mock.callCount(), 2);
});

function useDebugLog(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "axiom-provider-debug-"));
  const previous = process.env.AXIOM_DEBUG_LOG;
  const file = join(dir, "debug.log");
  process.env.AXIOM_DEBUG_LOG = file;
  t.after(() => {
    if (previous === undefined) delete process.env.AXIOM_DEBUG_LOG;
    else process.env.AXIOM_DEBUG_LOG = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return file;
}

test("runtime debug log measures first output and text from the initial attempt", async (t) => {
  const file = useDebugLog(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(Math, "random", () => 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) {
      now = 20;
      return new Response(
        ': heartbeat\n\ndata: {"type":"response.created"}\n\n',
      );
    }
    now = 620;
    return eventStream([
      { type: "response.output_text.delta", delta: " " },
      { type: "response.reasoning_text.delta", delta: "private-reasoning" },
      { type: "response.output_text.delta", delta: "private-answer" },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [],
          usage: { output_tokens: 12 },
        },
      },
    ]);
  });

  const onResponsePerformance = t.mock.fn();
  const stream = streamResponse(
    { ...retryModel, apiKey: "private-key", onResponsePerformance },
    {
      input: [{ role: "user", content: "private-prompt" }],
    },
  );
  assert.equal((await stream.next()).value?.type, "model_retry");
  const retry = readFileSync(file, "utf8");
  assert.match(
    retry,
    /llm\.retry .* retry=1\/10 phase=stream delayMs=500 reason="Stream ended early"/,
  );
  const next = stream.next();
  now = 520;
  t.mock.timers.tick(500);
  assert.deepEqual((await next).value, { type: "text_delta", delta: " " });
  now = 750;
  assert.equal((await stream.next()).value?.type, "reasoning_delta");
  now = 860;
  assert.equal((await stream.next()).value?.type, "text_delta");
  now = 960;
  assert.equal((await stream.next()).value?.type, "done");
  await stream.return(undefined);
  const log = readFileSync(file, "utf8");
  assert.equal(log.trimEnd().split("\n").length, 2);
  assert.match(
    log,
    /llm\.finished .*outcome=ok attempts=2 retryWaitMs=500 totalMs=960 firstOutputMs=750 firstTextMs=860 firstTextSource=delta attemptMs=440 outputTokens=12/,
  );
  assert.equal(onResponsePerformance.mock.callCount(), 1);
  assert.deepEqual(onResponsePerformance.mock.calls[0]?.arguments, [
    {
      usesTransportOverride: false,
      outcome: "ok",
      attempts: 2,
      totalMs: 960,
      firstOutputMs: 750,
      firstTextMs: 860,
      outputTokens: 12,
      webSocketContinuations: 0,
      webSocketReplays: 0,
    },
  ]);
  const requestIds = [...log.matchAll(/request=([\w-]+)/g)].map(
    (entry) => entry[1],
  );
  assert.equal(new Set(requestIds).size, 1);
  assert.doesNotMatch(log, /private-|https:/);
});

test("runtime debug log distinguishes completed-only text, tool rounds and interrupted output", async (t) => {
  const file = useDebugLog(t);
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "final only" }],
            },
          ],
        },
      },
    ]),
  );
  const run = async (signal?: AbortSignal) => {
    for await (const _event of streamResponse(retryModel, {
      ...retryRequest,
      signal,
    })) {
      /* drain */
    }
  };
  await run();
  fetch.mock.mockImplementation(async () =>
    eventStream([
      { type: "response.output_item.added", item: { type: "function_call" } },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "test",
              name: "test",
              arguments: "{}",
            },
          ],
        },
      },
    ]),
  );
  await run();
  fetch.mock.mockImplementation(async () =>
    eventStream([
      { type: "response.output_text.delta", delta: "partial" },
      {
        type: "response.failed",
        response: { error: { message: "private-error-body" } },
      },
    ]),
  );
  await assert.rejects(run(), /private-error-body/);
  const controller = new AbortController();
  const stream = streamResponse(retryModel, {
    ...retryRequest,
    signal: controller.signal,
  });
  assert.equal((await stream.next()).value?.type, "text_delta");
  controller.abort(new Error("cancelled"));
  await assert.rejects(stream.next(), /cancelled/);
  const [completedOnly, toolOnly, failed, cancelled] = readFileSync(
    file,
    "utf8",
  )
    .trimEnd()
    .split("\n");
  assert.match(
    completedOnly!,
    /outcome=ok .*firstOutputMs=(\d+) firstTextMs=\1 firstTextSource=completed/,
  );
  assert.match(
    toolOnly!,
    /outcome=ok .*firstOutputMs=\d+ firstTextMs=- firstTextSource=-/,
  );
  assert.match(
    failed!,
    /outcome=error .*firstOutputMs=\d+ firstTextMs=\d+ firstTextSource=delta/,
  );
  assert.doesNotMatch(failed!, /private-error-body/);
  assert.match(
    cancelled!,
    /outcome=cancelled .*firstOutputMs=\d+ firstTextMs=\d+ firstTextSource=delta/,
  );
});

test("runtime logging is optional and a bad log path does not fail a model request", async (t) => {
  const file = useDebugLog(t);
  t.mock.method(globalThis, "fetch", async () =>
    eventStream([
      {
        type: "response.completed",
        response: { status: "completed", output: [] },
      },
    ]),
  );
  for (const target of [undefined, join(file, "unwritable.log")]) {
    if (target === undefined) delete process.env.AXIOM_DEBUG_LOG;
    else process.env.AXIOM_DEBUG_LOG = target;
    const stream = streamResponse(retryModel, retryRequest);
    assert.equal((await stream.next()).value?.type, "done");
    assert.equal((await stream.next()).done, true);
    assert.equal(existsSync(file), false);
  }
});

test("a 200 response that is not an event stream fails at once with the gateway's own error", async () => {
  const originalFetch = globalThis.fetch;
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
  };
  const drain = async () => {
    for await (const _event of streamResponse(model, {
      input: [{ role: "user", content: "hi" }],
    })) {
      /* drain */
    }
  };
  try {
    let posts = 0;
    globalThis.fetch = (async () => {
      posts++;
      return Response.json({
        error: {
          code: "model_not_found",
          message: "The model test does not exist",
        },
      });
    }) as typeof fetch;
    await assert.rejects(
      drain,
      /non-stream response .*model_not_found: The model test does not exist/,
    );
    assert.equal(posts, 1);

    // Without a JSON content type, a body that never contained a stream event is reported the same way.
    posts = 0;
    globalThis.fetch = (async () => {
      posts++;
      return new Response("<html>Gateway login required</html>", {
        headers: { "Content-Type": "text/html" },
      });
    }) as typeof fetch;
    await assert.rejects(drain, /non-stream response .*Gateway login required/);
    assert.equal(posts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("compactResponse rejects malformed windows, unpaired tool calls, dropped user prompts, and invalid images", async (t) => {
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
  };
  const input = [
    { role: "user" as const, content: "older" },
    { role: "user" as const, content: "latest prompt" },
  ];
  const validUser = {
    role: "user",
    content: [{ type: "input_text", text: "latest prompt" }],
  };
  const compaction = { type: "compaction", encrypted_content: "opaque" };

  const cases: Array<{ name: string; output: unknown[]; pattern: RegExp }> = [
    {
      name: "unpaired function_call",
      output: [
        compaction,
        {
          type: "function_call",
          call_id: "c1",
          name: "read",
          arguments: "{}",
        },
        validUser,
      ],
      pattern: /unpaired function_call/,
    },
    {
      name: "orphan function_call_output",
      output: [
        compaction,
        { type: "function_call_output", call_id: "c1", output: "ok" },
        validUser,
      ],
      pattern: /unpaired function_call_output/,
    },
    {
      name: "dropped latest user prompt",
      output: [
        compaction,
        { role: "user", content: [{ type: "input_text", text: "different" }] },
      ],
      pattern: /dropped the latest user prompt/,
    },
    {
      name: "external image URL in native part",
      output: [
        compaction,
        {
          role: "user",
          content: [
            { type: "input_text", text: "latest prompt" },
            { type: "input_image", image_url: "https://example.test/a.png" },
          ],
        },
      ],
      pattern: /EXTERNAL_IMAGE_UNSUPPORTED/,
    },
    {
      name: "invalid base64 image in native part",
      output: [
        compaction,
        {
          role: "user",
          content: [
            { type: "input_text", text: "latest prompt" },
            { type: "input_image", image_url: "data:image/png;base64,AA==" },
          ],
        },
      ],
      pattern: /INVALID_IMAGE/,
    },
    {
      name: "malformed non-object item",
      output: [compaction, "not-an-item", validUser],
      pattern: /malformed item/,
    },
  ];

  for (const { name, output, pattern } of cases) {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      Response.json({ object: "response.compaction", output }),
    );
    await assert.rejects(compactResponse(model, input), pattern, name);
    fetch.mock.restore();
  }

  // Paired tool calls with the latest user prompt pass validation.
  const validOutput = [
    compaction,
    { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: "contents" },
    validUser,
  ];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ object: "response.compaction", output: validOutput }),
  );
  assert.deepEqual(await compactResponse(model, input), validOutput);
});
