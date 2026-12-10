import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, statfsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionStore } from "@axiom/harness";

const cliUrl = new URL("../src/app/main.ts", import.meta.url).href;
const terminalUrl = new URL(
  "../src/terminal/interactive_input.ts",
  import.meta.url,
).href;
const hasReadOnlyBackend =
  process.platform === "linux" &&
  existsSync("/usr/local/bin/axiom-readonly-exec") &&
  statfsSync("/tmp").type === 0x01021994 &&
  existsSync("/dev/shm") &&
  statSync("/dev/shm").dev !== statSync("/tmp").dev;

test(
  "interactive command jobs wake the idle agent and settle before session replacement",
  { skip: !hasReadOnlyBackend },
  () => {
    const root = mkdtempSync("/dev/shm/axiom-exec-jobs-cli-");
    const sessionsDir = path.join(root, "sessions");
    const session = SessionStore.create({
      connectedDirs: [root],
      modelId: "test-model",
      permission: "read-write",
      sessionsDir,
    });
    const release = path.join(root, "release");
    const script = `
    import assert from "node:assert/strict";
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    import { SessionStore } from "@axiom/harness";
    import { main } from ${JSON.stringify(cliUrl)};
    import { InteractiveTerminal } from ${JSON.stringify(terminalUrl)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    const terminalRead = InteractiveTerminal.prototype.read;
    let reads = 0;
    let requests = 0;
    let jobId;
    let jobToStop;
    let jobScratch;
    let jobLog;
    let jobToStopLog;
    const open = () => SessionStore.open(${JSON.stringify(session.filePath)}, { sessionsDir: ${JSON.stringify(sessionsDir)}, repair: false });
    const waitFor = async (text) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        if (open().getConversationHistory().at(-1)?.text === text) return;
        await setTimeout(10);
      }
      throw new Error("Conversation never reached: " + text);
    };
    InteractiveTerminal.prototype.read = async () => {
      switch (reads++) {
        case 0:
          return "Start the test command";
        case 1:
          await waitFor("The command is running.");
          writeFileSync(${JSON.stringify(release)}, "continue");
          await waitFor("The command finished.");
          return "Start a second command";
        case 2:
          await waitFor("The second command is running.");
          assert.ok(existsSync(jobScratch));
          assert.ok(existsSync(jobToStopLog));
          return "/new";
        default:
          assert.ok(!existsSync(jobScratch), "the previous session must settle its job and remove its scratch directory");
          assert.ok(!existsSync(jobLog));
          assert.ok(!existsSync(jobToStopLog));
          return "/exit";
      }
    };
    const answer = (text) => [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }];
    const call = (id, name, args) => [{ type: "function_call", call_id: id, name, arguments: JSON.stringify(args) }];
    globalThis.fetch = async (_url, init) => {
      if (init?.method !== "POST") return Response.json({ id: "test-model" });
      const body = JSON.parse(String(init.body));
      if (!body.tools?.some((tool) => tool.name === "exec_command")) return Response.json({ input_tokens: 64 });
      const notices = body.input.filter((item) => item.role === "user" && typeof item.content === "string" && item.content.startsWith("[internal] Command"));
      let output;
      switch (++requests) {
        case 1:
          for (const name of ["exec_status", "exec_wait", "exec_cancel"]) assert.ok(body.tools.some((tool) => tool.name === name));
          output = call("launch", "exec_command", { command: "while [ ! -f release ]; do sleep 0.02; done; printf command-finished", workspace_access: "read_only", mode: "auto", yield_after_ms: 200, timeout_ms: 6000 });
          break;
        case 2: {
          const result = body.input.find((item) => item.type === "function_call_output" && item.call_id === "launch");
          const job = JSON.parse(result.output);
          jobId = job.jobId;
          jobLog = job.snapshot.outputLog.path;
          assert.ok(jobId);
          assert.ok(existsSync(jobLog));
          assert.equal(notices.length, 0);
          output = answer("The command is running.");
          break;
        }
        case 3:
          assert.equal(notices.length, 1);
          assert.ok(notices[0].content.includes(jobId));
          assert.ok(!notices[0].content.includes("command-finished"));
          output = call("status", "exec_status", { job_id: jobId });
          break;
        case 4: {
          const result = body.input.find((item) => item.type === "function_call_output" && item.call_id === "status");
          assert.match(result.output, /command-finished/);
          assert.equal(readFileSync(jobLog, "utf8"), "command-finished");
          assert.equal(notices.length, 1);
          output = answer("The command finished.");
          break;
        }
        case 5:
          output = call("second-job", "exec_command", { command: 'printf "%s\\n" "$TMPDIR"; while :; do sleep 0.02; done', workspace_access: "read_only", mode: "auto", yield_after_ms: 200, timeout_ms: 6000 });
          break;
        case 6: {
          const result = body.input.find((item) => item.type === "function_call_output" && item.call_id === "second-job");
          const job = JSON.parse(result.output);
          jobToStop = job.jobId;
          jobToStopLog = job.snapshot.outputLog.path;
          assert.ok(jobToStop);
          jobScratch = result.output.match(/\\/tmp\\/axiom-readonly-[A-Za-z0-9]+/)?.[0];
          assert.ok(jobScratch, result.output);
          output = answer("The second command is running.");
          break;
        }
        default: throw new Error("Unexpected model request: " + requests);
      }
      return new Response('data: ' + JSON.stringify({ type: "response.completed", response: { status: "completed", output, usage: { input_tokens: 64, output_tokens: 10 } } }) + '\\n\\n');
    };
    try {
      await main(${JSON.stringify(["--resume", session.filePath, "--sessions-dir", sessionsDir, "--connect", root, "--model", "test-model", "--model-transport=http", "--api-key", "test-key", "--virtualized", "--no-graph-notify"])});
      assert.equal(requests, 6);
      assert.ok(jobId && jobToStop && jobId !== jobToStop);
    } finally {
      InteractiveTerminal.prototype.read = terminalRead;
    }
  `;
    try {
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script],
        { cwd: process.cwd(), encoding: "utf8", timeout: 12_000 },
      );
      assert.equal(
        result.status,
        0,
        `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`,
      );
      assert.equal(
        SessionStore.open(session.filePath, { sessionsDir })
          .getConversationHistory()
          .at(-1)?.text,
        "The second command is running.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(session.header.tempDir, { recursive: true, force: true });
    }
  },
);

