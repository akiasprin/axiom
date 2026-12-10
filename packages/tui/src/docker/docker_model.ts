import {
  createResponsesWebSocket,
  transientNetworkCode,
  modelRequestInit,
  modelRequestUrl,
  modelResponseHeaders,
  modelRoutes,
  type ModelRequest,
  type ModelTransport,
  type WebSocketResponseEvent,
} from "@axiom/core";
import { dockerDefaults, providerDefaults } from "@axiom/settings";

export type ModelToHost =
  | { type: "model_request"; id: number; request: ModelRequest }
  | { type: "model_pull" | "model_cancel"; id: number }
  | { type: "model_close_session"; sessionId: string };

export type ModelToGuest =
  | {
      type: "model_head";
      id: number;
      status: number;
      headers: [string, string][];
      hasBody: boolean;
    }
  | { type: "model_chunk"; id: number; data: string }
  | { type: "model_websocket_event"; id: number; event: WebSocketResponseEvent }
  | { type: "model_end"; id: number }
  | { type: "model_error"; id: number; message: string; code?: string };

export function dockerGateway(baseUrl: string): URL {
  const url = new URL(baseUrl);
  if (
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Docker --base-url must be an HTTP(S) gateway URL without credentials, a query, or a fragment.",
    );
  }
  // Docker Desktop exposes host services at this name to guests. The launcher is already on the host.
  if (url.protocol === "http:" && url.hostname === "host.docker.internal")
    url.hostname = "127.0.0.1";
  return url;
}

function validSessionId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256;
}

function validRequest(
  request: ModelRequest | undefined,
): request is ModelRequest {
  if (
    !request ||
    typeof request.route !== "string" ||
    !Object.hasOwn(modelRoutes, request.route) ||
    ("websocket" in request &&
      (request.route !== "responses" || request.websocket !== true)) ||
    ("sessionId" in request &&
      (request.route !== "responses" ||
        request.websocket !== true ||
        !validSessionId(request.sessionId)))
  )
    return false;
  if (request.route === "model") {
    const id = request.modelId;
    return (
      typeof id === "string" &&
      id.length > 0 &&
      !id.split(/[\\/]/).some((segment) => segment === "." || segment === "..")
    );
  }
  return (
    modelRoutes[request.route].method === "GET" ||
    ("body" in request &&
      typeof request.body === "string" &&
      Buffer.byteLength(request.body) <= providerDefaults.maxRequestBodyBytes)
  );
}

async function requestGateway(
  gateway: URL,
  apiKey: string,
  request: ModelRequest,
  signal: AbortSignal,
): Promise<Response> {
  let url = new URL(modelRequestUrl(gateway.href, request));
  const init = modelRequestInit(apiKey, request);
  const prefix = gateway.pathname.replace(/\/+$/, "");
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, { ...init, signal, redirect: "manual" });
    const location = response.headers.get("location");
    if (!location || ![301, 302, 303, 307, 308].includes(response.status))
      return response;
    await response.body?.cancel();
    const target = new URL(location, url);
    if (
      target.origin !== gateway.origin ||
      target.username ||
      target.password ||
      (target.pathname !== prefix && !target.pathname.startsWith(`${prefix}/`))
    ) {
      throw new Error(
        "The Docker model gateway redirected outside its configured base URL.",
      );
    }
    if (redirects >= dockerDefaults.model.maxRedirects)
      throw new Error("The Docker model gateway redirected too many times.");
    if (init.method === "POST" && [301, 302, 303].includes(response.status)) {
      init.method = "GET";
      init.body = undefined;
      init.headers = { Authorization: `Bearer ${apiKey}` };
    }
    url = target;
  }
}

interface Upstream {
  abort: AbortController;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  reading?: boolean;
}

