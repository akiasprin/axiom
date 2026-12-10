import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  comparePermissions,
  lowerPermission,
  ToolRegistry,
  type AgentTool,
  type PermissionMode,
  type ToolApprovalRequest,
} from "@axiom/core";
import { Agent } from "../src/agent/agent.ts";
import { SessionStore } from "../src/session/session.ts";
import { CommandJobs } from "../src/tools/command/command_jobs.ts";
import { createExecCommandTool } from "../src/tools/command/exec_command.ts";
import { completedResponse } from "./helpers.ts";

function fixture(t: TestContext, permission: PermissionMode = "read-write") {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-permission-")),
  );
  const workspace = path.join(root, "workspace");
  const scratch = path.join(root, "scratch");
  mkdirSync(workspace);
  mkdirSync(scratch);
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [workspace],
    modelId: "test",
    permission,
    sessionsDir,
    writer: true,
  });
  t.after(() => {
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  return { root, workspace, scratch, sessionsDir, session };
}

function tool(
  name: string,
  run?: (ctx: Parameters<AgentTool["execute"]>[1]) => unknown,
): AgentTool {
  return {
    name,
    description: name,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_args, ctx) {
      return { content: String((await run?.(ctx)) ?? name) };
    },
  };
}

const call = (name: string, id = name) => ({
  type: "function_call",
  call_id: id,
  name,
  arguments: "{}",
});
const done = {
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: "done" }],
};

test("permissions are ordered so a lower level never grants more", () => {
  assert.ok(comparePermissions("read-only", "read-write") < 0);
  assert.ok(comparePermissions("bypass-permissions", "read-write") > 0);
  assert.equal(comparePermissions("read-write", "read-write"), 0);
  assert.equal(lowerPermission("bypass-permissions", "read-only"), "read-only");
  assert.throws(
    () => comparePermissions("unknown" as PermissionMode, "read-only"),
    /Invalid permission/,
  );
});

test("a permission change is durable and a rewind keeps the user's current permission", (t) => {
  const { session, sessionsDir } = fixture(t, "bypass-permissions");
  assert.equal(session.hasPermissionChanges(), false);
  assert.equal(session.setPermission("bypass-permissions"), false);
  session.appendItems([{ role: "user", content: "first" }], "user_prompt");
  assert.equal(session.setPermission("read-only"), true);
  session.appendItems([{ role: "user", content: "second" }], "user_prompt");
  assert.equal(session.header.permission, "read-only");
  assert.equal(session.hasPermissionChanges(), true);
  assert.equal(SessionStore.list(sessionsDir)[0]?.permission, "read-only");

  // Rewinding before the change removes conversation, not the user's choice.
  session.rewindToUserMessage(1);
  assert.equal(session.header.permission, "read-only");
  assert.equal(session.hasPermissionChanges(), true);
  const records = readFileSync(session.filePath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(records[0].permission, "bypass-permissions");
  assert.deepEqual(
    records.filter((record) => record.type === "session_permission").length,
    1,
  );
  const reopened = SessionStore.open(session.filePath, {
    sessionsDir,
    repair: false,
  });
  assert.equal(reopened.header.permission, "read-only");
  assert.equal(reopened.hasPermissionChanges(), true);
  assert.throws(
    () => session.setPermission("root" as PermissionMode),
    /Invalid permission/,
  );
});

test("lowering mid-run swaps the tool set for calls not yet started and the next request", async (t) => {
  const { session } = fixture(t);
  const ran: string[] = [];
  const requests: Array<{ tools: Array<{ name: string }>; input: unknown }> =
    [];
  let agent!: Agent;
  const lower = tool("lower", () => {
    ran.push("lower");
    // What the user's /permission command does while the run continues.
    session.setPermission("read-only");
    agent.replaceTools(new ToolRegistry().register(lower));
  });
  const write = tool("write_file", () => {
    ran.push("write_file");
  });
  agent = new Agent(
    {
      model: { id: "test", baseUrl: "https://example.test/v1", apiKey: "k" },
      systemPrompt: "system",
      connectedDirs: session.connectedDirs,
      tempDir: session.header.tempDir,
    },
    new ToolRegistry().register(lower).register(write),
  );
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      return completedResponse(
        requests.length === 1 ? [call("lower"), call("write_file")] : [done],
      );
    },
  );
  const result = await agent.run("work", { recovery: { session } });
  assert.equal(result.stopReason, "final_answer", result.error);
  assert.deepEqual(ran, ["lower"]);
  const second = requests[1]!;
  assert.deepEqual(
    second.tools.map((definition) => definition.name),
    ["lower"],
  );
  const input = JSON.stringify(second.input);
  assert.match(input, /unknown tool 'write_file'/);
  assert.match(input, /Current permission: read-only/);
  assert.match(input, /Do not modify files/);
});

