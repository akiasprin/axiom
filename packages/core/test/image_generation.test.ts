import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";
import { imageDefaults } from "@axiom/settings";
import {
  imagePartFromBytes,
  requestImages,
  type ModelConfig,
} from "../src/index.ts";

const encoder = new TextEncoder();
const streamHeaders = { "content-type": "text/event-stream; charset=utf-8" };
const options = { model: "image-model", prompt: "Draw a cat", n: 1 };
const jsonBody = { ...options, output_format: "png" };
const streamingParams = { stream: true, partial_images: 2 };
const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

function pngWithLabel(label: string): string {
  const text = Buffer.from(`tEXtLabel\0${label}`, "latin1");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(text.length - 4);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(text));
  return Buffer.concat([
    tinyPng.subarray(0, -12),
    header,
    text,
    crc,
    tinyPng.subarray(-12),
  ]).toString("base64");
}

const firstPreview = pngWithLabel("first preview");
const secondPreview = pngWithLabel("second preview");
const firstResult = pngWithLabel("first completed image");
const secondResult = pngWithLabel("second completed image");

function partial(data: string, index = 0): string {
  return `data: ${JSON.stringify({ type: "image_generation.partial_image", b64_json: data, partial_image_index: index })}\n\n`;
}

function completed(data: string): string {
  return `data: ${JSON.stringify({ type: "image_generation.completed", b64_json: data })}\n\n`;
}

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function streamFixture() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancelled = deferred();
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    cancel() {
      cancelled.resolve();
    },
  });
  return {
    response: new Response(body, { headers: streamHeaders }),
    write: (text: string) => controller.enqueue(encoder.encode(text)),
    cancelled: cancelled.promise,
  };
}

function mockGateway(...replies: (Response | Error)[]) {
  const requests: { route: string; body: unknown }[] = [];
  const gateway: ModelConfig = {
    id: "image-gateway",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
    async transport(request) {
      assert.ok("body" in request);
      requests.push({ route: request.route, body: JSON.parse(request.body) });
      const reply = replies.shift();
      assert.ok(reply, "unexpected image request");
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return { gateway, requests };
}

test(
  "generation previews arrive in wire order before the final batch",
  { timeout: 3000 },
  async () => {
    const stream = streamFixture();
    const { gateway, requests } = mockGateway(stream.response);
    const previews: string[] = [];
    const firstArrived = deferred();
    const secondArrived = deferred();
    const pending = requestImages(gateway, {
      ...options,
      n: 2,
      onPreview(image) {
        assert.equal(image.mimeType, "image/png");
        previews.push(image.payload.data);
        (previews.length === 1 ? firstArrived : secondArrived).resolve();
      },
    });
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        if (previews.length === 0) firstArrived.reject(error);
        else secondArrived.reject(error);
      },
    );
    stream.write(": keepalive\r\n\r\n");
    const frame = partial(firstPreview, 1).replaceAll("\n", "\r\n");
    for (let index = 0; index < frame.length; index += 3)
      stream.write(frame.slice(index, index + 3));
    await firstArrived.promise;
    assert.deepEqual(previews, [firstPreview]);
    assert.equal(settled, false);

    stream.write(partial(secondPreview, 0));
    await secondArrived.promise;
    assert.equal(settled, false);
    assert.deepEqual(previews, [firstPreview, secondPreview]);
    stream.write(
      completed(firstResult) + completed(secondResult) + "data: [DONE]\n\n",
    );
    assert.deepEqual(
      (await pending).map(({ payload }) => payload.data),
      [firstResult, secondResult],
    );
    await stream.cancelled;
    assert.deepEqual(requests, [
      {
        route: "imageGenerations",
        body: { ...jsonBody, n: 2, ...streamingParams },
      },
    ]);
  },
);

