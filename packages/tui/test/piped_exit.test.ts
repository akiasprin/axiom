import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const workspace = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const cliUrl = pathToFileURL(
  path.join(workspace, "packages/tui/src/cli.ts"),
).href;

/** Run the CLI with piped stdin and a scripted gateway, without inheriting Axiom settings or Semble. */
function runCli(gateway: string, input: string, args: string[] = []) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-piped-exit-"));
  try {
    const script = `
      import { existsSync, readFileSync } from "node:fs";
      import { join } from "node:path";
      import { main } from ${JSON.stringify(cliUrl)};
      const root = ${JSON.stringify(dir)};
      const reply = (output) => new Response("data: " + JSON.stringify({ type: "response.completed",
        response: { status: "completed", output, usage: { input_tokens: 4, output_tokens: 2 } } }) + "\\n\\n",
        { headers: { "Content-Type": "text/event-stream" } });
      const message = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
      let posts = 0;
      globalThis.fetch = async (url, init) => {
        if (init?.method !== "POST" || !String(url).endsWith("/responses")) return new Response("{}", { status: 404 });
        posts++;
        const body = JSON.parse(String(init.body));
        ${gateway}
      };
      process.on("exit", () => console.log("POSTS=" + posts));
      await main(${JSON.stringify([
        "--connect",
        dir,
        "--sessions-dir",
        path.join(dir, "sessions"),
        "--model",
        "test",
        "--api-key",
        "key",
        "--base-url",
        "http://127.0.0.1:9/v1",
        "--model-transport=http",
        ...args,
      ])});
    `;
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(?:AXIOM_|OPENAI_)/.test(key),
      ),
    );
    return spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        input,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...env,
          PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
        },
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("ordinary sessions have no Changes command or worktree summary", () => {
  const result = runCli(
    `throw new Error("Unexpected request");`,
    "/changes\n/worktree changes\n",
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Unknown command \/changes/);
  assert.match(result.stdout, /No active worktree\./);
  assert.doesNotMatch(result.stdout, /Session writes|Session changes/);
  assert.match(result.stdout, /POSTS=0/);
});

test("ordinary CLI writes skip the changes journal", () => {
  const result = runCli(
    `
    if (posts === 1) {
      return reply([{ type: "function_call", call_id: "write-1", name: "write",
        arguments: JSON.stringify({ path: join(root, "example.txt"), content: "recorded write\\n" }) }]);
    }
    if (posts === 2) {
      const storage = join(root, "sessions", ".changes");
      console.log("CHANGE_STORAGE=" + existsSync(storage));
      console.log("RECORDED=" + readFileSync(join(root, "example.txt"), "utf8").trim());
      return reply([message("WRITE COMPLETE")]);
    }
    throw new Error("Unexpected change grouping request");
    `,
    "",
    ["--permission", "read-write", "-p", "create example.txt"],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^CHANGE_STORAGE=false$/m);
  assert.match(result.stdout, /^RECORDED=recorded write$/m);
  assert.match(result.stdout, /WRITE COMPLETE/);
  assert.match(result.stdout, /^POSTS=2$/m);
});

test("piped input reports a failed run with exit 1 and names the queued lines it did not send", () => {
  const result = runCli(
    `return new Response("bad request", { status: 400 });`,
    "first\nsecond\nthird\n",
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /POSTS=1/);
  assert.match(
    result.stderr,
    /2 queued message\(s\) were not sent because an earlier run did not finish/,
  );
});

test("piped EOF waits for the follow-up run that reports an unobserved task graph", () => {
  const result = runCli(
    `
    if (!body.tools.some((tool) => tool.name === "submit_graph")) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return reply([message("child done")]);
    }
    const input = JSON.stringify(body.input);
    if (input.includes("[internal] Task graph")) return reply([message("FOLLOWUP-REPORT")]);
    if (!body.input.some((item) => item.type === "function_call_output")) {
      return reply([{ type: "function_call", call_id: "graph-submit", name: "submit_graph", arguments: JSON.stringify({ tasks: [{
        id: "a", goal: "Inspect a", dependsOn: [], inputs: [], deliverable: "Report a", writeScope: [],
        acceptance: ["Report findings"], verification: ["Review files"] }] }) }]);
    }
    return reply([message("Submitted, not waiting")]);
  `,
    "start a graph\n",
    ["--agent-slots", "1"],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Submitted, not waiting/);
  assert.match(result.stdout, /\[graph [0-9a-f]+ finished; continuing\]/);
  assert.match(result.stdout, /FOLLOWUP-REPORT/);
});

test("one-shot output removes terminal control sequences from model text and tool names", () => {
  const evil = "\x1b]0;PWNED\x07\x1b]52;c;cGF5bG9hZA==\x07\x1b[2J\x1b[31m";
  const result = runCli(
    `
    if (!body.input.some((item) => item.type === "function_call_output")) {
      return reply([{ type: "function_call", call_id: "c1", name: ${JSON.stringify(`look${evil}up`)}, arguments: "{}" }]);
    }
    return reply([message(${JSON.stringify(`visible${evil} text\rOVERWRITE`)})]);
  `,
    "",
    ["-p", "hi"],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /\x1b\]|\x1b\[2J|\x07|\r/);
  assert.doesNotMatch(result.stdout, /\x1b\[31mvisible|visible\x1b/);
  assert.match(result.stdout, /visible text/);
  assert.match(result.stdout, /OVERWRITE/);
  assert.match(result.stdout, /╶> lookup|<╴ lookup/);
});

test("one-shot --skill selects release notes on the first model request", () => {
  const result = runCli(
    `
    const input = JSON.stringify(body.input);
    if (!input.includes("# Draft release notes") || input.includes("# Release note template")) throw new Error(input);
    return reply([message("NOTES-DRAFT")]);
  `,
    "",
    ["--skill", "release-notes", "-p", "Draft notes since v1."],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /NOTES-DRAFT/);
  assert.match(result.stdout, /POSTS=1/);
});

test("piped /skills lists locally and submits only the task with its selected workflow", () => {
  const result = runCli(
    `
    const input = JSON.stringify(body.input);
    if (!input.includes("# Frontend design") || !input.includes("Design a dashboard") || input.includes("/skills use")) throw new Error(input);
    return reply([message("DESIGN-DRAFT")]);
  `,
    "/skills\n/skills use builtin/frontend-design Design a dashboard.\n",
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /builtin\/release-notes/);
  assert.match(result.stdout, /DESIGN-DRAFT/);
  assert.match(result.stdout, /POSTS=1/);
});

test("the CLI lists builtin/frontend-design and omits removed skills", () => {
  const result = runCli(`throw new Error("Unexpected request");`, "/skills\n");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /builtin\/frontend-design/);
  assert.doesNotMatch(result.stdout, /claude-design|review-changes/);
  assert.match(result.stdout, /POSTS=0/);
});

for (const skill of ["claude-design", "builtin/review-changes"]) {
  test(`the one-shot CLI rejects ${skill} before making a model request`, () => {
    const result = runCli(`throw new Error("Unexpected request");`, "", [
      "--skill",
      skill,
      "-p",
      "test",
    ]);
    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes(`Unknown skill "${skill}"`),
      result.stderr,
    );
    assert.match(result.stdout, /POSTS=0/);
  });
}
