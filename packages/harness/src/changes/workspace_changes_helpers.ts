import { randomUUID } from "node:crypto";
import { link, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { changeDefaults } from "@axiom/settings";
import { sha256 } from "../tools/files/fs_utils.ts";
import type { SnapshotFile, WorkspaceSnapshot } from "./workspace_snapshot.ts";
import type { FileChange } from "./file_change.ts";
import type { CreatedFileGroups } from "./created_file.ts";
import {
  applyTextChanges,
  countChangedLines,
  type LineCounts,
  type TextChange,
} from "./text_diff.ts";

export interface WriteRecord {
  changes: FileChange[];
  untrackedCommand?: true;
}

export interface RootState {
  root: string;
  baseline: WorkspaceSnapshot;
  latest: WorkspaceSnapshot;
  diffs: Map<string, FileDiff>;
}

export interface FileDiff {
  revision: string | null;
  kind: LogicalFile["kind"];
  edits: TextChange[];
  lines?: LineCounts;
}

export interface LogicalFile {
  path: string;
  edits: ReadonlyArray<TextChange & { id: string }>;
  kind: "created" | "modified" | "deleted";
}

export interface LogicalChangeGroup {
  title?: string;
  files: LogicalFile[];
}

export interface WorkspaceChangeReport extends LineCounts {
  files: number;
  groups: LogicalChangeGroup[];
  unavailable: number;
  incomplete: boolean;
  baselines: Array<{ path: string; at: string }>;
}

export interface WorkspaceDiffFile {
  path: string;
  kind: LogicalFile["kind"];
  before: string;
  after(): string;
}

export interface WorkspaceDiff {
  files: number;
  groups: Array<{ title?: string; files: WorkspaceDiffFile[] }>;
  unavailable: number;
  incomplete: boolean;
  warning?: string;
}

export interface SessionChangedFile extends LineCounts {
  path: string;
  writes: number;
  status: "net" | "reverted" | "interleaved" | "unavailable";
  segments: Array<{ writes: number; lines?: LineCounts }>;
}

export interface SessionChangeReport extends LineCounts {
  files: SessionChangedFile[];
  untrackedCommands: number;
}

export interface SessionDiff {
  files: Array<{
    path: string;
    segments: Array<Pick<FileChange, "before" | "after">>;
  }>;
  untrackedCommands: number;
  warning?: string;
}

export interface WriteSegment {
  first: FileChange;
  last: FileChange;
  count: number;
}

export type WorkspaceWriteScope = ReadonlyMap<
  string,
  Pick<FileChange, "before" | "after">
>;

export class InvalidProjection extends Error {}

export function createWorkspaceWriteScope(): {
  writes: WorkspaceWriteScope;
  record: (change: FileChange) => void;
} {
  const writes = new Map<string, Pick<FileChange, "before" | "after">>();
  return {
    writes,
    record: (change) => {
      const previous = writes.get(change.path);
      const before =
        previous &&
        change.before &&
        previous.after.revision === change.before.revision
          ? previous.before
          : change.before;
      writes.set(change.path, { before, after: change.after });
    },
  };
}

export function beforeText(before: FileChange["before"]): string | undefined {
  return before === null ? "" : before?.text;
}

export function groupOrder(a?: string, b?: string): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  return a.localeCompare(b) || (a < b ? -1 : 1);
}

export function segmentLines({
  first,
  last,
  count,
}: WriteSegment): LineCounts | undefined {
  if (count === 1) return first.lines;
  const before = beforeText(first.before);
  const after = last.after.text;
  return before !== undefined && after !== undefined
    ? countChangedLines(before, after)
    : undefined;
}

export function replayGroups(
  base: string,
  groups: Map<string | undefined, TextChange[]>,
): string {
  const positions = [...groups.entries()].flatMap(([title, edits]) =>
    edits.map((edit) => ({ edit, title })),
  );
  positions.sort(
    (a, b) =>
      a.edit.start - b.edit.start || a.edit.afterStart - b.edit.afterStart,
  );
  let text = base;
  for (const title of [...groups.keys()].sort(groupOrder)) {
    let offset = 0;
    let local = 0;
    const step: TextChange[] = [];
    for (const { edit, title: owner } of positions) {
      const length = edit.after.length - edit.before.length;
      if (owner === title) {
        const start = edit.start + offset;
        const end = edit.end + offset;
        const afterStart = start + local;
        step.push({
          ...edit,
          start,
          end,
          afterStart,
          afterEnd: afterStart + edit.after.length,
        });
        local += length;
      } else if (groupOrder(owner, title) < 0) {
        offset += length;
      }
    }
    text = applyTextChanges(text, step);
    groups.set(title, step);
  }
  return text;
}

export const editKey = (
  { start, end, afterStart, before, after }: TextChange,
  kind?: LogicalFile["kind"],
): string => {
  const parts = [start, end, before, after];
  // Created-file spans share the same empty baseline, so distinguish equal spans
  // by their position in the new file. Keep the original whole-file key at zero.
  if (kind === "created" && afterStart !== 0) parts.push(afterStart);
  if (start === end && before === "" && after === "" && kind) parts.push(kind);
  return sha256(JSON.stringify(parts));
};

export const editId = (file: string, key: string): string =>
  sha256(`${file}\0${key}`).slice(0, 12);

export const normalizeGoal = (goal: string): string =>
  goal
    .replace(/[\x00-\x1f\x7f-\x9f]|\p{Cf}/gu, " ")
    .trim()
    .slice(0, changeDefaults.maxGroupTitleChars);

export const errorCode = (error: unknown) =>
  (error as NodeJS.ErrnoException).code;

export const fileText = (file: SnapshotFile | undefined): string | undefined =>
  file === undefined ? "" : file.text;

export const organizationLimits = changeDefaults.organization;

export function editExcerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor((limit - 1) / 2);
  return `${text.slice(0, half)}…${text.slice(-half)}`;
}

export function knownFile(
  snapshot: WorkspaceSnapshot,
  relative: string,
): SnapshotFile | undefined {
  return Object.hasOwn(snapshot.files, relative)
    ? snapshot.files[relative]
    : undefined;
}

export function countUngrouped(report: WorkspaceChangeReport): number {
  return (
    report.groups
      .find((group) => group.title === undefined)
      ?.files.reduce((total, file) => total + file.edits.length, 0) ?? 0
  );
}

export async function saveMetadataFile(
  file: string,
  data: string | CreatedFileGroups,
  replace = true,
): Promise<boolean> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(data), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    if (replace) await rename(temporary, file);
    else {
      try {
        await link(temporary, file);
      } catch (error) {
        if (errorCode(error) === "EEXIST") return false;
        throw error;
      }
    }
    return true;
  } finally {
    await rm(temporary, { force: true });
  }
}
