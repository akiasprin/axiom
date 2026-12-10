import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  describeScheduleTrigger,
  SchedulePersistenceUncertainError,
  ScheduleScheduler,
  validateScheduleSpec,
  type ScheduleCalendarDays,
  type ScheduleSpec,
} from "../src/schedules/index.ts";

const sessionId = "20260101_000000_a1b2c3";
const otherSession = "20260101_000000_d4e5f6";
const base = Date.parse("2026-01-01T00:00:00Z");
const iso = (offset: number) => new Date(base + offset).toISOString();
const interval = (everyMs = 1_000, prompt = "Check in"): ScheduleSpec => ({
  prompt,
  trigger: { kind: "interval", everyMs },
});
const once = (offset: number): ScheduleSpec => ({
  prompt: "One reminder",
  trigger: { kind: "once", at: iso(offset) },
});
const calendar = (
  on: ScheduleCalendarDays,
  time = "09:00",
  timeZone = "America/New_York",
): ScheduleSpec => ({
  prompt: "Review",
  trigger: { kind: "calendar", time, timeZone, on },
});

function fixture(t: TestContext, start = base) {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-schedule-test-"));
  const directory = path.join(root, "schedules");
  const schedulers: ScheduleScheduler[] = [];
  let now = start;
  t.after(() => {
    for (const scheduler of schedulers) scheduler.close();
    rmSync(root, { force: true, recursive: true });
  });
  return {
    root,
    directory,
    file: path.join(directory, `${sessionId}.json`),
    open(
      options: Omit<
        NonNullable<ConstructorParameters<typeof ScheduleScheduler>[2]>,
        "now"
      > = {},
      id = sessionId,
    ) {
      const scheduler = new ScheduleScheduler(directory, id, {
        now: () => now,
        ...options,
      });
      schedulers.push(scheduler);
      return scheduler;
    },
    set(instant: number | string) {
      now = typeof instant === "string" ? Date.parse(instant) : base + instant;
    },
  };
}

test("normalizes schedule input and resolves a review without creating it", (t) => {
  const { open, set } = fixture(t);
  const scheduler = open();
  const spec = validateScheduleSpec({
    prompt: "  Check in\r\nwith the team  ",
    trigger: { kind: "once", at: "2026-01-01T01:30+01:00" },
  });
  assert.deepEqual(scheduler.review(spec), {
    kind: "schedule",
    sessionId,
    nextAt: "2026-01-01T00:30:00.000Z",
    rule: describeScheduleTrigger(spec.trigger),
    prompt: "Check in\nwith the team",
  });
  assert.deepEqual(scheduler.request({ kind: "list" }), { schedules: [] });
  const result = validateScheduleSpec(
    calendar({ kind: "weekly", days: [5, 0, 5, 1] }, "9:05", "UTC"),
  );
  assert.deepEqual(result.trigger, {
    kind: "calendar",
    time: "09:05",
    timeZone: "UTC",
    on: { kind: "weekly", days: [0, 1, 5] },
  });
  assert.match(
    describeScheduleTrigger(result.trigger),
    /Sun, Mon, Fri.*09:05.*UTC/u,
  );
  for (const invalid of [
    null,
    { ...once(1_000), prompt: "  " },
    { prompt: "x", trigger: { kind: "once", at: "2026-02-30T12:00:00Z" } },
    { prompt: "x", trigger: { kind: "once", at: "2026-02-01T12:00:00" } },
    interval(0),
    interval(1.5),
    interval(Infinity),
    calendar({ kind: "weekly", days: [7] }),
    calendar({ kind: "monthly", days: [] }),
    calendar({ kind: "monthly", days: [32] }),
    calendar({ kind: "daily" }, "24:00"),
    calendar({ kind: "daily" }, "10:00", "fake/Zone"),
  ])
    assert.throws(() => scheduler.review(invalid));
  assert.throws(() => scheduler.add(once(0)), /future/u);
  const estimate = scheduler.review(interval());
  assert.equal(estimate.firstRunEstimated, true);
  assert.equal(estimate.nextAt, iso(1_000));
  set(400);
  assert.equal(scheduler.add(interval()).nextAt, iso(1_400));
});

