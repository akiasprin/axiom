import { lstat } from "node:fs/promises";
import { changeDefaults, toolDefaults } from "@axiom/settings";
import type {
  AgentTool,
  FileStateSnapshot,
  ToolContext,
  ToolResult,
} from "@axiom/core";
import { toolPrompts } from "../../prompts/tools.ts";
import { committedFileChange, fileVersion } from "../../changes/file_change.ts";
import { atomicReplaceFile } from "./atomic_file.ts";
import { runLockedFileOperation } from "./file_lock.ts";
import { statFingerprint } from "./file_state.ts";
import {
  fileRevision,
  headTailTruncate,
  isGitMetadataPath,
  isProbablyBinary,
  rawFileHeader,
  resolveFileWriteTargets,
  resolveSafePath,
} from "./fs_utils.ts";
import {
  readScopedFile,
  sameVersion,
  ScopedFileChangedError,
} from "./scoped_read.ts";

export interface EditReplacement {
  old_text: string;
  new_text: string;
  replace_all?: boolean;
}

export interface EditFileRequest {
  path: string;
  /** Independent, non-overlapping replacements against the same revision. */
  edits: EditReplacement[];
}

export interface EditArgs {
  files: EditFileRequest[];
  logical_change?: string;
}

interface LineRange {
  start: number;
  end: number;
}

function previewLine(line: string, suffix = "…"): string {
  const max = toolDefaults.edit.maxPreviewLineChars;
  if (line.length <= max) return line;
  let end = max - suffix.length;
  if (/[\uD800-\uDBFF]/.test(line[end - 1]!)) end--;
  return line.slice(0, end) + suffix;
}

/** Every occurrence, including overlapping ones, so a uniqueness check cannot miss a second match. */
function findMatches(
  content: string,
  needle: string,
): Array<{ start: number; line: number }> {
  const matches: Array<{ start: number; line: number }> = [];
  let pos = 0;
  let line = 1;
  let counted = 0;
  while (true) {
    const idx = content.indexOf(needle, pos);
    if (idx === -1) break;
    for (
      let nl = content.indexOf("\n", counted);
      nl !== -1 && nl < idx;
      nl = content.indexOf("\n", nl + 1)
    )
      line++;
    counted = idx;
    matches.push({ start: idx, line });
    pos = idx + 1;
  }
  return matches;
}

/** Leftmost non-overlapping occurrences, the replacement set for replace_all. */
function nonOverlapping(
  matches: readonly { start: number; line: number }[],
  length: number,
): Array<{ start: number; line: number }> {
  const kept: Array<{ start: number; line: number }> = [];
  let end = 0;
  for (const match of matches) {
    if (match.start < end) continue;
    kept.push(match);
    end = match.start + length;
  }
  return kept;
}

/** Offsets, in the "\r\n" → "\n" normalized text, of each newline that was "\r\n". */
function crlfPositions(raw: string): number[] {
  const positions: number[] = [];
  for (
    let index = raw.indexOf("\r\n");
    index !== -1;
    index = raw.indexOf("\r\n", index + 2)
  ) {
    positions.push(index - positions.length);
  }
  return positions;
}

/** Map a normalized offset back to the original text: add one for every "\r" removed before it. */
function rawOffset(offset: number, crlf: readonly number[]): number {
  let low = 0;
  let high = crlf.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (crlf[middle]! < offset) low = middle + 1;
    else high = middle;
  }
  return offset + low;
}

/** The line ending replacement text should use: the replaced text's own, else its line's. */
function lineEndingAt(raw: string, start: number, end: number): "\r\n" | "\n" {
  const region = raw.slice(start, end);
  const crlf = region.split("\r\n").length - 1;
  const lf = region.split("\n").length - 1 - crlf;
  if (crlf + lf > 0) return crlf >= lf ? "\r\n" : "\n";
  const next = raw.indexOf("\n", end);
  if (next !== -1) return raw[next - 1] === "\r" ? "\r\n" : "\n";
  const previous = start > 0 ? raw.lastIndexOf("\n", start - 1) : -1;
  return previous > 0 && raw[previous - 1] === "\r" ? "\r\n" : "\n";
}

