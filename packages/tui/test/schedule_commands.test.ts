import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ToolRegistry, type ToolContext } from "@axiom/core";
import type {
  ScheduleOperation,
  ScheduleReview,
  ScheduleSpec,
  ScheduleTrigger,
  ScheduleView,
} from "@axiom/harness/schedules";
import { createProposeScheduleTool } from "@axiom/harness/schedules/proposal_tool";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";
import { handleScheduleCommand } from "../src/app/schedule_commands.ts";
import { ImageDraft } from "../src/terminal/image_input.ts";
import {
  InteractiveTerminal,
  LiveOutput,
} from "../src/terminal/interactive_input.ts";

const nextAt = "2099-02-01T14:00:00.000Z";
const prompt =
  'Check "build notes" and $(example) -- this stays literal.\n  Include the current summary.';
const spec: ScheduleSpec = {
  prompt,
  trigger: { kind: "interval", everyMs: 1_800_000 },
};
const schedule: ScheduleView = {
  id: "a1b2c3d4e5f6",
  spec,
  state: "enabled",
  nextAt,
  recentRuns: [],
};

const triggerCases: [string, ScheduleTrigger][] = [
  ["--at 2099-02-01T09:00:00-05:00", { kind: "once", at: nextAt }],
  ["--every 30m", { kind: "interval", everyMs: 1_800_000 }],
  [
    "--daily 09:00 --tz America/New_York",
    {
      kind: "calendar",
      time: "09:00",
      timeZone: "America/New_York",
      on: { kind: "daily" },
    },
  ],
  [
    "--weekly Wed,mon 09:00 --tz America/New_York",
    {
      kind: "calendar",
      time: "09:00",
      timeZone: "America/New_York",
      on: { kind: "weekly", days: [1, 3] },
    },
  ],
  [
    "--monthly 1,15 09:00 --tz America/New_York",
    {
      kind: "calendar",
      time: "09:00",
      timeZone: "America/New_York",
      on: { kind: "monthly", days: [1, 15] },
    },
  ],
];

test("schedule add accepts all triggers and passes literal multiline prompt text", async () => {
  for (const [flags, trigger] of triggerCases) {
    const result = await handleScheduleCommand(
      `/schedule add ${flags} -- ${prompt}`,
      async (operation) => {
        assert.deepEqual(operation, { kind: "add", spec: { trigger, prompt } });
        return { schedule: { ...schedule, spec: { trigger, prompt } } };
      },
    );
    assert.match(result, /Created schedule a1b2c3d4e5f6/);
    assert.ok(result.includes(`next ${nextAt}`));
  }
});

test("schedule help and malformed commands never request a mutation", async () => {
  const invalid = [
    "/schedule add --every 30m",
    "/schedule add --every 30m --   ",
    "/schedule add --every 1.5m -- prompt",
    "/schedule add --at 2099-02-01T09:00 -- prompt",
    "/schedule add --daily 09:00 -- prompt",
    "/schedule add --weekly mon,funday 09:00 --tz UTC -- prompt",
    "/schedule add --monthly 32 09:00 --tz UTC -- prompt",
    "/schedule add --every 30m --daily 09:00 --tz UTC -- prompt",
    "/schedule edit --every 30m -- prompt",
    "/schedule list extra",
    "/schedule remove",
    "/schedule show extra args",
  ];
  const operations: ScheduleOperation[] = [];
  const request = async (operation: ScheduleOperation) => {
    operations.push(operation);
    return {};
  };
  for (const line of ["/schedule", "/schedule --help", ...invalid]) {
    assert.match(
      await handleScheduleCommand(line, request),
      /Usage: \/schedule add/,
      line,
    );
  }
  assert.deepEqual(operations, []);
});

test("schedule management reports status and dispatches session operations", async () => {
  const operations: ScheduleOperation[] = [];
  const request = async (operation: ScheduleOperation) => {
    operations.push(operation);
    switch (operation.kind) {
      case "list":
        return { schedules: [schedule] };
      case "show":
        return {
          schedule: {
            ...schedule,
            recentRuns: [
              {
                id: "run",
                scheduledAt: nextAt,
                startedAt: nextAt,
                status: "failed" as const,
                reason: "Test reason",
              },
            ],
          },
        };
      case "pause":
        return { schedule: { ...schedule, state: "paused" as const } };
      default:
        return { schedule };
    }
  };

  const list = await handleScheduleCommand("/schedule list", request);
  assert.match(list, /a1b2c3d4e5f6 · enabled · Every 30 minutes/);
  const shown = await handleScheduleCommand(
    `/schedule show ${schedule.id}`,
    request,
  );
  assert.match(shown, /Prompt:\n  Check "build notes"/);
  assert.match(shown, /\n    Include the current summary\./);
  assert.match(shown, /failed · Test reason/);
  assert.match(
    await handleScheduleCommand(
      `/schedule edit ${schedule.id} --every 2h -- New prompt`,
      request,
    ),
    /Updated schedule/,
  );
  assert.match(
    await handleScheduleCommand(`/schedule pause ${schedule.id}`, request),
    /Paused schedule.*no next run until resumed/,
  );
  assert.match(
    await handleScheduleCommand(`/schedule resume ${schedule.id}`, request),
    /Resumed schedule.*enabled/,
  );
  assert.match(
    await handleScheduleCommand(`/schedule remove ${schedule.id}`, request),
    /Removed schedule/,
  );
  assert.deepEqual(operations, [
    { kind: "list" },
    { kind: "show", id: schedule.id },
    {
      kind: "edit",
      id: schedule.id,
      spec: {
        trigger: { kind: "interval", everyMs: 7_200_000 },
        prompt: "New prompt",
      },
    },
    { kind: "pause", id: schedule.id },
    { kind: "resume", id: schedule.id },
    { kind: "remove", id: schedule.id },
  ]);
  assert.equal(
    await handleScheduleCommand("/schedule list", async () => ({
      schedules: [],
    })),
    "No schedules in this session.",
  );
  assert.match(
    await handleScheduleCommand(
      `/schedule resume ${schedule.id}`,
      async () => ({ schedule: { ...schedule, state: "completed" } }),
    ),
    /Could not resume schedule.*completed/,
  );
  assert.equal(
    await handleScheduleCommand("/schedule show missing", async () => {
      throw new Error("Schedule missing was not found.");
    }),
    "Schedule show failed: Schedule missing was not found.",
  );
});

