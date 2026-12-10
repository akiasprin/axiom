import type { BigIntStats } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import type {
  FileStateSnapshot,
  FileStateTracker,
  FileStateView,
  FileStatFingerprint,
  TrackedFileState,
} from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import { fileRevHash } from "./fs_utils.ts";

export function statFingerprint(info: BigIntStats): FileStatFingerprint {
  return {
    mtimeMs: Number(info.mtimeMs),
    size: Number(info.size),
    ino: info.ino.toString(),
  };
}

export function isFileStatFingerprint(
  value: unknown,
): value is FileStatFingerprint {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.mtimeMs === "number" &&
    Number.isFinite(candidate.mtimeMs) &&
    typeof candidate.size === "number" &&
    Number.isFinite(candidate.size) &&
    typeof candidate.ino === "string" &&
    candidate.ino.length > 0
  );
}

export function toFileStateSnapshot(
  state: TrackedFileState | FileStateSnapshot | undefined,
): FileStateSnapshot | undefined {
  if (!state) return undefined;
  return {
    hash: state.hash,
    source: state.source,
    canOverwrite: state.canOverwrite,
  };
}

export class InMemoryFileStateTracker implements FileStateTracker {
  private readonly entries = new Map<string, TrackedFileState>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = toolDefaults.fileState.maxEntries) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  get(canonicalPath: string): TrackedFileState | undefined {
    const existing = this.entries.get(canonicalPath);
    if (!existing) return undefined;
    // Refresh recency for LRU eviction.
    this.entries.delete(canonicalPath);
    this.entries.set(canonicalPath, existing);
    return existing;
  }

  record(canonicalPath: string, state: TrackedFileState): void {
    this.entries.delete(canonicalPath);
    this.entries.set(canonicalPath, { ...state });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(canonicalPath: string): void {
    this.entries.delete(canonicalPath);
  }

  snapshot(): FileStateView {
    const frozen = new Map<string, FileStateSnapshot>();
    for (const [canonicalPath, state] of this.entries) {
      frozen.set(canonicalPath, {
        hash: state.hash,
        source: state.source,
        canOverwrite: state.canOverwrite,
      });
    }
    return {
      get(canonicalPath: string) {
        return frozen.get(canonicalPath);
      },
    };
  }

  clear(): void {
    this.entries.clear();
  }

  /** Continue tracking another tracker's files, oldest first, when an agent is rebuilt. */
  copyFrom(source: InMemoryFileStateTracker): void {
    if (source === this) return;
    for (const [canonicalPath, state] of source.entries)
      this.record(canonicalPath, state);
  }

  private async probeDiskFile(
    canonicalPath: string,
    previous: TrackedFileState,
    maxFileBytes: number,
  ): Promise<
    | { kind: "missing" }
    | { kind: "unchanged" }
    | { kind: "touched"; fingerprint: FileStatFingerprint }
    | { kind: "changed"; fingerprint: FileStatFingerprint; hash: string }
  > {
    let info: BigIntStats;
    try {
      info = await lstat(canonicalPath, { bigint: true });
    } catch {
      return { kind: "missing" };
    }
    if (!info.isFile()) return { kind: "missing" };
    const fingerprint = statFingerprint(info);
    if (
      fingerprint.mtimeMs === previous.mtimeMs &&
      fingerprint.size === previous.size &&
      fingerprint.ino === previous.ino
    ) {
      return { kind: "unchanged" };
    }
    if (fingerprint.size > maxFileBytes) return { kind: "missing" };
    let buf: Buffer;
    try {
      buf = await readFile(canonicalPath);
    } catch {
      return { kind: "missing" };
    }
    if (buf.length > maxFileBytes) return { kind: "missing" };
    const hash = fileRevHash(buf);
    if (hash === previous.hash) return { kind: "touched", fingerprint };
    return { kind: "changed", fingerprint, hash };
  }

  async syncAfterCommand(maxFileBytes: number): Promise<string[]> {
    const paths = [...this.entries.keys()];
    if (paths.length === 0) return [];
    const refreshed: string[] = [];

    await Promise.all(
      paths.map(async (canonicalPath) => {
        const previous = this.entries.get(canonicalPath);
        if (!previous) return;
        const probe = await this.probeDiskFile(
          canonicalPath,
          previous,
          maxFileBytes,
        );
        if (this.entries.get(canonicalPath) !== previous) return;
        if (probe.kind === "missing") {
          this.entries.delete(canonicalPath);
        } else if (probe.kind === "touched") {
          // File was touched without changing content; keep original source and overwrite eligibility.
          this.record(canonicalPath, { ...previous, ...probe.fingerprint });
        } else if (probe.kind === "changed") {
          this.record(canonicalPath, {
            ...probe.fingerprint,
            hash: probe.hash,
            source: "command",
            canOverwrite: false,
          });
          refreshed.push(canonicalPath);
        }
      }),
    );

    return refreshed;
  }

  async revalidateAfterCompaction(maxFileBytes: number): Promise<void> {
    const paths = [...this.entries.keys()];
    if (paths.length === 0) return;

    await Promise.all(
      paths.map(async (canonicalPath) => {
        const previous = this.entries.get(canonicalPath);
        if (!previous) return;
        const probe = await this.probeDiskFile(
          canonicalPath,
          previous,
          maxFileBytes,
        );
        if (this.entries.get(canonicalPath) !== previous) return;
        if (probe.kind === "missing" || probe.kind === "changed") {
          this.entries.delete(canonicalPath);
        } else if (probe.kind === "touched") {
          this.record(canonicalPath, {
            ...previous,
            ...probe.fingerprint,
            canOverwrite: false,
          });
        } else if (previous.canOverwrite) {
          this.record(canonicalPath, { ...previous, canOverwrite: false });
        }
      }),
    );
  }
}