function lineList<T>(
  matches: readonly T[],
  toLine: (match: T) => number,
  max = 20,
): string {
  const lines = matches.slice(0, max).map(toLine).join(", ");
  return matches.length > max
    ? `${lines}, ... (${matches.length - max} more)`
    : lines;
}

function buildCompactDiff(
  relPath: string,
  startLine: number,
  oldText: string,
  newText: string,
  occurrences: number,
  newHash: string,
): string {
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  const maxPreview = toolDefaults.edit.maxPreviewLines;
  const removed = oldLines
    .slice(0, maxPreview)
    .map((l) => `- ${previewLine(l)}`);
  if (oldLines.length > maxPreview)
    removed.push(`- ... (${oldLines.length - maxPreview} more lines)`);
  const added = newLines.slice(0, maxPreview).map((l) => `+ ${previewLine(l)}`);
  if (newLines.length > maxPreview)
    added.push(`+ ... (${newLines.length - maxPreview} more lines)`);

  const countNote =
    occurrences > 1
      ? ` (${occurrences} occurrences replaced)`
      : ` (at line ${startLine})`;
  return `Edited ${relPath}${countNote} | revision=${newHash}:\n${removed.join("\n")}\n${added.join("\n")}`;
}

function buildBatchDiff(
  relPath: string,
  edits: Array<{ oldText: string; newText: string; lines: number[] }>,
  replacements: number,
  newHash: string,
): string {
  const maxHunks = Math.floor(toolDefaults.edit.maxPreviewLines / 8);
  const preview = edits.slice(0, maxHunks).map((edit, index) => {
    const oldLines = edit.oldText.split("\n");
    const newLines = edit.newText.split("\n");
    const summarize = (lines: string[], prefix: string) => [
      ...lines.slice(0, 4).map((line) => `${prefix} ${previewLine(line)}`),
      ...(lines.length > 4
        ? [`${prefix} ... (${lines.length - 4} more lines)`]
        : []),
    ];
    return [
      `Hunk ${index + 1} (line${edit.lines.length === 1 ? "" : "s"} ${lineList(edit.lines, (line) => line)}):`,
      ...summarize(oldLines, "-"),
      ...summarize(newLines, "+"),
    ].join("\n");
  });
  if (edits.length > maxHunks)
    preview.push(`… (${edits.length - maxHunks} more hunks)`);
  return `Edited ${relPath} (${replacements} replacements in ${edits.length} hunks) | revision=${newHash}:\n${preview.join("\n")}`;
}

function countNewlines(text: string): number {
  let count = 0;
  for (
    let index = text.indexOf("\n");
    index !== -1;
    index = text.indexOf("\n", index + 1)
  )
    count++;
  return count;
}

function buildPostEditContext(
  relPath: string,
  revision: string,
  content: string,
  changed: LineRange[],
): string {
  const lines = content.split("\n");
  const context = toolDefaults.edit.contextLines;
  const ranges: LineRange[] = [];
  for (const change of changed) {
    const start = Math.max(1, change.start - context);
    const end = Math.min(lines.length, change.end + context);
    const previous = ranges.at(-1);
    if (previous && start <= previous.end + 1)
      previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  }

  const output = ["After edit:"];
  const appendRange = (start: number, end: number, clipped?: string) => {
    const header = rawFileHeader(relPath, start, end, lines.length, revision);
    const source = clipped ?? lines.slice(start - 1, end).join("\n");
    const ending = clipped === undefined && end < lines.length ? "\n" : "";
    output.push(`${header}\n${source}${ending}`);
  };
  let remaining = toolDefaults.edit.maxPreviewLines;
  for (const range of ranges) {
    const count = Math.min(remaining, range.end - range.start + 1);
    if (count === 0) {
      output.push("… (more context omitted)");
      break;
    }
    const end = range.start + count - 1;
    let start = range.start;
    for (let line = start; line <= end; line++) {
      const source = lines[line - 1]!;
      if (source.length <= toolDefaults.edit.maxPreviewLineChars) continue;
      if (start < line) appendRange(start, line - 1);
      appendRange(line, line, previewLine(source, ""));
      output.push(`… (line ${line} shortened; use read for the full line)`);
      start = line + 1;
    }
    if (start <= end) appendRange(start, end);
    if (end < range.end) {
      output.push("… (more context omitted)");
      break;
    }
    remaining -= count;
  }
  return output.join("\n");
}