/** The host owns the gateway URL, credentials and each session's upstream connection. */
export function createDockerModelHost(
  gateway: URL,
  apiKey: string,
  enableWebSocket = false,
) {
  // Each adapter tracks one generation and its own continuation state.
  const webSockets = new Map<
    string | undefined,
    ReturnType<typeof createResponsesWebSocket>
  >();
  const active = new Map<number, Upstream>();
  let closed = false;
  const cancel = (id: number) => {
    const entry = active.get(id);
    active.delete(id);
    entry?.abort.abort();
    void entry?.reader?.cancel().catch(() => {});
  };
  const handle = async (
    message: ModelToHost,
    send: (frame: ModelToGuest) => void,
  ) => {
    if (closed) return;
    if (message.type === "model_close_session") {
      if (validSessionId(message.sessionId)) {
        webSockets.get(message.sessionId)?.close();
        webSockets.delete(message.sessionId);
      }
      return;
    }
    const { id } = message;
    if (!Number.isSafeInteger(id) || id < 1) return;
    if (message.type === "model_cancel") return cancel(id);
    let entry = active.get(id);
    if (message.type === "model_request") {
      if (entry) return;
      if (
        active.size >= dockerDefaults.model.maxActiveRequests ||
        !validRequest(message.request)
      ) {
        send({
          type: "model_error",
          id,
          message: "Invalid or excess Docker model request.",
        });
        return;
      }
      const request = message.request;
      entry = { abort: new AbortController() };
      active.set(id, entry);
      try {
        let response: Response;
        if (request.route === "responses" && request.websocket === true) {
          if (!enableWebSocket)
            throw new Error(
              "The Docker model WebSocket transport is disabled.",
            );
          let webSocket = webSockets.get(request.sessionId);
          if (!webSocket) {
            if (webSockets.size >= dockerDefaults.model.maxActiveRequests)
              throw new Error("Too many Docker model WebSocket sessions.");
            webSocket = createResponsesWebSocket(gateway.href, apiKey);
            webSockets.set(request.sessionId, webSocket);
          }
          response = await webSocket.request(
            request.body,
            entry.abort.signal,
            request.sessionId,
            (event) => send({ type: "model_websocket_event", id, event }),
          );
        } else {
          response = await requestGateway(
            gateway,
            apiKey,
            request,
            entry.abort.signal,
          );
        }
        if (active.get(id) !== entry) {
          await response.body?.cancel();
          return;
        }
        entry.reader = response.body?.getReader();
        const headers: [string, string][] = [];
        for (const name of modelResponseHeaders) {
          const value = response.headers.get(name);
          if (value !== null) headers.push([name, value]);
        }
        if (!entry.reader) active.delete(id);
        send({
          type: "model_head",
          id,
          status: response.status,
          headers,
          hasBody: Boolean(entry.reader),
        });
      } catch (error) {
        if (active.get(id) !== entry) return;
        cancel(id);
        const code = transientNetworkCode(error);
        const detail = (error as Error).message.replaceAll(
          apiKey,
          "[redacted]",
        );
        send({
          type: "model_error",
          id,
          message: `Docker model gateway request failed: ${detail}`,
          ...(code ? { code } : {}),
        });
      }
      return;
    }
    if (!entry?.reader || entry.reading) return;
    // Each guest pull permits one upstream read, keeping slow readers from buffering the stream.
    entry.reading = true;
    try {
      const result = await entry.reader.read();
      if (active.get(id) !== entry) return;
      if (result.done) {
        active.delete(id);
        send({ type: "model_end", id });
      } else {
        send({
          type: "model_chunk",
          id,
          data: Buffer.from(result.value).toString("base64"),
        });
      }
    } catch (error) {
      if (active.get(id) !== entry) return;
      cancel(id);
      const code = transientNetworkCode(error);
      send({
        type: "model_error",
        id,
        message: "Docker model gateway stream ended unexpectedly.",
        ...(code ? { code } : {}),
      });
    } finally {
      entry.reading = false;
    }
  };
  return {
    handle,
    close: () => {
      if (closed) return;
      closed = true;
      for (const id of active.keys()) cancel(id);
      for (const socket of webSockets.values()) socket.close();
      webSockets.clear();
    },
  };
}

export type DockerModelHost = ReturnType<typeof createDockerModelHost>;

export function createDockerModelClient(send: (frame: ModelToHost) => void) {
  const pending = new Map<number, (frame: ModelToGuest) => void>();
  let nextId = 0;
  let closed = false;
  const transport: ModelTransport = (request, signal, observeWebSocket) => {
    if (closed)
      return Promise.reject(new Error("The Docker model connection closed."));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = ++nextId;
    return new Promise<Response>((resolve, reject) => {
      const cleanup = () => {
        pending.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      let response: ReadableStreamDefaultController<Uint8Array> | undefined;
      let headReceived = false;
      const fail = (error: unknown) => {
        cleanup();
        if (response) response.error(error);
        else reject(error);
      };
      const abort = () => {
        send({ type: "model_cancel", id });
        fail(signal?.reason);
      };
      pending.set(id, (frame) => {
        switch (frame.type) {
          case "model_error": {
            const error = new Error(frame.message);
            fail(
              frame.code ? Object.assign(error, { code: frame.code }) : error,
            );
            break;
          }
          case "model_head": {
            if (headReceived) return;
            headReceived = true;
            const body = frame.hasBody
              ? new ReadableStream<Uint8Array>(
                  {
                    start: (controller) => {
                      response = controller;
                    },
                    pull: () => send({ type: "model_pull", id }),
                    cancel: () => {
                      cleanup();
                      send({ type: "model_cancel", id });
                    },
                  },
                  { highWaterMark: 0 },
                )
              : null;
            if (!body) cleanup();
            resolve(
              new Response(body, {
                status: frame.status,
                headers: frame.headers,
              }),
            );
            break;
          }
          case "model_chunk":
            response?.enqueue(Buffer.from(frame.data, "base64"));
            break;
          case "model_websocket_event":
            observeWebSocket?.(frame.event);
            break;
          case "model_end":
            cleanup();
            response?.close();
            break;
        }
      });
      signal?.addEventListener("abort", abort, { once: true });
      send({ type: "model_request", id, request });
    });
  };
  return {
    transport,
    closeSession: (sessionId: string) => {
      if (!closed) send({ type: "model_close_session", sessionId });
    },
    receive: (frame: ModelToGuest) => pending.get(frame.id)?.(frame),
    close: () => {
      closed = true;
      for (const [id, receive] of pending)
        receive({
          type: "model_error",
          id,
          message: "The Docker model connection closed.",
        });
    },
  };
}
