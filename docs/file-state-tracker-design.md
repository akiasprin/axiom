# File state tracker

**Status** · Implemented (`InMemoryFileStateTracker`).

Axiom tracks file content hashes in session memory so the model does not need to pass a 16-character `expected_hash` to `edit`, while still preventing blind overwrites with `write` and avoiding redundant re-reads after shell commands edit unrelated parts of a file. [File state tracker](../packages/harness/src/tools/files/file_state.ts) · [Edit](../packages/harness/src/tools/files/edit.ts) · [Write](../packages/harness/src/tools/files/write.ts) · [Read](../packages/harness/src/tools/files/read.ts)

## Design goals

- Keep the 16-character content revision (first 96 bits of BLAKE2s-256, base64url-encoded in [fs_utils.ts](../packages/harness/src/tools/files/fs_utils.ts)) entirely internal to the harness and cross-process file lock worker.
- Keep `edit` arguments minimal: `{ path, edits: [{ old_text, new_text, replace_all? }] }` without `expected_hash`.
- Require a full read and an unchanged hash before `write` can overwrite an existing file, while allowing `write` to create new files directly.
- Omit revision hashing from `grep` ([grep_search.ts](../packages/harness/src/tools/files/grep_search.ts)); searching never satisfies read-before-edit.
- Preserve per-file OS locking ([file_lock.ts](../packages/harness/src/tools/files/file_lock.ts)) and pre-commit TOCTOU rechecks (`beforeCommit`) on both `edit` and `write`.

## Validation rules

Each root session and each delegated child agent owns an independent `InMemoryFileStateTracker`. At the start of each tool turn, `Agent.run()` freezes a read-only `FileStateView` via `fileState.snapshot()` and passes it in `ToolContext.fileStateView`. All `edit` and `write` checks in that turn read the frozen view, and successful writes record back into the live tracker—naturally rejecting same-turn `[read, write]` or duplicate conflicting writes on one path.

| State (from frozen `fileStateView`) | `edit` | `write` (new file) | `write` (overwrite existing) |
| --- | --- | --- | --- |
| Unchanged on disk (`currentHash === expected.hash`) | Allow | — | Allow if `canOverwrite === true`, else `UNREAD_FILE` |
| Modified by this agent's writable `exec_command` (`source: "command"`, `canOverwrite: false`) | Allow (`old_text` uniqueness guards the edit) | — | Reject (`STALE_FILE`; full `read` required) |
| Modified externally or by another agent (`currentHash !== expected.hash`) | Reject (`STALE_FILE`) | — | Reject (`STALE_FILE`) |
| Never read, only `grep`-matched, or evicted | Reject (`UNREAD_FILE`) | Allow | Reject (`UNREAD_FILE`) |

`canOverwrite` rules stay intentionally simple (no line-range union tracking):

- **`read`**: sets `canOverwrite = true` only when reading from line 1 to EOF without pagination or truncation (including empty files); partial reads set `canOverwrite = false`.
- **`write`**: successful create or overwrite sets `canOverwrite = true`.
- **`edit`**: successful commit preserves the file's prior `canOverwrite`.
- **`command`**: `syncAfterCommand()` refreshes modified tracked files with `source: "command"` and `canOverwrite = false`.

## Data model and LRU capacity

Core interfaces live in [types.ts](../packages/core/src/types.ts); the in-memory LRU implementation lives in [file_state.ts](../packages/harness/src/tools/files/file_state.ts):

```ts
export type FileObservationSource = "read" | "edit" | "write" | "command";

export interface FileStatFingerprint {
  mtimeMs: number;
  size: number;
  ino: string; // Decimal BigInt inode for cross-process JSON transport
}

export interface TrackedFileState extends FileStatFingerprint {
  hash: string;
  source: FileObservationSource;
  canOverwrite: boolean;
}

export interface FileStateSnapshot {
  readonly hash: string;
  readonly source: FileObservationSource;
  readonly canOverwrite: boolean;
}

export interface FileStateTracker extends FileStateView {
  record(canonicalPath: string, state: TrackedFileState): void;
  delete(canonicalPath: string): void;
  snapshot(): FileStateView;
  clear(): void;
  syncAfterCommand(maxFileBytes: number): Promise<string[]>;
  revalidateAfterCompaction(maxFileBytes: number): Promise<void>;
}
```

- **Canonical keys & LRU bound:** Keys are canonical paths from `resolveSafePath`. Entries use a `Map`-backed LRU capped at `toolDefaults.fileState.maxEntries` (**4,096** paths by default).
- **`syncAfterCommand(maxFileBytes)`:** Invoked in [agent_tools.ts](../packages/harness/src/agent/agent_tools.ts) after a writable `exec_command` (or terminal `exec_status`/`exec_wait`/`exec_cancel`). Runs concurrent `lstat` probes over tracked paths only:
  - Missing or non-regular file: delete entry.
  - Identical `(mtimeMs, size, ino)`: skip without reading disk.
  - Changed stat fingerprint and `size <= maxFileBytes`: re-hash; if the hash is unchanged (metadata-only touch), refresh the fingerprint while preserving `source` and `canOverwrite`; if the hash changed, update with `source: "command"` and `canOverwrite: false`.
- **`revalidateAfterCompaction(maxFileBytes)`:** Invoked in [agent.ts](../packages/harness/src/agent/agent.ts) after client or server compaction. Probes tracked paths on disk: missing or content-changed files are deleted (requiring a fresh `read`), while unchanged files stay tracked for `edit` with `canOverwrite` downgraded to `false`.

## Cross-process lock worker protocol

1. **Parent → worker:** [file_lock.ts](../packages/harness/src/tools/files/file_lock.ts) reads `ctx.fileStateView?.get(canonicalPath)` and sends `expectedState?: FileStateSnapshot` in the JSON request to [file_worker.ts](../packages/harness/src/tools/files/file_worker.ts).
2. **In-lock validation:** `performEdit` verifies `expectedState` against the current hash before matching `old_text`. `performWrite` allows missing files (`ENOENT`) and, for existing files, reads once under the lock via `readScopedFile`, enforces `expectedState.hash === currentHash && expectedState.canOverwrite`, and rechecks file identity and hash inside `atomicReplaceFile`'s `beforeCommit` hook.
3. **Worker → parent:** After committing, the worker runs `lstat(..., { bigint: true })` and returns the new hash, canonical path, and `FileStatFingerprint` in `ToolResult.meta`, which `file_lock.ts` records back into `ctx.fileState`.

## Session lifecycle

- The tracker is ephemeral and in-memory only—never persisted to JSONL.
- The TUI holds one tracker per active root session and resets it on `/new`, `/rewind`, or session replacement; resumed sessions start fresh. [Session prompt runner](../packages/tui/src/app/run_prompt.ts)
- Host-initiated exports such as Sketch's `decision-graph.md` write outside the model tool path. [Sketch planning](../packages/tui/src/app/planning.ts)

## Verification

Covered by [file_state.test.ts](../packages/harness/test/file_state.test.ts), [edit_safety.test.ts](../packages/harness/test/edit_safety.test.ts), [file_lock.test.ts](../packages/harness/test/file_lock.test.ts), [read_grep.test.ts](../packages/harness/test/read_grep.test.ts), and `npm run smoke:tools`.
