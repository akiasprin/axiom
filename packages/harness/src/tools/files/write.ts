import { isUtf8 } from "node:buffer";
import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import type {
  AgentTool,
  FileStateSnapshot,
  ToolContext,
  ToolResult,
} from "@axiom/core";
import { changeDefaults, toolDefaults } from "@axiom/settings";
import {
  committedFileChange,
  fileVersion,
  type FileVersion,
} from "../../changes/file_change.ts";
import { toolPrompts } from "../../prompts/tools.ts";
import { atomicReplaceFile } from "./atomic_file.ts";
import { runLockedFileOperation } from "./file_lock.ts";
import { statFingerprint } from "./file_state.ts";
import { fileRevision, formatBytes, resolveSafePath } from "./fs_utils.ts";
import {
  readScopedFile,
  sameVersion,
  ScopedFileChangedError,
} from "./scoped_read.ts";

export interface WriteArgs {
  path: string;
  content: string;
  logical_change?: string;
}

export function createWriteTool(): AgentTool<WriteArgs> {
  return {
    name: "write",
    description: toolPrompts.write.description,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: toolPrompts.write.path,
        },
        content: {
          type: "string",
          description: toolPrompts.write.content,
        },
        logical_change: {
          type: "string",
          minLength: 1,
          maxLength: changeDefaults.maxGroupTitleChars,
          description: toolPrompts.edit.logicalChange,
        },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    execute(args, ctx) {
      return runLockedFileOperation("write", args, ctx);
    },
  };
}

