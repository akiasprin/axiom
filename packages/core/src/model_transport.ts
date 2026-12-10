import type { ModelConfig } from "./provider_contract.ts";

/** Shared by the provider and runtimes that make model requests on its behalf. */
export const modelRoutes = Object.freeze({
  responses: { method: "POST", path: "/responses" },
  compact: { method: "POST", path: "/responses/compact" },
  inputTokens: { method: "POST", path: "/responses/input_tokens" },
  imageGenerations: { method: "POST", path: "/images/generations" },
  imageEdits: { method: "POST", path: "/images/edits" },
  models: { method: "GET", path: "/models" },
  model: { method: "GET", path: "/models" },
} as const);

/** Response headers the client uses for decoding and retry timing over delegated transports. */
export const modelResponseHeaders = ["content-type", "retry-after"] as const;

type Route = keyof typeof modelRoutes;
export type ModelRequest =
  | {
      route: {
        [K in Route]: (typeof modelRoutes)[K]["method"] extends "POST"
          ? K
          : never;
      }[Exclude<Route, "responses">];
      body: string;
    }
  | {
      route: "responses";
      body: string;
      websocket?: true;
      sessionId?: string;
      /** Consistent client request ID shared across retry attempts of one turn. */
      clientRequestId?: string;
    }
  | { route: "models" }
  | { route: "model"; modelId: string };

export type WebSocketResponseEvent = "continued" | "replayed";
export type WebSocketResponseObserver = (event: WebSocketResponseEvent) => void;

export type ModelTransport = (
  request: ModelRequest,
  signal?: AbortSignal,
  observeWebSocket?: WebSocketResponseObserver,
) => Promise<Response>;

export function modelRequestUrl(
  baseUrl: string,
  request: ModelRequest,
): string {
  const path = modelRoutes[request.route].path;
  const suffix =
    request.route === "model" ? `/${encodeURIComponent(request.modelId)}` : "";
  return `${baseUrl.replace(/\/+$/, "")}${path}${suffix}`;
}

export function modelRequestInit(
  apiKey: string,
  request: ModelRequest,
): RequestInit {
  const body = "body" in request ? request.body : undefined;
  const clientRequestId =
    "clientRequestId" in request ? request.clientRequestId : undefined;
  return {
    method: modelRoutes[request.route].method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(clientRequestId ? { "X-Client-Request-Id": clientRequestId } : {}),
    },
    body,
  };
}

export function fetchModel(
  model: Pick<ModelConfig, "baseUrl" | "apiKey" | "transport">,
  request: ModelRequest,
  signal?: AbortSignal,
): Promise<Response> {
  if (model.transport) return model.transport(request, signal);
  return fetch(modelRequestUrl(model.baseUrl, request), {
    ...modelRequestInit(model.apiKey, request),
    signal,
  });
}
