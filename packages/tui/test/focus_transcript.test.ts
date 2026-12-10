import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { normalizeUsage } from "@axiom/core";
import { SessionStore } from "@axiom/harness";
import {
  createChildTranscriptReader,
  focusToolLabel,
  type FocusTranscript,
} from "../src/terminal/focus_transcript.ts";
import { LiveOutput } from "../src/terminal/interactive_input.ts";
import { writeConversationHistory } from "../src/terminal/session_ui.ts";
import {
  formatToolDetail,
  wrapToolDetailLine,
} from "../src/terminal/tool_detail.ts";

test("F4 formats and highlights shell and its embedded Python and JavaScript", async () => {
  const command = [
    "if true;then",
    "echo hi",
    "fi",
    "python3 - <<'PY'",
    "def f():",
    " return(1+2)",
    "PY",
    "node <<'JS'",
    "const x={a:1,b:2}",
    "JS",
  ].join("\n");
  const args = JSON.stringify({ command });
  const tool = {
    name: "exec_command",
    target: "",
    arguments: args,
    output: '[exec_command | exit_code=0, 17ms]\n{"a":1,"b":2}',
  };
  const formatted = (await formatToolDetail(tool, true)).join("\n");
  assert.match(formatted, /\x1b\[35mif\x1b\[0m/);
  assert.match(formatted, /\x1b\[35mdef\x1b\[0m/);
  assert.match(formatted, /\x1b\[35mconst\x1b\[0m/);
  const plain = stripTerminalSequences(formatted);
  assert.match(plain, /if true; then\n  echo hi\nfi/);
  assert.match(plain, /def f\(\):\n    return 1 \+ 2/);
  assert.match(plain, /const x = \{ a: 1, b: 2 \};/);
  assert.match(plain, /exit_code=0, 17ms\]\n\{ "a": 1, "b": 2 \}/);
  const raw = (await formatToolDetail(tool, false)).map(stripTerminalSequences);
  assert.equal(raw[1], args);
  assert.equal(raw.at(-1), '{"a":1,"b":2}');

  const coloredLine = "    \x1b[32m'中文    🎨   word   '\x1b[0m";
  const wrapped = wrapToolDetailLine(coloredLine, 7);
  assert.ok(wrapped.every((line) => visibleWidth(line) <= 7));
  assert.equal(
    wrapped.map(stripTerminalSequences).join(""),
    stripTerminalSequences(coloredLine),
  );
});

test("F4 highlights raw read and edit context without adding line prefixes", async () => {
  const output = [
    "[file: example.ts | lines 18-20 of 50 | revision=test-revision | format=raw]",
    "  /* first",
    "\t * second */",
    "  const x={a:1,b:2}  ",
    "",
    "... (30 more lines; set offset=21)",
  ].join("\n");
  for (const name of ["read", "edit"]) {
    const tool = { name, target: "", output };
    const formatted = (await formatToolDetail(tool, true)).join("\n");
    assert.match(formatted, /\x1b\[35mconst/);
    for (const mode of [true, false]) {
      const detail = (await formatToolDetail(tool, mode)).map(
        stripTerminalSequences,
      );
      assert.equal(
        detail.slice(detail.indexOf("Output") + 1).join("\n"),
        output,
      );
    }
  }
});

test("F4 shows exact write and batch edit code as multiline request blocks", async () => {
  const makefile = 'build:\n\tprintf "done"\n';
  const writeArgs = JSON.stringify({ path: "Makefile", content: makefile });
  const write = { name: "write", target: "Makefile", arguments: writeArgs };
  const writeDetail = (await formatToolDetail(write, true))
    .map(stripTerminalSequences)
    .join("\n");
  assert.ok(writeDetail.includes(`content\n${makefile}\n\nOutput`));
  assert.equal(
    stripTerminalSequences((await formatToolDetail(write, false))[1]!),
    writeArgs,
  );

  const editArgs = {
    files: [
      {
        path: "app.ts",
        edits: [{ old_text: "const x={x:1}  \n", new_text: "" }],
      },
      { path: "script.go", old_text: "\told()\n", new_text: "\tnew()\n" },
    ],
  };
  const detail = (
    await formatToolDetail(
      {
        name: "edit",
        target: "",
        arguments: JSON.stringify(editArgs),
      },
      true,
    )
  )
    .map(stripTerminalSequences)
    .join("\n");
  assert.ok(
    detail.includes(
      "files[0].edits[0].old_text (typescript)\nconst x={x:1}  \n",
    ),
  );
  assert.ok(
    detail.includes("files[0].edits[0].new_text (typescript)\n(empty)"),
  );
  assert.ok(detail.includes("files[1].old_text\n\told()\n"));
  assert.ok(detail.includes("files[1].new_text\n\tnew()\n"));
});

test("F4 expands multiline JSON output and preserves the original in Raw mode", async () => {
  const source = "first line\n\tconst code = 42;\nlast line\n";
  const raw = '{\n\t"result": ' + JSON.stringify({ source }) + "\n}";
  const tool = {
    name: "exec_command",
    target: "",
    arguments: '{\n\t"command":"pwd"\n}',
    output: raw,
  };
  const detail = (await formatToolDetail(tool, false)).map(
    stripTerminalSequences,
  );
  assert.equal(detail.slice(1, 4).join("\n"), tool.arguments);
  assert.equal(detail.slice(detail.indexOf("Output") + 1).join("\n"), raw);
  const formatted = (await formatToolDetail(tool, true))
    .map(stripTerminalSequences)
    .join("\n");
  assert.ok(formatted.includes(`result.source\n${source}`));
  assert.deepEqual(wrapToolDetailLine("\tresult", 5), ["    r", "esult"]);
});

function childFixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-focus-"));
  const sessionsDir = path.join(root, "sessions");
  const filePath = path.join(sessionsDir, ".agents", "parent", "task.jsonl");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    sessionsDir,
    filePath,
    create(writer = false) {
      const child = SessionStore.create({
        connectedDirs: [root],
        modelId: "test",
        permission: "read-only",
        sessionsDir,
        filePath,
        writer,
      });
      t.after(() => {
        child.close();
        rmSync(child.header.tempDir, { recursive: true, force: true });
      });
      return child;
    },
  };
}

function renderTranscript(
  transcript: FocusTranscript,
  width: number,
): string[] {
  const output = new LiveOutput(() => transcript.connectedDirs);
  output.attach(() => {});
  writeConversationHistory(
    output,
    transcript.history,
    transcript.connectedDirs,
    true,
  );
  return output.render(width).map(stripTerminalSequences);
}

function savedMessage(transcript: FocusTranscript | undefined, index: number) {
  const entry = transcript?.history.at(index);
  return entry && "role" in entry ? entry.text : undefined;
}

test("child reader refreshes after appends and leaves a locked, incomplete session untouched", (t) => {
  const { sessionsDir, filePath, create } = childFixture(t);
  const read = createChildTranscriptReader();
  assert.equal(read(filePath, sessionsDir), undefined);

  const child = create(true);
  child.appendItems(
    [{ role: "user", content: "Review the file" }],
    "user_prompt",
  );
  child.appendItems([
    {
      type: "function_call",
      call_id: "read-1",
      name: "read",
      arguments: '{"path":"README.md"}',
    },
  ]);
  const first = read(filePath, sessionsDir);
  assert.ok(first);
  assert.equal(savedMessage(first, 0), "Review the file");
  assert.match(renderTranscript(first, 80).join("\n"), /╶> read README\.md/);
  assert.strictEqual(read(filePath, sessionsDir), first);

  child.appendItems([
    {
      type: "function_call_output",
      call_id: "read-1",
      output: "File contents",
    },
  ]);
  const tail = {
    type: "item",
    ts: new Date().toISOString(),
    item: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Saved reply" }],
    },
  };
  const serialized = `${JSON.stringify(tail)}\n`;
  const split = serialized.length - 5;
  appendFileSync(filePath, serialized.slice(0, split));
  rmSync(child.header.tempDir, { recursive: true });
  const incomplete = readFileSync(filePath, "utf8");
  const lockPath = `${filePath}.lock`;
  const lock = readFileSync(lockPath, "utf8");
  const second = read(filePath, sessionsDir);
  assert.ok(second);
  assert.notStrictEqual(second, first);
  assert.equal(second.history.length, 3);
  assert.match(
    renderTranscript(second, 80).join("\n"),
    /<╴ read README\.md \[result saved\]/,
  );
  assert.equal(second.tools[0]?.output, "File contents");
  assert.equal(readFileSync(filePath, "utf8"), incomplete);
  assert.equal(readFileSync(lockPath, "utf8"), lock);
  assert.equal(existsSync(child.header.tempDir), false);

  appendFileSync(filePath, serialized.slice(split));
  assert.equal(savedMessage(read(filePath, sessionsDir), -1), "Saved reply");
  assert.equal(read(filePath, path.join(sessionsDir, "elsewhere")), undefined);
});

test("F4 identifies failed calls and truncated output from the journal", async (t) => {
  const { sessionsDir, filePath, create } = childFixture(t);
  const session = create();
  const model = { id: "test", baseUrl: "https://example.test/v1" };
  const read = {
    id: "call-code",
    name: "read",
    argumentsJson: '{"path":"large.ts"}',
  };
  const command = {
    id: "call-command",
    name: "exec_command",
    argumentsJson: '{"command":"npm run typecheck","purpose":"Check types"}',
  };
  const calls = [read, command];
  const turn = session.beginModelTurn(model, 1);
  session.saveModelResponse(turn.request.id, {
    output: calls.map((call) => ({
      type: "function_call",
      call_id: call.id,
      name: call.name,
      arguments: call.argumentsJson,
    })),
    text: "",
    toolCalls: calls,
    usage: normalizeUsage({}),
    latencyMs: 0,
  });
  session.startToolCall(turn.request.id, read.id);
  const content = "first line\nlast retained line";
  session.saveToolResult(turn.request.id, read.id, {
    content,
    truncated: true,
  });
  session.projectToolResult(turn.request.id, read.id);
  session.startToolCall(turn.request.id, command.id);
  session.saveToolResult(turn.request.id, command.id, {
    content: "Type error\n".padEnd(512, "x"),
    isError: true,
  });
  session.projectToolResult(turn.request.id, command.id);
  session.closeModelTurn(turn.request.id);

  const transcript = createChildTranscriptReader()(filePath, sessionsDir);
  assert.ok(transcript);
  assert.deepEqual(transcript.tools.map(focusToolLabel), [
    "read large.ts",
    "exec_command \x1b[31m[err, 512 chars]\x1b[0m (Check types)",
  ]);
  const tool = transcript.tools[0]!;
  assert.equal(tool.output, content);
  const detail = (await formatToolDetail(tool, false)).map(
    stripTerminalSequences,
  );
  assert.deepEqual(detail.slice(detail.indexOf("Output") + 1), [
    "[Output was limited by the tool. Showing the saved response.]",
    "first line",
    "last retained line",
  ]);
});

test("legacy tool calls use the normal edit and Semble activity labels", (t) => {
  const { sessionsDir, filePath, create } = childFixture(t);
  const child = create();
  child.appendItems([
    {
      type: "function_call",
      call_id: "edit",
      name: "edit",
      arguments: JSON.stringify({
        path: path.join(child.connectedDirs[0]!, "src/cli.ts"),
        old_text: "old content",
        new_text: "new content",
      }),
    },
    {
      type: "function_call",
      call_id: "search",
      name: "semble_search",
      arguments: JSON.stringify({
        query: "new session",
        content: "code",
        top_k: 3,
      }),
    },
  ]);
  const transcript = createChildTranscriptReader()(filePath, sessionsDir);
  assert.ok(transcript);
  const visible = renderTranscript(transcript, 100).join("\n");
  assert.match(visible, /╶> edit src\/cli\.ts · 1 edit/);
  assert.match(
    visible,
    /╶> semble_search query="new session" · content=code · top_k=3/,
  );
  assert.doesNotMatch(visible, /old content|new content/);
});

test("child transcript shows automatic checks in order and preserves their output in tool details", async (t) => {
  const { sessionsDir, filePath, create } = childFixture(t);
  const child = create();
  const read = createChildTranscriptReader();
  const cwd = child.connectedDirs[0]!;
  child.appendItems(
    [{ role: "user", content: "Verify the change" }],
    "user_prompt",
  );
  const failedPosition = child.getItems().length;
  child.appendTaskCheck({
    turn: 1,
    callId: "auto-rejected",
    command: "npm run verify",
    cwd,
    result: { content: "Command exited with code 0" },
    verificationError: "The workspace changed during the check.",
  });
  child.appendItems([
    {
      type: "function_call",
      call_id: "repair",
      name: "read",
      arguments: '{"path":"src.ts"}',
    },
    {
      type: "function_call_output",
      call_id: "repair",
      output: "file contents",
    },
  ]);
  child.appendItems([{ role: "user", content: "Verify again" }], "user_prompt");
  const passedPosition = child.getItems().length;
  child.appendTaskCheck({
    turn: 3,
    callId: "auto-passed",
    command: "npm run verify",
    cwd,
    result: { content: "All checks passed" },
  });

  const transcript = read(filePath, sessionsDir);
  assert.ok(transcript);
  assert.deepEqual(
    transcript.history.flatMap((entry) =>
      "type" in entry && entry.type === "tool_result" ? [entry.call.id] : [],
    ),
    ["auto-rejected", "repair", "auto-passed"],
  );
  assert.deepEqual(
    transcript.tools.map((tool) => tool.name),
    ["exec_command", "read", "exec_command"],
  );
  const [failed, , passed] = transcript.tools;
  assert.match(
    stripTerminalSequences(focusToolLabel(failed!)),
    /\[err, .*Automatic acceptance check/,
  );
  assert.equal(passed?.output, "All checks passed");
  assert.equal(passed?.errorTextChars, undefined);
  const detail = (await formatToolDetail(failed!, false))
    .map(stripTerminalSequences)
    .join("\n");
  assert.match(detail, /npm run verify/);
  assert.match(
    detail,
    /Command exited with code 0\nThe workspace changed during the check/,
  );
  assert.equal(child.getItems().length, passedPosition);

  child.rewindToUserMessage(2);
  assert.equal(
    child.getTaskCheckActivity(failedPosition)[0]?.call.id,
    "auto-rejected",
  );
  assert.deepEqual(child.getTaskCheckActivity(passedPosition), []);
  assert.deepEqual(
    read(filePath, sessionsDir)?.tools.map((tool) => tool.name),
    ["exec_command", "read"],
  );
});

test("child reader invalidates a replacement with the same size and mtime", (t) => {
  const { sessionsDir, filePath, create } = childFixture(t);
  const child = create();
  child.appendItems([{ role: "user", content: "First prompt" }], "user_prompt");
  const time = 1_700_000_000;
  utimesSync(filePath, time, time);
  const read = createChildTranscriptReader();
  assert.equal(savedMessage(read(filePath, sessionsDir), 0), "First prompt");
  assert.equal(existsSync(`${filePath}.lock`), false);

  const replacement = `${filePath}.new`;
  writeFileSync(
    replacement,
    readFileSync(filePath, "utf8").replace("First prompt", "Other prompt"),
  );
  utimesSync(replacement, time, time);
  const before = statSync(filePath, { bigint: true });
  renameSync(replacement, filePath);
  const after = statSync(filePath, { bigint: true });
  assert.equal(before.size, after.size);
  assert.equal(before.mtimeNs, after.mtimeNs);
  assert.notEqual(before.ino, after.ino);
  assert.equal(savedMessage(read(filePath, sessionsDir), 0), "Other prompt");

  writeFileSync(filePath, '{"incomplete":\n');
  assert.equal(read(filePath, sessionsDir), undefined);
});

test("F4 lists command purposes and saved server-side web searches", async (t) => {
  const { sessionsDir, filePath, create } = childFixture(t);
  const session = create();
  const command = {
    command: "npm run typecheck",
    workspace_access: "read_only",
    purpose: "Check TypeScript types",
  };
  const search = {
    type: "web_search_call",
    id: "ws_search",
    status: "completed",
    action: {
      type: "search",
      queries: ["Responses streaming events"],
      sources: [{ type: "url", url: "https://example.test/reference" }],
    },
  };
  const olderSearch = {
    type: "web_search_call",
    id: "ws_older",
    status: "completed",
  };
  session.appendItems([
    {
      type: "function_call",
      call_id: "call_command",
      name: "exec_command",
      arguments: JSON.stringify(command),
    },
    {
      type: "function_call_output",
      call_id: "call_command",
      output: "Type check succeeded",
    },
    search,
    olderSearch,
    {
      type: "function_call",
      call_id: "call_other_command",
      name: "exec_command",
      arguments: JSON.stringify({ command: "git status --short" }),
    },
  ]);

  const transcript = createChildTranscriptReader()(filePath, sessionsDir);
  assert.ok(transcript);
  assert.deepEqual(transcript.tools.map(focusToolLabel), [
    "exec_command (Check TypeScript types)",
    "web_search Responses streaming events",
    "web_search",
    "exec_command (pending) git status --short",
  ]);
  assert.equal(
    focusToolLabel({ ...transcript.tools[0]!, output: undefined }),
    "exec_command (Check TypeScript types) (pending)",
  );
  const commandDetail = (await formatToolDetail(transcript.tools[0]!, true))
    .map(stripTerminalSequences)
    .join("\n");
  assert.match(commandDetail, /Check TypeScript types/);
  assert.match(commandDetail, /npm run typecheck/);
  assert.match(commandDetail, /Type check succeeded/);
  for (const [index, item] of [
    [1, search],
    [2, olderSearch],
  ] as const) {
    for (const formatted of [false, true]) {
      const lines: string[] = await formatToolDetail(
        transcript.tools[index]!,
        formatted,
      );
      const detail = lines.map(stripTerminalSequences);
      assert.equal(detail[0], "Output");
      assert.deepEqual(JSON.parse(detail.slice(1).join("\n")), item);
    }
  }
});

test("child transcript interleaves messages and tool activity and preserves saved tool details", async (t) => {
  const { sessionsDir, filePath, create } = childFixture(t);
  const child = create();
  const userImage = {
    kind: "image",
    mimeType: "image/png",
    payload: { kind: "inline", encoding: "base64", data: "USER_IMAGE_BYTES" },
  } as const;
  child.appendItems(
    [
      {
        role: "user",
        content: [{ kind: "text", text: "Inspect " }, userImage],
      },
    ],
    "user_prompt",
  );
  child.appendItems([
    {
      type: "reasoning",
      summary: [{ type: "summary_text", text: "Checked the image." }],
      encrypted_content: "OMIT_ENCRYPTED",
    },
  ]);
  child.appendItems([{ role: "user", content: "OMIT_INTERNAL" }], "internal");
  child.appendItems([
    {
      type: "reasoning",
      content: [{ type: "reasoning_text", text: "Raw reasoning" }],
    },
  ]);
  child.appendItems([
    {
      type: "function_call",
      call_id: "choice",
      name: "request_user_input",
      arguments: JSON.stringify({
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which scope?",
            options: [
              { id: "small", label: "Small", description: "Inspect one file" },
              { id: "large", label: "Large", description: "Inspect two files" },
            ],
          },
        ],
      }),
    },
    {
      type: "function_call_output",
      call_id: "choice",
      output: JSON.stringify({
        status: "answered",
        answers: [{ id: "scope", selected: ["small"] }],
      }),
    },
    {
      type: "function_call",
      call_id: "image",
      name: "view_image",
      arguments: JSON.stringify({
        path: "\x1b[31m图片.png\x1b[0m",
        note: `request note ${"请求".repeat(2_000)}OMIT_REQUEST_END`,
      }),
    },
    {
      type: "function_call_output",
      call_id: "image",
      output: [
        {
          kind: "text",
          text: `\x1b_Ga=T;KITTY_BYTES\x1b\\\x1b]1337;File=:OSC_BYTES\x07\x9b2JReadable output data:image/png;base64,URI_BYTES\n${"输出🎨\n".repeat(2_000)}OMIT_OUTPUT_END`,
        },
        {
          ...userImage,
          payload: { ...userImage.payload, data: "TOOL_IMAGE_BYTES" },
        },
        {
          type: "input_image",
          image_url: "data:image/png;base64,NATIVE_IMAGE_BYTES",
        },
        { type: "input_text", text: "also visible" },
      ],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: `${"中文🎨".repeat(26)} final` }],
    },
  ]);

  const transcript = createChildTranscriptReader()(filePath, sessionsDir);
  assert.ok(transcript);
  const visible = renderTranscript(transcript, 80).join("\n");
  assert.match(visible, /Inspect \[Image 1\]/);
  assert.match(
    visible,
    /Reasoning summary[^\n]*\n  Checked the image\.[\s\S]*Raw reasoning/,
  );
  assert.match(visible, /Which scope\? → Small/);
  assert.match(
    visible,
    /╶> view_image\n {2}<╴ view_image \[result saved\][\s\S]*✦ Axiom[\s\S]*final/,
  );
  assert.doesNotMatch(visible, /OMIT_|_BYTES|Readable output|request note/);
  const imageTool = transcript.tools.at(-1)!;
  for (const formatted of [false, true]) {
    const detail = (await formatToolDetail(imageTool, formatted))
      .map(stripTerminalSequences)
      .join("\n");
    assert.match(detail, /OMIT_REQUEST_END/);
    assert.match(detail, /OMIT_OUTPUT_END\nalso visible/);
    assert.match(detail, /\[2 images\]/);
    assert.doesNotMatch(detail, /\x1b|_BYTES/);
  }
  for (const width of [9, 12, 24, 80]) {
    assert.ok(
      renderTranscript(transcript, width).every(
        (line) => visibleWidth(line) <= width,
      ),
    );
  }
});
