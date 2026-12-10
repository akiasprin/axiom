import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "../src/cli.ts";
import { SessionStore } from "@axiom/harness";

const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

function completed(output: unknown[]): Response {
  const event = {
    type: "response.completed",
    response: {
      status: "completed",
      output,
      usage: { input_tokens: 20, output_tokens: 5 },
    },
  };
  return new Response(
    `event: response.completed\ndata: ${JSON.stringify(event)}\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

test("CLI sends user and view_image bytes, then replays both after source deletion", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-image-test-"));
  const sessionsDir = path.join(dir, "sessions");
  const imagePath = path.join(dir, "pixel.png");
  writeFileSync(imagePath, tinyPng);
  const requests: any[] = [];
  const output: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (requests.length === 1)
      return completed([
        {
          type: "function_call",
          call_id: "image-1",
          name: "view_image",
          arguments: JSON.stringify({ path: imagePath }),
        },
      ]);
    return completed([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "I can see the image." }],
      },
    ]);
  }) as typeof fetch;
  console.log = (...args: unknown[]) => {
    output.push(args.map(String).join(" "));
  };
  let tempDir: string | undefined;
  try {
    await main([
      "--text",
      "Describe",
      "--image",
      imagePath,
      "--text",
      "this pixel",
      "--connect",
      dir,
      "--sessions-dir",
      sessionsDir,
      "--model-transport=http",
      "--api-key",
      "key",
      "--model",
      "vision",
    ]);
    assert.equal(requests.length, 2);
    assert.equal(
      requests[0].tools.some(
        (tool: { name: string }) => tool.name === "view_image",
      ),
      true,
    );
    const firstUser = requests[0].input.find(
      (item: { role?: string }) => item.role === "user",
    );
    assert.deepEqual(
      firstUser.content.map((part: { type: string }) => part.type),
      ["input_text", "input_image", "input_text"],
    );
    assert.equal(
      firstUser.content[1].image_url,
      `data:image/png;base64,${tinyPng.toString("base64")}`,
    );
    const toolOutput = requests[1].input.find(
      (item: { type?: string }) => item.type === "function_call_output",
    );
    assert.equal(toolOutput.call_id, "image-1");
    assert.deepEqual(
      toolOutput.output.map((part: { type: string }) => part.type),
      ["input_text", "input_image"],
    );
    assert.equal(
      toolOutput.output[1].image_url,
      firstUser.content[1].image_url,
    );

    const [listed] = SessionStore.list(sessionsDir);
    assert.ok(listed);
    const session = SessionStore.open(listed.filePath, { sessionsDir });
    tempDir = session.header.tempDir;
    assert.equal(statSync(listed.filePath).mode & 0o077, 0);
    assert.equal(session.getStats().images, 2);
    assert.equal(session.getStats().imageBytes, tinyPng.length * 2);
    assert.deepEqual(session.getRewindPoints(), [
      { number: 1, preview: "Describe this pixel [1 image]" },
    ]);
    assert.equal(
      readFileSync(listed.filePath, "utf8").includes(
        tinyPng.toString("base64"),
      ),
      true,
    );

    rmSync(imagePath);
    await main([
      "--resume",
      session.header.id,
      "-p",
      "What did you see?",
      "--connect",
      dir,
      "--sessions-dir",
      sessionsDir,
      "--model-transport=http",
      "--api-key",
      "key",
      "--model",
      "vision",
    ]);
    assert.equal(requests.length, 3);
    const replayedUser = requests[2].input.find(
      (item: { role?: string; content?: unknown }) =>
        item.role === "user" && Array.isArray(item.content),
    );
    assert.equal(
      replayedUser.content[1].image_url,
      firstUser.content[1].image_url,
    );
    assert.equal(
      requests[2].input.find(
        (item: { type?: string }) => item.type === "function_call_output",
      ).output[1].image_url,
      firstUser.content[1].image_url,
    );
    assert.equal(output.join("\n").includes(tinyPng.toString("base64")), false);
    const rewound = SessionStore.open(listed.filePath, { sessionsDir });
    rewound.rewindToUserMessage(1);
    assert.equal(
      readFileSync(listed.filePath, "utf8").includes(
        tinyPng.toString("base64"),
      ),
      false,
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    rmSync(dir, { recursive: true, force: true });
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
});

test("known text-only mode hides view_image and rejects attachments before persistence", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-no-images-"));
  const sessionsDir = path.join(dir, "sessions");
  const imagePath = path.join(dir, "pixel.png");
  writeFileSync(imagePath, tinyPng);
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const requests: any[] = [];
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return completed([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "done" }],
      },
    ]);
  }) as typeof fetch;
  console.log = () => {};
  try {
    const args = [
      "--no-images",
      "--connect",
      dir,
      "--sessions-dir",
      sessionsDir,
      "--model-transport=http",
      "--api-key",
      "key",
      "--model",
      "text",
    ];
    await main([...args, "-p", "hello"]);
    assert.equal(
      requests[0].tools.some(
        (tool: { name: string }) => tool.name === "view_image",
      ),
      false,
    );
    await assert.rejects(
      main([...args, "-p", "describe", "--image", imagePath]),
      /IMAGE_INPUT_UNSUPPORTED/,
    );
    assert.equal(requests.length, 1);
    const sessions = SessionStore.list(sessionsDir);
    assert.equal(sessions.length, 1);
    assert.ok(sessions[0]!.itemCount > 0);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    for (const item of SessionStore.list(sessionsDir)) {
      rmSync(SessionStore.open(item.filePath, { sessionsDir }).header.tempDir, {
        recursive: true,
        force: true,
      });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
