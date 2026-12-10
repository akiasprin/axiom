import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { runSsh } from "../src/ssh/client.ts";
import {
  SSH_PROTOCOL_VERSION,
  type SshLaunchRequest,
} from "../src/ssh/protocol.ts";

const clientUrl = new URL("../src/ssh/client.ts", import.meta.url).href;
const protocolUrl = new URL("../src/ssh/protocol.ts", import.meta.url).href;
const terminalUrl = new URL("../src/docker/docker_terminal.ts", import.meta.url)
  .href;
const options = {
  args: [],
  directories: ["/srv/project"],
  apiKey: "client-fixture-secret",
  modelTransport: "http",
  permission: "read-only",
} as const;
const observedEnv = [
  "AXIOM_API_KEY",
  "OPENAI_API_KEY",
  "AXIOM_BASE_URL",
  "AXIOM_MODEL",
  "AXIOM_EFFORT",
];

const fakeSsh = `
  import assert from "node:assert/strict";
  import { appendFileSync, writeFileSync } from "node:fs";
  import readline from "node:readline";
  import { FrameChannel } from ${JSON.stringify(terminalUrl)};
  import { SSH_HEARTBEAT, SSH_PROTOCOL_VERSION } from ${JSON.stringify(protocolUrl)};

  const script = process.env.AXIOM_TEST_SSH_MODE;
  const record = (entry) => appendFileSync(process.env.AXIOM_TEST_SSH_LOG, JSON.stringify(entry) + "\\n");
  const channel = new FrameChannel("guest-to-host");
  let request;
  let announced = false;
  let acknowledged = false;
  const ready = (version = SSH_PROTOCOL_VERSION) => {
    announced = true;
    const permission = script === "bad-permission" ? "read-write" : script === "legacy" ? undefined : request.permission;
    process.stdout.write(JSON.stringify({ version, mode: request.mode, permission, workspace: request.directories[0] }) +
      "\\nplain\\x1b[2J output\\u202e\\n");
  };
  const lines = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const line of lines) {
    if (!request) {
      request = JSON.parse(line);
      record({
        request,
        argv: process.argv.slice(2),
        env: Object.fromEntries(${JSON.stringify(observedEnv)}.map((name) => [name, process.env[name]])),
        hasLauncherApiKeyInEnv: Object.values(process.env).some((value) => value.includes(${JSON.stringify(options.apiKey)})),
      });
      if (script === "reject") {
        await new Promise((resolve) => process.stderr.write("\\x1b[31mPermission denied\\x1b[0m\\u202e\\n", resolve));
        process.exit(23);
      }
      if (script === "timeout") {
        process.on("SIGTERM", () => {
          record({ signal: "SIGTERM" });
          process.exit(0);
        });
        setInterval(() => {}, 1_000);
        writeFileSync(process.env.AXIOM_TEST_SSH_LOG + ".timeout-armed", "");
      } else if (script === "connection-failed") process.exit(255);
      else if (script === "bad-version") ready(99);
      else if (script !== "pipe") ready();
      continue;
    }
    if (line === SSH_HEARTBEAT) {
      if (script === "pipe" && !announced) {
        record({ startupHeartbeat: true });
        ready();
      }
      continue;
    }
    if (channel.acceptKey(line)) {
      record({ authenticated: true });
      if (script === "connection-lost") process.exit(255);
      if (script === "tty") {
        await new Promise((resolve) => process.stderr.write("tty\\x1b[31m diagnostic\\x1b[0m\\u202e\\n", resolve));
        break;
      }
      continue;
    }
    const frame = channel.decode(line);
    assert.ok(frame, "expected an authenticated client frame");
    if (frame.type === "input_line") {
      if (script === "disconnect") break;
      if (frame.line === "/new") {
        record({ input: frame.line });
        setTimeout(() => {
          acknowledged = true;
          process.stdout.write(channel.encode({ type: "new_session_done" }));
        }, 60);
      } else {
        assert.ok(acknowledged, "client sent another command before /new was acknowledged");
        assert.equal(frame.line, "x".repeat(256 * 1024));
        record({ inputBytes: frame.line.length });
      }
    } else if (frame.type === "input_eof") {
      record({ logicalEof: true });
      process.stdout.write(channel.encode({ type: "model_request", id: 1, request: { route: "models" } }));
    } else if (frame.type === "model_head") {
      assert.equal(frame.status, 204);
      record({ gatewayStatus: frame.status });
      break;
    }
  }
  lines.close();
  process.stdin.destroy();
`;

