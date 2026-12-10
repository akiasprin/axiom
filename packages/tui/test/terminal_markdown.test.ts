import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { renderMarkdownText } from "../src/terminal/terminal_markdown.ts";

test("terminal Markdown uses color without bold or italic terminal styles", () => {
  const rendered = renderMarkdownText(
    "# Findings\n1. **[P1] Command returned**; use `exec_command`.\n*Next step*",
  );
  assert.equal(
    stripTerminalSequences(rendered),
    "Findings\n1. [P1] Command returned; use exec_command.\nNext step",
  );
  assert.match(rendered, /\x1b\[(?:33|35|36)m/);
  assert.doesNotMatch(rendered, /\x1b\[(?:1|3)m/);
});

test("local source links show the file and line without the full path", () => {
  const rendered = renderMarkdownText(
    "[command_runner.ts](/Users/name/project/command_runner.ts:84) and [guide](https://example.com/guide)",
  );
  assert.equal(
    stripTerminalSequences(rendered),
    "command_runner.ts:84 and guide ↗ example.com",
  );
  assert.doesNotMatch(rendered, /\/Users\/name/);
});

test("relative file links show like absolute links to the same file", () => {
  const root = "/Users/name/Projects/codequest";
  const rendered = renderMarkdownText(
    `[cache.ts](src/cache.ts:8) [cache.ts](${root}/src/cache.ts:8) [cache.ts](src/cache.ts:8-16)\n` +
      `[report.md](docs/report.md) [report.md](${root}/docs/report.md)\n` +
      "[Setup](docs/guide.md#setup) [mail](mailto:team@example.com)",
    100,
    [root],
  );
  assert.equal(
    stripTerminalSequences(rendered),
    "cache.ts:8 cache.ts:8 cache.ts:8-16\n" +
      "report.md (docs/report.md) report.md (docs/report.md)\n" +
      "Setup (docs/guide.md#setup) mail (mailto:team@example.com)",
  );
});

test("descriptive source links use the workspace-relative path and keep the line", () => {
  const workspaceRoot = "/Users/name/Projects/codequest";
  const target =
    "packages/tui/src/feature/diagnostics/check_command_runner.ts:1144";
  const rendered = renderMarkdownText(
    `[新会话入口](${workspaceRoot}/${target})`,
    100,
    [workspaceRoot],
  );
  assert.equal(stripTerminalSequences(rendered), `新会话入口 (${target})`);
});

test("angle-bracket file destinations can contain spaces and parentheses", () => {
  const workspaceRoot = "/Users/name/My Projects/codequest";
  const rendered = renderMarkdownText(
    `[入口](<${workspaceRoot}/src/cli (debug.ts:42>)`,
    100,
    [workspaceRoot],
  );
  assert.equal(stripTerminalSequences(rendered), "入口 (src/cli (debug.ts:42)");
});

test("file links outside the workspace show their full path", () => {
  const workspaceRoot = "/Users/name/Projects/codequest";
  const target = `${workspaceRoot}-other/packages/tui/src/terminal/terminal_markdown.ts:22`;
  const rendered = renderMarkdownText(`[入口](${target})`, 100, [
    workspaceRoot,
  ]);
  assert.equal(stripTerminalSequences(rendered), `入口 (${target})`);
});

test("multiple connected directories distinguish identical relative paths", () => {
  const root = "/Users/name/Projects/codequest";
  const nested = `${root}/packages/tui`;
  const other = "/Users/name/Projects/other";
  const rendered = renderMarkdownText(
    `[入口](${nested}/src/cli.ts:1144)\n[cli.ts](${other}/src/cli.ts:42)\n[配置](${root}/package.json)`,
    100,
    [root, nested, other],
  );
  assert.equal(
    stripTerminalSequences(rendered),
    "入口 (tui/src/cli.ts:1144)\nother/src/cli.ts:42\n配置 (codequest/package.json)",
  );
});

test("connected directories with the same name show their full path", () => {
  const root = "/Users/name/Projects/codequest";
  const other = "/Users/name/worktrees/codequest";
  const target = `${root}/packages/tui/src/cli.ts:1144`;
  const rendered = renderMarkdownText(`[入口](${target})`, 100, [root, other]);
  assert.equal(stripTerminalSequences(rendered), `入口 (${target})`);
});

test("inline links keep separate labels and balanced URL parentheses", () => {
  const rendered = stripTerminalSequences(
    renderMarkdownText("[a] and [b](https://example.com/Foo_(bar))"),
  );
  assert.equal(rendered, "[a] and b ↗ example.com");
});

test("math multiplication signs remain literal", () => {
  assert.equal(
    stripTerminalSequences(renderMarkdownText("2 * 3 * 4 and *emphasis*")),
    "2 * 3 * 4 and emphasis",
  );
});

test("lists, quotes, and code fences remain readable", () => {
  const rendered = renderMarkdownText(
    "- first\n> context\n```ts\nconst a = **literal**;\n```\n---",
  );
  assert.equal(
    stripTerminalSequences(rendered),
    "• first\n│ context\n│ ts\n│ const a = **literal**;\n└─\n────────",
  );
});

test("indented code fences keep opening, content, and closing rails aligned", () => {
  const rendered = renderMarkdownText(
    "  ```text\n  用户 → 主 agent\n    └→ 子 agent\n  ```",
  );
  assert.equal(
    stripTerminalSequences(rendered),
    "  │ text\n  │ 用户 → 主 agent\n  │   └→ 子 agent\n  └─",
  );
});

test("terminal control sequences from model text are removed", () => {
  const rendered = renderMarkdownText("hello\x1b[2J\x07 **world**");
  assert.equal(stripTerminalSequences(rendered), "hello world");
  assert.doesNotMatch(rendered, /\x1b\[2J|\x07/);
});

test("pipes inside code and escaped pipes stay inside table cells", () => {
  const rendered = stripTerminalSequences(
    renderMarkdownText(
      "| 名称 | 值 |\n| --- | --- |\n| `a | b` | left \\| right |",
      60,
    ),
  );
  assert.match(rendered, /a \| b/);
  assert.match(rendered, /left \| right/);
  assert.doesNotMatch(rendered, /\| ---/);
});

test("table syntax inside fenced code stays literal", () => {
  const rendered = stripTerminalSequences(
    renderMarkdownText("```md\n| A | B |\n| --- | --- |\n| x | y |\n```", 40),
  );
  assert.match(rendered, /│ \| --- \| --- \|/);
  assert.doesNotMatch(rendered, /┌/);
});
