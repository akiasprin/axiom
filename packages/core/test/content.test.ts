import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";
import { imageDefaults } from "@axiom/settings";
import {
  detectImageMime,
  imagePartFromBytes,
  prepareResponsePayload,
  requestImages,
  ToolRegistry,
  truncateContentText,
  validateContent,
  validateToolResult,
  type ModelConfig,
  type ToolResult,
} from "../src/index.ts";

const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);
const image = imagePartFromBytes(tinyPng);

function paddedPng(size: number) {
  const chunk = Buffer.alloc(size - tinyPng.length, 0x20);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write("tEXtComment\0", 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const bytes = Buffer.concat([
    tinyPng.subarray(0, -12),
    chunk,
    tinyPng.subarray(-12),
  ]);
  return {
    ...image,
    payload: {
      kind: "inline" as const,
      encoding: "base64" as const,
      data: bytes.toString("base64"),
    },
  };
}

test("image content keeps text-image-text order in Responses input and tool output", async () => {
  const mixed = [
    { kind: "text" as const, text: "before ".repeat(6) },
    image,
    { kind: "text" as const, text: " after".repeat(6) },
  ];
  const summary = validateContent(mixed);
  assert.equal(summary.imageCount, 1);
  assert.equal(summary.imageBytes, tinyPng.length);
  const body = JSON.parse(
    prepareResponsePayload(
      { id: "vision", baseUrl: "https://example.test/v1", apiKey: "key" },
      {
        input: [
          { role: "user", content: mixed },
          { type: "function_call_output", call_id: "call-1", output: mixed },
        ],
      },
    ),
  );
  assert.deepEqual(
    body.input[0].content.map((part: { type: string }) => part.type),
    ["input_text", "input_image", "input_text"],
  );
  assert.deepEqual(
    body.input[1].output.map((part: { type: string }) => part.type),
    ["input_text", "input_image", "input_text"],
  );
  assert.equal(
    body.input[0].content[1].image_url,
    `data:image/png;base64,${tinyPng.toString("base64")}`,
  );
  assert.equal(body.input[1].call_id, "call-1");

  const registry = new ToolRegistry().register({
    name: "picture",
    description: "picture",
    parameters: { type: "object" },
    maxOutputChars: 40,
    execute: () => ({ content: mixed }),
  });
  const { result } = await registry.execute("picture", "{}", {
    connectedDirs: [process.cwd()],
    tempDir: "/tmp",
    turn: 1,
  });
  assert.equal(result.truncated, true);
  assert.ok(Array.isArray(result.content));
  assert.deepEqual(
    result.content.filter((part) => part.kind === "image"),
    [image],
  );
  const imageIndex = result.content.findIndex((part) => part.kind === "image");
  assert.ok(imageIndex > 0 && imageIndex < result.content.length - 1);
  assert.match(
    result.content
      .filter((part) => part.kind === "text")
      .map((part) => part.text)
      .join(""),
    /truncated/,
  );
  assert.ok(
    result.content
      .filter((part) => part.kind === "text")
      .reduce((sum, part) => sum + part.text.length, 0) <= 40,
  );
  const direct = truncateContentText(mixed, 40);
  assert.ok(Array.isArray(direct.content));
});

test("invalid images, unsupported references, and image budgets fail before request", () => {
  assert.throws(
    () => imagePartFromBytes(new Uint8Array(imageDefaults.maxImageBytes + 1)),
    /IMAGE_TOO_LARGE/,
  );
  assert.throws(
    () => validateContent([{ ...image, mimeType: "image/jpeg" }]),
    /MIME/,
  );
  assert.throws(
    () =>
      validateContent([
        {
          ...image,
          payload: { kind: "inline", encoding: "base64", data: "!!!!" },
        },
      ]),
    /Base64/,
  );
  assert.throws(
    () =>
      validateContent([
        {
          ...image,
          payload: {
            kind: "external",
            reference: { kind: "url", url: "https://example.test/a.png" },
          },
        },
      ]),
    /EXTERNAL_IMAGE_UNSUPPORTED/,
  );
  assert.throws(
    () =>
      validateContent(
        Array.from(
          { length: imageDefaults.maxImagesPerMessage + 1 },
          () => image,
        ),
      ),
    /IMAGE_BUDGET_EXCEEDED/,
  );
  assert.throws(
    () =>
      prepareResponsePayload(
        {
          id: "text",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
          supportsImages: false,
        },
        {
          input: [{ role: "user", content: [image] }],
        },
      ),
    /IMAGE_INPUT_UNSUPPORTED/,
  );
});

test("static GIF is accepted and a second frame is rejected", () => {
  const still = Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64");
  assert.equal(detectImageMime(still), "image/gif");
  const animated = Buffer.concat([
    still.subarray(0, -1),
    still.subarray(13, -1),
    Buffer.from([0x3b]),
  ]);
  assert.equal(detectImageMime(animated), null);
});

test("image byte views preserve offsets and cached validation notices changed content", () => {
  const wrapped = Buffer.concat([Buffer.from([0]), tinyPng, Buffer.from([0])]);
  const part = imagePartFromBytes(wrapped.subarray(1, -1));
  assert.equal(part.payload.kind, "inline");
  if (part.payload.kind !== "inline") return;
  assert.equal(part.payload.data, tinyPng.toString("base64"));
  assert.equal(validateContent([part]).imageBytes, tinyPng.length);
  part.payload.data = "!!!!";
  assert.throws(() => validateContent([part]), /Base64/);
});

test("tool result attachments allow larger images within the combined budget", async () => {
  const generated = paddedPng(imageDefaults.maxAttachmentImageBytes);
  const raw = { content: "Generated image", attachments: [generated] };
  assert.deepEqual(validateToolResult(raw), {
    textChars: raw.content.length,
    imageCount: 0,
    imageBytes: 0,
    mimeTypes: [],
  });
  assert.throws(
    () => validateToolResult({ ...raw, content: [image] }),
    /IMAGE_BUDGET_EXCEEDED/,
  );
  assert.deepEqual(
    validateToolResult({ content: [image], attachments: [image] }),
    validateContent([image]),
  );
  assert.deepEqual(
    validateToolResult({ content: [image], attachments: [] }),
    validateContent([image]),
  );

  const registry = new ToolRegistry().register({
    name: "generated_picture",
    description: "test",
    parameters: { type: "object" },
    execute: () => raw,
  });
  const { result } = await registry.execute("generated_picture", "{}", {
    connectedDirs: [process.cwd()],
    tempDir: "/tmp",
    turn: 1,
  });
  assert.equal(result.content, raw.content);
  assert.deepEqual(result.attachments, raw.attachments);
});

test("cached attachment validation preserves the smaller model-visible limit", () => {
  // With Base64 padding, this size and the ordinary maximum have the same encoded length.
  const larger = paddedPng(imageDefaults.maxImageBytes + 1);
  validateToolResult({ content: "Generated image", attachments: [larger] });
  assert.throws(
    () => validateToolResult({ content: [larger] }),
    /INVALID_IMAGE/,
  );
});

test("tool result attachments require an array of valid images at runtime", () => {
  for (const attachments of [
    null,
    "",
    { length: 0 },
    [null],
    new Array(1),
    [{ kind: "text", text: "not an image" }],
  ]) {
    assert.throws(
      () =>
        validateToolResult({
          content: "text",
          attachments: attachments as ToolResult["attachments"],
        }),
      /INVALID_CONTENT/,
    );
  }
  const malformed = {
    ...image,
    mimeType: null,
    payload: { kind: "inline", encoding: "base64", data: "aaaa" },
  } as unknown as NonNullable<ToolResult["attachments"]>[number];
  assert.throws(
    () => validateToolResult({ content: "text", attachments: [malformed] }),
    /INVALID_IMAGE: MIME/,
  );
});

test("Images edits keep reference order and enforce the reference byte budget", async () => {
  const generated = paddedPng(imageDefaults.maxAttachmentImageBytes);
  let requests = 0;
  const model: ModelConfig = {
    id: "vision",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
    async transport(request) {
      requests++;
      assert.equal(request.route, "imageEdits");
      assert.ok("body" in request);
      assert.deepEqual(JSON.parse(request.body), {
        model: "image",
        prompt: "Edit these references",
        n: 1,
        output_format: "png",
        images: [
          { image_url: `data:image/png;base64,${generated.payload.data}` },
          { image_url: `data:image/png;base64,${tinyPng.toString("base64")}` },
        ],
      });
      return Response.json({
        data: [{ b64_json: tinyPng.toString("base64") }],
      });
    },
  };
  const options = { model: "image", prompt: "Edit these references", n: 1 };
  const attachments = await requestImages(model, {
    ...options,
    references: [generated, image],
  });
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0]?.payload.data, tinyPng.toString("base64"));
  await assert.rejects(
    requestImages(model, { ...options, references: [generated, generated] }),
    /IMAGE_BUDGET_EXCEEDED/,
  );
  assert.equal(requests, 1);
  assert.throws(
    () =>
      prepareResponsePayload(model, {
        input: [{ role: "user", content: [generated] }],
      }),
    /INVALID_IMAGE/,
  );
});

