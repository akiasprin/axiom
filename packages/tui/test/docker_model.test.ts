import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type RequestListener,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createSocket } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  compactResponse,
  countInputTokens,
  fetchGatewayModelSpecs,
  requestImages,
  streamResponse,
  type ModelRequest,
  type ResponseItem,
} from "@axiom/core";
import { SessionStore } from "@axiom/harness";
import { dockerDefaults } from "@axiom/settings";
import { WebSocketServer } from "ws";
import {
  createDockerModelClient,
  createDockerModelHost,
  dockerGateway,
  type ModelToGuest,
} from "../src/docker/docker_model.ts";
import {
  connectDockerPipe,
  DockerGuestTerminal,
} from "../src/docker/docker_terminal.ts";

const fixtureKey = "launcher-fixture-secret";

async function listen(
  t: test.TestContext,
  handler: RequestListener,
  configure?: (server: Server) => void,
) {
  const server = createServer(handler);
  configure?.(server);
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

test("Docker model relay keeps the base path, streams on demand, and cancels upstream", async (t) => {
  let finishHeaders: (res: ServerResponse) => void = () => {};
  const opening = new Promise<ServerResponse>((resolve) => {
    finishHeaders = resolve;
  });
  const base = await listen(t, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${fixtureKey}`);
    assert.equal(req.url, "/private/v1/responses");
    req.once("data", (data: Buffer) =>
      assert.equal(data.toString(), '{"custom":true}'),
    );
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("first\n");
    finishHeaders(res);
  });
  const host = createDockerModelHost(
    dockerGateway(`${base}/private/v1`),
    fixtureKey,
  );
  const client = createDockerModelClient((frame) => {
    void host.handle(frame, client.receive);
  });
  t.after(() => {
    client.close();
    host.close();
  });
  const abort = new AbortController();
  const pending = client.transport(
    { route: "responses", body: '{"custom":true}' },
    abort.signal,
  );
  const upstream = await opening;
  const upstreamClosed = once(upstream, "close");
  const response = await pending;
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const reader = response.body!.getReader();
  assert.equal(Buffer.from((await reader.read()).value!).toString(), "first\n");
  upstream.write("second\n");
  assert.equal(
    Buffer.from((await reader.read()).value!).toString(),
    "second\n",
  );
  const waiting = reader.read();
  abort.abort(new Error("fixture cancelled"));
  await assert.rejects(waiting, /fixture cancelled/);
  await upstreamClosed;
});

test(
  "Docker model relay retries an upstream HTTP connection loss after output",
  { timeout: 5_000 },
  async (t) => {
    let upstream: ServerResponse | undefined;
    let requests = 0;
    const baseUrl = await listen(t, (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (++requests === 1) {
        upstream = res;
        res.write(
          'data: {"type":"response.output_text.delta","delta":"Partial"}\n\n',
        );
      } else {
        res.end(
          'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
        );
      }
    });
    const host = createDockerModelHost(dockerGateway(baseUrl), fixtureKey);
    const client = createDockerModelClient((frame) => {
      void host.handle(frame, client.receive);
    });
    t.after(() => {
      client.close();
      host.close();
    });
    const stream = streamResponse(
      { id: "test", baseUrl, apiKey: fixtureKey, transport: client.transport },
      {
        input: [{ role: "user", content: "hello" }],
      },
    );
    assert.deepEqual((await stream.next()).value, {
      type: "text_delta",
      delta: "Partial",
    });
    assert.ok(upstream);
    upstream.destroy();
    const retry = (await stream.next()).value;
    assert.equal(retry?.type, "model_retry");
    assert.equal(retry.afterOutput, true);
    assert.equal((await stream.next()).value?.type, "done");
    assert.equal((await stream.next()).done, true);
    assert.equal(requests, 2);
  },
);

test(
  "Docker model relay forwards 32 MiB of escaped output and replays it on the next turn",
  { timeout: 30_000 },
  async (t) => {
    const text = '"\\x\n'.repeat(8 * 1024 * 1024);
    let requests = 0;
    let replayed = false;
    const baseUrl = await listen(
      t,
      (_req, res) => res.writeHead(404).end(),
      (server) => {
        const wss = new WebSocketServer({ server });
        wss.on("connection", (socket) => {
          socket.on("message", (message) => {
            const first = ++requests === 1;
            if (!first) {
              const request = JSON.parse(message.toString());
              replayed =
                request.input[1]?.content?.[0]?.text === text &&
                request.input[2]?.content === "continue";
            }
            socket.send(
              JSON.stringify({
                type: "response.completed",
                response: {
                  status: "completed",
                  output: first
                    ? [
                        {
                          type: "message",
                          role: "assistant",
                          content: [{ type: "output_text", text }],
                        },
                      ]
                    : [],
                },
              }),
            );
          });
        });
      },
    );
    const toHost = new PassThrough();
    const toGuest = new PassThrough();
    const guest = new DockerGuestTerminal(toGuest, toHost);
    const launcher = connectDockerPipe(
      toHost,
      toGuest,
      createDockerModelHost(dockerGateway(baseUrl), fixtureKey, true),
    );
    try {
      const run = async (input: ResponseItem[]) => {
        for await (const event of streamResponse(
          { id: "test", baseUrl, apiKey: fixtureKey },
          {
            input,
            signal: AbortSignal.timeout(20_000),
            transport: (body, signal) =>
              guest.modelTransport(
                { route: "responses", body, websocket: true },
                signal,
              ),
          },
        )) {
          if (event.type === "done") return event.response;
        }
        assert.fail("Expected a completed response");
      };
      const input: ResponseItem[] = [{ role: "user", content: "hello" }];
      const first = await run(input);
      assert.equal(first.text?.length, text.length);
      assert.ok(first.text === text);
      await run([
        ...input,
        ...first.output,
        { role: "user", content: "continue" },
      ]);
      assert.equal(requests, 2);
      assert.ok(replayed);
    } finally {
      guest.close();
      launcher.close();
      toHost.end();
      toGuest.end();
    }
  },
);

test("Docker model relay rejects disabled and malformed WebSocket requests", async (t) => {
  let httpRequests = 0;
  const base = await listen(t, (_req, res) => {
    httpRequests++;
    res.end();
  });
  const gateway = dockerGateway(`${base}/v1`);
  const disabled = createDockerModelHost(gateway, fixtureKey);
  const enabled = createDockerModelHost(gateway, fixtureKey, true);
  t.after(() => {
    disabled.close();
    enabled.close();
  });
  const request = async (host: typeof enabled, value: unknown) => {
    const frames: ModelToGuest[] = [];
    await host.handle(
      { type: "model_request", id: 1, request: value as ModelRequest },
      (frame) => frames.push(frame),
    );
    return frames;
  };
  assert.deepEqual(
    await request(disabled, {
      route: "responses",
      body: "{}",
      websocket: true,
    }),
    [
      {
        type: "model_error",
        id: 1,
        message:
          "Docker model gateway request failed: The Docker model WebSocket transport is disabled.",
      },
    ],
  );
  for (const invalid of [
    { route: "models", websocket: true },
    { route: "compact", body: "{}", websocket: true },
    { route: "responses", body: "{}", websocket: false },
    { route: "responses", body: "{}", websocket: "true" },
    { route: "responses", websocket: true },
    { route: "responses", body: "{}", sessionId: "session" },
    { route: "responses", body: "{}", websocket: true, sessionId: 1 },
  ]) {
    assert.deepEqual(await request(enabled, invalid), [
      {
        type: "model_error",
        id: 1,
        message: "Invalid or excess Docker model request.",
      },
    ]);
  }
  assert.equal(httpRequests, 0);
});

test("Docker model relay returns Retry-After and stays within the configured gateway on redirects", async (t) => {
  const paths: string[] = [];
  let outsideRequests = 0;
  const outside = await listen(t, (_req, res) => {
    outsideRequests++;
    res.end();
  });
  const base = await listen(t, (req, res) => {
    const url = req.url!;
    paths.push(url);
    assert.equal(req.headers.authorization, `Bearer ${fixtureKey}`);
    if (url.endsWith("/denied"))
      res.writeHead(302, { Location: "/other-path" }).end();
    else if (url.endsWith("/other-origin"))
      res.writeHead(302, { Location: `${outside}/private/v1/models` }).end();
    else if (url.endsWith("/vendor%2Fmodel"))
      res.writeHead(307, { Location: "/private/v1/redirected" }).end();
    else res.writeHead(429, { "Retry-After": "5" }).end("later");
  });
  const host = createDockerModelHost(
    dockerGateway(`${base}/private/v1`),
    fixtureKey,
  );
  const client = createDockerModelClient((frame) => {
    void host.handle(frame, client.receive);
  });
  t.after(() => {
    client.close();
    host.close();
  });
  const res = await client.transport({
    route: "model",
    modelId: "vendor/model",
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "5");
  assert.equal(await res.text(), "later");
  await assert.rejects(
    client.transport({ route: "model", modelId: "denied" }),
    /redirected outside/,
  );
  await assert.rejects(
    client.transport({ route: "model", modelId: "other-origin" }),
    /redirected outside/,
  );
  assert.equal(outsideRequests, 0);
  assert.deepEqual(paths, [
    "/private/v1/models/vendor%2Fmodel",
    "/private/v1/redirected",
    "/private/v1/models/denied",
    "/private/v1/models/other-origin",
  ]);
});

test("model metadata releases a failed direct lookup before falling back through the authenticated relay", async (t) => {
  const paths: string[] = [];
  const base = await listen(t, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${fixtureKey}`);
    paths.push(`${req.method} ${req.url}`);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/models/sandbox")
      res
        .writeHead(404)
        .end(JSON.stringify({ error: "Listing endpoint only" }));
    else if (req.url === "/v1/models")
      res.end(
        JSON.stringify({ data: [{ id: "sandbox", context_window: 65_536 }] }),
      );
    else if (req.url === "/v1/responses/compact")
      res.end(
        JSON.stringify({
          output: [
            { type: "compaction", encrypted_content: "fixture" },
            { role: "user", content: "fixture" },
          ],
        }),
      );
    else if (req.url === "/v1/responses/input_tokens")
      res.end(JSON.stringify({ input_tokens: 5 }));
    else res.writeHead(404).end();
  });
  const host = createDockerModelHost(dockerGateway(`${base}/v1`), fixtureKey);
  const requests = new Map<number, string>();
  const relayEvents: string[] = [];
  const client = createDockerModelClient((frame) => {
    if (frame.type === "model_request") {
      requests.set(frame.id, frame.request.route);
      relayEvents.push(frame.request.route);
    } else if (frame.type === "model_cancel")
      relayEvents.push(`cancel ${requests.get(frame.id)}`);
    void host.handle(frame, client.receive);
  });
  t.after(() => {
    client.close();
    host.close();
  });
  const model = {
    id: "sandbox",
    baseUrl: `${base}/v1`,
    apiKey: "",
    transport: client.transport,
  };
  const input = [{ role: "user", content: "fixture" }] as const;
  assert.equal(
    (await fetchGatewayModelSpecs(model))?.contextWindowTokens,
    65_536,
  );
  assert.deepEqual(relayEvents, ["model", "cancel model", "models"]);
  assert.deepEqual(await compactResponse(model, [...input]), [
    { type: "compaction", encrypted_content: "fixture" },
    { role: "user", content: "fixture" },
  ]);
  assert.equal(await countInputTokens(model, [...input]), 5);
  assert.deepEqual(paths, [
    "GET /v1/models/sandbox",
    "GET /v1/models",
    "POST /v1/responses/compact",
    "POST /v1/responses/input_tokens",
  ]);
});