test(
  "user input interrupts a writable job wait and the agent runs a second writable job",
  { skip: !existsSync("/bin/bash") },
  async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "axiom-writable-jobs-cli-"),
    );
    const sessionsDir = path.join(root, "sessions");
    const session = SessionStore.create({
      connectedDirs: [root],
      modelId: "test-model",
      permission: "read-write",
      sessionsDir,
    });
    const script = `
    import assert from "node:assert/strict";
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import path from "node:path";
    import { setTimeout } from "node:timers/promises";
    import { CommandJobs, SessionStore } from "@axiom/harness";
    import { main } from ${JSON.stringify(cliUrl)};
    import { InteractiveTerminal } from ${JSON.stringify(terminalUrl)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    const root = ${JSON.stringify(root)};
    const sessionFile = ${JSON.stringify(session.filePath)};
    const sessionsDir = ${JSON.stringify(sessionsDir)};
    const secondPrompt = "Start another independent job.";
    let reads = 0;
    let requests = 0;
    let firstJobId;
    let secondJobId;
    let waitEntered;
    const waiting = new Promise((resolve) => { waitEntered = resolve; });
    const originalWait = CommandJobs.prototype.wait;
    CommandJobs.prototype.wait = function (...args) {
      const result = originalWait.apply(this, args);
      waitEntered();
      return result;
    };
    const waitForReply = async (text) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        const history = SessionStore.open(sessionFile, { sessionsDir, repair: false }).getConversationHistory();
        if (history.at(-1)?.text === text) return;
        await setTimeout(10);
      }
      assert.fail("Conversation never reached: " + text);
    };
    InteractiveTerminal.prototype.read = async () => {
      switch (reads++) {
        case 0:
          return "Start the first job and wait for it.";
        case 1:
          await waiting;
          return secondPrompt;
        case 2:
          await waitForReply("Both jobs are running.");
          writeFileSync(path.join(root, "release-b"), "continue");
          await waitForReply("B finished while A was running.");
          writeFileSync(path.join(root, "release-a"), "continue");
          await waitForReply("A finished.");
          return "/exit";
        default:
          assert.fail("Unexpected terminal read");
      }
    };
    const answer = (text) => [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }];
    const call = (id, name, args) => ({ type: "function_call", call_id: id, name, arguments: JSON.stringify(args) });
    const command = (suffix) => "while [ ! -f release-" + suffix + " ]; do sleep 0.02; done; printf output-" + suffix + " > output-" + suffix + ".txt; printf finished-" + suffix;
    globalThis.fetch = async (_url, init) => {
      if (init?.method !== "POST") return Response.json({ id: "test-model" });
      const body = JSON.parse(String(init.body));
      if (!body.tools?.some((tool) => tool.name === "exec_command")) return Response.json({ input_tokens: 64 });
      const outputOf = (id) => body.input.find((item) => item.type === "function_call_output" && item.call_id === id);
      const resultOf = (id) => JSON.parse(outputOf(id).output);
      const notices = body.input.filter((item) => item.role === "user" && typeof item.content === "string" && item.content.startsWith("[internal] Command job "));
      let output;
      switch (++requests) {
        case 1:
          output = [call("start-a", "exec_command", { command: command("a"), mode: "managed", timeout_ms: 10000 })];
          break;
        case 2: {
          const launched = resultOf("start-a");
          firstJobId = launched.jobId;
          assert.ok(firstJobId);
          assert.equal(launched.snapshot.state, "running");
          output = [call("wait-a", "exec_wait", { job_id: firstJobId, wait_ms: 30000 })];
          break;
        }
        case 3: {
          const waited = resultOf("wait-a");
          assert.equal(waited.reason, "interrupted");
          assert.equal(waited.jobId, firstJobId);
          assert.equal(waited.snapshot.state, "running");
          const waitIndex = body.input.indexOf(outputOf("wait-a"));
          assert.deepEqual(body.input[waitIndex + 1], { role: "user", content: secondPrompt });
          output = [call("start-b", "exec_command", { command: command("b"), yield_after_ms: 0, timeout_ms: 10000 })];
          break;
        }
        case 4: {
          const launched = resultOf("start-b");
          secondJobId = launched.jobId;
          assert.ok(secondJobId && secondJobId !== firstJobId);
          assert.equal(launched.snapshot.state, "running");
          assert.equal(notices.length, 0);
          output = answer("Both jobs are running.");
          break;
        }
        case 5:
          assert.equal(notices.length, 1);
          assert.ok(notices[0].content.includes(secondJobId));
          output = [call("check-b", "exec_status", { job_id: secondJobId }), call("check-a", "exec_status", { job_id: firstJobId })];
          break;
        case 6: {
          const finished = resultOf("check-b").snapshot;
          assert.equal(finished.exit.exitCode, 0);
          assert.match(finished.result.content, /finished-b/);
          assert.equal(readFileSync(path.join(root, "output-b.txt"), "utf8"), "output-b");
          assert.equal(resultOf("check-a").snapshot.state, "running");
          assert.equal(existsSync(path.join(root, "output-a.txt")), false);
          output = answer("B finished while A was running.");
          break;
        }
        case 7:
          assert.equal(notices.length, 2);
          assert.ok(notices[1].content.includes(firstJobId));
          output = [call("check-a-result", "exec_status", { job_id: firstJobId })];
          break;
        case 8: {
          const finished = resultOf("check-a-result").snapshot;
          assert.equal(finished.exit.exitCode, 0);
          assert.match(finished.result.content, /finished-a/);
          assert.equal(readFileSync(path.join(root, "output-a.txt"), "utf8"), "output-a");
          output = answer("A finished.");
          break;
        }
        default:
          assert.fail("Unexpected model request: " + requests);
      }
      return new Response('data: ' + JSON.stringify({ type: "response.completed", response: { status: "completed", output, usage: { input_tokens: 64, output_tokens: 10 } } }) + '\\n\\n');
    };
    await main(["--resume", sessionFile, "--sessions-dir", sessionsDir, "--connect", root, "--model", "test-model", "--model-transport=http", "--api-key", "test-key", "--virtualized", "--no-graph-notify"]);
    assert.equal(requests, 8);
  `;
    try {
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script],
        { cwd: process.cwd(), encoding: "utf8", timeout: 12_000 },
      );
      assert.equal(
        result.status,
        0,
        `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`,
      );
      assert.equal(existsSync(path.join(sessionsDir, ".changes")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(session.header.tempDir, { recursive: true, force: true });
    }
  },
);