test("rejects controls that can change the displayed approval prompt", (t) => {
  const { open, set } = fixture(t);
  const scheduler = open();
  for (const control of [
    "\u0000",
    "\u001b[2J",
    "\u0085",
    "\r",
    "\t",
    "\u2028",
    "\u202e",
    "\u200b",
    "\u2066",
    "\ud800",
  ]) {
    const spec = { ...once(1_000), prompt: `Read${control}this` };
    assert.throws(() => scheduler.review(spec), /control characters/u);
    assert.throws(() => scheduler.add(spec), /control characters/u);
  }
  const spec = { ...once(1_000), prompt: "Read\r\nthis 👩‍💻" };
  const review = scheduler.review(spec);
  scheduler.add(spec);
  set(1_000);
  assert.equal(scheduler.request({ kind: "claim" }).run?.prompt, review.prompt);
});

test("claims once and coalesces a busy interval on its original cadence", (t) => {
  const { open, set } = fixture(t);
  const scheduler = open();
  const fixed = scheduler.add(interval());
  const oneTime = scheduler.add(once(1_200));
  assert.equal(fixed.nextAt, iso(1_000));
  set(1_000);
  const first = scheduler.request({ kind: "claim" }).run!;
  assert.equal(first.scheduleId, fixed.id);
  assert.equal(first.scheduledAt, iso(1_000));
  set(4_550);
  assert.equal(scheduler.request({ kind: "claim" }).run, undefined);
  assert.equal(
    scheduler.request({ kind: "show", id: fixed.id }).schedule?.pendingAt,
    iso(4_000),
  );
  scheduler.request({ kind: "finish", runId: first.id, status: "succeeded" });
  const second = scheduler.request({ kind: "claim" }).run!;
  assert.equal(second.scheduleId, oneTime.id);
  assert.equal(second.scheduledAt, iso(1_200));
  assert.equal(
    scheduler.request({ kind: "show", id: oneTime.id }).schedule?.state,
    "completed",
  );
  scheduler.request({
    kind: "finish",
    runId: second.id,
    status: "failed",
    reason: "Run failed",
  });
  const third = scheduler.request({ kind: "claim" }).run!;
  assert.equal(third.scheduledAt, iso(4_000));
  assert.equal(third.scheduleId, fixed.id);
  scheduler.request({ kind: "finish", runId: third.id, status: "cancelled" });
  const record = scheduler.request({ kind: "show", id: oneTime.id }).schedule
    ?.recentRuns[0];
  assert.equal(record?.status, "failed");
  assert.equal(record?.reason, "Run failed");
  assert.equal(
    scheduler.request({ kind: "show", id: fixed.id }).schedule?.nextAt,
    iso(5_000),
  );
  set(2_300);
  assert.equal(scheduler.request({ kind: "claim" }).run, undefined);
  assert.equal(
    scheduler.request({ kind: "show", id: fixed.id }).schedule?.nextAt,
    iso(5_000),
  );
  set(8_550);
  assert.equal(
    scheduler.request({ kind: "claim" }).run?.scheduledAt,
    iso(8_000),
  );
});

test("notifies when a timer first makes work pending and coalesces again at claim", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { open, set } = fixture(t);
  const observed: number[] = [];
  const scheduler = open({ onDue: () => observed.push(1) });
  scheduler.add(interval());
  set(1_000);
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.deepEqual(observed, [1]);
  set(4_200);
  t.mock.timers.tick(3_200);
  await Promise.resolve();
  assert.deepEqual(observed, [1]);
  const run = scheduler.request({ kind: "claim" }).run!;
  assert.equal(run.scheduledAt, iso(4_000));
  scheduler.request({ kind: "finish", runId: run.id, status: "succeeded" });
  set(5_000);
  t.mock.timers.tick(800);
  await Promise.resolve();
  assert.deepEqual(observed, [1, 1]);
  scheduler.close();
});

