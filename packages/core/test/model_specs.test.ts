import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchGatewayModelSpecs,
  parseGatewayModelSpecs,
} from "../src/model_specs.ts";

test("gateway specifications use an exact full model ID and bounded provider context", () => {
  assert.deepEqual(
    parseGatewayModelSpecs(
      {
        data: {
          id: "org/model:v2",
          context_length: 200000,
          top_provider: { context_length: 120000, max_completion_tokens: 8192 },
        },
      },
      "org/model:v2",
    ),
    { contextWindowTokens: 120000, maxOutputTokens: 8192 },
  );
  assert.equal(
    parseGatewayModelSpecs(
      { id: "org/model:v2-extra", context_length: 32000 },
      "org/model:v2",
    ),
    null,
  );
  assert.equal(
    parseGatewayModelSpecs(
      { id: "org/model:v2", object: "model", owned_by: "gateway" },
      "org/model:v2",
    ),
    null,
  );
});

test("gateway lookup falls back to an exact entry in /models when direct metadata lacks limits", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url) => {
    urls.push(String(url));
    return Response.json(
      urls.length === 1
        ? { id: "org/model:v2", object: "model" }
        : {
            data: [
              { id: "org/model:v2-extra", context_length: 999999 },
              {
                id: "org/model:v2",
                context_length: 48000,
                max_output_tokens: 4096,
              },
            ],
          },
    );
  }) as typeof fetch;
  try {
    assert.deepEqual(
      await fetchGatewayModelSpecs({
        id: "org/model:v2",
        baseUrl: "https://gateway.test/v1",
        apiKey: "k",
      }),
      { contextWindowTokens: 48000, maxOutputTokens: 4096 },
    );
    assert.deepEqual(urls, [
      "https://gateway.test/v1/models/org%2Fmodel%3Av2",
      "https://gateway.test/v1/models",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
