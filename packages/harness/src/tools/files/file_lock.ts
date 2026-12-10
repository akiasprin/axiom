import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { ToolContext, ToolResult } from "@axiom/core";
import { tempDefaults, toolDefaults } from "@axiom/settings";
import { isFileStatFingerprint, toFileStateSnapshot } from "./file_state.ts";
import { isGitMetadataPath, resolveSafePath, sha256 } from "./fs_utils.ts";
import { performEdit, type EditFileRequest } from "./edit.ts";
import { ScopedFileChangedError } from "./scoped_read.ts";
import { performWrite, type WriteArgs } from "./write.ts";

export type LockedOperation = "edit" | "write";

/**
 * Per-canonicalPath async lock queue (in-process) paired with a lightweight
 * cross-process OS file lock (`lockf`/`flock`) when available on macOS/Linux.
 *
 * Avoids the cold-start cost of spawning a fresh `node` worker per edit/write
 * while still honoring external OS file locks, `waitSeconds` (`LOCK_TIMEOUT`),
 * `AbortSignal` (`LOCK_ABORTED`), and optimistic hash+stat checks.
 */
const activeLocks = new Map<string, Promise<void>>();

function acquireInProcessLock(
  key: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<(() => void) | "timeout" | "aborted"> {
  if (signal?.aborted) return Promise.resolve("aborted");

  const previous = activeLocks.get(key) ?? Promise.resolve();
  let releaseSelf!: () => void;
  const self = new Promise<void>((resolve) => {
    releaseSelf = resolve;
  });
  const tail = previous.then(() => self);
  activeLocks.set(key, tail);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseSelf();
    if (activeLocks.get(key) === tail) {
      activeLocks.delete(key);
    }
  };

  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      release();
      resolve("aborted");
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      release();
      resolve("timeout");
    }, timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });

    previous.then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(release);
    });
  });
}

const FLOCK_CANDIDATES = [
  "/usr/bin/flock",
  "/bin/flock",
  "/usr/local/bin/flock",
] as const;

export function resolveFlockExecutable(): string | undefined {
  return FLOCK_CANDIDATES.find((candidate) => existsSync(candidate));
}

export function resolveFileLockExecutable(
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === "darwin") {
    return existsSync("/usr/bin/lockf") ? "/usr/bin/lockf" : undefined;
  }
  if (platform === "linux") {
    return resolveFlockExecutable();
  }
  return undefined;
}

function acquireCrossProcessLock(
  canonicalPath: string,
  waitSeconds: number,
  signal?: AbortSignal,
): Promise<(() => void) | "timeout" | "aborted"> {
  if (signal?.aborted) return Promise.resolve("aborted");
  const executable = resolveFileLockExecutable();
  if (!executable) {
    return Promise.resolve(() => {});
  }

  const lockDir = path.join(
    tempDefaults.parentDir,
    `axiom-file-locks-${typeof process.getuid === "function" ? process.getuid() : "user"}`,
  );
  try {
    mkdirSync(lockDir, { mode: 0o700, recursive: true });
  } catch {
    return Promise.resolve(() => {});
  }
  const lockPath = path.join(lockDir, `${sha256(canonicalPath)}.lock`);
  const args =
    process.platform === "darwin"
      ? [
          "-k",
          "-w",
          "-t",
          String(waitSeconds),
          lockPath,
          "/bin/sh",
          "-c",
          "echo ready; read line",
        ]
      : [
          "-w",
          String(waitSeconds),
          lockPath,
          "/bin/sh",
          "-c",
          "echo ready; read line",
        ];

  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(executable, args, {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const release = () => {
      if (child.exitCode === null && !child.killed) {
        try {
          child.stdin?.end("\n");
        } catch {
          child.kill("SIGTERM");
        }
      }
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill("SIGTERM");
      resolve("aborted");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (!settled && stdout.includes("ready")) {
        settled = true;
        cleanup();
        resolve(release);
      }
    });
    child.once("error", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(() => {});
    });
    child.once("close", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(signal?.aborted ? "aborted" : "timeout");
    });
  });
}