test("proposal tool registers, validates before confirmation, and forwards the call ID and signal", async () => {
  const signal = new AbortController().signal;
  const context: ToolContext = {
    connectedDirs: [],
    tempDir: "",
    turn: 1,
    callId: "call-schedule-1",
    signal,
  };
  const calls: Array<[ScheduleSpec, string, AbortSignal | undefined]> = [];
  const created = { status: "created" as const, id: schedule.id, nextAt };
  const declined = { status: "declined" as const, reason: "User declined." };
  const tool = createProposeScheduleTool(
    async (proposal, id, proposalSignal) => {
      calls.push([proposal, id, proposalSignal]);
      return id === context.callId ? created : declined;
    },
  );
  const registry = new ToolRegistry().register(tool);
  const execute = (value: unknown, ctx = context) =>
    registry.execute(tool.name, JSON.stringify(value), ctx);
  const invalid = await execute({
    ...spec,
    trigger: {
      kind: "calendar",
      time: "09:00",
      timeZone: "UTC",
      on: { kind: "weekly", days: [7] },
    },
  });
  assert.equal(invalid.result.isError, true);
  assert.match(String(invalid.result.content), /requires days from 0 to 6/);
  const withoutId = await execute(spec, { ...context, callId: undefined });
  assert.equal(
    JSON.parse(String(withoutId.result.content)).status,
    "unavailable",
  );
  assert.deepEqual(calls, []);

  for (const callId of [context.callId!, context.callId!, "different-call"]) {
    const { result } = await execute(spec, { ...context, callId });
    assert.deepEqual(
      JSON.parse(String(result.content)),
      callId === context.callId ? created : declined,
    );
  }
  assert.deepEqual(calls, [
    [spec, context.callId, signal],
    [spec, context.callId, signal],
    [spec, "different-call", signal],
  ]);
});

class ApprovalTerminal implements Terminal {
  columns = 60;
  rows = 13;
  kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  start(onInput: (data: string) => void): void {
    this.onInput = onInput;
  }
  send(data: string): void {
    this.onInput?.(data);
  }
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
}

test("schedule approval shows the exact future prompt with scrolling and preserves the draft", async () => {
  const terminal = new ApprovalTerminal();
  const output = new LiveOutput();
  const input = new InteractiveTerminal(output, {}, terminal);
  const draft = "draft to preserve\n".repeat(8) + "last draft line";
  const waiting = input.read(new ImageDraft(), draft, true);
  const controls = input as unknown as {
    tui: { getScreenLines(): string[] };
    editor: { getText(): string };
  };
  const screen = () =>
    controls.tui.getScreenLines().map(stripTerminalSequences).join("\n");
  const waitForScreen = async (text: string) => {
    for (
      const deadline = Date.now() + 1_000;
      !screen().includes(text) && Date.now() < deadline;
    )
      await delay(10);
    assert.ok(screen().includes(text), screen());
  };
  const request: ScheduleReview = {
    kind: "schedule",
    sessionId: "20990201_090000_abcdef",
    rule: "Every 30 minutes",
    nextAt,
    prompt: [
      "First prompt line",
      "w".repeat(72) + " end-of-wrapped-line",
      ...Array.from({ length: 18 }, (_, index) => `Prompt line ${index}`),
      "Final prompt line",
    ].join("\n"),
  };
  try {
    const approval = input.requestApproval(request);
    await waitForScreen("First prompt line");
    for (const detail of [
      "Schedule approval",
      request.sessionId,
      request.rule,
      request.nextAt,
    ])
      assert.ok(screen().includes(detail), screen());
    assert.ok(!screen().includes("Final prompt line"));
    await waitForScreen("end-of-wrapped-line");
    for (let index = 0; index < 30; index++) terminal.send("\x1b[B");
    await waitForScreen("Final prompt line");
    terminal.send("y");
    assert.equal(await approval, true);
    assert.match(
      output.render(68).map(stripTerminalSequences).join("\n"),
      /Schedule approved/,
    );
    assert.equal(controls.editor.getText(), draft);

    const declined = input.requestApproval(request);
    terminal.send("\r");
    assert.equal(await declined, false);
    const controller = new AbortController();
    const cancelled = input.requestApproval(request, controller.signal);
    controller.abort();
    assert.equal(await cancelled, false);
  } finally {
    input.close();
    await waiting;
  }
});
