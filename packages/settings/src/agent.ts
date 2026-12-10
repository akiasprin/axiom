import { randomBytes } from "node:crypto";
import path from "node:path";
import { resolveConnectedDirs, tempDefaults } from "./directories.ts";

export const agentDefaults = {
  maxTurns: 250,
  subagentSlots: 4,
  executionMode: "parallel",
  doomLoopThreshold: 3,
  maxVerifyRetries: 1,
  maxCommentaryContinuations: 3,
  maxIncompleteContinuations: 3,
  maxPendingMessages: 16,
  cancelGraceMs: 5_000,
} as const;

export interface AgentSettingsInput {
  connectedDirs?: readonly string[];
  tempDir?: string;
  maxTurns?: number;
  executionMode?: "parallel" | "sequential";
  doomLoopThreshold?: number;
  maxVerifyRetries?: number;
  maxCommentaryContinuations?: number;
  maxIncompleteContinuations?: number;
  cancelGraceMs?: number;
}

export function resolveAgentSettings(options: AgentSettingsInput) {
  // Reserve a stable path without creating an empty scratch directory for agents
  // that never execute a tool. Agent.run creates it immediately before tools run.
  const tempDir =
    options.tempDir ??
    path.join(
      tempDefaults.parentDir,
      `${tempDefaults.prefix}${randomBytes(9).toString("base64url")}`,
    );
  return {
    connectedDirs: resolveConnectedDirs(options.connectedDirs),
    tempDir: path.resolve(tempDir),
    maxTurns: options.maxTurns ?? agentDefaults.maxTurns,
    executionMode: options.executionMode ?? agentDefaults.executionMode,
    doomLoopThreshold:
      options.doomLoopThreshold ?? agentDefaults.doomLoopThreshold,
    maxVerifyRetries:
      options.maxVerifyRetries ?? agentDefaults.maxVerifyRetries,
    maxCommentaryContinuations:
      options.maxCommentaryContinuations ??
      agentDefaults.maxCommentaryContinuations,
    maxIncompleteContinuations:
      options.maxIncompleteContinuations ??
      agentDefaults.maxIncompleteContinuations,
    cancelGraceMs: options.cancelGraceMs ?? agentDefaults.cancelGraceMs,
  };
}