function validationFailure(
  issues: readonly string[],
  note?: string,
  scope: "batch" | "file" = "batch",
): ToolResult {
  const unchanged =
    scope === "file"
      ? "No changes were made to this file."
      : "No changes were made.";
  const content =
    issues.length === 1
      ? `ERROR: ${issues[0]} ${unchanged}`
      : `ERROR: ${scope === "file" ? "File edit validation failed." : "Edit batch failed validation."} ${unchanged}\n${issues.join("\n")}`;
  return { content: note ? `${content}\n${note}` : content, isError: true };
}

/** Compress sorted edit numbers, for example 1, 3, 4, 6-9. */
function numberRanges(numbers: readonly number[]): string {
  const ranges: string[] = [];
  for (let index = 0; index < numbers.length;) {
    let end = index;
    while (numbers[end + 1] === numbers[end]! + 1) end++;
    if (end - index >= 2) ranges.push(`${numbers[index]}-${numbers[end]}`);
    else ranges.push(...numbers.slice(index, end + 1).map(String));
    index = end + 1;
  }
  return ranges.join(", ");
}

/** Name the replacements that passed, so a retry only needs to correct the failed ones. */
function validEditsNote(
  total: number,
  failed: ReadonlySet<number>,
): string | undefined {
  const valid = Array.from({ length: total }, (_, index) => index + 1).filter(
    (editNumber) => !failed.has(editNumber),
  );
  if (valid.length === 0) return undefined;
  const invalid = [...failed].sort((a, b) => a - b);
  const one = valid.length === 1;
  return `${one ? "Edit" : "Edits"} ${numberRanges(valid)} ${one ? "is" : "are"} valid against this revision. Resend ${one ? "it" : "them"} unchanged with corrected ${invalid.length === 1 ? "edit" : "edits"} ${numberRanges(invalid)}.`;
}

const editFileProperties = {
  path: {
    type: "string",
    description: toolPrompts.edit.path,
    minLength: 1,
  },
  edits: {
    type: "array",
    description: toolPrompts.edit.edits,
    minItems: 1,
    items: {
      type: "object",
      properties: {
        old_text: {
          type: "string",
          description: toolPrompts.edit.oldText,
          minLength: 1,
        },
        new_text: { type: "string", description: toolPrompts.edit.newText },
        replace_all: {
          type: "boolean",
          description: toolPrompts.edit.replaceAll,
        },
      },
      required: ["old_text", "new_text"],
      additionalProperties: false,
    },
  },
};

function allocateEditBudgets(
  desired: readonly number[],
  totalBudget: number,
): number[] {
  const allocated = new Array<number>(desired.length).fill(0);
  let remaining = Math.max(0, totalBudget);
  let active = desired.map((_, index) => index);

  while (active.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / active.length);
    if (share <= 0) break;
    const nextActive: number[] = [];
    let settledAny = false;
    for (const index of active) {
      const need = desired[index]! - allocated[index]!;
      if (need <= share) {
        allocated[index] = desired[index]!;
        remaining -= need;
        settledAny = true;
      } else {
        nextActive.push(index);
      }
    }
    if (!settledAny) {
      for (const index of nextActive) {
        allocated[index]! += share;
        remaining -= share;
      }
      break;
    }
    active = nextActive;
  }
  return allocated;
}

function formatOutcomeBlock(
  content: string,
  status: "edited" | "failed" | "skipped",
  budget: number,
): { text: string; truncated: boolean } {
  if (content.length <= budget) return { text: content, truncated: false };
  if (status === "edited") {
    const newline = content.indexOf("\n");
    const header = newline === -1 ? content : content.slice(0, newline);
    if (newline === -1 || budget <= header.length + 1) {
      return { text: header, truncated: newline !== -1 };
    }
    const body = content.slice(newline + 1);
    const clipped = headTailTruncate(body, budget - header.length - 1);
    return {
      text: `${header}\n${clipped.text}`,
      truncated: true,
    };
  }
  return headTailTruncate(content, Math.max(0, budget));
}

