export const sessionDefaults = {
  dirName: ".axiom/sessions",
  fileExt: ".jsonl",
  version: 2,
  contextFileVersion: 1,
  maxTitleChars: 100,
  invalidTitleCharacters: /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u,
  maxTitlePrefixBufferChars: 64,
  maxTitleHeaderChars: 1_200,
  maxContextFileBytes: 512 * 1024,
  maxCachedSummaries: 1024,
  promptPreviewChars: 100,
  richPromptPreviewChars: 80,
  responsePreviewChars: 100,
  writerLock: {
    maxAttempts: 3,
    initializingGraceMs: 5_000,
  },
} as const;
