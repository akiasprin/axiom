export const bridgeDefaults = {
  ipc: {
    maxFrameBytes: 16 * 1024 * 1024,
    maxSocketPathBytes: 100,
    replayEvents: 500,
    rpcTimeoutMs: 15_000,
    scanIntervalMs: 2_000,
  },
  http: {
    maxJsonBodyBytes: 1024 * 1024,
    sseHeartbeatMs: 15_000,
  },
  files: {
    maxBytes: 8 * 1024 * 1024,
    /** Files listed in the WebUI Files panel, most recent first. */
    maxItems: 500,
    /** Parsed reply texts kept between listings. */
    parseCacheEntries: 4_096,
  },
  headless: {
    idleTimeoutMs: 30 * 60 * 1000,
    startupTimeoutMs: 15_000,
    maxDiagnosticChars: 4_096,
  },
  maxAcceptedMessageIds: 500,
  attachments: {
    maxStored: 120,
    maxToolAttachments: 120,
    maxNameChars: 80,
  },
  previews: {
    sessionChars: 120,
    taskLabelChars: 60,
    toolChars: 8_000,
    writeContentChars: 6_000,
    editFiles: 10,
    batchEditsPerFile: 2,
    singleFileEdits: 6,
    batchEditLines: 12,
    singleFileEditLines: 40,
    worktreePatchChars: 320_000,
  },
} as const;
