import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeUsage,
  type ModelResponse,
  type ToolCall,
  type UsageStats,
} from "@axiom/core";
import type { AgentEvent } from "@axiom/harness";
import {
  getCapabilities,
  setCapabilities,
  type Terminal,
  type TuiAltScreen,
} from "@earendil-works/pi-tui";
import { ImageDraft } from "../src/terminal/image_input.ts";
import {
  InteractiveTerminal,
  LiveOutput,
} from "../src/terminal/interactive_input.ts";
import { RunStatus } from "../src/terminal/run_status.ts";

function reportResponse(
  status: RunStatus,
  usage: Partial<UsageStats>,
  response: Partial<ModelResponse> = {},
): void {
  status.observe({
    type: "model_response",
    turn: 1,
    response: {
      text: null,
      output: [],
      toolCalls: [],
      latencyMs: 1000,
      ...response,
      usage: { ...normalizeUsage({}), ...usage },
    },
  });
}

test("run status reports TPS during tools and keeps the last rates while the next response is pending", () => {
  let now = 100;
  const status = new RunStatus(() => now);
  assert.equal(status.text(), "");
  status.start();
  now = 200;
  status.observe({ type: "turn_start", turn: 1 });
  assert.match(status.text(), /Waiting for model.*↓ pending/);
  now = 1200;
  status.observe({ type: "text_delta", turn: 1, delta: "x".repeat(80) });
  now = 2200;
  assert.match(status.text(), /Responding.*↓ pending/);
  now = 3200;
  reportResponse(
    status,
    { rawPromptTokens: 100, completionTokens: 60 },
    { latencyMs: 3000 },
  );
  status.observe({
    type: "tool_call_start",
    turn: 1,
    call: { id: "read", name: "read", argumentsJson: "{}" },
    args: {},
  });
  assert.match(status.text(), /Running read.*↓ ~20 tok\/s avg/);
  status.observe({ type: "turn_start", turn: 2 });
  assert.match(status.text(), /↓ last ~20 tok\/s avg/);
  status.finish();
  status.start();
  assert.match(status.text(), /↓ last ~20 tok\/s avg/);
  status.resetContext();
  assert.match(status.text(), /↓ pending/);
});

test("retry status counts down and clears on progress or run completion", () => {
  let now = 1000;
  const status = new RunStatus(() => now);
  status.start();
  const retry = {
    type: "model_retry",
    turn: 1,
    operation: "response",
    phase: "request",
    reason: "HTTP 429",
    attempt: 2,
    maxRetries: 10,
    delayMs: 8000,
    retryAt: 9000,
  } as const;
  status.observe(retry);
  assert.match(status.text(), /Retrying model in 8s \(2\/10\) · HTTP 429/);
  now = 8600;
  assert.match(status.text(), /Retrying model in 1s/);
  now = 9000;
  assert.match(status.text(), /Retrying model \(2\/10\)/);
  status.observe({
    type: "reasoning_delta",
    turn: 1,
    kind: "summary",
    delta: "Working",
  });
  assert.match(status.text(), /Thinking/);
  assert.doesNotMatch(status.text(), /Retrying/);
  status.observe({
    ...retry,
    operation: "compaction",
    phase: "stream",
    reason: "Stream ended early",
  });
  assert.match(status.text(), /Retrying context compaction/);
  status.observe({
    type: "run_end",
    summary: {
      wallTimeMs: 9000,
      turns: 0,
      hitMaxTurns: false,
      stopReason: "cancelled",
    },
  });
  assert.doesNotMatch(status.text(), /Retrying/);
});

test("status identifies a waiting user question and returns to tool activity", () => {
  const status = new RunStatus(() => 1000);
  status.start();
  status.observe({
    type: "tool_call_start",
    turn: 1,
    call: { id: "q", name: "request_user_input", argumentsJson: "{}" },
    args: {},
  });
  status.setWaitingForUser(true);
  assert.match(status.text(), /Waiting for your choice/);
  status.setWaitingForUser(false);
  assert.match(status.text(), /Running request_user_input/);
});

test("large token rates use compact decimal units", () => {
  let now = 0;
  const status = new RunStatus(() => now);
  status.start();
  status.observe({ type: "turn_start", turn: 1 });
  now = 1000;
  reportResponse(
    status,
    { rawPromptTokens: 22496, completionTokens: 22496 },
    { latencyMs: 1000 },
  );
  status.finish();
  assert.match(status.text(), /↓ ~22\.4k tok\/s avg/);
});

