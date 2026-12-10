import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

function fsyncDirSync(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dirPath, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Directory fsync is best-effort and unsupported on some filesystems/platforms.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* Already closed. */
      }
    }
  }
}

/**
 * Append a serialized JSONL record durably to a regular session file.
 * Rolls back the tail to the pre-append length if writing or syncing fails.
 */
export function appendJournalSync(
  filePath: string,
  serialized: string,
  options?: { beforeCommit?: () => void },
): void {
  const fd = openSync(
    filePath,
    constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error("Session file must be a regular file.");
    }
    const length = stat.size;
    try {
      writeFileSync(fd, serialized, "utf8");
      options?.beforeCommit?.();
      fsyncSync(fd);
    } catch (error) {
      // The writer lock keeps the append and rollback exclusive to this session.
      try {
        ftruncateSync(fd, length);
        fsyncSync(fd);
      } catch (repairError) {
        throw new AggregateError(
          [error, repairError],
          "Session write failed and its tail could not be repaired. Reopen the session.",
        );
      }
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Atomically replace a regular session journal file via a same-directory temp file,
 * fsync, and rename so an interruption during repair leaves the original intact.
 */
export function atomicRewriteJournalSync(
  targetPath: string,
  content: string | Iterable<Uint8Array>,
  options?: { beforeRename?: () => void },
): void {
  const file = lstatSync(targetPath);
  if (
    !file.isFile() ||
    file.nlink !== 1 ||
    (typeof process.getuid === "function" && file.uid !== process.getuid())
  ) {
    throw new Error(
      "Repair requires a regular session file owned by the current user with no hard links.",
    );
  }
  const tempPath = `${targetPath}.${randomBytes(6).toString("hex")}.repair.tmp`;
  let fd: number | undefined;
  let committed = false;
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    if (typeof content === "string") writeFileSync(fd, content, "utf8");
    else for (const block of content) writeFileSync(fd, block);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    options?.beforeRename?.();
    renameSync(tempPath, targetPath);
    committed = true;
    fsyncDirSync(path.dirname(targetPath));
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* Already closed. */
      }
    }
    if (!committed) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        /* Already removed. */
      }
    }
  }
}
