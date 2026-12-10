import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolRegistry, type ToolApprovalRequest } from "@axiom/core";
import { Agent } from "../src/agent/agent.ts";
import { createExecCommandTool } from "../src/tools/command/exec_command.ts";

test("sandbox-only commands reject host escalation even with an approval handler", async () => {
  const tool = createExecCommandTool(
    "read-write",
    false,
    undefined,
    undefined,
    true,
  );
  assert.doesNotMatch(JSON.stringify(tool.parameters), /sandbox_permissions/);
  const result = await tool.execute(
    {
      command: "printf host_ok",
      sandbox_permissions: "require_escalated",
      justification: "Check a service",
    },
    {
      connectedDirs: [os.tmpdir()],
      tempDir: os.tmpdir(),
      callId: "sandbox-only",
      turn: 1,
      requestApproval: async () =>
        assert.fail("Sandbox-only execution must not request host approval"),
    },
  );
  assert.equal(result.isError, true);
  assert.match(String(result.content), /HOST_EXEC_DISABLED/);
});

test("direct host execution requires justification and explicit approval", async () => {
  const connected = mkdtempSync(path.join(os.tmpdir(), "axiom-host-approval-"));
  const scratch = mkdtempSync(path.join(os.tmpdir(), "axiom-host-scratch-"));
  try {
    const registry = new ToolRegistry().register(
      createExecCommandTool("read-write"),
    );
    const ctx = {
      connectedDirs: [connected],
      tempDir: scratch,
      turn: 2,
      callId: "call-7",
    };
    const args = {
      command: "printf host_ok",
      sandbox_permissions: "require_escalated",
      justification: "Check local service",
    };

    const missingReason = await registry.execute(
      "exec_command",
      JSON.stringify({ ...args, justification: "  " }),
      ctx,
    );
    assert.match(
      String(missingReason.result.content),
      /HOST_EXEC_JUSTIFICATION_REQUIRED/,
    );
    const noReviewer = await registry.execute(
      "exec_command",
      JSON.stringify(args),
      ctx,
    );
    assert.match(
      String(noReviewer.result.content),
      /HOST_EXEC_APPROVAL_UNAVAILABLE/,
    );
    const hidden = await registry.execute(
      "exec_command",
      JSON.stringify({ ...args, command: "printf ok\x1b[2J" }),
      {
        ...ctx,
        requestApproval: async () => {
          throw new Error("must not prompt");
        },
      },
    );
    assert.match(String(hidden.result.content), /HOST_EXEC_UNDISPLAYABLE/);
    const zeroWidth = await registry.execute(
      "exec_command",
      JSON.stringify({ ...args, command: "printf o\u200bk" }),
      {
        ...ctx,
        requestApproval: async () => {
          throw new Error("must not prompt");
        },
      },
    );
    assert.match(String(zeroWidth.result.content), /HOST_EXEC_UNDISPLAYABLE/);

    const requests: ToolApprovalRequest[] = [];
    const denied = await registry.execute(
      "exec_command",
      JSON.stringify(args),
      {
        ...ctx,
        requestApproval: async (request) => {
          requests.push(request);
          return false;
        },
      },
    );
    assert.match(String(denied.result.content), /HOST_EXEC_DENIED/);
    assert.deepEqual(requests[0], {
      kind: "host_command",
      command: "printf host_ok",
      cwd: connected,
      justification: "Check local service",
      timeoutMs: 120_000,
      callId: "call-7",
    });

    const approved = await registry.execute(
      "exec_command",
      JSON.stringify({ ...args, timeout_ms: 1_800_000 }),
      {
        ...ctx,
        requestApproval: async (request) => {
          requests.push(request);
          return true;
        },
      },
    );
    assert.equal(
      approved.result.isError,
      false,
      String(approved.result.content),
    );
    assert.match(
      String(approved.result.content),
      /\[exec_command \(host\) \| exit_code=0/,
    );
    assert.match(String(approved.result.content), /host_ok/);
    assert.equal(requests.length, 2);
    const extended = requests[1];
    assert.equal(extended?.kind, "host_command");
    assert.equal(extended.timeoutMs, 1_800_000);
  } finally {
    rmSync(connected, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("cancelled approval cannot start a host command", async () => {
  const connected = mkdtempSync(path.join(os.tmpdir(), "axiom-host-cancel-"));
  try {
    const controller = new AbortController();
    const registry = new ToolRegistry().register(
      createExecCommandTool("read-write"),
    );
    const result = await registry.execute(
      "exec_command",
      JSON.stringify({
        command: "printf should_not_run",
        sandbox_permissions: "require_escalated",
        justification: "Test cancellation",
      }),
      {
        connectedDirs: [connected],
        tempDir: connected,
        turn: 1,
        signal: controller.signal,
        requestApproval: async () => {
          controller.abort();
          return true;
        },
      },
    );
    assert.match(String(result.result.content), /HOST_EXEC_ABORTED/);
  } finally {
    rmSync(connected, { recursive: true, force: true });
  }
});

test("host execution refuses a working-directory symlink changed during approval", async () => {
  const connected = mkdtempSync(path.join(os.tmpdir(), "axiom-host-cwd-"));
  try {
    const first = path.join(connected, "first");
    const second = path.join(connected, "second");
    const link = path.join(connected, "current");
    mkdirSync(first);
    mkdirSync(second);
    symlinkSync(first, link);
    const registry = new ToolRegistry().register(
      createExecCommandTool("read-write"),
    );
    const result = await registry.execute(
      "exec_command",
      JSON.stringify({
        command: "pwd",
        cwd: link,
        sandbox_permissions: "require_escalated",
        justification: "Check current directory",
      }),
      {
        connectedDirs: [connected],
        tempDir: connected,
        turn: 1,
        requestApproval: async () => {
          rmSync(link);
          symlinkSync(second, link);
          return true;
        },
      },
    );
    assert.match(String(result.result.content), /HOST_EXEC_CWD_CHANGED/);
  } finally {
    rmSync(connected, { recursive: true, force: true });
  }
});

test("Agent passes a one-time approval to the command tool and replays its result", async () => {
  const connected = mkdtempSync(path.join(os.tmpdir(), "axiom-host-agent-"));
  const originalFetch = globalThis.fetch;
  const requests: Array<{ input: Array<{ type?: string; output?: string }> }> =
    [];
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const output =
      requests.length === 1
        ? [
            {
              type: "function_call",
              call_id: "host-1",
              name: "exec_command",
              arguments: JSON.stringify({
                command: "printf from_agent",
                sandbox_permissions: "require_escalated",
                justification: "Need host access",
              }),
            },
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
        usage: { input_tokens: 2, output_tokens: 1 },
      },
    };
    return new Response(
      `event: response.completed\ndata: ${JSON.stringify(event)}\n\n`,
      {
        headers: { "Content-Type": "text/event-stream" },
      },
    );
  }) as typeof fetch;
  try {
    const agent = new Agent(
      {
        model: {
          id: "test",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        },
        systemPrompt: "Test host approval",
        connectedDirs: [connected],
        tempDir: connected,
      },
      new ToolRegistry().register(createExecCommandTool("read-write")),
    );
    let approvals = 0;
    const result = await agent.run("Run the test", {
      requestApproval: async (request) => {
        approvals++;
        assert.ok(request.kind === "host_command");
        assert.equal(request.command, "printf from_agent");
        return true;
      },
    });
    assert.equal(result.stopReason, "final_answer");
    assert.equal(approvals, 1);
    assert.match(
      String(
        requests[1]!.input.find((item) => item.type === "function_call_output")
          ?.output,
      ),
      /from_agent/,
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(connected, { recursive: true, force: true });
  }
});
