import assert from "node:assert/strict";
import test from "node:test";
import { ToolRegistry, type ToolResult } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import { deferred } from "./helpers.ts";
import {
  CommandJobs,
  createCommandJobTools,
} from "../src/tools/command/command_jobs.ts";
import type {
  CommandEvent,
  CommandHandle,
} from "../src/tools/command/command_runner.ts";

const success: ToolResult = {
  content: "private command output",
  meta: { exitCode: 0, elapsedMs: 12 },
};
const timeout: ToolResult = {
  content: "command timed out",
  isError: true,
  meta: { timedOut: true, exitCode: null },
};

function fakeCommand() {
  const started = deferred<boolean>();
  const completion = deferred<ToolResult>();
  let emitted: ((event: CommandEvent) => void) | undefined;
  let ownedSignal: AbortSignal | undefined;
  let launches = 0;
  let aborts = 0;
  let exited = false;
  return {
    started,
    completion,
    get signal() {
      return ownedSignal;
    },
    get launches() {
      return launches;
    },
    get aborts() {
      return aborts;
    },
    async start(
      emit: (event: CommandEvent) => void,
      signal: AbortSignal,
    ): Promise<CommandHandle> {
      launches++;
      emitted = emit;
      ownedSignal = signal;
      signal.addEventListener("abort", () => aborts++);
      return {
        started: started.promise,
        finished: completion.promise.then((result) => () => result),
        completion: completion.promise,
        get exited() {
          return exited;
        },
      };
    },
    output(text: string, stream: "stdout" | "stderr" = "stdout") {
      emitted!({ type: "output", stream, text });
    },
    sample(
      snapshot: Extract<
        CommandEvent,
        { type: "progress_snapshot" }
      >["snapshot"],
    ) {
      emitted!({
        type: "progress_snapshot",
        snapshot,
        observedAt: performance.now(),
      });
    },
    deadline() {
      emitted!({ type: "deadline_exceeded" });
    },
    exit(exitCode: number | null = 0, signal: NodeJS.Signals | null = null) {
      exited = true;
      emitted!({ type: "exited", exitCode, signal });
    },
    finish(result = success) {
      if (!exited) this.exit();
      completion.resolve(result);
    },
  };
}

function parse(result: ToolResult) {
  assert.equal(typeof result.content, "string");
  return JSON.parse(result.content as string);
}

function notice(jobs: CommandJobs) {
  const current = jobs.nextNotice();
  assert.ok(current);
  const prefix = "[internal] Command job ";
  assert.ok(current.content.startsWith(prefix));
  return {
    ...current,
    event: JSON.parse(current.content.slice(prefix.length)),
  };
}

function checkpoint(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function managed(
  jobs: CommandJobs,
  cmd = fakeCommand(),
  callId?: string,
) {
  const launching = jobs.launch({
    mode: "managed",
    yieldMs: 0,
    start: cmd.start,
    callId,
  });
  cmd.started.resolve(true);
  return { ...parse(await launching), cmd };
}

function tools(jobs: CommandJobs) {
  const registry = new ToolRegistry().withTools(createCommandJobTools(jobs));
  return async (
    name: string,
    args: Record<string, unknown>,
    signals: { signal?: AbortSignal; interruptSignal?: AbortSignal } = {},
  ) => {
    const { result } = await registry.execute(name, JSON.stringify(args), {
      turn: 1,
      connectedDirs: [],
      tempDir: "",
      ...signals,
    });
    return result;
  };
}

test("auto returns the original result before or at the yield boundary, including launch failures", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const elapsed of [2, 5]) {
    const jobs = new CommandJobs();
    const cmd = fakeCommand();
    const callId = `at-${elapsed}`;
    setTimeout(() => cmd.finish(), elapsed);
    const launch = jobs.launch({
      mode: "auto",
      yieldMs: 5,
      start: cmd.start,
      callId,
    });
    cmd.started.resolve(true);
    await checkpoint();
    t.mock.timers.tick(elapsed);
    assert.strictEqual(await launch, success);
    assert.strictEqual(
      await jobs.launch({
        mode: "managed",
        yieldMs: 0,
        start: cmd.start,
        callId,
      }),
      success,
    );
    assert.equal(cmd.launches, 1);
    assert.equal(jobs.activeCount, 0);
    assert.equal(jobs.nextNotice(), undefined);
  }

  const jobs = new CommandJobs();
  const controller = new AbortController();
  controller.abort("already stopped");
  const failure = { content: "runner refused to launch", isError: true };
  for (const mode of ["auto", "managed"] as const) {
    const result = await jobs.launch({
      mode,
      yieldMs: 5,
      signal: controller.signal,
      async start(_emit, signal) {
        assert.equal(signal.reason, "already stopped");
        return {
          started: Promise.resolve(false),
          finished: Promise.resolve(() => failure),
          completion: Promise.resolve(failure),
          exited: false,
        };
      },
    });
    assert.strictEqual(result, failure);
    assert.equal(jobs.nextNotice(), undefined);
  }
});

