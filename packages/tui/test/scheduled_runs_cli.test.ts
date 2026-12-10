import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

const cli = new URL("../src/cli.ts", import.meta.url).href;
const scriptAvailable = !spawnSync("script", ["-q", "/dev/null", "true"], {
  stdio: "ignore",
  timeout: 1000,
}).error;

function scheduledRun(bypass: boolean) {
  return async (t: TestContext) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "axiom-scheduled-cli-"));
    const userDirectory = path.join(root, "user");
    const workspace = path.join(root, "workspace");
    const sessions = path.join(root, "sessions");
    const modelLog = path.join(root, "model.jsonl");
    mkdirSync(workspace);
    const fixturePath = path.join(root, "fixture.mjs");
    const fixture = `
    import assert from "node:assert/strict";
    import { appendFileSync, existsSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import os from "node:os";
    import { setTimeout as delay } from "node:timers/promises";
    os.homedir = () => ${JSON.stringify(userDirectory)};
    syncBuiltinESMExports();
    const { main } = await import(${JSON.stringify(cli)});
    const root = ${JSON.stringify(root)};
    const log = ${JSON.stringify(modelLog)};
    const seen = new Set();
    globalThis.fetch = async (_url, init) => {
      if (init?.method !== "POST") return Response.json({ id: "test", context_length: 32000 });
      const { input, tools } = JSON.parse(String(init.body));
      const latest = input.findLast((entry) => entry.role === "user")?.content;
      const prompt = typeof latest === "string" ? latest : latest?.[0]?.text;
      const canPropose = !!tools?.some((tool) => tool.name === "propose_schedule");
      const hold = prompt === "Manual blocker" || prompt === "Scheduled check";
      const first = !seen.has(prompt);
      const at = prompt === "Approve a schedule" && first ? new Date(Date.now() + 4200).toISOString() : undefined;
      appendFileSync(log, JSON.stringify({ prompt, canPropose, at }) + "\\n");
      seen.add(prompt);
      if (hold) {
        const marker = root + (canPropose ? "/manual-release" : "/scheduled-release");
        while (!existsSync(marker)) { init.signal?.throwIfAborted(); await delay(25); }
      }
      const proposal = first && (prompt === "Approve a schedule" || prompt === "Decline a schedule");
      if (proposal) assert.equal(canPropose, true);
      const output = proposal
        ? [{ type: "function_call", call_id: "propose", name: "propose_schedule", arguments: JSON.stringify({
            prompt: at ? "Scheduled check" : "Declined check",
            trigger: at ? { kind: "once", at } : { kind: "interval", everyMs: 60000 },
          }) }]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: prompt ? "Handled " + prompt : "Fixture" }] }];
      return new Response("event: response.completed\\ndata: " + JSON.stringify({ type: "response.completed", response: {
        status: "completed", output, usage: { input_tokens: 12, output_tokens: 4 },
      } }) + "\\n\\n");
    };
    await main(${JSON.stringify(["--connect", workspace, "--sessions-dir", sessions, "--model=test", "--model-transport=http", "--api-key=test-key", ...(bypass ? ["--permission=bypass-permissions"] : [])])});
  `;
    writeFileSync(fixturePath, fixture);
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const command = [
      "sh",
      "-c",
      'stty rows 30 columns 120; exec "$@"',
      "pty",
      process.execPath,
      "--experimental-strip-types",
      fixturePath,
    ];
    const [executable, ...args] =
      process.platform === "darwin"
        ? ["sh", "-c", 'cat | script -q /dev/null "$@"', "pty", ...command]
        : ["script", "-qefc", command.map(quote).join(" "), "/dev/null"];
    const child = spawn(executable!, args, {
      env: {
        ...process.env,
        AXIOM_TEMP_PARENT_DIR: root,
        TERM: "xterm-256color",
      },
    });
    const closed = once(child, "close");
    t.after(async () => {
      if (child.exitCode === null) {
        child.stdin.end();
        child.kill();
      }
      await closed;
      rmSync(root, { recursive: true, force: true });
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (text) => {
      output += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text) => {
      output += text;
    });
    const send = (text: string) => child.stdin.write(text);
    const visible = () => stripTerminalSequences(output);
    const calls = (): {
      prompt?: string;
      canPropose: boolean;
      at?: string;
    }[] =>
      existsSync(modelLog)
        ? readFileSync(modelLog, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
    const waitFor = async (condition: () => boolean, description: string) => {
      const deadline = Date.now() + 8000;
      while (!condition() && child.exitCode === null && Date.now() < deadline)
        await delay(25);
      assert.ok(condition(), `${description}\n${visible().slice(-4000)}`);
    };

    await waitFor(() => visible().includes("Message"), "terminal is ready");
    if (!bypass) {
      send("Decline a schedule\r");
      await waitFor(
        () => visible().includes("Schedule approval"),
        "proposal opens approval",
      );
      send("n");
      await waitFor(
        () => visible().includes("Handled Decline a schedule"),
        "declined proposal returns to the agent",
      );
      send("/schedule list\r");
      await waitFor(
        () => visible().includes("No schedules in this session"),
        "declined proposal saves nothing",
      );
    }
    send("Approve a schedule\r");
    if (!bypass) {
      await waitFor(
        () => visible().includes("Scheduled check"),
        "approval shows the scheduled prompt",
      );
      send("y");
    }
    await waitFor(
      () => visible().includes("Handled Approve a schedule"),
      "approved proposal saves",
    );
    if (bypass) assert.doesNotMatch(visible(), /Schedule approval/);
    send("Manual blocker\r");
    await waitFor(
      () => calls().some(({ prompt }) => prompt === "Manual blocker"),
      "manual turn starts",
    );
    const at = calls().find(({ at }) => at)?.at;
    assert.ok(at);
    await delay(Math.max(0, Date.parse(at) - Date.now()) + 150);
    assert.ok(calls().every(({ prompt }) => prompt !== "Scheduled check"));
    send("Queued before the scheduled turn\r");
    await waitFor(
      () => visible().includes("Queued before the scheduled turn"),
      "human input is queued",
    );
    writeFileSync(path.join(root, "manual-release"), "");
    await waitFor(
      () => calls().some(({ prompt }) => prompt === "Scheduled check"),
      "scheduled turn starts after user input",
    );
    const jobs = calls();
    const manual = jobs.findIndex(
      ({ prompt }) => prompt === "Queued before the scheduled turn",
    );
    const scheduled = jobs.findIndex(
      ({ prompt, canPropose }) => prompt === "Scheduled check" && !canPropose,
    );
    assert.ok(manual >= 0 && scheduled > manual);

    send("Queued during the scheduled turn\r");
    await waitFor(
      () => visible().includes("Queued during the scheduled turn"),
      "human input waits during the scheduled turn",
    );
    assert.ok(
      calls().every(
        ({ prompt }) => prompt !== "Queued during the scheduled turn",
      ),
    );
    writeFileSync(path.join(root, "scheduled-release"), "");
    await waitFor(
      () => visible().includes("Handled Queued during the scheduled turn"),
      "normal input resumes",
    );
    send("/schedule list\r");
    await waitFor(
      () => visible().includes("last succeeded"),
      "schedule outcome is visible",
    );
    send("/rewind last\r");
    await waitFor(
      () => visible().includes("Rewound session"),
      "conversation rewind succeeds",
    );
    const beforeList = visible().length;
    send("/schedule list\r");
    await waitFor(
      () => visible().slice(beforeList).includes("last succeeded"),
      "rewind preserves schedules and outcomes",
    );
    send("/exit\r");
    if (process.platform === "darwin") {
      // EOF lets the cat feeding BSD script exit after the conversation saves.
      await waitFor(
        () =>
          !readdirSync(sessions).some((file) => file.endsWith(".jsonl.lock")),
        "conversation saves before closing the PTY input",
      );
      child.stdin.end();
    }
    assert.equal((await closed)[0], 0, visible().slice(-1000));

    const replay = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `
    import assert from "node:assert/strict";
    import { SessionStore } from "@axiom/harness";
    const directory = ${JSON.stringify(sessions)};
    const [file] = SessionStore.list(directory);
    assert.ok(file);
    const store = SessionStore.open(file.filePath, { sessionsDir: directory });
    const history = store.getConversationHistory();
    const scheduledEntry = history.find(({ scheduledPrompt }) => scheduledPrompt);
    assert.equal(scheduledEntry?.text, "Scheduled check");
    assert.equal(scheduledEntry?.scheduledPrompt?.scheduledAt, ${JSON.stringify(at)});
    assert.ok(history.some(({ role, text }) => role === "assistant" && text === "Handled Scheduled check"));
    assert.ok(history.every(({ text }) => text !== "Queued during the scheduled turn"));
    process.stdout.write(store.header.id);
    store.close();
  `,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, AXIOM_TEMP_PARENT_DIR: root },
      },
    );
    assert.equal(replay.status, 0, replay.stderr);
    assert.deepEqual(
      readdirSync(path.join(userDirectory, ".axiom", "schedules")),
      [`${replay.stdout}.json`],
    );
  };
}

const options = {
  skip: !scriptAvailable || !["linux", "darwin"].includes(process.platform),
  timeout: 25_000,
};
test(
  "a confirmed schedule waits for user input, starts independently, and journals its origin",
  options,
  scheduledRun(false),
);
test(
  "bypass automatically saves and runs a scheduled prompt without review",
  options,
  scheduledRun(true),
);