test("a late burst of streamed output uses the full request time for TPS", () => {
  let now = 0;
  const status = new RunStatus(() => now);
  status.start();
  status.observe({ type: "turn_start", turn: 1 });
  now = 4428;
  status.observe({ type: "text_delta", turn: 1, delta: "answer" });
  now = 4491;
  reportResponse(
    status,
    { rawPromptTokens: 27467, completionTokens: 184 },
    { latencyMs: 4491 },
  );
  assert.match(status.text(), /↓ ~41 tok\/s avg/);
  status.observe({ type: "turn_start", turn: 2 });
  assert.match(status.text(), /↓ last ~41 tok\/s avg/);
});

test("missing usage or elapsed time does not produce a rate", () => {
  const status = new RunStatus(() => 1000);
  status.start();
  reportResponse(status, { rawPromptTokens: 1000 }, { latencyMs: 1000 });
  assert.match(status.text(), /↓ unavailable/);
  reportResponse(
    status,
    { rawPromptTokens: 1000, completionTokens: 100 },
    { latencyMs: 0 },
  );
  assert.match(status.text(), /↓ unavailable/);
});

test("output average includes reported reasoning and tool tokens", () => {
  const status = new RunStatus(() => 1000);
  status.start();
  status.observe({ type: "turn_start", turn: 1 });
  reportResponse(
    status,
    { rawPromptTokens: 1000, completionTokens: 500, reasoningTokens: 400 },
    {
      latencyMs: 5000,
      toolCalls: [{ id: "read", name: "read", argumentsJson: "{}" }],
    },
  );
  assert.match(status.text(), /↓ ~100 tok\/s avg/);
});

test("context status shows counting and compaction progress without stale rates", () => {
  const status = new RunStatus(() => 1000);
  status.start();
  status.observe({ type: "turn_start", turn: 1 });
  status.observe({
    type: "context_activity",
    turn: 1,
    activity: { kind: "counting", status: "started" },
  });
  assert.match(status.text(), /Counting context.*↓ pending/);
  status.observe({
    type: "context_activity",
    turn: 1,
    activity: { kind: "counting", status: "finished" },
  });
  status.observe({
    type: "context_activity",
    turn: 1,
    activity: {
      kind: "compaction",
      mode: "client",
      status: "started",
      completedChunks: 0,
      totalChunks: 3,
    },
  });
  assert.match(status.text(), /Compacting context · client · batches 0\/3/);
  status.observe({
    type: "context_activity",
    turn: 1,
    activity: {
      kind: "compaction",
      mode: "client",
      status: "progress",
      completedChunks: 1,
      totalChunks: 3,
    },
  });
  assert.match(status.text(), /Compacting context · client · batches 1\/3/);
  status.observe({
    type: "context_activity",
    turn: 1,
    activity: { kind: "compaction", mode: "client", status: "completed" },
  });
  status.observe({
    type: "context_activity",
    turn: 1,
    activity: { kind: "compaction", mode: "server", status: "started" },
  });
  assert.match(status.text(), /Compacting context · server/);
  status.observe({
    type: "context_activity",
    turn: 1,
    activity: { kind: "compaction", mode: "server", status: "completed" },
  });
  assert.doesNotMatch(status.text(), /Compacting context/);
});

test("context occupancy follows each model request and the current model window", () => {
  const status = new RunStatus(() => 1000);
  status.start();
  status.observe({ type: "turn_start", turn: 1 });
  assert.match(status.text(200_000), /↓ pending · ctx \?\/200k$/);
  status.observe({
    type: "context_usage",
    turn: 1,
    inputTokens: 12_340,
    exact: true,
  });
  assert.match(status.text(200_000), /↓ pending · ctx ~12\.3k\/200k$/);
  reportResponse(status, { rawPromptTokens: 12_500, completionTokens: 300 });
  assert.match(status.text(48_000), /tok\/s avg · ctx ~12\.8k\/48k$/);
  status.observe({ type: "turn_start", turn: 2 });
  assert.match(
    status.text(48_000),
    /↓ last ~300 tok\/s avg · ctx last ~12\.8k\/48k$/,
  );
  status.observe({
    type: "context_usage",
    turn: 2,
    inputTokens: 439_900,
    exact: false,
  });
  assert.match(status.text(48_000), /ctx last ~12\.8k\/48k$/);
  status.observe({
    type: "context_usage",
    turn: 2,
    inputTokens: 13_200,
    exact: false,
    basedOnUsage: true,
  });
  assert.match(status.text(48_000), /ctx last ~13\.2k\/48k$/);
  status.observe({
    type: "context_usage",
    turn: 2,
    inputTokens: 2_000,
    exact: true,
  });
  assert.match(status.text(48_000), /ctx ~2k\/48k$/);
  status.observe({
    type: "context_activity",
    turn: 2,
    activity: { kind: "compaction", mode: "client", status: "completed" },
  });
  assert.match(status.text(48_000), /ctx \?\/48k$/);
  status.resetContext();
  assert.match(status.text(48_000), /ctx \?\/48k$/);
});

