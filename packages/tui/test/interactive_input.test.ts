import assert from "node:assert/strict";
import test from "node:test";
import { imagePartFromBytes } from "@axiom/core";
import { prepareResponsePayload } from "../../core/src/provider.ts";
import { ImageDraft } from "../src/terminal/image_input.ts";

const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

test("pasted image markers preserve their positions in the outgoing message", async () => {
  const draft = new ImageDraft();
  const image = imagePartFromBytes(tinyPng);
  const first = draft.paste(async () => image);
  const second = draft.paste(async () => image);
  assert.equal(first, "[Image 1]");
  assert.equal(second, "[Image 2]");

  const content = await draft.compose(
    `before ${first} between ${second} after`,
  );
  assert.ok(Array.isArray(content));
  assert.deepEqual(
    content.map((part) => part.kind),
    ["text", "image", "text", "image", "text"],
  );
  const payload = JSON.parse(
    prepareResponsePayload(
      { id: "vision", baseUrl: "http://localhost/v1", apiKey: "test" },
      {
        input: [{ role: "user", content }],
      },
    ),
  );
  assert.deepEqual(
    payload.input[0].content.map((part: { type: string }) => part.type),
    ["input_text", "input_image", "input_text", "input_image", "input_text"],
  );
  assert.equal(
    payload.input[0].content[1].image_url,
    `data:image/png;base64,${tinyPng.toString("base64")}`,
  );
  assert.equal(payload.input[0].content[0].text, "before ");
  assert.equal(payload.input[0].content[2].text, " between ");
});

test("deleting a marker removes its image from the message", async () => {
  const draft = new ImageDraft();
  draft.paste(async () => imagePartFromBytes(tinyPng));
  assert.equal(
    await draft.compose("text without the marker"),
    "text without the marker",
  );
});

test("an image can be the whole user message", async () => {
  const draft = new ImageDraft();
  const marker = draft.paste(async () => imagePartFromBytes(tinyPng));
  const content = await draft.compose(marker);
  assert.ok(Array.isArray(content));
  assert.deepEqual(
    content.map((part) => part.kind),
    ["image"],
  );
});

test("a failed clipboard read can be removed without losing typed text", async () => {
  const draft = new ImageDraft();
  let visibleError = "";
  const marker = draft.paste(
    async () => {
      throw new Error("clipboard unavailable");
    },
    (error) => {
      visibleError = error.message;
    },
  );
  await assert.rejects(
    draft.compose(`describe ${marker} please`),
    /clipboard unavailable/,
  );
  assert.equal(visibleError, "clipboard unavailable");
  assert.equal(
    draft.removeFailedMarkers(`describe ${marker} please`),
    "describe  please",
  );
});
