import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ToolRegistry, type PermissionMode } from "@axiom/core";
import { Agent, SessionStore } from "../src/index.ts";
import { supportsSandboxedCommands } from "../src/tools/command/exec_command.ts";
import { linuxCommandArgs } from "../src/tools/command/linux_sandbox.ts";
import { buildMacSandboxProfile } from "../src/tools/command/macos_sandbox.ts";
import { completedResponse } from "./helpers.ts";
import {
  createConnectDirectoryTool,
  createReadTool,
  registerUniversalTools,
} from "../src/tools/index.ts";

function fixture(t: TestContext, permission: PermissionMode = "read-only") {
  const base = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-connect-")),
  );
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = path.join(base, "project");
  const extra = path.join(base, "extra files");
  mkdirSync(project);
  mkdirSync(extra);
  const sessionsDir = path.join(base, "sessions");
  const session = SessionStore.create({
    connectedDirs: [project],
    modelId: "test",
    permission,
    sessionsDir,
  });
  t.after(() =>
    rmSync(session.header.tempDir, { recursive: true, force: true }),
  );
  return { base, project, extra, sessionsDir, session };
}

async function runFileCalls(
  session: SessionStore,
  calls: Record<string, [string, object]>,
  ...laterCalls: Record<string, [string, object]>[]
) {
  const queued = [calls, ...laterCalls];
  let runtime = "";
  const agent = new Agent(
    {
      model: {
        id: "test",
        baseUrl: "https://example.test/v1",
        apiKey: "key",
        async transport(request) {
          assert.equal(request.route, "responses");
          if (runtime && queued.length === 0)
            return completedResponse([
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "done" }],
              },
            ]);
          runtime = JSON.parse(request.body).input[1].content;
          return completedResponse(
            Object.entries(queued.shift()!).map(([call_id, [name, args]]) => ({
              type: "function_call",
              call_id,
              name,
              arguments: JSON.stringify(args),
            })),
          );
        },
      },
      systemPrompt: "Inspect files.",
      getConnectedDirs: () => session.connectedDirs,
      tempDir: session.header.tempDir,
      executionMode: "sequential",
    },
    registerUniversalTools(new ToolRegistry(), {
      permission: session.header.permission,
    }),
  );
  const result = await agent.run("Check", { recovery: { session } });
  assert.equal(result.stopReason, "final_answer", result.error);
  const outputs = new Map(
    result.input.flatMap((item) =>
      "type" in item && item.type === "function_call_output"
        ? [[item.call_id, String(item.output)] as const]
        : [],
    ),
  );
  return { runtime, output: (id: string) => outputs.get(id)! };
}

test("session writes preserve workspace defaults and reject siblings, escaping links and journal edits", async (t) => {
  const { session, project, sessionsDir, extra } = fixture(t, "read-write");
  const journal = session.filePath;
  const docs = journal.replace(/\.jsonl$/, ".docs");
  const images = `${journal}.images`;
  const document = path.join(docs, "plan.md");
  const other = path.join(sessionsDir, "other.jsonl");
  const otherImages = `${other}.images`;
  mkdirSync(docs);
  mkdirSync(otherImages);
  writeFileSync(document, "saved document");
  writeFileSync(path.join(project, "note"), "project text");
  writeFileSync(other, "private");
  symlinkSync(other, path.join(docs, "escape"));
  symlinkSync(extra, images);
  const { runtime, output } = await runFileCalls(
    session,
    {
      journal: ["read", { files: [{ path: journal, limit: 1 }] }],
      doc: ["read", { files: [{ path: document }, { path: "note" }] }],
      list: ["list_dir", { path: docs }],
      search: ["grep", { patterns: ["saved document"], paths: [docs] }],
      project: ["grep", { patterns: ["saved document"] }],
      parent: ["list_dir", { path: sessionsDir }],
      sibling: ["read", { files: [{ path: other }] }],
      foreign: ["list_dir", { path: otherImages }],
      escape: ["read", { files: [{ path: path.join(docs, "escape") }] }],
      replaced: ["list_dir", { path: images }],
      write: ["write", { path: path.join(docs, "new"), content: "modified" }],
      outside: [
        "write",
        { path: path.join(otherImages, "new"), content: "denied" },
      ],
      redirected: [
        "write",
        { path: path.join(images, "new"), content: "denied" },
      ],
    },
    {
      update: [
        "edit",
        {
          files: [
            {
              path: document,
              edits: [{ old_text: "saved", new_text: "updated" }],
            },
          ],
        },
      ],
      edit: [
        "edit",
        {
          files: [
            {
              path: journal,
              edits: [{ old_text: "test", new_text: "changed" }],
            },
          ],
        },
      ],
    },
  );
  for (const file of [journal, docs, images])
    assert.ok(runtime.includes(file), runtime);
  assert.match(runtime, /read-write access/);
  assert.equal(readFileSync(path.join(docs, "new"), "utf8"), "modified");
  assert.equal(
    readFileSync(document, "utf8"),
    "updated document",
    output("update"),
  );
  assert.match(output("journal"), /session_header/);
  assert.match(output("doc"), /saved document[\s\S]*project text/);
  assert.match(output("list"), /plan\.md/);
  assert.match(output("search"), /1 matches/);
  assert.match(output("project"), /0 matches/);
  for (const id of [
    "parent",
    "sibling",
    "foreign",
    "escape",
    "replaced",
    "outside",
    "redirected",
    "edit",
  ])
    assert.match(output(id), /outside connected directories/, id);
  assert.deepEqual(session.connectedDirs, [project]);
  assert.deepEqual(session.rememberedDirectories, []);
});