test(
  "Docker model relay proxies image batches and streamed edits with authentication",
  { timeout: 5_000 },
  async (t) => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const image = {
      kind: "image",
      mimeType: "image/png",
      payload: { kind: "inline", encoding: "base64", data: png },
    } as const;
    const requests: unknown[] = [];
    let resolvePreview!: () => void;
    const previewObserved = new Promise<void>((resolve) => {
      resolvePreview = resolve;
    });
    t.signal.addEventListener("abort", resolvePreview, { once: true });
    const base = await listen(t, async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk.toString();
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        body: body ? JSON.parse(body) : undefined,
      });
      if (req.url === "/private/v1/images/edits") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const preview = {
          type: "image_edit.partial_image",
          partial_image_index: 0,
          b64_json: png,
        };
        res.write(`data: ${JSON.stringify(preview)}\n\n`);
        await previewObserved;
        const completed = { type: "image_edit.completed", b64_json: png };
        res.end(`data: ${JSON.stringify(completed)}\n\n`);
      } else if (req.url === "/private/v1/images/generations") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ data: [{ b64_json: png }, { b64_json: png }] }),
        );
      } else {
        res.writeHead(404).end();
      }
    });
    const baseUrl = `${base}/private/v1`;
    const host = createDockerModelHost(
      dockerGateway(baseUrl),
      fixtureKey,
      true,
    );
    const client = createDockerModelClient((frame) => {
      void host.handle(frame, client.receive);
    });
    t.after(() => {
      client.close();
      host.close();
    });
    const gateway = { baseUrl, apiKey: "", transport: client.transport };
    const model = "fixture-image";
    assert.deepEqual(
      await requestImages(gateway, { model, prompt: "Draw two cats", n: 2 }),
      [image, image],
    );
    const previews: unknown[] = [];
    assert.deepEqual(
      await requestImages(gateway, {
        model,
        prompt: "Draw a hat",
        n: 1,
        references: [image],
        signal: t.signal,
        onPreview: (preview) => {
          previews.push(preview);
          resolvePreview();
        },
      }),
      [image],
    );
    assert.deepEqual(previews, [image]);
    const requestHeaders = {
      method: "POST",
      authorization: `Bearer ${fixtureKey}`,
      contentType: "application/json",
    };
    assert.deepEqual(requests, [
      {
        ...requestHeaders,
        url: "/private/v1/images/generations",
        body: { model, prompt: "Draw two cats", n: 2, output_format: "png" },
      },
      {
        ...requestHeaders,
        url: "/private/v1/images/edits",
        body: {
          model,
          prompt: "Draw a hat",
          n: 1,
          output_format: "png",
          images: [{ image_url: `data:image/png;base64,${png}` }],
          stream: true,
          partial_images: 2,
        },
      },
    ]);
  },
);

