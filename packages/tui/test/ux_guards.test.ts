import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { isServiceTier, serviceTiers } from "../src/app/args.ts";
import {
  renderHeaderBar,
  renderSessionStatusPanel,
  sanitizeSingleLine,
} from "../src/terminal/interactive_input_render.ts";
import { LiveOutput, TerminalTheme } from "../src/terminal/live_output.ts";

test("isServiceTier accepts only known ServiceTier values", () => {
  for (const tier of serviceTiers) {
    assert.equal(isServiceTier(tier), true, `expected ${tier} to be valid`);
  }
  for (const bad of ["", "turbo", "FAST", "priority ", "ultra"]) {
    assert.equal(isServiceTier(bad), false, `expected '${bad}' to be invalid`);
  }
});

test("sanitizeSingleLine strips ANSI escapes, OSC sequences, and control chars", () => {
  const dirty = "\x1b]52;c;ZGF0YQ==\x07\x1b[31merr\x1b[0m\roverwrite\x00ok";
  const clean = sanitizeSingleLine(dirty);
  assert.equal(clean.includes("\x1b"), false);
  assert.equal(clean.includes("\r"), false);
  assert.equal(clean.includes("\x00"), false);
  assert.match(clean, /err overwrite ok/);
});

test("renderHeaderBar handles ultra-narrow widths without throwing RangeError", () => {
  const theme = new TerminalTheme();
  for (const width of [0, 1, 2, 5, 10, 18, 33, 40, 120]) {
    const lines = renderHeaderBar(
      { header: () => "proj\r\x1b[2J中文标题" },
      theme,
      true,
      true,
      24,
      width,
    );
    for (const line of lines) {
      assert.ok(
        visibleWidth(line) <= width,
        `width ${width}: line exceeded width (${visibleWidth(line)})`,
      );
      assert.equal(stripTerminalSequences(line).includes("\r"), false);
    }
  }
});

test("renderSessionStatusPanel sanitizes status text and respects terminal width", () => {
  const lines = renderSessionStatusPanel(
    { status: () => "Running\x1b]0;title\x07\rfake status 宽字符测试" },
    true,
    24,
    24,
  );
  assert.ok(lines.length >= 2);
  for (const line of lines) {
    assert.ok(
      visibleWidth(line) <= 24,
      `expected width <= 24, got ${visibleWidth(line)}`,
    );
    const plain = stripTerminalSequences(line);
    assert.equal(plain.includes("\r"), false);
    assert.equal(plain.includes("title"), false);
  }
});

test("reasoning summary strips terminal controls before rendering or relaying and keeps line breaks", () => {
  const dirty =
    "step\x1b[31m1\x1b[0m\rspoof\r\n\x1b]52;c;SECRET\x07\x1b_GBYTES\x1b\\next\x9b2J";
  const output = new LiveOutput();
  output.updateResponsePreview(dirty, "summary");
  const lines = output.render(60);
  assert.deepEqual(lines.slice(-2), ["  step1spoof", "  next"]);
  let event;
  output.setRelay((value) => {
    event = value;
  });
  output.updateResponsePreview(dirty, "summary");
  assert.deepEqual(event, {
    type: "preview_delta",
    kind: "summary",
    text: "step1spoof\nnext",
  });
});
