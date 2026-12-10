/** Real macOS Seatbelt verification; run outside an already sandboxed process. */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ToolRegistry } from "@axiom/core";
import { Agent } from "../src/agent/agent.ts";
import {
  createExecCommandTool,
  registerUniversalTools,
} from "../src/tools/index.ts";
import { supportsSandboxedCommands } from "../src/tools/command/macos_sandbox.ts";

const workspace = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

async function main() {
  if (!supportsSandboxedCommands())
    throw new Error("macOS sandbox-exec is required for this smoke test.");
  const connected = mkdtempSync(
    path.join(os.tmpdir(), "axiom-command-connected-"),
  );
  const scratch = mkdtempSync(path.join(os.tmpdir(), "axiom-command-scratch-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "axiom-command-outside-"));
  try {
    const ctx = { connectedDirs: [connected], tempDir: scratch, turn: 1 };
    const writable = createExecCommandTool("read-write");
    const target = path.join(connected, "result.txt");
    const allowed = await writable.execute(
      { command: `printf ok > ${JSON.stringify(target)}` },
      ctx,
    );
    assert.equal(allowed.isError, false, String(allowed.content));
    assert.equal(readFileSync(target, "utf8"), "ok");

    const failedPipeline = await writable.execute(
      { command: "(exit 7) | true" },
      ctx,
    );
    assert.equal(failedPipeline.isError, true, String(failedPipeline.content));
    assert.equal(
      failedPipeline.meta?.exitCode,
      7,
      String(failedPipeline.content),
    );

    const secret = path.join(outside, "secret.txt");
    writeFileSync(secret, "NOT_CONNECTED");
    const deniedRead = await writable.execute(
      { command: `cat ${JSON.stringify(secret)}` },
      ctx,
    );
    assert.equal(deniedRead.isError, true);
    assert.doesNotMatch(String(deniedRead.content), /NOT_CONNECTED/);
    const deniedWrite = await writable.execute(
      {
        command: `printf leak > ${JSON.stringify(path.join(outside, "leak.txt"))}`,
      },
      ctx,
    );
    assert.equal(deniedWrite.isError, true);
    assert.equal(existsSync(path.join(outside, "leak.txt")), false);

    symlinkSync(outside, path.join(connected, "escape"));
    const viaSymlink = await writable.execute(
      {
        command: `cat ${JSON.stringify(path.join(connected, "escape", "secret.txt"))}`,
      },
      ctx,
    );
    assert.equal(viaSymlink.isError, true);
    const invalidCwd = await writable.execute(
      { command: "pwd", cwd: outside },
      ctx,
    );
    assert.equal(invalidCwd.isError, true);

    const readonly = createExecCommandTool("read-only");
    const deniedConnectedWrite = await readonly.execute(
      { command: `printf no > ${JSON.stringify(target)}` },
      ctx,
    );
    assert.equal(deniedConnectedWrite.isError, true);
    assert.equal(readFileSync(target, "utf8"), "ok");
    const scratchWrite = await readonly.execute(
      {
        command: `printf scratch > ${JSON.stringify(path.join(scratch, "ok.txt"))}`,
      },
      ctx,
    );
    assert.equal(scratchWrite.isError, false, String(scratchWrite.content));

    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No TCP port assigned.");
      const command = `node -e "const s=require('node:net').connect(${address.port},'127.0.0.1');s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(2))"`;
      const network = await writable.execute(
        {
          command,
          timeout_ms: 5_000,
        },
        ctx,
      );
      assert.equal(
        network.isError,
        true,
        "sandboxed command unexpectedly reached a TCP listener",
      );
      const deniedHost = await writable.execute(
        {
          command,
          timeout_ms: 5_000,
          sandbox_permissions: "require_escalated",
          justification: "Check local gateway",
        },
        ctx,
      );
      assert.equal(deniedHost.isError, true);
      assert.match(
        String(deniedHost.content),
        /HOST_EXEC_APPROVAL_UNAVAILABLE/,
      );
      let approvals = 0;
      const allowedHost = await writable.execute(
        {
          command,
          timeout_ms: 5_000,
          sandbox_permissions: "require_escalated",
          justification: "Check local gateway",
        },
        {
          ...ctx,
          requestApproval: async (request) => {
            approvals++;
            assert.ok(request.kind === "host_command");
            assert.equal(request.command, command);
            assert.equal(request.cwd, connected);
            return true;
          },
        },
      );
      assert.equal(allowedHost.isError, false, String(allowedHost.content));
      assert.equal(approvals, 1);
    } finally {
      server.close();
    }

    const checked = await writable.execute(
      { command: "npm run typecheck", timeout_ms: 60_000 },
      { connectedDirs: [workspace], tempDir: scratch, turn: 1 },
    );
    assert.equal(checked.isError, false, String(checked.content));
    assert.match(String(checked.content), /tsc --noEmit/);

    for (const binary of ["git", "rg"]) {
      if (spawnSync(binary, ["--version"], { stdio: "ignore" }).status !== 0)
        continue;
      const result = await writable.execute(
        { command: `${binary} --version` },
        ctx,
      );
      assert.equal(
        result.isError,
        false,
        `${binary} is installed but inaccessible in the sandbox: ${String(result.content)}`,
      );
    }
    const gitContext = {
      connectedDirs: [workspace],
      tempDir: scratch,
      turn: 1,
    };
    for (const command of [
      "git status --porcelain",
      "git diff -- packages/tui/src/run_status.ts packages/tui/test/run_status.test.ts",
    ]) {
      const result = await writable.execute({ command }, gitContext);
      assert.equal(
        result.isError,
        false,
        `${command} failed in the sandbox: ${String(result.content)}`,
      );
    }

    const registry = registerUniversalTools(new ToolRegistry(), {
      permission: "read-write",
    });
    assert.ok(
      registry.getDefinitions().some((tool) => tool.name === "exec_command"),
    );
    const originalFetch = globalThis.fetch;
    const requests: Array<{ input: unknown[] }> = [];
    try {
      globalThis.fetch = (async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)));
        const output =
          requests.length === 1
            ? [
                {
                  type: "function_call",
                  call_id: "exec-1",
                  name: "exec_command",
                  arguments: JSON.stringify({
                    command: `printf agent > ${JSON.stringify(path.join(connected, "agent.txt"))}`,
                  }),
                },
              ]
            : [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Done" }],
                },
              ];
        const event = {
          type: "response.completed",
          response: {
            status: "completed",
            output,
            usage: { input_tokens: 10, output_tokens: 2 },
          },
        };
        return new Response(
          `event: response.completed\ndata: ${JSON.stringify(event)}\n\n`,
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }) as typeof fetch;
      const agent = new Agent(
        {
          model: {
            id: "test",
            baseUrl: "https://example.test/v1",
            apiKey: "key",
          },
          systemPrompt: "Use the command tool.",
          connectedDirs: [connected],
          tempDir: scratch,
        },
        registry,
      );
      const result = await agent.run("Run a command");
      assert.equal(result.stopReason, "final_answer");
      assert.equal(
        readFileSync(path.join(connected, "agent.txt"), "utf8"),
        "agent",
      );
      assert.equal(requests.length, 2);
      assert.ok(
        requests[1]!.input.some(
          (item: any) =>
            item.type === "function_call_output" && item.call_id === "exec-1",
        ),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    console.log(
      "PASS: sandboxed commands enforce file and network boundaries; approved host command reaches localhost.",
    );
  } finally {
    rmSync(connected, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
