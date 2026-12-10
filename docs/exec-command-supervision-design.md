# Exec command supervision and events

**Status** · Implemented (`foreground`, `auto`, and `managed` modes for read-only and writable interactive jobs, plus opt-in `AXIOM_EXEC_PROGRESS_FILE` progress/stall/ready/blocked reporting).

Axiom uses one shared process supervisor for `exec_command` across native sandbox, direct host, virtualized, and Docker read-only backends. Fast commands return their normal foreground result; long-running interactive commands can hand off a managed job handle so the model can inspect output, wait with an event cursor, cancel, or keep working in parallel. [Command entry point](../packages/harness/src/tools/command/exec_command.ts) · [Command runner](../packages/harness/src/tools/command/command_runner.ts) · [Job manager](../packages/harness/src/tools/command/command_jobs.ts)

## Execution modes and limits

| Mode | Behavior | Typical use |
| --- | --- | --- |
| `foreground` | Waits for process exit and returns the captured output directly. | One-shot/piped callers, child tasks, required checks, escalated host approvals, or any call needing immediate completion. |
| `auto` | Default in interactive root sessions for eligible launches. Waits up to `yield_after_ms` (default **65 s**); returns the normal result if finished within that window, or hands off a `jobId` and snapshot if still running. | General builds, tests, and scripts of unknown duration. |
| `managed` | Returns a `jobId` and snapshot immediately after confirmed spawn. | Parallel tasks, background services, or jobs using `watch_progress: true`. |

- **Timeouts and caps** ([tools.ts](../packages/settings/src/tools.ts)): command deadline defaults to **2 min** (configurable **100 ms – 30 min**); `exec_wait` defaults to **10 s** (max **60 s** per call); up to **8** active jobs, **32** retained completed jobs, **32** replay events per job, **1 KiB** stream tail preview, and **128 MiB** scratch log (`snapshot.outputLog`) per managed job.
- **Permissions and scopes:** Writable `auto`/`managed` launches require an interactive read-write root session and use the same native sandbox or virtualized environment as foreground calls. In read-only sessions (or outside Worktree Flow's Work stage), managed execution requires `workspace_access: "read_only"` (using `axiom-readonly-exec` in Docker). Direct escalated host commands (`require_escalated`), child commands, and required checks always run in `foreground`.
- **Ownership and cleanup:** The active turn owns cancellation until handoff; afterward, the owning session owns the job, so wait timeouts, user-input interruptions, and turn boundaries leave the job running. Session stop, `/new`, `/rewind`, model replacement, and exit stop active jobs, terminate process groups, drain output, and clean up per-command scratch directories. Unconfirmed cleanup on bounded shutdown reports an unknown outcome rather than falsely marking clean.

## Tool interface

| Tool | Behavior |
| --- | --- |
| `exec_command` | Selects backend and mode (`foreground`, `auto`, `managed`), validates scopes and `timeout_ms` / `yield_after_ms`, and launches under the shared supervisor. |
| `exec_status(job_id)` | Returns the current snapshot (`running`, `stopping`, or terminal), event cursor, bounded output tail, `outputLog` metadata, and latest progress/reported state. |
| `exec_wait(job_id, after_seq, wait_ms)` | Returns actionable events after `after_seq` or waits up to `wait_ms` (default 10 s, max 60 s). Returns early on terminal state or queued user input (`reason: "interrupted"`, leaving the job running). Reports explicit cursor gaps via the latest snapshot. |
| `exec_cancel(job_id)` | Idempotently signals cancellation while preserving the actual observed exit outcome. |

Actionable events (`ready`, `blocked`, `stalled`, `deadline_exceeded`, and completion) are delivered via `exec_wait` and deduplicated against automatic internal model notices (which drain before the next model request or wake an idle root session). [Agent loop](./agent-loop.md#input-during-a-run) · [CLI follow-up scheduling](../packages/tui/src/app/main.ts)

## Opt-in progress channel (`watch_progress`)

For explicit `managed` read-only jobs with `watch_progress: true`, the supervisor allocates `progress.json` inside the job's private scratch directory and exposes its path as `AXIOM_EXEC_PROGRESS_FILE`. Plain stdout and stderr remain untrusted log text and can never spoof structured events. [Progress watcher](../packages/harness/src/tools/command/command_progress.ts) · [Bounded scoped reads](../packages/harness/src/tools/files/scoped_read.ts)

A command or wrapper publishes snapshots atomically via same-directory write + `rename`:

```json
{"phase":"tests","completed":12,"stallAfterMs":30000}
```

```json
{"state":"ready","condition":"Service health check passed"}
```

```json
{"state":"blocked","reason":"Waiting for cache lock"}
```

- Send `{"watch":false}` to clear reported state and pause monitoring during an expected quiet period.
- **Polling & bounds:** The watcher polls every **500 ms** with a **1 KiB** cap, up to 3 guarded read attempts per tick, rejecting symlinks and special files. Phase IDs accept 1–64 ASCII identifier characters (`._:/#-`); `ready`/`blocked` details accept one nonblank line up to 160 UTF-16 code units.
- **Watchdog semantics:** Only an increase in `completed` or a phase change resets the stall timer; logs or repeated counts do not. Expiry emits `stalled` once while leaving the process running; a subsequent advance emits `resumed`. Repeated identical `ready`/`blocked` reports deduplicate, and superseded undelivered notices are withdrawn automatically.

## Future scope (deferred)

Kept out of the core runtime unless concrete workflows require them:

- Interactive adapter replies (`needs_input` / `exec_reply`) bound to a single request ID.
- Process-independent durable workers that survive CLI exit.

## Verification

Covered by [command_runner.test.ts](../packages/harness/test/command_runner.test.ts), [exec_command_approval.test.ts](../packages/harness/test/exec_command_approval.test.ts), [command_jobs.test.ts](../packages/harness/test/command_jobs.test.ts), and [exec_jobs_cli.test.ts](../packages/tui/test/exec_jobs_cli.test.ts).
