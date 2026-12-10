import { isUtf8 } from "node:buffer";
import { toolDefaults } from "@axiom/settings";
import type {
  AgentTool,
  FileStatFingerprint,
  ToolContext,
  ToolResult,
} from "@axiom/core";
import { toolPrompts } from "../../prompts/tools.ts";
import { statFingerprint } from "./file_state.ts";
import {
  fileRevHash,
  formatBytes,
  headTailTruncate,
  isProbablyBinary,
  rawFileHeader,
  resolveSafePath,
} from "./fs_utils.ts";
import { readScopedFile } from "./scoped_read.ts";

export interface ReadRequest {
  path: string;
  /** 1-indexed starting line number (default: 1). */
  offset?: number;
  /** Optional line count. The default is to read through the end of the file. */
  limit?: number;
}

export interface ReadArgs {
  /** One or more files or line ranges to read. */
  files: ReadRequest[];
}

interface LoadedRead {
  kind: "loaded";
  relPath: string;
  canonicalPath: string;
  stat: FileStatFingerprint;
  revision: string;
  validUtf8: boolean;
  lines: string[];
  totalLines: number;
  startLine: number;
  requestedEnd: number;
  estimatedChars: number;
}

interface ImmediateRead {
  kind: "immediate";
  result: ToolResult;
}

type PreparedRead = LoadedRead | ImmediateRead;

function readHeader(
  page: Pick<
    LoadedRead,
    "relPath" | "revision" | "startLine" | "totalLines" | "validUtf8"
  >,
  endLine: number,
): string {
  if (!page.validUtf8) {
    return `[file: ${page.relPath} | lines ${page.startLine}-${endLine} of ${page.totalLines} | revision=${page.revision} | WARNING: not valid UTF-8. Lossy preview only. Use an encoding-aware command to read or change this file.]`;
  }
  return rawFileHeader(
    page.relPath,
    page.startLine,
    endLine,
    page.totalLines,
    page.revision,
  );
}

function readFooter(
  endLine: number,
  totalLines: number,
  shortened = false,
): string {
  const remaining = totalLines - endLine;
  if (remaining <= 0) return "";
  const reason = shortened ? "; page shortened to fit the output limit" : "";
  return `\n... (${remaining} more lines${reason}; set offset=${endLine + 1} in this file's entry)`;
}

async function prepareRead(
  req: ReadRequest,
  ctx: ToolContext,
): Promise<PreparedRead> {
  if (typeof req.path !== "string" || req.path.trim() === "") {
    return {
      kind: "immediate",
      result: {
        content: "ERROR: 'path' must be a non-empty string.",
        isError: true,
      },
    };
  }

  ctx.signal?.throwIfAborted();
  const target = resolveSafePath(ctx, req.path);
  const relPath = target.relPath;
  const file = await readScopedFile(
    ctx,
    target,
    toolDefaults.read.maxFileBytes,
    ctx.signal,
  );
  ctx.signal?.throwIfAborted();
  if (file.kind === "directory") {
    return {
      kind: "immediate",
      result: {
        content: `ERROR: '${relPath}' is a directory. Use list_dir instead.`,
        isError: true,
      },
    };
  }
  if (file.kind === "other") {
    return {
      kind: "immediate",
      result: {
        content: `ERROR: '${relPath}' is not a regular file.`,
        isError: true,
      },
    };
  }
  if (file.kind === "oversized") {
    return {
      kind: "immediate",
      result: {
        content: `ERROR: '${relPath}' is ${formatBytes(file.size)}, exceeding the ${formatBytes(toolDefaults.read.maxFileBytes)} read safety limit.`,
        isError: true,
      },
    };
  }

  const buf = file.buffer;
  if (isProbablyBinary(buf)) {
    return {
      kind: "immediate",
      result: {
        content: `ERROR: '${relPath}' appears to be a binary file (${formatBytes(buf.length)}).`,
        isError: true,
      },
    };
  }

  const revision = fileRevHash(buf);
  const stat = statFingerprint(file.info);
  const canonicalPath = target.canonicalPath;
  const text = buf.toString("utf8");
  if (text.length === 0) {
    ctx.fileState?.record(canonicalPath, {
      ...stat,
      hash: revision,
      source: "read",
      canOverwrite: true,
    });
    return {
      kind: "immediate",
      result: {
        content: `[file: ${relPath} | empty file (0 lines) | revision=${revision}]`,
        meta: { path: relPath, canonicalPath, revision, totalLines: 0 },
      },
    };
  }

  const lines = text.split("\n");
  const totalLines = lines.length;
  const startLine = Math.max(
    toolDefaults.read.minLine,
    Math.floor(req.offset ?? toolDefaults.read.minLine),
  );
  if (startLine > totalLines) {
    return {
      kind: "immediate",
      result: {
        content: `ERROR: offset ${startLine} exceeds file length (${totalLines} lines) for '${relPath}'.`,
        isError: true,
      },
    };
  }

  const lineLimit =
    req.limit == null
      ? totalLines
      : Math.min(
          toolDefaults.read.maxLineLimit,
          Math.max(toolDefaults.read.minLine, Math.floor(req.limit)),
        );
  const requestedEnd = Math.min(totalLines, startLine + lineLimit - 1);
  const page = {
    relPath,
    canonicalPath,
    stat,
    revision,
    validUtf8: isUtf8(buf),
    lines,
    totalLines,
    startLine,
    requestedEnd,
  };
  let estimatedChars =
    readHeader(page, requestedEnd).length +
    1 +
    readFooter(requestedEnd, totalLines).length;
  for (let lineNumber = startLine; lineNumber <= requestedEnd; lineNumber++) {
    estimatedChars +=
      lines[lineNumber - 1]!.length + (lineNumber < totalLines ? 1 : 0);
    if (estimatedChars > toolDefaults.read.maxBatchOutputChars) break;
  }

  return { kind: "loaded", ...page, estimatedChars };
}