test("uses the first folded time and skips a missing daylight-saving time", (t) => {
  const { open, set } = fixture(t);
  const scheduler = open();
  set("2026-03-08T05:00:00Z");
  const spring = scheduler.add(calendar({ kind: "daily" }, "02:30"));
  assert.equal(spring.nextAt, "2026-03-09T06:30:00.000Z");
  set("2026-03-09T06:30:00Z");
  const springRun = scheduler.request({ kind: "claim" }).run!;
  assert.equal(springRun.scheduledAt, spring.nextAt);
  scheduler.request({
    kind: "finish",
    runId: springRun.id,
    status: "succeeded",
  });
  scheduler.request({ kind: "remove", id: spring.id });
  set("2026-11-01T04:00:00Z");
  const autumn = scheduler.add(calendar({ kind: "daily" }, "01:30"));
  assert.equal(autumn.nextAt, "2026-11-01T05:30:00.000Z");
  set("2026-11-01T06:30:00Z");
  assert.equal(
    scheduler.review(calendar({ kind: "daily" }, "01:30")).nextAt,
    "2026-11-02T06:30:00.000Z",
  );
  const autumnRun = scheduler.request({ kind: "claim" }).run!;
  assert.equal(autumnRun.scheduledAt, autumn.nextAt);
  scheduler.request({
    kind: "finish",
    runId: autumnRun.id,
    status: "succeeded",
  });
  assert.equal(scheduler.request({ kind: "claim" }).run, undefined);
  assert.equal(
    scheduler.request({ kind: "show", id: autumn.id }).schedule?.nextAt,
    "2026-11-02T06:30:00.000Z",
  );
});

test("coalesces the latest occurrence when a fold moves the local date backward", (t) => {
  const { open, set } = fixture(t, Date.parse("2009-10-29T00:00:00Z"));
  const scheduler = open();
  const schedule = scheduler.add(
    calendar({ kind: "daily" }, "00:00", "America/St_Johns"),
  );
  set("2009-11-01T02:45:00Z");
  const run = scheduler.request({ kind: "claim" }).run!;
  assert.equal(run.scheduleId, schedule.id);
  assert.equal(run.scheduledAt, "2009-11-01T02:30:00.000Z");
  scheduler.request({ kind: "finish", runId: run.id, status: "succeeded" });
  set("2009-11-01T03:30:00Z");
  assert.equal(scheduler.request({ kind: "claim" }).run, undefined);
});

test("weekly and monthly recurrences use local dates and skip months without a matching day", (t) => {
  const { open, set } = fixture(t);
  const scheduler = open();
  set("2026-01-31T16:00:00Z");
  const weekly = scheduler.add(
    calendar({ kind: "weekly", days: [0, 6] }, "00:30", "Asia/Tokyo"),
  );
  assert.equal(weekly.nextAt, "2026-02-06T15:30:00.000Z");
  const monthly = scheduler.add(calendar({ kind: "monthly", days: [31] }));
  assert.equal(monthly.nextAt, "2026-03-31T13:00:00.000Z");
  set("2026-05-31T14:00:00Z");
  assert.equal(
    scheduler.request({ kind: "show", id: monthly.id }).schedule?.pendingAt,
    "2026-05-31T13:00:00.000Z",
  );
  assert.equal(
    scheduler.request({ kind: "show", id: monthly.id }).schedule?.nextAt,
    "2026-07-31T13:00:00.000Z",
  );
  assert.equal(
    scheduler.request({ kind: "show", id: weekly.id }).schedule?.pendingAt,
    "2026-05-30T15:30:00.000Z",
  );
});