async function editFiles(
  files: EditFileRequest[],
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!Array.isArray(files) || files.length === 0) {
    return validationFailure([
      "'files' must contain at least one file request.",
    ]);
  }
  if (files.length > toolDefaults.edit.maxBatchFiles) {
    return validationFailure([
      `'files' accepts at most ${toolDefaults.edit.maxBatchFiles} entries per call.`,
    ]);
  }
  if (files.some((file) => !file || typeof file.path !== "string")) {
    return validationFailure(["Each file requires a valid 'path'."]);
  }
  for (const file of files) {
    if (!Array.isArray(file.edits) || file.edits.length === 0) {
      return validationFailure([
        `'${file.path}' requires at least one replacement in 'edits'.`,
      ]);
    }
  }

  let targets: Map<string, string>;
  try {
    targets = resolveFileWriteTargets(ctx, { files });
  } catch (error) {
    return validationFailure([
      error instanceof Error ? error.message : String(error),
    ]);
  }
  if (new Set(targets.values()).size !== files.length) {
    return validationFailure([
      "'files' must contain distinct targets. Combine replacements for a file in its 'edits' array.",
    ]);
  }
  for (const [filePath, canonicalPath] of targets) {
    if (isGitMetadataPath(canonicalPath)) {
      return validationFailure([
        `'${filePath}' is Git metadata (.git) and cannot be edited.`,
      ]);
    }
    if (
      ctx.fileWriteTargets &&
      ctx.fileWriteTargets.get(filePath) !== canonicalPath
    ) {
      return validationFailure([
        `LOCK_PATH_CHANGED: '${filePath}' changed after validation.`,
      ]);
    }
  }

  const outcomes = new Array<{
    path: string;
    canonicalPath: string;
    status: "edited" | "failed" | "skipped";
    result: ToolResult;
  }>(files.length);
  let nextIndex = 0;
  const workerCount = Math.min(files.length, toolDefaults.edit.maxConcurrency);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < files.length) {
        const index = nextIndex++;
        const file = files[index]!;
        const canonicalPath = targets.get(file.path)!;
        const cancelled = ctx.signal?.aborted;
        const result = cancelled
          ? {
              content: "Skipped because the operation was cancelled.",
              isError: true,
            }
          : await runLockedFileOperation("edit", file, ctx, canonicalPath);
        outcomes[index] = {
          path: file.path,
          canonicalPath,
          status: cancelled ? "skipped" : result.isError ? "failed" : "edited",
          result,
        };
      }
    }),
  );

  const editedFiles = outcomes
    .filter((file) => file.status === "edited")
    .map((file) => file.path);
  const failedFiles = outcomes
    .filter((file) => file.status === "failed")
    .map((file) => file.path);
  const skippedFiles = outcomes
    .filter((file) => file.status === "skipped")
    .map((file) => file.path);
  const edited = editedFiles.length;
  const skipped = skippedFiles.length;
  const failed = failedFiles.length;
  const summaryLines = [
    `Edited ${edited} of ${files.length} files (${failed} failed, ${skipped} skipped).`,
  ];
  if (files.length > 1 && (failed > 0 || skipped > 0)) {
    if (edited > 0) {
      summaryLines.push(`Committed (do not resend): ${editedFiles.join(", ")}`);
    }
    if (failed > 0) {
      summaryLines.push(`Failed (retry only these): ${failedFiles.join(", ")}`);
    }
    if (skipped > 0) {
      summaryLines.push(`Skipped (not started): ${skippedFiles.join(", ")}`);
    }
  }
  const summary = summaryLines.join("\n");
  const rawBlocks = outcomes.map(({ path, status, result }) =>
    status === "edited"
      ? String(result.content)
      : `[file: ${path}]\n${String(result.content)}`,
  );
  const poolBudget = Math.max(
    0,
    toolDefaults.registry.maxOutputChars - summary.length - 2 * files.length,
  );
  const budgets = allocateEditBudgets(
    rawBlocks.map((content) => content.length),
    poolBudget,
  );
  const blocks = rawBlocks.map((content, index) =>
    formatOutcomeBlock(content, outcomes[index]!.status, budgets[index]!),
  );
  return {
    content: [summary, ...blocks.map((block) => block.text)].join("\n\n"),
    ...(edited < files.length ? { isError: true } : {}),
    ...(blocks.some((block) => block.truncated) ? { truncated: true } : {}),
    meta: {
      files: outcomes.map(({ path, canonicalPath, status, result }) => ({
        ...result.meta,
        path,
        canonicalPath,
        status,
      })),
    },
  };
}