function launch(
  t: test.TestContext,
  script: string,
  config: {
    args?: string[];
    directories?: string[];
    docker?: boolean;
    permission?: SshLaunchRequest["permission"];
    tty?: boolean;
  } = {},
) {
  const temporary = mkdtempSync(path.join(os.tmpdir(), "axiom-ssh-client-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const executable = path.join(temporary, "ssh");
  const fixture = path.join(temporary, "fixture.mjs");
  const log = path.join(temporary, "log.jsonl");
  writeFileSync(
    executable,
    '#!/bin/sh\nexec "$AXIOM_TEST_SSH_NODE" --experimental-strip-types "$AXIOM_TEST_SSH_FIXTURE" "$@"\n',
    { mode: 0o700 },
  );
  writeFileSync(fixture, fakeSsh);
  writeFileSync(log, "");
  const launcher = `
    import { appendFileSync, existsSync } from "node:fs";
    import { runSsh } from ${JSON.stringify(clientUrl)};
    import { SSH_HEARTBEAT_INTERVAL_MS, SSH_READY_TIMEOUT_MS } from ${JSON.stringify(protocolUrl)};
    const config = ${JSON.stringify(config)};
    if (config.tty) {
      Object.defineProperty(process.stdin, "isTTY", { value: true });
      Object.defineProperty(process.stdout, "isTTY", { value: true });
    }
    const { setInterval, setTimeout } = globalThis;
    globalThis.setInterval = (fn, ms, ...args) =>
      setInterval(fn, ms === SSH_HEARTBEAT_INTERVAL_MS ? 40 : ms, ...args);
    if (process.env.AXIOM_TEST_SSH_MODE === "timeout") {
      globalThis.setTimeout = (fn, ms, ...args) => {
        if (ms !== SSH_READY_TIMEOUT_MS) return setTimeout(fn, ms, ...args);
        const timer = setTimeout(() => {
          if (existsSync(process.env.AXIOM_TEST_SSH_LOG + ".timeout-armed")) fn(...args);
          else timer.refresh();
        }, 40);
        return timer;
      };
    }
    globalThis.fetch = async (url, init) => {
      appendFileSync(process.env.AXIOM_TEST_SSH_LOG, JSON.stringify({
        gateway: url, authorization: new Headers(init.headers).get("authorization"),
      }) + "\\n");
      return new Response(null, { status: 204 });
    };
    try {
      process.exitCode = await runSsh("devbox.test-01", {
        ...${JSON.stringify(options)},
        permission: config.permission ?? ${JSON.stringify(options.permission)},
        args: config.args ?? [],
        directories: config.directories ?? ${JSON.stringify(options.directories)},
        docker: config.docker,
        disableSudo: config.docker,
        sessionsDir: "/srv/session storage",
      });
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  `;
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", launcher],
    {
      env: {
        ...process.env,
        PATH: `${temporary}${path.delimiter}${process.env.PATH ?? ""}`,
        AXIOM_TEST_SSH_NODE: process.execPath,
        AXIOM_TEST_SSH_FIXTURE: fixture,
        AXIOM_TEST_SSH_MODE: script,
        AXIOM_TEST_SSH_LOG: log,
        AXIOM_API_KEY: "environ-axiom-key",
        OPENAI_API_KEY: "environ-openai-key",
        AXIOM_BASE_URL: "https://fixture.invalid/v1",
        AXIOM_MODEL: "fixture-model",
        AXIOM_EFFORT: "high",
        AXIOM_SERVICE_TIER: undefined,
        AXIOM_CONTEXT_WINDOW: undefined,
        AXIOM_MAX_INPUT_TOKENS: undefined,
        AXIOM_MAX_OUTPUT_TOKENS: undefined,
        AXIOM_NETWORK_ALLOWLISTS: undefined,
        AXIOM_UNKNOWN_SETTING: "excluded-from-worker-env",
      },
      stdio: "pipe",
      timeout: 12_000,
    },
  );
  t.after(() => child.kill());
  child.stdin.on("error", () => {});
  const done = Promise.all([
    once(child, "close"),
    text(child.stdout),
    text(child.stderr),
  ]).then(([[code, signal], stdout, stderr]) => ({
    code,
    signal,
    stdout,
    stderr,
    lines: readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  }));
  return { child, done };
}

test("SSH validates aliases and explicit Linux paths before launch", async () => {
  const valid = { ...options, args: [] };
  for (const host of [
    "",
    "-oProxyCommand=whoami",
    "user@devbox",
    "ssh://devbox",
    "devbox;echo",
    "devbox\n",
  ]) {
    await assert.rejects(runSsh(host, valid), /safe OpenSSH host alias/);
  }
  for (const directories of [
    undefined,
    [],
    ["."],
    ["~/repo"],
    ["C:\\repo"],
    ["/srv/repo\n"],
  ]) {
    await assert.rejects(
      runSsh("devbox", { ...valid, directories }),
      /absolute Linux directory paths in --connect/,
    );
  }
  await assert.rejects(
    runSsh("devbox", { ...valid, sessionsDir: "sessions" }),
    /--sessions-dir must be an absolute Linux directory/,
  );
  await assert.rejects(
    runSsh("devbox", { ...valid, args: ["--api-key=guest-secret"] }),
    /local option/,
  );
});

test("SSH pipes commands with /new acknowledgement, startup heartbeat, and local model authentication", async (t) => {
  const directories = [
    "/srv/repo with 'quotes';$(printf literal)",
    "/srv/other",
  ];
  const { child, done } = launch(t, "pipe", { directories });
  child.stdin.end(`/new\n${"x".repeat(256 * 1024)}\n`);
  const { code, signal, stdout, stderr, lines } = await done;
  assert.equal(signal, null);
  assert.equal(code, 0, stderr);
  assert.equal(stdout, "plain output\n");
  const [start, ...events] = lines;
  assert.deepEqual(start.argv.slice(-3), [
    "--",
    "devbox.test-01",
    "axiom --ssh-worker",
  ]);
  for (const required of [
    "-T",
    "-a",
    "-x",
    "StrictHostKeyChecking=yes",
    "ClearAllForwardings=yes",
    "RemoteCommand=none",
  ]) {
    assert.ok(start.argv.includes(required), `missing SSH option ${required}`);
  }
  assert.deepEqual(start.request, {
    version: SSH_PROTOCOL_VERSION,
    mode: "sandbox",
    interactive: false,
    args: [],
    directories,
    sessionsDir: "/srv/session storage",
    baseUrl: "https://fixture.invalid/v1",
    modelTransport: "http",
    permission: "read-only",
    workerEnv: { AXIOM_MODEL: "fixture-model", AXIOM_EFFORT: "high" },
  });
  assert.deepEqual(start.env, {});
  assert.equal(start.hasLauncherApiKeyInEnv, false);
  assert.doesNotMatch(
    JSON.stringify(start),
    /client-fixture-secret|environ-axiom-key|environ-openai-key/,
  );
  assert.deepEqual(events, [
    { startupHeartbeat: true },
    { authenticated: true },
    { input: "/new" },
    { inputBytes: 256 * 1024 },
    { logicalEof: true },
    {
      gateway: "https://fixture.invalid/v1/models",
      authorization: "Bearer client-fixture-secret",
    },
    { gatewayStatus: 204 },
  ]);
});

test(
  "SSH worker runs a bypass command with the launch permission",
  { skip: process.platform !== "linux" },
  (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "axiom-ssh-worker-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, "repo"));
    // Only the SSH transport is local. Both ends use the real CLI and handshake.
    writeFileSync(
      path.join(root, "ssh"),
      '#!/bin/sh\nexec "$AXIOM_TEST_NODE" --experimental-strip-types "$AXIOM_TEST_CLI" --ssh-worker\n',
      { mode: 0o700 },
    );
    const launcher = `
    import { main } from ${JSON.stringify(new URL("../src/app/main.ts", import.meta.url).href)};
    globalThis.fetch = async (url, init) => {
      if (!String(url).endsWith("/responses")) return Response.json({ id: "fixture" });
      const request = JSON.parse(String(init.body));
      const previous = request.input.find(item => item.type === "function_call_output" && item.call_id === "ssh-exec");
      const output = previous
        ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: String(previous.output) }] }]
        : [{type: "function_call", name: "exec_command", call_id: "ssh-exec",
            arguments: JSON.stringify({command: "printf ssh-ok > worker-output", workspace_access: "read_only"})}];
      const event = {type: "response.completed", response: {status: "completed", output, usage: {input_tokens: 1, output_tokens: 1}}};
      return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
        headers: {"Content-Type": "text/event-stream"},
      });
    };
    await main(["--ssh", "devbox", "--connect", process.env.HOME + "/repo",
      "--sessions-dir", process.env.HOME + "/sessions", "--api-key=fixture",
      "--model-transport=http", "--model=fixture", "--permission=bypass-permissions"]);
  `;
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", launcher],
      {
        env: {
          ...process.env,
          PATH: `${root}${path.delimiter}${process.env.PATH ?? ""}`,
          HOME: root,
          AXIOM_TEMP_PARENT_DIR: root,
          AXIOM_TEST_NODE: process.execPath,
          AXIOM_TEST_CLI: path.resolve(import.meta.dirname, "../src/cli.ts"),
          AXIOM_BASE_URL: "https://fixture.invalid/v1",
        },
        input: "/connect\nrun the shell command\n",
        encoding: "utf8",
        timeout: 12_000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /Connected directories \(bypass-permissions\)/);
    assert.match(result.stdout, /exec_command \(bypass-permissions, host\)/);
    assert.equal(
      readFileSync(path.join(root, "repo", "worker-output"), "utf8"),
      "ssh-ok",
    );
  },
);

test("SSH requires an exact permission acknowledgement for bypass before authentication", async (t) => {
  for (const script of ["bad-permission", "legacy"]) {
    const { child, done } = launch(t, script, {
      permission: "bypass-permissions",
    });
    child.stdin.end();
    const { code, stderr, lines } = await done;
    assert.equal(code, 1);
    assert.match(stderr, /requested permission/);
    assert.equal(lines[0].request.permission, "bypass-permissions");
    assert.equal(lines.length, 1);
  }
  const { child, done } = launch(t, "legacy");
  child.stdin.end();
  const { code, stderr, lines } = await done;
  assert.equal(code, 0, stderr);
  assert.equal(lines[1].authenticated, true);
});

test("SSH runs Docker one-shot prompts in-band even from a TTY", async (t) => {
  const args = ["-p", "literal ; $(printf text)\nsecond line"];
  const { child, done } = launch(t, "one-shot", {
    args,
    docker: true,
    permission: "bypass-permissions",
    tty: true,
  });
  child.stdin.write("this stdin is open and unused\n");
  const { code, signal, stderr, lines } = await done;
  assert.equal(signal, null);
  assert.equal(code, 0, stderr);
  assert.deepEqual(lines[0].argv.slice(-3), [
    "--",
    "devbox.test-01",
    "axiom --ssh-worker",
  ]);
  assert.equal(lines[0].request.mode, "docker");
  assert.equal(lines[0].request.permission, "bypass-permissions");
  assert.equal(lines[0].request.interactive, false);
  assert.equal(lines[0].request.disableSudo, true);
  assert.deepEqual(lines[0].request.args, args);
  assert.deepEqual(lines.slice(1).map(Object.keys), [
    ["authenticated"],
    ["logicalEof"],
    ["gateway", "authorization"],
    ["gatewayStatus"],
  ]);
});

test("SSH uses the shared terminal in TTY mode", async (t) => {
  const { done } = launch(t, "tty", { tty: true });
  const { code, signal, stdout, stderr, lines } = await done;
  assert.equal(signal, null);
  assert.equal(code, 0, stderr);
  assert.equal(lines[0].request.interactive, true);
  assert.deepEqual(lines.slice(1), [{ authenticated: true }]);
  assert.equal(stdout, "plain output\n");
  assert.equal(stderr, "tty diagnostic\n");
});

test("SSH disconnect releases a piped /new awaiting acknowledgement", async (t) => {
  const { child, done } = launch(t, "disconnect");
  child.stdin.write("/new\n");
  const { code, signal, stderr, lines } = await done;
  assert.equal(signal, null);
  assert.equal(code, 0, stderr);
  assert.deepEqual(lines.slice(1), [{ authenticated: true }]);
});

test("SSH shows sanitized pre-readiness diagnostics and preserves the worker exit status", async (t) => {
  const { done } = launch(t, "reject", { tty: true });
  const { code, stdout, stderr, lines } = await done;
  assert.equal(code, 23);
  assert.equal(stdout, "");
  assert.equal(stderr, "Permission denied\n");
  assert.equal(lines.length, 1);
});

test("SSH rejects an incompatible readiness response before sending the frame key", async (t) => {
  const { done } = launch(t, "bad-version");
  const { code, stdout, stderr, lines } = await done;
  assert.equal(code, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /readiness does not match/);
  assert.equal(lines.length, 1);
});

test("SSH reports connection failure and loss with the target and mode", async (t) => {
  const failed = await launch(t, "connection-failed").done;
  assert.equal(failed.code, 255);
  assert.match(
    failed.stderr,
    /SSH connection to devbox\.test-01 failed \(SSH sandbox, exit 255\)/,
  );
  const lost = await launch(t, "connection-lost", { docker: true }).done;
  assert.equal(lost.code, 255);
  assert.match(
    lost.stderr,
    /SSH connection to devbox\.test-01 was lost \(SSH \+ Docker, exit 255\)/,
  );
});

test("SSH times out and terminates a worker that never reports readiness", async (t) => {
  const { done } = launch(t, "timeout");
  const { code, stderr, lines } = await done;
  assert.equal(code, 1);
  assert.match(
    stderr,
    /Timed out waiting for the SSH worker on devbox.test-01/,
  );
  assert.deepEqual(lines.slice(1), [{ signal: "SIGTERM" }]);
});
