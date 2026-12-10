import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const host = process.env.AXIOM_TEST_SSH_ALIAS;
const workspace = process.env.AXIOM_TEST_SSH_PROJECT;
const state = process.env.AXIOM_TEST_SSH_STATE;

for (const mode of ["sandbox", "docker"] as const) {
  test(
    `OpenSSH devbox ${mode} runs and resumes against its remote workspace`,
    {
      skip:
        !host || !workspace || !state
          ? "Set the SSH integration fixture variables"
          : false,
      timeout: 180_000,
    },
    async (t) => {
      const token = randomUUID();
      const marker = `ssh-${mode}-${randomUUID()}`;
      const command =
        'printf "cwd=%s\\n" "$PWD"; printf "virtualized=%s\\n" "${AXIOM_VIRTUALIZED-}"; printf "credential=%s\\n" "${AXIOM_API_KEY-}${OPENAI_API_KEY-}"';
      let sawCommand = false;
      let restored = false;
      const gatewayEvents = new EventEmitter();
      const gateway = createServer(async (req, res) => {
        if (req.method !== "POST" || req.url !== "/v1/responses") {
          res.writeHead(404).end();
          return;
        }
        try {
          assert.equal(req.headers.authorization, `Bearer ${token}`);
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const prompt =
            JSON.stringify(
              request.input.findLast(
                (item: { role?: string }) => item.role === "user",
              ),
            ) ?? "";
          if (prompt.includes(`${marker}-disconnect`)) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write('data: {"type":"response.created"}\n\n');
            gatewayEvents.emit("prompt-started");
            return;
          }
          const result = request.input.find(
            (item: { type: string; call_id?: string }) =>
              item.type === "function_call_output" &&
              item.call_id === "ssh-fixture-command",
          );
          let reply: string | undefined;
          if (result) {
            assert.match(result.output, /exit_code=0/);
            assert.ok(
              result.output.includes(
                `cwd=${mode === "docker" ? "/workspace/" : workspace}`,
              ),
            );
            assert.ok(
              result.output.includes(
                `virtualized=${mode === "docker" ? "1" : ""}\n`,
              ),
            );
            assert.match(result.output, /credential=\s*$/);
            sawCommand = true;
            reply = "command verified";
          }
          const input = JSON.stringify(request.input);
          if (prompt.includes(`${marker}-resume`)) {
            assert.ok(input.includes(`${marker}-start`));
            assert.ok(input.includes(`${marker}-disconnect`));
            restored = true;
            reply = "session verified";
          }
          const output = reply
            ? [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: reply }],
                },
              ]
            : [
                {
                  type: "function_call",
                  call_id: "ssh-fixture-command",
                  name: "exec_command",
                  arguments: JSON.stringify({ command }),
                },
              ];
          res
            .writeHead(200, { "content-type": "text/event-stream" })
            .end(
              `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output } })}\n\n`,
            );
        } catch (error) {
          res.writeHead(400).end(String(error));
        }
      });
      t.after(() => {
        gateway.close();
        gateway.closeAllConnections();
      });
      gateway.listen(0, "127.0.0.1");
      await once(gateway, "listening");
      const address = gateway.address();
      assert.ok(address && typeof address === "object");
      const store = path.posix.join(state!, marker);
      const args = [
        "--experimental-strip-types",
        cli,
        "--ssh",
        host!,
        ...(mode === "docker" ? ["--docker"] : []),
        "--connect",
        workspace!,
        "--sessions-dir",
        store,
        "--permission",
        "read-only",
        "--api-key",
        token,
        "--model-transport=http",
        `--base-url=http://127.0.0.1:${address.port}/v1`,
      ];
      await exec(process.execPath, [...args, "-p", `${marker}-start`], {
        signal: t.signal,
      });
      assert.ok(sawCommand);
      t.diagnostic(
        "Verified the remote command and client-only model credential.",
      );
      const remoteStore = `'${store.replaceAll("'", "'\\''")}'`;
      const { stdout: journals } = await exec(
        "ssh",
        [
          "-T",
          "-o",
          "BatchMode=yes",
          "--",
          host!,
          `find ${remoteStore} -maxdepth 1 -name '*.jsonl' -type f -printf '%f\\n'`,
        ],
        { signal: t.signal },
      );
      const sessionFile = journals.trim();
      assert.match(sessionFile, /^[A-Za-z0-9][A-Za-z0-9_.-]*\.jsonl$/);
      const disconnected = spawn(
        process.execPath,
        [...args, "--resume", sessionFile, "-p", `${marker}-disconnect`],
        {
          stdio: ["ignore", "ignore", "pipe"],
          signal: t.signal,
        },
      );
      t.after(() => disconnected.kill());
      const closed = once(disconnected, "close");
      const diagnostics = text(disconnected.stderr);
      await Promise.race([
        once(gatewayEvents, "prompt-started", { signal: t.signal }),
        closed.then(async ([code, signal]) => {
          const stderr = (await diagnostics).trim();
          throw new Error(
            `SSH session ended before the disconnect check (${signal ?? code}).${stderr ? `\n${stderr}` : ""}`,
          );
        }),
      ]);
      t.diagnostic(
        "Interrupting the second SSH session while its model request is active.",
      );
      disconnected.kill("SIGTERM");
      assert.notEqual((await closed)[0], 0);

      const resumeArgs = [
        ...args,
        "--resume",
        sessionFile,
        "-p",
        `${marker}-resume`,
      ];
      for (let attempt = 0; ; attempt++) {
        try {
          await exec(process.execPath, resumeArgs, { signal: t.signal });
          break;
        } catch (error) {
          const stderr = (error as { stderr?: string }).stderr;
          if (attempt === 20 || !stderr?.includes("SESSION_LOCKED"))
            throw error;
          await delay(500, undefined, { signal: t.signal });
        }
      }
      assert.ok(restored);
      t.diagnostic("Resumed the saved session after disconnect.");
    },
  );
}