/** The fake Docker client supplies the attach pipes while the real launcher and guest CLI run. */
async function fakeDocker(t: test.TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-model-relay-"));
  const socket = createSocket();
  t.after(async () => {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const endpoint = path.join(root, "docker.sock");
  socket.listen(endpoint);
  await once(socket, "listening");
  const program = `#!/usr/bin/env node
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const [operation, ...args] = process.argv.slice(4);
for (const key of ['AXIOM_API_KEY', 'OPENAI_API_KEY']) {
  assert.equal(process.env[key], undefined);
  assert.ok(args.every(arg => !arg.includes(key)));
}
assert.ok(args.every(arg => !arg.includes(${JSON.stringify(fixtureKey)})));
if (operation === 'image') process.stdout.write('sha256:' + 'a'.repeat(64) + ' ${dockerDefaults.terminal.protocolVersion} 1 1 1 1');
if (operation === 'create') {
  fs.writeFileSync(process.env.FIXTURE_DOCKER_ARGS, JSON.stringify(args));
  process.stdout.write('b'.repeat(64));
}
if (operation === 'start') {
  const create = JSON.parse(fs.readFileSync(process.env.FIXTURE_DOCKER_ARGS));
  const cli = create.slice(create.findIndex(arg => arg.endsWith('/cli.ts')) + 1)
    .map(arg => arg.startsWith('--connect=') ? '--connect=' + process.env.FIXTURE_WORKSPACE : arg)
    .map(arg => arg.startsWith('--sessions-dir=') ? '--sessions-dir=' + process.env.FIXTURE_SESSIONS : arg);
  const guest = spawnSync(process.execPath, ['--experimental-strip-types', 'packages/tui/src/cli.ts', '--virtualized', ...cli], { stdio: 'inherit' });
  if (guest.error) throw guest.error;
  process.exitCode = guest.status ?? 1;
}
`;
  writeFileSync(path.join(root, "docker"), program, { mode: 0o755 });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(AXIOM_|OPENAI_|DOCKER_)/.test(key),
    ),
  );
  return {
    root,
    workspace,
    env: {
      ...env,
      PATH: `${root}${path.delimiter}${process.env.PATH}`,
      DOCKER_HOST: `unix://${endpoint}`,
      FIXTURE_WORKSPACE: workspace,
      FIXTURE_SESSIONS: path.join(root, "sessions"),
      FIXTURE_DOCKER_ARGS: path.join(root, "args"),
      AXIOM_API_KEY: fixtureKey,
      OPENAI_API_KEY: "openai-fixture",
    },
  };
}

