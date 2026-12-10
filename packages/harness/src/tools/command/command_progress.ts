import { lstat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { toolDefaults } from "@axiom/settings";
import { resolveSafePath } from "../files/fs_utils.ts";
import {
  readScopedFile,
  sameFile,
  ScopedFileChangedError,
} from "../files/scoped_read.ts";

export type ReportedCommandState =
  { state: "ready"; condition: string } | { state: "blocked"; reason: string };

export type ProgressSnapshot =
  | { watch: false }
  | { phase: string; completed: number; stallAfterMs: number }
  | ReportedCommandState;

const {
  maxBytes,
  pollIntervalMs,
  maxReadAttempts,
  retryReadMs,
  maxReportChars,
  maxPhaseChars,
} = toolDefaults.commandProgress;

export function progressFilePath(canonicalScratch: string): string {
  return path.join(canonicalScratch, "progress.json");
}

function isReportText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxReportChars &&
    value.trim().length > 0 &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  );
}

export function parseProgressSnapshot(
  text: string,
): ProgressSnapshot | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return;
  const keys = Object.keys(value);
  const { watch, phase, completed, stallAfterMs, state, condition, reason } =
    value as Record<string, unknown>;
  if (keys.length === 1 && keys.includes("watch") && watch === false)
    return { watch: false };
  if (keys.length === 2 && keys.includes("state")) {
    if (
      state === "ready" &&
      keys.includes("condition") &&
      isReportText(condition)
    )
      return { state, condition: condition.trim() };
    if (state === "blocked" && keys.includes("reason") && isReportText(reason))
      return { state, reason: reason.trim() };
  }
  if (
    keys.length === 3 &&
    keys.includes("phase") &&
    keys.includes("completed") &&
    keys.includes("stallAfterMs") &&
    typeof phase === "string" &&
    phase.length >= 1 &&
    phase.length <= maxPhaseChars &&
    !/[^a-zA-Z0-9._:/#-]/.test(phase) &&
    typeof completed === "number" &&
    Number.isSafeInteger(completed) &&
    completed >= 0 &&
    typeof stallAfterMs === "number" &&
    Number.isSafeInteger(stallAfterMs) &&
    stallAfterMs > 0
  ) {
    return { phase, completed, stallAfterMs };
  }
}

export async function readProgressSnapshot(
  canonicalScratch: string,
  signal?: AbortSignal,
): Promise<ProgressSnapshot | undefined> {
  const scope = {
    connectedDirs: [canonicalScratch],
    tempDir: canonicalScratch,
  };
  const filePath = progressFilePath(canonicalScratch);
  // Atomic replacement can race with validation. Retry only an unstable file.
  for (let attempt = 0; attempt < maxReadAttempts; attempt++) {
    try {
      signal?.throwIfAborted();
      const entry = await lstat(filePath, { bigint: true });
      if (!entry.isFile() || entry.nlink !== 1n) return;
      const target = resolveSafePath(scope, filePath);
      if (target.canonicalPath !== filePath) return;
      const file = await readScopedFile(scope, target, maxBytes, signal);
      if (file.kind !== "file" || file.info.nlink !== 1n) return;
      if (sameFile(entry, file.info))
        return parseProgressSnapshot(file.buffer.toString("utf8"));
    } catch (error) {
      if (!(error instanceof ScopedFileChangedError)) return;
    }
    if (attempt + 1 < maxReadAttempts)
      await delay(retryReadMs, undefined, { signal }).catch(() => {});
  }
}

export async function watchCommandProgress(
  canonicalScratch: string,
  signal: AbortSignal,
  observe: (snapshot: ProgressSnapshot, observedAt: number) => void,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await delay(pollIntervalMs, undefined, { signal, ref: false });
    } catch {
      return; // Aborted while waiting for the next poll.
    }
    const snapshot = await readProgressSnapshot(canonicalScratch, signal);
    if (snapshot && !signal.aborted) observe(snapshot, performance.now());
  }
}
