import type { IncomingMessage } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { providerDefaults } from "@axiom/settings";
import WebSocket, { type RawData } from "ws";
import { gatewayBodyError, parseResponseEvent } from "./provider.ts";
import {
  modelResponseHeaders,
  modelRoutes,
  type WebSocketResponseEvent,
  type WebSocketResponseObserver,
} from "./model_transport.ts";

const { maxMessageBytes, highWaterMarkBytes, maxUpgradeErrorBytes } =
  providerDefaults.webSocket;
const maxQueuedBytes = maxMessageBytes + 2 * highWaterMarkBytes;
const terminalEvents = new Set([
  "response.completed",
  "response.failed",
  "response.incomplete",
  "error",
]);
const connectionLimitCode = "websocket_connection_limit_reached";
// Protocol, data, policy and authentication rejections won't improve on reconnect.
const rejectionCodes = new Set([
  1002, 1003, 1007, 1008, 1009, 1010, 4400, 4401, 4403,
]);

function parseResponsePayload(body: string): Record<string, unknown> {
  if (Buffer.byteLength(body) > providerDefaults.maxRequestBodyBytes) {
    throw new Error(
      `REQUEST_TOO_LARGE: Responses request exceeds ${providerDefaults.maxRequestBodyBytes} bytes.`,
    );
  }
  const payload = JSON.parse(body) as Record<string, unknown> | null;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("The Responses request body must be a JSON object.");
  }
  // Only the adapter can select a prior response from this connection.
  for (const field of [
    "stream",
    "stream_options",
    "background",
    "background_options",
    "previous_response_id",
    "conversation",
    "stream_id",
    "generate",
    "type",
    "event_id",
    "response_id",
    "response",
  ]) {
    delete payload[field];
  }
  return payload;
}

function responseCreateMessage(payload: Record<string, unknown>): string {
  const message = JSON.stringify({ type: "response.create", ...payload });
  if (Buffer.byteLength(message) > maxMessageBytes) {
    throw new Error(
      `REQUEST_TOO_LARGE: Responses WebSocket message exceeds ${maxMessageBytes} bytes.`,
    );
  }
  return message;
}

interface ResponseEventError {
  code?: string;
  type?: string;
  param?: string;
  message?: string;
}

interface ResponseEvent extends ResponseEventError {
  type: string;
  error?: ResponseEventError;
  response?: {
    id?: unknown;
    status?: unknown;
    previous_response_id?: unknown;
    output?: unknown;
    error?: ResponseEventError;
  };
}

interface Continuation {
  sessionId: string;
  model: string;
  responseId: string;
  input: unknown[];
}

function continuationRejection(
  details: ResponseEventError,
): "missing" | "unsupported" | undefined {
  const code = details.code ?? details.type;
  if (
    code === "previous_response_not_found" ||
    code === "invalid_previous_response_id"
  )
    return "missing";
  const message = typeof details.message === "string" ? details.message : "";
  if (
    /\bno (?:function |matching )?tool call found for (?:function |tool )?call output\b/i.test(
      message,
    )
  )
    return "missing";
  if (
    details.param !== "previous_response_id" &&
    !/\bprevious_response_id\b/i.test(message)
  )
    return;
  if (
    /\b(?:not found|unknown response|does not exist|expired)\b/i.test(message)
  )
    return "missing";
  if (
    code === "unknown_parameter" ||
    code === "unsupported_parameter" ||
    code === "unsupported_value" ||
    /\b(?:unknown|unsupported|unrecognized|unexpected|not support(?:ed)?|not allowed|not permitted|extra inputs)\b/i.test(
      message,
    )
  )
    return "unsupported";
  return "missing";
}

/**
 * Adapt one Responses generation at a time on a reusable WebSocket to SSE.
 * The timeout covers the upgrade and idle connection reuse. The caller's signal governs streaming.
 */
