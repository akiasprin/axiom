export function resolveModelApiKey(explicit?: string): string {
  return (
    explicit ?? process.env.AXIOM_API_KEY ?? process.env.OPENAI_API_KEY ?? ""
  );
}

export function withoutModelApiKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy.AXIOM_API_KEY;
  delete copy.OPENAI_API_KEY;
  return copy;
}

export const providerDefaults = {
  baseUrl: "https://api.openai.com/v1",
  reasoningEffort: "xhigh" as const,
  /** Idle limit for streamed responses and deadline for a compaction request. */
  timeoutMs: 300_000,
  /** Token counting is optional. Fall back to usage-based estimates after this deadline. */
  countTimeoutMs: 30_000,
  modelMetadataTimeoutMs: 5_000,
  maxModelMetadataChars: 8 * 1024 * 1024,
  minAdvertisedInputTokens: 1_000,
  /** Complete serialized request, including JSON and base64. */
  maxRequestBodyBytes: 64 * 1024 * 1024,
  sse: {
    maxBufferedChars: 128 * 1024 * 1024,
    nonStreamPreviewChars: 4_096,
  },
  webSocket: {
    /** Serialized event, including JSON escaping and the SSE envelope. */
    maxMessageBytes: 96 * 1024 * 1024,
    highWaterMarkBytes: 64 * 1024,
    maxUpgradeErrorBytes: 4_096,
  },
  /** Shared retries for transient request and stream failures. */
  maxRetries: 10,
  /** Within the shared budget, how often an interrupted generation can restart. */
  maxRetriesAfterOutput: 2,
  retryBaseDelayMs: 1_000,
  maxRetryDelayMs: 30_000,
  toolChoice: "auto",
  httpErrorChars: 400,
  streamErrorChars: 500,
  gatewayOverheadTokens: 0,
  cachedTokenBillingWeight: 0.1,
  calibrationThresholdTokens: 30,
  calibrationBaselineTokens: 10,
} as const;
