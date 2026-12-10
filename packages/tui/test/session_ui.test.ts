import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { SessionSummary } from "@axiom/harness";
import {
  formatConversationEntry,
  formatConversationHistory,
  formatUserContent,
  selectSession,
  visibleConversationText,
} from "../src/terminal/session_ui.ts";
import {
  formatToolEnd,
  formatToolFailure,
  formatToolStart,
  formatToolTarget,
} from "../src/terminal/tool_activity.ts";

const sessions: SessionSummary[] = Array.from({ length: 10 }, (_, index) => ({
  id: `session-${index + 1}`,
  filePath: `/tmp/session-${index + 1}.jsonl`,
  createdAt: "2026-12-04T00:00:00Z",
  updatedAt: "2026-12-04T00:00:00Z",
  modelId: "test",
  permission: "read-write",
  connectedDirs: ["/tmp"],
  itemCount: index,
  imageCount: 0,
  imageBytes: 0,
}));

test("session picker selects a saved session after paging", async () => {
  const printed: string[] = [];
  const choices = ["n", "10"];
  const selected = await selectSession(
    sessions,
    async () => choices.shift()!,
    (line) => printed.push(line),
  );
  assert.equal(selected, "/tmp/session-10.jsonl");
  assert.match(printed.join("\n"), /Saved sessions 9-10 of 10/);
  assert.match(printed.join("\n"), /session-1 \| 0 items/);
});

test("session picker explains recovery without trying to resume a broken journal", async () => {
  const printed: string[] = [];
  const choices = ["1", "1", ""];
  const selected = await selectSession(
    [
      {
        ...sessions[0]!,
        title: "[Needs recovery] Example",
        recoveryError: "Inconsistent model turn. Original preserved.",
      },
    ],
    async () => choices.shift()!,
    (line) => printed.push(line),
  );
  assert.equal(selected, null);
  assert.deepEqual(choices, []);
  assert.match(printed.join("\n"), /Inconsistent model turn/);
  assert.match(printed.join("\n"), /Needs recovery/);
});

test("session picker can be cancelled without changing session", async () => {
  assert.equal(
    await selectSession(
      sessions,
      async () => "",
      () => {},
    ),
    null,
  );
  assert.equal(
    await selectSession(
      [],
      async () => {
        throw new Error("unexpected prompt");
      },
      () => {},
    ),
    null,
  );
});

test("restored conversation keeps full lines and strips terminal control sequences", () => {
  assert.equal(
    stripTerminalSequences(
      formatConversationHistory([
        { role: "user", text: "line one\nline two" },
        { role: "assistant", text: "\x1b[31manswer\x1b[0m\x07" },
      ]),
    ),
    `${"  " + "─".repeat(30)}\n❯ You:\n  line one\n  line two\n${"  " + "─".repeat(30)}\n✦ Axiom:\n  answer`,
  );
});

test("live conversation prints local time and image markers without image bytes", () => {
  const text = formatUserContent([
    { kind: "text", text: "look " },
    {
      kind: "image",
      mimeType: "image/png",
      payload: { kind: "inline", encoding: "base64", data: "SECRET_BYTES" },
    },
    { kind: "text", text: " then " },
    {
      kind: "image",
      mimeType: "image/png",
      payload: {
        kind: "inline",
        encoding: "base64",
        data: "MORE_SECRET_BYTES",
      },
    },
  ]);
  assert.equal(text, "look [Image 1] then [Image 2]");
  const rendered = formatConversationEntry({
    role: "user",
    text,
    ts: "2026-12-04T03:05:06Z",
  });
  assert.match(
    stripTerminalSequences(rendered),
    /^  ─+\n❯ You · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d:\n  look \[Image 1\] then \[Image 2\]$/,
  );
  assert.doesNotMatch(rendered, /SECRET_BYTES/);
  assert.match(
    stripTerminalSequences(
      formatConversationEntry({
        role: "reasoning",
        reasoningKind: "summary",
        text: "Checked.",
        ts: "2026-12-04T03:05:06Z",
      }),
    ),
    /^  ─+\n◈ Reasoning summary · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d:\n  Checked\.$/,
  );
});

test("restored Markdown is formatted in the visible transcript", () => {
  const rendered = formatConversationEntry({
    role: "assistant",
    text: "**Issue** at [edit.ts](/tmp/axiom/edit.ts:42)",
  });
  assert.match(
    stripTerminalSequences(rendered),
    /✦ Axiom:\n  Issue at edit\.ts:42$/,
  );
  assert.doesNotMatch(rendered, /\*\*|\/tmp\/axiom/);
});

test("restored Markdown table is rendered as columns", () => {
  const rendered = stripTerminalSequences(
    formatConversationEntry({
      role: "assistant",
      text: "| 顺序 | 范围 |\n| --- | --- |\n| 1 | `packages/tui/` |",
    }),
  );
  assert.match(rendered, /┌.*┬.*┐/);
  assert.match(rendered, /│ 顺序\s+│ 范围/);
  assert.doesNotMatch(rendered, /\| ---/);
});

test("large pasted messages keep a bounded visible preview and full outgoing text", () => {
  const full = `START\n${"one line of pasted content\n".repeat(10_000)}END`;
  const visible = visibleConversationText({ role: "user", text: full });
  assert.ok(visible.length < 8_000);
  assert.match(visible, /^START/);
  assert.match(visible, /full message saved/);
  assert.match(visible, /END$/);
  assert.equal(formatUserContent(full), full);
});