export function createResponsesWebSocket(
  baseUrl: string,
  apiKey: string,
  timeoutMs: number = providerDefaults.timeoutMs,
): {
  request(
    body: string,
    signal: AbortSignal,
    sessionId?: string,
    observe?: WebSocketResponseObserver,
  ): Promise<Response>;
  close(): void;
} {
  const endpoint = URL.parse(baseUrl);
  if (
    !endpoint ||
    !/^https?:$/.test(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    /[?#]/.test(endpoint.href)
  ) {
    throw new Error(
      "Responses WebSocket requires an HTTP(S) base URL without credentials, a query, or a fragment.",
    );
  }
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  endpoint.pathname =
    endpoint.pathname.replace(/\/+$/, "") + modelRoutes.responses.path;

  const address = endpoint.href;
  const encoder = new TextEncoder();
  let connection: WebSocket | undefined;
  let continuation: Continuation | undefined;
  let continuationUnsupported = false;
  let idleTimer: NodeJS.Timeout | undefined;
  let cancelActive: ((error: unknown) => void) | undefined;
  let closed = false;

  function forgetConnection(socket: WebSocket): void {
    if (connection !== socket) return;
    clearTimeout(idleTimer);
    connection = undefined;
    continuation = undefined;
  }

  function disconnect(socket: WebSocket): void {
    forgetConnection(socket);
    socket.terminate();
  }

  function connect(): WebSocket {
    const socket = new WebSocket(address, {
      headers: { Authorization: `Bearer ${apiKey}` },
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: maxMessageBytes,
    });
    // ws may emit an error after an aborted upgrade has already been cleaned up.
    socket.on("error", () => {
      if (connection === socket && !cancelActive) disconnect(socket);
    });
    socket.once("close", () => forgetConnection(socket));
    socket.on("message", () => {
      // Data received between responses cannot belong to the next request.
      if (connection === socket && !cancelActive) disconnect(socket);
    });
    connection = socket;
    return socket;
  }

  async function request(
    body: string,
    signal: AbortSignal,
    sessionId?: string,
    observe?: WebSocketResponseObserver,
  ): Promise<Response> {
    if (closed) throw new Error("The Responses WebSocket adapter is closed.");
    signal.throwIfAborted();
    if (cancelActive)
      throw new Error("A Responses WebSocket request is already active.");
    const payload = parseResponsePayload(body);
    const reusedSocket =
      connection?.readyState === WebSocket.OPEN ? connection : undefined;
    const previous = reusedSocket && continuation;
    const input: unknown[] | undefined = Array.isArray(payload.input)
      ? payload.input
      : undefined;
    const model = typeof payload.model === "string" ? payload.model : undefined;
    const canContinue =
      sessionId &&
      model &&
      input &&
      payload.store === false &&
      !continuationUnsupported;
    // Compare against what the server consumed and returned. Rewrites such as
    // compaction or a changed tool call ID require a new chain with full input.
    const parent =
      canContinue &&
      previous &&
      previous.sessionId === sessionId &&
      previous.model === model &&
      input.length > previous.input.length &&
      previous.input.every((item, index) =>
        isDeepStrictEqual(item, input[index]),
      )
        ? previous
        : undefined;
    let incremental = parent !== undefined;
    let message = responseCreateMessage(
      parent && input
        ? {
            ...payload,
            previous_response_id: parent.responseId,
            input: input.slice(parent.input.length),
          }
        : payload,
    );
    // A failed attempt must never leave the old ID available for a retry.
    continuation = undefined;
    let socket = reusedSocket ?? connect();
    clearTimeout(idleTimer);

    return new Promise<Response>((resolve, reject) => {
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      let outputStarted = false;
      let parentConfirmed = false;
      const unconfirmedFrames: Uint8Array[] = [];
      let unconfirmedBytes = 0;
      let unconfirmedOutput = false;
      let finishRejection: (() => void) | undefined;
      let timer: NodeJS.Timeout;

      function unlisten(): void {
        clearTimeout(timer);
        socket.off("open", onOpen);
        socket.off("unexpected-response", onUnexpectedResponse);
        socket.off("close", onClose);
        socket.off("error", onError);
        socket.off("message", onMessage);
      }

      function cleanup(): void {
        unlisten();
        cancelActive = undefined;
        signal.removeEventListener("abort", onAbort);
      }

      function fail(error: unknown): void {
        if (cancelActive !== fail) return;
        cleanup();
        disconnect(socket);
        if (stream) stream.error(error);
        else reject(error);
      }

      function onAbort(): void {
        fail(signal.reason);
      }

      function sendMessage(): void {
        const activeSocket = socket;
        activeSocket.send(message, (error) => {
          if (error && cancelActive === fail && socket === activeSocket)
            disconnect(activeSocket);
        });
      }

      function report(event: WebSocketResponseEvent): void {
        try {
          observe?.(event);
        } catch {
          // Diagnostics must not change the outcome of a model request.
        }
      }

      function replayFull(reconnect: boolean): void {
        incremental = false;
        unconfirmedFrames.length = 0;
        try {
          message = responseCreateMessage(payload);
          report("replayed");
          if (reconnect) {
            unlisten();
            disconnect(socket);
            socket = connect();
            listen();
          } else {
            sendMessage();
          }
        } catch (error) {
          fail(error);
        }
      }

      function onOpen(): void {
        clearTimeout(timer);
        try {
          sendMessage();
        } catch (error) {
          fail(error);
          return;
        }
        if (stream) return;
        const body = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              stream = controller;
            },
            pull() {
              if (cancelActive === fail && socket.isPaused) socket.resume();
            },
            cancel() {
              if (cancelActive !== fail) return;
              cleanup();
              disconnect(socket);
            },
          },
          new ByteLengthQueuingStrategy({ highWaterMark: highWaterMarkBytes }),
        );
        resolve(
          new Response(body, {
            headers: { "Content-Type": "text/event-stream" },
          }),
        );
      }

      function onUnexpectedResponse(
        _request: unknown,
        response: IncomingMessage,
      ): void {
        const status = response.statusCode ?? 502;
        if (status < 300 || status > 599) {
          fail(
            new Error(
              `Responses WebSocket upgrade returned HTTP ${status}; expected HTTP 101.`,
            ),
          );
          return;
        }
        const headers = new Headers();
        for (const name of modelResponseHeaders) {
          const value = response.headers[name];
          if (typeof value === "string") headers.set(name, value);
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        function finish(): void {
          if (cancelActive !== fail) return;
          cleanup();
          disconnect(socket);
          const body = bytes
            ? Buffer.concat(chunks, bytes).toString("utf8")
            : null;
          if (stream) {
            stream.error(
              new Error(
                `Responses WebSocket replay upgrade returned HTTP ${status}${body ? `: ${gatewayBodyError(body, apiKey).detail}` : ""}`,
              ),
            );
          } else {
            resolve(new Response(body, { status, headers }));
          }
        }
        finishRejection = finish;
        if (status === 304) {
          finish();
          return;
        }
        response.on("data", (chunk: Buffer) => {
          if (cancelActive !== fail) return;
          const slice = chunk.subarray(0, maxUpgradeErrorBytes - bytes);
          chunks.push(slice);
          bytes += slice.length;
          if (bytes === maxUpgradeErrorBytes) finish();
        });
        response.once("end", finish);
        response.once("close", finish);
        response.on("error", finish);
      }

      function onClose(code: number, reason: Buffer): void {
        if (finishRejection) {
          finishRejection();
        } else if (stream) {
          // An error on the controller would discard already queued model output.
          // Leave transient closes as EOF so the provider retains its retry budget.
          cleanup();
          const { detail, permanent, retryCode } = gatewayBodyError(
            reason.toString(),
            apiKey,
          );
          if (
            permanent ||
            /\b(?:invalid[_ -]api[_ -]key|unauthorized|forbidden|authentication[_ -]failed)\b/i.test(
              detail,
            ) ||
            (rejectionCodes.has(code) &&
              !retryCode &&
              !/\brate[_ -]limit/i.test(detail))
          ) {
            const error = {
              type: "error",
              message: `WebSocket closed (${code})${reason.length ? `: ${detail}` : ""}`,
            };
            stream.enqueue(
              encoder.encode(`data: ${JSON.stringify(error)}\n\n`),
            );
          }
          stream.close();
        } else {
          fail(
            Object.assign(
              new Error("The Responses WebSocket closed during upgrade."),
              { code: "ECONNRESET" },
            ),
          );
        }
      }

      function onError(error: Error): void {
        if (finishRejection) finishRejection();
        else if (stream) disconnect(socket);
        else fail(error);
      }

      function onMessage(data: RawData): void {
        if (!stream) return;
        let event: ResponseEvent | undefined;
        let frame: Uint8Array;
        try {
          event = parseResponseEvent(data.toString());
          if (event === undefined) return;
          if (typeof event?.type !== "string") {
            throw new TypeError("Expected an event with a type.");
          }
          frame = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
        } catch {
          fail(new Error("Invalid Responses WebSocket event."));
          return;
        }
        const details = event.response?.error ?? event.error ?? event;
        const terminal = terminalEvents.has(event.type);
        const isOutput =
          !terminal &&
          event.type !== "response.created" &&
          event.type !== "response.queued" &&
          event.type !== "response.in_progress";
        const response = event.response;
        if (incremental && parent) {
          if (event.type === "error" || event.type === "response.failed") {
            const rejection = continuationRejection(details);
            if (rejection === "unsupported") continuationUnsupported = true;
            if (rejection && !outputStarted) {
              replayFull(false);
              return;
            }
          } else if (
            response &&
            Object.hasOwn(response, "previous_response_id")
          ) {
            if (response.previous_response_id !== parent.responseId) {
              continuationUnsupported = true;
              if (outputStarted)
                fail(
                  new Error(
                    "Responses WebSocket returned the wrong previous_response_id after model output.",
                  ),
                );
              else replayFull(!terminal);
              return;
            }
            parentConfirmed = true;
          }
          if (!parentConfirmed) {
            if (event.type === "response.completed") {
              continuationUnsupported = true;
              replayFull(false);
              return;
            }
            if (!terminal) {
              // Gate output until the server confirms that it used the parent.
              unconfirmedBytes += frame.byteLength;
              if (unconfirmedBytes > highWaterMarkBytes) {
                continuationUnsupported = true;
                replayFull(true);
              } else {
                unconfirmedFrames.push(frame);
                unconfirmedOutput ||= isOutput;
              }
              return;
            }
          }
        }
        if (parentConfirmed && unconfirmedFrames.length) {
          for (const pending of unconfirmedFrames) stream.enqueue(pending);
          outputStarted ||= unconfirmedOutput;
          unconfirmedFrames.length = 0;
        }
        const queuedBytes = highWaterMarkBytes - (stream.desiredSize ?? 0);
        if (
          frame.byteLength > maxMessageBytes ||
          queuedBytes + frame.byteLength > maxQueuedBytes
        ) {
          fail(
            new Error("Responses WebSocket stream buffer exceeded its limit."),
          );
          return;
        }
        stream.enqueue(frame);
        if (terminal) {
          if (
            event.type === "response.completed" &&
            response?.status === "completed" &&
            Array.isArray(response.output)
          ) {
            if (incremental && parentConfirmed) report("continued");
            if (
              sessionId &&
              model &&
              input &&
              payload.store === false &&
              !continuationUnsupported &&
              typeof response.id === "string" &&
              response.id &&
              response.output.length > 0
            ) {
              continuation = {
                sessionId,
                model,
                responseId: response.id,
                input: [...input, ...response.output],
              };
            }
          }
          cleanup();
          stream.close();
          if ((details.code ?? details.type) === connectionLimitCode) {
            disconnect(socket);
          } else if (
            connection === socket &&
            socket.readyState === WebSocket.OPEN
          ) {
            idleTimer = setTimeout(() => disconnect(socket), timeoutMs).unref();
            if (socket.isPaused) socket.resume();
          }
        } else {
          outputStarted ||= isOutput;
          if ((stream.desiredSize ?? 0) <= 0) socket.pause();
        }
      }

      function listen(): void {
        timer = setTimeout(() => {
          if (finishRejection) finishRejection();
          else
            fail(
              Object.assign(
                new Error(
                  `Responses WebSocket upgrade timed out after ${timeoutMs}ms.`,
                ),
                { code: "ETIMEDOUT" },
              ),
            );
        }, timeoutMs);
        socket.once("unexpected-response", onUnexpectedResponse);
        socket.once("close", onClose);
        socket.on("error", onError);
        socket.on("message", onMessage);
        if (socket.readyState === WebSocket.OPEN) onOpen();
        else socket.once("open", onOpen);
      }

      cancelActive = fail;
      signal.addEventListener("abort", onAbort, { once: true });
      listen();
    });
  }

  return {
    request,
    close() {
      closed = true;
      if (cancelActive)
        cancelActive(new Error("The Responses WebSocket adapter is closed."));
      else if (connection) disconnect(connection);
    },
  };
}