test("auto waits for finalization when deadline, exit, or cancellation precedes the boundary", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const cause of ["deadline", "exit", "abort"] as const) {
    const jobs = new CommandJobs();
    const cmd = fakeCommand();
    const controller = new AbortController();
    let returned = false;
    const launch = jobs
      .launch({
        mode: "auto",
        yieldMs: 5,
        start: cmd.start,
        signal: controller.signal,
      })
      .then((result) => {
        returned = true;
        return result;
      });
    cmd.started.resolve(true);
    await checkpoint();
    if (cause === "deadline") cmd.deadline();
    if (cause === "exit") cmd.exit();
    if (cause === "abort") {
      controller.abort("end turn");
      assert.equal(cmd.signal?.reason, "end turn");
    }
    t.mock.timers.tick(5);
    await checkpoint();
    assert.equal(returned, false);
    assert.equal(jobs.activeCount, 1);
    assert.equal(jobs.nextNotice(), undefined);
    const expected = cause === "deadline" ? timeout : success;
    cmd.finish(expected);
    assert.strictEqual(await launch, expected);
    assert.equal(jobs.nextNotice(), undefined);
  }
});

test("auto yields after confirmed spawn, reuses an in-flight call, and transfers cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const jobs = new CommandJobs();
  const cmd = fakeCommand();
  const controller = new AbortController();
  const options = {
    mode: "auto",
    yieldMs: 5,
    callId: "same-call",
    signal: controller.signal,
    start: cmd.start,
  } as const;
  let handedOff = false;
  const launch = jobs.launch(options).then((result) => {
    handedOff = true;
    return result;
  });
  const duplicate = jobs.launch(options);
  await checkpoint();
  t.mock.timers.tick(500);
  assert.equal(handedOff, false);
  cmd.started.resolve(true);
  await checkpoint();
  t.mock.timers.tick(4);
  await checkpoint();
  assert.equal(handedOff, false);
  t.mock.timers.tick(1);
  const result = await launch;
  assert.strictEqual(await duplicate, result);
  assert.equal(cmd.launches, 1);
  const { jobId, snapshot } = parse(result);
  assert.equal(snapshot.state, "running");
  assert.equal(snapshot.seq, 0);
  assert.equal(JSON.stringify(result).includes("exitCode"), false);
  controller.abort("end turn after handoff");
  assert.equal(cmd.signal?.aborted, false);

  cmd.deadline();
  assert.equal(notice(jobs).event.type, "deadline_exceeded");
  assert.equal(parse(jobs.status(jobId)).snapshot.state, "stopping");
  cmd.finish(timeout);
  await checkpoint();
  assert.equal(parse(jobs.status(jobId)).snapshot.result.meta.timedOut, true);
  assert.strictEqual(await jobs.launch(options), result);
  assert.equal(cmd.launches, 1);
});

test("managed launch includes exit and result immediately when completion arrives before handoff", async () => {
  const jobs = new CommandJobs();
  const cmd = fakeCommand();
  const launch = jobs.launch({
    mode: "managed",
    yieldMs: 300_000,
    start: cmd.start,
  });
  await checkpoint();
  cmd.finish();
  cmd.started.resolve(true);
  const result = await launch;
  const { jobId, snapshot } = parse(result);
  assert.equal(snapshot.state, "finished");
  assert.deepEqual(snapshot.exit, { exitCode: 0, signal: null });
  assert.deepEqual(snapshot.result.meta, success.meta);
  assert.deepEqual(
    parse(jobs.status(jobId)).snapshot.result.meta,
    success.meta,
  );
  assert.equal(notice(jobs).event.type, "finished");

  // Failed fast completion must surface non-zero exitCode and isError on initial handoff too.
  const failingCmd = fakeCommand();
  const failingLaunch = jobs.launch({
    mode: "managed",
    yieldMs: 300_000,
    start: failingCmd.start,
  });
  await checkpoint();
  failingCmd.exit(2);
  failingCmd.finish({
    content: "boom",
    isError: true,
    meta: { exitCode: 2 },
  });
  failingCmd.started.resolve(true);
  const failingResult = parse(await failingLaunch);
  assert.equal(failingResult.snapshot.state, "finished");
  assert.deepEqual(failingResult.snapshot.exit, { exitCode: 2, signal: null });
  assert.equal(failingResult.snapshot.result.isError, true);
  assert.equal(failingResult.snapshot.result.content, "boom");
});

