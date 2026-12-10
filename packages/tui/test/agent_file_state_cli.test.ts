import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionStore } from "@axiom/harness";

const cliUrl = new URL("../src/app/main.ts", import.meta.url).href;
const terminalUrl = new URL(
  "../src/terminal/interactive_input.ts",
  import.meta.url,
).href;

test("files read before an agent rebuild stay editable, and a model switch requires a fresh read to overwrite", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-agent-files-"));
  const sessionsDir = path.join(root, "sessions");
  const note = path.join(root, "note.txt");
  writeFileSync(note, "before\n");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "org/old:full",
    permission: "read-write",
    sessionsDir,
  });
  const script = `
    import { setTimeout as sleep } from "node:timers/promises";
    import { SessionStore } from "@axiom/harness";
    import { main } from ${JSON.stringify(cliUrl)};
    import { InteractiveTerminal } from ${JSON.stringify(terminalUrl)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    const open = () => SessionStore.open(${JSON.stringify(session.filePath)}, { sessionsDir: ${JSON.stringify(sessionsDir)}, repair: false });
    const waitFor = async (text) => {
      for (let attempt = 0; attempt < 500; attempt++) {
        if (open().getConversationHistory().at(-1)?.text === text) {
          // Let the finished run release the session before a command changes it.
          await sleep(50);
          return;
        }
        await sleep(10);
      }
      throw new Error("Conversation never reached: " + text);
    };
    const steps = [
      [undefined, "read it"],
      ["done: read it", "/instructions set Keep answers short."],
      [undefined, "overwrite it"],
      ["done: overwrite it", "/models org/new:full"],
      [undefined, "edit it"],
      ["done: edit it", "overwrite again"],
      ["done: overwrite again", "/exit"],
    ];
    let reads = 0;
    InteractiveTerminal.prototype.read = async () => {
      const [after, line] = steps[reads++] ?? [undefined, "/exit"];
      if (after) await waitFor(after);
      return line;
    };
    const calls = {
      "read it": ["read", { files: [{ path: "note.txt" }] }],
      "overwrite it": ["write", { path: "note.txt", content: "rewritten\\n" }],
      "edit it": ["edit", { files: [{ path: "note.txt", edits: [{ old_text: "rewritten", new_text: "edited" }] }] }],
      "overwrite again": ["write", { path: "note.txt", content: "replaced\\n" }],
    };
    const text = (content) => typeof content === "string" ? content
      : Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
    globalThis.fetch = async (url, init) => {
      if (init?.method !== "POST") {
        if (String(url).endsWith("/models"))
          return Response.json({ data: [{ id: "org/old:full" }, { id: "org/new:full" }] });
        return Response.json({ data: { id: "org/new:full", context_length: 64000 } });
      }
      const request = JSON.parse(String(init.body));
      if (!request.tools) return Response.json({ input_tokens: 64 });
      const prompt = text(request.input.findLast((item) => item.role === "user" && text(item.content) in calls)?.content);
      const last = request.input.at(-1);
      let output;
      if (last?.type === "function_call_output") {
        const result = typeof last.output === "string" ? last.output : text(last.output);
        console.log("RESULT " + prompt + " (" + request.model + ")=" + JSON.stringify(result.slice(0, 160)));
        output = { type: "message", role: "assistant", content: [{ type: "output_text", text: "done: " + prompt }] };
      } else {
        const [name, args] = calls[prompt];
        output = { type: "function_call", call_id: "call_" + name + "_" + prompt.replaceAll(" ", "_"), name, arguments: JSON.stringify(args) };
      }
      const event = { type: "response.completed", response: { status: "completed", output: [output],
        usage: { input_tokens: 64, output_tokens: 10 } } };
      return new Response("data: " + JSON.stringify(event) + "\\n\\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    };
    await main(${JSON.stringify([
      "--resume",
      session.filePath,
      "--sessions-dir",
      sessionsDir,
      "--connect",
      root,
      "--model",
      "org/old:full",
      "--base-url",
      "https://gateway.test/v1",
      "--model-transport=http",
      "--api-key",
      "test-key",
      "--no-graph-notify",
    ])});
  `;
  try {
    const run = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      { cwd: process.cwd(), encoding: "utf8", timeout: 20_000 },
    );
    assert.equal(
      run.status,
      0,
      `${run.error ?? ""}\n${run.stderr}\n${run.stdout}`,
    );
    const results = Object.fromEntries(
      [...run.stdout.matchAll(/^RESULT (.+?) \((.+?)\)=(.*)$/gm)].map(
        ([, prompt, model, result]) => [prompt, { model, result }],
      ),
    );
    assert.equal(results["read it"]?.model, "org/old:full", run.stdout);
    // Rebuilding the agent for new instructions keeps the full read.
    assert.equal(results["overwrite it"]?.model, "org/old:full");
    assert.doesNotMatch(results["overwrite it"]!.result, /UNREAD_FILE|ERROR/);
    // After a model switch the file stays editable without another read.
    assert.equal(results["edit it"]?.model, "org/new:full");
    assert.doesNotMatch(results["edit it"]!.result, /UNREAD_FILE|ERROR/);
    // A whole-file overwrite needs a fresh read, as after compaction.
    assert.match(results["overwrite again"]!.result, /UNREAD_FILE/);
    assert.equal(readFileSync(note, "utf8"), "edited\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});
