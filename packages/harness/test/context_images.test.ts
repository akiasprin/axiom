import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";
import {
  imagePartFromBytes,
  ToolRegistry,
  type AgentTool,
  type ResponseItem,
} from "@axiom/core";
import { imageDefaults } from "@axiom/settings";
import { Agent } from "../src/agent/agent.ts";
import {
  prunedImageNote,
  pruneContextImages,
  type ContextImageLimits,
} from "../src/agent/context_images.ts";
import { ContextManager } from "../src/agent/context_manager.ts";

const limits: ContextImageLimits = {
  kept: 2,
  pruneCount: 4,
  keptBytes: 1000,
  pruneBytes: 2000,
};

function image(bytes = 10) {
  return {
    kind: "image",
    mimeType: "image/png",
    payload: {
      kind: "inline",
      encoding: "base64",
      data: Buffer.alloc(bytes, 1).toString("base64"),
    },
  } as const;
}

function shot(id: number, bytes = 10): ResponseItem[] {
  return [
    {
      type: "function_call",
      call_id: `c${id}`,
      name: "view_image",
      arguments: "{}",
    },
    {
      type: "function_call_output",
      call_id: `c${id}`,
      output: [{ kind: "text", text: `shot ${id}` }, image(bytes)],
    } as ResponseItem,
  ];
}

function remaining(items: readonly ResponseItem[]): string[] {
  return items.flatMap((item) =>
    "type" in item &&
    item.type === "function_call_output" &&
    Array.isArray(item.output) &&
    item.output.some((part) => part.kind === "image")
      ? [String(item.call_id)]
      : [],
  );
}

test("images are pruned in batches, oldest first, so earlier requests stay stable", () => {
  const history: ResponseItem[] = [{ role: "user", content: "check the UI" }];
  const kept: string[][] = [];
  for (let id = 1; id <= 10; id++) {
    history.push(...shot(id));
    kept.push(remaining(pruneContextImages(history, limits)));
  }
  assert.deepEqual(kept, [
    ["c1"],
    ["c1", "c2"],
    ["c1", "c2", "c3"],
    ["c1", "c2", "c3", "c4"],
    // The fifth image starts a prune down to two images.
    ["c4", "c5"],
    ["c4", "c5", "c6"],
    ["c4", "c5", "c6", "c7"],
    ["c7", "c8"],
    ["c7", "c8", "c9"],
    ["c7", "c8", "c9", "c10"],
  ]);

  const projected = pruneContextImages(history, limits);
  assert.equal(projected.length, history.length);
  // Untouched items keep their identity; pruned images become a note.
  assert.equal(projected[0], history[0]);
  assert.equal(projected.at(-1), history.at(-1));
  assert.deepEqual((projected[2] as { output: unknown }).output, [
    { kind: "text", text: "shot 1" },
    { kind: "text", text: prunedImageNote },
  ]);
  assert.ok(
    (history[2] as { output: { kind: string }[] }).output.some(
      (part) => part.kind === "image",
    ),
    "the journal history is not modified",
  );
});

test("image bytes also trigger pruning", () => {
  const history: ResponseItem[] = [];
  for (let id = 1; id <= 3; id++) history.push(...shot(id, 900));
  assert.deepEqual(remaining(pruneContextImages(history, limits)), ["c3"]);
  // A single image larger than the budget is still delivered.
  assert.deepEqual(remaining(pruneContextImages(shot(9, 5000), limits)), [
    "c9",
  ]);
});

test("the latest user message with images is never pruned, and native image parts become text", () => {
  const nativeImage = {
    type: "input_image",
    image_url: `data:image/png;base64,${Buffer.alloc(10).toString("base64")}`,
  };
  const olderPrompt = {
    role: "user",
    content: [{ type: "input_text", text: "old" }, nativeImage],
  } as unknown as ResponseItem;
  const prompt = {
    role: "user",
    content: [{ kind: "text", text: "compare these" }, image(), image()],
  } as ResponseItem;
  const history = [olderPrompt, prompt];
  for (let id = 1; id <= 4; id++) history.push(...shot(id));
  const projected = pruneContextImages(history, limits);
  // The prompt's images fall in the pruned range but stay.
  assert.equal(projected[1], prompt);
  assert.deepEqual((projected[0] as { content: unknown }).content, [
    { type: "input_text", text: "old" },
    { type: "input_text", text: prunedImageNote },
  ]);
  assert.deepEqual(remaining(projected), ["c1", "c2", "c3", "c4"]);
});

test("ContextManager.project prunes images in the request window only", () => {
  const manager = new ContextManager({
    id: "m",
    baseUrl: "https://example.test/v1",
    apiKey: "key",
  });
  const history: ResponseItem[] = [];
  for (let id = 1; id <= imageDefaults.contextImagesPruneCount + 1; id++)
    history.push(...shot(id));
  const projected = manager.project(history);
  assert.equal(remaining(projected).length, imageDefaults.contextImagesKept);
  assert.equal(
    remaining(history).length,
    imageDefaults.contextImagesPruneCount + 1,
  );
});