test("exec_wait separates input interruption, run abort, and wait timeouts from job cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const jobs = new CommandJobs();
  const { jobId, cmd } = await managed(jobs);
  const execute = tools(jobs);
  let returned = false;
  const wait = execute("exec_wait", { job_id: jobId }).then((result) => {
    returned = true;
    return result;
  });
  t.mock.timers.tick(9_999);
  await checkpoint();
  assert.equal(returned, false);
  assert.equal(jobs.activeCount, 1);
  t.mock.timers.tick(1);
  assert.equal(parse(await wait).reason, "timeout");
  assert.equal(
    parse(await execute("exec_wait", { job_id: jobId, wait_ms: 0 })).reason,
    "timeout",
  );
  assert.equal(
    (
      await execute("exec_wait", {
        job_id: jobId,
        wait_ms: toolDefaults.commandJobs.maxWaitMs + 1,
      })
    ).isError,
    true,
  );

  const input = new AbortController();
  const interrupted = execute(
    "exec_wait",
    { job_id: jobId },
    { interruptSignal: input.signal },
  );
  input.abort();
  assert.equal(parse(await interrupted).reason, "interrupted");
  const run = new AbortController();
  const aborted = execute(
    "exec_wait",
    { job_id: jobId },
    { signal: run.signal },
  );
  run.abort(new Error("stopped run"));
  const stoppedWait = await aborted;
  assert.equal(stoppedWait.isError, true);
  assert.match(String(stoppedWait.content), /stopped run/);
  assert.equal(cmd.signal?.aborted, false);

  const cancellation = parse(await execute("exec_cancel", { job_id: jobId }));
  assert.equal(cancellation.snapshot.state, "stopping");
  assert.equal(cancellation.snapshot.cancelRequested, true);
  assert.equal(cmd.aborts, 1);
  await execute("exec_cancel", { job_id: jobId });
  assert.equal(cmd.aborts, 1);
  cmd.exit(7);
  assert.equal(parse(jobs.status(jobId)).snapshot.state, "stopping");
  cmd.finish({
    content: "actual result",
    isError: true,
    meta: { exitCode: 7, aborted: true },
  });
  const ended = parse(await execute("exec_wait", { job_id: jobId }));
  assert.equal(ended.snapshot.exit.exitCode, 7);
  assert.equal(ended.snapshot.result.meta.exitCode, 7);
  assert.equal(
    parse(
      await execute("exec_wait", { job_id: jobId, after_seq: ended.nextSeq }),
    ).reason,
    "terminal",
  );
});

test("notices and wait replay are independently acknowledged, and contain only supervisor data", async () => {
  const jobs = new CommandJobs();
  const { jobId, cmd } = await managed(jobs);
  const execute = tools(jobs);
  let updates = 0;
  const unsubscribe = jobs.subscribe(() => updates++);
  cmd.output("private live output");
  assert.equal(updates, 0);
  assert.equal(jobs.nextNotice(), undefined);
  const wait = execute("exec_wait", { job_id: jobId });
  await checkpoint();
  cmd.deadline();
  cmd.deadline();
  const deadline = await wait;
  assert.equal(parse(deadline).reason, "events");
  assert.equal(parse(deadline).events[0].seq, 1);
  assert.equal(updates, 1);
  const peeked = notice(jobs);
  assert.equal(notice(jobs).content, peeked.content);
  cmd.finish();
  await checkpoint();

  jobs.acknowledgeResult({ content: deadline.content });
  assert.equal(notice(jobs).event.seq, 1);
  jobs.acknowledgeResult(deadline);
  peeked.acknowledge();
  const terminal = notice(jobs);
  assert.equal(terminal.event.seq, 2);
  assert.equal(terminal.event.type, "finished");
  assert.equal(terminal.event.payload.isError, false);
  assert.doesNotMatch(terminal.content, /private/);
  const replay = parse(
    await execute("exec_wait", { job_id: jobId, wait_ms: 0 }),
  );
  assert.deepEqual(
    replay.events.map((event: { seq: number }) => event.seq),
    [1, 2],
  );
  assert.equal(replay.snapshot.result.content, success.content);
  terminal.acknowledge();
  terminal.acknowledge();
  assert.equal(jobs.nextNotice(), undefined);
  assert.equal(updates, 4);
  unsubscribe();
});

