import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { sessionDefaults } from "@axiom/settings";
import { resolveFlockExecutable } from "../tools/files/file_lock.ts";

function acquireKernelWriterLock(filePath: string): () => void {
  const lockPath = `${filePath}.lock`;
  const fd = openSync(
    lockPath,
    constants.O_RDWR |
      constants.O_CREAT |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  );
  try {
    if (!fstatSync(fd).isFile())
      throw new Error(`Session lock '${lockPath}' must be a regular file.`);
    const flock = resolveFlockExecutable();
    if (!flock) {
      throw new Error(
        `SESSION_LOCK_UNAVAILABLE: could not lock '${lockPath}' (flock binary not found).`,
      );
    }
    // flock locks the open file description shared by the helper and this process.
    const result = spawnSync(
      flock,
      ["--exclusive", "--nonblock", "--conflict-exit-code", "75", "3"],
      {
        stdio: ["ignore", "ignore", "pipe", fd],
        encoding: "utf8",
      },
    );
    if (result.status === 75) {
      throw new Error(
        `SESSION_LOCKED: '${path.basename(filePath)}' is already open for writing.`,
      );
    }
    if (result.status !== 0) {
      const detail =
        result.error?.message ||
        result.stderr?.trim() ||
        `flock exited with ${result.signal ?? result.status}`;
      throw new Error(
        `SESSION_LOCK_UNAVAILABLE: could not lock '${lockPath}' (${detail}).`,
      );
    }
    // A stable inode lets every contender lock the same file, including after a crash.
    return () => closeSync(fd);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

interface WriterLockOwner {
  pid: number;
  host: string;
  // Retained for sessions shared with older clients. A clock adjustment must
  // never make a live local writer appear dead.
  boot: number;
  bootId?: string;
}

function kernelBootId(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    return (
      readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() ||
      undefined
    );
  } catch {
    // With no reliable boot ID, keep the lock if its PID is alive.
    return undefined;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const bootTime = () => Math.round(Date.now() / 1000 - os.uptime());

/**
 * One writer per session file. Two processes appending to the same JSONL interleave records,
 * and checkpoint hashes computed from either in-memory view no longer match the file.
 * Docker uses a kernel lock because PID and hostname checks are local to a container.
 */
export function acquireWriterLock(
  filePath: string,
  canonicalPath: string,
): () => void {
  if (process.env.AXIOM_SESSION_WRITER_LOCK === "flock")
    return acquireKernelWriterLock(canonicalPath);

  const lockPath = `${filePath}.lock`;
  const owner: WriterLockOwner = {
    pid: process.pid,
    host: os.hostname(),
    boot: bootTime(),
    bootId: kernelBootId(),
  };
  const { maxAttempts, initializingGraceMs } = sessionDefaults.writerLock;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      writeFileSync(lockPath, JSON.stringify(owner), {
        flag: "wx",
        mode: 0o600,
      });
      const release = () => {
        process.off("exit", release);
        try {
          const current = JSON.parse(
            readFileSync(lockPath, "utf8"),
          ) as Partial<WriterLockOwner>;
          if (current.pid === owner.pid && current.host === owner.host)
            unlinkSync(lockPath);
        } catch {
          /* Already released or replaced. */
        }
      };
      process.on("exit", release);
      return release;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // Serialize the check AND removal. Two contenders must never both
    // inspect the old PID and then unlink one another's newly acquired lock.
    const reclaim = `${lockPath}.reclaim`;
    try {
      mkdirSync(reclaim, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error(
        `SESSION_LOCKED: another process is checking '${lockPath}'. Retry shortly. If all writers have exited, remove the empty '${reclaim}' directory.`,
      );
    }
    try {
      let holder: Partial<WriterLockOwner> | undefined;
      try {
        holder = JSON.parse(
          readFileSync(lockPath, "utf8"),
        ) as Partial<WriterLockOwner>;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        if (!(error instanceof SyntaxError)) throw error;
        // A competing writer may be between creating and filling the lock file.
        if (Date.now() - statSync(lockPath).mtimeMs < initializingGraceMs)
          throw new Error(
            `SESSION_LOCKED: '${lockPath}' is being initialized.`,
          );
      }
      const remote = holder?.host !== undefined && holder.host !== owner.host;
      const priorBoot =
        owner.bootId && holder?.bootId && owner.bootId !== holder.bootId;
      if (
        remote ||
        (!priorBoot &&
          holder?.pid &&
          holder.pid > 0 &&
          Number.isSafeInteger(holder.pid) &&
          processAlive(holder.pid))
      ) {
        const where = remote ? ` on ${holder?.host}` : "";
        throw new Error(
          `SESSION_LOCKED: '${path.basename(filePath)}' is open for writing (pid ${holder?.pid}${where}). Close that session first.`,
        );
      }
      unlinkSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      rmdirSync(reclaim);
    }
  }
  throw new Error(`SESSION_LOCKED: could not acquire '${lockPath}'.`);
}