test("approval follows the permission at the time each call starts", async (t) => {
  const { session } = fixture(t);
  const reviewed: ToolApprovalRequest[] = [];
  const request: ToolApprovalRequest = {
    kind: "host_command",
    command: "true",
    cwd: session.connectedDirs[0]!,
    justification: "check",
    timeoutMs: 1000,
  };
  const ask = tool("ask", async (ctx) => ctx.requestApproval?.(request));
  const raise = tool("raise", () => {
    session.setPermission("bypass-permissions");
  });
  const agent = new Agent(
    {
      model: { id: "test", baseUrl: "https://example.test/v1", apiKey: "k" },
      systemPrompt: "system",
      connectedDirs: session.connectedDirs,
      tempDir: session.header.tempDir,
    },
    new ToolRegistry().register(ask).register(raise),
  );
  let turn = 0;
  t.mock.method(globalThis, "fetch", async () =>
    completedResponse(
      turn++ === 0
        ? [call("ask", "before"), call("raise"), call("ask", "after")]
        : [done],
    ),
  );
  const result = await agent.run("work", {
    recovery: { session },
    requestApproval: async (approval) => {
      reviewed.push(approval);
      return false;
    },
  });
  assert.equal(result.stopReason, "final_answer", result.error);
  const outputs = Object.fromEntries(
    result.input
      .filter(
        (
          item,
        ): item is {
          type: "function_call_output";
          call_id: string;
          output: string;
        } => "type" in item && item.type === "function_call_output",
      )
      .map((item) => [item.call_id, String(item.output)]),
  );
  assert.equal(outputs.before, "false");
  assert.equal(outputs.after, "true");
  assert.equal(reviewed.length, 1);
});

test("lowering stops only background commands that run with more permission", async (t) => {
  const { workspace, scratch } = fixture(t);
  const jobs = new CommandJobs();
  t.after(() => jobs.dispose());
  const ctx = (callId: string) => ({
    connectedDirs: [workspace],
    tempDir: scratch,
    turn: 1,
    callId,
  });
  const launch = (permission: PermissionMode, callId: string) =>
    createExecCommandTool(permission, true, [], jobs).execute(
      { command: "sleep 30", mode: "managed" },
      ctx(callId),
    );
  for (const [permission, callId] of [
    ["bypass-permissions", "direct"],
    ["read-write", "writable"],
  ] as const) {
    const started = await launch(permission, callId);
    assert.equal(
      started.meta?.commandJobStarted,
      true,
      String(started.content),
    );
  }
  assert.equal(jobs.activeCount, 2);
  assert.equal(await jobs.stopExceeding("read-write"), 1);
  assert.equal(jobs.activeCount, 1);
  assert.equal(await jobs.stopExceeding("read-only"), 1);
  assert.equal(jobs.activeCount, 0);
});

test("a read-only permission in a writable container never runs Bash directly", async (t) => {
  const { workspace, scratch } = fixture(t);
  const ctx = { connectedDirs: [workspace], tempDir: scratch, turn: 1 };
  const target = path.join(workspace, "written");
  const command = { command: `touch ${JSON.stringify(target)}` };
  const lowered = createExecCommandTool(
    "read-only",
    true,
    [],
    undefined,
    false,
    undefined,
    "read-write",
  );
  const result = await lowered.execute(command, ctx);
  assert.equal(existsSync(target), false, String(result.content));
  assert.match(
    String(result.content),
    /exec_command \(session read-only; workspace read-only[^)]*\)|READ_ONLY_SANDBOX_UNAVAILABLE/,
  );
  // A container started read-only enforces it with its mounts, so Bash runs directly.
  const launched = createExecCommandTool("read-only", true);
  await launched.execute(command, ctx);
  assert.equal(existsSync(target), true);
});