test("output tails are byte-bounded, throttled for the TUI, and valid through registry JSON limits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const jobs = new CommandJobs();
  const { jobId, cmd } = await managed(jobs);
  const execute = tools(jobs);
  let activityUpdates = 0;
  const unsubscribe = jobs.subscribeActivity(() => activityUpdates++);
  cmd.output("🦊".repeat(1024) + "a");
  const output = parse(jobs.status(jobId)).snapshot.output.stdout;
  assert.doesNotMatch(output.text, /�/);
  assert.ok(Buffer.byteLength(output.text) <= 1024);
  assert.equal(
    output.receivedBytes - output.omittedBytes,
    Buffer.byteLength(output.text),
  );
  cmd.output("\0".repeat(20_000));
  cmd.output("\0".repeat(19_997) + "end", "stderr");
  assert.equal(jobs.activity()?.jobId, jobId);
  assert.match(jobs.activity()!.outputTail, /end$/);
  assert.equal(activityUpdates, 0);
  t.mock.timers.tick(250);
  assert.equal(activityUpdates, 1);
  assert.equal(jobs.nextNotice(), undefined);
  cmd.deadline();
  cmd.finish({
    content: "head\0".repeat(10_000) + "tail",
    meta: { exitCode: 0, sample: "\0".repeat(500) },
  });
  await checkpoint();

  const waited = await execute("exec_wait", { job_id: jobId });
  assert.ok(
    String(waited.content).length <= toolDefaults.registry.maxOutputChars,
  );
  assert.equal(waited.truncated, true);
  const { snapshot } = parse(waited);
  assert.ok(snapshot.outputIdleMs >= 0);
  assert.equal(snapshot.result.meta.sample.length, 500);
  assert.match(snapshot.result.content, /^head.*tail$/s);
  assert.equal(jobs.activity(), undefined);
  unsubscribe();
});

test("bounded active and completed records preserve cursor gaps and reject replays after eviction", async () => {
  const jobs = new CommandJobs();
  const live = await Promise.all(
    Array.from({ length: 8 }, () => managed(jobs)),
  );
  const excess = fakeCommand();
  assert.equal(
    (await jobs.launch({ mode: "auto", yieldMs: 0, start: excess.start }))
      .isError,
    true,
  );
  assert.equal(excess.launches, 0);
  assert.equal(jobs.activeCount, 8);
  for (const { cmd } of live) cmd.finish();
  await checkpoint();
  assert.equal(jobs.activeCount, 0);

  const first = await managed(jobs, fakeCommand(), "first-completed");
  first.cmd.deadline();
  first.cmd.finish();
  await checkpoint();
  for (let i = 0; i < 31; i++) {
    const { cmd } = await managed(jobs);
    cmd.finish();
    await checkpoint();
  }
  const gap = parse(await jobs.wait(first.jobId, 0, 0, {}));
  assert.equal(gap.reason, "gap");
  assert.equal(gap.gap, true);
  assert.equal(gap.nextSeq, 2);
  assert.deepEqual(
    gap.events.map((event: { seq: number }) => event.seq),
    [2],
  );
  assert.equal(gap.snapshot.result.content, success.content);

  const newest = await managed(jobs);
  newest.cmd.finish();
  await checkpoint();
  assert.equal(parse(jobs.status(first.jobId)).reason, "unavailable");
  const replay = await jobs.launch({
    mode: "managed",
    yieldMs: 0,
    callId: "first-completed",
    start: excess.start,
  });
  assert.equal(parse(replay).state, "unknown");
  assert.equal(excess.launches, 0);
  assert.equal(parse(new CommandJobs().cancel(newest.jobId)).state, "unknown");
});