test("the status bar distinguishes ultrafast from fast and priority", () => {
  const status = new RunStatus(() => 1000);
  status.start();
  status.observe({
    type: "context_usage",
    turn: 1,
    inputTokens: 258_600,
    exact: false,
    basedOnUsage: true,
  });
  assert.match(
    status.text(500_000, "fast"),
    / · ctx last ~258\.6k\/500k · fast$/,
  );
  assert.match(
    status.text(500_000, "priority"),
    / · ctx last ~258\.6k\/500k · fast$/,
  );
  assert.match(
    status.text(500_000, "ultrafast"),
    / · ctx last ~258\.6k\/500k · ultrafast$/,
  );
  assert.match(status.text(500_000, "default"), / · ctx last ~258\.6k\/500k$/);
});

test("inline compaction clears the prior context estimate until fresh usage arrives", () => {
  const status = new RunStatus(() => 1000);
  status.start();
  status.observe({ type: "turn_start", turn: 1 });
  status.observe({
    type: "context_usage",
    turn: 1,
    inputTokens: 20_000,
    exact: true,
  });
  reportResponse(
    status,
    { rawPromptTokens: 20_100, completionTokens: 100 },
    { output: [{ type: "compaction", encrypted_content: "opaque" }] },
  );
  assert.match(status.text(48_000), /ctx \?\/48k$/);
});

test("parallel tool activity remains visible until each call ends", () => {
  let now = 0;
  const status = new RunStatus(() => now);
  status.start();
  status.observe({ type: "turn_start", turn: 1 });
  const call = (id: string, name: string) => ({
    id,
    name,
    argumentsJson: "{}",
  });
  status.observe({
    type: "tool_call_start",
    turn: 1,
    call: call("a", "read"),
    args: {},
  });
  now = 1000;
  status.observe({
    type: "tool_call_start",
    turn: 1,
    call: call("b", "web_fetch"),
    args: {},
  });
  assert.match(status.text(), /Running read, web_fetch \(2\)/);
  status.observe({
    type: "tool_execution_end",
    turn: 1,
    call: call("b", "web_fetch"),
  });
  assert.match(status.text(), /Running read/);
  assert.deepEqual(status.activeCalls(), [
    { callId: "a", name: "read", elapsedSeconds: 1 },
  ]);
  status.observe({
    type: "tool_call_end",
    turn: 1,
    call: call("b", "web_fetch"),
    summary: {},
  } as AgentEvent);
  assert.match(status.text(), /Running read/);
  status.observe({
    type: "tool_execution_end",
    turn: 1,
    call: call("a", "read"),
  });
  assert.match(status.text(), /Working/);
  assert.equal(status.activeCalls().length, 0);
  status.finish();
  assert.equal(status.activeCalls().length, 0);
});

test("task checklist stays above status and completed tasks expire after 15 seconds", () => {
  let now = 1000;
  const status = new RunStatus(() => now);
  status.setPlan({
    revision: 1,
    updatedAt: new Date(now).toISOString(),
    promptNumber: 1,
    plan: [
      { step: "Inspect files", status: "completed" },
      { step: "Verify", status: "in_progress" },
    ],
  });
  status.start();
  assert.deepEqual(status.planLines(80, 1), [
    "Plan: 1/2",
    "  ✓ 1. Inspect files",
    "  ● 2. Verify",
  ]);
  assert.equal(status.planLines(80, 2)[0], "Plan: 1/2 (previous)");
  assert.doesNotMatch(status.text(), /Plan|Verify/);
  status.finish();
  assert.match(status.text(), /Ready/);
  now += 10 * 60 * 1000;
  assert.equal(status.planLines(80).length, 3);

  status.setPlan({
    revision: 2,
    updatedAt: new Date(now).toISOString(),
    promptNumber: 2,
    plan: [
      { step: "Inspect files", status: "completed" },
      { step: "Verify", status: "completed" },
    ],
  });
  now += 15_000 - 1;
  assert.equal(status.planLines(80).length, 3);
  now++;
  assert.deepEqual(status.planLines(80), []);

  status.setPlan({
    revision: 3,
    updatedAt: new Date(now).toISOString(),
    promptNumber: 3,
    plan: [{ step: "New task", status: "pending" }],
  });
  now += 6 * 60 * 1000;
  assert.deepEqual(status.planLines(80), ["Plan: 0/1", "  ○ 1. New task"]);
  status.setPlan({
    revision: 4,
    updatedAt: new Date(now).toISOString(),
    promptNumber: 3,
    plan: [{ step: "New task", status: "completed" }],
  });
  now += 15_000;
  assert.deepEqual(status.planLines(80), []);
});

