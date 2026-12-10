import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

const cli = new URL("../src/cli.ts", import.meta.url).href;
const hasPty =
  ["linux", "darwin"].includes(process.platform) &&
  !spawnSync("script", ["-q", "/dev/null", "true"], {
    stdio: "ignore",
    timeout: 1000,
  }).error;

test(
  "Sketch asks for priorities, preserves documents, and keeps queued request modes",
  { skip: !hasPty, timeout: 60_000 },
  async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "axiom-planning-cli-"));
    const workspace = path.join(root, "workspace");
    const sessions = path.join(root, "sessions");
    const log = path.join(root, "requests.jsonl");
    const forbidden = path.join(workspace, "plan.html");
    const fixture = path.join(root, "fixture.mjs");
    const releaseFailure = path.join(root, "release-failure");
    mkdirSync(workspace);
    writeFileSync(
      fixture,
      `
    import { appendFileSync, existsSync, readdirSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import os from "node:os";
    import path from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    os.homedir = () => ${JSON.stringify(path.join(root, "user"))};
    syncBuiltinESMExports();
    const { main } = await import(${JSON.stringify(cli)});
    let attempts = 0;
    globalThis.fetch = async (url, init) => {
      if (init?.method !== "POST") return Response.json({ id: "test", context_length: 32000 });
      if (String(url).endsWith("/input_tokens")) return Response.json({ input_tokens: 100 });
      const { input, tools } = JSON.parse(String(init.body));
      const prompt = input.findLast(({ role }) => role === "user")?.content;
      const text = typeof prompt === "string" ? prompt : prompt?.[0]?.text;
      const planning = input.some(({ role, content }) => role === "developer" &&
        typeof content === "string" && content.includes("Sketch mode for guided planning"));
      const resultFor = (id) => input.find((item) => item.call_id === id && item.type === "function_call_output")?.output;
      const rejected = ["forbidden-write", "symlink-write"].every((id) =>
        String(resultFor(id)).includes("outside connected directories and the temporary directory"));
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ text, planning, toolNames: tools?.map(({ name }) => name), rejected }) + "\\n");
      if (text === "Fail with a pending message") {
        while (!existsSync(${JSON.stringify(releaseFailure)})) await delay(15, undefined, { signal: init.signal });
        return new Response("queue-failed", { status: 400 });
      }
      if (text === "Fail before restarting") return new Response("restart-failed", { status: 400 });
      if (text === "Confirmed" && !attempts++) return new Response("fixture failure", { status: 400 });
      const call = (id, name, args) => ({ type: "function_call", call_id: id, name, arguments: JSON.stringify(args) });
      const reply = (text) => [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }];
      const document = "review.html";
      const update = (id, summary, nodes = [], links = []) => [call(id, "update_sketch", { summary, nodes, links })];
      const priorityQuestion = { questions: [{
        id: "ideal_priority",
        header: "Ideal outcome",
        question: "Which outcome should the ideal workflow put first?",
        options: [
          { id: "speed", label: "Fast turnaround", description: "Fewer review steps with fewer audit details." },
          { id: "audit_trail", label: "Complete audit trail", description: "Record every decision at the cost of an extra step." },
        ],
      }] };
      const auditOutcome = { id: "audit_trail", kind: "outcome", title: "Complete audit trail", detail: "Keep an attributable record of each approval.", status: "tentative" };
      const approver = { id: "approver", kind: "decision", title: "Approval owner", detail: "Decide who approves each request.", status: "open" };
      let output;
      if (text === "Design a review flow as HTML") {
        const priority = resultFor("ideal-priority");
        if (!rejected) {
          output = [
            call("forbidden-write", "write", { path: ${JSON.stringify(forbidden)}, content: "unexpected" }),
            call("symlink-write", "write", { path: "project-link/plan.html", content: "unexpected" }),
          ];
        } else if (!resultFor("early-priority")) {
          output = [call("early-priority", "request_user_input", priorityQuestion)];
        } else if (!resultFor("sketch-intake")) {
          if (!String(resultFor("early-priority")).includes("Call update_sketch")) throw new Error("Picker opened before review");
          output = update("sketch-intake", "Reviewed the initial scenario.", [auditOutcome, approver]);
        } else if (!priority) {
          output = [call("ideal-priority", "request_user_input", priorityQuestion)];
        } else if (!resultFor("sketch-choice")) {
          const answer = JSON.parse(priority).answers?.[0]?.selected?.[0];
          if (answer !== "audit_trail") throw new Error("Unexpected priority answer");
          output = update("sketch-choice", "The user ranked auditability first.", [{ ...auditOutcome, status: "confirmed", priority: 1 }]);
        } else {
          output = reply("Audit trail first. Who approves the review?");
        }
      } else if (text === "The owner") {
        output = resultFor("sketch-approver")
          ? reply("Draft for review. The owner approves. Please confirm.")
          : update("sketch-approver", "The owner approves each review.", [{ ...approver, status: "confirmed", detail: "The owner approves each request." }], [
              { from: "approver", to: "audit_trail", kind: "supports", reason: "The owner's approval leaves an attributable audit entry." },
            ]);
      } else if (text === "Confirmed") {
        const written = resultFor("save-plan");
        if (!resultFor("sketch-confirmation")) {
          output = update("sketch-confirmation", "The user confirmed the draft.");
        } else if (!written) {
          output = [call("save-plan", "write", { path: document, content: "<h1>Review draft</h1>" })];
        } else if (!resultFor("edit-plan")) {
          output = [call("edit-plan", "edit", { files: [{ path: document, edits: [{ old_text: "Review draft", new_text: "Review workflow" }] }] })];
        } else {
          output = reply("Saved the review workflow as HTML.");
        }
      } else if ((text === "Read the saved HTML" || text === "Queued Sketch message") && planning && !resultFor("sketch-backlog-" + text)) {
        const inspected = resultFor("inspect-backlog-" + text);
        if (!inspected) output = [call("inspect-backlog-" + text, "read_sketch", {})];
        else {
          const { pendingSource, pendingCount } = JSON.parse(inspected);
          if (pendingCount !== 2 || !pendingSource.text.startsWith("Fail")) throw new Error("An earlier reply was lost");
          output = [call("sketch-backlog-" + text, "update_sketch", { source_item: pendingSource.item, summary: "Reviewed the interrupted reply before the queued reply." })];
        }
      } else if (text === "Read the saved HTML") {
        const result = resultFor("read-saved-plan");
        const sessions = ${JSON.stringify(sessions)};
        const journal = readdirSync(sessions).find((name) => name.endsWith(".jsonl"));
        const savedPath = path.join(sessions, path.basename(journal, ".jsonl") + ".docs", document);
        if (!resultFor("sketch-read")) output = update("sketch-read", "The user asked to reopen the saved plan.");
        else output = !result
          ? [call("read-saved-plan", "read", { files: [{ path: savedPath }] })]
          : reply(String(result).includes("<h1>Review workflow</h1>") ? "Restored the saved HTML" : "Could not read the saved HTML");
      } else if (text === "Queued Sketch message" && planning && !resultFor("sketch-queued")) {
        output = update("sketch-queued", "The user sent a follow-up without changing a decision.");
      } else {
        output = reply("Regular reply for " + text);
      }
      return new Response("event: response.completed\\ndata: " + JSON.stringify({ type: "response.completed", response: {
        status: "completed", output, usage: { input_tokens: 12, output_tokens: 4 },
      } }) + "\\n\\n");
    };
    await main([...${JSON.stringify(["--connect", workspace, "--sessions-dir", sessions, "--model=test", "--model-transport=http", "--api-key=test-key"])}, ...process.argv.slice(2)]);
  `,
    );
    const shell = [
      "sh",
      "-c",
      'stty rows 30 columns 100; exec "$@"',
      "pty",
      process.execPath,
      "--experimental-strip-types",
      fixture,
    ];
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const processes: {
      child: ReturnType<typeof spawn>;
      closed: Promise<unknown[]>;
    }[] = [];
    const killGroup = (
      child: ReturnType<typeof spawn>,
      signal: NodeJS.Signals,
    ) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    t.after(async () => {
      for (const { child, closed } of processes) {
        if (child.exitCode === null && child.signalCode === null) {
          child.stdin?.end();
          killGroup(child, "SIGTERM");
          const done = await Promise.race([
            closed.then(() => true),
            delay(1_000).then(() => false),
          ]);
          if (!done) {
            killGroup(child, "SIGKILL");
            await Promise.race([closed, delay(1_000)]);
          }
        } else {
          await Promise.race([closed, delay(1_000)]);
        }
      }
      rmSync(root, { recursive: true, force: true });
    });
    const launch = (...extraArgs: string[]) => {
      const command = [...shell, ...extraArgs];
      const [executable, ...args] =
        process.platform === "darwin"
          ? ["sh", "-c", 'cat | script -q /dev/null "$@"', "pty", ...command]
          : ["script", "-qefc", command.map(quote).join(" "), "/dev/null"];
      const child = spawn(executable!, args, {
        detached: true,
        env: {
          ...process.env,
          AXIOM_TEMP_PARENT_DIR: root,
          TERM: "xterm-256color",
        },
      });
      const closed = once(child, "close");
      processes.push({ child, closed });
      let output = "";
      for (const stream of [child.stdout, child.stderr])
        stream.setEncoding("utf8").on("data", (text) => {
          output += text;
        });
      const visible = () => stripTerminalSequences(output);
      const waitFor = async (expected: RegExp, from = 0) => {
        const deadline = Date.now() + 12_000;
        while (
          !expected.test(stripTerminalSequences(output.slice(from))) &&
          child.exitCode === null &&
          Date.now() < deadline
        )
          await delay(15);
        assert.match(stripTerminalSequences(output.slice(from)), expected);
      };
      const send = (line: string) => {
        const from = output.length;
        child.stdin.write(`${line}\r`);
        return from;
      };
      const exit = async () => {
        const from = send("/exit");
        if (process.platform === "darwin") {
          // The cat process feeding BSD script needs EOF after the TUI saves.
          await waitFor(/Conversation saved\.|sessions\/[^\s]+\.jsonl/, from);
          child.stdin.end();
        }
        return Promise.race([
          closed,
          delay(5_000).then(() => {
            throw new Error(
              `Timed out waiting for process to exit after /exit.\n${stripTerminalSequences(output.slice(-2_000))}`,
            );
          }),
        ]);
      };
      return {
        visible,
        waitFor,
        send,
        key: (key: string) => {
          const from = output.length;
          child.stdin.write(key);
          return from;
        },
        exit,
        closed,
      };
    };
    const { visible, waitFor, send, key, exit } = launch();
    const requests = (): {
      text: string;
      planning: boolean;
      toolNames: string[];
      rejected: boolean;
    }[] =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));

    await waitFor(/── Message ─/);
    send("/plan");
    await waitFor(/No session plan\./);
    assert.doesNotMatch(visible(), /── Message\(Sketch\) ─/);
    send("/sketch");
    await waitFor(/── Message\(Sketch\) ─/);
    assert.equal(existsSync(log), false);
    const journal = readdirSync(sessions).find((name) =>
      name.endsWith(".jsonl"),
    );
    assert.ok(journal);
    const { tempDir } = JSON.parse(
      readFileSync(path.join(sessions, journal), "utf8").split("\n")[0]!,
    );
    const documents = path.join(
      sessions,
      `${path.basename(journal, ".jsonl")}.docs`,
    );
    mkdirSync(documents, { mode: 0o700 });
    symlinkSync(workspace, path.join(documents, "project-link"), "dir");
    const designStart = send("Design a review flow as HTML");
    await waitFor(
      /Which outcome should the ideal workflow put first\?/,
      designStart,
    );
    await waitFor(/Complete audit trail/, designStart);
    await waitFor(/Sketch decision graph/i, key("\x1b[14~"));
    await waitFor(
      /Which outcome should the ideal workflow put first\?/,
      key("\x1b[14~"),
    );
    key("\x1b[B");
    key("\r");
    await waitFor(/Audit trail first\. Who approves the review\?/, designStart);
    assert.equal(existsSync(forbidden), false);
    assert.equal(requests().at(-1)?.rejected, true);
    send("The owner");
    await waitFor(/Draft for review/);
    const diagramPath = path.join(documents, "decision-graph.md");
    assert.match(readFileSync(diagramPath, "utf8"), /attributable audit entry/);
    await waitFor(/Sketch decision graph/i, send("/sketch graph"));
    await waitFor(/attributable audit entry/, key("\r"));
    key("\t");
    await waitFor(/The owner approves each request\./, key("\r"));
    await waitFor(/── Message\(Sketch\) ─/, key("\x1b[14~"));
    send("Confirmed");
    await waitFor(/Use \/retry to continue/);
    send("/sketch off");
    await waitFor(/Sketch mode off\./);
    send("/retry");
    await waitFor(/Saved the review workflow as HTML\./);
    assert.equal(
      readFileSync(path.join(documents, "review.html"), "utf8"),
      "<h1>Review workflow</h1>",
    );
    send("Next request");
    await waitFor(/Regular reply for Next request/);
    const calls = requests();
    assert.deepEqual(
      calls
        .filter(({ text }) => text === "Confirmed")
        .map(({ planning }) => planning),
      [true, true, true, true, true],
    );
    for (const { toolNames } of calls.slice(0, -1))
      assert.deepEqual([...toolNames].sort(), [
        "edit",
        "grep",
        "list_dir",
        "read",
        "read_sketch",
        "request_user_input",
        "update_sketch",
        "view_image",
        "write",
      ]);
    assert.equal(calls.at(-1)?.planning, false);
    assert.ok(calls.at(-1)?.toolNames.includes("write"));
    await waitFor(/Sketch mode on\./, send("/sketch"));
    const pending = send("Fail with a pending message");
    await waitFor(/Waiting for model/, pending);
    await waitFor(/queued for next turn: 1/, send("Queued Sketch message"));
    writeFileSync(releaseFailure, "");
    await waitFor(/queue-failed[\s\S]*Use \/retry to continue/, pending);
    await waitFor(/Sketch mode off\./, send("/sketch off"));
    assert.equal(requests().at(-1)?.text, "Fail with a pending message");
    await waitFor(
      /Regular reply for Ordinary message after queue/,
      send("Ordinary message after queue"),
    );
    assert.deepEqual(
      requests()
        .filter(
          ({ text }) =>
            text === "Queued Sketch message" ||
            text === "Ordinary message after queue",
        )
        .map(({ text, planning }) => ({ text, planning }))
        .filter(
          (entry, index, entries) => entry.text !== entries[index - 1]?.text,
        ),
      [
        { text: "Queued Sketch message", planning: true },
        { text: "Ordinary message after queue", planning: false },
      ],
    );

    await waitFor(/Sketch mode on\./, send("/sketch"));
    await waitFor(
      /restart-failed[\s\S]*Use \/retry to continue/,
      send("Fail before restarting"),
    );
    await waitFor(/Sketch mode off\./, send("/sketch off"));
    assert.deepEqual(await exit(), [0, null]);
    rmSync(tempDir, { recursive: true, force: true });
    assert.equal(
      readFileSync(path.join(documents, "review.html"), "utf8"),
      "<h1>Review workflow</h1>",
    );

    const savedDiagram = readFileSync(diagramPath, "utf8");
    assert.match(savedDiagram, /attributable audit entry/);
    writeFileSync(diagramPath, "# Sketch decision graph\n\nRevision 1\n");
    const restarted = launch("--resume", path.join(sessions, journal));
    await restarted.waitFor(/Retry the interrupted model turn now\?/);
    assert.equal(readFileSync(diagramPath, "utf8"), savedDiagram);
    restarted.key("n");
    await restarted.waitFor(
      /Use \/retry to continue the interrupted model turn\./,
    );
    await restarted.waitFor(
      /Regular reply for Ordinary message after restart/,
      restarted.send("Ordinary message after restart"),
    );
    assert.equal(requests().at(-1)?.planning, false);
    await restarted.waitFor(
      /Sketch decision graph/i,
      restarted.send("/sketch graph"),
    );
    await restarted.waitFor(/── Message ─/, restarted.key("\x1b[14~"));
    await restarted.waitFor(/Sketch mode on\./, restarted.send("/sketch"));
    await restarted.waitFor(
      /Restored the saved HTML/,
      restarted.send("Read the saved HTML"),
    );
    assert.deepEqual(await restarted.exit(), [0, null]);

    const currentDiagram = readFileSync(diagramPath, "utf8");
    rmSync(diagramPath);
    const missingExport = launch("--resume", path.join(sessions, journal));
    await missingExport.waitFor(/── Message ─/);
    assert.equal(readFileSync(diagramPath, "utf8"), currentDiagram);
    assert.deepEqual(await missingExport.exit(), [0, null]);
  },
);
