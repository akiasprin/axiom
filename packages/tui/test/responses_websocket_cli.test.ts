import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const rejections = {
  missing: {
    code: "previous_response_not_found",
    param: "previous_response_id",
  },
  invalid: {
    code: "invalid_request_error",
    message: "Invalid previous_response_id",
  },
  "unpaired tool output": {
    message:
      "No tool call found for function call output with call_id call_list",
  },
};

for (const mode of [
  "success",
  "missing",
  "invalid",
  "unpaired tool output",
] as const) {
  const rejectContinuation = mode !== "success";
  test(
    rejectContinuation
      ? `the CLI replays full WebSocket context after ${mode}`
      : "the CLI continues a Responses WebSocket generation with only the local tool result",
    { timeout: 10_000 },
    async () => {
      const root = mkdtempSync(join(tmpdir(), "axiom-websocket-cli-"));
      const httpRequests: string[] = [];
      const upgrades: { path: string | undefined; auth: string | undefined }[] =
        [];
      const generations: Record<string, unknown>[] = [];
      const server = createServer((req, res) => {
        httpRequests.push(`${req.method} ${req.url}`);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "fixture" }));
      });
      const sockets = new WebSocketServer({ server });
      sockets.on("connection", (socket, request) => {
        upgrades.push({
          path: request.url,
          auth: request.headers.authorization,
        });
        socket.on("message", (data) => {
          const create = JSON.parse(data.toString());
          generations.push(create);
          if (rejectContinuation && generations.length === 2) {
            socket.send(
              JSON.stringify({
                type: "error",
                error: rejections[mode],
              }),
            );
            return;
          }
          const output =
            generations.length === 1
              ? [
                  {
                    type: "function_call",
                    call_id: "call_list",
                    name: "list_dir",
                    arguments: '{"path":"."}',
                  },
                ]
              : [
                  {
                    type: "message",
                    role: "assistant",
                    content: [
                      { type: "output_text", text: "tool round finished" },
                    ],
                  },
                ];
          socket.send(
            JSON.stringify({
              type: "response.completed",
              response: {
                id: `resp_${generations.length}`,
                status: "completed",
                previous_response_id: create.previous_response_id ?? null,
                output,
                service_tier: "ultrafast",
                usage: { input_tokens: 20, output_tokens: 5 },
              },
            }),
          );
        });
      });

      try {
        writeFileSync(join(root, "listed-readme.md"), "fixture\n");
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
        const child = spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            cli,
            "--connect",
            root,
            "--sessions-dir",
            join(root, "sessions"),
            "--base-url",
            `http://127.0.0.1:${address.port}/v1`,
            "--api-key",
            "mock-key",
            "--model",
            "fixture",
            "--service-tier",
            "ultrafast",
            "--model-transport",
            "websocket",
            "--web-search",
            "off",
            "--browser",
            "off",
          ],
          {
            env: { ...process.env, AXIOM_TEMP_PARENT_DIR: root },
            signal: AbortSignal.timeout(8_000),
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => {
          stdout += chunk;
          if (
            !child.stdin.writableEnded &&
            stdout.includes("tool round finished")
          )
            child.stdin.end("/status\n");
        });
        child.stderr.setEncoding("utf8").on("data", (chunk) => {
          stderr += chunk;
        });
        child.stdin.write("List the current directory.\n");
        const [code] = await once(child, "close");
        assert.equal(code, 0, stderr);
        assert.match(stdout, /tool round finished/);
        assert.match(stdout, /Model transport: WebSocket/);
        assert.match(stdout, /HTTP: no requests recorded/);
        assert.match(
          stdout,
          /WebSocket: 2 requests · 2 ok · 0 failed · 0 interrupted · 0 retries/,
        );
        assert.match(
          stdout,
          /p50\/p95 \(ok\) · First output \d+\/\d+ ms · First text \d+\/\d+ ms · Total \d+\/\d+ ms/,
        );
        assert.ok(
          stdout.includes(
            rejectContinuation
              ? "Response ID continuations: 0 · Full replays: 1"
              : "Response ID continuations: 1 · Full replays: 0",
          ),
        );
        assert.deepEqual(upgrades, [
          { path: "/v1/responses", auth: "Bearer mock-key" },
        ]);
        assert.ok(httpRequests.includes("GET /v1/models/fixture"));
        assert.ok(!httpRequests.includes("POST /v1/responses"));
        assert.equal(generations.length, rejectContinuation ? 3 : 2);
        for (const request of generations) {
          assert.equal(request.type, "response.create");
          assert.equal(request.service_tier, "ultrafast");
          assert.equal(request.store, false);
          assert.equal(request.stream, undefined);
        }
        const [first, incremental, replay] = generations;
        assert.equal(first.previous_response_id, undefined);
        assert.equal(incremental.previous_response_id, "resp_1");
        assert.match(String(first.instructions), /AXIOM_SESSION_TITLE/);
        assert.doesNotMatch(
          String(incremental.instructions),
          /AXIOM_SESSION_TITLE/,
        );
        assert.ok(Array.isArray(incremental.input));
        assert.equal(incremental.input.length, 1);
        assert.match(
          JSON.stringify(incremental.input[0]),
          /"type":"function_call_output","call_id":"call_list".*listed-readme\.md/,
        );
        if (rejectContinuation) {
          assert.equal(replay.previous_response_id, undefined);
          assert.deepEqual(replay.input, [
            ...(first.input as unknown[]),
            {
              type: "function_call",
              call_id: "call_list",
              name: "list_dir",
              arguments: '{"path":"."}',
            },
            incremental.input[0],
          ]);
        }
      } finally {
        for (const socket of sockets.clients) socket.terminate();
        await new Promise<void>((resolve) => sockets.close(() => resolve()));
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
}
