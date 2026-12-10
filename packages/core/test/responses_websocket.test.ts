import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import {
  createResponsesWebSocket,
  streamResponse,
  type ResponseItem,
} from "../src/index.ts";

const options = { timeout: 5_000 };
const apiKey = "fixture-key";
const payload = {
  model: "test",
  input: [{ role: "user", content: "hello" }],
  store: false,
};
const body = JSON.stringify(payload);
const completed = {
  type: "response.completed",
  response: {
    status: "completed",
    output: [],
    usage: { input_tokens: 3, output_tokens: 1 },
  },
};
const delta = {
  type: "response.output_text.delta",
  delta: "line one\nline two 🙂",
};
const encodeEvent = (event: object) => `data: ${JSON.stringify(event)}\n\n`;

async function mockGateway(
  t: TestContext,
  upgrade?: (
    request: IncomingMessage,
    socket: Duplex,
    accept: () => void,
  ) => void,
) {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request, socket, head) => {
    const accept = () => {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    };
    if (upgrade) upgrade(request, socket, accept);
    else accept();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    wss.close();
    return new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    server,
    wss,
    baseUrl: `http://127.0.0.1:${address.port}/gateway/v1/`,
  };
}

function adapter(t: TestContext, baseUrl: string, timeoutMs?: number) {
  const client = createResponsesWebSocket(baseUrl, apiKey, timeoutMs);
  t.after(() => client.close());
  return client;
}

function send(socket: WebSocket, event: object): void {
  socket.send(JSON.stringify(event));
}

function request(
  client: ReturnType<typeof createResponsesWebSocket>,
  signal = new AbortController().signal,
) {
  return client.request(body, signal);
}

test(
  "sends authenticated, independent creates and reuses the socket after a terminal event",
  options,
  async (t) => {
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl);
    const received: unknown[] = [];
    const upgrades: IncomingMessage[] = [];
    wss.on("connection", (socket, request) => {
      upgrades.push(request);
      socket.on("message", (message) => {
        received.push(JSON.parse(message.toString()));
        // Pretty-printed WebSocket JSON still produces a single data line.
        socket.send(JSON.stringify(delta, null, 2));
        send(socket, completed);
      });
    });
    const firstSignal = new AbortController();
    const first = await client.request(
      JSON.stringify({
        ...payload,
        stream: true,
        stream_options: { include_obfuscation: true },
        background: true,
        background_options: { completion_window: "2h" },
        previous_response_id: "resp_other",
        conversation: "conv_other",
        stream_id: "other",
        type: "response.steer",
        generate: false,
        event_id: "evt_other",
        response_id: "resp_other",
        response: { model: "wrong" },
      }),
      firstSignal.signal,
    );
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-type"), "text/event-stream");
    const reader = first.body!.getReader();
    const decoder = new TextDecoder();
    assert.equal(
      decoder.decode((await reader.read()).value),
      encodeEvent(delta),
    );
    assert.equal(
      decoder.decode((await reader.read()).value),
      encodeEvent(completed),
    );
    await reader.cancel(); // The provider stops at the terminal event.
    firstSignal.abort();

    const next = {
      ...payload,
      input: [{ role: "user", content: "different conversation" }],
    };
    const second = await client.request(
      JSON.stringify(next),
      new AbortController().signal,
    );
    assert.equal(
      await second.text(),
      encodeEvent(delta) + encodeEvent(completed),
    );
    assert.equal(upgrades.length, 1);
    assert.equal(upgrades[0].url, "/gateway/v1/responses");
    assert.equal(upgrades[0].headers.authorization, `Bearer ${apiKey}`);
    assert.deepEqual(received, [
      { type: "response.create", ...payload },
      { type: "response.create", ...next },
    ]);
  },
);

