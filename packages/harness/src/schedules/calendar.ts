import { scheduleDefaults } from "@axiom/settings";
import type {
  ScheduleCalendarDays,
  ScheduleSpec,
  ScheduleTrigger,
} from "./types.ts";

const dayMs = 86_400_000;
const hourMs = 3_600_000;
const minTime = Date.parse("0001-01-01T00:00:00.000Z");
const maxTime = Date.parse("9999-12-31T23:59:59.999Z");
const { maxPromptBytes, maxCachedTimeZones } = scheduleDefaults;
const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const formatters = new Map<string, Intl.DateTimeFormat>();

type CalendarTrigger = Extract<ScheduleTrigger, { kind: "calendar" }>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isScheduleTime(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= minTime &&
    value <= maxTime
  );
}

function utcDate(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

function normalizeInstant(value: unknown): string {
  const match =
    typeof value === "string" &&
    /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/iu.exec(
      value.trim(),
    );
  if (match) {
    const [, y, m, d] = match;
    const date = utcDate(Number(y), Number(m), Number(d));
    const instant = Date.parse(match[0]);
    if (
      Number(m) === date.getUTCMonth() + 1 &&
      Number(d) === date.getUTCDate() &&
      isScheduleTime(instant)
    ) {
      return new Date(instant).toISOString();
    }
  }
  throw new Error(
    "A one-time schedule requires a valid ISO date and time with a UTC offset.",
  );
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat("en", {
    timeZone,
    calendar: "iso8601",
    numberingSystem: "latn",
    hourCycle: "h23",
    era: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  if (formatters.size >= maxCachedTimeZones)
    formatters.delete(formatters.keys().next().value!);
  formatters.set(timeZone, created);
  return created;
}

function normalizeZone(value: unknown): string {
  if (
    typeof value === "string" &&
    /^[a-z][a-z\d_+\-/]{0,127}$/iu.test(value.trim())
  ) {
    try {
      return formatter(value.trim()).resolvedOptions().timeZone;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  throw new Error("A calendar schedule requires a valid IANA time zone.");
}

/** Reject a field that does not belong to the record's kind instead of dropping it. */
function rejectExtraFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
  owner: string,
): void {
  const extra = Object.keys(record).find(
    (key) => record[key] !== undefined && !allowed.includes(key),
  );
  if (extra !== undefined)
    throw new Error(`${prefix}${extra} is not allowed for ${owner}.`);
}

function normalizeDays(value: unknown): ScheduleCalendarDays {
  if (isRecord(value)) {
    const { kind, days } = value;
    if (kind === "daily") {
      rejectExtraFields(value, ["kind"], "trigger.on.", "a daily calendar");
      return { kind };
    }
    if (kind === "weekly" || kind === "monthly") {
      rejectExtraFields(
        value,
        ["kind", "days"],
        "trigger.on.",
        `a ${kind} calendar`,
      );
      const [min, max] = kind === "weekly" ? [0, 6] : [1, 31];
      if (Array.isArray(days) && days.length > 0 && days.length <= 31) {
        const unique = [...new Set<unknown>(days)];
        if (
          unique.every(
            (day): day is number =>
              typeof day === "number" &&
              Number.isInteger(day) &&
              day >= min &&
              day <= max,
          )
        ) {
          return { kind, days: unique.sort((a, b) => a - b) };
        }
      }
      throw new Error(
        `A ${kind} schedule requires days from ${min} to ${max}.`,
      );
    }
  }
  throw new Error("Calendar days must be daily, weekly, or monthly.");
}

export function validateScheduleSpec(value: unknown): ScheduleSpec {
  if (
    !isRecord(value) ||
    typeof value.prompt !== "string" ||
    Buffer.byteLength(value.prompt) > maxPromptBytes ||
    !value.prompt.trim()
  ) {
    throw new Error(
      `A schedule requires a nonempty prompt of up to ${maxPromptBytes} bytes.`,
    );
  }
  rejectExtraFields(value, ["prompt", "trigger"], "", "a schedule");
  const multiline = value.prompt.replaceAll("\r\n", "\n");
  // Preserve newlines and text shaping with joiners. Reject controls that can
  // change or disappear from the terminal approval preview.
  if (
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(
      multiline.replace(/[\n\u200c\u200d]/gu, ""),
    )
  ) {
    throw new Error(
      "A schedule prompt cannot contain control characters or bidirectional formatting.",
    );
  }
  const prompt = multiline.trim();
  const trigger = value.trigger;
  if (isRecord(trigger)) {
    switch (trigger.kind) {
      case "once":
        rejectExtraFields(
          trigger,
          ["kind", "at"],
          "trigger.",
          "a once trigger",
        );
        return {
          prompt,
          trigger: { kind: "once", at: normalizeInstant(trigger.at) },
        };
      case "interval": {
        rejectExtraFields(
          trigger,
          ["kind", "everyMs"],
          "trigger.",
          "an interval trigger",
        );
        const { everyMs } = trigger;
        if (
          typeof everyMs !== "number" ||
          !Number.isSafeInteger(everyMs) ||
          everyMs <= 0
        ) {
          throw new Error(
            "A schedule interval must be a positive whole number of milliseconds.",
          );
        }
        return { prompt, trigger: { kind: "interval", everyMs } };
      }
      case "calendar": {
        rejectExtraFields(
          trigger,
          ["kind", "time", "timeZone", "on"],
          "trigger.",
          "a calendar trigger",
        );
        const time =
          typeof trigger.time === "string" &&
          /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(trigger.time.trim());
        if (!time)
          throw new Error(
            "A calendar schedule requires a local time in HH:MM format.",
          );
        return {
          prompt,
          trigger: {
            kind: "calendar",
            time: `${time[1].padStart(2, "0")}:${time[2]}`,
            timeZone: normalizeZone(trigger.timeZone),
            on: normalizeDays(trigger.on),
          },
        };
      }
    }
  }
  throw new Error("A schedule trigger must be once, interval, or calendar.");
}

export function describeScheduleTrigger(trigger: ScheduleTrigger): string {
  switch (trigger.kind) {
    case "once":
      return `Once at ${trigger.at}`;
    case "interval": {
      for (const [unit, size] of [
        ["day", dayMs],
        ["hour", hourMs],
        ["minute", 60_000],
        ["second", 1_000],
        ["millisecond", 1],
      ] as const) {
        if (trigger.everyMs % size === 0) {
          const count = trigger.everyMs / size;
          return `Every ${count} ${unit}${count === 1 ? "" : "s"}`;
        }
      }
      return `Every ${trigger.everyMs} ms`;
    }
    case "calendar": {
      const { on, time, timeZone } = trigger;
      const at = `at ${time} (${timeZone})`;
      switch (on.kind) {
        case "daily":
          return `Daily ${at}`;
        case "weekly":
          return `Weekly on ${on.days.map((day) => weekdays[day]).join(", ")} ${at}`;
        case "monthly":
          return `Monthly on days ${on.days.join(", ")} ${at}`;
      }
    }
  }
}

/** Represent the zoned wall clock on a UTC axis so offsets can be compared numerically. */
function localTime(format: Intl.DateTimeFormat, instant: number): number {
  const parts = Object.fromEntries(
    format.formatToParts(instant).map(({ type, value }) => [type, value]),
  );
  const year = parts.era === "BC" ? 1 - Number(parts.year) : Number(parts.year);
  return utcDate(year, Number(parts.month), Number(parts.day)).setUTCHours(
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
}

function calendarInstant(
  format: Intl.DateTimeFormat,
  wallTime: number,
): number | undefined {
  // Try the offsets on both sides of a transition, then round-trip each candidate.
  // A gap has no candidate. A fold uses the first instant for that local date.
  const offsets = new Set<number>();
  for (const delta of [-dayMs, -dayMs / 2, 0, dayMs / 2, dayMs]) {
    const sample = wallTime + delta;
    offsets.add(localTime(format, sample) - sample);
  }
  let first = Infinity;
  for (const offset of offsets) {
    const candidate = wallTime - offset;
    if (candidate < first && localTime(format, candidate) === wallTime)
      first = candidate;
  }
  return isScheduleTime(first) ? first : undefined;
}

function matchesDay(on: ScheduleCalendarDays, wallDay: number): boolean {
  if (on.kind === "daily") return true;
  const date = new Date(wallDay);
  return on.days.includes(
    on.kind === "weekly" ? date.getUTCDay() : date.getUTCDate(),
  );
}

function calendarOccurrence(
  trigger: CalendarTrigger,
  boundary: number,
  direction: 1 | -1,
): number | undefined {
  const format = formatter(trigger.timeZone);
  const localDay = Math.floor(localTime(format, boundary) / dayMs) * dayMs;
  // An offset change can move the local clock back across midnight.
  const startDay = localDay - direction * dayMs;
  const [hour, minute] = trigger.time.split(":").map(Number);
  const timeOfDay = hour * hourMs + minute * 60_000;
  // Even day 31 recurs within a few months, including a skipped local date.
  for (let index = 0; index < 366; index++) {
    const day = startDay + direction * index * dayMs;
    if (day < minTime - dayMs || day > maxTime + dayMs) {
      if (index === 0) continue;
      return undefined;
    }
    if (!matchesDay(trigger.on, day)) continue;
    const instant = calendarInstant(format, day + timeOfDay);
    if (instant !== undefined && (instant - boundary) * direction >= 0)
      return instant;
  }
  return undefined;
}

export function firstOccurrence(
  trigger: ScheduleTrigger,
  now: number,
): number | undefined {
  if (trigger.kind === "once") {
    const time = Date.parse(trigger.at);
    return time > now ? time : undefined;
  }
  if (trigger.kind === "interval") {
    const time = now + trigger.everyMs;
    return isScheduleTime(time) ? time : undefined;
  }
  return calendarOccurrence(trigger, now + 1, 1);
}

export function latestOccurrence(
  trigger: ScheduleTrigger,
  cursor: number,
  now: number,
): number {
  if (trigger.kind === "once") return cursor;
  if (trigger.kind === "interval")
    return (
      cursor + Math.floor((now - cursor) / trigger.everyMs) * trigger.everyMs
    );
  return calendarOccurrence(trigger, now, -1) ?? cursor;
}

export function nextOccurrence(
  trigger: ScheduleTrigger,
  cursor: number,
  boundary: number,
): number | undefined {
  let next = cursor;
  if (boundary > cursor) {
    if (trigger.kind === "once") return undefined;
    if (trigger.kind === "calendar")
      return calendarOccurrence(trigger, boundary, 1);
    next =
      cursor +
      Math.ceil((boundary - cursor) / trigger.everyMs) * trigger.everyMs;
  }
  return isScheduleTime(next) ? next : undefined;
}
