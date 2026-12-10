import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry, type ToolContext } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import { Agent } from "../src/agent/agent.ts";
import { createExecCommandTool } from "../src/tools/command/exec_command.ts";
import { createEditTool } from "../src/tools/files/edit.ts";
import {
  InMemoryFileStateTracker,
  statFingerprint,
} from "../src/tools/files/file_state.ts";
import { fileRevHash } from "../src/tools/files/fs_utils.ts";
import { createReadTool } from "../src/tools/files/read.ts";
import { createWriteTool } from "../src/tools/files/write.ts";

function sseResponse(events: unknown[]): Response {
  const bytes = new TextEncoder().encode(
    events
      .map(
        (event) =>
          `event: ${(event as { type: string }).type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
      )
      .join(""),
  );
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function toolCall(name: string, id: string, args: object) {
  return {
    type: "function_call",
    call_id: id,
    name,
    arguments: JSON.stringify(args),
  };
}

const finalMessage = {
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: "Done" }],
};

function makeWorkspace(t: test.TestContext) {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-file-state-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fileState = new InMemoryFileStateTracker();
  const ctx: ToolContext = {
    connectedDirs: [root],
    tempDir: root,
    turn: 1,
    fileState,
  };
  return { root, fileState, ctx };
}

test("InMemoryFileStateTracker defaults to 4096 entries and evicts least-recently-used entries", () => {
  assert.equal(toolDefaults.fileState.maxEntries, 4096);
  const tracker = new InMemoryFileStateTracker(3);
  const makeState = (hash: string) => ({
    mtimeMs: 1,
    size: 10,
    ino: "1",
    hash,
    source: "read" as const,
    canOverwrite: true,
  });

  tracker.record("/a", makeState("ha"));
  tracker.record("/b", makeState("hb"));
  tracker.record("/c", makeState("hc"));
  // Access /a so /b becomes the least-recently-used entry.
  assert.equal(tracker.get("/a")?.hash, "ha");
  tracker.record("/d", makeState("hd"));

  assert.equal(tracker.size, 3);
  assert.equal(tracker.get("/b"), undefined);
  assert.equal(tracker.get("/a")?.hash, "ha");
  assert.equal(tracker.get("/c")?.hash, "hc");
  assert.equal(tracker.get("/d")?.hash, "hd");
});

test("write allows creating new files, rejects unread or partial-read overwrites, and allows full-read overwrites", async (t) => {
  const { root, fileState, ctx } = makeWorkspace(t);
  const read = createReadTool();
  const write = createWriteTool();
  const edit = createEditTool();

  // Brand-new file succeeds directly and records canOverwrite=true.
  const created = await write.execute(
    { path: "created.txt", content: "v1\n" },
    ctx,
  );
  assert.equal(created.isError, undefined, String(created.content));
  assert.equal(
    fileState.get(path.join(root, "created.txt"))?.canOverwrite,
    true,
  );
  const rewrittenNew = await write.execute(
    { path: "created.txt", content: "v2\n" },
    ctx,
  );
  assert.equal(rewrittenNew.isError, undefined, String(rewrittenNew.content));
  assert.equal(readFileSync(path.join(root, "created.txt"), "utf8"), "v2\n");

  // Existing unread file cannot be overwritten.
  const existing = path.join(root, "existing.txt");
  writeFileSync(existing, "line1\nline2\nline3\n");
  const unreadWrite = await write.execute(
    { path: "existing.txt", content: "replaced\n" },
    ctx,
  );
  assert.equal(unreadWrite.isError, true);
  assert.equal(unreadWrite.meta?.code, "UNREAD_FILE");
  assert.equal(readFileSync(existing, "utf8"), "line1\nline2\nline3\n");

  // Partial read allows edit, but still blocks full-file write overwrite.
  const partialRead = await read.execute(
    { files: [{ path: "existing.txt", offset: 1, limit: 1 }] },
    ctx,
  );
  assert.equal(partialRead.isError, undefined, String(partialRead.content));
  assert.equal(fileState.get(existing)?.canOverwrite, false);

  const partialWrite = await write.execute(
    { path: "existing.txt", content: "replaced\n" },
    ctx,
  );
  assert.equal(partialWrite.isError, true);
  assert.equal(partialWrite.meta?.code, "UNREAD_FILE");

  const partialEdit = await edit.execute(
    {
      files: [
        {
          path: "existing.txt",
          edits: [{ old_text: "line1", new_text: "LINE1" }],
        },
      ],
    },
    ctx,
  );
  assert.equal(partialEdit.isError, undefined, String(partialEdit.content));
  assert.equal(readFileSync(existing, "utf8"), "LINE1\nline2\nline3\n");
  // edit preserves canOverwrite=false from the prior partial read.
  assert.equal(fileState.get(existing)?.canOverwrite, false);

  // Full read enables write overwrite.
  const fullRead = await read.execute(
    { files: [{ path: "existing.txt" }] },
    ctx,
  );
  assert.equal(fullRead.isError, undefined, String(fullRead.content));
  assert.equal(fileState.get(existing)?.canOverwrite, true);

  const fullWrite = await write.execute(
    { path: "existing.txt", content: "completely replaced\n" },
    ctx,
  );
  assert.equal(fullWrite.isError, undefined, String(fullWrite.content));
  assert.equal(readFileSync(existing, "utf8"), "completely replaced\n");

  // External modification after full read triggers STALE_FILE on write.
  writeFileSync(existing, "externally modified\n");
  const staleWrite = await write.execute(
    { path: "existing.txt", content: "clobber\n" },
    ctx,
  );
  assert.equal(staleWrite.isError, true);
  assert.equal(staleWrite.meta?.code, "STALE_FILE");
  assert.equal(readFileSync(existing, "utf8"), "externally modified\n");
});

test("write does not recreate a previously read file after external deletion", async (t) => {
  const { root, ctx } = makeWorkspace(t);
  const parent = path.join(root, "src");
  const file = path.join(parent, "deleted.txt");
  mkdirSync(parent);
  writeFileSync(file, "before\n");
  await createReadTool().execute({ files: [{ path: file }] }, ctx);
  rmSync(parent, { recursive: true });

  const result = await createWriteTool().execute(
    { path: file, content: "after\n" },
    ctx,
  );
  assert.equal(result.isError, true);
  assert.equal(result.meta?.code, "STALE_FILE", String(result.content));
  assert.equal(result.meta?.expectedHash, fileRevHash("before\n"));
  assert.equal(result.meta?.currentHash, "missing");
  assert.equal(existsSync(parent), false);
});

test("lossy reads never authorize overwrites and write checks the original bytes even with an older snapshot", async (t) => {
  const { root, fileState, ctx } = makeWorkspace(t);
  const file = path.join(root, "legacy.c");
  const original = Buffer.concat([
    Buffer.from("int value; // "),
    Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), // 你好 in GBK
    Buffer.from("\n"),
  ]);
  writeFileSync(file, original);
  fileState.record(file, {
    ...statFingerprint(lstatSync(file, { bigint: true })),
    hash: fileRevHash(original),
    source: "read",
    canOverwrite: true,
  });
  const oldView = fileState.snapshot();
  const read = await createReadTool().execute({ files: [{ path: file }] }, ctx);
  assert.match(String(read.content), /not valid UTF-8/);
  assert.match(String(read.content), /int value/);
  assert.doesNotMatch(String(read.content), /format=raw/);
  assert.equal(fileState.get(file)?.hash, fileRevHash(original));
  assert.equal(fileState.get(file)?.canOverwrite, false);

  for (const fileStateView of [fileState.snapshot(), oldView]) {
    const result = await createWriteTool().execute(
      { path: file, content: "int changed;\n" },
      { ...ctx, fileStateView },
    );
    assert.equal(result.isError, true);
    assert.match(String(result.content), /not valid UTF-8/);
    assert.doesNotMatch(String(result.content), /partially read/);
    assert.deepEqual(readFileSync(file), original);
  }
});

test("a literal replacement character is valid UTF-8 and write preserves the file mode", async (t) => {
  const { root, fileState, ctx } = makeWorkspace(t);
  const file = path.join(root, "valid.txt");
  writeFileSync(file, "你好 \uFFFD\n");
  chmodSync(file, 0o754);
  const read = await createReadTool().execute({ files: [{ path: file }] }, ctx);
  assert.match(String(read.content), /format=raw/);
  assert.equal(fileState.get(file)?.canOverwrite, true);
  const result = await createWriteTool().execute(
    { path: file, content: "替换\n" },
    ctx,
  );
  assert.equal(result.isError, undefined, String(result.content));
  assert.equal(readFileSync(file, "utf8"), "替换\n");
  assert.equal(lstatSync(file).mode & 0o777, 0o754);
});

test("same-turn read + write is blocked by the frozen fileStateView snapshot", async (t) => {
  const { root, fileState, ctx } = makeWorkspace(t);
  const file = path.join(root, "target.txt");
  writeFileSync(file, "initial\n");
  const read = createReadTool();
  const write = createWriteTool();

  const fileStateView = fileState.snapshot();
  const turnCtx: ToolContext = { ...ctx, fileStateView };
  const readRes = await read.execute(
    { files: [{ path: "target.txt" }] },
    turnCtx,
  );
  assert.equal(readRes.isError, undefined, String(readRes.content));
  // Live tracker has the observation, but frozen view for the same turn does not.
  assert.equal(fileState.get(file)?.canOverwrite, true);
  const writeRes = await write.execute(
    { path: "target.txt", content: "updated\n" },
    turnCtx,
  );
  assert.equal(writeRes.isError, true);
  assert.equal(writeRes.meta?.code, "UNREAD_FILE");
  assert.equal(readFileSync(file, "utf8"), "initial\n");
});

test("syncAfterCommand refreshes changed files, preserves untouched/touched-same-content files, and drops deleted or oversized files", async (t) => {
  const { root, fileState } = makeWorkspace(t);
  const unchanged = path.join(root, "unchanged.txt");
  const touched = path.join(root, "touched.txt");
  const modified = path.join(root, "modified.txt");
  const deleted = path.join(root, "deleted.txt");
  const oversized = path.join(root, "oversized.txt");

  for (const [p, body] of [
    [unchanged, "same\n"],
    [touched, "same\n"],
    [modified, "before\n"],
    [deleted, "bye\n"],
    [oversized, "small\n"],
  ] as const) {
    writeFileSync(p, body);
    fileState.record(p, {
      ...statFingerprint(lstatSync(p, { bigint: true })),
      hash: fileRevHash(body),
      source: "read",
      canOverwrite: true,
    });
  }

  // Touch without changing content (advance mtime by 2s).
  const future = new Date(Date.now() + 2000);
  utimesSync(touched, future, future);
  // Modify content.
  writeFileSync(modified, "after-command\n");
  // Delete file.
  rmSync(deleted);
  // Grow beyond maxFileBytes.
  writeFileSync(oversized, "x".repeat(64));

  const refreshed = await fileState.syncAfterCommand(32);
  assert.deepEqual(refreshed, [modified]);

  assert.equal(fileState.get(unchanged)?.source, "read");
  assert.equal(fileState.get(unchanged)?.canOverwrite, true);

  assert.equal(fileState.get(touched)?.source, "read");
  assert.equal(fileState.get(touched)?.canOverwrite, true);
  assert.equal(fileState.get(touched)?.hash, fileRevHash("same\n"));

  assert.equal(fileState.get(modified)?.source, "command");
  assert.equal(fileState.get(modified)?.canOverwrite, false);
  assert.equal(fileState.get(modified)?.hash, fileRevHash("after-command\n"));

  assert.equal(fileState.get(deleted), undefined);
  assert.equal(fileState.get(oversized), undefined);
});

test("Agent loop syncs fileState after exec_command so edit succeeds on non-target changes while write overwrite requires re-read", async (t) => {
  const { root } = makeWorkspace(t);
  const file = path.join(root, "app.ts");
  writeFileSync(file, "const a = 1;\nconst b = 2;\n");

  const registry = new ToolRegistry()
    .register(createReadTool())
    .register(createEditTool())
    .register(createWriteTool())
    .register({
      name: "exec_command",
      description: "Test command tool",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          workspace_access: { type: "string" },
        },
        required: ["command"],
      },
      async execute(args: { command: string }) {
        if (args.command === "mutate-line-a") {
          writeFileSync(file, "const a = 100;\nconst b = 2;\n");
        } else if (args.command === "mutate-line-b") {
          writeFileSync(file, "const a = 100;\nconst b = 200;\n");
        }
        return { content: "ok" };
      },
    });

  const turns = [
    // Turn 1: full read
    [toolCall("read", "c1", { files: [{ path: "app.ts" }] })],
    // Turn 2: non-read_only exec_command changes line a
    [toolCall("exec_command", "c2", { command: "mutate-line-a" })],
    // Turn 3: edit line b succeeds without STALE_FILE
    [
      toolCall("edit", "c3", {
        files: [
          {
            path: "app.ts",
            edits: [{ old_text: "const b = 2;", new_text: "const b = 20;" }],
          },
        ],
      }),
    ],
    // Turn 4: write overwrite after command-synced edit is rejected (canOverwrite=false)
    [
      toolCall("write", "c4", {
        path: "app.ts",
        content: "const replaced = true;\n",
      }),
    ],
    // Turn 5: another command modifies line b
    [toolCall("exec_command", "c5", { command: "mutate-line-b" })],
    // Turn 6: edit with stale old_text fails on old_text mismatch (not STALE_FILE)
    [
      toolCall("edit", "c6", {
        files: [
          {
            path: "app.ts",
            edits: [{ old_text: "const b = 20;", new_text: "const b = 30;" }],
          },
        ],
      }),
    ],
    [finalMessage],
  ];

  let reqIndex = 0;
  const agent = new Agent(
    {
      model: {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "key",
        transport: async () =>
          sseResponse([
            {
              type: "response.completed",
              response: {
                status: "completed",
                output: turns[reqIndex++] ?? [finalMessage],
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            },
          ]),
      },
      systemPrompt: "test",
      connectedDirs: [root],
      tempDir: root,
    },
    registry,
  );

  const result = await agent.run("run workflow");
  assert.equal(result.stopReason, "final_answer", result.error);

  const outputFor = (callId: string) => {
    const item = result.input.find(
      (entry) =>
        "type" in entry &&
        entry.type === "function_call_output" &&
        entry.call_id === callId,
    );
    return item && "output" in item ? String(item.output) : "";
  };

  assert.match(outputFor("c3"), /Edited app\.ts/);
  assert.match(outputFor("c4"), /STALE_FILE|UNREAD_FILE/);
  assert.match(outputFor("c6"), /was not found/);
  assert.doesNotMatch(outputFor("c6"), /STALE_FILE/);
  assert.equal(readFileSync(file, "utf8"), "const a = 100;\nconst b = 200;\n");
});

test("revalidateAfterCompaction retains unchanged files without overwrite permission and drops modified or deleted files", async (t) => {
  const { root, fileState } = makeWorkspace(t);
  const unchanged = path.join(root, "unchanged.txt");
  const touched = path.join(root, "touched.txt");
  const modified = path.join(root, "modified.txt");
  const deleted = path.join(root, "deleted.txt");

  for (const [p, body] of [
    [unchanged, "same\n"],
    [touched, "same\n"],
    [modified, "before\n"],
    [deleted, "bye\n"],
  ] as const) {
    writeFileSync(p, body);
    fileState.record(p, {
      ...statFingerprint(lstatSync(p, { bigint: true })),
      hash: fileRevHash(body),
      source: "read",
      canOverwrite: true,
    });
  }

  const future = new Date(Date.now() + 2000);
  utimesSync(touched, future, future);
  writeFileSync(modified, "after-compaction\n");
  rmSync(deleted);

  await fileState.revalidateAfterCompaction(toolDefaults.read.maxFileBytes);

  assert.equal(fileState.get(unchanged)?.hash, fileRevHash("same\n"));
  assert.equal(fileState.get(unchanged)?.canOverwrite, false);
  assert.equal(fileState.get(touched)?.hash, fileRevHash("same\n"));
  assert.equal(fileState.get(touched)?.canOverwrite, false);
  assert.equal(fileState.get(modified), undefined);
  assert.equal(fileState.get(deleted), undefined);
});

test("bypass refreshes tracked files after a legacy read_only command", async (t) => {
  const { root, fileState } = makeWorkspace(t);
  const file = path.join(root, "app.ts");
  writeFileSync(file, "original");
  const registry = new ToolRegistry()
    .register(createReadTool())
    .register(createExecCommandTool("bypass-permissions"));
  const turns = [
    [toolCall("read", "c1", { files: [{ path: "app.ts" }] })],
    [
      toolCall("exec_command", "c2", {
        command: "printf changed > app.ts",
        workspace_access: "read_only",
      }),
    ],
  ];
  const agent = new Agent(
    {
      model: {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "key",
        transport: async () =>
          sseResponse([
            {
              type: "response.completed",
              response: {
                status: "completed",
                output: turns.shift() ?? [finalMessage],
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            },
          ]),
      },
      systemPrompt: "test",
      connectedDirs: [root],
      tempDir: root,
    },
    registry,
  );
  const result = await agent.run("run workflow", { fileState });
  assert.equal(result.stopReason, "final_answer", result.error);
  assert.equal(fileState.get(file)?.source, "command");
  assert.equal(fileState.get(file)?.hash, fileRevHash("changed"));
  assert.equal(fileState.get(file)?.canOverwrite, false);
});

test("Agent revalidates fileState on server compaction so unchanged files stay editable while modified files require re-read", async (t) => {
  const { root } = makeWorkspace(t);
  const unchanged = path.join(root, "note.txt");
  const modified = path.join(root, "stale.txt");
  writeFileSync(unchanged, "hello\n");
  writeFileSync(modified, "old\n");

  const registry = new ToolRegistry()
    .register(createReadTool())
    .register(createEditTool())
    .register(createWriteTool());

  const turns = [
    [
      toolCall("read", "r1", {
        files: [{ path: "note.txt" }, { path: "stale.txt" }],
      }),
    ],
    [
      {
        type: "compaction",
        encrypted_content: "opaque",
      },
      toolCall("edit", "e1", {
        files: [
          {
            path: "note.txt",
            edits: [{ old_text: "hello", new_text: "world" }],
          },
          {
            path: "stale.txt",
            edits: [{ old_text: "old", new_text: "new" }],
          },
        ],
      }),
      toolCall("write", "w1", {
        path: "note.txt",
        content: "overwrite\n",
      }),
    ],
    [finalMessage],
  ];

  let reqIndex = 0;
  const agent = new Agent(
    {
      model: {
        id: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "key",
        transport: async () => {
          if (reqIndex === 1) {
            writeFileSync(modified, "externally-changed\n");
          }
          return sseResponse([
            {
              type: "response.completed",
              response: {
                status: "completed",
                output: turns[reqIndex++] ?? [finalMessage],
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            },
          ]);
        },
      },
      systemPrompt: "test",
      connectedDirs: [root],
      tempDir: root,
    },
    registry,
  );

  const result = await agent.run("compact and edit");
  assert.equal(result.stopReason, "final_answer", result.error);
  const outputFor = (callId: string) => {
    const entry = result.input.find(
      (item) =>
        "type" in item &&
        item.type === "function_call_output" &&
        item.call_id === callId,
    );
    return entry && "output" in entry ? String(entry.output) : "";
  };
  assert.match(outputFor("e1"), /Edited note\.txt/);
  assert.match(
    outputFor("e1"),
    /UNREAD_FILE.*stale\.txt|stale\.txt.*UNREAD_FILE/,
  );
  assert.match(outputFor("w1"), /STALE_FILE|UNREAD_FILE/);
  assert.equal(readFileSync(unchanged, "utf8"), "world\n");
  assert.equal(readFileSync(modified, "utf8"), "externally-changed\n");
  assert.equal(agent.fileState.get(unchanged)?.canOverwrite, false);
  assert.equal(agent.fileState.get(modified), undefined);
});

test("a partial re-read of the same unchanged revision preserves canOverwrite from an earlier full read", async (t) => {
  const { root, fileState, ctx } = makeWorkspace(t);
  const file = path.join(root, "doc.txt");
  writeFileSync(file, "1\n2\n3\n4\n5\n6\n");
  const read = createReadTool();
  const write = createWriteTool();

  // Full read grants overwrite eligibility.
  const full = await read.execute({ files: [{ path: "doc.txt" }] }, ctx);
  assert.equal(full.isError, undefined, String(full.content));
  assert.equal(fileState.get(file)?.canOverwrite, true);

  // Subsequent partial read of the exact same unchanged revision must NOT downgrade canOverwrite.
  const partialSame = await read.execute(
    { files: [{ path: "doc.txt", offset: 1, limit: 2 }] },
    ctx,
  );
  assert.equal(partialSame.isError, undefined, String(partialSame.content));
  assert.equal(fileState.get(file)?.canOverwrite, true);

  const overwrite = await write.execute(
    { path: "doc.txt", content: "rewritten\n" },
    ctx,
  );
  assert.equal(overwrite.isError, undefined, String(overwrite.content));
  assert.equal(readFileSync(file, "utf8"), "rewritten\n");

  // Once the file changes on disk, a partial read of the new revision must NOT grant overwrite.
  writeFileSync(file, "a\nb\nc\nd\n");
  const partialChanged = await read.execute(
    { files: [{ path: "doc.txt", offset: 1, limit: 2 }] },
    ctx,
  );
  assert.equal(
    partialChanged.isError,
    undefined,
    String(partialChanged.content),
  );
  assert.equal(fileState.get(file)?.canOverwrite, false);
});

test("write creates missing parent directories only after validation passes", async (t) => {
  const { root, ctx } = makeWorkspace(t);
  const read = createReadTool();
  const write = createWriteTool();

  // Creating a new file in a not-yet-existing nested directory succeeds.
  const created = await write.execute(
    { path: "nested/sub/created.txt", content: "original\n" },
    ctx,
  );
  assert.equal(created.isError, undefined, String(created.content));
  assert.equal(
    readFileSync(path.join(root, "nested/sub/created.txt"), "utf8"),
    "original\n",
  );

  // Reading then deleting the directory: write rejection must not recreate parent dirs.
  const readRes = await read.execute(
    { files: [{ path: "nested/sub/created.txt" }] },
    ctx,
  );
  assert.equal(readRes.isError, undefined, String(readRes.content));
  rmSync(path.join(root, "nested"), { recursive: true, force: true });
  assert.equal(existsSync(path.join(root, "nested")), false);

  const rejected = await write.execute(
    { path: "nested/sub/created.txt", content: "recreated\n" },
    ctx,
  );
  assert.equal(rejected.isError, true);
  assert.equal(rejected.meta?.code, "STALE_FILE");
  assert.equal(existsSync(path.join(root, "nested")), false);
});