test("progress advances, phase changes, and pauses take precedence at the expiry boundary", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const jobs = new CommandJobs();
  const cmd = fakeCommand();
  const launch = jobs.launch({ mode: "managed", yieldMs: 0, start: cmd.start });
  await checkpoint();
  cmd.sample({ phase: "build", completed: 3, stallAfterMs: 100 });
  now = 1100;
  cmd.sample({ phase: "build", completed: 3, stallAfterMs: 1 });
  assert.equal(jobs.nextNotice(), undefined);
  cmd.started.resolve(true);
  const { jobId, snapshot } = parse(await launch);
  assert.equal(snapshot.seq, 0);
  assert.deepEqual(snapshot.progress, {
    phase: "build",
    completed: 3,
    stallAfterMs: 100,
    sinceAdvanceMs: 100,
    stalled: false,
  });

  cmd.sample({ phase: "build", completed: 4, stallAfterMs: 1 });
  now = 1150;
  cmd.sample({ phase: "build", completed: 4, stallAfterMs: 1 });
  now = 1199;
  cmd.sample({ phase: "build", completed: 2, stallAfterMs: 1 });
  now = 1200;
  cmd.output("still printing");
  const pendingWait = jobs.wait(jobId, 0, 100, {});
  assert.equal(jobs.nextNotice(), undefined);
  assert.equal(parse(jobs.status(jobId)).snapshot.progress.sinceAdvanceMs, 100);
  cmd.sample({ phase: "build", completed: 3, stallAfterMs: 500 });
  const stalled = await pendingWait;
  const first = parse(stalled);
  assert.equal(first.reason, "events");
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].type, "stalled");
  assert.deepEqual(first.events[0].payload, {
    phase: "build",
    completed: 4,
    stallAfterMs: 100,
    sinceAdvanceMs: 100,
    stalled: true,
  });
  assert.deepEqual(first.snapshot.progress, first.events[0].payload);
  const firstNotice = notice(jobs);
  assert.deepEqual(firstNotice.event, first.events[0]);
  assert.equal(cmd.signal?.aborted, false);
  assert.equal(first.snapshot.state, "running");

  now = 1201;
  cmd.sample({ phase: "build", completed: 3, stallAfterMs: 500 });
  cmd.sample({ phase: "build", completed: 4, stallAfterMs: 500 });
  assert.equal(parse(jobs.status(jobId)).snapshot.seq, first.nextSeq);
  assert.equal(notice(jobs).content, firstNotice.content);
  jobs.acknowledgeResult(stalled);
  firstNotice.acknowledge();
  assert.equal(jobs.nextNotice(), undefined);

  const recovering = jobs.wait(jobId, first.nextSeq, 100, {});
  now = 1203;
  cmd.sample({ phase: "build", completed: 5, stallAfterMs: 1 });
  const recovery = parse(await recovering);
  assert.equal(recovery.events[0].type, "resumed");
  assert.deepEqual(recovery.events[0].payload, {
    phase: "build",
    completed: 5,
    stallAfterMs: 100,
    sinceAdvanceMs: 0,
    stalled: false,
  });
  assert.deepEqual(recovery.snapshot.progress, recovery.events[0].payload);
  assert.equal(jobs.nextNotice(), undefined);

  now = 1303;
  cmd.sample({ phase: "test", completed: 0, stallAfterMs: 30 });
  assert.equal(parse(jobs.status(jobId)).snapshot.seq, recovery.nextSeq);
  now = 1333;
  cmd.sample({ phase: "test", completed: 0, stallAfterMs: 30 });
  assert.equal(notice(jobs).event.payload.phase, "test");
  now = 1334;
  cmd.sample({ phase: "verify", completed: 0, stallAfterMs: 20 });
  assert.equal(jobs.nextNotice(), undefined);
  const phaseReplay = parse(await jobs.wait(jobId, recovery.nextSeq, 0, {}));
  assert.deepEqual(
    phaseReplay.events.map((event: { type: string }) => event.type),
    ["stalled", "resumed"],
  );
  assert.deepEqual(phaseReplay.snapshot.progress, {
    phase: "verify",
    completed: 0,
    stallAfterMs: 20,
    sinceAdvanceMs: 0,
    stalled: false,
  });
  now = 1354;
  cmd.sample({ phase: "verify", completed: 0, stallAfterMs: 20 });
  assert.equal(notice(jobs).event.payload.phase, "verify");
  cmd.sample({ watch: false });
  assert.equal(jobs.nextNotice(), undefined);
  now = 4000;
  const paused = parse(await jobs.wait(jobId, phaseReplay.nextSeq, 0, {}));
  assert.equal(paused.snapshot.progress, undefined);
  assert.deepEqual(
    paused.events.map((event: { type: string }) => event.type),
    ["stalled"],
  );
  cmd.sample({ phase: "verify", completed: 0, stallAfterMs: 5 });
  assert.equal(parse(jobs.status(jobId)).snapshot.progress.stallAfterMs, 5);
  now = 4005;
  cmd.sample({ watch: false });
  assert.equal(parse(jobs.status(jobId)).snapshot.seq, paused.nextSeq);
  assert.equal(jobs.nextNotice(), undefined);
  cmd.sample({ phase: "verify", completed: 0, stallAfterMs: 5 });
  now = 4010;
  cmd.sample({ phase: "verify", completed: 0, stallAfterMs: 5 });
  assert.equal(notice(jobs).event.type, "stalled");
  assert.equal(notice(jobs).event.seq, paused.nextSeq + 1);
  assert.equal(cmd.signal?.aborted, false);
  cmd.finish();
  await checkpoint();
});

test("recovered and terminal commands withdraw only the automatic stall notice", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const jobs = new CommandJobs();
  const { cmd, jobId } = await managed(jobs);
  const sample = { phase: "work", completed: 0, stallAfterMs: 100 };
  cmd.sample(sample);
  now += 100;
  cmd.sample(sample);
  assert.equal(notice(jobs).event.type, "stalled");

  now++;
  const advance = { ...sample, completed: 1 };
  cmd.sample(advance);
  assert.equal(jobs.nextNotice(), undefined);
  const recovered = parse(await jobs.wait(jobId, 0, 0, {}));
  assert.deepEqual(
    recovered.events.map((event: { type: string }) => event.type),
    ["stalled", "resumed"],
  );

  now += 100;
  cmd.sample(advance);
  assert.equal(notice(jobs).event.type, "stalled");
  cmd.exit(0);
  assert.equal(jobs.nextNotice(), undefined);
  cmd.finish();
  await checkpoint();
  assert.equal(notice(jobs).event.type, "finished");
  const finished = parse(await jobs.wait(jobId, recovered.nextSeq, 0, {}));
  assert.deepEqual(
    finished.events.map((event: { type: string }) => event.type),
    ["stalled", "finished"],
  );
});

