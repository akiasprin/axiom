const graphIdBytes = 8;

export const taskGraphDefaults = {
  minSlots: 1,
  maxSlots: 32,
  maxAutomaticRuns: 32,
  cancelGraceMs: 5_000,
  graphIdBytes,
  graphIdPattern: new RegExp(`^[a-f0-9]{${graphIdBytes * 2}}$`),
  taskIdPattern: /^[a-z][a-z0-9_-]{0,39}$/,
  maxResultPreviewChars: 1600,
  maxStoredResultChars: 6_000,
  maxErrorPreviewChars: 1_000,
  maxTaskTextChars: 1200,
  maxDeliverableChars: 4_000,
  maxMessageChars: 4_000,
  maxMessagePreviewChars: 120,
  maxBlockerQuestionChars: 300,
  maxListItemChars: 500,
  tasks: { minItems: 1, maxItems: 16 },
  dependsOn: { minItems: 0, maxItems: 16 },
  inputs: {
    minItems: 0,
    maxItems: 12,
    maxItemChars: 4_000,
    maxTotalChars: 12_000,
  },
  acceptance: { minItems: 1, maxItems: 12 },
  verification: { minItems: 1, maxItems: 12 },
  artifactInputs: { minItems: 0, maxItems: 16 },
  artifactInputPathChars: 4_096,
  artifactRevisionPattern: /^[a-f0-9]{64}$/,
  requiredArtifacts: { minItems: 0, maxItems: 16 },
  requiredChecks: { minItems: 0, maxItems: 12 },
  maxCheckCommandChars: 10_000,
  checkInputs: { minItems: 0, maxItems: 12 },
} as const;

export const planLimits = {
  maxSteps: 20,
  stepChars: 300,
  explanationChars: 1_000,
} as const;

export const userInputLimits = {
  idPattern: /^[a-z][a-z0-9_-]{0,39}$/,
  controlCharacterPattern: /[\x00-\x1f\x7f-\x9f]/,
  maxCustomAnswerChars: 10_000,
  maxReasonChars: 300,
  questions: { minItems: 1, maxItems: 3 },
  options: { minItems: 2, maxItems: 12 },
  headerChars: 80,
  questionChars: 600,
  labelChars: 120,
  descriptionChars: 400,
} as const;

export const gitChangeTargetLimits = {
  repositoryChars: 4_096,
  keyChars: 256,
} as const;

export const gitChangeLimits = {
  valueChars: 4_096,
  hookBytes: 64 * 1024,
  justificationChars: 500,
} as const;