export async function performWrite(
  args: WriteArgs,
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
  if (typeof args.content !== "string") {
    return { content: "ERROR: 'content' must be a string.", isError: true };
  }
  const maxBytes = toolDefaults.read.maxFileBytes;
  const bytes = Buffer.byteLength(args.content, "utf8");
  if (bytes > maxBytes) {
    return {
      content: `ERROR: '${args.path}' content is ${formatBytes(bytes)}, exceeding the ${formatBytes(maxBytes)} write safety limit.`,
      isError: true,
    };
  }

  const target = resolveSafePath(ctx, args.path);
  const { canonicalPath: absPath, relPath } = target;
  if (absPath !== lockedPath) {
    return {
      content:
        "LOCK_PATH_CHANGED: file target changed while the lock was held.",
      isError: true,
    };
  }

  const existing = await readScopedFile(
    ctx,
    target,
    maxBytes,
    ctx.signal,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

  let mode: number | undefined;
  let before: FileVersion | null | undefined;
  let currentHash: string | undefined;
  let existingInfo: import("node:fs").BigIntStats | undefined;

  if (existing !== null) {
    if (existing.kind !== "file") {
      if (existing.kind === "directory") {
        return {
          content: `ERROR: '${relPath}' is a directory and cannot be overwritten with write.`,
          isError: true,
        };
      }
      if (existing.kind === "oversized") {
        return {
          content: `ERROR: '${relPath}' is ${formatBytes(existing.size)}, exceeding the ${formatBytes(maxBytes)} write safety limit.`,
          isError: true,
        };
      }
      return {
        content: `ERROR: '${relPath}' is not a regular file and cannot be overwritten with write.`,
        isError: true,
      };
    }
    if (
      typeof process.getuid === "function" &&
      existing.info.uid !== BigInt(process.getuid())
    ) {
      return {
        content: `ERROR: '${relPath}' is owned by another user; atomic replacement would change its ownership.`,
        isError: true,
      };
    }
    currentHash = fileRevision(existing.buffer);
    if (!expectedState) {
      return {
        content: `UNREAD_FILE: '${relPath}' already exists and has not been read in this session. Call read on this file before overwriting it with write. No changes were made.`,
        isError: true,
        meta: {
          code: "UNREAD_FILE",
          path: relPath,
        },
      };
    }
    if (expectedState.hash !== currentHash) {
      return {
        content: `STALE_FILE: '${relPath}' changed since it was read (expected ${expectedState.hash}, current ${currentHash}). Call read on this file before overwriting it with write. No changes were made.`,
        isError: true,
        meta: {
          code: "STALE_FILE",
          path: relPath,
          expectedHash: expectedState.hash,
          currentHash,
        },
      };
    }
    // A previous session snapshot may have authorized a lossy read.
    if (!isUtf8(existing.buffer)) {
      return {
        content: `ERROR: '${relPath}' is not valid UTF-8. write cannot safely overwrite it. Convert the file to UTF-8 first or use an encoding-aware command. No changes were made.`,
        isError: true,
        meta: { code: "INVALID_UTF8", path: relPath },
      };
    }
    if (!expectedState.canOverwrite) {
      if (expectedState.source === "command") {
        return {
          content: `STALE_FILE: '${relPath}' was modified by a command since it was last read. Call read on this file before overwriting it with write. No changes were made.`,
          isError: true,
          meta: {
            code: "STALE_FILE",
            path: relPath,
            expectedHash: expectedState.hash,
            currentHash,
          },
        };
      }
      return {
        content: `UNREAD_FILE: '${relPath}' was only partially read. Call read for the full file before overwriting it with write. No changes were made.`,
        isError: true,
        meta: {
          code: "UNREAD_FILE",
          path: relPath,
        },
      };
    }
    mode = Number(existing.info.mode & 0o777n);
    existingInfo = existing.info;
    if (ctx.trackFileChanges) before = fileVersion(existing.buffer);
  } else if (expectedState) {
    return {
      content: `STALE_FILE: '${relPath}' was deleted since it was read. Check whether the deletion was intentional before recreating it. No changes were made.`,
      isError: true,
      meta: {
        code: "STALE_FILE",
        path: relPath,
        expectedHash: expectedState.hash,
        currentHash: "missing",
      },
    };
  } else {
    if (ctx.trackFileChanges) before = null;
    await mkdir(path.dirname(absPath), { recursive: true });
    if (resolveSafePath(ctx, args.path).canonicalPath !== lockedPath) {
      return {
        content:
          "LOCK_PATH_CHANGED: file target changed while creating parent directories.",
        isError: true,
      };
    }
  }

  let changedHash: string | undefined;
  try {
    await atomicReplaceFile(absPath, args.content, {
      mode,
      createOnly: existing === null,
      beforeCommit:
        existingInfo && currentHash
          ? async () => {
              const latest = await readScopedFile(
                ctx,
                target,
                maxBytes,
                ctx.signal,
                "revision",
              ).catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT")
                  return { kind: "missing" } as const;
                if (
                  error instanceof ScopedFileChangedError ||
                  error.code === "ELOOP" ||
                  error.code === "ENOTDIR"
                )
                  return { kind: "changed" } as const;
                throw error;
              });
              if (latest.kind === "file") {
                if (
                  latest.revision === currentHash &&
                  sameVersion(existingInfo, latest.info)
                )
                  return;
                changedHash = latest.revision;
              } else {
                changedHash =
                  latest.kind === "missing" ? "missing" : "unavailable";
              }
              throw new Error("File changed before commit.");
            }
          : undefined,
    });
  } catch (error) {
    if (
      existing === null &&
      (error as NodeJS.ErrnoException).code === "EEXIST"
    ) {
      return {
        content: `STALE_FILE: '${relPath}' was created before the write was committed. Call read and plan the write again. No changes were made.`,
        isError: true,
        meta: { code: "STALE_FILE", path: relPath },
      };
    }
    if (changedHash && currentHash) {
      const detail =
        changedHash === currentHash
          ? "file identity or metadata changed"
          : `expected ${currentHash}, current ${changedHash}`;
      return {
        content: `STALE_FILE: '${relPath}' changed before the write was committed (${detail}). Call read and plan the write again. No changes were made.`,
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

  const lines =
    args.content.length === 0 ? 0 : args.content.split(/\r?\n/).length;
  const revision = fileRevision(args.content);
  const afterInfo = await lstat(absPath, { bigint: true }).catch(
    () => undefined,
  );
  const fileChange = ctx.trackFileChanges
    ? committedFileChange(absPath, before, fileVersion(args.content))
    : undefined;
  return {
    content: `Wrote ${formatBytes(bytes)} (${lines} lines) to ${relPath} | revision=${revision}`,
    meta: {
      path: relPath,
      canonicalPath: absPath,
      bytes,
      lines,
      revision,
      canOverwrite: true,
      ...(afterInfo ? { stat: statFingerprint(afterInfo) } : {}),
      ...(fileChange ? { fileChange } : {}),
    },
  };
}