test("session image directories follow file write permissions", async (t) => {
  for (const permission of ["read-only", "read-write"] as const) {
    const { session } = fixture(t, permission);
    const file = path.join(`${session.filePath}.images`, "notes.txt");
    const { runtime, output } = await runFileCalls(session, {
      save: ["write", { path: file, content: "new" }],
    });
    assert.ok(runtime.includes(`${permission} access`));
    if (permission === "read-only") {
      assert.match(output("save"), /unknown tool/);
      assert.throws(() => readFileSync(file), { code: "ENOENT" });
    } else {
      assert.equal(readFileSync(file, "utf8"), "new");
    }
  }
});

test("native sandbox policies apply command access to session directories and exclude symlinks", (t) => {
  const { session, project, sessionsDir, extra } = fixture(t);
  const images = `${session.filePath}.images`;
  const docs = session.filePath.replace(/\.jsonl$/, ".docs");
  const scope = {
    connectedDirs: [project],
    tempDir: session.header.tempDir,
    sessionArtifactDirs: [images, docs],
  };
  mkdirSync(images);
  symlinkSync(extra, docs);
  for (const mode of ["read-only", "read-write"] as const) {
    const args = linuxCommandArgs(scope, project, ["/bin/true"], mode);
    const index = args.indexOf(images);
    assert.deepEqual(args.slice(index - 1, index + 2), [
      mode === "read-write" ? "--bind" : "--ro-bind",
      images,
      images,
    ]);
    const profile = buildMacSandboxProfile(scope, mode);
    const rule = `(subpath ${JSON.stringify(images)})`;
    const lines = profile.split("\n");
    assert.ok(
      lines.some(
        (line) => line.startsWith("(allow file-read* ") && line.includes(rule),
      ),
    );
    assert.equal(
      lines.some(
        (line) => line.startsWith("(allow file-write* ") && line.includes(rule),
      ),
      mode === "read-write",
    );
    for (const denied of [sessionsDir, docs, extra, session.filePath]) {
      assert.ok(!args.includes(denied));
      assert.ok(!profile.includes(`(subpath ${JSON.stringify(denied)})`));
    }
  }
});

