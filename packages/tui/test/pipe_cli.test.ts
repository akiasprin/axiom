import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { SessionStore, WorktreeFlow } from "@axiom/harness";
import { supportsSandboxedCommands } from "@axiom/harness/tools";
import { WebSocketServer } from "ws";

const workspace = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const cliUrl = pathToFileURL(
  path.join(workspace, "packages/tui/src/cli.ts"),
).href;
const fixturePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const pipedImageArgs = [
  "--base-url",
  "https://fixture.invalid/v1",
  "--image-model",
  "fixture-image",
];

type FixtureMode =
  | "success"
  | "summary_only"
  | "empty_response"
  | "generate_image"
  | "provider_error"
  | "cancelled"
  | "failed_tool"
  | "retry"
  | "retry_after_output"
  | "virtualized_command"
  | "connect"
  | "child_command"
  | "concurrent_tools";

function runPipedCli(
  mode: FixtureMode,
  input = "hello\n",
  extraArgs: string[] = [],
  {
    env = {},
    semble = true,
  }: { env?: NodeJS.ProcessEnv; semble?: boolean } = {},
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-pipe-"));
  try {
    if (semble) {
      writeFileSync(
        path.join(dir, "semble"),
        "#!/bin/sh\n[ \"$1\" = --version ] || exit 2\nprintf '%s\\n' 'semble fixture'\n",
        { mode: 0o700 },
      );
    }
    const fixturePath = semble
      ? [dir, process.env.PATH ?? "/usr/bin:/bin"].join(path.delimiter)
      : dir;
    const script = `
      import { main } from ${JSON.stringify(cliUrl)};
      let requests = 0;
      let releaseProbeChild;
      const probeChild = new Promise((resolve) => { releaseProbeChild = resolve; });
      globalThis.fetch = async (url, init) => {
        const request = JSON.parse(String(init.body));
        if (process.env.AXIOM_TEST_MODE === "generate_image") {
          const pathname = new URL(url).pathname;
          if (pathname === "/v1/images/generations") {
            console.log("IMAGE_REQUEST=" + JSON.stringify({ method: init.method, pathname, body: request }));
            return Response.json({ data: [{ b64_json: ${JSON.stringify(fixturePng)} }] });
          }
          if (pathname !== "/v1/responses" || request.tools.some((tool) => tool.type === "image_generation")) {
            return Response.json({ error: { message: "Unexpected image fixture request" } }, { status: 400 });
          }
        }
        requests++;
        console.log("REQUEST_REASONING=" + JSON.stringify(request.reasoning));
        console.log("REQUEST_TOOLS=" + JSON.stringify(request.tools.map((tool) => tool.name)));
        if (process.env.AXIOM_TEST_MODE === "retry" && requests === 1) {
          return new Response('data: {"type":"response.created"}\\n\\n', { headers: { "Content-Type": "text/event-stream" } });
        }
        if (process.env.AXIOM_TEST_MODE === "retry_after_output" && requests === 1) {
          return new Response('data: {"type":"response.output_text.delta","delta":"Incomplete answer"}\\n\\n' +
            'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"StatusServiceRestart"}}}\\n\\n');
        }
        if (process.env.AXIOM_TEST_MODE === "empty_response") {
          const event = { type: "response.completed", response: { status: "completed", output: [] } };
          return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        if (process.env.AXIOM_TEST_MODE === "generate_image") {
          const output = request.input.some((item) => item.type === "function_call_output" && item.call_id === "generate-image")
            ? []
            : [{ type: "function_call", call_id: "generate-image", name: "generate_image",
                arguments: JSON.stringify({ prompt: "A tiny test image", n: null, size: "1024x1024", references: null }) }];
          const event = { type: "response.completed", response: { status: "completed", output,
            usage: { input_tokens: 2, output_tokens: 1 } } };
          return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        if (process.env.AXIOM_TEST_MODE === "provider_error") throw new Error("offline");
        if (process.env.AXIOM_TEST_MODE === "cancelled") {
          process.emit("SIGINT");
          throw new Error("aborted");
        }
        if (process.env.AXIOM_TEST_MODE === "connect") {
          const previous = request.input.find((item) => item.type === "function_call_output" && item.call_id === "connect");
          if (previous) console.log("CONNECT_RESULT=" + previous.output);
          else {
            const event = { type: "response.completed", response: { status: "completed", output: [
              { type: "function_call", call_id: "connect", name: "connect_directory",
                arguments: JSON.stringify({path: process.env.AXIOM_TEST_DIRECTORY, justification: "Read fixture files"}) },
            ] } };
            return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
              headers: { "Content-Type": "text/event-stream" },
            });
          }
        }
        if (process.env.AXIOM_TEST_MODE === "virtualized_command") {
          const previous = request.input.find((item) => item.type === "function_call_output" && item.call_id === "virtualized-command");
          if (previous) console.log("VIRTUALIZED_RESULT=" + JSON.stringify(previous.output));
          else {
            const shell = request.tools.find((tool) => tool.name === "exec_command");
            console.log("COMMAND_MODE=" + (shell ? ("sandbox_permissions" in shell.parameters.properties ? "sandboxed" : "direct") : "unavailable"));
            const event = { type: "response.completed", response: { status: "completed", output: [
              { type: "function_call", call_id: "virtualized-command", name: "exec_command",
                arguments: JSON.stringify({ command: 'printf "%s" "$AXIOM_TEST_COMMAND_VALUE"' }) },
            ] } };
            return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
              headers: { "Content-Type": "text/event-stream" },
            });
          }
        }
        if (process.env.AXIOM_TEST_MODE === "child_command" || process.env.AXIOM_TEST_MODE === "concurrent_tools") {
          const probe = process.env.AXIOM_TEST_MODE === "concurrent_tools";
          const resultOf = (id) => request.input.find((item) => item.type === "function_call_output" && item.call_id === id)?.output;
          const call = (name, args) => ({ type: "function_call", call_id: name, name, arguments: JSON.stringify(args) });
          const message = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
          let output;
          if (request.tools.some((tool) => tool.name === "submit_graph")) {
            const submitted = resultOf("submit_graph");
            const finished = resultOf("wait_graph");
            if (finished) {
              console.log("CHILD_GRAPH=" + finished);
              output = message("done");
            } else if (submitted) {
              if (probe && !resultOf("main-probe")) {
                output = [
                  { ...call("exec_command", { command: "printf regular" }), call_id: "regular" },
                  { ...call("exec_command", { command: "printf strict", workspace_access: "read_only" }), call_id: "strict" },
                  { ...call("exec_command", { command: "printf probe-ok", workspace_access: "read_only",
                    allow_stale_reads: true, purpose: "Check shell output" }), call_id: "main-probe" },
                  call("write", { path: "fixture.txt", content: "parent" }),
                ];
              } else if (probe && !resultOf("edit")) {
                output = call("edit", { files: [{ path: "fixture.txt",
                  edits: [{ old_text: "parent", new_text: "edited" }] }] });
              } else {
                if (probe) {
                  console.log("REGULAR=" + JSON.stringify(resultOf("regular")));
                  console.log("STRICT_READ=" + JSON.stringify(resultOf("strict")));
                  console.log("MAIN_PROBE=" + JSON.stringify(resultOf("main-probe")));
                  console.log("ROOT_WRITE=" + JSON.stringify(resultOf("write")));
                  console.log("ROOT_EDIT=" + JSON.stringify(resultOf("edit")));
                  releaseProbeChild();
                }
                output = call("wait_graph", { graphId: JSON.parse(submitted).id });
              }
            } else {
              const instructions = JSON.stringify(request);
              const checkMode = instructions.includes("requiredChecks for exact read-only commands")
                ? "local-read-only"
                : instructions.includes("requiredChecks for exact commands") ? "direct" : "unavailable";
              console.log("CHILD_CHECK_MODE=" + checkMode);
              output = call("submit_graph", { tasks: [{ id: "check", goal: "Run a shell verification",
                dependsOn: [], inputs: [], deliverable: "Shell output", writeScope: probe ? ["fixture.txt"] : [],
                acceptance: ["Reports tool output"], verification: ["Run Bash"] }] });
            }
          } else if (probe) {
            await probeChild;
            output = message("Writer finished");
          } else {
            const search = request.tools.some((tool) => tool.name === "semble_search");
            const searchGuide = JSON.stringify(request).includes("## Code search (Semble)");
            console.log("CHILD_SEMBLE=" + search + "/" + searchGuide);
            const previous = resultOf("exec_command");
            output = previous ? message(previous) : call("exec_command", { command: 'printf "%s" "$AXIOM_TEST_COMMAND_VALUE"' });
          }
          const event = { type: "response.completed", response: { status: "completed", output: Array.isArray(output) ? output : [output] } };
          return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        if (process.env.AXIOM_TEST_MODE === "failed_tool" && !request.input.some((item) => item.type === "function_call_output")) {
          const event = { type: "response.completed", response: { status: "completed", output: [
            { type: "function_call", call_id: "failed-tool", name: "exec_command", arguments: "{}" },
          ] } };
          return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        const summaryOnly = process.env.AXIOM_TEST_MODE === "summary_only";
        const event = { type: "response.completed", response: {
          status: "completed", output: summaryOnly ? [
            { type: "reasoning", summary: [{ type: "summary_text", text: "**Summary fallback**" }] },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
          ] : [
            { type: "reasoning", content: [
              { type: "reasoning_text", text: "Inspecting flow" },
              { type: "reasoning_text", text: "Checking tools" },
            ] },
            { type: "reasoning", summary: [
              { type: "summary_text", text: "**Choosing evidence**" },
              { type: "summary_text", text: "**Checking result**" },
            ] },
            { type: "reasoning", summary: [{ type: "summary_text", text: "**Writing answer**" }] },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
          ],
          usage: { input_tokens: 2, output_tokens: 1 },
        } };
        const summaries = (summaryOnly ? [
          { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "**Summary fallback**" },
        ] : [
          { type: "response.reasoning_text.delta", output_index: 0, content_index: 0, delta: "Inspecting flow" },
          { type: "response.reasoning_text.delta", output_index: 0, content_index: 1, delta: "Checking tools" },
          { type: "response.reasoning_summary_text.delta", output_index: 1, summary_index: 0, delta: "**Choosing evidence**" },
          { type: "response.reasoning_summary_text.delta", output_index: 1, summary_index: 1, delta: "**Checking result**" },
          { type: "response.reasoning_summary_text.delta", output_index: 2, summary_index: 0, delta: "**Writing answer**" },
        ]).map((part) => "event: " + part.type + "\\ndata: " + JSON.stringify(part) + "\\n\\n").join("");
        return new Response(summaries + "event: response.output_text.delta\\ndata: " + JSON.stringify({ type: "response.output_text.delta", delta: "done" }) +
          "\\n\\nevent: response.output_text.delta\\ndata: " + JSON.stringify({ type: "response.output_text.delta", delta: "done" }) +
          "\\n\\nevent: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      };
      await main(["--connect", ${JSON.stringify(dir)}, "--sessions-dir", ${JSON.stringify(path.join(dir, "sessions"))},
        "--model", "test", "--model-transport=http", "--api-key", "key", ...${JSON.stringify(extraArgs)}]);
    `;
    return spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        input,
        encoding: "utf8",
        timeout: 5_000,
        env: {
          ...process.env,
          PATH: fixturePath,
          AXIOM_VIRTUALIZED: "0",
          AXIOM_TEMP_PARENT_DIR: dir,
          AXIOM_TEST_MODE: mode,
          ...env,
        },
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("graph concurrency commands update the CLI limit and reject invalid values", () => {
  const result = runPipedCli(
    "success",
    [
      "/graph get-concurrency",
      "/graph set-concurrency 2",
      "/graph set-concurrency 33",
      "/graph set-concurrency 1.5",
      "/graph get-concurrency 2",
      "/new",
      "/graphs get-concurrency",
      "/graph",
      "/exit",
      "",
    ].join("\n"),
    ["--agent-slots", "3"],
  );
  const output = stripTerminalSequences(result.stdout);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    [...output.matchAll(/Graph concurrency: (\d+)/g)].map((match) => match[1]),
    ["3", "2", "2"],
  );
  assert.equal(
    [...output.matchAll(/Subagent slots must be an integer from 1 to 32/g)]
      .length,
    2,
  );
  assert.match(output, /Usage: \/graph get-concurrency/);
  assert.match(output, /No task graphs/);
  assert.doesNotMatch(output, /REQUEST_TOOLS/);
});

test("graph resume refuses a missing managed worktree and leaves the graph paused", async (t) => {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-resume-worktree-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const sessionsDir = path.join(root, "sessions");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  const session = SessionStore.create({
    connectedDirs: [repo],
    modelId: "test",
    permission: "read-write",
    sessionsDir,
    writer: true,
  });
  t.after(() => {
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  const graphId = "a".repeat(16);
  session.appendTaskGraph({
    id: graphId,
    callId: "paused-graph",
    revision: 1,
    definitionRevision: 1,
    promptNumber: 0,
    createdAt: new Date().toISOString(),
    status: "paused",
    tasks: [
      {
        id: "work",
        goal: "Write in the original checkout",
        status: "ready",
        dependsOn: [],
        inputs: [],
        deliverable: "Fixture output",
        writeScope: [path.join(repo, "result.txt")],
        acceptance: ["File exists"],
        verification: ["Inspect file"],
      },
    ],
  });
  const flow = new WorktreeFlow(session, repo);
  const { snapshot } = await flow.runner.run(flow.start().id);
  assert.equal(snapshot.state, "work");
  assert.equal(typeof snapshot.data.checkout, "string");
  rmSync(snapshot.data.checkout as string, { recursive: true });
  session.close();

  const argv = [
    "--connect",
    repo,
    "--sessions-dir",
    sessionsDir,
    "--resume",
    session.header.id,
    "--api-key=test",
    "--model-transport=http",
    "--no-graph-notify",
  ];
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `
    import { main } from ${JSON.stringify(cliUrl)};
    globalThis.fetch = async (_url, init) => {
      if (init?.method === "POST") throw new Error("A child must not start");
      return Response.json({ id: "test" });
    };
    await main(${JSON.stringify(argv)});
  `,
    ],
    {
      cwd: workspace,
      input: `/graphs resume ${graphId}\n`,
      timeout: 5_000,
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /managed worktree is unavailable/iu);
  assert.doesNotMatch(result.stdout, /Resumed graph/u);
  const reopened = SessionStore.open(session.filePath, { sessionsDir });
  try {
    assert.equal(reopened.getTaskGraphs()[0]?.status, "paused");
  } finally {
    reopened.close();
  }
});

test("piped input completes one prompt and exits cleanly at EOF", () => {
  const result = runPipedCli("success");
  assert.equal(result.status, 0, result.stderr);
  const visible = stripTerminalSequences(result.stdout);
  assert.match(visible, /❯ You · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d:\n  hello/);
  assert.match(
    visible,
    /◇ Thinking · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d:\n  Inspecting flow\n  Checking tools/,
  );
  assert.doesNotMatch(
    visible,
    /◈ Reasoning summary|Choosing evidence|Writing answer/,
  );
  assert.match(visible, /✦ Axiom · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d:\n  done/);
  assert.match(
    result.stdout,
    /REQUEST_REASONING=\{"effort":"xhigh","summary":"auto"\}/,
  );
  assert.ok(result.stdout.indexOf("hello") < result.stdout.indexOf("Axiom ·"));
  assert.doesNotMatch(result.stderr, /Fatal: Input failed/);
});

test("--virtualized runs the model's shell command directly in a non-interactive session", () => {
  const result = runPipedCli(
    "virtualized_command",
    "run the shell command\n",
    ["--virtualized"],
    {
      env: { AXIOM_TEST_COMMAND_VALUE: "virtualized_fixture" },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /REQUEST_TOOLS=.*"exec_command"/);
  assert.match(
    stripTerminalSequences(result.stdout),
    /<╴ exec_command \[ok, \d+ chars, (?:\d+ms|\d+\.\ds)\]/,
  );
  assert.match(
    result.stdout,
    /VIRTUALIZED_RESULT=.*session read-write; environment read-write.*exit_code=0.*virtualized_fixture/,
  );
});

test("a fresh CLI uses inherited virtualization and its own piped input", () => {
  const result = runPipedCli(
    "virtualized_command",
    "run the shell command\n",
    [],
    {
      env: {
        AXIOM_VIRTUALIZED: "1",
        AXIOM_DOCKER_TERMINAL: "1",
        AXIOM_TEST_COMMAND_VALUE: "inherited_fixture",
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /VIRTUALIZED_RESULT=.*session read-write; environment read-write.*exit_code=0.*inherited_fixture/,
  );
  assert.doesNotMatch(result.stdout, /\x1e\{/);
});

test("a native bypass CLI executes Bash without a sandbox or an approval handler", () => {
  const result = runPipedCli(
    "virtualized_command",
    "run the shell command\n",
    ["--permission=bypass-permissions"],
    {
      env: { AXIOM_TEST_COMMAND_VALUE: "bypass_fixture" },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /COMMAND_MODE=direct/);
  assert.match(
    stripTerminalSequences(result.stdout),
    /╶> exec_command \(bypass-permissions\)/,
  );
  assert.match(
    result.stdout,
    /VIRTUALIZED_RESULT=.*exec_command \(bypass-permissions, host\).*exit_code=0.*bypass_fixture/,
  );
  assert.doesNotMatch(result.stdout, /awaiting host approval/);
});

test("a native CLI requires a sandbox before exposing shell execution", () => {
  const result = runPipedCli("virtualized_command", "run the shell command\n");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /COMMAND_MODE=(sandboxed|unavailable)/);
});

test("bypass connects another directory without a terminal or interactive questions", (t) => {
  const extra = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-pipe-connect-")),
  );
  t.after(() => rmSync(extra, { recursive: true, force: true }));
  const result = runPipedCli(
    "connect",
    "connect the fixture\n",
    ["--permission=bypass-permissions"],
    { env: { AXIOM_TEST_DIRECTORY: extra } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /REQUEST_TOOLS=.*"connect_directory"/);
  assert.doesNotMatch(result.stdout, /REQUEST_TOOLS=.*"request_user_input"/);
  assert.match(
    result.stdout,
    /CONNECT_RESULT=Connected directories \(bypass-permissions\)/,
  );
  assert.ok(result.stdout.includes(extra));
});

test("bypass child tasks receive direct Bash even with an empty write scope", () => {
  const result = runPipedCli(
    "child_command",
    "delegate a shell check\n",
    ["--permission=bypass-permissions"],
    { env: { AXIOM_TEST_COMMAND_VALUE: "bypass_child_fixture" } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /CHILD_CHECK_MODE=direct/);
  assert.match(
    result.stdout,
    /CHILD_GRAPH=.*"status":"completed".*exec_command \(bypass-permissions, host\).*exit_code=0.*bypass_child_fixture/,
  );
});

test("ordinary task children receive direct Bash only in virtualized sessions", () => {
  const direct = runPipedCli("child_command", "delegate a shell check\n", [], {
    env: { AXIOM_VIRTUALIZED: "1", AXIOM_TEST_COMMAND_VALUE: "child_fixture" },
  });
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /CHILD_CHECK_MODE=direct/);
  assert.match(direct.stdout, /CHILD_SEMBLE=true\/true/);
  assert.match(
    direct.stdout,
    /CHILD_GRAPH=.*"status":"completed".*session read-only; environment read-write.*exit_code=0.*child_fixture/,
  );

  const native = runPipedCli("child_command", "delegate a shell check\n");
  assert.equal(native.status, 0, native.stderr);
  assert.match(
    native.stdout,
    supportsSandboxedCommands()
      ? /CHILD_CHECK_MODE=local-read-only/
      : /CHILD_CHECK_MODE=unavailable/,
  );
  assert.match(native.stdout, /CHILD_SEMBLE=true\/true/);
  assert.match(
    native.stdout,
    /CHILD_GRAPH=.*(?:local child tasks can only run exec_command with workspace_access=read_only|unknown tool 'exec_command')/,
  );
});

test("a virtualized main session runs shell and file tools alongside a task with a write scope", () => {
  const result = runPipedCli(
    "concurrent_tools",
    "run a probe while the task works\n",
    ["--virtualized"],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /REGULAR=.*exit_code=0.*regular/);
  assert.match(
    result.stdout,
    /STRICT_READ=.*(?:exit_code=0.*strict|READ_ONLY_SANDBOX_UNAVAILABLE)/,
  );
  assert.match(
    result.stdout,
    /MAIN_PROBE=.*(?:exit_code=0.*probe-ok|READ_ONLY_SANDBOX_UNAVAILABLE)/,
  );
  assert.match(result.stdout, /ROOT_WRITE=.*Wrote .*fixture\.txt/);
  assert.match(result.stdout, /ROOT_EDIT=.*Edited fixture\.txt/);
  assert.match(result.stdout, /CHILD_GRAPH=.*"status":"completed"/);
});

test(
  "a local main session runs sandboxed commands and file tools alongside a task with a write scope",
  { skip: !supportsSandboxedCommands() },
  () => {
    const result = runPipedCli(
      "concurrent_tools",
      "run a probe while the task works\n",
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /REGULAR=.*exit_code=0.*regular/);
    assert.match(result.stdout, /STRICT_READ=.*exit_code=0.*strict/);
    assert.match(result.stdout, /MAIN_PROBE=.*exit_code=0.*probe-ok/);
    assert.match(result.stdout, /ROOT_WRITE=.*Wrote .*fixture\.txt/);
    assert.match(result.stdout, /ROOT_EDIT=.*Edited fixture\.txt/);
    assert.match(result.stdout, /CHILD_GRAPH=.*"status":"completed"/);
  },
);

test("piped CLI reports an early stream retry on stderr and then displays the answer", () => {
  const result = runPipedCli("retry");
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stderr,
    /Retrying model in 1s \(1\/10\) · Stream ended early/,
  );
  assert.doesNotMatch(result.stdout, /Retrying model/);
  assert.equal(result.stdout.match(/REQUEST_REASONING=/g)?.length, 2);
  assert.match(stripTerminalSequences(result.stdout), /✦ Axiom [^\n]+\n  done/);
});

test("piped CLI separates interrupted output from the automatically retried answer", () => {
  const result = runPipedCli("retry_after_output");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Retrying model.*\(1\/10\).*server_error/);
  assert.equal(result.stdout.match(/REQUEST_REASONING=/g)?.length, 2);
  assert.match(
    stripTerminalSequences(result.stdout),
    /Incomplete answer\n\[model output interrupted · retrying\]\n[\s\S]*✦ Axiom [^\n]+\n  done/,
  );
});

for (const [mode, firstSignal, exitCode] of [
  ["idle", "SIGINT", 0],
  ["hangup", "SIGHUP", 129],
  ["running", "SIGINT", 130],
  ["one-shot", "SIGINT", 130],
  ["one-shot", "SIGTERM", 143],
  ["one-shot", "SIGHUP", 129],
] as const) {
  test(`${firstSignal} shutdown handles session persistence in ${mode} mode`, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-interrupt-"));
    try {
      const empty = mode === "idle" || mode === "hangup";
      const sessionsDir = path.join(dir, "sessions");
      const args = [
        "--connect",
        dir,
        "--sessions-dir",
        sessionsDir,
        "--model",
        "test",
        "--model-transport=http",
        "--api-key",
        "key",
      ];
      if (mode === "one-shot") args.push("-p", "Hello from the test");
      const script = `
        import { main } from ${JSON.stringify(cliUrl)};
        globalThis.fetch = async (_url, init) => {
          if (!init.body) return new Response(null, { status: 404 });
          console.log("MODEL_STARTED");
          return new Promise((_, reject) => {
            init.signal.addEventListener("abort", () => setTimeout(() => reject(init.signal.reason), 250), { once: true });
          });
        };
        await main(${JSON.stringify(args)});
      `;
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script],
        {
          cwd: workspace,
          timeout: 5_000,
          killSignal: "SIGKILL",
          env: { ...process.env, AXIOM_TEMP_PARENT_DIR: dir },
        },
      );
      let stdout = "";
      let stderr = "";
      let interrupts = 0;
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        if (
          interrupts === 0 &&
          stdout.includes(empty ? "axiom>" : "MODEL_STARTED")
        ) {
          interrupts++;
          child.kill(firstSignal);
        }
        if (
          mode === "running" &&
          interrupts === 1 &&
          stdout.includes("aborted current turn")
        ) {
          interrupts++;
          child.kill("SIGINT");
        }
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      if (mode === "running") child.stdin.write("Hello from the test\n");
      const [code, signal] = await once(child, "close");
      assert.equal(signal, null, stderr);
      assert.equal(code, exitCode, stderr);
      if (empty) {
        assert.doesNotMatch(stderr, /Saving conversation|Conversation saved/);
        assert.deepEqual(readdirSync(sessionsDir), []);
        return;
      }
      const match =
        /(?:^|\n)Saving conversation… Conversation saved\.\n  (.+\.jsonl)\n$/.exec(
          stderr,
        );
      assert.ok(match, stderr);
      const sessionPath = match[1]!;
      assert.doesNotMatch(stderr, /Syncing session file…/);
      assert.equal(stderr.split(sessionPath).length, 2, stderr);
      assert.equal(
        realpathSync(path.dirname(sessionPath)),
        realpathSync(sessionsDir),
      );
      const journal = readFileSync(sessionPath, "utf8");
      assert.match(journal, /Hello from the test/);
      if (mode === "running") assert.equal(interrupts, 2);
      assert.equal(existsSync(`${sessionPath}.lock`), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("reasoning summary is shown when the gateway provides no reasoning text", () => {
  const result = runPipedCli("summary_only");
  assert.equal(result.status, 0, result.stderr);
  const visible = stripTerminalSequences(result.stdout);
  assert.match(visible, /◈ Reasoning summary[^\n]*\n  Summary fallback/);
  assert.doesNotMatch(visible, /◇ Thinking|\*\*/);
  assert.ok(visible.indexOf("Summary fallback") < visible.indexOf("✦ Axiom"));
});

test("tool errors color the entire status including both brackets", () => {
  const result = runPipedCli("failed_tool");
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /<╴ exec_command \x1b\[31m\[err, \d+ chars\]\x1b\[0m\x1b\[2m · /,
  );
});

test("/new keeps the CLI permission and the default remains read-write", () => {
  for (const permission of ["read-write", "bypass-permissions"]) {
    const result = runPipedCli(
      "success",
      "/connect\n/new\n/connect\n/exit\n",
      permission === "read-write" ? [] : [`--permission=${permission}`],
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout.split(`Connected directories (${permission}):`).length,
      3,
    );
  }
});

test("/connect adds a path with spaces, lists it, and /new restores the startup scope", () => {
  const extra = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom extra ")),
  );
  try {
    const result = runPipedCli(
      "success",
      `/connect "${extra}"\n/connect\n/new\n/connect\n/exit\n`,
      ["--permission", "read-only"],
    );
    assert.equal(result.status, 0, result.stderr);
    const output = stripTerminalSequences(result.stdout);
    const lists = output.split("Connected directories (read-only):");
    assert.equal(lists.length, 3, output);
    assert.ok(lists[0]!.includes(`Connected (read-only): ${extra}`));
    assert.ok(lists[1]!.includes(extra));
    assert.ok(!lists[2]!.includes(extra));
  } finally {
    rmSync(extra, { recursive: true, force: true });
  }
});

test("/permission changes the next request's tools and is shown in /status", () => {
  const result = runPipedCli(
    "success",
    "/permission\n/permission read-only\n/permission root\n/status\n/connect\nhello\n",
  );
  assert.equal(result.status, 0, result.stderr);
  const output = stripTerminalSequences(result.stdout);
  assert.match(
    output,
    /Permission: read-write\. Available: read-only, read-write, bypass-permissions\./,
  );
  assert.match(
    output,
    /Permission: read-only\. Applies from the next model request\./,
  );
  assert.match(output, /Permission unchanged: Unknown permission 'root'/);
  assert.match(output, /\nPermission: read-only\n/);
  const tools: string[] = JSON.parse(/REQUEST_TOOLS=(.*)/.exec(output)![1]!);
  for (const name of ["write", "edit", "submit_graph"])
    assert.ok(!tools.includes(name), name);
  assert.ok(tools.includes("read"));
  assert.match(output, /Connected directories \(read-only\)/);
});

test("/effort changes the next request and shows the current setting", () => {
  const result = runPipedCli("success", "/effort\n/effort low\nhello\n");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reasoning effort: xhigh\. Available:/);
  assert.match(
    result.stdout,
    /Reasoning effort: low\. Applies to the next model request\./,
  );
  assert.match(
    result.stdout,
    /REQUEST_REASONING=\{"effort":"low","summary":"auto"\}/,
  );
});

test("/models validates the full ID and /status shows unknown context when specifications are unavailable", () => {
  const result = runPipedCli(
    "success",
    "/model\n/model org/new\n/models invalid id\n/status\nhello\n",
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/Unknown command \/model\./g)?.length, 2);
  assert.match(result.stdout, /Usage: \/models \[full-model-id\]/);
  assert.equal(result.stdout.match(/REQUEST_REASONING=/g)?.length, 1);
  assert.doesNotMatch(result.stdout, /Model: test \| Context:/);
  assert.match(result.stdout, /Model: test \| Effort:/);
  assert.match(result.stdout, /Context: unknown \| Active items:/);
  assert.match(result.stdout, /Model transport: HTTP/);
  assert.match(
    result.stdout,
    /HTTP: no requests recorded\n  WebSocket: no requests recorded/,
  );
});

test("Semble is enabled by default and can be disabled before the next request", () => {
  const enabled = runPipedCli("success", "hello\n");
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(
    enabled.stdout,
    /REQUEST_TOOLS=.*"semble_search","semble_find_related"/,
  );
  const disabled = runPipedCli("success", "/extension off semble\nhello\n");
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.doesNotMatch(disabled.stdout, /REQUEST_TOOLS=.*"semble_search"/);
  const fresh = runPipedCli("success", "/extension off semble\n/new\nhello\n");
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(
    fresh.stdout,
    /REQUEST_TOOLS=.*"semble_search","semble_find_related"/,
  );
});

test("piped CLI describes an empty final answer without warning styling and exits nonzero", () => {
  const result = runPipedCli("empty_response");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^The model returned an empty final answer\.$/m);
});

test("piped CLI image generation fills a partial default batch and accepts an image-only final answer", () => {
  const result = runPipedCli("generate_image", "Draw a cat\n", pipedImageArgs);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^REQUEST_TOOLS=.*"generate_image"/m);
  const requests = [...result.stdout.matchAll(/^IMAGE_REQUEST=(.+)$/gm)].map(
    ([, request]) => JSON.parse(request!),
  );
  assert.deepEqual(
    requests,
    [3, 1, 1].map((n) => ({
      method: "POST",
      pathname: "/v1/images/generations",
      body: {
        model: "fixture-image",
        prompt: "A tiny test image",
        n,
        output_format: "png",
        size: "1024x1024",
        stream: true,
        partial_images: 2,
      },
    })),
  );
  const output = stripTerminalSequences(result.stdout);
  const images = [
    ...output.matchAll(
      /^ *Generated image (img_[a-f0-9]{24})\. Saved to (.+\.png)$/gm,
    ),
  ];
  assert.equal(images.length, 3, output);
  assert.equal(new Set(images.map(([, id]) => id)).size, 3);
  for (const [, id, file] of images)
    assert.equal(path.basename(file!), `${id}.png`);
  assert.doesNotMatch(output, /empty final answer|returned 1 of 3/);
});

test(
  "CLI sends chat over WebSocket and image generation over HTTP",
  { timeout: 12_000 },
  async (t) => {
    const dir = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), "axiom-image-websocket-")),
    );
    const httpRequests: unknown[] = [];
    const gateway = createServer(async (req, res) => {
      if (
        req.method === "GET" &&
        ["/v1/models/controller", "/v1/models"].includes(req.url ?? "")
      ) {
        res.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk.toString();
      httpRequests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        body: body ? JSON.parse(body) : undefined,
      });
      if (req.method === "POST" && req.url === "/v1/images/generations") {
        const events = [
          {
            type: "image_generation.partial_image",
            partial_image_index: 0,
            b64_json: fixturePng,
          },
          { type: "image_generation.completed", b64_json: fixturePng },
        ];
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const event of events)
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        res.end();
      } else res.writeHead(404).end();
    });
    const sockets = new WebSocketServer({
      server: gateway,
      path: "/v1/responses",
    });
    const requests: Array<{
      type: string;
      model: string;
      tools?: Array<{ type: string; name?: string }>;
      input?: Array<{ type: string; call_id?: string }>;
    }> = [];
    sockets.on("connection", (socket) => {
      socket.on("message", (message) => {
        const request = JSON.parse(message.toString());
        requests.push(request);
        const output =
          requests.length === 1
            ? [
                {
                  type: "function_call",
                  call_id: "generate-ws",
                  name: "generate_image",
                  arguments: '{"prompt":"Draw a cat","n":1}',
                },
              ]
            : [];
        socket.send(
          JSON.stringify({
            type: "response.completed",
            response: {
              status: "completed",
              output,
              usage: { input_tokens: 2, output_tokens: 1 },
            },
          }),
        );
      });
    });
    await new Promise<void>((resolve) =>
      gateway.listen(0, "127.0.0.1", resolve),
    );
    const address = gateway.address();
    assert.ok(address && typeof address === "object");
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        fileURLToPath(cliUrl),
        "--connect",
        dir,
        "--sessions-dir",
        path.join(dir, "sessions"),
        "--model",
        "controller",
        "--api-key",
        "fixture",
        "--base-url",
        `http://127.0.0.1:${address.port}/v1`,
        "--model-transport=websocket",
        "--extension",
        "image-generation",
        "--image-model",
        "fixture-image",
        "--prompt",
        "Draw a cat",
      ],
      {
        env: { ...process.env, AXIOM_TEMP_PARENT_DIR: dir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await once(child, "close");
      }
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    const [code] = await once(child, "close");
    assert.equal(code, 0, `${stdout}\n${stderr}`);
    const saved =
      /^ *Generated image img_[a-f0-9]{24}\. Saved to (.+\.png)$/m.exec(
        stripTerminalSequences(stdout),
      );
    assert.ok(saved, stdout);
    assert.equal(readFileSync(saved[1]!).toString("base64"), fixturePng);
    assert.doesNotMatch(stdout, /Image preview|iVBORw0KGgo/);
    assert.deepEqual(httpRequests, [
      {
        method: "POST",
        url: "/v1/images/generations",
        authorization: "Bearer fixture",
        contentType: "application/json",
        body: {
          model: "fixture-image",
          prompt: "Draw a cat",
          n: 1,
          output_format: "png",
          stream: true,
          partial_images: 2,
        },
      },
    ]);
    assert.deepEqual(
      requests.map(({ type, model }) => [type, model]),
      [
        ["response.create", "controller"],
        ["response.create", "controller"],
      ],
    );
    assert.ok(
      requests[0]?.tools?.some(
        ({ type, name }) => type === "function" && name === "generate_image",
      ),
    );
    assert.ok(
      requests[1]?.input?.some(
        ({ type, call_id }) =>
          type === "function_call_output" && call_id === "generate-ws",
      ),
    );
    assert.ok(
      requests.every(
        ({ tools }) => !tools?.some(({ type }) => type === "image_generation"),
      ),
    );
  },
);

