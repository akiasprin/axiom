# Turn-level atomic rewind

**Status** · Proposed (not yet implemented).

## Problem and lightweight goal

Today, `/rewind` ([session_rewind.ts](../packages/harness/src/session/session_rewind.ts), [main_session_ops.ts](../packages/tui/src/app/main_session_ops.ts)) truncates the JSONL conversation log, rewinds the Sketch graph, and removes generated images from discarded turns, while leaving workspace files on disk untouched ([rewind_ui.ts](../packages/tui/src/terminal/rewind_ui.ts)).

This proposal sketches a minimal, opt-in way to pair `/rewind` with Git tree snapshots so users can roll back both conversation state and agent file edits **without touching the repository's real Git history, branches, or staging area**—and without introducing heavy background daemons, custom backup databases, or interactive merge-conflict UIs.

## Core design

Reuse the temporary-index Git primitives already proven in Worktree Flow ([worktree_coord_git.ts](../packages/harness/src/flow/worktree_coord_git.ts) and [worktree_git_base.ts](../packages/harness/src/flow/worktree_git_base.ts)): `cloneGitIndexEntries`, `snapshotWorktreeTree`, and `runMergeTree`.

1. **Pre-turn and post-turn tree snapshots (Git repos only):**
   - **Pre-turn (`phase: "pre"`):** captured before executing each user prompt (`promptNumber: 1..N`), so `/rewind 1` can return to the session's initial tree and `/rewind k` restores the exact pre-turn state before prompt `k`.
   - **Post-turn (`phase: "post"`):** captured when the turn settles (`lastPostTree`), allowing rewind to detect whether the user edited files externally after the agent stopped.
   - **One-shot rescue snapshot:** before mutating disk during a workspace rewind, capture the current tree into a private rescue ref (`refs/axiom/rewind-backup`) so an accidental rewind can still be recovered via Git.
2. **Private object storage:**
   - Never write refs, commits, or index entries into the user's real `.git`.
   - Reuse the repository's existing objects read-only via a tiny session-private bare object dir (`<session>.checkpoints.git` with `objects/info/alternates`) created lazily on first writable turn in a Git repo, and deleted automatically when the session is discarded.
   - For Worktree Flow sessions, reuse the session's existing private Git storage and pin refs under `refs/axiom/checkpoints/<sessionId>/`.
3. **Minimal JSONL extension:**
   - Append an optional `workspace_checkpoint` record in [session_records.ts](../packages/harness/src/session/session_records.ts) storing `{ promptNumber, phase, root, treeOid, commitOid, headOid? }` (or `skippedReason` for non-Git or `read-only` sessions).
   - Keep `SessionStore.rewindToUserMessage()` defaulting to `"conversation_only"` so existing callers and tests stay unchanged.

## Safe restore without heavy conflict UI

Instead of building a multi-step interactive merge resolver, keep restore behavior strict and predictable:

| Disk state at `/rewind k` | Behavior |
| --- | --- |
| No external edits (`currentTree === lastPostTree`) | Apply only the path diff from `currentTree` to `targetPreTree` (preserving untracked ignored files such as `.env` and `node_modules`). |
| Disjoint external edits, or clean in-memory reverse 3-way merge (`runMergeTree` with `base = lastPostTree`, `ours = currentTree`, `theirs = targetPreTree`) | Roll back only the agent's changes while keeping the user's external edits intact. |
| Overlapping conflict or external `HEAD` change | **Refuse silent overwrite.** Prompt with a simple choice: **Conversation only**, **Force restore files** (rescue ref printed), or **Cancel**. |

## Guardrails and scope boundaries

- **Respect ignore rules and `git add -f`:** Temporary index snapshots keep force-tracked files and exclude untracked ignored files; restores apply explicit path diffs and never run `git clean -fdx` or bare `git checkout -- .`.
- **Single primary root:** Only snapshot the session's active Git root (`worktreeDir ?? connectedDirs[0]`). Non-Git workspaces, `read-only` sessions, and unmerged indexes skip snapshotting and keep conversation-only rewind.
- **Crash order:** Verify session lock → capture rescue snapshot → restore workspace diff (reverting from rescue on error) → truncate and `fsync` JSONL → prune obsolete checkpoint refs.
- **Path & symlink safety:** Reuse canonical-root checks (`safeRelativePath` / `realpathSync`), restore executable bits and symlinks safely, and prune emptied directories.
- **Docker compatibility:** Store checkpoint objects inside `guestStateDir` so capture and restore run inside the same container process.

## Deferred / out of scope

- Multi-root synchronized snapshots across unrelated connected directories.
- Cross-session checkpoint sharing or long-term garbage-collection daemons (session cleanup suffices).
- Interactive per-hunk or per-file conflict resolution during rewind.

[Session rewind](../packages/harness/src/session/session_rewind.ts) · [Rewind UI](../packages/tui/src/terminal/rewind_ui.ts) · [Worktree Git primitives](../packages/harness/src/flow/worktree_coord_git.ts) · [Roadmap](./README.md#roadmap)
