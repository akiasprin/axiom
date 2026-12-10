import type { BridgeSlashCommandSpec } from "../../../src/protocol_types.ts";

export interface DeviceSummary {
  id: string;
  name: string;
  current?: boolean;
  lastSeenAt: string;
}

export interface AuthMePayload {
  device: { id: string; name: string };
  host: string;
  workspaces?: string[];
  commands?: BridgeSlashCommandSpec[];
}

export interface ApiResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T;
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export async function api<T = Record<string, unknown>>(
  url: string,
  init: RequestInit = {},
): Promise<ApiResult<T>> {
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init.body && !(init.body instanceof Blob)
        ? { "Content-Type": "application/json" }
        : {}),
      ...(init.headers || {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T;
  if (res.status === 401 && !init.signal?.aborted) {
    unauthorizedHandler?.();
  }
  return { ok: res.ok, status: res.status, data };
}

export function requestSlashCommand(
  sid: string,
  text: string,
  signal?: AbortSignal,
) {
  return api<{
    output?: string;
    error?: string;
    permissions?: readonly string[];
    models?: string[];
  }>(`/api/sessions/${encodeURIComponent(sid)}/commands`, {
    method: "POST",
    body: JSON.stringify({ text }),
    signal,
  });
}