test("a local terminal write EIO waits for command job disposal on hangup", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-job-hangup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const disposed = path.join(root, "disposed");
  const script = `
    import { writeFileSync } from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    import { CommandJobs } from "@axiom/harness";
    import { main } from ${JSON.stringify(cliUrl)};
    import { InteractiveTerminal } from ${JSON.stringify(terminalUrl)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    globalThis.fetch = async () => Response.json({ id: "test-model" });
    const dispose = CommandJobs.prototype.dispose;
    CommandJobs.prototype.dispose = async function () {
      await dispose.call(this);
      await delay(25);
      writeFileSync(${JSON.stringify(disposed)}, "done");
    };
    InteractiveTerminal.prototype.read = () => {
      setImmediate(() => process.stdout.emit("error", Object.assign(new Error("write EIO"), { code: "EIO", syscall: "write" })));
      return new Promise(() => {});
    };
    await main(${JSON.stringify(["--sessions-dir", path.join(root, "sessions"), "--connect", root, "--model", "test-model", "--model-transport=http", "--api-key", "test-key", "--virtualized", "--no-graph-notify"])});
  `;
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      encoding: "utf8",
      timeout: 6_000,
      env: { ...process.env, AXIOM_TEMP_PARENT_DIR: root },
    },
  );
  assert.equal(result.status, 129, `${result.error ?? ""}\n${result.stderr}`);
  assert.equal(existsSync(disposed), true);
});