test("piped CLI can turn image generation off and back on before the next prompt", () => {
  const result = runPipedCli(
    "generate_image",
    "/extension off image-generation\n/extension list\n/extension on image-generation\nhello\n",
    pipedImageArgs,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^image-generation: off —/m);
  assert.match(
    result.stdout,
    /image-generation: on\. Applies to the next run\./,
  );
  assert.match(result.stdout, /^REQUEST_TOOLS=.*"generate_image"/m);
  assert.match(result.stdout, /^IMAGE_REQUEST=/m);
});

test("piped CLI skips default image generation with --no-images", () => {
  const result = runPipedCli("success", "/extension list\nhello\n", [
    "--no-images",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^image-generation: off —/m);
  assert.match(result.stdout, /^REQUEST_TOOLS=/m);
  assert.doesNotMatch(result.stdout, /^REQUEST_TOOLS=.*"generate_image"/m);
});

test("provider failure and cancellation explain how to remove a saved unanswered prompt", () => {
  for (const mode of ["provider_error", "cancelled"] as const) {
    const result = runPipedCli(mode);
    // Scripts must see the failure: 1 for a provider error, 130 for an interrupted run.
    assert.equal(result.status, mode === "cancelled" ? 130 : 1, result.stderr);
    assert.match(result.stdout, /unfinished prompt saved.*\/rewind last/);
    assert.doesNotMatch(result.stderr, /Fatal: Input failed/);
  }
});

test("piped input and Fast mode changes during a tool turn reach the next model request", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-pipe-steer-"));
  try {
    const script = `
      import { main } from ${JSON.stringify(cliUrl)};
      const requests = [];
      globalThis.fetch = async (_url, init) => {
        requests.push(JSON.parse(String(init.body)));
        if (requests.length === 1) {
          const remainingInput = new Promise((resolve) => process.stdin.once("end", () => setImmediate(resolve)));
          console.log("FIRST_REQUEST");
          await remainingInput;
        }
        const output = requests.length === 1
          ? [{ type: "function_call", call_id: "list-1", name: "list_dir",
              arguments: JSON.stringify({ path: ${JSON.stringify(dir)} }) }]
          : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }];
        const event = { type: "response.completed", response: {
          status: "completed", output, usage: { input_tokens: 2, output_tokens: 1 },
        } };
        return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      };
      await main(["--connect", ${JSON.stringify(dir)}, "--sessions-dir", ${JSON.stringify(path.join(dir, "sessions"))},
        "--model", "test", "--model-transport=http", "--api-key", "key", "--service-tier=none"]);
      console.log("REQUESTS=" + JSON.stringify(requests.map((request) => request.input)));
      console.log("TIERS=" + JSON.stringify(requests.map((request) => request.service_tier ?? null)));
    `;
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        timeout: 5_000,
        env: { ...process.env, AXIOM_TEMP_PARENT_DIR: dir },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (!child.stdin.writableEnded && stdout.includes("FIRST_REQUEST"))
        child.stdin.end("/fast on\nNew instruction\n");
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.write("Start\n");
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr);
    const match = /REQUESTS=(.+)/.exec(stdout);
    assert.ok(match, stdout);
    const inputs = JSON.parse(match[1]!);
    assert.equal(inputs.length, 2);
    assert.equal(/TIERS=([^\n]+)/.exec(stdout)?.[1], '[null,"fast"]');
    const visible = stripTerminalSequences(stdout);
    assert.match(visible, /❯ You · [^\n]+:\n  Start/);
    assert.match(visible, /❯ You · [^\n]+:\n  New instruction/);
    assert.match(inputs[1].at(-1).content, /\[\[AXIOM_SESSION_TITLE\]\]/);
    assert.deepEqual(
      inputs[1]
        .slice(-3, -1)
        .map((item: { type?: string; role?: string; content?: string }) =>
          item.type === "function_call_output"
            ? item.type
            : [item.role, item.content],
        ),
      ["function_call_output", ["user", "New instruction"]],
      stdout,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing default extension binary is a warning, not a startup failure", () => {
  // Node is launched by absolute path, so PATH can contain only the fixture directory.
  const result = runPipedCli("success", "hello\n", [], { semble: false });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    stripTerminalSequences(result.stderr),
    /Extension 'semble' is unavailable and was disabled: 'semble' was not found on PATH/,
  );
  assert.match(stripTerminalSequences(result.stdout), /✦ Axiom · .*\n  done/);
  assert.match(result.stdout, /REQUEST_TOOLS=(?!.*semble_search)/);
});