test("ready and blocked use the same wait and notice stream as the watchdog", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const jobs = new CommandJobs();
  const { cmd, jobId } = await managed(jobs);
  const blocked = {
    state: "blocked",
    reason: "Waiting for cache lock",
  } as const;
  const ready = {
    state: "ready",
    condition: "Service health check passed",
  } as const;
  const sample = { phase: "startup", completed: 0, stallAfterMs: 100 };

  cmd.sample(sample);
  now += 100;
  cmd.sample(sample);
  assert.equal(notice(jobs).event.type, "stalled");
  const waitingForBlock = jobs.wait(jobId, 1, 1000, {});
  cmd.sample(blocked);
  now += 1000;
  cmd.sample(blocked);
  const waitResult = await waitingForBlock;
  const blockedEvent = notice(jobs).event;
  assert.deepEqual(parse(waitResult).events, [blockedEvent]);
  assert.equal(blockedEvent.type, "blocked");
  assert.equal(blockedEvent.source, "adapter");
  assert.deepEqual(blockedEvent.payload, { reason: blocked.reason });
  assert.deepEqual(parse(waitResult).snapshot.reportedState, blocked);
  assert.equal(parse(waitResult).snapshot.progress, undefined);
  jobs.acknowledgeResult(waitResult);
  assert.equal(jobs.nextNotice(), undefined);

  cmd.sample({ ...blocked, reason: "Waiting for configuration" });
  assert.equal(notice(jobs).event.type, "blocked");
  cmd.sample(ready);
  cmd.sample(ready);
  const readyNotice = notice(jobs);
  assert.equal(readyNotice.event.type, "ready");
  assert.equal(readyNotice.event.source, "adapter");
  assert.deepEqual(readyNotice.event.payload, { condition: ready.condition });
  const status = parse(jobs.status(jobId)).snapshot;
  assert.equal(status.state, "running");
  assert.equal(status.seq, 4);
  assert.deepEqual(status.reportedState, ready);
  assert.equal(cmd.signal?.aborted, false);

  cmd.sample({ watch: false });
  assert.equal(jobs.nextNotice(), undefined);
  assert.equal(parse(jobs.status(jobId)).snapshot.reportedState, undefined);
  cmd.sample(ready);
  assert.equal(notice(jobs).event.seq, readyNotice.event.seq + 1);
  cmd.sample(sample);
  assert.equal(jobs.nextNotice(), undefined);
  assert.equal(parse(jobs.status(jobId)).snapshot.reportedState, undefined);
  now += 99;
  cmd.sample(sample);
  assert.equal(jobs.nextNotice(), undefined);
  now++;
  cmd.sample(sample);
  assert.equal(notice(jobs).event.type, "stalled");

  cmd.sample(blocked);
  cmd.exit();
  assert.equal(jobs.nextNotice(), undefined);
  assert.equal(parse(jobs.status(jobId)).snapshot.reportedState, undefined);
  cmd.sample(ready);
  cmd.finish();
  await checkpoint();
  assert.equal(notice(jobs).event.type, "finished");
  const replay = parse(await jobs.wait(jobId, 0, 0, {}));
  assert.deepEqual(
    replay.events.map((event: { type: string }) => event.type),
    [
      "stalled",
      "blocked",
      "blocked",
      "ready",
      "ready",
      "stalled",
      "blocked",
      "finished",
    ],
  );
});

test("an early command report is delivered only after a live managed handoff", async () => {
  const jobs = new CommandJobs();
  const cmd = fakeCommand();
  const launch = jobs.launch({ mode: "managed", yieldMs: 0, start: cmd.start });
  await checkpoint();
  cmd.sample({ state: "blocked", reason: "Setup in progress" });
  const ready = { state: "ready", condition: "Setup complete" } as const;
  cmd.sample(ready);
  assert.equal(jobs.nextNotice(), undefined);
  cmd.started.resolve(true);
  const { jobId, snapshot } = parse(await launch);
  assert.deepEqual(snapshot.reportedState, ready);
  const event = notice(jobs).event;
  assert.equal(event.jobId, jobId);
  assert.equal(event.type, "ready");
  assert.equal(event.seq, 1);

  const stopping = parse(jobs.cancel(jobId)).snapshot;
  assert.equal(stopping.state, "stopping");
  assert.equal(stopping.reportedState, undefined);
  assert.equal(jobs.nextNotice(), undefined);
  cmd.finish();
  await checkpoint();
  assert.equal(jobs.nextNotice(), undefined);
  const ended = parse(await jobs.wait(jobId, event.seq, 0, {}));
  assert.deepEqual(
    ended.events.map((entry: { type: string }) => entry.type),
    ["finished"],
  );
});

