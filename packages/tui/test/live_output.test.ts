import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { Agent, AgentEvent } from "@axiom/harness";
import { attachConsoleSubscriber } from "../src/terminal/console_subscriber.ts";
import { LiveOutput } from "../src/terminal/interactive_input.ts";
import { formatToolEnd } from "../src/terminal/tool_activity.ts";

test("interactive reasoning survives reattachment, retries and final response corrections", () => {
  const output = new LiveOutput();
  output.attach(() => {});
  let emit!: (event: AgentEvent) => void;
  const agent = {
    subscribe(listener: typeof emit) {
      emit = listener;
      return () => {};
    },
  } as unknown as Agent;
  const sub = attachConsoleSubscriber(
    agent,
    (text) => output.write(text),
    true,
    (text) => output.writeMarkdown(text),
    () => output.beginConversationEntry(),
    (text, kind) => output.updateResponsePreview(text, kind),
  );
  const screen = () => output.render(90).map(stripTerminalSequences).join("\n");
  const usage = {
    rawPromptTokens: 0,
    netPromptTokens: 0,
    cachedTokens: 0,
    uncachedPromptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    effectiveBilledTokens: 0,
  };
  const response = {
    usage,
    latencyMs: 1,
    toolCalls: [],
    text: "Final answer",
    output: [
      {
        type: "reasoning",
        summary: [
          {
            type: "summary_text",
            text: "**First**\n" + "line\n".repeat(900) + "**Last**\nComplete",
          },
        ],
        encrypted_content: "HIDDEN",
      },
    ],
  };
  emit({ type: "turn_start", turn: 1 });
  emit({
    type: "reasoning_delta",
    turn: 1,
    kind: "summary",
    delta: "**First**\n" + "line\n".repeat(900),
    partIndex: 0,
  });
  emit({
    type: "reasoning_delta",
    turn: 1,
    kind: "summary",
    delta: "**Last**",
    partIndex: 1,
  });
  emit({ type: "text_delta", turn: 1, delta: "Draft answer" });
  const partial = screen();
  assert.match(
    partial,
    /Reasoning summary[\s\S]*First[\s\S]*Last[\s\S]*Draft answer/,
  );
  assert.equal(partial.match(/  line\n/g)?.length, 900);
  output.clear();
  sub.replayInFlight();
  assert.equal(screen(), partial);
  emit({ type: "model_response", turn: 1, response });
  sub.replayInFlight();
  emit({
    type: "turn_end",
    response,
    summary: { turn: 1, usage, latencyMs: 1, toolCalls: [] },
  });
  assert.match(screen(), /First[\s\S]*Last\n  Complete[\s\S]*Final answer/);
  assert.equal(screen().match(/Reasoning summary/g)?.length, 1);
  assert.doesNotMatch(screen(), /HIDDEN|Draft answer|\*\*/);
  output.clear();
  emit({ type: "turn_start", turn: 2 });
  emit({
    type: "reasoning_delta",
    turn: 2,
    kind: "summary",
    delta: "Preliminary",
  });
  emit({
    type: "model_retry",
    turn: 2,
    operation: "response",
    phase: "stream",
    reason: "retry",
    afterOutput: true,
    attempt: 1,
    maxRetries: 2,
    delayMs: 10,
    retryAt: 10,
  });
  emit({
    type: "reasoning_delta",
    turn: 2,
    kind: "summary",
    delta: "Replaced",
  });
  emit({ type: "text_delta", turn: 2, delta: "Final answer" });
  emit({
    type: "model_response",
    turn: 2,
    response: {
      ...response,
      output: [
        {
          type: "reasoning",
          content: [{ type: "reasoning_text", text: "Late text" }],
        },
      ],
    },
  });
  const visible = screen();
  assert.match(
    visible,
    /Preliminary[\s\S]*interrupted[\s\S]*Thinking[\s\S]*Late text[\s\S]*Final answer/,
  );
  assert.equal(visible.match(/Final answer/g)?.length, 1);
  assert.doesNotMatch(visible, /Replaced/);
  sub.unsubscribe();
});

