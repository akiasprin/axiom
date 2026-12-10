export const changeDefaults = {
  /** A write worker returns at most two snapshots per file, with JSON escaping. */
  maxWriteSnapshotBytes: 48 * 1024,
  snapshot: {
    maxEntries: 15_000,
    maxFileBytes: 256 * 1024,
    maxTextBytes: 48 * 1024 * 1024,
  },
  diff: {
    maxCells: 1_000_000,
    maxInlineTokens: 20_000,
  },
  maxGroupTitleChars: 240,
  organization: {
    maxEdits: 80,
    maxInputChars: 28_000,
    maxExistingGroups: 24,
    maxExamplesPerGroup: 2,
    maxRecentGoals: 3,
    maxRecentGoalChars: 600,
    editExcerptChars: 350,
    contextBeforeChars: 110,
    contextAfterChars: 160,
    outputTargetTokens: 4_096,
  },
} as const;
