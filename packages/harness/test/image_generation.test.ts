import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { crc32 } from "node:zlib";
import {
  imagePartFromBytes,
  ToolRegistry,
  type ModelConfig,
} from "@axiom/core";
import { imageDefaults } from "@axiom/settings";
import { Agent } from "../src/agent/agent.ts";
import type { AgentEvent } from "../src/agent/agent_types.ts";
import { ExtensionHost } from "../src/extensions/host.ts";
import { createImageGenerationExtension } from "../src/extensions/image_generation.ts";
import {
  generatedImagePath,
  saveGeneratedImage,
} from "../src/session/generated_images.ts";
import { SessionStore } from "../src/session/session.ts";
import { createViewImageTool } from "../src/tools/files/view_image.ts";
import { completedResponse } from "./helpers.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);
const pngBase64 = png.toString("base64");

function pngWithSize(size: number): Buffer {
  // Insert a valid ancillary text chunk before IEND.
  const chunk = Buffer.alloc(size - png.length, 0x61);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write("tEXt", 4);
  chunk.write("Comment\0", 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

function eventStream(events: unknown[]): string {
  return events
    .map(
      (event) =>
        `event: ${(event as { type: string }).type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
    )
    .join("");
}

type ImagesRoute = "/v1/images/generations" | "/v1/images/edits";
type GatewayBody = Record<string, unknown>;

async function imageGenerationGateway(
  t: TestContext,
  handlers: {
    chat?: (body: GatewayBody) => unknown[];
    images?: (route: ImagesRoute, body: GatewayBody) => unknown;
  },
) {
  const requests: {
    route: "/v1/responses" | ImagesRoute;
    body: GatewayBody;
  }[] = [];
  const errors: unknown[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        assert.equal(req.method, "POST");
        assert.equal(req.headers.authorization, "Bearer image-fixture-key");
        assert.equal(req.headers["content-type"], "application/json");
        const parsed = JSON.parse(body) as GatewayBody;
        const route = req.url;
        if (route === "/v1/responses") {
          requests.push({ route, body: parsed });
          assert.ok(handlers.chat, "Unexpected chat request");
          const events = handlers.chat(parsed);
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(eventStream(events));
        } else {
          assert.ok(
            route === "/v1/images/generations" || route === "/v1/images/edits",
            `Unexpected fixture route ${route}`,
          );
          requests.push({ route, body: parsed });
          assert.ok(handlers.images, "Unexpected Images request");
          const result = handlers.images(route, parsed);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        }
      } catch (error) {
        errors.push(error);
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end(String(error));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.deepEqual(errors, []);
  });
  const { port } = server.address() as AddressInfo;
  const model = {
    id: "controller-model",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "image-fixture-key",
  };
  return { requests, model };
}

function functionCall(callId: string, args: Record<string, unknown>) {
  return {
    type: "function_call",
    call_id: callId,
    name: "generate_image",
    arguments: JSON.stringify(args),
  };
}

function completed(output: unknown[]): unknown[] {
  return [
    {
      type: "response.completed",
      response: {
        status: "completed",
        output,
        usage: { input_tokens: 2, output_tokens: 1 },
      },
    },
  ];
}

function imageResponse(...images: Buffer[]) {
  return {
    data: images.map((image) => ({ b64_json: image.toString("base64") })),
  };
}

function imageUrl(image: Buffer) {
  return { image_url: `data:image/png;base64,${image.toString("base64")}` };
}

function generatedImages(session: SessionStore) {
  return session
    .getConversationHistory()
    .flatMap((entry) => entry.generatedImages ?? []);
}

test("one Images request persists a batch, completes without text, and edits ordered references after resume", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-image-generation-"));
  const sessionsDir = path.join(root, "sessions");
  const referencePath = path.join(root, "reference.png");
  const referencePng = pngWithSize(png.length + 32);
  const followUpPng = pngWithSize(png.length + 64);
  writeFileSync(referencePath, referencePng);
  let session = SessionStore.create({
    connectedDirs: [root],
    modelId: "controller-model",
    permission: "read-only",
    sessionsDir,
  });
  t.after(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });

  const firstPng = pngWithSize(6 * 1024 * 1024);
  const secondPng = pngWithSize(firstPng.length + 1);
  const [firstPortrait, latestEditPrompt, combinedPrompt] = [
    "Generate two portraits.",
    "Keep the character and change only the background.",
    "Combine these selected references.",
  ];
  let chatRequest = 0;
  const imageIds: string[] = [];
  const { model, requests } = await imageGenerationGateway(t, {
    chat() {
      switch (++chatRequest) {
        case 1:
          return completed([
            functionCall("image-batch", {
              prompt: firstPortrait,
              size: "1024x1536",
              n: 2,
            }),
          ]);
        case 3:
          return completed([
            functionCall("image-edit-latest", {
              prompt: latestEditPrompt,
              references: ["latest_generated"],
              n: 2,
            }),
          ]);
        case 5:
          return completed([
            functionCall("image-edit-references", {
              prompt: combinedPrompt,
              size: "auto",
              references: [
                imageIds[1],
                "attachment:1",
                referencePath,
                imageIds[0],
              ],
            }),
          ]);
        default:
          return completed([]);
      }
    },
    images(route, body) {
      if (route === "/v1/images/generations")
        return imageResponse(firstPng, secondPng);
      return body.prompt === latestEditPrompt || body.n === 3
        ? imageResponse(png, referencePng)
        : imageResponse(followUpPng);
    },
  });
  const extensions = new ExtensionHost([
    createImageGenerationExtension({ model, getSession: () => session }),
  ]);
  await extensions.setEnabled("image-generation", true);
  const registry = extensions.snapshot().registry;
  const run = (prompt: Parameters<Agent["run"]>[0]) =>
    new Agent(
      {
        model,
        systemPrompt: "Generate the requested images.",
        connectedDirs: [root],
        tempDir: session.header.tempDir,
      },
      registry,
    ).run(prompt, { recovery: { session } });

  const initial = await run("Generate two candidates.");
  assert.equal(initial.stopReason, "final_answer");
  assert.deepEqual(
    requests.map(({ route }) => route),
    ["/v1/responses", "/v1/images/generations", "/v1/responses"],
  );
  assert.deepEqual(requests[1]!.body, {
    model: "gpt-image-2",
    prompt: firstPortrait,
    n: 2,
    output_format: "png",
    size: "1024x1536",
    stream: true,
    partial_images: 2,
  });

  const generated = generatedImages(session);
  assert.equal(generated.length, 2);
  imageIds.push(...generated.map((image) => image.id));
  assert.notEqual(imageIds[0], imageIds[1]);
  for (const [index, expected] of [firstPng, secondPng].entries()) {
    const image = generated[index]!;
    assert.deepEqual(readFileSync(image.path), expected);
    assert.equal(image.bytes, expected.length);
    assert.equal(session.getGeneratedImage(image.id)?.id, image.id);
    assert.deepEqual(session.readGeneratedImage(image.id)?.buffer, expected);
    assert.deepEqual(
      (await session.readGeneratedImageAsync(image.id))?.buffer,
      expected,
    );
  }
  const journal = readFileSync(session.filePath, "utf8");
  assert.ok(journal.length < 32_768);
  const saved = journal
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((row) => row.type === "tool_result" && row.callId === "image-batch");
  const savedLines = generated.map(
    ({ id, path }) => `Generated image ${id}. Saved to ${path}`,
  );
  assert.deepEqual(
    saved?.result.generatedImages,
    generated.map(({ id, mimeType, bytes }) => ({ id, mimeType, bytes })),
  );
  assert.equal(saved?.result.attachments, undefined);
  assert.equal(saved?.result.content, savedLines.join("\n"));
  assert.deepEqual(session.getRewindHistory(), [
    {
      number: 1,
      preview: "Generate two candidates.",
      responsePreview: `[Generated image ${generated[0]!.id}]`,
    },
  ]);
  const terminal = session.getConversationHistory({ terminal: true });
  assert.equal(
    terminal.some((entry) => "role" in entry && entry.role === "assistant"),
    false,
  );
  const batch = terminal.find(
    (entry) => "type" in entry && entry.type === "tool_result",
  );
  assert.equal(batch?.summary?.imageCount, 2);
  assert.equal(batch?.summary?.outputPreview, savedLines.join("\n"));
  const listed = SessionStore.list(sessionsDir)[0];
  assert.equal(listed?.imageCount, 2);
  assert.equal(listed?.imageBytes, firstPng.length + secondPng.length);
  assert.equal(session.getGeneratedImage()?.id, imageIds[1]);
  assert.doesNotMatch(JSON.stringify(requests[2]!.body), /data:image\//);

  session.close();
  session = SessionStore.open(session.filePath, { sessionsDir, writer: true });
  assert.deepEqual(generatedImages(session), generated);
  const edited = await run("Use the second image and replace its background.");
  assert.equal(edited.stopReason, "final_answer");
  assert.deepEqual(requests[4], {
    route: "/v1/images/edits",
    body: {
      model: "gpt-image-2",
      prompt: latestEditPrompt,
      n: 2,
      output_format: "png",
      images: [imageUrl(secondPng)],
      stream: true,
      partial_images: 2,
    },
  });
  assert.doesNotMatch(JSON.stringify(requests[5]!.body), /data:image\//);
  assert.notEqual(session.getGeneratedImage()?.id, imageIds[1]);

  const attached = imagePartFromBytes(png);
  const combined = await run([
    {
      kind: "text",
      text: "Edit using the uploaded, local, and original generated references.",
    },
    attached,
  ]);
  assert.equal(combined.stopReason, "final_answer");
  const combinedBody = {
    model: "gpt-image-2",
    prompt: combinedPrompt,
    n: 3,
    output_format: "png",
    images: [secondPng, png, referencePng, firstPng].map(imageUrl),
    stream: true,
    partial_images: 2,
  };
  assert.deepEqual(requests.slice(7, 9), [
    { route: "/v1/images/edits", body: combinedBody },
    { route: "/v1/images/edits", body: { ...combinedBody, n: 1 } },
  ]);
  assert.equal(requests.length, 10);
  const all = generatedImages(session);
  assert.equal(all.length, 7);
  assert.deepEqual(
    all.slice(4).map((image) => readFileSync(image.path)),
    [png, referencePng, followUpPng],
  );

  const beforeRejectedReference = requests.length;
  const rejected = await registry.execute(
    "generate_image",
    JSON.stringify({
      prompt: "Missing reference",
      references: ["attachment:2"],
    }),
    {
      connectedDirs: [root],
      tempDir: session.header.tempDir,
      turn: 1,
      callId: "missing-reference",
    },
  );
  assert.equal(rejected.result.isError, true);
  assert.match(
    String(rejected.result.content),
    /Image reference is unavailable: attachment:2/,
  );
  assert.equal(requests.length, beforeRejectedReference);

  session.rewindToUserMessage(2);
  assert.deepEqual(generatedImages(session), generated);
  assert.ok(all.slice(0, 2).every((image) => existsSync(image.path)));
  for (const image of all.slice(2)) {
    assert.equal(existsSync(image.path), false);
    assert.equal(session.getGeneratedImage(image.id), undefined);
  }
  assert.equal(session.getGeneratedImage()?.id, imageIds[1]);
  session.rewindToUserMessage(1);
  assert.deepEqual(generatedImages(session), []);
  assert.ok(generated.every((image) => !existsSync(image.path)));
});

test(
  "image previews reach agent subscribers before final output and stay out of session history",
  { timeout: 5_000 },
  async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "axiom-image-preview-"));
    const session = SessionStore.create({
      connectedDirs: [root],
      modelId: "controller-model",
      permission: "read-only",
      sessionsDir: root,
    });
    t.after(() => {
      session.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(session.header.tempDir, { recursive: true, force: true });
    });
    const callId = "preview-image";
    const previewPng = pngWithSize(300);
    let chatRequests = 0;
    const encoder = new TextEncoder();
    let imageStream: ReadableStreamDefaultController<Uint8Array>;
    const model: ModelConfig = {
      id: "controller-model",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "image-fixture-key",
      async transport(request) {
        if (request.route === "responses") {
          const outputs =
            chatRequests++ === 0
              ? [functionCall(callId, { prompt: "Draw a cat", n: 1 })]
              : [];
          assert.doesNotMatch(request.body, /b64_json|tool_image_preview/);
          return new Response(eventStream(completed(outputs)), {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        assert.equal(request.route, "imageGenerations");
        assert.equal(JSON.parse(request.body).stream, true);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              imageStream = controller;
              controller.enqueue(
                encoder.encode(
                  eventStream([
                    {
                      type: "image_generation.partial_image",
                      partial_image_index: 0,
                      b64_json: previewPng.toString("base64"),
                    },
                  ]),
                ),
              );
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    };
    const extension = createImageGenerationExtension({
      model,
      getSession: () => session,
    });
    const agent = new Agent(
      {
        model,
        systemPrompt: "Generate the requested image.",
        connectedDirs: [root],
        tempDir: session.header.tempDir,
      },
      new ToolRegistry().register(extension.tools()[0]!),
    );
    let resolvePreview!: (event: AgentEvent) => void;
    const preview = new Promise<AgentEvent>((resolve) => {
      resolvePreview = resolve;
    });
    const unsubscribe = agent.subscribe((event) => {
      if (event.type === "tool_image_preview") resolvePreview(event);
    });
    t.after(unsubscribe);
    const run = agent.run("Generate an image", {
      recovery: { session },
      signal: t.signal,
    });
    const event = await Promise.race([preview, run.then(() => undefined)]);
    assert.equal(event?.type, "tool_image_preview");
    assert.equal(event.call.id, callId);
    assert.equal(event.preview.index, 0);
    assert.equal(event.preview.image.mimeType, "image/png");
    assert.equal(
      event.preview.image.payload.data,
      previewPng.toString("base64"),
    );
    assert.equal(session.getGeneratedImage(), undefined);
    assert.doesNotMatch(
      readFileSync(session.filePath, "utf8"),
      /tool_image_preview/,
    );

    imageStream!.enqueue(
      encoder.encode(
        eventStream([
          {
            type: "image_generation.completed",
            b64_json: pngBase64,
          },
        ]),
      ),
    );
    imageStream!.close();
    assert.equal((await run).stopReason, "final_answer");
    const saved = session.getGeneratedImage();
    assert.ok(saved);
    assert.deepEqual(readFileSync(saved.path), png);
    assert.deepEqual(readdirSync(path.dirname(saved.path)), [
      `${saved.id}.png`,
    ]);
    assert.doesNotMatch(
      readFileSync(session.filePath, "utf8"),
      /tool_image_preview/,
    );
  },
);

test("a saved image outside the workspace can be viewed immediately and edited by path after resume", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-session-images-"));
  const project = path.join(root, "project");
  const sessionsDir = path.join(root, "sessions");
  mkdirSync(project);
  let session = SessionStore.create({
    connectedDirs: [project],
    modelId: "test",
    permission: "read-only",
    sessionsDir,
    filePath: path.join(sessionsDir, "custom name.jsonl"),
  });
  t.after(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  let turn = 0;
  let saved = "";
  const edits: unknown[] = [];
  const model: ModelConfig = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
    async transport(request) {
      if (request.route === "imageGenerations")
        return Response.json(imageResponse(png));
      if (request.route === "imageEdits") {
        edits.push(JSON.parse(request.body).images);
        return Response.json(imageResponse(png));
      }
      assert.equal(request.route, "responses");
      switch (++turn) {
        case 1:
          return completedResponse([
            functionCall("generate", { prompt: "Draw a dot", n: 1 }),
          ]);
        case 2:
          saved = generatedImages(session)[0]!.path;
          return completedResponse([
            {
              type: "function_call",
              name: "view_image",
              call_id: "view",
              arguments: JSON.stringify({ path: saved }),
            },
          ]);
        case 4:
          return completedResponse([
            functionCall("edit", {
              prompt: "Color the dot",
              references: [saved],
              n: 1,
            }),
          ]);
        default:
          return completedResponse([]);
      }
    },
  };
  const extension = createImageGenerationExtension({
    model,
    getSession: () => session,
  });
  const registry = new ToolRegistry()
    .register(createViewImageTool())
    .register(extension.tools()[0]!);
  const run = () =>
    new Agent(
      {
        model,
        systemPrompt: "Use session images.",
        connectedDirs: session.connectedDirs,
        tempDir: session.header.tempDir,
      },
      registry,
    ).run("Draw", { recovery: { session } });
  const initial = await run();
  assert.equal(initial.stopReason, "final_answer", initial.error);
  assert.equal(path.dirname(saved), `${session.filePath}.images`);
  const viewed = initial.input.find(
    (item) =>
      "type" in item &&
      item.type === "function_call_output" &&
      item.call_id === "view",
  );
  assert.ok(
    viewed && "output" in viewed && Array.isArray(viewed.output),
    JSON.stringify(viewed),
  );
  assert.equal(viewed.output[1]?.payload.data, pngBase64);
  session.close();
  session = SessionStore.open(session.filePath, { sessionsDir, writer: true });
  assert.equal((await run()).stopReason, "final_answer");
  assert.deepEqual(edits, [[imageUrl(png)]]);
  assert.deepEqual(session.rememberedDirectories, []);
});

test("image generation accepts a scoped 10 MiB path reference and keeps the 5 MiB view limit", async (t) => {
  const fixtureDir = mkdtempSync(
    path.join(os.tmpdir(), "axiom-image-reference-"),
  );
  const root = path.join(fixtureDir, "connected");
  mkdirSync(root);
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "controller-model",
    permission: "read-only",
    sessionsDir: fixtureDir,
  });
  t.after(() => {
    session.close();
    rmSync(fixtureDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });

  const referencePath = path.join(root, "reference.png");
  const referencePng = pngWithSize(imageDefaults.maxAttachmentImageBytes);
  writeFileSync(referencePath, referencePng);
  const outsidePath = path.join(fixtureDir, "outside.png");
  writeFileSync(outsidePath, png);
  const symlinkPath = path.join(root, "outside-link.png");
  symlinkSync(outsidePath, symlinkPath);

  const { requests, model } = await imageGenerationGateway(t, {
    images: () => imageResponse(png),
  });
  const extension = createImageGenerationExtension({
    model,
    getSession: () => session,
  });
  const registry = new ToolRegistry()
    .register(createViewImageTool())
    .register(extension.tools()[0]!);
  const context = {
    connectedDirs: [root],
    tempDir: session.header.tempDir,
    turn: 1,
  };
  const generate = (...references: string[]) =>
    registry.execute(
      "generate_image",
      JSON.stringify({ prompt: "Edit the reference", n: 1, references }),
      { ...context, callId: "edit-reference" },
    );

  const { result: accepted } = await generate(referencePath);
  assert.equal(accepted.isError, undefined, String(accepted.content));
  assert.equal(accepted.attachments?.length, 1);
  assert.deepEqual(requests[0], {
    route: "/v1/images/edits",
    body: {
      model: "gpt-image-2",
      prompt: "Edit the reference",
      n: 1,
      output_format: "png",
      images: [imageUrl(referencePng)],
    },
  });

  const { result: viewed } = await registry.execute(
    "view_image",
    JSON.stringify({ path: referencePath }),
    context,
  );
  assert.equal(viewed.isError, true);
  assert.match(String(viewed.content), /IMAGE_TOO_LARGE.*5242880 bytes/);

  const otherReference = path.join(root, "other.png");
  writeFileSync(otherReference, pngWithSize(7 * 1024 * 1024));
  const { result: overBudget } = await generate(referencePath, otherReference);
  assert.equal(overBudget.isError, true);
  assert.match(
    String(overBudget.content),
    /IMAGE_BUDGET_EXCEEDED|16777216|16 MiB/i,
  );

  truncateSync(referencePath, referencePng.length + 1);
  for (const [reference, error] of [
    [referencePath, /IMAGE_TOO_LARGE.*10485760 bytes/],
    [outsidePath, /outside connected directories/],
    [symlinkPath, /outside connected directories/],
    [root, /IMAGE_NOT_FILE/],
  ] as const) {
    const { result } = await generate(reference);
    assert.equal(result.isError, true);
    assert.match(String(result.content), error);
  }
  assert.equal(requests.length, 1);
});

test("recovery restores an unprojected batch and both legacy single-image result formats", async (t) => {
  const secondPng = pngWithSize(png.length + 32);
  const { requests, model } = await imageGenerationGateway(t, {
    images: () => imageResponse(png, secondPng),
    chat(body) {
      assert.ok(Array.isArray(body.input));
      const outputs = body.input.filter(
        (item) => item.type === "function_call_output",
      );
      assert.equal(outputs[0].output, generatedResult.content);
      assert.equal(outputs[1].output, "Legacy sidecar saved");
      assert.equal(outputs[2].output, "Legacy inline image saved");
      assert.match(outputs[3].output, /^Bad result\n/);
      assert.match(outputs[3].output, /INVALID_IMAGE/);
      assert.equal(JSON.stringify(body).includes(pngBase64), false);
      return completed([]);
    },
  });
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-image-recovery-"));
  let session = SessionStore.create({
    connectedDirs: [root],
    modelId: "controller-model",
    permission: "read-only",
    sessionsDir: root,
  });
  t.after(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  session.appendItems([{ role: "user", content: "Make images" }]);
  const calls = [
    {
      id: "generated",
      name: "generate_image",
      argumentsJson: '{"prompt":"Make images","n":2}',
    },
    ...["legacy-sidecar", "legacy-inline"].map((id) => ({
      id,
      name: "generate_image",
      argumentsJson: '{"prompt":"Make an image"}',
    })),
    { id: "malformed", name: "fixture", argumentsJson: "{}" },
  ];
  const { id: turnId } = session.beginModelTurn(model, 1).request;
  session.saveModelResponse(turnId, {
    text: null,
    output: calls.map((call) => ({
      type: "function_call",
      call_id: call.id,
      name: call.name,
      arguments: call.argumentsJson,
    })),
    toolCalls: calls,
    usage: {
      rawPromptTokens: 0,
      netPromptTokens: 0,
      cachedTokens: 0,
      uncachedPromptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      effectiveBilledTokens: 0,
    },
    latencyMs: 0,
  });
  const [tool] = createImageGenerationExtension({
    model,
    getSession: () => session,
  }).tools();
  session.startToolCall(turnId, "generated");
  const { result: generatedResult } = await new ToolRegistry()
    .register(tool!)
    .execute("generate_image", calls[0]!.argumentsJson, {
      connectedDirs: [root],
      tempDir: session.header.tempDir,
      turn: 1,
      callId: "generated",
    });
  assert.equal(
    generatedResult.isError,
    undefined,
    String(generatedResult.content),
  );
  session.saveToolResult(turnId, "generated", generatedResult);

  const image = imagePartFromBytes(png);
  const sidecarId = "img_0123456789abcdef01234567";
  const inlineId = "img_1123456789abcdef01234567";
  await saveGeneratedImage(
    generatedImagePath(session.filePath, sidecarId),
    png,
  );
  session.startToolCall(turnId, "legacy-sidecar");
  session.startToolCall(turnId, "legacy-inline");
  session.startToolCall(turnId, "malformed");
  session.saveToolResult(turnId, "malformed", {
    content: "Bad result",
    attachments: [
      {
        ...image,
        payload: { kind: "inline", encoding: "base64", data: "invalid!" },
      },
    ],
  });
  const journal = session.filePath;
  session.close();
  // Write the historical result shapes directly so current storage cannot upgrade them.
  const legacy = [
    {
      callId: "legacy-sidecar",
      result: {
        content: "Legacy sidecar saved",
        generatedImage: {
          id: sidecarId,
          mimeType: "image/png",
          bytes: png.length,
        },
      },
    },
    {
      callId: "legacy-inline",
      result: {
        content: "Legacy inline image saved",
        attachments: [image],
        meta: { generatedImageId: inlineId },
      },
    },
  ];
  for (const entry of legacy) {
    appendFileSync(
      journal,
      JSON.stringify({
        type: "tool_result",
        id: turnId,
        ts: new Date().toISOString(),
        ...entry,
      }) + "\n",
    );
  }
  session = SessionStore.open(journal, { sessionsDir: root, writer: true });
  assert.equal(session.getGeneratedImage(), undefined);
  const recovery = session.getRecoverableTurn(model);
  const storedBatch = recovery?.results.get("generated");
  assert.deepEqual(
    storedBatch?.generatedImages?.map(({ bytes }) => bytes),
    [png.length, secondPng.length],
  );
  assert.equal(storedBatch?.attachments, undefined);
  const extensions = new ExtensionHost([]);
  const agent = new Agent(
    {
      model,
      systemPrompt: "Generate the requested image",
      connectedDirs: [root],
      tempDir: session.header.tempDir,
    },
    extensions.snapshot().registry,
  );
  const result = await agent.run(null, { recovery: { session, retry: true } });
  assert.equal(result.stopReason, "final_answer");
  assert.deepEqual(
    requests.map(({ route }) => route),
    ["/v1/images/generations", "/v1/responses"],
  );
  assert.equal(session.getStats().images, 4);
  const ids = [
    ...storedBatch!.generatedImages!.map(({ id }) => id),
    sidecarId,
    inlineId,
  ];
  assert.deepEqual(
    generatedImages(session).map(({ id }) => id),
    ids,
  );
  for (const [index, expected] of [png, secondPng, png, png].entries()) {
    assert.deepEqual(session.readGeneratedImage(ids[index]!)?.buffer, expected);
  }
});

test("delegated Images requests report partial output and try failing requests exactly once", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-image-error-"));
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "controller-model",
    permission: "read-only",
    sessionsDir: root,
  });
  t.after(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  const requests: { route: string; body: GatewayBody }[] = [];
  const model: ModelConfig = {
    id: "controller-model",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "image-fixture-key",
    async transport(request, signal) {
      assert.ok("body" in request);
      assert.ok(signal instanceof AbortSignal);
      const body = JSON.parse(request.body) as GatewayBody;
      requests.push({ route: request.route, body });
      if (
        request.route === "imageEdits" ||
        (body.prompt === "Partial batch" && body.n === 1)
      )
        return Response.json(
          { error: { message: "Image backend unavailable" } },
          { status: 503 },
        );
      return Response.json(
        body.prompt === "Empty batch" ? imageResponse() : imageResponse(png),
      );
    },
  };
  const [tool] = createImageGenerationExtension({
    model,
    getSession: () => session,
  }).tools();
  const context = { connectedDirs: [root], tempDir: root, turn: 1 };
  const registry = new ToolRegistry().register(tool!);
  for (const n of [0, 5, 1.5]) {
    const { result } = await registry.execute(
      "generate_image",
      JSON.stringify({ prompt: "Invalid image count", n }),
      { ...context, callId: "invalid-count" },
    );
    assert.equal(result.isError, true);
    assert.match(String(result.content), /n must be/);
  }
  assert.equal(requests.length, 0);

  const result = await tool!.execute(
    { prompt: "Partial batch", n: 4, references: [] },
    { ...context, callId: "partial" },
  );
  assert.equal(result.attachments?.length, 1);
  assert.match(String(result.content), /returned 1 of 4 requested images/i);
  assert.match(
    String(result.content),
    /Follow-up image request failed: .*HTTP 503.*Image backend unavailable/,
  );
  assert.equal(requests.length, 2);

  const reference = path.join(root, "reference.png");
  writeFileSync(reference, png);
  await assert.rejects(
    async () =>
      tool!.execute(
        {
          prompt: "One attempt only",
          size: "1536x1024",
          references: [reference],
        },
        { ...context, callId: "no-retry" },
      ),
    /HTTP 503.*Image backend unavailable/,
  );
  assert.equal(requests.length, 3);

  await assert.rejects(
    async () =>
      tool!.execute(
        { prompt: "Empty batch" },
        { ...context, callId: "empty-batch" },
      ),
    /did not return any images/i,
  );
  assert.deepEqual(requests, [
    {
      route: "imageGenerations",
      body: {
        model: "gpt-image-2",
        prompt: "Partial batch",
        n: 4,
        output_format: "png",
      },
    },
    {
      route: "imageGenerations",
      body: {
        model: "gpt-image-2",
        prompt: "Partial batch",
        n: 1,
        output_format: "png",
      },
    },
    {
      route: "imageEdits",
      body: {
        model: "gpt-image-2",
        prompt: "One attempt only",
        n: 3,
        output_format: "png",
        size: "1536x1024",
        images: [imageUrl(png)],
      },
    },
    {
      route: "imageGenerations",
      body: {
        model: "gpt-image-2",
        prompt: "Empty batch",
        n: 3,
        output_format: "png",
      },
    },
  ]);

  const disabled = createImageGenerationExtension({
    model: { ...model, supportsImages: false },
    getSession: () => session,
  });
  assert.deepEqual(disabled.tools(), []);
  assert.throws(() => disabled.check?.(), /--no-images/);
});

test("run cancellation and queued input abort follow-up Images requests before saving output", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-image-cancel-"));
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "controller-model",
    permission: "read-only",
    sessionsDir: root,
  });
  t.after(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });

  for (const [source, reason] of [
    ["signal", "The run was cancelled."],
    ["interruptSignal", "A user message is queued."],
  ] as const) {
    const run = new AbortController();
    const interrupt = new AbortController();
    const controller = source === "signal" ? run : interrupt;
    const error = new Error(reason);
    let attempts = 0;
    const [tool] = createImageGenerationExtension({
      model: {
        id: "controller-model",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "image-fixture-key",
        async transport(request, signal) {
          attempts++;
          assert.equal(request.route, "imageGenerations");
          assert.equal(signal?.aborted, false);
          if (attempts === 2) {
            controller.abort(error);
            assert.equal(signal?.reason, error);
          }
          return Response.json(imageResponse(png));
        },
      },
      getSession: () => session,
    }).tools();
    const execute = async () =>
      tool!.execute(
        { prompt: "Make an image" },
        {
          connectedDirs: [root],
          tempDir: session.header.tempDir,
          turn: 1,
          callId: source,
          signal: run.signal,
          interruptSignal: interrupt.signal,
        },
      );
    await assert.rejects(execute, error);
    await assert.rejects(execute, error);
    assert.equal(attempts, 2);
  }
  assert.equal(existsSync(`${session.filePath}.images`), false);
});