test(
  "an instrumented command reports stall, recovery, blocked, and ready before exit",
  { skip: !hasReadOnlyBackend },
  () => {
    const root = mkdtempSync("/dev/shm/axiom-exec-stall-cli-");
    const sessionsDir = path.join(root, "sessions");
    const session = SessionStore.create({
      connectedDirs: [root],
      modelId: "test-model",
      permission: "read-write",
      sessionsDir,
    });
    const command = [
      'test -n "$AXIOM_EXEC_PROGRESS_FILE" || exit 2',
      `publish() { printf '%s\\n' "$1" > "$AXIOM_EXEC_PROGRESS_FILE.tmp" && mv "$AXIOM_EXEC_PROGRESS_FILE.tmp" "$AXIOM_EXEC_PROGRESS_FILE"; }`,
      `publish '{"phase":"test","completed":12,"stallAfterMs":1500}' || exit 3`,
      "while [ ! -f advance ]; do printf 'ordinary-log\\n'; sleep 0.05; done",
      `publish '{"phase":"test","completed":13,"stallAfterMs":1500}' || exit 4`,
      "while [ ! -f block ]; do sleep 0.05; done",
      `publish '{"state":"blocked","reason":"Waiting for the service"}' || exit 5`,
      "while [ ! -f ready ]; do sleep 0.05; done",
      `publish '{"state":"ready","condition":"Service accepts requests"}' || exit 6`,
      "while [ ! -f finish ]; do sleep 0.05; done",
    ].join("\n");
    const script = `
    import assert from "node:assert/strict";
    import { writeFileSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    import { SessionStore } from "@axiom/harness";
    import { main } from ${JSON.stringify(cliUrl)};
    import { InteractiveTerminal } from ${JSON.stringify(terminalUrl)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    let reads = 0;
    let calls = 0;
    let jobId;
    const open = () => SessionStore.open(${JSON.stringify(session.filePath)}, { sessionsDir: ${JSON.stringify(sessionsDir)}, repair: false });
    InteractiveTerminal.prototype.read = async () => {
      if (reads++ === 0) return "Run the watched command";
      let released = false;
      for (let attempt = 0; attempt < 900; attempt++) {
        const last = open().getConversationHistory().at(-1)?.text;
        if (!released && last === "The watched command recovered.") {
          writeFileSync(${JSON.stringify(path.join(root, "block"))}, "continue");
          released = true;
        }
        if (last === "All command states verified.") return "/exit";
        await setTimeout(10);
      }
      throw new Error("The watched command was not reported.");
    };
    const answer = (text) => [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }];
    const call = (id, name, args) => [{ type: "function_call", call_id: id, name, arguments: JSON.stringify(args) }];
    globalThis.fetch = async (_url, init) => {
      if (init?.method !== "POST") return Response.json({ id: "test-model" });
      const body = JSON.parse(String(init.body));
      const commandTool = body.tools?.find((tool) => tool.name === "exec_command");
      if (!commandTool) return Response.json({ input_tokens: 64 });
      const notices = body.input.filter((item) => item.role === "user" && typeof item.content === "string" && item.content.startsWith("[internal] Command job "));
      const resultOf = (id) => JSON.parse(body.input.find((item) => item.type === "function_call_output" && item.call_id === id).output);
      let output;
      switch (++calls) {
        case 1:
          for (const tool of body.tools) {
            if (tool.type === "function") assert.equal(tool.strict, false, tool.name);
          }
          assert.deepEqual(commandTool.parameters.required, ["command"]);
          assert.equal(commandTool.parameters.additionalProperties, false);
          assert.equal(commandTool.parameters.properties.watch_progress.type, "boolean");
          output = call("launch-watched", "exec_command", { command: ${JSON.stringify(command)}, workspace_access: "read_only", mode: "managed", watch_progress: true, timeout_ms: 10000 });
          break;
        case 2:
          ({ jobId } = resultOf("launch-watched"));
          assert.ok(jobId);
          assert.equal(notices.length, 0);
          output = answer("The watched command is running.");
          break;
        case 3: {
          assert.equal(notices.length, 1);
          const event = JSON.parse(notices[0].content.slice("[internal] Command job ".length));
          assert.equal(event.type, "stalled");
          assert.equal(event.jobId, jobId);
          assert.equal(event.payload.completed, 12);
          assert.doesNotMatch(notices[0].content, /ordinary-log/);
          writeFileSync(${JSON.stringify(path.join(root, "advance"))}, "continue");
          output = call("await-resumed", "exec_wait", { job_id: jobId, after_seq: event.seq, wait_ms: 4000 });
          break;
        }
        case 4: {
          const result = resultOf("await-resumed");
          assert.equal(result.jobId, jobId);
          assert.equal(result.snapshot.state, "running");
          assert.equal(result.events.find((event) => event.type === "resumed")?.payload.completed, 13);
          assert.equal(notices.length, 1);
          output = answer("The watched command recovered.");
          break;
        }
        case 5: {
          assert.equal(notices.length, 2);
          const event = JSON.parse(notices.at(-1).content.slice("[internal] Command job ".length));
          assert.equal(event.jobId, jobId);
          assert.equal(event.source, "adapter");
          assert.equal(event.type, "blocked");
          assert.deepEqual(event.payload, { reason: "Waiting for the service" });
          writeFileSync(${JSON.stringify(path.join(root, "ready"))}, "continue");
          output = call("await-ready", "exec_wait", { job_id: jobId, after_seq: event.seq, wait_ms: 4000 });
          break;
        }
        case 6: {
          const result = resultOf("await-ready");
          assert.equal(result.jobId, jobId);
          assert.equal(result.snapshot.state, "running");
          assert.deepEqual(result.snapshot.reportedState, { state: "ready", condition: "Service accepts requests" });
          assert.deepEqual(result.events.map((event) => [event.type, event.source, event.payload]), [["ready", "adapter", { condition: "Service accepts requests" }]]);
          assert.equal(notices.length, 2, "exec_wait already delivered ready");
          writeFileSync(${JSON.stringify(path.join(root, "finish"))}, "continue");
          output = call("await-exit", "exec_wait", { job_id: jobId, after_seq: result.nextSeq, wait_ms: 4000 });
          break;
        }
        case 7: {
          const result = resultOf("await-exit");
          assert.equal(result.jobId, jobId);
          assert.equal(result.snapshot.state, "finished");
          assert.equal(result.snapshot.exit.exitCode, 0);
          assert.equal(notices.length, 2);
          output = answer("All command states verified.");
          break;
        }
        default: throw new Error("Unexpected model request: " + calls);
      }
      return new Response('data: ' + JSON.stringify({ type: "response.completed", response: { status: "completed", output, usage: { input_tokens: 64, output_tokens: 10 } } }) + '\\n\\n');
    };
    await main(${JSON.stringify(["--resume", session.filePath, "--sessions-dir", sessionsDir, "--connect", root, "--model", "test-model", "--model-transport=http", "--api-key", "test-key", "--virtualized", "--no-graph-notify"])});
    assert.equal(calls, 7);
  `;
    try {
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script],
        { cwd: process.cwd(), encoding: "utf8", timeout: 14_000 },
      );
      assert.equal(
        result.status,
        0,
        `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`,
      );
      assert.equal(
        SessionStore.open(session.filePath, { sessionsDir })
          .getConversationHistory()
          .at(-1)?.text,
        "All command states verified.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(session.header.tempDir, { recursive: true, force: true });
    }
  },
);