test(
  "starts with full input after a session, history, or socket changes",
  options,
  async (t) => {
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl);
    const requests: Array<{ input: unknown[]; previous_response_id?: string }> =
      [];
    const answer = {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "reply" }],
    };
    let connections = 0;
    wss.on("connection", (socket) => {
      connections++;
      socket.on("message", (message) => {
        const create = JSON.parse(message.toString());
        requests.push(create);
        send(socket, {
          ...completed,
          response: {
            ...completed.response,
            id: `resp_${requests.length}`,
            previous_response_id: create.previous_response_id ?? null,
            output: [answer],
          },
        });
      });
    });
    const generate = async (sessionId: string, input: unknown[]) => {
      const response = await client.request(
        JSON.stringify({ ...payload, input }),
        new AbortController().signal,
        sessionId,
      );
      await response.text();
    };

    const nextUser = { role: "user", content: "follow-up" };
    const initial = payload.input;
    const extended = [...initial, answer, nextUser];
    await generate("first-session", initial);
    await generate("second-session", extended);
    const rewritten = [
      { type: "compaction", encrypted_content: "checkpoint" },
      nextUser,
    ];
    await generate("second-session", rewritten);
    const socket = [...wss.clients][0];
    socket.close();
    await once(socket, "close");
    const afterReconnect = [...rewritten, answer, nextUser];
    await generate("second-session", afterReconnect);
    await generate("second-session", [...afterReconnect, answer, nextUser]);

    assert.equal(connections, 2);
    assert.deepEqual(
      requests.map(({ previous_response_id }) => previous_response_id),
      [undefined, undefined, undefined, undefined, "resp_4"],
    );
    assert.deepEqual(
      requests.map(({ input }) => input),
      [initial, extended, rewritten, afterReconnect, [nextUser]],
    );
  },
);

for (const afterOutput of [false, true]) {
  test(
    afterOutput
      ? "does not replay a rejected continuation after output"
      : "replays once and disables continuation when the field is unsupported",
    options,
    async (t) => {
      const { wss, baseUrl } = await mockGateway(t);
      const client = adapter(t, baseUrl);
      const requests: Array<{
        input: unknown[];
        previous_response_id?: string;
      }> = [];
      const answer = {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "reply" }],
      };
      const rejection = {
        type: "error",
        error: { code: "unknown_parameter", param: "previous_response_id" },
      };
      const created = {
        type: "response.created",
        response: { previous_response_id: "resp_1" },
      };
      wss.on("connection", (socket) => {
        socket.on("message", (message) => {
          const create = JSON.parse(message.toString());
          requests.push(create);
          if (create.previous_response_id) {
            if (afterOutput) {
              send(socket, created);
              send(socket, delta);
            }
            send(socket, rejection);
          } else {
            send(socket, {
              ...completed,
              response: {
                ...completed.response,
                id: `resp_${requests.length}`,
                output: [answer],
              },
            });
          }
        });
      });
      const generate = async (input: unknown[]) =>
        (
          await client.request(
            JSON.stringify({ ...payload, input }),
            new AbortController().signal,
            "session",
          )
        ).text();
      const nextUser = { role: "user", content: "follow-up" };
      const full = [...payload.input, answer, nextUser];
      await generate(payload.input);
      const second = await generate(full);
      assert.equal(requests[1].previous_response_id, "resp_1");
      assert.deepEqual(requests[1].input, [nextUser]);
      if (afterOutput) {
        assert.equal(
          second,
          encodeEvent(created) + encodeEvent(delta) + encodeEvent(rejection),
        );
        assert.equal(requests.length, 2);
      } else {
        assert.doesNotMatch(second, /unknown_parameter/);
        assert.equal(requests.length, 3);
        assert.equal(requests[2].previous_response_id, undefined);
        assert.deepEqual(requests[2].input, full);
        const next = [...full, answer, nextUser];
        await generate(next);
        assert.equal(requests.length, 4);
        assert.equal(requests[3].previous_response_id, undefined);
        assert.deepEqual(requests[3].input, next);
      }
    },
  );
}