test("streaming output wraps long text and keeps the tail visible", () => {
  const output = new LiveOutput();
  let renders = 0;
  output.attach(() => {
    renders++;
  });
  const message = `BEGIN_${"x".repeat(180)}_VISIBLE_TAIL_MARKER`;
  output.write(message.slice(0, 45));
  output.write(message.slice(45));
  const lines = output.render(40);
  assert.ok(lines.length > 1);
  assert.ok(lines.every((line) => visibleWidth(line) <= 40));
  assert.equal(lines.map(stripTerminalSequences).join(""), message);
  assert.match(
    lines.map(stripTerminalSequences).join(""),
    /_VISIBLE_TAIL_MARKER$/,
  );
  assert.equal(renders, 2);
});

test("generated image results keep their indentation when saved paths wrap", () => {
  const output = new LiveOutput();
  output.attach(() => {});
  const images = ["a", "b", "c"].map((character) => {
    const id = `img_${character.repeat(24)}`;
    return {
      label: `Generated image ${id}. Saved to`,
      path: `/sessions/20261211_055210_e04014.jsonl.images/${id}.png`,
    };
  });
  const preview = images
    .map(({ label, path }) => `${label} ${path}`)
    .join("\n");
  output.write(
    formatToolEnd("generate_image", "", {
      isError: false,
      truncated: false,
      textChars: preview.length,
      imageCount: 3,
      imageBytes: 3,
      mimeTypes: ["image/png", "image/png", "image/png"],
      outputPreview: preview,
    }),
  );
  assert.deepEqual(
    output.render(160).slice(1).map(stripTerminalSequences),
    images.map(({ label, path }) => `  ${label} ${path}`),
  );
  assert.deepEqual(
    output.render(100).slice(1).map(stripTerminalSequences),
    images.flatMap(({ label, path }) => [`  ${label}`, `  ${path}`]),
  );
});

test("streaming output handles wide characters, ANSI styles, and terminal resize", () => {
  const output = new LiveOutput();
  output.attach(() => {});
  output.write(`\x1b[36m${"中文".repeat(20)}TAIL\x1b[0m\n`);
  for (const width of [12, 24]) {
    const lines = output.render(width);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.match(stripTerminalSequences(lines.at(-1)!), /TAIL/);
  }
});

test("streaming output keeps older content scrollable while preserving the newest content", () => {
  const output = new LiveOutput();
  output.attach(() => {});
  output.write(`${"old".repeat(20_000)}LATEST`);
  const lines = output.render(40);
  assert.ok(lines.length > 200);
  assert.match(lines[0]!, /^old/);
  assert.match(lines.at(-1)!, /LATEST/);
  assert.ok(lines.every((line) => visibleWidth(line) <= 40));

  output.write("\n");
  assert.match(output.render(40).at(-1)!, /LATEST/);
});

test("buffer rollover keeps emoji and ANSI sequences intact", () => {
  for (const content of [
    `${"x".repeat(20)}😀${"y".repeat(32767)}`,
    `${"x".repeat(20)}\x1b[36m${"y".repeat(32767)}\x1b[0m`,
  ]) {
    const output = new LiveOutput();
    output.attach(() => {});
    output.write(content);
    const visible = output
      .render(100)
      .map(stripTerminalSequences)
      .join("")
      .replaceAll("\n", "");
    assert.equal(visible, stripTerminalSequences(content));
    assert.doesNotMatch(visible, /\uFFFD/);
  }
});

