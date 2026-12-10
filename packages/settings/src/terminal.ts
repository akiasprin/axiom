export const terminalDefaults = {
  pickerPageSize: 8,
  recentSessionsLimit: 10,
  maxRecentPrompts: 100,
  maxPastedImagePathChars: 4_096,
  modelPerformanceHistory: 100,
  changePreview: {
    maxFileRows: 40,
    maxDiffRows: 6_000,
    maxDiffChars: 320_000,
    maxDiffLineChars: 8_000,
  },
  promptPreview: {
    maxChars: 8_000,
    maxLines: 80,
    headChars: 6_000,
    headLines: 50,
    tailChars: 1_000,
    tailLines: 10,
  },
  liveOutput: {
    maxBufferedChars: 32_768,
    maxArchivedChars: 1_000_000,
    archiveRetentionRatio: 0.75,
  },
  sendNowChordMs: 2_000,
  statusRefreshMs: 500,
  completedPlanLifetimeMs: 15_000,
  graphChangeLifetimeMs: 15_000,
  sendingNoticeLifetimeMs: 5_000,
} as const;

export const terminalColors = {
  RESET: "\x1b[0m",
  DIM: "\x1b[2m",
  RED: "\x1b[31m",
  GREEN: "\x1b[32m",
  YELLOW: "\x1b[33m",
  MAGENTA: "\x1b[35m",
  CYAN: "\x1b[36m",
} as const;

export const cliDefaults = {
  modelId: "deepseek/deepseek-flash",
  serviceTier: "none",
  webSearch: "server",
  minContextOrInputTokens: 1_000,
  minOutputTokens: 1,
  maxModelIdChars: 256,
  shutdownGraceMs: 3_000,
} as const;