function renderLoadedRead(
  item: LoadedRead,
  maxChars: number,
  ctx: ToolContext,
): ToolResult {
  const {
    relPath,
    canonicalPath,
    stat,
    revision,
    lines,
    totalLines,
    startLine,
    requestedEnd,
  } = item;
  // Fit the page to the output cap here. Otherwise the registry cuts the middle of the page
  // while the footer still points past the lost lines.
  const headerBound = readHeader(item, requestedEnd).length;
  const footerBudget =
    item.estimatedChars <= maxChars
      ? readFooter(requestedEnd, totalLines).length
      : 240;
  const budget = maxChars - headerBound - 1 - footerBudget;
  const rendered: string[] = [];
  let used = 0;
  let endLine = startLine - 1;
  let clippedLine: number | undefined;
  let clippedNotice = "";
  for (let lineNumber = startLine; lineNumber <= requestedEnd; lineNumber++) {
    // Keep the original terminator, including the CR for CRLF lines.
    let lineText = lines[lineNumber - 1]!;
    if (lineNumber < totalLines) lineText += "\n";
    if (used + lineText.length > budget) {
      if (rendered.length > 0) break;
      // One line longer than a page (minified code): report omitted text outside the source.
      let keep = Math.max(0, budget - 160);
      if (/[\uD800-\uDBFF]/.test(lineText[keep - 1] ?? "")) keep--;
      clippedNotice = `\n… [line ${lineNumber} truncated: ${lineText.length - keep} more characters not shown]`;
      lineText = lineText.slice(0, keep);
      clippedLine = lineNumber;
    }
    rendered.push(lineText);
    used += lineText.length;
    endLine = lineNumber;
    if (clippedLine !== undefined) break;
  }

  const previous = ctx.fileState?.get(canonicalPath);
  const canOverwrite =
    item.validUtf8 &&
    ((startLine === 1 && endLine === totalLines && clippedLine === undefined) ||
      Boolean(previous?.canOverwrite && previous.hash === revision));
  ctx.fileState?.record(canonicalPath, {
    ...stat,
    hash: revision,
    source: "read",
    canOverwrite,
  });

  const shortened = endLine < requestedEnd || clippedLine !== undefined;
  const hasMoreLines = endLine < totalLines;
  const header = readHeader(item, endLine);
  const footer = readFooter(
    endLine,
    totalLines,
    endLine < requestedEnd && clippedLine === undefined,
  );

  return {
    content: `${header}\n${rendered.join("")}${clippedNotice}${footer}`,
    truncated: hasMoreLines || clippedLine !== undefined,
    meta: {
      path: relPath,
      canonicalPath,
      startLine,
      endLine,
      totalLines,
      revision,
      shortened,
      hasMoreLines,
      ...(!item.validUtf8 ? { invalidUtf8: true } : {}),
      ...(clippedLine !== undefined ? { clippedLine } : {}),
    },
  };
}