/** Run the read/check/commit operation under in-process + cross-process per-path locks. */
export async function runLockedFileOperation(
  kind: LockedOperation,
  args: { path: string },
  ctx: ToolContext,
  plannedPath?: string,
): Promise<ToolResult> {
  if (typeof args.path !== "string" || !args.path.trim()) {
    return {
      content: "ERROR: 'path' must be a non-empty string.",
      isError: true,
    };
  }
  if (ctx.signal?.aborted) {
    return {
      content: "ERROR: operation cancelled.",
      isError: true,
    };
  }

  let canonicalPath: string;
  let relPath: string;
  try {
    ({ canonicalPath, relPath } = resolveSafePath(ctx, args.path));
    if (
      (plannedPath !== undefined && plannedPath !== canonicalPath) ||
      (ctx.fileWriteTargets &&
        ctx.fileWriteTargets.get(args.path) !== canonicalPath)
    ) {
      return {
        content: "LOCK_PATH_CHANGED: file target changed after validation.",
        isError: true,
      };
    }
    if (isGitMetadataPath(canonicalPath)) {
      return {
        content: `ERROR: '${args.path}' is Git metadata (.git). ${kind} cannot change it because a modified Git config or hook would run on the host. Ask the user to make this change.`,
        isError: true,
      };
    }
    if (
      existsSync(canonicalPath) &&
      lstatSync(canonicalPath).isSymbolicLink()
    ) {
      return {
        content: "LOCK_PATH_CHANGED: file target changed after validation.",
        isError: true,
      };
    }
  } catch (error) {
    return {
      content: `ERROR: ${(error as Error).message}`,
      isError: true,
    };
  }

  const { waitSeconds, operationTimeoutMs } = toolDefaults.fileLock;
  const acquiredInProcess = await acquireInProcessLock(
    canonicalPath,
    waitSeconds * 1000,
    ctx.signal,
  );
  if (acquiredInProcess === "aborted") {
    return {
      content:
        "LOCK_ABORTED: the operation was cancelled before the change was committed; the file is unchanged.",
      isError: true,
    };
  }
  if (acquiredInProcess === "timeout") {
    return {
      content:
        "LOCK_TIMEOUT: file is busy; retry after the other file operation finishes.",
      isError: true,
      meta: { code: "LOCK_TIMEOUT" },
    };
  }

  const releaseInProcess = acquiredInProcess;
  const acquiredOs = await acquireCrossProcessLock(
    canonicalPath,
    waitSeconds,
    ctx.signal,
  );
  if (acquiredOs === "aborted") {
    releaseInProcess();
    return {
      content:
        "LOCK_ABORTED: the operation was cancelled before the change was committed; the file is unchanged.",
      isError: true,
    };
  }
  if (acquiredOs === "timeout") {
    releaseInProcess();
    return {
      content:
        "LOCK_TIMEOUT: file is busy; retry after the other file operation finishes.",
      isError: true,
      meta: { code: "LOCK_TIMEOUT" },
    };
  }
  const releaseOs = acquiredOs;

  const expectedState = toFileStateSnapshot(
    ctx.fileStateView
      ? ctx.fileStateView.get(canonicalPath)
      : ctx.fileState?.get(canonicalPath),
  );
  const opCtx: ToolContext = {
    connectedDirs: ctx.connectedDirs,
    tempDir: ctx.tempDir,
    additionalFileRoots: ctx.additionalFileRoots,
    turn: ctx.turn,
    trackFileChanges: ctx.trackFileChanges,
    signal: ctx.signal,
  };

  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    const currentCanonical = resolveSafePath(opCtx, args.path).canonicalPath;
    if (currentCanonical !== canonicalPath) {
      return {
        content:
          "LOCK_PATH_CHANGED: file target changed while waiting for its lock; retry after reading it again.",
        isError: true,
      };
    }

    const opPromise =
      kind === "edit"
        ? performEdit(
            args as EditFileRequest,
            opCtx,
            canonicalPath,
            expectedState,
          )
        : kind === "write"
          ? performWrite(args as WriteArgs, opCtx, canonicalPath, expectedState)
          : Promise.reject(new Error("Unknown locked file operation."));

    const result = await new Promise<ToolResult>((resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve({
          content:
            "LOCK_ABORTED: the operation timed out and its outcome is unknown. Read the file before retrying.",
          isError: true,
        });
      }, operationTimeoutMs);
      timer.unref();
      opPromise.then(resolve, reject);
    });

    if (!timedOut && !result.isError && ctx.fileState && result.meta) {
      const revision = result.meta.revision;
      const stat = result.meta.stat;
      if (typeof revision === "string" && isFileStatFingerprint(stat)) {
        ctx.fileState.record(canonicalPath, {
          ...stat,
          hash: revision,
          source: kind,
          canOverwrite:
            kind === "write" ? true : Boolean(result.meta.canOverwrite),
        });
      }
    }
    return result;
  } catch (error) {
    if (error instanceof ScopedFileChangedError) {
      return {
        content: `STALE_FILE: '${relPath}' changed during the read. Call read and plan the ${kind} again. No changes were made.`,
        isError: true,
        meta: { code: "STALE_FILE", path: relPath },
      };
    }
    return {
      content: `ERROR: ${(error as Error).message}`,
      isError: true,
    };
  } finally {
    if (timer) clearTimeout(timer);
    releaseOs();
    releaseInProcess();
  }
}
