import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { scheduleDefaults } from "@axiom/settings";
import { acquireWriterLock } from "../session/writer_lock.ts";
import {
  describeScheduleTrigger,
  firstOccurrence,
  isRecord,
  isScheduleTime,
  latestOccurrence,
  nextOccurrence,
  validateScheduleSpec,
} from "./calendar.ts";
import type {
  ScheduleOperation,
  ScheduleReply,
  ScheduleReview,
  ScheduleRunOutcome,
  ScheduleRunRecord,
  ScheduleSpec,
  ScheduleView,
} from "./types.ts";

export class SchedulePersistenceUncertainError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `The schedule file was replaced on disk, but syncing the schedule directory failed (${detail}). The schedule may already be saved; check /schedule list before proposing another schedule.`,
      { cause },
    );
    this.name = "SchedulePersistenceUncertainError";
  }
}

const sessionIdPattern = /^\d{8}_\d{6}_[a-f\d]{6}$/u;
const scheduleIdPattern = /^[a-f\d]{12}$/u;
const runIdPattern = /^[a-f\d]{24}$/u;
const digestPattern = /^[a-f\d]{64}$/u;
const {
  maxSchedules,
  maxProposals,
  maxProposalIdBytes,
  maxRecentRuns,
  maxReasonBytes,
  maxStateBytes,
  maxTimerDelayMs,
  retryDelayMs,
} = scheduleDefaults;
const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

interface StoredRun {
  id: string;
  scheduledAt: number;
  startedAt: number;
  finishedAt?: number;
  status: ScheduleRunRecord["status"];
  reason?: string;
}

interface StoredSchedule {
  id: string;
  spec: ScheduleSpec;
  state: ScheduleView["state"];
  // The first occurrence the scheduler has yet to consider for reservation.
  nextAt?: number;
  pendingAt?: number;
  recentRuns: StoredRun[];
}

interface Proposal {
  key: string;
  specHash: string;
  scheduleId: string;
}

interface State {
  version: 1;
  sessionId: string;
  schedules: StoredSchedule[];
  proposals: Proposal[];
  active?: { scheduleId: string; run: StoredRun };
}

interface SchedulerOptions {
  now?: () => number;
  onDue?: () => void;
  onError?: (error: unknown) => void;
}

