/** Optional model capacity advertised by OpenAI-compatible gateways. */

import { cliDefaults, providerDefaults } from "@axiom/settings";
import { fetchModel, type ModelRequest } from "./model_transport.ts";
import type { ModelConfig } from "./provider_contract.ts";

export interface GatewayModelSpecs {
  contextWindowTokens?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

function tokenLimit(
  value: unknown,
  minimum: number = providerDefaults.minAdvertisedInputTokens,
): number | undefined {
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value)
        ? Number(value)
        : NaN;
  return Number.isSafeInteger(number) && number >= minimum ? number : undefined;
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function parseGatewayModelSpecs(
  value: unknown,
  modelId: string,
): GatewayModelSpecs | null {
  const root = object(value);
  const record = object(root?.data) ?? root;
  if (!record || record.id !== modelId) return null;
  const top = object(record.top_provider);
  const limits = object(record.limits);
  const contexts = [
    record.context_length,
    record.context_window,
    record.max_model_len,
    record.max_context_tokens,
    top?.context_length,
  ]
    .map(tokenLimit)
    .filter((n): n is number => n !== undefined);
  const contextWindowTokens = contexts.length
    ? Math.min(...contexts)
    : undefined;
  const maxInputTokens = tokenLimit(
    record.max_input_tokens ?? limits?.max_input_tokens,
  );
  const maxOutputTokens = tokenLimit(
    record.max_output_tokens ??
      record.max_completion_tokens ??
      top?.max_completion_tokens,
    1,
  );
  if (
    contextWindowTokens === undefined &&
    maxInputTokens === undefined &&
    maxOutputTokens === undefined
  )
    return null;
  return {
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(maxInputTokens !== undefined &&
    (contextWindowTokens === undefined || maxInputTokens <= contextWindowTokens)
      ? { maxInputTokens }
      : {}),
    ...(maxOutputTokens !== undefined &&
    (contextWindowTokens === undefined || maxOutputTokens < contextWindowTokens)
      ? { maxOutputTokens }
      : {}),
  };
}

type Gateway = Pick<ModelConfig, "baseUrl" | "apiKey" | "transport">;

async function withModelMetadata<T>(
  gateway: Gateway,
  signal: AbortSignal | undefined,
  readMetadata: (
    read: (request: ModelRequest) => Promise<unknown>,
  ) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Model metadata timed out.")),
    providerDefaults.modelMetadataTimeoutMs,
  );
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const read = async (request: ModelRequest): Promise<unknown> => {
    const res = await fetchModel(gateway, request, controller.signal);
    if (!res.ok) {
      // Release the upstream response before trying another metadata endpoint.
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const text = await res.text();
    if (text.length > providerDefaults.maxModelMetadataChars) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  };
  try {
    return await readMetadata(read);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function modelEntries(value: unknown): unknown[] | null {
  const listing = object(value);
  return Array.isArray(listing?.data)
    ? listing.data
    : Array.isArray(listing?.models)
      ? listing.models
      : null;
}

/** Query the selected gateway. A plain OpenAI /models response has no token limits. */
export function fetchGatewayModelSpecs(
  model: Gateway & { id: string },
  signal?: AbortSignal,
): Promise<GatewayModelSpecs | null> {
  return withModelMetadata(model, signal, async (read) => {
    const direct = await read({ route: "model", modelId: model.id });
    const found = parseGatewayModelSpecs(direct, model.id);
    if (found) return found;
    const entries = modelEntries(await read({ route: "models" })) ?? [];
    return (
      entries
        .map((entry) => parseGatewayModelSpecs(entry, model.id))
        .find((entry) => entry !== null) ?? null
    );
  });
}

export function fetchGatewayModelIds(
  gateway: Gateway,
  signal?: AbortSignal,
): Promise<string[]> {
  return withModelMetadata(gateway, signal, async (read) => {
    const entries = modelEntries(await read({ route: "models" }));
    if (!entries)
      throw new Error("The gateway did not return a valid model list.");
    const ids = new Set<string>();
    for (const entry of entries) {
      const id = object(entry)?.id;
      if (
        typeof id === "string" &&
        id.length > 0 &&
        id.length <= cliDefaults.maxModelIdChars &&
        !/[\s\p{Cc}\p{Cf}]/u.test(id)
      ) {
        ids.add(id);
      }
    }
    return [...ids].sort((a, b) => a.localeCompare(b));
  });
}