for (const scenario of [
  "null on created",
  "wrong ID on completed",
  "null on completed",
  "no echo",
  "late matching echo",
  "buffer limit",
]) {
  test(
    `validates WebSocket continuation with ${scenario}`,
    options,
    async (t) => {
      const { wss, baseUrl } = await mockGateway(t);
      const client = adapter(t, baseUrl);
      const requests: Array<{
        input: unknown[];
        previous_response_id?: string;
      }> = [];
      const answer = {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "using full history" }],
      };
      const invalidDelta = { ...delta, delta: "unverified output" };
      let connections = 0;
      wss.on("connection", (socket) => {
        connections++;
        socket.on("message", (message) => {
          const request = JSON.parse(message.toString());
          requests.push(request);
          const response = {
            ...completed.response,
            id: `resp_${requests.length}`,
            output: [answer],
          };
          if (request.previous_response_id) {
            if (scenario === "null on created") {
              send(socket, {
                type: "response.created",
                response: { previous_response_id: null },
              });
            }
            if (scenario === "buffer limit") {
              send(socket, { ...invalidDelta, delta: "x".repeat(70 * 1024) });
            }
            send(socket, invalidDelta);
            const previousResponseId =
              scenario === "late matching echo"
                ? request.previous_response_id
                : scenario === "wrong ID on completed"
                  ? "resp_wrong"
                  : scenario === "null on completed"
                    ? null
                    : undefined;
            send(socket, {
              ...completed,
              response: {
                ...response,
                previous_response_id: previousResponseId,
              },
            });
          } else {
            send(socket, { ...completed, response });
          }
        });
      });
      const generate = async (input: unknown[]) =>
        (
          await client.request(
            JSON.stringify({ ...payload, input }),
            new AbortController().signal,
            "session",
          )
        ).text();
      const nextUser = { role: "user", content: "follow-up" };
      const full = [...payload.input, answer, nextUser];
      await generate(payload.input);
      const result = await generate(full);
      assert.equal(requests[1].previous_response_id, "resp_1");
      assert.deepEqual(requests[1].input, [nextUser]);
      if (scenario === "late matching echo") {
        assert.equal(requests.length, 2);
        assert.ok(result.startsWith(encodeEvent(invalidDelta)));
        assert.equal(connections, 1);
      } else {
        assert.doesNotMatch(result, /unverified output|resp_wrong/);
        assert.match(result, /using full history/);
        assert.equal(requests.length, 3);
        assert.equal(requests[2].previous_response_id, undefined);
        assert.deepEqual(requests[2].input, full);
        const next = [...full, answer, nextUser];
        await generate(next);
        assert.equal(requests.length, 4);
        assert.equal(requests[3].previous_response_id, undefined);
        assert.deepEqual(requests[3].input, next);
        assert.equal(
          connections,
          scenario === "null on created" || scenario === "buffer limit" ? 2 : 1,
        );
      }
    },
  );
}

test(
  "rejects overlapping requests and reconnects after signal and reader cancellation",
  options,
  async (t) => {
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl);
    let connections = 0;
    wss.on("connection", (socket) => {
      const generation = ++connections;
      socket.once("message", () => {
        send(socket, generation < 3 ? delta : completed);
      });
    });
    const controller = new AbortController();
    const first = await request(client, controller.signal);
    await assert.rejects(request(client), /already active/);
    const firstReader = first.body!.getReader();
    assert.equal(
      new TextDecoder().decode((await firstReader.read()).value),
      encodeEvent(delta),
    );
    const firstSocketClosed = once([...wss.clients][0], "close");
    const nextFrame = firstReader.read();
    const cancelled = new Error("cancelled by test");
    controller.abort(cancelled);
    await assert.rejects(nextFrame, (error) => error === cancelled);
    await firstSocketClosed;

    const second = await request(client);
    const secondSocketClosed = once([...wss.clients][0], "close");
    await second.body!.cancel();
    await secondSocketClosed;
    assert.equal(await (await request(client)).text(), encodeEvent(completed));
    assert.equal(connections, 3);
  },
);

test(
  "delivers queued frames before abrupt EOF and opens a new socket on the next request",
  options,
  async (t) => {
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl);
    const largeDelta = { ...delta, delta: "x".repeat(128 * 1024) };
    let connections = 0;
    wss.on("connection", (socket) => {
      const generation = ++connections;
      socket.once("message", () => {
        if (generation === 1) {
          send(socket, largeDelta);
          socket.send(JSON.stringify(delta), () => socket.terminate());
        } else {
          send(socket, completed);
        }
      });
    });
    const first = await request(client);
    await once([...wss.clients][0], "close");
    assert.equal(
      await first.text(),
      encodeEvent(largeDelta) + encodeEvent(delta),
    );
    assert.equal(await (await request(client)).text(), encodeEvent(completed));
    assert.equal(connections, 2);
  },
);

test(
  "preserves queued output and reports a policy close without retrying or exposing credentials",
  options,
  async (t) => {
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl);
    let requests = 0;
    wss.on("connection", (socket) => {
      socket.once("message", () => {
        requests++;
        send(socket, delta);
        socket.close(
          1008,
          `Policy violation: <b>access denied</b> ${apiKey} Bearer hidden-token`,
        );
      });
    });
    const stream = streamResponse(
      { id: payload.model, baseUrl, apiKey },
      {
        input: payload.input as ResponseItem[],
        transport: (body, signal) => client.request(body, signal),
      },
    );
    assert.deepEqual((await stream.next()).value, {
      type: "text_delta",
      delta: delta.delta,
    });
    await assert.rejects(stream.next(), (error: Error) => {
      assert.match(error.message, /1008.*access denied/);
      assert.doesNotMatch(error.message, /fixture-key|hidden-token|<|>/);
      return true;
    });
    assert.equal(requests, 1);
  },
);