test("a job stopped by exec_cancel sends no notice unless its outcome is unknown", async () => {
  const jobs = new CommandJobs();
  const execute = tools(jobs);
  const stopped = await managed(jobs);
  const lost = await managed(jobs);
  const exited = await managed(jobs);
  for (const { jobId } of [stopped, lost])
    assert.equal(
      parse(await execute("exec_cancel", { job_id: jobId })).snapshot
        .cancelRequested,
      true,
    );
  stopped.cmd.deadline();
  stopped.cmd.finish({ content: "stopped", isError: true });
  await checkpoint();
  assert.equal(jobs.nextNotice(), undefined);
  const replay = parse(
    await execute("exec_wait", { job_id: stopped.jobId, wait_ms: 0 }),
  );
  assert.deepEqual(
    replay.events.map((entry: { type: string }) => entry.type),
    ["deadline_exceeded", "finished"],
  );
  assert.equal(replay.snapshot.result.content, "stopped");

  lost.cmd.completion.reject(new Error("connection lost"));
  await checkpoint();
  const unknown = notice(jobs);
  assert.equal(unknown.event.jobId, lost.jobId);
  assert.equal(unknown.event.payload.state, "unknown");
  assert.equal(unknown.event.payload.cancelRequested, true);
  unknown.acknowledge();

  // A job that ended before the cancel request still reports its own completion.
  exited.cmd.finish();
  await checkpoint();
  await execute("exec_cancel", { job_id: exited.jobId });
  assert.equal(notice(jobs).event.jobId, exited.jobId);
});

test("stdout, foreground launches, and stopped jobs produce no progress events", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const jobs = new CommandJobs();
  const sample = { phase: "work", completed: 0, stallAfterMs: 100 };
  const outputOnly = await managed(jobs);
  outputOnly.cmd.output(JSON.stringify(sample));
  outputOnly.cmd.output('{"state":"ready","condition":"healthy"}');
  now += 100;
  const idle = parse(await jobs.wait(outputOnly.jobId, 0, 0, {}));
  assert.equal(idle.snapshot.outputIdleMs, 100);
  assert.equal(idle.snapshot.progress, undefined);
  assert.equal(idle.snapshot.reportedState, undefined);
  assert.deepEqual(idle.events, []);
  outputOnly.cmd.finish();
  await checkpoint();
  notice(jobs).acknowledge();

  const foreground = fakeCommand();
  const launch = jobs.launch({
    mode: "auto",
    yieldMs: 10_000,
    start: foreground.start,
  });
  foreground.started.resolve(true);
  await checkpoint();
  foreground.sample(sample);
  now += 100;
  foreground.sample(sample);
  foreground.sample({ state: "blocked", reason: "Waiting for a lock" });
  foreground.finish();
  assert.strictEqual(await launch, success);
  assert.equal(jobs.nextNotice(), undefined);

  for (const cause of ["cancel", "deadline", "exit", "stopAll"] as const) {
    const { jobId, cmd } = await managed(jobs);
    cmd.sample(sample);
    now += 100;
    let stopping: Promise<void> | undefined;
    if (cause === "cancel") jobs.cancel(jobId);
    if (cause === "deadline") cmd.deadline();
    if (cause === "exit") cmd.exit();
    if (cause === "stopAll") stopping = jobs.stopAll();
    cmd.sample(sample);
    cmd.sample({ state: "ready", condition: "healthy" });
    const waiting = parse(await jobs.wait(jobId, 0, 0, {}));
    assert.equal(waiting.snapshot.state, "stopping", cause);
    assert.equal(waiting.snapshot.progress, undefined, cause);
    assert.equal(waiting.snapshot.reportedState, undefined, cause);
    assert.deepEqual(
      waiting.events.map((event: { type: string }) => event.type),
      cause === "deadline" ? ["deadline_exceeded"] : [],
      cause,
    );
    cmd.finish();
    await stopping;
    await checkpoint();
    const ended = parse(await jobs.wait(jobId, waiting.nextSeq, 0, {}));
    assert.deepEqual(
      ended.events.map((event: { type: string }) => event.type),
      ["finished"],
      cause,
    );
  }
  assert.equal(jobs.nextNotice(), undefined);
});

