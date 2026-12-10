import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

for (const { permission, tui, sudo } of [
  { permission: "read-only", tui: false, sudo: false },
  { permission: "read-write", tui: false, sudo: false },
  { permission: "read-write", tui: true, sudo: false },
  { permission: "read-write", tui: false, sudo: true },
] as const) {
  test(
    `Docker /connect hot-mounts a ${permission} directory in the same Axiom run (${tui ? "TUI" : "piped input"}${sudo ? " with sudo" : ""})`,
    { timeout: 60_000 },
    async () => {
      const root = realpathSync.native(
        mkdtempSync(path.join(os.tmpdir(), "axiom-hot-mount-")),
      );
      const initial = path.join(root, "initial");
      const added = path.join(root, "added dir");
      const storage = path.join(root, "sessions");
      const written = path.join(added, "from-axiom.txt");
      mkdirSync(initial);
      mkdirSync(added);
      writeFileSync(path.join(added, "host-file.txt"), "live-host-file\n");
      const guest = `/axiom-connected/${createHash("sha256").update(added).digest("hex").slice(0, 24)}`;
      const runtimeStamp =
        'printf "RUNTIME %s %s %s %s\\n" "$(hostname)" "$PPID" "$(awk \'{print $22}\' /proc/$PPID/stat)" "$TMPDIR"';
      const rootMountMode = permission === "read-only" ? "ro" : "rw";
      const resetMarker = path.join(storage, "new-session-mount");
      const fixtures = {
        before: {
          name: "exec_command",
          arguments: {
            timeout_ms: 25_000,
            command: [
              'test -z "${AXIOM_API_KEY+x}${OPENAI_API_KEY+x}" || exit 30',
              `findmnt -n -o VFS-OPTIONS --mountpoint / | grep -Eq '(^|,)${rootMountMode}(,|$)' || exit 35`,
              `test "$(id -u):$(id -g)" = ${process.getuid?.()}:${process.getgid?.()} || exit 36`,
              `test "$(awk '/^NoNewPrivs:/ {print $2}' /proc/self/status)" = ${sudo ? 0 : 1} || exit 37`,
              ...(sudo
                ? [
                    'test "$(sudo -n id -u)" = 0 || exit 38',
                    "fixture=/tmp/axiom-apt",
                    'mkdir -m 0755 "$fixture" || exit 39',
                    'mkdir -p "$fixture/pkg/DEBIAN" || exit 40',
                    'printf "Package: axiom-sudo-fixture\\nVersion: 1\\nArchitecture: all\\nMaintainer: Axiom <axiom@example.invalid>\\nDescription: Axiom Docker integration fixture\\n" > "$fixture/pkg/DEBIAN/control" || exit 41',
                    'dpkg-deb --build --root-owner-group "$fixture/pkg" "$fixture/axiom-sudo-fixture.deb" || exit 42',
                    'sudo -n apt-get -y install "$fixture/axiom-sudo-fixture.deb" || exit 43',
                    `dpkg-query -W -f='\${Status}\\n' axiom-sudo-fixture | grep -qx 'install ok installed' || exit 44`,
                  ]
                : ["if sudo -n true; then exit 38; fi"]),
              `test ! -e ${guest} && printf scratch-kept > "$TMPDIR/probe" && ${runtimeStamp}`,
            ].join("\n"),
          },
        },
        after: {
          name: "exec_command",
          arguments: {
            command: [
              `test "$(cat ${guest}/host-file.txt)" = live-host-file || exit 31`,
              'test "$(cat "$TMPDIR/probe")" = scratch-kept || exit 32',
              permission === "read-only"
                ? `if printf write > ${guest}/from-axiom.txt; then exit 33; fi`
                : `printf write > ${guest}/from-axiom.txt || exit 34`,
              runtimeStamp,
            ].join("\n"),
          },
        },
        read: {
          name: "read",
          arguments: { files: [{ path: `${guest}/host-file.txt` }] },
        },
        fresh: { name: "exec_command", arguments: { command: runtimeStamp } },
        probeBeforeNew: {
          name: "exec_command",
          arguments: {
            command: [
              `trap 'if test -f ${guest}/host-file.txt; then printf mounted > /axiom-state/new-session-mount; fi; exit' TERM`,
              "printf running > /axiom-state/new-session-mount",
              "while :; do sleep 1; done",
            ].join("\n"),
          },
        },
        reset: {
          name: "exec_command",
          arguments: { command: `test ! -e ${guest} && printf detached` },
        },
      };
      const gateway = createServer(async (request, response) => {
        if (request.url !== "/v1/responses") {
          response.writeHead(404).end();
          return;
        }
        if (request.headers.authorization !== "Bearer fixture-key") {
          response.writeHead(401).end();
          return;
        }
        let raw = "";
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw);
        const user = body.input.findLast(
          (item: { role?: string }) => item.role === "user",
        );
        const prompt =
          typeof user.content === "string"
            ? user.content
            : user.content.map((part: { text: string }) => part.text).join(" ");
        if (prompt === "hold") {
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.flushHeaders();
          return;
        }
        const callId = `fixture-${prompt}`;
        const result = body.input.findLast(
          (item: { type?: string; call_id?: string }) =>
            item.type === "function_call_output" && item.call_id === callId,
        );
        const fixture = fixtures[prompt as keyof typeof fixtures];
        if (!fixture) {
          response.writeHead(400).end();
          return;
        }
        const hasSudoInstructions = body.input.some(
          (item: { role?: string; content?: unknown }) =>
            item.role === "developer" &&
            typeof item.content === "string" &&
            item.content.includes("passwordless sudo"),
        );
        if (hasSudoInstructions !== sudo) {
          response.writeHead(400).end("Unexpected container sudo instructions");
          return;
        }
        const resultText =
          typeof result?.output === "string"
            ? result.output
            : JSON.stringify(result?.output);
        const runtime = resultText?.match(
          /RUNTIME [a-z0-9]+ \d+ \d+ \/axiom-state\/\.scratch\/axiom-[a-zA-Z0-9]+/,
        )?.[0];
        const passed =
          prompt === "read"
            ? resultText?.includes("live-host-file")
            : resultText?.includes(
                "session read-write; environment read-write",
              ) &&
              resultText.includes("exit_code=0") &&
              (prompt === "reset" ? resultText.includes("detached") : runtime);
        const text = passed
          ? `PASS ${prompt}${runtime ? ` ${runtime}` : ""}`
          : `FAIL ${prompt} ${resultText}`;
        const output = result
          ? [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text }],
              },
            ]
          : [
              {
                type: "function_call",
                call_id: callId,
                name: fixture.name,
                arguments: JSON.stringify(fixture.arguments),
              },
            ];
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        if (result)
          response.write(
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`,
          );
        response.end(
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              status: "completed",
              output,
              usage: { input_tokens: 20, output_tokens: 5 },
            },
          })}\n\n`,
        );
      });
      let child: ReturnType<typeof spawn> | undefined;
      let exited: Promise<unknown[]> | undefined;
      let transcript = "";
      let offset = 0;
      const waitFor = async (pattern: RegExp, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          // The renderer emits terminal mode switches as well as color and cursor sequences.
          const display = tui
            ? stripTerminalSequences(
                transcript.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""),
              )
            : transcript;
          const match = pattern.exec(display.slice(offset));
          if (match) {
            offset += match.index + match[0].length;
            return match;
          }
          if (child?.exitCode !== null || Date.now() >= deadline)
            throw new Error(`Missing ${pattern}\n${transcript.slice(-5000)}`);
          await delay(25);
        }
      };
      try {
        gateway.listen(0, "127.0.0.1");
        await once(gateway, "listening");
        const address = gateway.address();
        assert.ok(address && typeof address === "object");
        const args = [
          "--docker",
          ...(!sudo && permission === "read-write" ? ["--no-docker-sudo"] : []),
          "--connect",
          initial,
          "--permission",
          permission,
          "--sessions-dir",
          storage,
          "--model",
          "docker-fixture",
          "--model-transport=http",
          "--api-key",
          "fixture-key",
          "--base-url",
          `http://host.docker.internal:${address.port}/v1`,
        ];
        const cli = [
          process.execPath,
          "--experimental-strip-types",
          "packages/tui/src/cli.ts",
          ...args,
        ];
        if (tui) {
          const terminal = [
            "sh",
            "-c",
            'stty rows 32 columns 150; exec "$@"',
            "pty",
            "npm",
            "run",
            "axiom",
            "--",
            ...args,
          ];
          // macOS ships BSD script. Linux ships util-linux script, which expects a shell command.
          const quote = (value: string) =>
            `'${value.replaceAll("'", "'\\''")}'`;
          const pty =
            process.platform === "darwin"
              ? [
                  "sh",
                  "-c",
                  'cat | script -q /dev/null "$@"',
                  "pty",
                  ...terminal,
                ]
              : ["script", "-qefc", terminal.map(quote).join(" "), "/dev/null"];
          child = spawn(pty[0]!, pty.slice(1), {
            stdio: "pipe",
            env: { ...process.env, TERM: "xterm-256color" },
          });
        } else child = spawn(cli[0]!, cli.slice(1), { stdio: "pipe" });
        child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
          transcript += chunk;
        });
        child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
          transcript += chunk;
        });
        exited = once(child, "close");
        const key = (sequence: string) => child!.stdin!.write(sequence);
        const send = (line: string) =>
          key(tui ? `\x1b[200~${line}\x1b[201~\r` : `${line}\n`);

        if (tui) {
          await waitFor(/F2 Tools · F3 Graphs · F4 Sketch[\s\S]*── Message/);
          key("\x1bOR"); // F3
          await waitFor(/Axiom \/ Task graphs/);
          key("\x1b");
          await waitFor(/── Message/);
        } else await waitFor(/axiom>/);
        send("before");
        const first = await waitFor(
          /PASS before (RUNTIME [a-z0-9]+ \d+ \d+ \/axiom-state\/\.scratch\/axiom-[a-zA-Z0-9]+)/,
          sudo ? 35_000 : undefined,
        );
        const container = first[1]!.split(" ")[1]!;
        const config = await promisify(execFile)(
          "docker",
          ["inspect", "--format", "{{json .Config.Env}}", container],
          { timeout: 10_000 },
        );
        assert.ok(
          (JSON.parse(config.stdout) as string[]).every(
            (entry) => !/^(AXIOM_API_KEY|OPENAI_API_KEY)=/.test(entry),
          ),
        );
        if (tui) {
          await waitFor(/Session status/);
          const fresh = await promisify(execFile)(
            "docker",
            [
              "exec",
              container,
              "node",
              "--experimental-strip-types",
              "/opt/axiom/packages/tui/src/cli.ts",
              "--prompt",
              "fresh",
              "--sessions-dir=/tmp/axiom-fresh-sessions",
              "--model=docker-fixture",
              "--model-transport=http",
              "--api-key=fixture-key",
              `--base-url=http://host.docker.internal:${address.port}/v1`,
            ],
            { timeout: 10_000 },
          );
          assert.match(fresh.stdout, /PASS fresh RUNTIME/);
          assert.doesNotMatch(fresh.stdout, /\x1e\{/);
        }
        const recorded = () =>
          readdirSync(storage).filter((file) => file.endsWith(".jsonl"));
        const [session] = recorded();
        assert.ok(session);
        if (tui) {
          send(`/connect ${path.join(root, "missing")}`);
          await waitFor(/Docker connection failed:/);
        }
        send(`/connect "${added}"`);
        await waitFor(new RegExp(`Connected \\(${permission}\\): ${guest}`));
        send("read");
        await waitFor(/PASS read/);
        send("after");
        const second = await waitFor(
          /PASS after (RUNTIME [a-z0-9]+ \d+ \d+ \/axiom-state\/\.scratch\/axiom-[a-zA-Z0-9]+)/,
        );
        assert.equal(
          second[1],
          first[1],
          "the container, Agent process and scratch path stayed the same",
        );
        assert.deepEqual(recorded(), [session]);
        assert.match(
          readFileSync(path.join(storage, session), "utf8"),
          /PASS before/,
        );
        assert.equal(existsSync(written), permission === "read-write");
        if (permission === "read-write")
          assert.equal(readFileSync(written, "utf8"), "write");

        send("probeBeforeNew");
        const probeDeadline = Date.now() + 10_000;
        while (!existsSync(resetMarker) && Date.now() < probeDeadline)
          await delay(25);
        assert.equal(readFileSync(resetMarker, "utf8"), "running");
        send("/new");
        const [, newSession] = await waitFor(
          /Started new session: (\/axiom-state\/[^\s]+\.jsonl)/,
        );
        assert.equal(readFileSync(resetMarker, "utf8"), "mounted");
        send("reset");
        await waitFor(/PASS reset/);
        if (!tui && permission === "read-only") {
          const exec = promisify(execFile);
          const sessionsBeforeResume = recorded();
          const resumedFile = path.join(storage, path.basename(newSession!));
          const lockPath = `${resumedFile}.lock`;
          const resume = () =>
            exec(
              cli[0]!,
              [
                ...cli.slice(1),
                "--resume",
                path.basename(resumedFile),
                "--prompt",
                "fresh",
              ],
              { timeout: 10_000 },
            );
          await assert.rejects(resume(), /SESSION_LOCKED/);
          await exec("docker", ["kill", "--signal=KILL", container], {
            timeout: 10_000,
          });
          assert.deepEqual(await exited, [137, null]);
          assert.ok(existsSync(lockPath));
          const resumed = await resume();
          assert.match(resumed.stdout, /PASS fresh RUNTIME/);
          assert.deepEqual(recorded(), sessionsBeforeResume);
          assert.match(readFileSync(resumedFile, "utf8"), /PASS fresh/);
          return;
        }
        if (tui) {
          send("hold");
          await waitFor(/Waiting for model/);
          key("\x1b"); // Esc stops the unanswered submission and restores the host draft.
          await waitFor(/Prompt restored to the input box\./);
          key("\x03");
          await waitFor(/Ctrl\+C again to save and exit/);
          key("\x03");
          await waitFor(/Saving conversation… Conversation saved\./);
        } else send("/exit");
        child.stdin!.end();
        const [code] = await exited;
        assert.equal(code, 0, transcript);
      } finally {
        if (child?.exitCode === null && child.signalCode === null) {
          if (tui) {
            child.stdin?.write("\x03");
            await delay(150);
            if (child.exitCode === null) child.stdin?.write("\x03");
          } else child.kill("SIGTERM");
          child.stdin?.end();
          if (exited)
            await Promise.race([
              exited,
              delay(4_000, undefined, { ref: false }),
            ]);
          if (child.exitCode === null) {
            child.kill("SIGTERM");
            child.stdout?.destroy();
            child.stderr?.destroy();
          }
        }
        gateway.closeAllConnections();
        await new Promise<void>((resolve) => gateway.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
}
