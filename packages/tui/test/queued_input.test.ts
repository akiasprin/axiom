import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { FrameChannel } from "../src/docker/docker_terminal.ts";

const workspace = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const cliUrl = pathToFileURL(
  path.join(workspace, "packages/tui/src/cli.ts"),
).href;

/** CLI with a model request held open so prompts can be queued. */
function startCli(dir: string, docker = false) {
  const script = `
    import { main } from ${JSON.stringify(cliUrl)};
    const docker = ${docker};
    let requests = 0;
    let releaseAbortedRequest;
    if (docker) {
      let now = Date.now();
      Date.now = () => now;
      process.on("message", (message) => {
        if (message === "release") releaseAbortedRequest();
        else now += message;
      });
      process.channel.unref();
    }
    globalThis.fetch = async (url, init) => {
      if (!String(url).endsWith("/responses")) return new Response("{}", { status: 404 });
      const users = JSON.parse(String(init.body)).input.filter((item) => item.role === "user").map((item) => item.content);
      console.log("REQUEST_USERS=" + JSON.stringify(users));
      if (++requests === 1 || docker) {
        return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => {
          const finish = () => reject(init.signal.reason);
          if (docker && requests === 1) releaseAbortedRequest = finish;
          else finish();
        }, { once: true }));
      }
      const event = { type: "response.completed", response: { status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
        usage: { input_tokens: 2, output_tokens: 1 } } };
      return new Response("data: " + JSON.stringify(event) + "\\n\\n", { headers: { "Content-Type": "text/event-stream" } });
    };
    await main(["--connect", ${JSON.stringify(dir)}, "--sessions-dir", ${JSON.stringify(path.join(dir, "sessions"))},
      "--model", "test", "--model-transport=http", "--api-key", "key", ...(docker ? ["--docker-terminal"] : [])]);
  `;
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      cwd: workspace,
      env: {
        ...process.env,
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
        AXIOM_VIRTUALIZED: docker ? "1" : "0",
      },
      stdio: ["pipe", "pipe", "pipe", docker ? "ipc" : "ignore"],
    },
  );
  const { stdin } = child;
  assert.ok(stdin && child.stdout && child.stderr);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const output = () => stripTerminalSequences(stdout + stderr);
  const waitUntil = async (check: () => boolean, description: string) => {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > deadline)
        throw new Error(`Timed out waiting for ${description}:\n${output()}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const waitFor = (pattern: RegExp) =>
    waitUntil(() => pattern.test(output()), String(pattern));
  const exited = new Promise<number | null>((resolve) =>
    child.once("close", resolve),
  );
  // In Docker mode the test plays the host: it sends the frame key first, then signs and verifies frames.
  const key = randomBytes(32);
  const channel = new FrameChannel("host-to-guest", key);
  if (docker) stdin.write(`\x1ekey.${key.toString("base64url")}\n`);
  const decoded: any[] = [];
  let decodedLines = 0;
  const frames = () => {
    const lines = stdout.split("\n").slice(0, -1);
    for (; decodedLines < lines.length; decodedLines++) {
      const message = channel.decode(lines[decodedLines]!);
      if (message) decoded.push(message);
    }
    return decoded;
  };
  const send = (frame: object) =>
    stdin.write(channel.encode(frame as Parameters<FrameChannel["encode"]>[0]));
  return {
    child,
    stdin,
    waitFor,
    waitUntil,
    exited,
    output,
    stdout: () => stdout,
    frames,
    send,
  };
}

for (const command of ["/new", "/rewind 1"]) {
  test(`${command} discards messages queued for the conversation it replaces`, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-queue-"));
    const cli = startCli(dir);
    try {
      cli.stdin.write("first prompt\n");
      await cli.waitFor(/REQUEST_USERS=\["first prompt"\]/);
      cli.stdin.write("queued for the old conversation\n");
      await cli.waitFor(/queued for next turn: 1/);
      // Stop the run while the message is still queued; Ctrl+C keeps it.
      cli.child.kill("SIGINT");
      await cli.waitFor(/aborted current turn/);
      cli.stdin.write(`${command}\n`);
      await cli.waitFor(/Discarded 1 queued message\(s\)/);
      cli.stdin.write("fresh prompt\n");
      await cli.waitFor(/REQUEST_USERS=\[[^\n]*"fresh prompt"\]/);
      cli.stdin.end();
      assert.equal(await cli.exited, 0, cli.output());
      const requests = cli.output().match(/REQUEST_USERS=.*/g) ?? [];
      assert.equal(requests.length, 2, cli.output());
      assert.doesNotMatch(requests[1]!, /queued for the old conversation/);
      assert.doesNotMatch(cli.output(), /queued message\(s\) were not sent/);
    } finally {
      cli.child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("Esc requests the active host draft and preserves the queued prompt", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-queue-"));
  const cli = startCli(dir, true);
  const { frames } = cli;
  const { send } = cli;
  let editorId = 0;
  const editor = async (kind: string) => {
    const next = () =>
      frames().find(
        (frame) =>
          frame.type === "editor" &&
          frame.id > editorId &&
          frame.request.kind === kind,
      );
    await cli.waitUntil(() => Boolean(next()), `the next ${kind} request`);
    const frame = next();
    if (kind === "read") editorId = frame.id;
    return frame;
  };
  const submit = async (line: string, submissionId?: number) => {
    send({
      type: "answer",
      id: (await editor("read")).id,
      result: { line, attachments: [], submissionId },
    });
  };
  try {
    await submit("typo\n\n", 1);
    await cli.waitFor(/REQUEST_USERS=\["typo\\n\\n"\]/);
    await submit("queued prompt", 2);
    await cli.waitUntil(
      () =>
        frames().findLast((frame) => frame.type === "state")?.state
          .queuedMessageCount === 1,
      "the queued message count",
    );
    send({ type: "action", action: "onEscape" });
    await cli.waitFor(/Stopping the active run/);
    cli.child.send("release");
    const prepare = await editor("prepare_draft");
    assert.equal(prepare.request.submissionId, 1);
    send({ type: "answer", id: prepare.id, result: true });
    await cli.waitUntil(
      () =>
        frames().some(
          (frame) =>
            frame.type === "draft" && frame.submissionId === 1 && frame.restore,
        ),
      "the host draft restoration",
    );
    assert.doesNotMatch(cli.output(), /unfinished prompt saved/);
    assert.equal(cli.output().match(/REQUEST_USERS=/g)?.length, 1);

    send({ type: "action", action: "onSendQueuedNow" });
    await cli.waitFor(/REQUEST_USERS=\["queued prompt"\]/);
    await submit("/exit");
    assert.equal(await cli.exited, 0, cli.output());
  } finally {
    cli.child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the live queue count clears on delivery and Sending expires five seconds later", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-queue-"));
  const cli = startCli(dir, true);
  const { frames } = cli;
  const state = () =>
    frames().findLast((frame) => frame.type === "state")?.state;
  const status = () => state()?.status ?? "";
  const { send } = cli;
  let editorId = 0;
  const submit = async (line: string) => {
    const nextEditor = () =>
      frames().find(
        (frame) =>
          frame.type === "editor" &&
          frame.id > editorId &&
          frame.request.kind === "read",
      );
    await cli.waitUntil(() => Boolean(nextEditor()), "the next editor request");
    editorId = nextEditor().id;
    send({ type: "answer", id: editorId, result: { line, attachments: [] } });
  };
  const sending = "Sending 1 queued message now; running tools finish first.";
  try {
    await submit("first prompt");
    await cli.waitFor(/REQUEST_USERS=\["first prompt"\]/);
    await submit("queued prompt");
    await cli.waitUntil(
      () => state()?.queuedMessageCount === 1,
      "the live queue count",
    );
    assert.doesNotMatch(status(), /queued for next turn/);
    send({ type: "action", action: "onSendQueuedNow" });
    await cli.waitUntil(() => status().includes(sending), "the Sending notice");

    cli.child.send(6_000);
    await cli.waitUntil(
      () => status().includes(" · 6s · "),
      "six seconds spent waiting for delivery",
    );
    assert.equal(state()?.queuedMessageCount, 1);
    assert.ok(status().includes(sending), status());

    cli.child.send("release");
    await cli.waitFor(/REQUEST_USERS=\["first prompt","queued prompt"\]/);
    await cli.waitUntil(
      () => state()?.queuedMessageCount === 0,
      "the queue count to clear after delivery",
    );
    assert.ok(status().includes(sending), status());

    cli.child.send(4_999);
    await cli.waitUntil(
      () => status().includes(" · 10s · "),
      "just under five seconds since delivery",
    );
    assert.ok(status().includes(sending), status());
    cli.child.send(1);
    await cli.waitUntil(
      () => status().includes(" · 11s · "),
      "five seconds since delivery",
    );
    assert.ok(!status().includes(sending), status());

    const transcript = frames()
      .filter((frame) => frame.type === "output")
      .map((frame) => frame.event.text ?? "")
      .join("");
    assert.match(transcript, /queued prompt/);
    assert.doesNotMatch(
      transcript,
      /queued for next turn|Sending 1 queued message/,
    );
    await submit("/exit");
    assert.equal(await cli.exited, 0, cli.output());
  } finally {
    cli.child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