test("pause, resume, edit, remove, and clear preserve run and reservation boundaries", (t) => {
  const { open, set } = fixture(t);
  const scheduler = open();
  const { id } = scheduler.request({ kind: "add", spec: interval() }).schedule!;
  const reminder = scheduler.add(once(3_000));
  scheduler.request({ kind: "pause", id: reminder.id });
  set(1_100);
  assert.equal(
    scheduler.request({ kind: "pause", id }).schedule?.pendingAt,
    undefined,
  );
  set(4_200);
  assert.equal(
    scheduler.request({ kind: "resume", id: reminder.id }).schedule?.state,
    "missed",
  );
  assert.equal(
    scheduler.request({ kind: "resume", id }).schedule?.nextAt,
    iso(5_000),
  );
  assert.equal(
    scheduler.request({
      kind: "edit",
      id,
      spec: interval(1_000, "Edited prompt"),
    }).schedule?.nextAt,
    iso(5_000),
  );
  set(5_000);
  const claimed = scheduler.request({ kind: "claim" }).run!;
  assert.equal(claimed.prompt, "Edited prompt");
  scheduler.request({ kind: "remove", id });
  assert.throws(() => scheduler.request({ kind: "show", id }), /unknown/iu);
  const another = scheduler.add(interval());
  set(6_000);
  assert.equal(scheduler.request({ kind: "claim" }).run, undefined);
  scheduler.request({ kind: "finish", runId: claimed.id, status: "succeeded" });
  const active = scheduler.request({ kind: "claim" }).run!;
  assert.equal(active.scheduleId, another.id);
  const pendingOneTime = scheduler.add(once(6_500));
  set(7_500);
  assert.equal(
    scheduler.request({ kind: "show", id: another.id }).schedule?.pendingAt,
    iso(7_000),
  );
  scheduler.request({ kind: "clear" });
  scheduler.request({ kind: "finish", runId: active.id, status: "succeeded" });
  assert.equal(scheduler.request({ kind: "claim" }).run, undefined);
  assert.equal(
    scheduler.request({ kind: "show", id: pendingOneTime.id }).schedule?.state,
    "missed",
  );
  const kept = scheduler.request({ kind: "show", id: another.id }).schedule!;
  assert.equal(kept.nextAt, iso(8_000));
  assert.equal(kept.recentRuns[0]?.status, "succeeded");
});

test("reopen skips pending and offline occurrences while preserving the interval phase", async (t) => {
  const { open, set } = fixture(t);
  const first = open();
  const recurring = first.add(interval());
  const pending = first.add(once(1_200));
  const offline = first.add(once(2_000));
  const boundary = first.add(once(4_500));
  set(1_300);
  assert.equal(
    first.request({ kind: "show", id: pending.id }).schedule?.pendingAt,
    iso(1_200),
  );
  first.close();
  set(4_500);
  let due = 0;
  const second = open({ onDue: () => due++ });
  await Promise.resolve();
  assert.equal(due, 1);
  for (const { id } of [pending, offline]) {
    const missed = second.request({ kind: "show", id }).schedule!;
    assert.equal(missed.state, "missed");
    assert.equal(missed.pendingAt, undefined);
  }
  assert.equal(
    second.request({ kind: "show", id: recurring.id }).schedule?.nextAt,
    iso(5_000),
  );
  const onOpen = second.request({ kind: "claim" }).run!;
  assert.equal(onOpen.scheduleId, boundary.id);
  second.request({ kind: "finish", runId: onOpen.id, status: "succeeded" });
  set(5_900);
  assert.equal(second.request({ kind: "claim" }).run?.scheduledAt, iso(5_000));
});

test("persists a claim before reporting it and recovers a killed process without replay", (t) => {
  const { directory, file, open, set } = fixture(t);
  const moduleUrl = new URL("../src/schedules/index.ts", import.meta.url).href;
  const processResult = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `
    import { writeSync } from "node:fs";
    import { ScheduleScheduler } from ${JSON.stringify(moduleUrl)};
    let now = ${base};
    const scheduler = new ScheduleScheduler(${JSON.stringify(directory)}, ${JSON.stringify(sessionId)}, { now: () => now });
    scheduler.add({ prompt: "Claim", trigger: { kind: "interval", everyMs: 1000 } });
    now += 1000;
    const run = scheduler.request({ kind: "claim" }).run;
    writeSync(1, JSON.stringify(run));
    process.kill(process.pid, "SIGKILL");
  `,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.equal(processResult.signal, "SIGKILL", processResult.stderr);
  const interrupted = JSON.parse(processResult.stdout);
  assert.equal(
    JSON.parse(readFileSync(file, "utf8")).active.run.id,
    interrupted.id,
  );
  set(4_400);
  const recovered = open();
  const schedule = recovered.request({
    kind: "show",
    id: interrupted.scheduleId,
  }).schedule!;
  assert.equal(schedule.nextAt, iso(5_000));
  assert.equal(schedule.recentRuns[0].id, interrupted.id);
  assert.equal(schedule.recentRuns[0].status, "interrupted");
  assert.equal(recovered.request({ kind: "claim" }).run, undefined);
  recovered.close();
  assert.equal(
    open().request({ kind: "show", id: interrupted.scheduleId }).schedule
      ?.recentRuns.length,
    1,
  );
});