test("bypass activity shows effective access for replayed legacy commands", () => {
  const start = formatToolStart(
    "exec_command",
    {
      command: "pwd",
      workspace_access: "read_only",
      allow_stale_reads: true,
      purpose: "Inspect",
      sandbox_permissions: "require_escalated",
    },
    undefined,
    "bypass-permissions",
  );
  assert.match(start, /exec_command \(bypass-permissions\)/);
  assert.match(start, /Inspect/);
  assert.doesNotMatch(start, /read-only|stale reads|awaiting host approval/);
});

test("read-only activity distinguishes session permission and command scratch", () => {
  const start = formatToolStart(
    "exec_command",
    {
      command: "npm test",
      workspace_access: "read_only",
      allow_stale_reads: true,
      purpose: "Inspect",
    },
    undefined,
    "read-write",
  );
  assert.match(
    start,
    /^╶> exec_command \(session read-write; workspace read-only; \$TMPDIR only; stale reads allowed\)/,
  );
  assert.doesNotMatch(start, /awaiting host approval/);
});

test("tool activity shows a bounded command and a useful failure", () => {
  const start = formatToolStart("exec_command", {
    sandbox_permissions: "require_escalated",
    command: "curl -H 'Authorization: Bearer secret' http://127.0.0.1:3425",
  });
  assert.match(start, /awaiting host approval/);
  assert.match(start, /^╶> exec_command \(awaiting host approval\)\n     curl/);
  assert.match(start, /curl.*127\.0\.0\.1:3425/);
  assert.match(start, /Bearer secret/);
  assert.match(
    formatToolStart("exec_command", { command: "npm test\n" }),
    /npm test/,
  );
  assert.ok(
    formatToolStart("exec_command", { command: "x".repeat(800) }).length < 530,
  );
  assert.equal(
    formatToolTarget("read", { path: "packages/tui/src/cli.ts" }),
    "packages/tui/src/cli.ts",
  );
  assert.equal(
    formatToolTarget("read", {
      files: [{ path: `${process.cwd()}/packages/tui/src/cli.ts` }],
    }),
    "packages/tui/src/cli.ts",
  );
  assert.equal(formatToolTarget("view_image", { path: "/tmp/pixel.png" }), "");
  assert.equal(
    formatToolStart("read", { files: [{ path: "packages/tui/src/cli.ts" }] }),
    "╶> read packages/tui/src/cli.ts",
  );
  assert.match(
    formatToolFailure(
      "[exec_command | exit_code=7, 10ms]\ncurl: (7) Failed to connect",
    ),
    /exit_code=7.*Failed to connect/,
  );
  assert.equal(
    formatToolFailure("\x1b[31merror\x1b[0m token=secret"),
    "error token=secret",
  );
});

test("single-file read activity keeps the filename and range in both lines", () => {
  const connectedDirs = ["/work/project"];
  const args = {
    files: [
      {
        path: `/work/project/${"long-directory/".repeat(40)}report.ts`,
        offset: 42,
        limit: 20,
      },
    ],
  };
  const target = formatToolTarget("read", args, connectedDirs);
  assert.match(target, /^….*\/report\.ts · offset=42 · limit=20$/);
  assert.ok(target.split(" · ")[0]!.length <= 120);
  assert.equal(
    formatToolStart("read", args, connectedDirs),
    `╶> read ${target}`,
  );
  assert.equal(
    stripTerminalSequences(
      formatToolEnd("read", target, {
        isError: false,
        truncated: false,
        textChars: 40,
        imageCount: 0,
        imageBytes: 0,
        mimeTypes: [],
      }),
    ),
    `  <╴ read ${target} [ok, 40 chars]\n`,
  );
});

test("grep activity shows the first pattern and the remaining count", () => {
  assert.equal(
    formatToolStart("grep", {
      patterns: ["first", "second", "third"],
      glob: "*.md",
    }),
    '╶> grep "first" (+2 more) · glob=*.md',
  );
  assert.equal(
    formatToolStart("grep", { patterns: ["first"], paths: ["src", "test"] }),
    '╶> grep "first" · src (+1 more)',
  );
});

test("edit and Semble activity show concise arguments", () => {
  const connectedDirs = ["/work/codequest", "/work/docs"];
  assert.equal(
    formatToolStart(
      "edit",
      {
        path: "/work/codequest/src/cli.ts",
        old_text: "old content",
        new_text: "new content",
        replace_all: true,
      },
      connectedDirs,
    ),
    "╶> edit codequest/src/cli.ts · 1 edit · replace all",
  );
  assert.equal(
    formatToolTarget(
      "edit",
      {
        path: "/work/docs/guide.md",
        edits: [
          { old_text: "a", new_text: "b" },
          { old_text: "c", new_text: "d" },
        ],
      },
      connectedDirs,
    ),
    "docs/guide.md · 2 edits",
  );
  assert.equal(
    formatToolStart(
      "edit",
      {
        files: [
          { path: "/work/docs/guide.md" },
          { path: "/work/codequest/src/cli.ts" },
        ],
      },
      connectedDirs,
    ),
    "╶> edit docs/guide.md (+1 more)",
  );
  assert.equal(
    formatToolStart(
      "semble_search",
      {
        query: "\x1b[31mnew session\x1b[0m\nentry",
        repo: "/work/codequest",
        content: "code",
        top_k: 4,
        max_snippet_lines: 0,
      },
      connectedDirs,
    ),
    '╶> semble_search query="new session entry" · repo=codequest · content=code · top_k=4 · max_snippet_lines=0',
  );
});
