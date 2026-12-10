import type { ToolResult } from "@axiom/core";
import { changeDefaults } from "@axiom/settings";
import { fileRevision, isProbablyBinary } from "../tools/files/fs_utils.ts";
import { countChangedLines, type LineCounts } from "./text_diff.ts";

export const { maxWriteSnapshotBytes } = changeDefaults;

export interface FileVersion {
  revision: string;
  text?: string;
}

export interface FileChange {
  path: string;
  before?: FileVersion | null;
  after: FileVersion;
  lines?: LineCounts;
}

export function fileVersion(content: Buffer | string): FileVersion {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  const revision = fileRevision(bytes);
  const text =
    !isProbablyBinary(bytes) && bytes.length <= maxWriteSnapshotBytes
      ? bytes.toString("utf8")
      : undefined;
  return text !== undefined && Buffer.from(text).equals(bytes)
    ? { revision, text }
    : { revision };
}

export function committedFileChange(
  path: string,
  before: FileVersion | null | undefined,
  after: FileVersion,
): FileChange | undefined {
  if (before?.revision === after.revision) return undefined;
  const beforeText = before === null ? "" : before?.text;
  const lines =
    beforeText !== undefined && after.text !== undefined
      ? countChangedLines(beforeText, after.text)
      : undefined;
  return { path, before, after, lines };
}

export function takeFileChanges(result: ToolResult): FileChange[] {
  if (!result.meta) return [];
  const changes: FileChange[] = [];
  const records = Array.isArray(result.meta.files)
    ? result.meta.files
    : [result.meta];
  for (const record of records) {
    if (record?.fileChange) {
      changes.push(record.fileChange as FileChange);
      delete record.fileChange;
    }
  }
  return changes;
}