function renderImmediateRead(result: ToolResult, maxChars: number): ToolResult {
  const content = String(result.content);
  if (content.length <= maxChars) return result;
  const { text } = headTailTruncate(content, maxChars);
  return {
    ...result,
    content: text.slice(0, maxChars),
    truncated: true,
    meta: { ...(result.meta ?? {}), shortened: true },
  };
}

/** Water-filling budget allocator: small files take what they need and share the surplus with large files. */
function allocateBudgets(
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

export function createReadTool(): AgentTool<ReadArgs> {
  return {
    name: "read",
    parallelSafe: true,
    description: toolPrompts.read.description,
    parameters: {
      type: "object",
      properties: {
        files: {
          type: "array",
          description: toolPrompts.read.files,
          minItems: 1,
          maxItems: toolDefaults.read.maxBatchItems,
          items: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: toolPrompts.read.path,
              },
              offset: {
                type: "integer",
                description: toolPrompts.read.offset,
                minimum: toolDefaults.read.minLine,
              },
              limit: {
                type: "integer",
                description: toolPrompts.read.limit,
                minimum: toolDefaults.read.minLine,
                maximum: toolDefaults.read.maxLineLimit,
              },
            },
            required: ["path"],
            additionalProperties: false,
          },
        },
      },
      required: ["files"],
      additionalProperties: false,
    },
    maxOutputChars: toolDefaults.read.maxBatchOutputChars,
    async execute(args, ctx) {
      if (!Array.isArray(args.files) || args.files.length === 0) {
        return {
          content: "ERROR: 'files' must contain at least one file request.",
          isError: true,
        };
      }
      if (args.files.length > toolDefaults.read.maxBatchItems) {
        return {
          content: `ERROR: 'files' accepts at most ${toolDefaults.read.maxBatchItems} entries per call.`,
          isError: true,
        };
      }

      const prepared = await Promise.all(
        args.files.map(async (item): Promise<PreparedRead> => {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            return {
              kind: "immediate",
              result: {
                content: "ERROR: invalid entry in 'files'.",
                isError: true,
              },
            };
          }
          try {
            return await prepareRead(item, ctx);
          } catch (error) {
            if (ctx.signal?.aborted) throw error;
            const message =
              error instanceof Error ? error.message : String(error);
            const label =
              typeof item.path === "string" && item.path.trim()
                ? item.path
                : "<invalid>";
            const labelPreview = headTailTruncate(label, 512);
            const displayPath = labelPreview.truncated
              ? labelPreview.text.replaceAll("\n", " ")
              : label;
            return {
              kind: "immediate",
              result: {
                content: `[file: ${displayPath} | ERROR: ${message}]`,
                isError: true,
                ...(labelPreview.truncated ? { truncated: true } : {}),
                meta: { path: label, error: message },
              },
            };
          }
        }),
      );

      const poolBudget =
        toolDefaults.read.maxBatchOutputChars - (prepared.length - 1) * 2;
      const errorBudget = Math.floor(poolBudget / prepared.length);
      const desiredChars = prepared.map((entry) =>
        entry.kind === "loaded"
          ? entry.estimatedChars
          : Math.min(String(entry.result.content).length, errorBudget),
      );
      const budgets = allocateBudgets(desiredChars, poolBudget);
      const results = prepared.map((entry, index) =>
        entry.kind === "immediate"
          ? renderImmediateRead(entry.result, budgets[index]!)
          : renderLoadedRead(entry, budgets[index]!, ctx),
      );

      const allFailed = results.every((res) => res.isError);
      const anyTruncated = results.some((res) => res.truncated);
      const outputTruncated = results.some(
        (res) => res.meta?.shortened === true,
      );
      return {
        content: results.map((res) => String(res.content)).join("\n\n"),
        ...(allFailed ? { isError: true } : {}),
        ...(anyTruncated ? { truncated: true } : {}),
        meta: {
          outputTruncated,
          files: results.map(
            (res) => res.meta ?? { isError: Boolean(res.isError) },
          ),
        },
      };
    },
  };
}