test(
  "recognizes untyped WebSocket errors and explicit context overflow close reasons",
  options,
  async (t) => {
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl);
    let requests = 0;
    wss.on("connection", (socket) => {
      socket.on("message", () => {
        if (++requests === 1)
          send(socket, {
            error: { code: "insufficient_quota", message: "No credits" },
          });
        else socket.close(4000, "context_length_exceeded");
      });
    });
    const run = () =>
      streamResponse(
        { id: payload.model, baseUrl, apiKey },
        {
          input: payload.input as ResponseItem[],
          transport: (body, signal) => client.request(body, signal),
        },
      ).next();
    await assert.rejects(run(), /insufficient_quota.*No credits/);
    await assert.rejects(run(), /4000.*context_length_exceeded/);
    assert.equal(requests, 2);
  },
);

test(
  "reconnects and retries the current generation after a WebSocket service restart",
  options,
  async (t) => {
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl);
    const requests: string[] = [];
    let connections = 0;
    wss.on("connection", (socket) => {
      const first = ++connections === 1;
      socket.once("message", (message) => {
        requests.push(message.toString());
        if (first) {
          send(socket, delta);
          socket.close(1012);
        } else {
          send(socket, completed);
        }
      });
    });
    const seen = [];
    for await (const event of streamResponse(
      { id: payload.model, baseUrl, apiKey },
      {
        input: payload.input as ResponseItem[],
        transport: (body, signal) =>
          client.request(body, signal, "restart-fixture"),
      },
    ))
      seen.push(event);
    assert.equal(connections, 2);
    assert.deepEqual(requests, [requests[0], requests[0]]);
    assert.deepEqual(
      seen.map((event) => event.type),
      ["text_delta", "model_retry", "done"],
    );
    const retry = seen[1];
    assert.equal(retry?.type, "model_retry");
    assert.equal(retry.afterOutput, true);
  },
);

test(
  "streams 32 MiB of output with JSON escapes and replays it on the next turn",
  { timeout: 20_000 },
  async (t) => {
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl);
    const bytes = 32 * 1024 * 1024;
    const line = '"\\x\n';
    const text = line.repeat(bytes / line.length);
    const item = {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text }],
    };
    let requests = 0;
    let replayed = false;
    wss.on("connection", (socket) => {
      socket.on("message", (message) => {
        if (++requests > 1) {
          const request = JSON.parse(message.toString());
          replayed =
            request.input[1]?.content?.[0]?.text === text &&
            request.input[2]?.content === "continue";
          send(socket, completed);
          return;
        }
        send(socket, {
          type: "response.output_item.done",
          output_index: 0,
          item,
        });
        send(socket, {
          ...completed,
          response: { ...completed.response, output: [item] },
        });
      });
    });
    const run = async (input: ResponseItem[]) => {
      for await (const event of streamResponse(
        { id: payload.model, baseUrl, apiKey },
        { input, transport: (body, signal) => client.request(body, signal) },
      )) {
        if (event.type === "done") return event.response;
      }
      assert.fail("Expected a completed response");
    };
    const input: ResponseItem[] = [{ role: "user", content: "hello" }];
    const first = await run(input);
    assert.equal(Buffer.byteLength(first.text ?? ""), bytes);
    assert.ok(first.text === text);
    await run([
      ...input,
      ...first.output,
      { role: "user", content: "continue" },
    ]);
    assert.equal(requests, 2);
    assert.ok(replayed);
  },
);

test(
  "closes SSE on failed, incomplete, and error events and reconnects at the connection limit",
  options,
  async (t) => {
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl);
    const events = [
      {
        type: "response.failed",
        response: { error: { code: "server_error" } },
      },
      {
        type: "response.incomplete",
        response: { incomplete_details: { reason: "max_output_tokens" } },
      },
      { type: "error", error: { code: "invalid_request" } },
      { type: "error", error: { code: "websocket_connection_limit_reached" } },
      completed,
    ];
    let connections = 0;
    let creates = 0;
    wss.on("connection", (socket) => {
      connections++;
      socket.on("message", () => send(socket, events[creates++]));
    });
    for (const event of events) {
      assert.equal(await (await request(client)).text(), encodeEvent(event));
    }
    assert.equal(connections, 2);
  },
);

