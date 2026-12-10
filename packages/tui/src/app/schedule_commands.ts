import {
  describeScheduleTrigger,
  validateScheduleSpec,
  type ScheduleOperation,
  type ScheduleReply,
  type ScheduleTrigger,
  type ScheduleView,
} from "@axiom/harness/schedules";
import { terminalOutput } from "../terminal/tool_activity.ts";

const usage = `Usage: /schedule add <trigger> -- <prompt>
       /schedule edit <id> <trigger> -- <prompt>
       /schedule list
       /schedule <show|pause|resume|remove> <id>

Triggers:
  --at <ISO timestamp>                        Run once (include Z or UTC offset)
  --every <duration>                          Repeat at an interval (e.g. 30m, 2h, 1d)
  --daily <HH:MM> --tz <Zone>                  Repeat every day
  --weekly <mon,wed> <HH:MM> --tz <Zone>       Repeat on the listed weekdays
  --monthly <1,15> <HH:MM> --tz <Zone>         Repeat on the listed days of the month

Use an IANA time zone such as America/New_York. Supply the prompt as plain text after " -- ".`;

const durationUnits = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};
const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function intervalMs(value: string): number {
  const match = /^(\d+)(ms|[smhdw])$/u.exec(value);
  if (!match)
    throw new Error(
      "Use an interval such as 30m, 2h, or 1d (units: ms, s, m, h, d, w).",
    );
  return (
    Number(match[1]) * durationUnits[match[2] as keyof typeof durationUnits]
  );
}

function calendarTrigger(
  args: string[],
  on: Extract<ScheduleTrigger, { kind: "calendar" }>["on"],
): ScheduleTrigger {
  const [time, tzFlag, timeZone] = args;
  if (args.length !== 3 || !time || tzFlag !== "--tz" || !timeZone)
    throw new Error("Provide a calendar time and zone as <HH:MM> --tz <Zone>.");
  return { kind: "calendar", time, timeZone, on };
}

function parseTrigger([flag, ...args]: string[]): ScheduleTrigger {
  switch (flag) {
    case "--at":
      if (args.length === 1 && args[0]) return { kind: "once", at: args[0] };
      throw new Error("Provide one ISO timestamp after --at.");
    case "--every":
      if (args.length === 1 && args[0])
        return { kind: "interval", everyMs: intervalMs(args[0]) };
      throw new Error("Provide one duration after --every.");
    case "--daily":
      return calendarTrigger(args, { kind: "daily" });
    case "--weekly": {
      const [value, ...timeArgs] = args;
      const days = (value ?? "")
        .toLowerCase()
        .split(",")
        .map((day) => weekdays.indexOf(day));
      if (days.includes(-1))
        throw new Error(
          "Use comma-separated weekdays from sun,mon,tue,wed,thu,fri,sat.",
        );
      return calendarTrigger(timeArgs, { kind: "weekly", days });
    }
    case "--monthly": {
      const [value, ...timeArgs] = args;
      if (!value || !/^\d+(?:,\d+)*$/u.test(value))
        throw new Error("Use comma-separated days of the month, such as 1,15.");
      return calendarTrigger(timeArgs, {
        kind: "monthly",
        days: value.split(",").map(Number),
      });
    }
    default:
      throw new Error(
        "Choose one trigger: --at, --every, --daily, --weekly, or --monthly.",
      );
  }
}

type CommandOperation = Exclude<
  ScheduleOperation,
  { kind: "scope" | "claim" | "clear" | "finish" }
>;

function parseCommand(line: string): CommandOperation | undefined {
  const separator = /\s--(?:\s|$)/u.exec(line);
  const [, action, ...args] = line
    .slice(0, separator?.index)
    .trim()
    .split(/\s+/u);
  if (
    (action === undefined || action === "help" || action === "--help") &&
    !args.length &&
    !separator
  )
    return undefined;
  if (action === "add" || action === "edit") {
    const id = action === "edit" ? args.shift() : undefined;
    if (action === "edit" && (!id || id.startsWith("--")))
      throw new Error("Provide the schedule ID to edit.");
    if (!separator)
      throw new Error("Separate the trigger from the prompt with ' -- '.");
    const prompt = line.slice(separator.index + separator[0].length);
    const spec = validateScheduleSpec({ prompt, trigger: parseTrigger(args) });
    return id ? { kind: "edit", id, spec } : { kind: "add", spec };
  }
  if (action === "list" && !args.length && !separator) return { kind: "list" };
  if (
    action === "show" ||
    action === "pause" ||
    action === "resume" ||
    action === "remove"
  ) {
    const [id] = args;
    if (args.length === 1 && id && !id.startsWith("--") && !separator)
      return { kind: action, id };
    throw new Error(`Specify one schedule ID for /schedule ${action}.`);
  }
  throw new Error("Use a valid /schedule subcommand and arguments.");
}

function summarize(schedule: ScheduleView): string {
  const { id, spec, state, nextAt, pendingAt, recentRuns } = schedule;
  const [lastRun] = recentRuns;
  return [
    `${id} · ${state} · ${describeScheduleTrigger(spec.trigger)}`,
    state === "paused"
      ? "no next run until resumed"
      : nextAt
        ? `next ${nextAt}`
        : "no next run",
    ...(pendingAt ? [`pending ${pendingAt}`] : []),
    ...(lastRun ? [`last ${lastRun.status} (${lastRun.scheduledAt})`] : []),
  ].join(" · ");
}

function show(schedule: ScheduleView): string {
  const runs = schedule.recentRuns.map(
    (run) =>
      `  ${run.scheduledAt} · ${run.status}${run.reason ? ` · ${run.reason.replace(/\s+/gu, " ")}` : ""}`,
  );
  return [
    summarize(schedule),
    "Prompt:",
    ...schedule.spec.prompt.split(/\r?\n/u).map((line) => `  ${line}`),
    ...(runs.length ? ["Recent runs:", ...runs] : ["No recent runs."]),
  ].join("\n");
}

export async function handleScheduleCommand(
  line: string,
  request: (operation: ScheduleOperation) => Promise<ScheduleReply>,
): Promise<string> {
  let operation: CommandOperation | undefined;
  try {
    operation = parseCommand(line);
  } catch (error) {
    return terminalOutput(
      `${error instanceof Error ? error.message : String(error)}\n\n${usage}`,
    );
  }
  if (!operation) return usage;

  try {
    const { schedule, schedules } = await request(operation);
    switch (operation.kind) {
      case "list":
        return schedules?.length
          ? terminalOutput(schedules.map(summarize).join("\n"))
          : "No schedules in this session.";
      case "show":
        return terminalOutput(
          schedule ? show(schedule) : `Schedule ${operation.id} was not found.`,
        );
      case "remove":
        return terminalOutput(`Removed schedule ${operation.id}.`);
      case "add":
      case "edit":
      case "pause":
      case "resume": {
        if (!schedule) return "The schedule service returned no schedule.";
        const action = {
          add: "Created",
          edit: "Updated",
          pause: "Paused",
          resume: "Resumed",
        }[operation.kind];
        if (
          (operation.kind === "pause" && schedule.state !== "paused") ||
          (operation.kind === "resume" && schedule.state !== "enabled")
        )
          return terminalOutput(
            `Could not ${operation.kind} schedule ${summarize(schedule)}`,
          );
        return terminalOutput(`${action} schedule ${summarize(schedule)}`);
      }
    }
  } catch (error) {
    return terminalOutput(
      `Schedule ${operation.kind} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