test("each plan update replaces the displayed steps, including after restoring history", () => {
  let now = 1000;
  const status = new RunStatus(() => now);
  const snapshot = (
    revision: number,
    steps: Array<{
      step: string;
      status: "completed" | "pending" | "in_progress";
    }>,
  ) => ({
    revision,
    updatedAt: new Date(now).toISOString(),
    promptNumber: 1,
    plan: steps,
  });
  const first = snapshot(1, [
    { step: "Inspect", status: "completed" },
    { step: "Review", status: "in_progress" },
    { step: "Ship", status: "pending" },
  ]);
  status.setPlan(first);
  now += 1000;
  const next = snapshot(2, [
    { step: "Check files", status: "completed" },
    { step: "Run tests", status: "completed" },
    { step: "Report", status: "completed" },
  ]);
  status.setPlan(next);
  assert.deepEqual(status.planLines(80), [
    "Plan: 3/3",
    "  ✓ 1. Check files",
    "  ✓ 2. Run tests",
    "  ✓ 3. Report",
  ]);
  status.setPlan(first);
  assert.equal(status.planLines(80)[0], "Plan: 3/3");

  const restored = new RunStatus(() => now);
  restored.setPlanHistory([first, next]);
  assert.deepEqual(restored.planLines(80), status.planLines(80));
  now += 15_000;
  assert.deepEqual(status.planLines(80), []);
  assert.deepEqual(restored.planLines(80), []);

  const replacement = snapshot(3, [
    { step: "New task", status: "in_progress" },
  ]);
  status.setPlan(replacement);
  assert.deepEqual(status.planLines(80), ["Plan: 0/1", "  ● 1. New task"]);
  status.setPlan(snapshot(4, []));
  assert.deepEqual(status.planLines(80), []);
});

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const nextPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAADklEQVR4nGPocGFw6QAABM4BmRlRPAkAAAAASUVORK5CYII=";
const imageCall = { id: "image", name: "generate_image", argumentsJson: "{}" };

function previewEvent(
  index = 0,
  data = png,
  call = imageCall,
): Extract<AgentEvent, { type: "tool_image_preview" }> {
  return {
    type: "tool_image_preview",
    turn: 1,
    call,
    preview: {
      index,
      image: {
        kind: "image",
        mimeType: "image/png",
        payload: { kind: "inline", encoding: "base64", data },
      },
    },
  };
}

function startTool(status: RunStatus, call: ToolCall = imageCall): void {
  status.observe({ type: "tool_call_start", turn: 1, call, args: {} });
}

test("image preview follows the active tool and clears at lifecycle boundaries", () => {
  const status = new RunStatus(() => 0);
  status.observe(previewEvent());
  assert.equal(status.imagePreview, undefined);
  status.start();
  status.observe({ type: "turn_start", turn: 1 });
  status.observe(previewEvent());
  assert.equal(status.imagePreview, undefined);

  startTool(status);
  status.observe(previewEvent());
  const first = status.imagePreview;
  assert.ok(first);
  assert.match(status.text(), /Image preview 1 · Running generate_image/);

  const parallelCall = { ...imageCall, id: "parallel" };
  startTool(status, parallelCall);
  status.observe(previewEvent(0, nextPng, parallelCall));
  const latest = status.imagePreview;
  assert.ok(latest);
  assert.notEqual(latest, first);
  status.observe({ type: "tool_execution_end", turn: 1, call: imageCall });
  assert.equal(status.imagePreview, latest);
  status.observe({ type: "tool_execution_end", turn: 1, call: parallelCall });
  assert.equal(status.imagePreview, undefined);

  const endEvents: AgentEvent[] = [
    {
      type: "tool_call_end",
      turn: 1,
      call: imageCall,
      summary: {
        isError: false,
        truncated: false,
        textChars: 0,
        imageCount: 1,
        imageBytes: 100,
        mimeTypes: ["image/png"],
      },
    },
    { type: "turn_start", turn: 2 },
    {
      type: "run_end",
      summary: {
        wallTimeMs: 0,
        turns: 1,
        hitMaxTurns: false,
        stopReason: "cancelled",
      },
    },
  ];
  for (const end of endEvents) {
    status.start();
    startTool(status);
    status.observe(previewEvent());
    assert.ok(status.imagePreview);
    status.observe(end);
    status.observe(previewEvent(1));
    assert.equal(status.imagePreview, undefined);
    assert.doesNotMatch(status.text(), /Image preview/);
  }

  status.start();
  startTool(status);
  status.observe(previewEvent());
  assert.ok(status.imagePreview);
  status.finish();
  assert.equal(status.imagePreview, undefined);
});

