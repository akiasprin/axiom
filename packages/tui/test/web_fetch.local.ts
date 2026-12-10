import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "../src/cli.ts";

test("CLI fetches a user-supplied local HTTP page through the full agent loop", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-web-local-"));
  const sessionsDir = path.join(dir, "sessions");
  const modelRequests: any[] = [];
  let pageUrl = "";
  const server = createServer(async (request, response) => {
    if (request.url === "/guide.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        "<html><title>Local Guide</title><main><h1>Guide</h1><p>Retrieval quality needs ranking and evaluation.</p></main></html>",
      );
      return;
    }
    if (request.url === "/v1/responses") {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      modelRequests.push(body);
      const first = modelRequests.length === 1;
      const output = first
        ? [
            {
              type: "function_call",
              call_id: "call_web",
              name: "web_fetch",
              arguments: JSON.stringify({ url: pageUrl }),
            },
          ]
        : [
            {
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "output_text",
                  text: "This guide covers ranking and evaluation.",
                },
              ],
            },
          ];
      const completed = {
        type: "response.completed",
        response: {
          status: "completed",
          output,
          usage: { input_tokens: 50, output_tokens: 10 },
        },
      };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        `${first ? "" : 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"This guide covers ranking and evaluation."}\n\n'}event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    pageUrl = `http://127.0.0.1:${address.port}/guide.html`;
    await main([
      "--prompt",
      `总结 ${pageUrl}`,
      "--base-url",
      `http://127.0.0.1:${address.port}/v1`,
      "--model-transport=http",
      "--api-key",
      "test-key",
      "--sessions-dir",
      sessionsDir,
      "--connect",
      dir,
    ]);
    assert.equal(modelRequests.length, 2);
    assert.equal(
      modelRequests[0].tools.some(
        (tool: { name: string }) => tool.name === "web_fetch",
      ),
      true,
    );
    const webResult = modelRequests[1].input.find(
      (item: { type?: string }) => item.type === "function_call_output",
    );
    assert.match(
      webResult.output,
      /Retrieval quality needs ranking and evaluation/,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      for (const file of readdirSync(sessionsDir)) {
        const firstLine = readFileSync(
          path.join(sessionsDir, file),
          "utf8",
        ).split("\n")[0];
        const header = JSON.parse(firstLine);
        rmSync(header.tempDir, { recursive: true, force: true });
      }
    } catch {
      // A failure before session creation leaves nothing to clean up.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
