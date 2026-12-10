import { createHash, type Hash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { open } from "node:fs/promises";
import { atomicRewriteJournalSync } from "./journal_io.ts";
import type { SessionRecord } from "./session_records.ts";

const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const blockSize = 256 * 1024;
type AcceptRecord = (record: SessionRecord, index: number) => void;

// Split on the byte delimiter, not decoded chunks: multibyte characters and large
// inline images can span any number of blocks. Only one record needs a JS string.
class JournalReader {
  readonly hash = createHash("sha256");
  readonly warnings: string[] = [];
  private fragments: Buffer[] = [];
  private offset = 0;
  private index = 0;
  private invalidAt?: number;
  private readonly accept: AcceptRecord;
  private readonly file: string;

  constructor(file: string, accept: AcceptRecord) {
    this.file = file;
    this.accept = accept;
  }

  push(block: Buffer): void {
    this.hash.update(block);
    let start = 0;
    for (;;) {
      const end = block.indexOf(10, start);
      if (end < 0) break;
      this.line(block.subarray(start, end));
      start = end + 1;
    }
    if (start < block.length) this.fragments.push(block.subarray(start));
  }

  private line(tail: Buffer): void {
    const bytes = this.fragments.length
      ? Buffer.concat([...this.fragments, tail])
      : tail;
    this.fragments = [];
    const start = this.offset;
    this.offset += bytes.length + 1;
    const text = bytes.toString("utf8");
    if (!text.trim()) return;
    if (this.invalidAt !== undefined) {
      throw new Error(
        `Corrupted JSONL record at line ${this.index + 1} in '${this.file}'.`,
      );
    }
    let record: SessionRecord;
    try {
      record = JSON.parse(text) as SessionRecord;
    } catch {
      // Only a final incomplete record can be repaired. A later nonempty line
      // turns this into a hard failure without modifying the original file.
      this.invalidAt = start;
      return;
    }
    this.accept(record, this.index++);
  }

  finish(): {
    hash: Hash;
    warnings: string[];
    repair?: { keep: number; appendNewline: boolean };
  } {
    const unterminated = this.fragments.length > 0;
    if (unterminated) this.line(Buffer.alloc(0));
    if (this.index === 0)
      throw new Error(`Session file is empty: '${this.file}'`);
    if (this.invalidAt !== undefined) {
      this.warnings.push(
        `Ignored a truncated trailing record at line ${this.index + 1} in '${this.file}'.`,
      );
    }
    return {
      hash: this.hash,
      warnings: this.warnings,
      repair:
        this.invalidAt !== undefined
          ? { keep: this.invalidAt, appendNewline: false }
          : unterminated
            ? { keep: this.offset - 1, appendNewline: true }
            : undefined,
    };
  }
}

export type JournalRead = ReturnType<JournalReader["finish"]>;

function* blocks(fd: number, size: number): Generator<Buffer> {
  let position = 0;
  while (position < size) {
    const block = Buffer.allocUnsafe(Math.min(size - position, blockSize));
    const n = readSync(fd, block, 0, block.length, position);
    if (!n) throw new Error("Session changed during read. Reopen it to retry.");
    position += n;
    yield block.subarray(0, n);
  }
}

export function readJournalSync(
  file: string,
  accept: AcceptRecord,
): JournalRead {
  const reader = new JournalReader(file, accept);
  const fd = openSync(file, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Session file must be a regular file.");
    for (const block of blocks(fd, stat.size)) reader.push(block);
    return reader.finish();
  } finally {
    closeSync(fd);
  }
}

export async function readJournal(
  file: string,
  accept: AcceptRecord,
): Promise<JournalRead> {
  const reader = new JournalReader(file, accept);
  const handle = await open(file, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Session file must be a regular file.");
    let position = 0;
    while (position < stat.size) {
      const block = Buffer.allocUnsafe(
        Math.min(stat.size - position, blockSize),
      );
      const { bytesRead } = await handle.read(block, 0, block.length, position);
      if (!bytesRead)
        throw new Error("Session changed during read. Reopen it to retry.");
      position += bytesRead;
      reader.push(block.subarray(0, bytesRead));
    }
    return reader.finish();
  } finally {
    await handle.close();
  }
}

// Called only after header validation and while holding the session writer lock.
export function repairJournal(file: string, read: JournalRead): Hash {
  if (!read.repair) return read.hash;
  const { keep, appendNewline } = read.repair;
  const hash = createHash("sha256");
  const fd = openSync(file, flags);
  try {
    function* repaired() {
      const original = createHash("sha256");
      let remaining = keep;
      for (const block of blocks(fd, fstatSync(fd).size)) {
        original.update(block);
        if (!remaining) continue;
        const prefix = block.subarray(0, remaining);
        hash.update(prefix);
        remaining -= prefix.length;
        yield prefix;
      }
      if (
        remaining ||
        original.digest("hex") !== read.hash.copy().digest("hex")
      )
        throw new Error("Session changed before repair. Reopen it to retry.");
      if (appendNewline) {
        hash.update("\n");
        yield Buffer.from("\n");
      }
    }
    atomicRewriteJournalSync(file, repaired());
    return hash;
  } finally {
    closeSync(fd);
  }
}
