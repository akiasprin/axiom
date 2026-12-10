import type { WorktreeChanges } from "@axiom/harness";
import { terminalColors, terminalDefaults } from "@axiom/settings";
import { terminalLabel, terminalOutput } from "./tool_activity.ts";

const { CYAN, DIM, GREEN, RED, RESET } = terminalColors;
const { maxFileRows, maxDiffRows, maxDiffChars, maxDiffLineChars } =
  terminalDefaults.changePreview;
const fileCount = (files: number) =>
  `${files} ${files === 1 ? "file" : "files"}`;
const showPath = (path: string) => terminalLabel(path, 240);

type ChangedFile = WorktreeChanges["files"][number];

export interface WorktreeDiffView {
  summary: readonly string[];
  files: readonly { label: string; kind: ChangedFile["kind"] }[];
  fileDiff(index: number): readonly string[] | Promise<readonly string[]>;
}

function preview(patch: string, truncated: boolean): string[] {
  const lines: string[] = [];
  let chars = 0;
  let inHunk = false;
  // Stop at the preview limit without splitting a potentially large patch into rows.
  for (let offset = 0; offset < patch.length;) {
    const end = patch.indexOf("\n", offset);
    const row = patch.slice(offset, end === -1 ? patch.length : end);
    offset = end === -1 ? patch.length : end + 1;
    let color = "";
    if (row.startsWith("diff --git ")) {
      inHunk = false;
      color = CYAN;
    } else if (row.startsWith("@@")) {
      inHunk = true;
      color = CYAN;
    } else if (!inHunk) color = DIM;
    else if (row.startsWith("+")) color = GREEN;
    else if (row.startsWith("-")) color = RED;
    const safe = terminalOutput(row).replaceAll("\t", "    ");
    const text =
      safe.length > maxDiffLineChars
        ? `${safe.slice(0, maxDiffLineChars - 1).replace(/[\ud800-\udbff]$/, "")}…`
        : safe;
    const line = color ? `${color}${text}${RESET}` : text;
    if (lines.length >= maxDiffRows || chars + line.length > maxDiffChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    chars += line.length;
  }
  if (truncated) lines.push(`${DIM}… Further diff lines omitted.${RESET}`);
  return lines;
}

function summary(files: readonly ChangedFile[]): string {
  if (!files.length) return "No worktree changes.";
  let added = 0;
  let removed = 0;
  if (!files.some((file) => file.added !== null))
    return fileCount(files.length);
  for (const file of files) {
    added += file.added ?? 0;
    removed += file.removed ?? 0;
  }
  return `${fileCount(files.length)} · +${added} −${removed}`;
}

export function createWorktreeDiffView(
  changes: WorktreeChanges,
): WorktreeDiffView {
  const files = changes.files.map(({ path, kind }) => ({
    label: showPath(path),
    kind,
  }));
  return {
    summary: [`${DIM}Workspace vs base · ${summary(changes.files)}${RESET}`],
    files,
    async fileDiff(index) {
      if (!files[index]) return [];
      const { patch, truncated } = await changes.patch(index, maxDiffChars);
      return preview(patch, truncated);
    },
  };
}

export function formatWorktreeChanges(changes: WorktreeChanges): string {
  const { files } = changes;
  if (!files.length) return "No worktree changes.\n";
  const lines = [`Workspace vs base · ${summary(files)}`];
  for (const { path, kind, added, removed } of files.slice(0, maxFileRows)) {
    const detail =
      added === null || removed === null
        ? "line count unavailable"
        : `+${added} −${removed}`;
    lines.push(`  ${showPath(path)} · ${kind} · ${detail}`);
  }
  if (files.length > maxFileRows)
    lines.push(`  … ${fileCount(files.length - maxFileRows)} omitted`);
  return `${lines.join("\n")}\n`;
}
