export const sembleDefaults = {
  binary: "semble",
  maxResultChars: 26_000,
  maxTopK: 20,
  searchTopK: 10,
  relatedTopK: 8,
  snippetLines: 50,
  maxSnippetLines: 80,
  timeoutMs: 180_000,
  maxBufferBytes: 2_000_000,
  errorChars: 600,
  versionCheck: {
    timeoutMs: 5_000,
    maxBufferBytes: 4_096,
    errorChars: 200,
  },
} as const;
