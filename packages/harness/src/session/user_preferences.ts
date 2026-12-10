import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliDefaults, dockerDefaults } from "@axiom/settings";
import { resolveSessionsDir } from "./session_helpers.ts";

const preferencesFileName = ".preferences.json";

export interface UserPreferences {
  lastModelId?: string;
  updatedAt?: string;
}

function isValidModelId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= cliDefaults.maxModelIdChars &&
    !/[\s\p{Cc}\p{Cf}]/u.test(value)
  );
}

function isValidTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function parsePreferencesFile(filePath: string): UserPreferences {
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const lastModelId = isValidModelId(record.lastModelId)
      ? record.lastModelId
      : undefined;
    const updatedAt = isValidTimestamp(record.updatedAt)
      ? record.updatedAt
      : undefined;
    return {
      ...(lastModelId ? { lastModelId } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  } catch {
    return {};
  }
}

function timestampMs(value?: string): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pickNewer(a: UserPreferences, b: UserPreferences): UserPreferences {
  if (!a.lastModelId) return b;
  if (!b.lastModelId) return a;
  return timestampMs(b.updatedAt) > timestampMs(a.updatedAt) ? b : a;
}

export function preferencesPath(sessionsDir?: string): string {
  return path.join(resolveSessionsDir(sessionsDir), preferencesFileName);
}

/**
 * Read saved user preferences. When using the default host sessions directory,
 * checks both local and Docker session storage and returns the most recently
 * updated model preference so local TUI, Docker, and WebUI stay in sync.
 */
export function readUserPreferences(sessionsDir?: string): UserPreferences {
  const primary = parsePreferencesFile(preferencesPath(sessionsDir));
  if (sessionsDir !== undefined) return primary;
  const dockerPath = path.join(
    os.homedir(),
    dockerDefaults.hostSessionsDir,
    preferencesFileName,
  );
  if (path.resolve(dockerPath) === path.resolve(preferencesPath())) {
    return primary;
  }
  return pickNewer(primary, parsePreferencesFile(dockerPath));
}

/**
 * Persist user preferences atomically. Best-effort: failures in read-only or
 * ephemeral environments never interrupt an active session.
 */
export function saveUserPreferences(
  patch: { lastModelId: string; updatedAt?: string },
  sessionsDir?: string,
): void {
  if (!isValidModelId(patch.lastModelId)) return;
  const filePath = preferencesPath(sessionsDir);
  const dir = path.dirname(filePath);
  const existing = parsePreferencesFile(filePath);
  const updatedAt = isValidTimestamp(patch.updatedAt)
    ? patch.updatedAt
    : new Date().toISOString();
  const next: UserPreferences = {
    ...existing,
    lastModelId: patch.lastModelId,
    updatedAt,
  };
  let tmpPath: string | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    tmpPath = path.join(
      dir,
      `.preferences.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
    );
    writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmpPath, filePath);
    tmpPath = undefined;
  } catch {
    if (tmpPath) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure for best-effort preference write.
      }
    }
  }
}

/**
 * Copy a newer saved model preference into another session storage directory
 * (such as Docker's mounted state directory before container startup).
 */
export function syncPreferredModelToDir(
  targetSessionsDir: string,
  sourceSessionsDir?: string,
): void {
  const source = readUserPreferences(sourceSessionsDir);
  if (!source.lastModelId) return;
  const target = parsePreferencesFile(preferencesPath(targetSessionsDir));
  if (
    target.lastModelId &&
    timestampMs(target.updatedAt) >= timestampMs(source.updatedAt)
  ) {
    return;
  }
  saveUserPreferences(
    { lastModelId: source.lastModelId, updatedAt: source.updatedAt },
    targetSessionsDir,
  );
}