test("mistyped or misused slash commands are reported instead of being sent to the model", () => {
  const result = runPipedCli(
    "success",
    "/exti\n/status now\n//etc/hosts is the file\n",
  );
  assert.equal(result.status, 0, result.stderr);
  const visible = stripTerminalSequences(result.stdout);
  assert.match(
    visible,
    /Unknown command \/exti\. Type \/help for commands; start with \/\/ to send text that begins with \//,
  );
  assert.match(
    visible,
    /\/status: unexpected arguments\. Type \/help for usage\./,
  );
  // Only the escaped line reached the gateway, and it was sent as "/etc/hosts …".
  assert.equal(result.stdout.match(/REQUEST_REASONING=/g)?.length, 1);
  assert.match(visible, /❯ You · .*\n  \/etc\/hosts is the file/);
});

test("a subsequent SIGINT while shutdown is blocked forces immediate exit and releases the session lock", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-force-sigint-"));
  try {
    const sessionsDir = path.join(dir, "sessions");
    const args = [
      "--connect",
      dir,
      "--sessions-dir",
      sessionsDir,
      "--model",
      "test",
      "--model-transport=http",
      "--api-key",
      "key",
    ];
    const script = `
      import { main } from ${JSON.stringify(cliUrl)};
      globalThis.fetch = async (_url, init) => {
        if (!init.body) return new Response(null, { status: 404 });
        console.log("MODEL_STUCK");
        return new Promise(() => {});
      };
      await main(${JSON.stringify(args)});
    `;
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        cwd: workspace,
        timeout: 5_000,
        killSignal: "SIGKILL",
      },
    );
    let stdout = "";
    let stderr = "";
    let stage = 0;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stage === 0 && stdout.includes("MODEL_STUCK")) {
        stage = 1;
        child.kill("SIGINT");
      } else if (stage === 1 && stdout.includes("aborted current turn")) {
        stage = 2;
        child.kill("SIGINT");
        setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGINT");
        }, 100);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.write("hang\n");
    const [code, signal] = await once(child, "close");
    assert.equal(signal, null, stderr);
    assert.equal(code, 130, stderr);
    assert.equal(existsSync(sessionsDir), true);
    const locks = spawnSync(
      "sh",
      ["-c", `ls "${sessionsDir}"/*.lock 2>/dev/null || true`],
      { encoding: "utf8" },
    ).stdout.trim();
    assert.equal(locks, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
