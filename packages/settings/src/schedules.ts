export const scheduleDefaults = {
  maxPromptBytes: 16 * 1024,
  maxSchedules: 128,
  maxProposals: 512,
  maxProposalIdBytes: 512,
  maxRecentRuns: 10,
  maxReasonBytes: 4_096,
  /** Covers saved prompts and outcomes, including JSON escaping. */
  maxStateBytes: 48 * 1024 * 1024,
  maxTimerDelayMs: 60_000,
  retryDelayMs: 1_000,
  maxCachedTimeZones: 64,
} as const;