test("streaming Markdown re-renders incomplete fragments without exposing markers", () => {
  const output = new LiveOutput();
  output.attach(() => {});
  output.writeMarkdown("  **Review");
  output.writeMarkdown("ing cancellation** and `exec_");
  output.writeMarkdown("command`\n");
  const rendered = output.render(80).join("\n");
  assert.equal(
    stripTerminalSequences(rendered),
    "  Reviewing cancellation and exec_command",
  );
  assert.doesNotMatch(rendered, /\*\*|`|\x1b\[(?:1|3)m/);
});

test("streamed and archived links use the session workspace", () => {
  const workspaceRoot = "/Users/name/Projects/codequest";
  const output = new LiveOutput(() => [workspaceRoot]);
  output.attach(() => {});
  output.writeMarkdown(
    `[新会话入口](${workspaceRoot}/packages/tui/src/cli.ts:1144)\n`,
  );
  const firstLine = () => stripTerminalSequences(output.render(100)[0]!);
  assert.equal(firstLine(), "新会话入口 (packages/tui/src/cli.ts:1144)");

  output.write("x".repeat(33_000));
  assert.equal(firstLine(), "新会话入口 (packages/tui/src/cli.ts:1144)");
});

test("streamed Markdown tables align CJK columns and wrap long cells on resize", () => {
  const output = new LiveOutput();
  output.attach(() => {});
  output.writeMarkdown(
    "  | 顺序 | 提交主题 | 范围 |\n  | --- | --- | --- |\n  | 1 | `feat: 中文` | 根目录 `package.json` 与相应测试。 |\n",
  );
  output.writeMarkdown(
    "  | 2 | `fix: tables` | 检查更长的文件路径 `src/terminal/terminal_markdown.ts` 和换行后的列边界。 |",
  );
  for (const width of [110, 64]) {
    const lines = output.render(width).map(stripTerminalSequences);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.ok(lines.some((line) => line.startsWith("  ┌")));
    assert.ok(lines.some((line) => line.startsWith("  └")));
    const body = lines.filter((line) => line.startsWith("  │"));
    assert.ok(body.length >= 3);
    assert.equal(new Set(body.map((line) => visibleWidth(line))).size, 1);
    assert.ok(lines.join("\n").includes("terminal_markdown.ts"));
    assert.ok(!lines.join("\n").includes("| ---"));
  }
  const narrow = output.render(36).map(stripTerminalSequences);
  assert.ok(narrow.every((line) => visibleWidth(line) <= 36));
  assert.ok(narrow.some((line) => line.includes("提交主题:")));
  assert.ok(narrow.some((line) => line.includes("范围:")));
  assert.ok(!narrow.some((line) => line.includes("| ---")));
});

test("conversation separator and formatted text fit a narrow terminal", () => {
  const output = new LiveOutput();
  output.attach(() => {});
  output.write(`  ${"─".repeat(30)}\n`);
  output.writeMarkdown("  1. **[P1] issue** at `edit.ts`\n");
  const lines = output.render(40);
  assert.ok(lines.every((line) => visibleWidth(line) <= 40));
  assert.match(stripTerminalSequences(lines[0]!), /^  ─+$/);
  assert.match(
    stripTerminalSequences(lines[1]!),
    /^  1\. \[P1\] issue at edit\.ts$/,
  );
});

test("wrapped code block lines keep their left rail in a narrow terminal", () => {
  const output = new LiveOutput();
  output.attach(() => {});
  output.writeMarkdown(
    "  ```text\n  用户 → 主 agent → delegate_task → 子 agent A\n  ```",
  );
  const lines = output.render(24).map(stripTerminalSequences);
  assert.equal(lines[0], "  │ text");
  assert.ok(lines.slice(1, -1).every((line) => line.startsWith("  │ ")));
  assert.equal(lines.at(-1), "  └─");
  assert.ok(lines.every((line) => visibleWidth(line) <= 24));
});

test("wrapped prose and numbered list items retain their reading indentation", () => {
  const output = new LiveOutput();
  output.attach(() => {});
  output.writeMarkdown(
    "  A long explanation about separate agents and their work\n  1. Delegate a long review to another agent and check the result",
  );
  const lines = output.render(24).map(stripTerminalSequences);
  assert.ok(lines.slice(0, 3).every((line) => line.startsWith("  ")));
  const numbered = lines.findIndex((line) => line.startsWith("  1. "));
  assert.ok(numbered >= 0);
  assert.ok(
    lines.slice(numbered + 1).every((line) => line.startsWith("     ")),
  );
  assert.ok(lines.every((line) => visibleWidth(line) <= 24));
});

test("conversation dividers follow streamed text and status output without empty rows", () => {
  const output = new LiveOutput();
  output.attach(() => {});
  output.write("  Question");
  output.beginConversationEntry();
  output.write("  ─────\n◈ Reasoning summary:\n");
  output.writeMarkdown("  Checking state");
  output.write("\n");
  output.beginConversationEntry();
  output.write("  ─────\n✦ Axiom:\n");
  output.writeMarkdown("  Answer");
  output.write("\n  · turn 1\n\n");
  output.beginConversationEntry();
  output.write("  ─────\n❯ You:\n  Next question");
  const visible = output.render(100).map(stripTerminalSequences).join("\n");
  assert.match(visible, /  Question\n  ─────\n◈ Reasoning summary:/);
  assert.match(visible, /  Checking state\n  ─────\n✦ Axiom:/);
  assert.match(visible, /  · turn 1\n  ─────\n❯ You:/);
});
