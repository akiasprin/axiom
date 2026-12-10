# Flow

A Flow is a versioned JSON or YAML state machine executed by Harness. The definition names an initial state, its state handlers, and the events that can advance it. Harness validates the definition, checks the current evidence before each step, and records decisions and action intents in the session's Flow journal. The journal survives restart and conversation rewind.

A state can ask the Agent for a structured result, call a registered Harness action, run a command, or finish with an outcome. Interactive commands invoke `request_user_input` with a structured question. Each issued option binds to an event and its inputs. The state remains pending if interaction is cancelled or unavailable.

## Worktree Flow

The built-in [worktree.flow.yaml](../packages/harness/src/flow/builtin/worktree.flow.yaml) (v2) implements an ephemeral, commit-anchored Git workspace model (`provision → work → clean_integrated | confirm_discard → merged | abandoned`) in read-write sessions connected to a Git repository root, coordinated across sessions with `main` and peer worktrees via [`SharedBroadcast`](./shared-status-broadcast-design.md) (`worktree_coord` topic) and `SharedInbox`. Legacy entry/exit pickers and auto-created `worktree/*` branches are removed while older v1 session journals remain readable.

### Risk boundaries

1. **`main` working tree is never polluted or mixed with uncommitted patches**: worktrees run on detached `HEAD` (no `worktree/*` branch clutter; private internal refs live under `refs/axiom/wt/*`) with `<commonDir>/refs/heads` and `packed-refs` locked read-only inside the worktree sandbox. Integration into `main` happens only via atomic Fast-Forward Git commits from the `main` session (or explicit single-session `--direct` Host gate) and refuses atomically with zero writes whenever `main` has overlapping uncommitted edits.
2. **Deterministic commit-only worktree inputs**: worktrees are anchored solely to immutable Git commits (with fast same-volume APFS CoW dependency cloning on macOS when available). Main's uncommitted files are never leaked into a worktree; coordination only exchanges concise notices, read-only path lists (`dirtyPaths` / `touchedPaths`), and immutable Commit OIDs.

### Lifecycle and cross-session coordination

1. **Instant detached entry (optimistic concurrency)**: run `/worktree [ref]` or start with `-w [base]`. Axiom creates a detached linked worktree anchored on `main`'s current commit (or `ref`) without polluting `git branch` or blocking on a base picker. Sessions start unsubscribed by default and never broadcast status-change chatter.
2. **Opt-in 35s subscription approval & delayed subscription**:
   - When an online `main` session is present on `/worktree` entry or an undecided peer sends a notice, Axiom shows a **35-second countdown approval prompt** (`y` to subscribe; `n`/`Enter`/`Esc` or leaving it unanswered until timeout defaults to **not subscribing**). When the TUI is busy with another prompt or run, incoming subscription prompts defer cleanly until idle instead of interrupting active work.
   - **Declined / timed out** targets stay permanently muted (ignoring all future notices without re-prompting).
   - **Confirmed** targets continue delivering concise future notices automatically.
   - **Delayed opt-in / opt-out**: subscribe anytime later with `/worktree sub <main | session-id>` (clears muted state) or mute with `/worktree unsub <main | session-id>`.
3. **Stay aligned when needed**:
   - `/worktree status` runs an in-memory `git merge-tree --write-tree` preview against `main` plus read-only path overlap checks against `main` dirty paths and subscribed peers. Git 2.38 and 2.39 use unreferenced synthetic commits to supply the requested merge base. Preview failures explicitly mark conflict status as unknown rather than silently treating the worktree as clean.
   - `/worktree sync` (or `worktree_sync`) deterministically aligns the worktree to the latest committed `main` HEAD (preserving uncommitted worktree edits without `git stash` and never modifying disk on conflict).
4. **Deliver via cross-session notification & integrate from `main` (minimal 3-tool role surface):**
   - **Worktree role** (`worktree_sync`, `worktree_ready`, `worktree_notify`): run `/worktree ready [summary]` (or `worktree_ready`) to package an immutable commit under `refs/axiom/wt/<id>/head` and send a durable `ready_for_main` notification to the `main` session (pass `--direct` when no `main` session is online to use the same Host Fast-Forward gate directly, rolling back cleanly if checkout application fails). Use `/worktree branch <name>` only when promoting to a real branch for a PR, or `/worktree discard` to remove the checkout.
   - **Main coordinator role** (`worktree_inbox`, `worktree_integrate`, `worktree_notify`): run `/worktree inbox` (or `worktree_inbox`) to review pending deliveries and subscribed peers, `/worktree accept [id]` (or `worktree_integrate`) to atomically Fast-Forward integrate into `main` (sending an `integrated` reply and notifying peers with `main_advanced`), `/worktree notify <id|*> <text>` (or `worktree_notify`) to send a brief notice, or `/worktree undo` to safely revert the last integration.

### Compare changes

- **Changes** in Bridge compares the managed checkout on disk against its recorded base. It includes local commits, shell edits, deletions, and new files that Git tracks or does not ignore. Refresh to capture new changes. Refreshing an unchanged snapshot preserves expanded lines, focus and scroll position. When the list changes, Bridge follows the selected file by path if it still exists.
- In the terminal, `F5` and `/worktree changes` show the workspace comparison against the recorded base during both Work and Exit decisions. Press `F5` again to return to the same prompt with the selection and draft intact.

Changes and discard review use a temporary copy of the managed checkout's Git index to capture the latest files on disk. Files tracked with `git add -f` remain included even when they match ignore rules. Ignored untracked files stay out of the snapshot. Taking a snapshot leaves the actual staging area untouched. Resolve and stage any unmerged Git entries before continuing.

Ordinary conversations retain individual tool previews. They do not create a separate changes journal.

### Pause, recover, and discard

Choose **Resume** in the worktree bar or run `/worktree resume` to reopen a paused deletion review or re-verify a checkout. Interactive `--resume` also reopens pending deletion confirmations on startup. Interrupting a session or pausing a question preserves the checkout. Choose **Keep worktree** to return to work. If checkout verification fails, restore the original checkout and metadata before retrying verification. Workspace access remains blocked until verification succeeds.

Choose **Worktree options → Status** or run `/worktree status` to see the repository, default or custom worktree directory, active checkout, base ref, and promoted branch (if any; managed worktrees start detached). `/worktree dir [path|reset]` configures the directory for future worktrees.

**Discard worktree** opens a deletion review with file and line counts, local commits, checkout location, and an ignored-file warning. The terminal waits for an arrow-key selection before accepting Enter on deletion questions. Changes to the reviewed files, Git index, local HEAD, or ignored-file metadata trigger a fresh review before deletion. If removal fails, the outcome reports incomplete cleanup and where to check for remaining files.

Harness derives a shared `WorktreePresentation` from the Flow journal and live decision state. Terminal commands and Bridge consume the same workspace identity, branch, available actions, and recovery reasons. Older clients can still read the text fields of the docket. The Flow journal and Git verification remain authoritative for every transition. In Docker, commands that request `workspace_access: "read_only"` use the runtime image's read-only helper.
