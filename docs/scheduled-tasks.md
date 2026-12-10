# Scheduled tasks

A scheduled task sends a saved text prompt to the conversation that owns it. It runs in an open Native or Docker terminal session, with the current conversation context, model, and permissions. The terminal marks the prompt as scheduled and saves it with the response in the conversation journal.

## Create and manage schedules

```text
/schedule add --every 30m -- Summarize the current workspace changes
/schedule add --weekly mon,tue,wed,thu,fri 09:00 --tz Asia/Shanghai -- Summarize today's progress
/schedule list
/schedule show <id>
/schedule edit <id> --daily 09:00 --tz Asia/Shanghai -- Summarize open work
/schedule pause <id>
/schedule resume <id>
/schedule remove <id>
```

`--at <timestamp>` is a one-time trigger. Include `Z` or a UTC offset in the timestamp. Use `--every <duration>` for fixed intervals and `--daily`, `--weekly`, or `--monthly` with `--tz <zone>` for local calendar times. Monthly days can be listed as `1,15`. Dates that fall outside a month and local times skipped by a clock change are skipped. When a local time repeats, the first occurrence is used. Interval runs stay on the same time grid regardless of how long each run takes.

You can also ask Axiom in conversation to create a schedule. The agent uses `propose_schedule`. With `--permission bypass-permissions`, the host automatically approves valid proposals, including in a headless Bridge session with scheduling enabled. Other permissions show the target session, full prompt, trigger and first-run time for review. For intervals, the displayed first time is an estimate since the interval starts when the schedule is saved. Press `y` to save or `n` to decline. Scheduled turns run under the session's current permissions and cannot propose additional schedules.

## When a task runs

A due task waits for the active Agent run and already queued user messages to finish. Each schedule holds its latest pending occurrence. An active scheduled turn finishes as its own run before queued user messages are sent. Use Esc or Ctrl+C to stop an active run. Pause, edit, or remove clears the affected pending occurrence.

When you close or leave a conversation, its scheduling stops. Open that conversation again with `--resume` to rearm future occurrences. Closed-session occurrences are skipped, including an expired one-time schedule. A completed rewind clears pending occurrences and preserves the saved definitions and recent outcomes.

The host stores schedules privately under `~/.axiom/schedules/`. Docker uses the host's authenticated terminal channel and requires a rebuilt image with `npm run docker:build`. The scheduler records a start before submitting its prompt. If execution is interrupted by a crash, the schedule records that outcome on reopen and advances to the next valid time.