test("a failed claim write leaves its occurrence eligible for retry", (t) => {
  const { root, file, open, set } = fixture(t);
  const scheduler = open();
  const item = scheduler.add(once(2_000));
  const backup = path.join(root, "original.json");
  renameSync(file, backup);
  symlinkSync(backup, file);
  set(2_000);
  assert.throws(
    () => scheduler.request({ kind: "claim" }),
    /private regular file/u,
  );
  rmSync(file);
  renameSync(backup, file);
  assert.equal(scheduler.request({ kind: "claim" }).run?.scheduleId, item.id);
  assert.equal(scheduler.request({ kind: "claim" }).run, undefined);
});

test("retries a failed completion write and wakes the next pending schedule", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { root, file, open, set } = fixture(t);
  const onDue = t.mock.fn();
  const onError = t.mock.fn();
  const scheduler = open({ onDue, onError });
  const first = scheduler.add(once(2_000));
  const second = scheduler.add(once(3_000));
  set(3_000);
  const run = scheduler.request({ kind: "claim" }).run!;
  assert.equal(run.scheduleId, first.id);
  await Promise.resolve();
  onDue.mock.resetCalls();

  const backup = path.join(root, "original.json");
  renameSync(file, backup);
  symlinkSync(backup, file);
  const completion = {
    kind: "finish",
    runId: run.id,
    status: "succeeded",
  } as const;
  assert.throws(() => scheduler.request(completion), /private regular file/u);
  assert.equal(scheduler.request({ kind: "claim" }).run, undefined);
  set(4_000);
  t.mock.timers.tick(1_000);
  assert.equal(onError.mock.callCount(), 1);
  assert.equal(onDue.mock.callCount(), 0);

  rmSync(file);
  renameSync(backup, file);
  set(5_000);
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.equal(onDue.mock.callCount(), 1);
  const [finished] = scheduler.request({ kind: "show", id: first.id }).schedule!
    .recentRuns;
  assert.equal(finished?.status, "succeeded");
  assert.equal(finished?.finishedAt, iso(3_000));
  assert.equal(scheduler.request({ kind: "claim" }).run?.scheduleId, second.id);
  assert.deepEqual(scheduler.request(completion), {});
  assert.equal(scheduler.request({ kind: "claim" }).run, undefined);
});

test("keeps recent outcomes bounded and proposal retries idempotent after reopen and removal", (t) => {
  const { open, set } = fixture(t);
  const original = open();
  const requestId = "tool:request-1";
  const created = original.add(interval(), requestId);
  assert.equal(original.add(interval(), requestId).id, created.id);
  assert.throws(
    () => original.add(interval(2_000), requestId),
    /different schedule/u,
  );
  for (let i = 1; i <= 12; i++) {
    set(i * 1_000);
    const run = original.request({ kind: "claim" }).run!;
    original.request({ kind: "finish", runId: run.id, status: "succeeded" });
  }
  original.close();
  const reopened = open();
  const proposal = reopened.findProposal(requestId)!;
  assert.equal(proposal.id, created.id);
  assert.equal(proposal.recentRuns.length, 10);
  assert.equal(proposal.recentRuns[0].scheduledAt, iso(12_000));
  assert.equal(proposal.recentRuns.at(-1)?.scheduledAt, iso(3_000));
  reopened.request({ kind: "remove", id: created.id });
  reopened.close();
  const afterRemoval = open();
  assert.equal(afterRemoval.findProposal(requestId), undefined);
  assert.throws(() => afterRemoval.add(interval(), requestId), /removed/u);
});