test("only writable commands can change saved images and create documents", async (t) => {
  if (!supportsSandboxedCommands()) return t.skip("Native sandbox unavailable");
  const { session, project } = fixture(t, "read-write");
  const images = `${session.filePath}.images`;
  mkdirSync(images);
  const source = path.join(images, "image.png");
  writeFileSync(source, "original");
  const file = JSON.stringify(source);
  const doc = path.join(
    session.filePath.replace(/\.jsonl$/, ".docs"),
    "result.txt",
  );
  const { output } = await runFileCalls(session, {
    probe: [
      "exec_command",
      {
        command: `cat ${file} && ! (printf denied > ${file})`,
        workspace_access: "read_only",
      },
    ],
    copy: [
      "exec_command",
      {
        command: `cp ${file} copy && ! cat ${JSON.stringify(session.filePath)} && printf changed > ${file} && printf saved > ${JSON.stringify(doc)}`,
      },
    ],
  });
  assert.match(output("probe"), /original/);
  assert.match(output("copy"), /exit_code=0/);
  assert.equal(readFileSync(source, "utf8"), "changed");
  assert.equal(readFileSync(doc, "utf8"), "saved");
  assert.equal(readFileSync(path.join(project, "copy"), "utf8"), "original");
});

test("approval updates file access within the same model tool batch and remembers paths on resume", async (t) => {
  const { project, extra, session, sessionsDir } = fixture(t);
  const file = path.join(extra, "source.txt");
  writeFileSync(file, "before approval");
  const requests: Array<{
    input: Array<{
      type?: string;
      call_id?: string;
      output?: string;
      role?: string;
      content?: string;
    }>;
  }> = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      const read = (id: string) => ({
        type: "function_call",
        call_id: id,
        name: "read",
        arguments: JSON.stringify({ files: [{ path: file }] }),
      });
      const output =
        requests.length === 1
          ? [
              read("before"),
              {
                type: "function_call",
                call_id: "connect",
                name: "connect_directory",
                arguments: JSON.stringify({
                  path: extra,
                  justification: "Inspect source",
                }),
              },
              read("after"),
            ]
          : [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "done" }],
              },
            ];
      const event = {
        type: "response.completed",
        response: {
          status: "completed",
          output,
          usage: { input_tokens: 5, output_tokens: 2 },
        },
      };
      return new Response(
        `event: response.completed\ndata: ${JSON.stringify(event)}\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  );
  const registry = new ToolRegistry()
    .register(createConnectDirectoryTool(session))
    .register(createReadTool());
  const agent = new Agent(
    {
      model: { id: "test", baseUrl: "https://example.test/v1", apiKey: "key" },
      systemPrompt: "Read the requested file",
      tempDir: session.header.tempDir,
      connectedDirs: [project],
      getConnectedDirs: () => session.connectedDirs,
    },
    registry,
  );
  const result = await agent.run("Read the source", {
    requestApproval: async (approval) => {
      assert.deepEqual(approval, {
        kind: "connect_directory",
        directory: extra,
        permission: "read-only",
        justification: "Inspect source",
        callId: "connect",
      });
      writeFileSync(file, "fresh content on disk");
      return true;
    },
  });
  assert.equal(result.stopReason, "final_answer");
  const replies = requests[1]!.input.filter(
    (item) => item.type === "function_call_output",
  );
  assert.match(
    String(replies.find((item) => item.call_id === "before")?.output),
    /outside connected directories/,
  );
  assert.match(
    String(replies.find((item) => item.call_id === "after")?.output),
    /fresh content on disk/,
  );
  const runtime = requests[1]!.input.find(
    (item) =>
      item.role === "developer" &&
      item.content?.startsWith("## Runtime context"),
  );
  assert.ok(runtime?.content?.includes(extra));
  assert.deepEqual(session.connectedDirs, [project, extra]);
  const reopened = SessionStore.open(session.filePath, { sessionsDir });
  assert.deepEqual(reopened.connectedDirs, [project]);
  assert.deepEqual(reopened.rememberedDirectories, [extra]);
  reopened.connectDirectory(extra);
  reopened.connectDirectory(extra);
  assert.deepEqual(reopened.connectedDirs, [project, extra]);
  assert.deepEqual(reopened.rememberedDirectories, []);
});

test("bypass supplies tool permission without answering user questions", async (t) => {
  const { project, extra, session } = fixture(t, "bypass-permissions");
  let first = true;
  t.mock.method(globalThis, "fetch", async () => {
    if (!first)
      return completedResponse([
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "done" }],
        },
      ]);
    first = false;
    return completedResponse([
      {
        type: "function_call",
        call_id: "permission",
        name: "probe",
        arguments: "{}",
      },
    ]);
  });
  const decisions: unknown[] = [];
  const registry = new ToolRegistry().register({
    name: "probe",
    description: "Exercise both interaction callbacks",
    parameters: { type: "object", properties: {} },
    async execute(_args, ctx) {
      const request = {
        kind: "connect_directory",
        directory: extra,
        permission: session.header.permission,
        justification: "Inspect source",
      } as const;
      decisions.push(
        await ctx.requestApproval?.(request),
        await ctx.requestApproval?.(request, AbortSignal.abort()),
        (await ctx.requestUserInput?.([]))?.status,
      );
      return { content: "done" };
    },
  });
  const agent = new Agent(
    {
      model: { id: "test", baseUrl: "https://example.test/v1", apiKey: "key" },
      systemPrompt: "Test permissions",
      connectedDirs: [project],
      tempDir: session.header.tempDir,
    },
    registry,
  );
  const result = await agent.run("Check permissions", {
    recovery: { session },
    requestApproval: async () => assert.fail("unexpected interactive approval"),
    requestUserInput: async () => ({
      status: "cancelled",
      reason: "User cancelled",
    }),
  });
  assert.equal(result.stopReason, "final_answer");
  assert.deepEqual(decisions, [true, false, "cancelled"]);
});

test("bypass automatically connects validated directories and rechecks the target", async (t) => {
  const { base, project, extra, session } = fixture(t, "bypass-permissions");
  const link = path.join(base, "alias");
  symlinkSync(extra, link);
  const ctx = {
    connectedDirs: session.connectedDirs,
    tempDir: session.header.tempDir,
    turn: 1,
    requestApproval: async () => assert.fail("unexpected interactive approval"),
  };
  const args = { path: link, justification: "Inspect source" };
  const blocked = createConnectDirectoryTool(session, () => {
    throw new Error("overlapping workspace");
  });
  await assert.rejects(
    async () => blocked.execute(args, ctx),
    /overlapping workspace/,
  );
  const replaced = createConnectDirectoryTool(session, (directory) => {
    assert.equal(directory, extra);
    unlinkSync(link);
    symlinkSync(project, link);
  });
  await assert.rejects(
    async () => replaced.execute(args, ctx),
    /changed during approval/,
  );
  const tool = createConnectDirectoryTool(session);
  const connect = { ...args, path: extra };
  await assert.rejects(
    async () => tool.execute(connect, { ...ctx, signal: AbortSignal.abort() }),
    /aborted/i,
  );
  assert.deepEqual(session.connectedDirs, [project]);
  const result = await tool.execute(connect, ctx);
  assert.equal(result.meta?.approval, "automatic");
  assert.deepEqual(session.connectedDirs, [project, extra]);
});

test("missing, denied, cancelled and changed-directory approvals leave the scope intact", async (t) => {
  const { base, project, extra, session } = fixture(t);
  const link = path.join(base, "alias");
  symlinkSync(extra, link);
  const registry = new ToolRegistry().register(
    createConnectDirectoryTool(session),
  );
  const ctx = {
    connectedDirs: session.connectedDirs,
    tempDir: session.header.tempDir,
    turn: 1,
  };
  const args = JSON.stringify({ path: link, justification: "Inspect source" });
  for (const hooks of [{}, { requestApproval: async () => false }]) {
    assert.equal(
      (await registry.execute("connect_directory", args, { ...ctx, ...hooks }))
        .result.isError,
      true,
    );
  }
  const controller = new AbortController();
  const aborted = await registry.execute("connect_directory", args, {
    ...ctx,
    signal: controller.signal,
    requestApproval: async () => {
      controller.abort();
      return true;
    },
  });
  assert.ok(aborted.result.isError);
  const changed = await registry.execute("connect_directory", args, {
    ...ctx,
    requestApproval: async () => {
      unlinkSync(link);
      symlinkSync(project, link);
      return true;
    },
  });
  assert.match(String(changed.result.content), /changed during approval/);
  assert.deepEqual(session.connectedDirs, [project]);
  assert.deepEqual(session.rememberedDirectories, []);
});
