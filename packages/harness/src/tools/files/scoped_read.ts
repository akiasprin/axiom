import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { toolDefaults } from "@axiom/settings";
import {
  createFileRevisionHash,
  resolveSafePath,
  type FileScope,
} from "./fs_utils.ts";

type SafePath = ReturnType<typeof resolveSafePath>;
type NonFile =
  | { kind: "directory" }
  | { kind: "other" }
  | { kind: "oversized"; size: number };
type ScopedRead<T> = ({ kind: "file"; info: BigIntStats } & T) | NonFile;

export class ScopedFileChangedError extends Error {
  constructor(path: string) {
    super(`File '${path}' changed during the read. Try again.`);
  }
}

class DeletedDescriptorError extends ScopedFileChangedError {}

// Darwin exposes O_NOFOLLOW_ANY in sys/fcntl.h, but Node only exports O_NOFOLLOW.
const noFollow =
  process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW;
const { fileReadChunkBytes, deletedDescriptor } = toolDefaults;

export function sameFile(first: BigIntStats, second: BigIntStats): boolean {
  return first.ino === second.ino && sameVersion(first, second);
}

/**
 * The same file version when its content hash also matched, even if the
 * inode number differs. Host-shared mounts, such as Docker Desktop's on macOS,
 * can renumber a file shortly after an atomic rename. Only the kernel sets
 * ctime, so a different file cannot match it.
 */
export function sameVersion(first: BigIntStats, second: BigIntStats): boolean {
  return (
    second.isFile() &&
    first.dev === second.dev &&
    first.size === second.size &&
    first.mtimeNs === second.mtimeNs &&
    first.ctimeNs === second.ctimeNs
  );
}

export function readScopedFile(
  scope: FileScope,
  target: SafePath,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<ScopedRead<{ buffer: Buffer }>>;
export function readScopedFile(
  scope: FileScope,
  target: SafePath,
  maxBytes: number,
  signal: AbortSignal | undefined,
  mode: "revision",
): Promise<ScopedRead<{ revision: string }>>;
export async function readScopedFile(
  scope: FileScope,
  target: SafePath,
  maxBytes: number,
  signal?: AbortSignal,
  mode?: "revision",
): Promise<ScopedRead<{ buffer: Buffer } | { revision: string }>> {
  signal?.throwIfAborted();
  const entry = await lstat(target.canonicalPath, { bigint: true });
  if (entry.isDirectory()) return { kind: "directory" };
  if (!entry.isFile()) return { kind: "other" };

  // Some mounts briefly report a deleted descriptor after an atomic rename,
  // sometimes across consecutive opens. Reopen a few times with a short
  // backoff. Each attempt checks the fresh handle against the original stat
  // and path, so a removed or replaced file still fails at once.
  let deleted: DeletedDescriptorError | undefined;
  for (let retry = 0; ; retry++) {
    if (retry > 1)
      await delay(deletedDescriptor.backoffMs * (retry - 1), undefined, {
        signal,
      });
    try {
      return await readFileEntry(scope, target, entry, maxBytes, signal, mode);
    } catch (error) {
      if (deleted && (error as NodeJS.ErrnoException).code === "ENOENT")
        throw deleted;
      if (
        !(error instanceof DeletedDescriptorError) ||
        retry === deletedDescriptor.retries
      )
        throw error;
      deleted ??= error;
      signal?.throwIfAborted();
    }
  }
}

async function readFileEntry(
  scope: FileScope,
  target: SafePath,
  entry: BigIntStats,
  maxBytes: number,
  signal?: AbortSignal,
  mode?: "revision",
): Promise<ScopedRead<{ buffer: Buffer } | { revision: string }>> {
  const { absPath, canonicalPath, relPath } = target;
  const handle = await open(
    canonicalPath,
    constants.O_RDONLY | noFollow | constants.O_NONBLOCK,
  );
  try {
    const changed = () => new ScopedFileChangedError(relPath);
    const opened = await handle.stat({ bigint: true });
    if (!sameFile(entry, opened)) throw changed();

    async function verifyPath() {
      signal?.throwIfAborted();
      // On Linux O_NOFOLLOW guards only the last component. Check the kernel's path for the opened file.
      if (process.platform === "linux") {
        const fdPath = await readlink(`/proc/self/fd/${handle.fd}`);
        if (fdPath === `${canonicalPath} (deleted)`)
          throw new DeletedDescriptorError(relPath);
        if (fdPath !== canonicalPath) throw changed();
      }
      let resolved: SafePath;
      try {
        resolved = resolveSafePath(scope, absPath);
      } catch {
        throw changed();
      }
      if (
        resolved.canonicalPath !== canonicalPath ||
        !sameFile(opened, await lstat(canonicalPath, { bigint: true }))
      ) {
        throw changed();
      }
    }

    await verifyPath();
    const size = Number(opened.size);
    if (size > maxBytes) return { kind: "oversized", size };

    const hash = mode === "revision" ? createFileRevisionHash() : undefined;
    const buffer = Buffer.allocUnsafe(
      hash ? Math.min(fileReadChunkBytes, size) : size,
    );
    let position = 0;
    while (position < size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        hash ? 0 : position,
        Math.min(fileReadChunkBytes, size - position),
        position,
      );
      if (bytesRead === 0) throw changed();
      hash?.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }

    await verifyPath();
    if (!sameFile(opened, await handle.stat({ bigint: true }))) throw changed();
    return hash
      ? { kind: "file", info: opened, revision: hash.digest() }
      : { kind: "file", info: opened, buffer };
  } finally {
    await handle.close();
  }
}