/** A valid PNG header and trailer around `size` bytes of padding. */
function paddedPng(size: number, seed: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length, 0);
    header.write(type, 4, "latin1");
    const trailer = Buffer.alloc(4);
    trailer.writeUInt32BE(crc32(data, crc32(header.subarray(4))), 0);
    return Buffer.concat([header, data, trailer]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("tEXt", Buffer.alloc(size, seed)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("an agent can keep taking screenshots past the request image budget", async () => {
  const shots = 20;
  const shotBytes = 1024 * 1024;
  assert.ok(shots * shotBytes > imageDefaults.maxRequestImageBytes);
  const screenshot: AgentTool<Record<string, never>> = {
    name: "screenshot",
    description: "Capture the screen.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_args, ctx) {
      return {
        content: [
          { kind: "text", text: `screenshot at turn ${ctx.turn}` },
          imagePartFromBytes(paddedPng(shotBytes, ctx.turn)),
        ],
      };
    },
  };
  const requests: { images: number; notes: number; budgetErrors: number }[] =
    [];
  const agent = new Agent(
    {
      model: {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "key",
        transport: async (request) => {
          const body = "body" in request ? request.body : "";
          requests.push({
            images: body.split("data:image/png;base64,").length - 1,
            notes: body.split(prunedImageNote).length - 1,
            budgetErrors: body.split("IMAGE_BUDGET_EXCEEDED").length - 1,
          });
          const output =
            requests.length <= shots
              ? {
                  type: "function_call",
                  call_id: `shot-${requests.length}`,
                  name: "screenshot",
                  arguments: "{}",
                }
              : {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Done" }],
                };
          const event = {
            type: "response.completed",
            response: {
              status: "completed",
              output: [output],
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          };
          return new Response(
            `event: response.completed\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
            { headers: { "Content-Type": "text/event-stream" } },
          );
        },
      },
      systemPrompt: "test",
      connectedDirs: [],
      tempDir: "",
    },
    new ToolRegistry().register(screenshot),
  );
  const result = await agent.run("Take screenshots until done.");
  assert.equal(result.stopReason, "final_answer", result.error);
  assert.equal(requests.length, shots + 1);
  const last = requests.at(-1)!;
  assert.equal(last.budgetErrors, 0);
  assert.equal(last.images + last.notes, shots);
  for (const request of requests)
    assert.ok(
      request.images * shotBytes <= imageDefaults.contextImagePruneBytes,
      JSON.stringify(request),
    );
});

test("request image budget overflow degrades screenshot projection while preserving tool text output", async () => {
  const userImageBytes = 4_500_000;
  const shotBytes = 4_000_000;
  assert.ok(userImageBytes * 3 <= imageDefaults.maxRequestImageBytes);
  assert.ok(
    userImageBytes * 3 + shotBytes > imageDefaults.maxRequestImageBytes,
  );
  let executed = 0;
  const actionWithShot: AgentTool<Record<string, never>> = {
    name: "act_and_capture",
    description: "Mutate then attach a screenshot.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      executed++;
      return {
        content: [
          { kind: "text", text: JSON.stringify({ clicked: true, step: 1 }) },
          imagePartFromBytes(paddedPng(shotBytes, 9)),
        ],
        meta: { step: 1 },
      };
    },
  };
  let turn = 0;
  let degradedOutput = "";
  const toolEndEvents: Array<{ isError: boolean; imageCount: number }> = [];
  const agent = new Agent(
    {
      model: {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "key",
        transport: async (request) => {
          turn++;
          if (turn === 2) {
            const parsed = JSON.parse("body" in request ? request.body : "{}");
            const outputItem = (parsed.input ?? []).find(
              (item: any) =>
                item.type === "function_call_output" &&
                item.call_id === "act-1",
            );
            degradedOutput =
              typeof outputItem?.output === "string"
                ? outputItem.output
                : JSON.stringify(outputItem?.output ?? "");
          }
          const output =
            turn === 1
              ? [
                  {
                    type: "function_call",
                    call_id: "act-1",
                    name: "act_and_capture",
                    arguments: "{}",
                  },
                ]
              : [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "Done" }],
                  },
                ];
          const event = {
            type: "response.completed",
            response: {
              status: "completed",
              output,
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          };
          return new Response(
            `event: response.completed\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
            { headers: { "Content-Type": "text/event-stream" } },
          );
        },
      },
      systemPrompt: "test",
      connectedDirs: [],
      tempDir: "",
    },
    new ToolRegistry().register(actionWithShot),
  );
  agent.subscribe((event) => {
    if (event.type === "tool_call_end") {
      toolEndEvents.push({
        isError: event.summary.isError,
        imageCount: event.summary.imageCount,
      });
    }
  });
  const result = await agent.run([
    { kind: "text", text: "Compare these 3 images then click." },
    imagePartFromBytes(paddedPng(userImageBytes, 1)),
    imagePartFromBytes(paddedPng(userImageBytes, 2)),
    imagePartFromBytes(paddedPng(userImageBytes, 3)),
  ]);
  assert.equal(result.stopReason, "final_answer", result.error);
  assert.equal(executed, 1);
  assert.match(degradedOutput, /\{"clicked":true,"step":1\}/);
  assert.match(degradedOutput, /IMAGE_BUDGET_EXCEEDED/);
  assert.equal(toolEndEvents[0]?.isError, false);
  assert.equal(toolEndEvents[0]?.imageCount, 0);
});