test("edit SSE preserves the reference and returns a short completed batch at EOF", async () => {
  const frames = [
    "event: ping\ndata: ping\n\n",
    "event: image_edit.partial_image\n",
    "data: {\n",
    `data: \"b64_json\": ${JSON.stringify(firstPreview)},\n`,
    'data: "partial_image_index": 0}\n\n',
    `data: ${JSON.stringify({ type: "image_edit.completed", b64_json: firstResult })}\n\n`,
  ];
  const { gateway, requests } = mockGateway(
    new Response(frames.join(""), { headers: streamHeaders }),
  );
  const previews: string[] = [];
  const result = await requestImages(gateway, {
    ...options,
    n: 3,
    size: "1024x1024",
    references: [imagePartFromBytes(tinyPng)],
    onPreview: (image) => previews.push(image.payload.data),
  });
  assert.deepEqual(previews, [firstPreview]);
  assert.deepEqual(
    result.map(({ payload }) => payload.data),
    [firstResult],
  );
  assert.deepEqual(requests, [
    {
      route: "imageEdits",
      body: {
        ...jsonBody,
        n: 3,
        size: "1024x1024",
        images: [
          { image_url: `data:image/png;base64,${tinyPng.toString("base64")}` },
        ],
        ...streamingParams,
      },
    },
  ]);
});

test(
  "abort cancels a stream stalled after a preview",
  { timeout: 3000 },
  async () => {
    const stream = streamFixture();
    const { gateway, requests } = mockGateway(stream.response);
    const arrived = deferred();
    const abort = new AbortController();
    const pending = requestImages(gateway, {
      ...options,
      signal: abort.signal,
      onPreview: () => arrived.resolve(),
    });
    const error = new Error("stop image request");
    const rejected = assert.rejects(
      pending,
      (reason: unknown) => reason === error,
    );
    stream.write(partial(firstPreview));
    await arrived.promise;
    // Let the decoder consume the available data and wait for the next chunk.
    await new Promise<void>((resolve) => setImmediate(resolve));
    abort.abort(error);
    await rejected;
    await stream.cancelled;
    assert.equal(requests.length, 1);
  },
);

test("an accepted stream reports provider errors, invalid frames, and exhausted budgets", async (t) => {
  const cases = [
    [
      "error event",
      'event: error\ndata: {"message":"streaming is not supported"}\n\n',
      /stream failed: streaming is not supported/,
    ],
    [
      "typed error after a completion",
      completed(firstResult) +
        'data: {"type":"error","error":{"message":"generation failed"}}\n\n',
      /stream failed: generation failed/,
    ],
    ["preview only", partial(firstPreview), /without a completed image/],
    ["sentinel only", "data: [DONE]\n\n", /without a completed image/],
    [
      "unfinished frame",
      completed(firstResult).slice(0, -2),
      /incomplete event/,
    ],
    ["invalid JSON", "data: {broken}\n\n", /invalid JSON/],
    ["invalid preview", partial("not a PNG"), /INVALID_IMAGE/],
    ["invalid completion", completed("dGV4dA=="), /INVALID_IMAGE/],
    ["too many previews", partial(firstPreview).repeat(3), /too many previews/],
    [
      "too many completions",
      completed(firstResult) + completed(secondResult),
      /more than 1 images/,
    ],
  ] as const;
  for (const [name, fixture, error] of cases) {
    await t.test(name, async () => {
      const { gateway, requests } = mockGateway(
        new Response(fixture, { headers: streamHeaders }),
      );
      const previews: string[] = [];
      await assert.rejects(
        requestImages(gateway, {
          ...options,
          onPreview: (image) => previews.push(image.payload.data),
        }),
        error,
      );
      assert.ok(previews.every((image) => image === firstPreview));
      assert.ok(previews.length <= streamingParams.partial_images);
      assert.equal(requests.length, 1);
    });
  }
});

test(
  "oversized stream images and buffered frames are rejected",
  { timeout: 5000 },
  async () => {
    const maxBytes = imageDefaults.maxAttachmentImageBytes;
    const textChunkBytes = 12 + "Label\0".length;
    const oversized = pngWithLabel(
      "A".repeat(maxBytes + 1 - tinyPng.length - textChunkBytes),
    );
    assert.equal(Buffer.byteLength(oversized, "base64"), maxBytes + 1);
    for (const frame of [partial(oversized), completed(oversized)]) {
      const { gateway } = mockGateway(
        new Response(frame, { headers: streamHeaders }),
      );
      await assert.rejects(
        requestImages(gateway, {
          ...options,
          onPreview: () => assert.fail("unexpected preview"),
        }),
        /INVALID_IMAGE/,
      );
    }
    const stream = streamFixture();
    const { gateway } = mockGateway(stream.response);
    const pending = requestImages(gateway, {
      ...options,
      onPreview: () => assert.fail("unexpected preview"),
    });
    stream.write(
      `data: ${"x".repeat(4 * Math.ceil(maxBytes / 3) + 128 * 1024)}`,
    );
    await assert.rejects(pending, /Exceeded max buffer size/i);
    await stream.cancelled;
  },
);