test("isolates session state and rejects unsafe paths, duplicate writers, and invalid state", (t) => {
  const { root, directory, file, open } = fixture(t);
  assert.throws(() => open({}, "../invalid"), /session ID/u);
  const first = open();
  first.add(interval());
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.equal(lstatSync(directory).mode & 0o777, 0o700);
  assert.throws(() => open(), /SESSION_LOCKED/u);
  const other = open({}, otherSession);
  assert.deepEqual(other.request({ kind: "list" }), { schedules: [] });
  first.close();
  const contents = readFileSync(file, "utf8");
  writeFileSync(file, contents.replace(sessionId, otherSession));
  assert.throws(() => open(), /load schedule state/u);
  writeFileSync(file, contents);
  chmodSync(file, 0o644);
  assert.throws(() => open(), /private regular file/u);
  rmSync(file);
  const target = path.join(root, "target");
  writeFileSync(target, contents, { mode: 0o600 });
  symlinkSync(target, file);
  assert.throws(() => open(), { code: "ELOOP" });
  assert.equal(readFileSync(target, "utf8"), contents);
  rmSync(file);
  rmSync(`${file}.lock`, { force: true });
  symlinkSync(target, `${file}.lock`);
  assert.throws(() => open(), /private regular file/u);
  const alias = path.join(root, "alias");
  symlinkSync(directory, alias, "dir");
  assert.throws(
    () => new ScheduleScheduler(alias, sessionId),
    /real directory/u,
  );
  const publicDir = path.join(root, "public");
  mkdirSync(publicDir, { mode: 0o755 });
  assert.throws(() => new ScheduleScheduler(publicDir, sessionId), /private/u);
});

test("rejects disallowed and cross-kind trigger fields instead of silently dropping them", () => {
  assert.throws(
    () =>
      validateScheduleSpec({
        prompt: "Weekday standup",
        trigger: {
          kind: "calendar",
          time: "09:00",
          timeZone: "UTC",
          on: { kind: "daily", days: [1, 3, 5] },
        },
      }),
    /trigger\.on\.days is not allowed for a daily calendar/u,
  );
  assert.throws(
    () =>
      validateScheduleSpec({
        prompt: "Once with interval",
        trigger: {
          kind: "once",
          at: "2026-01-02T00:00:00Z",
          everyMs: 60_000,
        },
      }),
    /trigger\.everyMs is not allowed for a once trigger/u,
  );
  assert.throws(
    () =>
      validateScheduleSpec({
        prompt: "Interval with calendar time",
        trigger: {
          kind: "interval",
          everyMs: 60_000,
          time: "09:00",
        },
      }),
    /trigger\.time is not allowed for an interval trigger/u,
  );
  assert.throws(
    () =>
      validateScheduleSpec({
        prompt: "Calendar with at",
        trigger: {
          kind: "calendar",
          at: "2026-01-02T00:00:00Z",
          time: "09:00",
          timeZone: "UTC",
          on: { kind: "daily" },
        },
      }),
    /trigger\.at is not allowed for a calendar trigger/u,
  );
  assert.throws(
    () =>
      validateScheduleSpec({
        prompt: "Extra top-level field",
        trigger: { kind: "interval", everyMs: 60_000 },
        enabled: true,
      }),
    /enabled is not allowed for a schedule/u,
  );
});

test("SchedulePersistenceUncertainError carries cause and advises checking /schedule list", () => {
  const cause = new Error("EIO");
  const err = new SchedulePersistenceUncertainError(cause);
  assert.equal(err.name, "SchedulePersistenceUncertainError");
  assert.equal(err.cause, cause);
  assert.match(
    err.message,
    /replaced on disk.*\/schedule list.*EIO|EIO.*\/schedule list/,
  );
});