export function createEditTool(): AgentTool<EditArgs> {
  return {
    name: "edit",
    description: toolPrompts.edit.description,
    parameters: {
      type: "object",
      properties: {
        logical_change: {
          type: "string",
          minLength: 1,
          maxLength: changeDefaults.maxGroupTitleChars,
          description: toolPrompts.edit.logicalChange,
        },
        files: {
          type: "array",
          description: toolPrompts.edit.files,
          minItems: 1,
          maxItems: toolDefaults.edit.maxBatchFiles,
          items: {
            type: "object",
            properties: editFileProperties,
            required: ["path", "edits"],
            additionalProperties: false,
          },
        },
      },
      required: ["files"],
      additionalProperties: false,
    },
    execute(args, ctx) {
      return editFiles(args.files, ctx);
    },
  };
}

export async function performEdit(
  args: EditFileRequest,
  ctx: ToolContext,
  lockedPath: string,
  expectedState?: FileStateSnapshot,
): Promise<ToolResult> {
  if (typeof args.path !== "string" || args.path.trim() === "") {
    return {
      content: "ERROR: 'path' must be a non-empty string.",
      isError: true,
    };
  }
  const { edits } = args;
  if (!Array.isArray(edits) || edits.length === 0) {
    return {
      content: "ERROR: 'edits' must contain at least one replacement.",
      isError: true,
    };
  }
  const issues: string[] = [];
  const failed = new Set<number>();
  const candidates: Array<EditReplacement & { editNumber: number }> = [];
  for (const [index, edit] of edits.entries()) {
    const editNumber = index + 1;
    if (
      !edit ||
      typeof edit.old_text !== "string" ||
      edit.old_text.length === 0 ||
      typeof edit.new_text !== "string" ||
      edit.old_text === edit.new_text
    ) {
      issues.push(
        `edit ${editNumber} requires distinct old_text and new_text strings; old_text cannot be empty.`,
      );
      failed.add(editNumber);
      continue;
    }
    candidates.push({
      editNumber,
      old_text: edit.old_text,
      new_text: edit.new_text,
      replace_all: edit.replace_all,
    });
  }
  if (candidates.length === 0)
    return validationFailure(issues, undefined, "file");

  const target = resolveSafePath(ctx, args.path);
  const { canonicalPath: absPath, relPath } = target;
  if (absPath !== lockedPath) {
    return {
      content:
        "LOCK_PATH_CHANGED: file target changed while the lock was held.",
      isError: true,
    };
  }
  const maxBytes = toolDefaults.read.maxFileBytes;
  const file = await readScopedFile(ctx, target, maxBytes, ctx.signal);
  if (file.kind !== "file") {
    const reason =
      file.kind === "oversized"
        ? `is ${file.size} bytes, exceeding the ${maxBytes}-byte edit safety limit.`
        : "is not a regular file.";
    return { content: `ERROR: '${relPath}' ${reason}`, isError: true };
  }
  const { buffer: buf, info } = file;
  const currentHash = fileRevision(buf);
  if (!expectedState) {
    return {
      content: `UNREAD_FILE: '${relPath}' has not been read in this session. Call read on this file before editing. No changes were made.`,
      isError: true,
      meta: {
        code: "UNREAD_FILE",
        path: relPath,
      },
    };
  }
  if (currentHash !== expectedState.hash) {
    return {
      content: `STALE_FILE: '${relPath}' changed since it was read (expected ${expectedState.hash}, current ${currentHash}). Call read on this file and plan the edit again. No changes were made.`,
      isError: true,
      meta: {
        code: "STALE_FILE",
        path: relPath,
        expectedHash: expectedState.hash,
        currentHash,
      },
    };
  }
  if (isProbablyBinary(buf)) {
    return {
      content: `ERROR: '${relPath}' is a binary file and cannot be edited.`,
      isError: true,
    };
  }

  const raw = buf.toString("utf8");
  // Decoding replaces invalid bytes with U+FFFD; writing that back would corrupt unedited text.
  if (!Buffer.from(raw, "utf8").equals(buf)) {
    return {
      content: `ERROR: '${relPath}' is not valid UTF-8 (for example GBK or Latin-1). edit only rewrites UTF-8 text, so no changes were made. Convert the file to UTF-8 first or change it with an encoding-aware command.`,
      isError: true,
    };
  }
  // Match against "\n" text, then splice into the original so unedited lines keep their own endings.
  const crlf = crlfPositions(raw);
  const normalized = crlf.length ? raw.replace(/\r\n/g, "\n") : raw;
  const planned: Array<{
    start: number;
    end: number;
    newText: string;
    editNumber: number;
  }> = [];
  const summaries: Array<{
    oldText: string;
    newText: string;
    lines: number[];
  }> = [];
  let missingOldText = false;
  for (const edit of candidates) {
    const oldText = edit.old_text.replace(/\r\n/g, "\n");
    const newText = edit.new_text.replace(/\r\n/g, "\n");
    if (oldText === newText) {
      issues.push(
        `edit ${edit.editNumber} has no change after line-ending normalization.`,
      );
      failed.add(edit.editNumber);
      continue;
    }
    const occurrences = findMatches(normalized, oldText);
    const label = `edit ${edit.editNumber}: `;
    if (occurrences.length === 0) {
      issues.push(`${label}'old_text' was not found in '${relPath}'.`);
      missingOldText = true;
      failed.add(edit.editNumber);
      continue;
    }
    const replaceAll = edit.replace_all ?? toolDefaults.edit.replaceAll;
    if (occurrences.length > 1 && !replaceAll) {
      issues.push(
        `${label}'old_text' matched ${occurrences.length} times in '${relPath}' (at lines ${lineList(occurrences, (match) => match.line)}). Provide more surrounding context for a unique match, or set replace_all=true.`,
      );
      failed.add(edit.editNumber);
      continue;
    }
    const matches = replaceAll
      ? nonOverlapping(occurrences, oldText.length)
      : occurrences;
    summaries.push({
      oldText,
      newText,
      lines: matches.map((match) => match.line),
    });
    for (const match of matches) {
      planned.push({
        start: match.start,
        end: match.start + oldText.length,
        newText,
        editNumber: edit.editNumber,
      });
    }
  }
  planned.sort((a, b) => a.start - b.start);
  const overlappingEdits = new Set<number>();
  let furthest: (typeof planned)[number] | undefined;
  for (const match of planned) {
    // A range can overlap an earlier containing range even after a shorter range ends.
    if (furthest && match.start < furthest.end) {
      overlappingEdits.add(furthest.editNumber);
      overlappingEdits.add(match.editNumber);
    }
    if (!furthest || match.end > furthest.end) furthest = match;
  }
  if (overlappingEdits.size > 0) {
    for (const editNumber of overlappingEdits) failed.add(editNumber);
    const numbers = [...overlappingEdits].sort((a, b) => a - b).join(", ");
    issues.push(
      `edit hunks overlap in the original file (edits ${numbers}). Use non-overlapping old_text ranges.`,
    );
  }
  if (issues.length > 0) {
    const notes = [
      missingOldText
        ? "Hint: old_text did not match the file. Correct it before retrying. For larger changes, consider smaller edits in separate batches."
        : undefined,
      validEditsNote(edits.length, failed),
    ];
    return validationFailure(issues, notes.filter(Boolean).join("\n"), "file");
  }
  const parts: string[] = [];
  const changed: LineRange[] = [];
  let cursor = 0;
  let line = 1;
  for (const match of planned) {
    const start = rawOffset(match.start, crlf);
    const end = rawOffset(match.end, crlf);
    const eol = crlf.length ? lineEndingAt(raw, start, end) : "\n";
    const unchanged = raw.slice(cursor, start);
    const replacement =
      eol === "\n" ? match.newText : match.newText.replace(/\n/g, eol);
    line += countNewlines(unchanged);
    const first = line;
    line += countNewlines(replacement);
    const last = replacement.endsWith("\n") ? line - 1 : line;
    changed.push({ start: first, end: Math.max(first, last) });
    parts.push(unchanged, replacement);
    cursor = end;
  }
  parts.push(raw.slice(cursor));
  // UTF-8 needs at least one byte per UTF-16 code unit. Skip joining an already oversized result.
  const outputUnits = parts.reduce((length, part) => length + part.length, 0);
  const finalContent = outputUnits <= maxBytes ? parts.join("") : undefined;
  if (
    finalContent === undefined ||
    Buffer.byteLength(finalContent, "utf8") > maxBytes
  ) {
    return {
      content: `ERROR: Editing '${relPath}' would exceed the ${maxBytes}-byte edit safety limit. Shorten the replacement and retry.`,
      isError: true,
    };
  }
  if (
    typeof process.getuid === "function" &&
    info.uid !== BigInt(process.getuid())
  ) {
    return {
      content: `ERROR: '${relPath}' is owned by another user; atomic replacement would change its ownership.`,
      isError: true,
    };
  }
  let changedHash: string | undefined;
  try {
    await atomicReplaceFile(absPath, finalContent, {
      mode: Number(info.mode & 0o777n),
      beforeCommit: async () => {
        const latest = await readScopedFile(
          ctx,
          target,
          maxBytes,
          ctx.signal,
          "revision",
        ).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return { kind: "missing" } as const;
          if (
            error instanceof ScopedFileChangedError ||
            error.code === "ELOOP" ||
            error.code === "ENOTDIR"
          )
            return { kind: "changed" } as const;
          throw error;
        });
        if (latest.kind === "file") {
          if (latest.revision === currentHash && sameVersion(info, latest.info))
            return;
          changedHash = latest.revision;
        } else {
          changedHash = latest.kind === "missing" ? "missing" : "unavailable";
        }
        throw new Error("File changed before commit.");
      },
    });
  } catch (error) {
    if (changedHash) {
      const detail =
        changedHash === currentHash
          ? "file identity or metadata changed"
          : `expected ${currentHash}, current ${changedHash}`;
      return {
        content: `STALE_FILE: '${relPath}' changed before the edit was committed (${detail}). Call read and plan the edit again. No changes were made.`,
        isError: true,
        meta: {
          code: "STALE_FILE",
          path: relPath,
          expectedHash: currentHash,
          currentHash: changedHash,
        },
      };
    }
    throw error;
  }
  const newHash = fileRevision(finalContent);
  const afterInfo = await lstat(absPath, { bigint: true }).catch(
    () => undefined,
  );
  const fileChange = ctx.trackFileChanges
    ? committedFileChange(absPath, fileVersion(buf), fileVersion(finalContent))
    : undefined;
  const diff =
    summaries.length > 1
      ? buildBatchDiff(relPath, summaries, planned.length, newHash)
      : buildCompactDiff(
          relPath,
          summaries[0]!.lines[0]!,
          summaries[0]!.oldText,
          summaries[0]!.newText,
          planned.length,
          newHash,
        );

  return {
    content: `${diff}\n\n${buildPostEditContext(relPath, newHash, finalContent, changed)}`,
    meta: {
      path: relPath,
      canonicalPath: absPath,
      occurrences: planned.length,
      lines: summaries.flatMap((summary) => summary.lines),
      previousHash: currentHash,
      revision: newHash,
      canOverwrite: expectedState.canOverwrite,
      ...(afterInfo ? { stat: statFingerprint(afterInfo) } : {}),
      ...(fileChange ? { fileChange } : {}),
    },
  };
}