class PreviewTerminal implements Terminal {
  columns = 80;
  rows = 24;
  kittyProtocolActive = false;
  readonly writes: string[] = [];
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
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

function previewSession(status: RunStatus, terminal: PreviewTerminal) {
  const output = new LiveOutput();
  const input = new InteractiveTerminal(
    output,
    {
      header: () => "test session",
      imagePreview: () => status.imagePreview,
      status: (showImagePreview) =>
        status.text(undefined, undefined, showImagePreview),
    },
    terminal,
  );
  void input.read(new ImageDraft(), "current draft", true);
  output.write("Conversation\n");
  const { tui } = input as unknown as { tui: TuiAltScreen };
  return { input, output, tui };
}

test("fullscreen Kitty previews use bounded rows and replace the same image slot", () => {
  const capabilities = getCapabilities();
  setCapabilities({ ...capabilities, images: "kitty" });
  const status = new RunStatus(() => 0);
  const terminal = new PreviewTerminal();
  const { input, output, tui } = previewSession(status, terminal);
  const upload = /\x1b_Ga=T,[^;]*,r=(\d+),i=(\d+);([^\x1b]+)/u;
  try {
    status.start();
    startTool(status);
    status.observe(previewEvent());
    tui.renderNow();
    const screen = tui.getScreenLines().join("\n");
    assert.match(screen, /current draft/);
    assert.match(screen, /Conversation/);
    assert.match(screen, /Image preview 1/);
    const first = terminal.writes.join("").match(upload);
    assert.ok(first);
    assert.ok(Number(first[1]) >= 3 && Number(first[1]) <= 8);
    assert.equal(first[3], png);

    terminal.writes.length = 0;
    tui.renderNow();
    assert.doesNotMatch(terminal.writes.join(""), upload);

    terminal.writes.length = 0;
    status.observe(previewEvent(1, nextPng));
    tui.renderNow();
    const updated = terminal.writes.join("");
    assert.match(updated, /\x1b_Ga=d,d=a,/u);
    const second = updated.match(upload);
    assert.ok(second);
    assert.equal(second[2], first[2]);
    assert.equal(second[3], nextPng);
    assert.ok(!tui.getScreenLines().join("\n").includes(png));

    terminal.writes.length = 0;
    terminal.rows = 8;
    tui.renderNow();
    const compact = tui.getScreenLines().join("\n");
    assert.match(compact, /Image preview 2/);
    assert.match(compact, /current draft/);
    assert.doesNotMatch(compact, upload);
    assert.match(terminal.writes.join(""), /\x1b_Ga=d,d=a,/u);

    terminal.rows = 24;
    tui.renderNow();
    terminal.writes.length = 0;
    status.observe({ type: "tool_execution_end", turn: 1, call: imageCall });
    tui.renderNow();
    assert.match(terminal.writes.join(""), /\x1b_Ga=d,d=a,/u);
    assert.doesNotMatch(
      tui.getScreenLines().join("\n"),
      /Image preview|iVBORw0KGgo/,
    );

    startTool(status);
    status.observe(previewEvent());
    tui.renderNow();
    terminal.writes.length = 0;
    input.close();
    assert.doesNotMatch(terminal.writes.join(""), /Image preview|iVBORw0KGgo/);
    assert.doesNotMatch(
      output.render(80).join("\n"),
      /Image preview|iVBORw0KGgo/,
    );
  } finally {
    input.close();
    setCapabilities(capabilities);
  }
});

for (const protocol of [null, "iterm2"] as const) {
  test(`fullscreen ${protocol ?? "plain"} terminals use text preview progress`, () => {
    const capabilities = getCapabilities();
    setCapabilities({ ...capabilities, images: protocol });
    const status = new RunStatus(() => 0);
    const terminal = new PreviewTerminal();
    const { input, tui } = previewSession(status, terminal);
    try {
      status.start();
      startTool(status);
      status.observe(previewEvent());
      tui.renderNow();
      assert.match(
        tui.getScreenLines().join("\n"),
        /Image preview 1 · Running generate_image/,
      );
      assert.doesNotMatch(
        terminal.writes.join(""),
        /\x1b_Ga=T|\x1b\]1337;File=|iVBORw0KGgo/u,
      );
    } finally {
      input.close();
      setCapabilities(capabilities);
    }
  });
}
