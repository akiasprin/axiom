/** Per-session metadata snapshot. The JSONL remains the conversation event log. */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { InputContent } from "@axiom/core";
import { sessionDefaults } from "@axiom/settings";
import type { SessionContextSettingsRecord } from "./session_records.ts";

export interface SessionContextFile {
  version: typeof sessionDefaults.contextFileVersion;
  sessionId: string;
  activeModelKey?: string;
  title?: string;
  /** Display hints after restart. Never used as authority for tool access. */
  rememberedDirectories?: string[];
  /** Current session default worktree base directory. */
  worktreeDir?: string;
  /** Session-authorized worktree base directories (survives /rewind to match .flow-journal). */
  authorizedWorktreeDirs?: string[];
  /** Extensions selected before the first conversation item is written. */
  initialExtensionIds?: string[];
  models: Record<string, SessionContextSettingsRecord>;
}

function isValidWorktreeDirPath(dir: unknown): dir is string {
  return (
    typeof dir === "string" &&
    path.isAbsolute(dir) &&
    !/[\x00-\x1f\x7f-\x9f]/.test(dir)
  );
}

const { maxTitleChars: sessionTitleLimit, invalidTitleCharacters } =
  sessionDefaults;
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

export class InvalidSessionTitleError extends Error {
  constructor() {
    super(
      `A session name must be a single line of 1–${sessionTitleLimit} characters without control characters.`,
    );
  }
}

export function firstSentenceTitle(content: InputContent): string | undefined {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((part) =>
              part?.kind === "text" && typeof part.text === "string"
                ? [part.text]
                : [],
            )
            .join("")
        : "";
  const clean = stripVTControlCharacters(text)
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, (char) =>
      /\s/u.test(char) ? char : "",
    )
    .trim();
  const first = sentences
    .segment(clean)
    [Symbol.iterator]()
    .next()
    .value?.segment.replace(/\s+/gu, " ")
    .trim();
  if (!first) return undefined;
  const characters = [...first];
  return characters.length > sessionTitleLimit
    ? `${characters
        .slice(0, sessionTitleLimit - 1)
        .join("")
        .trimEnd()}…`
    : first;
}

export function normalizeSessionTitle(value: unknown): string | undefined {
  if (typeof value !== "string" || invalidTitleCharacters.test(value))
    return undefined;
  const title = value.trim();
  return title &&
    title.length <= sessionTitleLimit * 2 &&
    [...title].length <= sessionTitleLimit
    ? title
    : undefined;
}

export function contextModelKey(model: {
  id: string;
  baseUrl: string;
}): string {
  return `${model.baseUrl.replace(/\/+$/, "")}|${model.id}`;
}

export function contextPath(sessionPath: string): string {
  return sessionPath.replace(/\.jsonl$/, "") + ".context.json";
}

export function loadContextFile(
  filePath: string,
  sessionId: string,
): SessionContextFile | null {
  if (!existsSync(filePath)) return null;
  const st = lstatSync(filePath);
  if (
    !st.isFile() ||
    st.size > sessionDefaults.maxContextFileBytes ||
    (typeof process.getuid === "function" && st.uid !== process.getuid())
  )
    return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const data = parsed as Partial<SessionContextFile>;
    if (
      data.version !== sessionDefaults.contextFileVersion ||
      data.sessionId !== sessionId ||
      !data.models ||
      typeof data.models !== "object" ||
      Array.isArray(data.models)
    )
      return null;
    const worktreeDir = isValidWorktreeDirPath(data.worktreeDir)
      ? data.worktreeDir
      : undefined;
    const authorizedSet = new Set<string>();
    if (Array.isArray(data.authorizedWorktreeDirs)) {
      for (const entry of data.authorizedWorktreeDirs) {
        if (isValidWorktreeDirPath(entry)) authorizedSet.add(entry);
      }
    }
    if (worktreeDir) authorizedSet.add(worktreeDir);
    return {
      version: data.version,
      sessionId,
      activeModelKey: data.activeModelKey,
      title: normalizeSessionTitle(data.title),
      rememberedDirectories: data.rememberedDirectories,
      ...(worktreeDir ? { worktreeDir } : {}),
      ...(authorizedSet.size > 0
        ? { authorizedWorktreeDirs: [...authorizedSet] }
        : {}),
      initialExtensionIds:
        Array.isArray(data.initialExtensionIds) &&
        data.initialExtensionIds.every((id) => typeof id === "string")
          ? data.initialExtensionIds
          : undefined,
      models: data.models,
    };
  } catch {
    return null;
  }
}

export function saveContextFile(
  filePath: string,
  data: SessionContextFile,
): void {
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(data, null, 2) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, filePath);
  } catch (error) {
    unlinkSync(tempPath);
    throw error;
  }
}
