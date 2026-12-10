/** Limits for skill packages and the material disclosed in a model request. */
export const skillDefaults = {
  maxInstructionBytes: 16 * 1024,
  maxPackageBytes: 512 * 1024,
  maxActiveBytes: 150 * 1024,
  maxActiveSkills: 4,
} as const;