test("registry rejects over-budget image results without returning partial images", async () => {
  const registry = new ToolRegistry().register({
    name: "too_many_images",
    description: "test",
    parameters: { type: "object" },
    execute: () => ({
      content: [image],
      attachments: Array.from(
        { length: imageDefaults.maxImagesPerToolResult },
        () => image,
      ),
    }),
  });
  const { result } = await registry.execute("too_many_images", "{}", {
    connectedDirs: [process.cwd()],
    tempDir: "/tmp",
    turn: 1,
  });
  assert.equal(result.isError, true);
  assert.equal(typeof result.content, "string");
  assert.match(result.content as string, /IMAGE_BUDGET_EXCEEDED/);
  assert.equal(result.attachments, undefined);
});

test("plain text truncation preserves the error at the end", () => {
  const result = truncateContentText(
    `startup ${"x".repeat(100)}\nFAILED: final assertion`,
    48,
  );
  assert.equal(result.truncated, true);
  assert.match(result.content as string, /^start/);
  assert.match(result.content as string, /FAILED: final assertion$/);
  assert.equal((result.content as string).length, 48);
});

test("registry preserves safe text output and execution outcome when media exceeds budget", async () => {
  const registry = new ToolRegistry().register({
    name: "checked_with_oversized_media",
    description: "test",
    parameters: { type: "object" },
    execute: () => ({
      content: [
        { kind: "text", text: '{"ok":true,"completed":2,"total":2}' },
        image,
      ],
      attachments: Array.from(
        { length: imageDefaults.maxImagesPerToolResult },
        () => image,
      ),
      meta: { completed: 2 },
    }),
  });
  const { result } = await registry.execute(
    "checked_with_oversized_media",
    "{}",
    {
      connectedDirs: [process.cwd()],
      tempDir: "/tmp",
      turn: 1,
    },
  );
  assert.equal(result.isError, undefined);
  assert.equal(typeof result.content, "string");
  assert.match(
    result.content as string,
    /\{"ok":true,"completed":2,"total":2\}/,
  );
  assert.match(result.content as string, /IMAGE_BUDGET_EXCEEDED/);
  assert.equal(result.attachments, undefined);
  assert.equal(result.meta?.completed, 2);
});