test("progress replay pages preserve JSON, cursor gaps, and notice acknowledgements", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const jobs = new CommandJobs();
  const { jobId, cmd } = await managed(jobs);
  const execute = tools(jobs);
  const phase = "p".repeat(64);
  const sample = (completed: number) =>
    cmd.sample({ phase, completed, stallAfterMs: 5 });
  sample(0);
  for (let completed = 0; completed < 18; completed++) {
    now += 5;
    sample(completed);
    sample(completed + 1);
  }
  assert.equal(jobs.nextNotice(), undefined);
  cmd.output("\0".repeat(2048));
  cmd.output("\0".repeat(2048), "stderr");
  cmd.finish({ content: `head${"a".repeat(50_000)}tail` });
  await checkpoint();
  const finished = notice(jobs);
  assert.equal(finished.event.type, "finished");
  assert.equal(finished.event.seq, 37);

  let cursor = 0;
  const seen: number[] = [];
  while (cursor < 37) {
    const result = await execute("exec_wait", {
      job_id: jobId,
      after_seq: cursor,
      wait_ms: 0,
    });
    const reply = parse(result);
    assert.ok(
      String(result.content).length <= toolDefaults.registry.maxOutputChars,
    );
    assert.ok(reply.nextSeq > cursor);
    assert.equal(reply.nextSeq, reply.events.at(-1).seq);
    assert.equal(reply.snapshot.seq, 37);
    assert.match(reply.snapshot.result.content, /^head.*tail$/s);
    const eventSeqs = reply.events.map((event: { seq: number }) => event.seq);
    assert.deepEqual(result.meta?.commandJobWait, { jobId, eventSeqs });
    if (cursor === 0) {
      assert.equal(reply.reason, "gap");
      assert.equal(reply.gap, true);
      assert.ok(reply.nextSeq < finished.event.seq);
    } else {
      assert.equal(reply.reason, "events");
      assert.equal(reply.gap, undefined);
    }
    seen.push(...eventSeqs);
    cursor = reply.nextSeq;
    jobs.acknowledgeResult(result);
    if (cursor < finished.event.seq)
      assert.equal(notice(jobs).content, finished.content);
  }
  assert.deepEqual(
    seen,
    Array.from({ length: 32 }, (_, index) => index + 6),
  );
  assert.equal(jobs.nextNotice(), undefined);
});

test("loss of finalization is actionable and does not expose backend errors", async () => {
  const jobs = new CommandJobs();
  const { jobId, cmd } = await managed(jobs);
  const wait = jobs.wait(jobId, 0, 10_000, {});
  cmd.completion.reject(new Error("private transport diagnostic"));
  const result = await wait;
  assert.equal(parse(result).snapshot.state, "unknown");
  const pending = notice(jobs);
  assert.equal(pending.event.payload.state, "unknown");
  assert.doesNotMatch(pending.content, /private/);
  jobs.acknowledgeResult(result);
  assert.equal(jobs.nextNotice(), undefined);
});

test("stopAll suppresses a completion that raced ahead of the handoff", async () => {
  const jobs = new CommandJobs();
  const cmd = fakeCommand();
  const launch = jobs.launch({ mode: "managed", yieldMs: 0, start: cmd.start });
  await checkpoint();
  cmd.finish();
  await checkpoint();
  assert.equal(jobs.activeCount, 1);
  const stopping = jobs.stopAll();
  cmd.started.resolve(true);
  const { jobId } = parse(await launch);
  await stopping;
  assert.equal(parse(jobs.status(jobId)).snapshot.state, "finished");
  assert.equal(jobs.activeCount, 0);
  assert.equal(jobs.nextNotice(), undefined);
});

test("stopAll waits for finalization, suppresses notices, and keeps the manager reusable", async () => {
  const jobs = new CommandJobs();
  const ended = await managed(jobs);
  ended.cmd.finish();
  await checkpoint();
  assert.equal(notice(jobs).event.type, "finished");
  const running = await managed(jobs);
  const lost = await managed(jobs);
  const pending = fakeCommand();
  const launch = jobs.launch({
    mode: "auto",
    yieldMs: 50,
    start: pending.start,
  });
  await checkpoint();
  let stopped = false;
  const stopping = jobs.stopAll().then(() => {
    stopped = true;
  });
  assert.equal(running.cmd.signal?.aborted, true);
  assert.equal(pending.signal?.aborted, true);
  await checkpoint();
  assert.equal(stopped, false);
  assert.equal(jobs.nextNotice(), undefined);
  running.cmd.deadline();
  running.cmd.finish();
  lost.cmd.completion.reject(new Error("connection lost"));
  pending.started.resolve(false);
  pending.completion.resolve({
    content: "cancelled before launch",
    isError: true,
  });
  await stopping;
  assert.equal((await launch).isError, true);
  assert.equal(jobs.activeCount, 0);
  assert.equal(jobs.nextNotice(), undefined);
  assert.equal(parse(jobs.status(lost.jobId)).snapshot.state, "unknown");
  const next = await managed(jobs);
  next.cmd.finish();
  await checkpoint();
  assert.equal(notice(jobs).event.jobId, next.jobId);
});