test("explicit streaming rejections retry once as JSON with the same batch size", async (t) => {
  const cases = [
    [
      "stream from structured error",
      () =>
        Response.json(
          { error: { param: "stream", code: "unsupported_parameter" } },
          { status: 400 },
        ),
    ],
    [
      "partial_images from provider error",
      () =>
        Response.json(
          {
            error: {
              message: "Unrecognized request argument supplied: partial_images",
            },
          },
          { status: 400 },
        ),
    ],
    [
      "streaming from plain text",
      () =>
        new Response("Streaming is not supported for this model.", {
          status: 422,
        }),
    ],
  ] as const;
  for (const [name, rejection] of cases) {
    await t.test(name, async () => {
      const { gateway, requests } = mockGateway(
        rejection(),
        Response.json({ data: [{ b64_json: firstResult }] }),
      );
      const result = await requestImages(gateway, {
        ...options,
        n: 4,
        onPreview: () => assert.fail("unexpected preview"),
      });
      assert.deepEqual(
        result.map(({ payload }) => payload.data),
        [firstResult],
      );
      assert.deepEqual(requests, [
        {
          route: "imageGenerations",
          body: { ...jsonBody, n: 4, ...streamingParams },
        },
        { route: "imageGenerations", body: { ...jsonBody, n: 4 } },
      ]);
    });
  }
  const { gateway, requests } = mockGateway(
    cases[0][1](),
    cases[0][1](),
    cases[0][1](),
  );
  await assert.rejects(
    requestImages(gateway, { ...options, onPreview() {} }),
    /HTTP 400/,
  );
  assert.equal(requests.length, 2);
  await assert.rejects(requestImages(gateway, options), /HTTP 400/);
  assert.equal(requests.length, 3);
});

test("ambiguous failures do not retry image requests", async (t) => {
  const cases = [
    [
      "unrelated parameter",
      () =>
        Response.json(
          {
            error: {
              param: "size",
              code: "unsupported_parameter",
              message: "Unsupported parameter: size",
            },
          },
          { status: 400 },
        ),
      /Unsupported parameter: size/,
    ],
    [
      "generic bad request",
      () => new Response("Invalid image request", { status: 400 }),
      /Invalid image request/,
    ],
    [
      "truncated error response",
      () =>
        new Response(`Streaming is not supported. ${"x".repeat(16 * 1024)}`, {
          status: 400,
        }),
      /HTTP 400/,
    ],
    [
      "SSE error response",
      () =>
        new Response(
          'event: error\ndata: {"message":"Streaming is not supported."}\n\n',
          { status: 400, headers: streamHeaders },
        ),
      /HTTP 400/,
    ],
    [
      "server failure",
      () => new Response("Streaming is not supported.", { status: 500 }),
      /HTTP 500/,
    ],
    [
      "transport failure",
      () => new Error("connection lost"),
      /connection lost/,
    ],
  ] as const;
  for (const [name, reply, error] of cases) {
    await t.test(name, async () => {
      const { gateway, requests } = mockGateway(reply());
      await assert.rejects(
        requestImages(gateway, { ...options, onPreview() {} }),
        error,
      );
      assert.equal(requests.length, 1);
    });
  }
});

test("JSON responses work with or without a preview callback", async () => {
  const reply = () => Response.json({ data: [{ b64_json: firstResult }] });
  const { gateway, requests } = mockGateway(reply(), reply());
  const original = await requestImages(gateway, { ...options, size: "auto" });
  const streamed = await requestImages(gateway, {
    ...options,
    n: 2,
    onPreview: () => assert.fail("unexpected preview"),
  });
  assert.deepEqual(original, streamed);
  assert.deepEqual(
    streamed.map(({ payload }) => payload.data),
    [firstResult],
  );
  assert.deepEqual(requests, [
    { route: "imageGenerations", body: jsonBody },
    {
      route: "imageGenerations",
      body: { ...jsonBody, n: 2, ...streamingParams },
    },
  ]);

  const excess = mockGateway(
    Response.json({
      data: [{ b64_json: firstResult }, { b64_json: secondResult }],
    }),
  );
  await assert.rejects(
    requestImages(excess.gateway, options),
    /2 images for a request of 1/,
  );
});