test(
  "preserves HTTP upgrade errors and never follows redirects",
  options,
  async (t) => {
    let upgrades = 0;
    const { wss, baseUrl } = await mockGateway(t, (request, socket, accept) => {
      upgrades++;
      assert.equal(request.url, "/gateway/v1/responses");
      if (upgrades === 1) {
        const detail = '{"error":"overloaded"}';
        socket.end(
          "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 6\r\nContent-Type: application/json\r\n" +
            `Content-Length: ${detail.length}\r\n\r\n${detail}`,
        );
      } else if (upgrades === 2) {
        socket.end(
          "HTTP/1.1 307 Temporary Redirect\r\nLocation: /redirected\r\nContent-Length: 0\r\n\r\n",
        );
      } else if (upgrades === 3) {
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
      } else {
        accept();
      }
    });
    const client = adapter(t, baseUrl);
    wss.on("connection", (socket) =>
      socket.on("message", () => send(socket, completed)),
    );
    const rejected = await request(client);
    assert.equal(rejected.status, 429);
    assert.equal(rejected.headers.get("retry-after"), "6");
    assert.deepEqual(await rejected.json(), { error: "overloaded" });
    assert.equal((await request(client)).status, 307);
    assert.equal(upgrades, 2);
    await assert.rejects(
      request(client),
      /upgrade returned HTTP 200; expected HTTP 101/,
    );
    assert.equal(await (await request(client)).text(), encodeEvent(completed));
    assert.equal(upgrades, 4);
  },
);

test(
  "can abort a pending HTTP upgrade and retry on a fresh connection",
  options,
  async (t) => {
    let upgrades = 0;
    const { server, wss, baseUrl } = await mockGateway(
      t,
      (_request, socket, accept) => {
        if (++upgrades === 1) {
          socket.once("end", () => socket.end());
          socket.resume();
        } else {
          accept();
        }
      },
    );
    const client = adapter(t, baseUrl);
    wss.on("connection", (socket) =>
      socket.on("message", () => send(socket, completed)),
    );
    const controller = new AbortController();
    const pendingUpgrade = once(server, "upgrade");
    const first = request(client, controller.signal);
    const [, socket] = await pendingUpgrade;
    const closed = once(socket, "close");
    const cancelled = new Error("aborted upgrade");
    controller.abort(cancelled);
    await assert.rejects(first, (error) => error === cancelled);
    await closed;
    assert.equal(await (await request(client)).text(), encodeEvent(completed));
  },
);

test(
  "expires and reconnects an idle socket and shuts down an active reader",
  options,
  async (t) => {
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl, 500);
    let connections = 0;
    wss.on("connection", (socket) => {
      const generation = ++connections;
      socket.on("message", () => {
        if (generation === 1) send(socket, completed);
      });
    });
    const pending = await request(client);
    const idleSocketClosed = once([...wss.clients][0], "close");
    assert.equal(await pending.text(), encodeEvent(completed));
    await idleSocketClosed;
    const active = await request(client);
    const activeSocketClosed = once([...wss.clients][0], "close");
    const pendingRead = active.body!.getReader().read();
    client.close();
    await assert.rejects(pendingRead, /adapter is closed/);
    await activeSocketClosed;
    await assert.rejects(request(client), /adapter is closed/);
    assert.equal(connections, 2);
  },
);

test(
  "rejects invalid endpoints and non-object create bodies",
  options,
  async (t) => {
    for (const url of [
      "/v1",
      "ws://localhost/v1",
      "http://user@localhost",
      "https://localhost/v1?",
      "https://localhost/v1#fragment",
    ]) {
      assert.throws(
        () => createResponsesWebSocket(url, apiKey),
        /requires an HTTP\(S\) base URL/,
      );
    }
    const { wss, baseUrl } = await mockGateway(t);
    const client = adapter(t, baseUrl);
    for (const invalid of ["null", "[]", '"string"']) {
      await assert.rejects(
        client.request(invalid, new AbortController().signal),
        /body must be a JSON object/,
      );
    }
    assert.equal(wss.clients.size, 0);
  },
);