function iso(instant: number): string {
  return new Date(instant).toISOString();
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function proposalKey(requestId: unknown): string {
  if (
    typeof requestId !== "string" ||
    !requestId.trim() ||
    requestId.includes("\0") ||
    Buffer.byteLength(requestId) > maxProposalIdBytes
  ) {
    throw new Error("Invalid schedule proposal request ID.");
  }
  return hash(requestId);
}

function matchesId(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function isOutcome(value: unknown): value is ScheduleRunOutcome {
  return (
    value === "succeeded" ||
    value === "failed" ||
    value === "cancelled" ||
    value === "interrupted"
  );
}

function isReason(value: unknown): value is string | undefined {
  return (
    value === undefined ||
    (typeof value === "string" &&
      !value.includes("\0") &&
      Buffer.byteLength(value) <= maxReasonBytes)
  );
}

function isStoredRun(value: unknown, active: boolean): value is StoredRun {
  if (
    !isRecord(value) ||
    !matchesId(value.id, runIdPattern) ||
    !isScheduleTime(value.scheduledAt) ||
    !isScheduleTime(value.startedAt) ||
    value.startedAt < value.scheduledAt
  ) {
    return false;
  }
  return active
    ? value.status === "running" &&
        value.finishedAt === undefined &&
        value.reason === undefined
    : isOutcome(value.status) &&
        isScheduleTime(value.finishedAt) &&
        value.finishedAt >= value.startedAt &&
        isReason(value.reason);
}

function parseState(text: string, sessionId: string): State {
  const fail = () =>
    new Error(`Invalid schedule state for session '${sessionId}'.`);
  try {
    const value: unknown = JSON.parse(text);
    if (
      !isRecord(value) ||
      value.version !== 1 ||
      value.sessionId !== sessionId ||
      !Array.isArray(value.schedules) ||
      value.schedules.length > maxSchedules ||
      !Array.isArray(value.proposals) ||
      value.proposals.length > maxProposals
    )
      throw fail();
    const scheduleIds = new Set<string>();
    const runIds = new Set<string>();
    for (const schedule of value.schedules) {
      if (
        !isRecord(schedule) ||
        !matchesId(schedule.id, scheduleIdPattern) ||
        scheduleIds.has(schedule.id) ||
        !Array.isArray(schedule.recentRuns) ||
        schedule.recentRuns.length > maxRecentRuns
      )
        throw fail();
      scheduleIds.add(schedule.id);
      const { state, nextAt, pendingAt } = schedule;
      if (
        (nextAt !== undefined && !isScheduleTime(nextAt)) ||
        (pendingAt !== undefined && !isScheduleTime(pendingAt)) ||
        (nextAt !== undefined && pendingAt !== undefined && nextAt <= pendingAt)
      )
        throw fail();
      if (state === "enabled") {
        if (nextAt === undefined && pendingAt === undefined) throw fail();
      } else if (state === "paused") {
        if (nextAt === undefined || pendingAt !== undefined) throw fail();
      } else if (state === "completed" || state === "missed") {
        if (nextAt !== undefined || pendingAt !== undefined) throw fail();
      } else {
        throw fail();
      }
      const spec = validateScheduleSpec(schedule.spec);
      if (spec.trigger.kind === "once") {
        const at = Date.parse(spec.trigger.at);
        if (
          (nextAt !== undefined && nextAt !== at) ||
          (pendingAt !== undefined && pendingAt !== at)
        )
          throw fail();
      }
      schedule.spec = spec;
      for (const run of schedule.recentRuns) {
        if (!isStoredRun(run, false) || runIds.has(run.id)) throw fail();
        runIds.add(run.id);
      }
    }
    if (value.active !== undefined) {
      const active = value.active;
      if (
        !isRecord(active) ||
        !matchesId(active.scheduleId, scheduleIdPattern) ||
        !isStoredRun(active.run, true) ||
        runIds.has(active.run.id)
      )
        throw fail();
    }
    const proposalKeys = new Set<string>();
    const proposedScheduleIds = new Set<string>();
    for (const proposal of value.proposals) {
      if (
        !isRecord(proposal) ||
        !matchesId(proposal.key, digestPattern) ||
        proposalKeys.has(proposal.key) ||
        !matchesId(proposal.specHash, digestPattern) ||
        !matchesId(proposal.scheduleId, scheduleIdPattern) ||
        proposedScheduleIds.has(proposal.scheduleId)
      )
        throw fail();
      proposalKeys.add(proposal.key);
      proposedScheduleIds.add(proposal.scheduleId);
    }
    return value as unknown as State;
  } catch (error) {
    throw new Error(
      `Could not load schedule state for session '${sessionId}'.`,
      { cause: error },
    );
  }
}

function isPrivate(stat: Stats): boolean {
  return (
    (stat.mode & 0o077) === 0 &&
    (!process.getuid || stat.uid === process.getuid())
  );
}

function checkPrivateFile(stat: Stats, file: string): void {
  if (!stat.isFile() || stat.nlink !== 1 || !isPrivate(stat)) {
    throw new Error(`Schedule file '${file}' must be a private regular file.`);
  }
}

function statIfPresent(file: string): Stats | undefined {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function syncParentDirectories(directory: string, firstCreated?: string): void {
  const target = path.dirname(
    firstCreated ? realpathSync(firstCreated) : directory,
  );
  for (let parent = path.dirname(directory); ; parent = path.dirname(parent)) {
    const fd = openSync(parent, directoryFlags);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (parent === target) return;
    if (parent === path.dirname(parent))
      throw new Error("The schedule directory changed while creating it.");
  }
}

function loadState(file: string, sessionId: string): State {
  let fd: number;
  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { version: 1, sessionId, schedules: [], proposals: [] };
  }
  try {
    const stat = fstatSync(fd);
    checkPrivateFile(stat, file);
    if (stat.size > maxStateBytes)
      throw new Error("Schedule state is too large.");
    return parseState(readFileSync(fd, "utf8"), sessionId);
  } finally {
    closeSync(fd);
  }
}

function expire(schedule: StoredSchedule): void {
  schedule.state =
    schedule.spec.trigger.kind === "once" ? "missed" : "completed";
}

function skipBefore(schedule: StoredSchedule, now: number): boolean {
  const prevNext = schedule.nextAt;
  if (prevNext !== undefined && prevNext < now) {
    schedule.nextAt = nextOccurrence(schedule.spec.trigger, prevNext, now);
  }
  if (schedule.pendingAt === undefined && schedule.nextAt === undefined)
    expire(schedule);
  return prevNext !== schedule.nextAt;
}

function advance(
  state: State,
  now: number,
  opening = false,
): { changed: boolean; notify: boolean } {
  let changed = false;
  let notify = false;
  for (const schedule of state.schedules) {
    if (
      schedule.state === "paused" &&
      schedule.spec.trigger.kind === "once" &&
      schedule.nextAt! < now
    ) {
      delete schedule.nextAt;
      expire(schedule);
      changed = true;
    }
    if (schedule.state !== "enabled") continue;
    if (opening) {
      if (schedule.pendingAt !== undefined) {
        delete schedule.pendingAt;
        changed = true;
      }
      if (skipBefore(schedule, now)) changed = true;
    }
    const cursor = schedule.nextAt;
    if (cursor !== undefined && cursor <= now) {
      const trigger = schedule.spec.trigger;
      const occurrence = Math.max(
        cursor,
        latestOccurrence(trigger, cursor, now),
      );
      notify ||= schedule.pendingAt === undefined;
      schedule.pendingAt = occurrence;
      schedule.nextAt = nextOccurrence(trigger, cursor, now + 1);
      changed = true;
    }
  }
  return { changed, notify };
}

function view(state: State, schedule: StoredSchedule): ScheduleView {
  const active =
    state.active?.scheduleId === schedule.id ? state.active.run : undefined;
  const runs = active
    ? [active, ...schedule.recentRuns].slice(0, maxRecentRuns)
    : schedule.recentRuns;
  return {
    id: schedule.id,
    spec: structuredClone(schedule.spec),
    state: schedule.state,
    ...(schedule.nextAt === undefined ? {} : { nextAt: iso(schedule.nextAt) }),
    ...(schedule.pendingAt === undefined
      ? {}
      : { pendingAt: iso(schedule.pendingAt) }),
    recentRuns: runs.map((run) => ({
      id: run.id,
      scheduledAt: iso(run.scheduledAt),
      startedAt: iso(run.startedAt),
      status: run.status,
      ...(run.finishedAt === undefined
        ? {}
        : { finishedAt: iso(run.finishedAt) }),
      ...(run.reason === undefined ? {} : { reason: run.reason }),
    })),
  };
}

function finish(
  state: State,
  now: number,
  status: ScheduleRunOutcome,
  reason?: string,
): StoredSchedule | undefined {
  const active = state.active!;
  const schedule = state.schedules.find(({ id }) => id === active.scheduleId);
  if (schedule) {
    schedule.recentRuns = [
      {
        ...active.run,
        status,
        finishedAt: Math.max(active.run.startedAt, now),
        reason,
      },
      ...schedule.recentRuns,
    ].slice(0, maxRecentRuns);
  }
  delete state.active;
  return schedule;
}

function resolveFirst(spec: ScheduleSpec, now: number): number {
  const first = firstOccurrence(spec.trigger, now);
  if (first === undefined)
    throw new Error("The schedule must have an occurrence in the future.");
  return first;
}

function requireSchedule(state: State, id: unknown): StoredSchedule {
  if (!matchesId(id, scheduleIdPattern))
    throw new Error("Invalid schedule ID.");
  const schedule = state.schedules.find((entry) => entry.id === id);
  if (!schedule) throw new Error(`Unknown schedule '${id}'.`);
  return schedule;
}

export class ScheduleScheduler {
  private readonly directory: string;
  private readonly directoryFd: number;
  private readonly file: string;
  private readonly releaseLock: () => void;
  private readonly options: SchedulerOptions;
  private state: State;
  private closed = false;
  private notificationQueued = false;
  private timer?: ReturnType<typeof setTimeout>;
  private completionRetry?: ReturnType<typeof setTimeout>;
  private pendingCompletion?: {
    operation: Extract<ScheduleOperation, { kind: "finish" }>;
    finishedAt: number;
  };

  constructor(
    directory: string,
    sessionId: string,
    options: SchedulerOptions = {},
  ) {
    if (!matchesId(sessionId, sessionIdPattern))
      throw new Error("Invalid schedule session ID.");
    this.options = options;
    const now = this.clock();
    const requested = path.resolve(directory);
    const created = mkdirSync(requested, { recursive: true, mode: 0o700 });
    const stat = lstatSync(requested);
    if (!stat.isDirectory() || !isPrivate(stat))
      throw new Error(
        "The schedule directory must be private and must be a real directory.",
      );
    this.directory = realpathSync(requested);
    this.directoryFd = openSync(this.directory, directoryFlags);
    this.file = path.join(this.directory, `${sessionId}.json`);
    let releaseLock: (() => void) | undefined;
    try {
      this.checkDirectory();
      const opened = fstatSync(this.directoryFd);
      if (stat.dev !== opened.dev || stat.ino !== opened.ino)
        throw new Error("The schedule directory changed while opening it.");
      syncParentDirectories(this.directory, created);
      const lock = statIfPresent(`${this.file}.lock`);
      if (lock) checkPrivateFile(lock, `${this.file}.lock`);
      releaseLock = acquireWriterLock(this.file, this.file);
      this.releaseLock = releaseLock;
      this.state = loadState(this.file, sessionId);
      const stagePrefix = `.${sessionId}.`;
      for (const name of readdirSync(this.directory)) {
        if (
          name.startsWith(stagePrefix) &&
          /^[a-f\d]{16}\.tmp$/u.test(name.slice(stagePrefix.length))
        ) {
          rmSync(path.join(this.directory, name), { force: true });
        }
      }
      // Confirm any replacement published by a previous writer before using it.
      fsyncSync(this.directoryFd);
      const recovered = this.state.active !== undefined;
      if (recovered) {
        finish(
          this.state,
          now,
          "interrupted",
          "The session closed before the run finished.",
        );
      }
      const due = advance(this.state, now, true);
      if (due.changed || recovered) this.save(this.state);
      this.arm(now);
      if (due.notify) this.notify();
    } catch (error) {
      if (!this.closed) {
        try {
          releaseLock?.();
        } finally {
          closeSync(this.directoryFd);
        }
      }
      throw error;
    }
  }

  private clock(): number {
    const now = this.options.now ? this.options.now() : Date.now();
    if (!isScheduleTime(now))
      throw new Error("The scheduler clock returned an invalid time.");
    return now;
  }

  private checkDirectory(): void {
    const current = lstatSync(this.directory);
    const opened = fstatSync(this.directoryFd);
    if (
      !current.isDirectory() ||
      !isPrivate(current) ||
      current.dev !== opened.dev ||
      current.ino !== opened.ino
    ) {
      throw new Error("The schedule directory changed while in use.");
    }
  }

  private save(state: State, retryCompletion = false): void {
    const serialized = JSON.stringify(state) + "\n";
    if (Buffer.byteLength(serialized) > maxStateBytes)
      throw new Error("Schedule state is too large.");
    this.checkDirectory();
    const previous = statIfPresent(this.file);
    if (previous) checkPrivateFile(previous, this.file);
    const temp = path.join(
      this.directory,
      `.${state.sessionId}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const fd = openSync(temp, "wx", 0o600);
    let renamed = false;
    try {
      try {
        writeFileSync(fd, serialized, "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.checkDirectory();
      renameSync(temp, this.file);
      renamed = true;
      try {
        fsyncSync(this.directoryFd);
      } catch (error) {
        // A completion can safely be written again under the same writer lock.
        // Other operations must reopen if the rename's durability is uncertain.
        if (!retryCompletion) this.close();
        throw new SchedulePersistenceUncertainError(error);
      }
    } finally {
      if (!renamed) rmSync(temp, { force: true });
    }
    this.state = state;
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error("The schedule scheduler is closed.");
  }

  private update<T>(
    now: number,
    operation: (state: State) => {
      changed?: boolean;
      notify?: boolean;
      reply?: T;
    },
    retryCompletion = false,
  ): T | undefined {
    this.ensureOpen();
    const state: State = {
      ...this.state,
      schedules: this.state.schedules.map((schedule) => ({ ...schedule })),
    };
    const due = advance(state, now);
    const result = operation(state);
    if (due.changed || result.changed) this.save(state, retryCompletion);
    this.arm(now);
    if (due.notify || result.notify) this.notify();
    return result.reply;
  }

  private notify(): void {
    if (!this.options.onDue || this.notificationQueued) return;
    this.notificationQueued = true;
    queueMicrotask(() => {
      this.notificationQueued = false;
      if (
        this.closed ||
        !this.state.schedules.some(
          (schedule) => schedule.pendingAt !== undefined,
        )
      )
        return;
      try {
        this.options.onDue?.();
      } catch (error) {
        this.options.onError?.(error);
      }
    });
  }

  private arm(now: number, minimumDelay = 1): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    let nextAt = Infinity;
    for (const schedule of this.state.schedules) {
      // A pending schedule is coalesced when observed or claimed. It needs no timer.
      if (schedule.pendingAt !== undefined || schedule.nextAt === undefined)
        continue;
      if (schedule.state === "enabled")
        nextAt = Math.min(nextAt, schedule.nextAt);
      if (schedule.state === "paused" && schedule.spec.trigger.kind === "once")
        nextAt = Math.min(nextAt, schedule.nextAt + 1);
    }
    if (this.closed || !Number.isFinite(nextAt)) return;
    this.timer = setTimeout(
      () => {
        let time = now;
        try {
          time = this.clock();
          this.update(time, () => ({}));
        } catch (error) {
          this.arm(time, retryDelayMs);
          this.options.onError?.(error);
        }
      },
      Math.max(minimumDelay, Math.min(maxTimerDelayMs, nextAt - now)),
    );
    this.timer.unref();
  }

  review(spec: unknown): ScheduleReview {
    this.ensureOpen();
    const normalized = validateScheduleSpec(spec);
    return {
      kind: "schedule",
      sessionId: this.state.sessionId,
      rule: describeScheduleTrigger(normalized.trigger),
      nextAt: iso(resolveFirst(normalized, this.clock())),
      ...(normalized.trigger.kind === "interval"
        ? { firstRunEstimated: true }
        : {}),
      prompt: normalized.prompt,
    };
  }

  add(spec: unknown, requestId?: string): ScheduleView {
    const normalized = validateScheduleSpec(spec);
    const key = requestId === undefined ? undefined : proposalKey(requestId);
    const now = this.clock();
    return this.update(now, (state) => {
      const specHash =
        key === undefined ? undefined : hash(JSON.stringify(normalized));
      const prior =
        key === undefined
          ? undefined
          : state.proposals.find((proposal) => proposal.key === key);
      if (prior) {
        if (prior.specHash !== specHash)
          throw new Error(
            "The schedule proposal request ID was already used for a different schedule.",
          );
        const existing = state.schedules.find(
          ({ id }) => id === prior.scheduleId,
        );
        if (!existing)
          throw new Error("The schedule created by this proposal was removed.");
        return { reply: view(state, existing) };
      }
      if (state.schedules.length >= maxSchedules)
        throw new Error(`A session can have up to ${maxSchedules} schedules.`);
      const schedule: StoredSchedule = {
        id: randomBytes(6).toString("hex"),
        spec: normalized,
        state: "enabled",
        nextAt: resolveFirst(normalized, now),
        recentRuns: [],
      };
      state.schedules.push(schedule);
      if (key !== undefined && specHash !== undefined) {
        const proposals = [
          ...state.proposals,
          { key, specHash, scheduleId: schedule.id },
        ];
        if (proposals.length > maxProposals) {
          const retained = new Set(state.schedules.map(({ id }) => id));
          proposals.splice(
            proposals.findIndex(({ scheduleId }) => !retained.has(scheduleId)),
            1,
          );
        }
        state.proposals = proposals;
      }
      return { changed: true, reply: view(state, schedule) };
    })!;
  }

  findProposal(requestId: string): ScheduleView | undefined {
    const key = proposalKey(requestId);
    return this.update(this.clock(), (state) => {
      const proposal = state.proposals.find((entry) => entry.key === key);
      const schedule =
        proposal &&
        state.schedules.find(({ id }) => id === proposal.scheduleId);
      return { reply: schedule && view(state, schedule) };
    });
  }

  private completeRun(
    operation: Extract<ScheduleOperation, { kind: "finish" }>,
    now: number,
  ): ScheduleReply {
    if (
      !matchesId(operation.runId, runIdPattern) ||
      !isOutcome(operation.status) ||
      !isReason(operation.reason)
    ) {
      throw new Error("Invalid scheduled run outcome or run ID.");
    }
    if (this.state.active?.run.id !== operation.runId) return {};
    const completion = (this.pendingCompletion ??= {
      operation: { ...operation },
      finishedAt: now,
    });
    try {
      const reply = this.update<ScheduleReply>(
        now,
        (state) => {
          const { status, reason } = completion.operation;
          const schedule = finish(state, completion.finishedAt, status, reason);
          return {
            changed: true,
            notify: true,
            reply: schedule ? { schedule: view(state, schedule) } : {},
          };
        },
        true,
      );
      this.pendingCompletion = undefined;
      clearTimeout(this.completionRetry);
      this.completionRetry = undefined;
      return reply!;
    } catch (error) {
      this.completionRetry ??= setTimeout(() => {
        this.completionRetry = undefined;
        try {
          this.request(completion.operation);
        } catch (retryError) {
          this.options.onError?.(retryError);
        }
      }, retryDelayMs).unref();
      throw error;
    }
  }

  request(
    operation: Exclude<ScheduleOperation, { kind: "scope" }>,
  ): ScheduleReply {
    this.ensureOpen();
    if (!isRecord(operation)) throw new Error("Invalid schedule operation.");
    if (operation.kind === "add") return { schedule: this.add(operation.spec) };
    const now = this.clock();
    if (operation.kind === "finish") return this.completeRun(operation, now);
    return this.update<ScheduleReply>(now, (state) => {
      switch (operation.kind) {
        case "list":
          return {
            reply: {
              schedules: state.schedules.map((schedule) =>
                view(state, schedule),
              ),
            },
          };
        case "show":
          return {
            reply: {
              schedule: view(state, requireSchedule(state, operation.id)),
            },
          };
        case "clear": {
          let changed = false;
          for (const schedule of state.schedules) {
            if (schedule.pendingAt === undefined) continue;
            delete schedule.pendingAt;
            if (schedule.nextAt === undefined) expire(schedule);
            changed = true;
          }
          return { changed, reply: {} };
        }
        case "claim": {
          if (state.active) return { reply: {} };
          const schedule = state.schedules
            .filter(({ pendingAt }) => pendingAt !== undefined)
            .sort((a, b) => a.pendingAt! - b.pendingAt!)[0];
          if (!schedule) return { reply: {} };
          const scheduledAt = schedule.pendingAt!;
          const id = hash(`${schedule.id}:${scheduledAt}`).slice(0, 24);
          state.active = {
            scheduleId: schedule.id,
            run: {
              id,
              scheduledAt,
              startedAt: Math.max(now, scheduledAt),
              status: "running",
            },
          };
          delete schedule.pendingAt;
          if (schedule.nextAt === undefined) schedule.state = "completed";
          return {
            changed: true,
            reply: {
              run: {
                id,
                scheduleId: schedule.id,
                scheduledAt: iso(scheduledAt),
                prompt: schedule.spec.prompt,
              },
            },
          };
        }
        case "pause": {
          const schedule = requireSchedule(state, operation.id);
          if (schedule.state !== "enabled")
            return { reply: { schedule: view(state, schedule) } };
          delete schedule.pendingAt;
          if (schedule.nextAt === undefined) expire(schedule);
          else schedule.state = "paused";
          return { changed: true, reply: { schedule: view(state, schedule) } };
        }
        case "resume": {
          const schedule = requireSchedule(state, operation.id);
          if (schedule.state !== "paused")
            return { reply: { schedule: view(state, schedule) } };
          schedule.state = "enabled";
          skipBefore(schedule, now);
          const { notify } = advance(state, now);
          return {
            changed: true,
            notify,
            reply: { schedule: view(state, schedule) },
          };
        }
        case "edit": {
          const schedule = requireSchedule(state, operation.id);
          const spec = validateScheduleSpec(operation.spec);
          if (
            JSON.stringify(spec.trigger) !==
            JSON.stringify(schedule.spec.trigger)
          ) {
            const lastClaimed =
              state.active?.scheduleId === schedule.id
                ? state.active.run.scheduledAt
                : schedule.recentRuns[0]?.scheduledAt;
            schedule.nextAt = resolveFirst(
              spec,
              Math.max(now, lastClaimed ?? now),
            );
            if (schedule.state !== "paused") schedule.state = "enabled";
          } else if (
            schedule.pendingAt !== undefined &&
            schedule.nextAt === undefined
          ) {
            expire(schedule);
          }
          delete schedule.pendingAt;
          schedule.spec = spec;
          return { changed: true, reply: { schedule: view(state, schedule) } };
        }
        case "remove": {
          const schedule = requireSchedule(state, operation.id);
          state.schedules.splice(state.schedules.indexOf(schedule), 1);
          return { changed: true, reply: { schedule: view(state, schedule) } };
        }
        default:
          throw new Error("Unknown schedule operation.");
      }
    })!;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.completionRetry);
    try {
      this.releaseLock();
    } finally {
      closeSync(this.directoryFd);
    }
  }
}