for (const docker of [false, true]) {
  test(
    `${docker ? "Docker" : "Native"} CLI gives parallel DAG children separate model WebSockets and closes them when finished`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = docker ? await fakeDocker(t) : undefined;
      const root =
        fixture?.root ??
        mkdtempSync(path.join(os.tmpdir(), "axiom-model-socket-"));
      if (!fixture)
        t.after(() => rmSync(root, { recursive: true, force: true }));
      const httpRequests: string[] = [];
      const taskIds = ["alpha", "beta"];
      const generations = new Map<string, number>();
      const disconnected = new Map<string, Promise<unknown[]>>();
      const pendingChildReplies: (() => void)[] = [];
      let finish = () => {};
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const base = await listen(
        t,
        (req, res) => {
          assert.equal(req.headers.authorization, `Bearer ${fixtureKey}`);
          httpRequests.push(`${req.method} ${req.url}`);
          if (
            req.method === "GET" &&
            req.url === "/custom/v1/models/socket-test"
          ) {
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({ id: "socket-test", context_window: 65_536 }),
            );
          } else res.writeHead(404).end();
        },
        (server) => {
          const sockets = new WebSocketServer({ server });
          t.after(() => {
            for (const socket of sockets.clients) socket.terminate();
            sockets.close();
          });
          sockets.on("connection", (socket, req) => {
            assert.equal(req.headers.authorization, `Bearer ${fixtureKey}`);
            assert.equal(req.url, "/custom/v1/responses");
            const closed = once(socket, "close");
            let session: string;
            socket.on("message", (data) => {
              const request = JSON.parse(data.toString());
              assert.equal(request.type, "response.create");
              assert.equal(request.model, "socket-test");
              assert.equal(request.sessionId, undefined);
              if (!session) {
                const task = taskIds.find((id) =>
                  JSON.stringify(request.input).includes(`Task ${id}:`),
                );
                session = task ?? "root";
                assert.ok(!disconnected.has(session), session);
                disconnected.set(session, closed);
              }
              const turn = (generations.get(session) ?? 0) + 1;
              generations.set(session, turn);
              assert.equal(
                request.previous_response_id,
                turn === 1 ? undefined : `resp_${session}_${turn - 1}`,
              );
              const result = (tool: string) => {
                assert.equal(request.input.length, 1);
                assert.equal(request.input[0].type, "function_call_output");
                assert.equal(request.input[0].call_id, `${session}-${tool}`);
                return request.input[0].output;
              };
              const reply = (item: object) =>
                socket.send(
                  JSON.stringify({
                    type: "response.completed",
                    response: {
                      id: `resp_${session}_${turn}`,
                      status: "completed",
                      previous_response_id:
                        request.previous_response_id ?? null,
                      output: [item],
                    },
                  }),
                );
              const call = (name: string, args: object) =>
                reply({
                  type: "function_call",
                  name,
                  call_id: `${session}-${name}`,
                  arguments: JSON.stringify(args),
                });
              const answer = (text: string) =>
                reply({
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text }],
                });

              if (session === "root") {
                if (turn === 1) {
                  call("submit_graph", {
                    tasks: taskIds.map((id) => ({
                      id,
                      goal: "List the workspace",
                      dependsOn: [],
                      inputs: [],
                      deliverable: "Directory listing summary",
                      writeScope: [],
                      acceptance: ["Reports tool result"],
                      verification: ["List the workspace"],
                    })),
                  });
                } else if (turn === 2) {
                  call("wait_graph", {
                    graphId: JSON.parse(result("submit_graph")).id,
                  });
                } else {
                  assert.equal(turn, 3);
                  const graph = JSON.parse(result("wait_graph"));
                  assert.equal(graph.status, "completed");
                  assert.deepEqual(
                    graph.tasks.map((task: { result: string }) => task.result),
                    taskIds.map((id) => `${id} finished`),
                  );
                  answer("WebSocket complete");
                }
              } else if (turn === 1) {
                // Neither child can proceed until both first generations are in flight.
                pendingChildReplies.push(() => call("list_dir", { path: "." }));
                if (pendingChildReplies.length === taskIds.length)
                  for (const respond of pendingChildReplies) respond();
              } else {
                assert.equal(turn, 2);
                assert.equal(typeof result("list_dir"), "string");
                answer(`${session} finished`);
              }
            });
          });
        },
      );
      const workspace = fixture?.workspace ?? root;
      const sessionsDir = path.join(root, "host-sessions");
      const baseUrl = `${base}/custom/v1`;
      let sessionArgs: string[];
      if (docker) {
        sessionArgs = ["--docker", `--base-url=${baseUrl}`];
      } else {
        const session = SessionStore.create({
          connectedDirs: [workspace],
          modelId: "socket-test",
          permission: "read-write",
          sessionsDir,
        });
        session.appendContextSettings(
          { id: "socket-test", baseUrl, apiKey: "" },
          "fallback",
        );
        session.close();
        t.after(() =>
          rmSync(session.header.tempDir, { recursive: true, force: true }),
        );
        sessionArgs = [`--resume=${session.header.id}`];
      }
      const child = spawn(
        process.execPath,
        [
          "--experimental-strip-types",
          "packages/tui/src/cli.ts",
          ...sessionArgs,
          `--connect=${workspace}`,
          `--sessions-dir=${sessionsDir}`,
          `--api-key=${fixtureKey}`,
          "--model=socket-test",
          "--agent-slots=2",
          "--no-graph-notify",
        ],
        {
          env: {
            ...(fixture?.env ?? process.env),
            AXIOM_BASE_URL: "http://127.0.0.1:1/v1",
            ...(docker ? { AXIOM_TEMP_PARENT_DIR: root } : {}),
          },
        },
      );
      t.after(() => child.kill());
      let output = "";
      let errors = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => {
        output += text;
        if (output.includes("WebSocket complete")) finish();
      });
      child.stderr.setEncoding("utf8").on("data", (text: string) => {
        errors += text;
      });
      const exit = once(child, "close");
      child.stdin.write("verify\n");
      await Promise.race([finished, exit]);
      assert.match(output, /WebSocket complete/, `${output}\n${errors}`);
      for (const id of taskIds) assert.ok(disconnected.has(id));
      await Promise.all(taskIds.map((id) => disconnected.get(id)));
      child.stdin.end("/status\n");
      const [code] = await exit;
      assert.equal(code, 0, `${output}\n${errors}`);
      assert.match(output, /WebSocket complete/);
      assert.match(output, /Model transport: WebSocket/);
      assert.match(output, /WebSocket: 7 requests · 7 ok/);
      assert.match(output, /Response ID continuations: 4 · Full replays: 0/);
      assert.equal(generations.size, 3);
      assert.equal(generations.get("root"), 3);
      for (const id of taskIds) assert.equal(generations.get(id), 2);
      assert.deepEqual(httpRequests, ["GET /custom/v1/models/socket-test"]);
      await disconnected.get("root");
      const storage = docker ? path.join(root, "sessions") : sessionsDir;
      const parentFile = readdirSync(storage).find((entry) =>
        entry.endsWith(".jsonl"),
      )!;
      const workers = path.join(storage, ".agents", parentFile.slice(0, -6));
      for (const file of [
        path.join(storage, parentFile),
        ...readdirSync(workers)
          .filter((entry) => entry.endsWith(".jsonl"))
          .map((entry) => path.join(workers, entry)),
      ]) {
        const stats = readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((record) => record.type === "turn_stats");
        assert.equal(stats.length, file.endsWith(parentFile) ? 3 : 2);
        assert.ok(
          stats.every(
            ({ performance }) =>
              performance.usesTransportOverride &&
              performance.attempts === 1 &&
              Number.isFinite(performance.firstOutputMs) &&
              performance.webSocketReplays === 0,
          ),
        );
        assert.deepEqual(
          stats.map(({ performance }) => performance.webSocketContinuations),
          stats.map((_, i) => Number(i > 0)),
        );
      }
    },
  );
}

test(
  "Docker piped input stops after a failed connect and lets submitted work finish",
  { timeout: 10_000 },
  async (t) => {
    const { root, env, workspace } = await fakeDocker(t);
    const prompts: string[] = [];
    const base = await listen(t, async (req, res) => {
      if (req.method !== "POST") {
        res.end(JSON.stringify({ id: "test" }));
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk.toString();
      const { input } = JSON.parse(body);
      const prompt = input.findLast(
        (item: { role?: string }) => item.role === "user",
      )?.content;
      prompts.push(prompt);
      const output = [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `Handled ${prompt}` }],
        },
      ];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output } })}\n\n`,
      );
    });
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "packages/tui/src/cli.ts",
        "--docker",
        `--connect=${workspace}`,
        `--sessions-dir=${path.join(root, "host-sessions")}`,
        "--model=test",
        "--model-transport=http",
        `--base-url=${base}/v1`,
      ],
      { env },
    );
    const closed = once(child, "close");
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      errors += text;
    });
    child.stdin.end(`before\n/connect ${path.join(root, "missing")}\nafter\n`);
    assert.equal((await closed)[0], 1, `${output}\n${errors}`);
    assert.match(errors, /Docker connection failed:/u);
    assert.match(output, /Handled before/u);
    assert.deepEqual(prompts, ["before"]);
  },
);

for (const mode of ["one-shot", "pipe", "terminal"] as const) {
  test(
    `Docker ${mode} keeps authentication in the launcher through the last model response`,
    { timeout: 10_000 },
    async (t) => {
      if (
        mode === "terminal" &&
        spawnSync("sh", ["-c", "command -v script"], { stdio: "ignore" })
          .status !== 0
      ) {
        return t.skip("script is required for the terminal test");
      }
      const { root, env, workspace } = await fakeDocker(t);
      let responseCalls = 0;
      const requestedModels: string[] = [];
      const requestedEfforts: string[] = [];
      const base = await listen(t, async (req, res) => {
        assert.equal(req.headers.authorization, `Bearer ${fixtureKey}`);
        if (req.url === "/custom/v1/models") {
          res.end(
            JSON.stringify({
              data: [
                { id: "org/fixture-start" },
                { id: "org/fixture-selected" },
              ],
            }),
          );
          return;
        }
        if (req.url !== "/custom/v1/responses") {
          res.writeHead(404).end();
          return;
        }
        responseCalls++;
        let text = "";
        for await (const chunk of req) text += chunk.toString();
        assert.doesNotMatch(text, /\[\[AXIOM_NEXT_STEP\]\]/);
        const { model, input, reasoning } = JSON.parse(text);
        requestedModels.push(model);
        requestedEfforts.push(reasoning?.effort);
        const result = input.find(
          (item: { call_id?: string; type?: string }) =>
            item.type === "function_call_output" && item.call_id === "shell",
        );
        let answer: string | undefined;
        if (result) {
          answer = /exit_code=0/.test(result.output)
            ? "Relay completed"
            : "Unexpected environment";
        }
        const output = answer
          ? [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: answer }],
              },
            ]
          : [
              {
                type: "function_call",
                call_id: "shell",
                name: "exec_command",
                arguments: JSON.stringify({
                  command:
                    'test -z "${AXIOM_API_KEY+x}${OPENAI_API_KEY+x}" && test -n "$PATH"',
                }),
              },
            ];
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output } })}\n\n`,
        );
      });
      const args = [
        "--experimental-strip-types",
        "packages/tui/src/cli.ts",
        "--docker",
        `--connect=${workspace}`,
        `--sessions-dir=${path.join(root, "host-sessions")}`,
        "--model=org/fixture-start",
        "--model-transport=http",
        "--effort=xhigh",
        `--base-url=${base.replace("127.0.0.1", "host.docker.internal")}/custom/v1`,
        ...(mode === "one-shot"
          ? ["--prompt=verify", `--api-key=${fixtureKey}`]
          : []),
      ];
      if (mode === "one-shot") env.AXIOM_API_KEY = "inherited-fixture";
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const terminal = [
        "sh",
        "-c",
        'stty rows 40 columns 120; exec "$@"',
        "pty",
        process.execPath,
        ...args,
      ];
      const [executable, ...launchArgs] =
        mode !== "terminal"
          ? [process.execPath, ...args]
          : process.platform === "darwin"
            ? ["sh", "-c", 'cat | script -q /dev/null "$@"', "pty", ...terminal]
            : ["script", "-qefc", terminal.map(quote).join(" "), "/dev/null"];
      const child = spawn(executable!, launchArgs, {
        env: { ...env, TERM: "xterm-256color" },
        stdio: "pipe",
      });
      t.after(() => {
        if (child.exitCode === null) {
          child.stdin.end();
          child.kill();
        }
      });
      let output = "";
      let errors = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => {
        output += text;
        if (
          mode === "pipe" &&
          !child.stdin.writableEnded &&
          output.includes("Relay completed")
        )
          child.stdin.end("/status\n");
      });
      child.stderr.setEncoding("utf8").on("data", (text: string) => {
        errors += text;
      });
      const closed = once(child, "close");
      if (mode === "terminal") {
        const waitFor = async (text: string) => {
          const deadline = Date.now() + 3_000;
          while (
            !output.includes(text) &&
            child.exitCode === null &&
            Date.now() < deadline
          )
            await delay(20);
          assert.ok(
            output.includes(text),
            `${text}\n${output.slice(-2_000)}\n${errors}`,
          );
        };
        await waitFor("Message");
        child.stdin.write("\x1b[200~/models\x1b[201~\r");
        await waitFor("Choose a model");
        child.stdin.write("\x1b[A\r");
        await waitFor("Model: org/fixture-selected");
        child.stdin.write("\x1b[200~/effort\x1b[201~\r");
        await waitFor("Choose reasoning effort");
        await waitFor("xhigh (current)");
        child.stdin.write("\x1b[A\r");
        await waitFor(
          "Reasoning effort: high. Applies to the next model request.",
        );
        child.stdin.write("\x1b[200~verify\x1b[201~\r");
        await waitFor("Relay completed");
        child.stdin.write("\x1b[200~/rewind\x1b[201~\r");
        await waitFor("Enter/q=cancel");
        child.stdin.write("\x1b[99;5:1u");
        await waitFor("Ctrl+C again to save and exit");
        child.stdin.write(
          "\x1b[99;5:3u\x1b[57442;1:3u\x1b[6;16;8t\x1b[57442;5:1u\x1b[99;5:1u",
        );
        if (process.platform === "darwin") {
          // The cat process feeding BSD script needs EOF after the TUI saves.
          await waitFor("Conversation saved.");
          child.stdin.end();
        }
      } else if (mode === "pipe") child.stdin.write("verify\n");
      else child.stdin.end();
      const [code] = await closed;
      assert.equal(code, 0, `${output}\n${errors}`);
      const create: string[] = JSON.parse(
        readFileSync(env.FIXTURE_DOCKER_ARGS, "utf8"),
      );
      assert.equal(
        create[create.indexOf("--entrypoint") + 1],
        "/usr/local/bin/axiom-sudo-entrypoint",
      );
      assert.equal(responseCalls, 2);
      assert.deepEqual(
        requestedModels,
        Array(2).fill(
          mode === "terminal" ? "org/fixture-selected" : "org/fixture-start",
        ),
      );
      assert.deepEqual(
        requestedEfforts,
        Array(2).fill(mode === "terminal" ? "high" : "xhigh"),
      );
      assert.match(output, /Relay completed/);
      assert.doesNotMatch(output, /Suggested replies/);
      if (mode === "pipe") {
        assert.match(output, /Model transport: HTTP/);
        assert.match(
          output,
          /HTTP: 2 requests · 2 ok · 0 failed · 0 interrupted · 0 retries/,
        );
        assert.match(output, /WebSocket: no requests recorded/);
      }
      if (mode === "terminal") {
        assert.match(output + errors, /Conversation saved\./);
        const sessionsDir = env.FIXTURE_SESSIONS;
        const journals = readdirSync(sessionsDir).filter((file) =>
          file.endsWith(".jsonl"),
        );
        assert.equal(journals.length, 1);
        const records = readFileSync(
          path.join(sessionsDir, journals[0]!),
          "utf8",
        )
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.equal(
          records.findLast((record) => record.type === "reasoning_effort")
            ?.effort,
          "high",
        );
      }
      assert.doesNotMatch(output + errors, /launcher-fixture-secret|\x1e/);
    },
  );
}
