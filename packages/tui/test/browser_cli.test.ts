import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { dockerGuestArgs, parseCliArgs, printHelp } from "../src/app/args.ts";
import { FrameChannel } from "../src/docker/docker_terminal.ts";

const cliUrl = new URL("../src/cli.ts", import.meta.url).href;
const browserSkill = "builtin/browser-camoucat";

function fixture(t: { after(callback: () => void): void }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-browser-cli-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const installDir = path.join(root, ".axiom", "browser-camoucat");
  return { root, installDir };
}

function installFixture(installDir: string) {
  mkdirSync(installDir, { recursive: true });
  writeFileSync(
    path.join(installDir, "browser-path.txt"),
    `${path.join(installDir, "fixture-browser")}\n`,
  );
  writeFileSync(
    path.join(installDir, "index.mjs"),
    `
    import assert from "node:assert/strict";
    import { setImmediate, setTimeout } from "node:timers/promises";

    export const supportsRunCode = true;
    export const supportsOptionalNetworkAllowlists = true;
    export function checkDriver({ executablePath }) {
      assert.match(executablePath, /fixture-browser$/);
      console.log("FIXTURE_DRIVER_CHECKED");
    }
    export function createDriver({ allowRequest, enforceNetworkAllowlists }) {
      let currentUrl;
      return {
        async run({ kind, url }, signal) {
          if (kind === "read") {
            assert.ok(currentUrl);
            return { title: currentUrl, text: currentUrl, elements: [], truncated: false };
          }
          assert.equal(kind, "navigate");
          assert.equal(allowRequest(url, "GET"), true);
          assert.equal(allowRequest(url, "POST"), !enforceNetworkAllowlists || url.endsWith("/parent") || url.endsWith("/writer"));
          assert.equal(allowRequest("https://extra.example.test/", "GET"), !enforceNetworkAllowlists);
          if (url.endsWith("/wait")) {
            console.log("FIXTURE_BROWSER_WAITING");
            await setTimeout(60_000, undefined, { signal });
          }
          currentUrl = url;
          return { url };
        },
        async close() {
          await setImmediate();
          console.log("FIXTURE_BROWSER_CLOSED");
        },
      };
    }
  `,
  );
}

function cliLaunch(
  root: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
) {
  const script = `
    import { ToolRegistry } from "@axiom/core";
    import { Agent } from "@axiom/harness";
    import { main } from ${JSON.stringify(cliUrl)};
    if (process.argv.includes("--docker-transport")) {
      const register = ToolRegistry.prototype.register;
      ToolRegistry.prototype.register = function (tool) {
        const registered = register.call(this, tool);
        if (tool.name === "browser_run_code") console.log("FIXTURE_SCRIPT_REGISTERED");
        return registered;
      };
    }
    if (process.env.AXIOM_BROWSER_TEST_INTERACTIVE === "1") {
      const run = Agent.prototype.run;
      Agent.prototype.run = async function (...args) {
        try { return await run.apply(this, args); }
        finally { setImmediate(() => console.log("FIXTURE_RUN_IDLE")); }
      };
    }
    globalThis.fetch = async (_url, init) => {
      if (init?.method === "GET" && String(_url) === "https://ungranted.example.test/guide") return new Response("fixture web content", {headers:{"Content-Type":"text/plain"}});
      if (init?.method !== "POST") return Response.json({ id: "browser-test" });
      const request = JSON.parse(String(init.body));
      const browserTools = request.tools.map(({ name }) => name).filter((name) => name?.startsWith("browser_"));
      const skills = request.tools.find(({ name }) => name === "skill_load")?.parameters.properties.id.enum;
      console.log("OFFERED=" + JSON.stringify({ browserTools, skills }));
      const lastPrompt = request.input.findLastIndex(({ role }) => role === "user");
      const promptNumber = request.input.filter(({ role, content }) =>
        role === "user" && !(typeof content === "string" && content.startsWith("[Axiom skill context.")),
      ).length;
      const callId = (name) => name + "-" + promptNumber;
      const call = (name, args) => ({ type: "function_call", name, call_id: callId(name), arguments: JSON.stringify(args) });
      const getResult = (name) => request.input.slice(lastPrompt + 1).find((item) => item.type === "function_call_output" && item.call_id === callId(name));
      const capabilities = getResult("browser_capabilities");
      let output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }];
      if (process.env.AXIOM_BROWSER_TEST_DAG === "1") {
        const isParent = request.tools.some(({ name }) => name === "submit_graph");
        const read = getResult("browser_read_page");
        if (isParent) {
          const submitted = getResult("submit_graph");
          if (!submitted) {
            output = [
              ...(browserTools.length ? [call("browser_navigate", { url: "https://example.test/parent" })] : []),
              ...(process.env.AXIOM_BROWSER_TEST_FETCH ? [call("web_fetch", {url: "https://ungranted.example.test/guide"})] : []),
              call("submit_graph", {
                tasks: ["viewer", "writer"].map((id) => ({
                  id, goal: "Inspect " + id, dependsOn: [], inputs: [],
                  deliverable: "Report the page", writeScope: id === "writer" ? ["owned.txt"] : [],
                  acceptance: ["Report the title"], verification: ["Read the page"],
                })),
              }),
            ];
          } else if (!getResult("wait_graph")) {
            output = [call("wait_graph", { graphId: JSON.parse(submitted.output).id })];
          } else if (browserTools.length && !read) {
            output = [call("browser_read_page", {})];
          } else if (read) {
            console.log("DAG_PARENT_PAGE=" + read.output);
            if (process.env.AXIOM_BROWSER_TEST_FETCH) console.log("DAG_PARENT_FETCH=" + JSON.stringify(getResult("web_fetch")?.output));
          }
        } else {
          const id = /Task (viewer|writer):/.exec(JSON.stringify(request.input[lastPrompt]))?.[1];
          const loaded = getResult("skill_load");
          const closed = getResult("browser_close");
          if (!browserTools.length) {
            if (loaded || !skills?.includes("builtin/codebase-format")) {
              console.log("DAG_CHILD_BROWSER_OFF=" + JSON.stringify({ id, skills, loaded: loaded?.output }));
            } else {
              output = [call("skill_load", { id: "builtin/codebase-format" })];
            }
          } else if (!read) {
            output = [
              ...(!loaded ? [call("skill_load", { id: "builtin/codebase-format" })] : []),
              call("browser_capabilities", {}),
              call("browser_navigate", { url: "https://example.test/" + id }),
              call("browser_read_page", {}),
            ];
          } else if (!closed) {
            output = [call("browser_close", {})];
          } else {
            console.log("DAG_CHILD=" + JSON.stringify({
              id, skills, browserTools, loaded: loaded?.output,
              capabilities: JSON.parse(capabilities.output),
              page: JSON.parse(read.output).title,
              close: JSON.parse(closed.output),
            }));
          }
        }
      } else if (capabilities) {
        console.log("CAPABILITIES=" + capabilities.output);
        console.log("NAVIGATION=" + getResult("browser_navigate")?.output);
      } else if (browserTools.length && process.env.AXIOM_BROWSER_TEST_ACTIONS === "1") {
        const page = JSON.stringify(request.input[lastPrompt]).includes("wait for cancellation") ? "wait" : "page";
        output = [call("browser_capabilities", {}), call("browser_navigate", { url: "https://example.test/" + page })];
      }
      const event = { type: "response.completed", response: { status: "completed", output } };
      return new Response("event: response.completed\\ndata: " + JSON.stringify(event) + "\\n\\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    };
    await main(process.argv.slice(1));
    console.log("MAIN_DONE");
  `;
  return {
    argv: [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      script,
      "--",
      "--connect",
      root,
      "--sessions-dir",
      path.join(root, "sessions"),
      "--model",
      "browser-test",
      "--model-transport=http",
      "--api-key",
      "test",
      ...args,
    ],
    env: {
      ...process.env,
      HOME: root,
      AXIOM_TEMP_PARENT_DIR: root,
      AXIOM_VIRTUALIZED: "0",
      AXIOM_BROWSER_INSTALL_DIR: undefined,
      AXIOM_BROWSER_TEST_ACTIONS: undefined,
      AXIOM_BROWSER_TEST_DAG: undefined,
      AXIOM_BROWSER_TEST_FETCH: undefined,
      AXIOM_BROWSER_TEST_INTERACTIVE: undefined,
      AXIOM_NETWORK_ALLOWLISTS: undefined,
      ...env,
    },
  };
}

function runCli(
  root: string,
  args: readonly string[],
  input = "",
  env: NodeJS.ProcessEnv = {},
) {
  const launch = cliLaunch(root, args, env);
  return spawnSync(process.execPath, launch.argv, {
    input,
    encoding: "utf8",
    timeout: 5_000,
    env: launch.env,
  });
}

function dockerInput(...commands: string[]) {
  const key = Buffer.alloc(32, 7);
  const channel = new FrameChannel("host-to-guest", key);
  return [
    `\x1ekey.${key.toString("base64url")}\n`,
    ...commands.map((line) => channel.encode({ type: "input_line", line })),
    channel.encode({ type: "input_eof" }),
  ].join("");
}

test("CLI help and Docker forwarding include browser selection and repeated origins", () => {
  let help = "";
  printHelp((text) => {
    help = text;
  });
  assert.match(help, /--browser <mode>.*camoucat \| off/);
  assert.match(help, /--browser-origin <url>.*repeatable/);
  assert.match(help, /--browser-allow-scripts.*read-write/);
  assert.match(help, /--no-browser-allow-scripts.*Disable/);
  assert.match(help, /--browser-ignore-https-errors.*certificate/);
  const scripts = parseCliArgs([
    "--docker",
    "--browser-allow-scripts",
    "--browser-ignore-https-errors",
  ]);
  assert.deepEqual(dockerGuestArgs(scripts.tokens, scripts.chooseResume), [
    "--browser-allow-scripts",
    "--browser-ignore-https-errors",
  ]);
  const noScripts = parseCliArgs(["--docker", "--no-browser-allow-scripts"]);
  assert.deepEqual(dockerGuestArgs(noScripts.tokens, noScripts.chooseResume), [
    "--no-browser-allow-scripts",
  ]);
  const { values, tokens, chooseResume } = parseCliArgs([
    "--docker",
    "--browser",
    "off",
    "--browser-origin",
    "https://example.test",
    "--browser-origin=http://example.test:4000",
  ]);
  assert.equal(values.browser, "off");
  assert.deepEqual(values["browser-origin"], [
    "https://example.test",
    "http://example.test:4000",
  ]);
  assert.deepEqual(dockerGuestArgs(tokens, chooseResume), [
    "--browser=off",
    "--browser-origin=https://example.test",
    "--browser-origin=http://example.test:4000",
  ]);
});

test("native and virtualized sessions default off and omit the browser skill from model requests", (t) => {
  const { root, installDir } = fixture(t);
  installFixture(installDir);
  for (const args of [
    [],
    ["--virtualized"],
    ["--browser", "off"],
    ["--no-browser-allow-scripts"],
  ]) {
    const result = runCli(root, [...args, "-p", "inspect"], "", {
      AXIOM_BROWSER_INSTALL_DIR: installDir,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /^OFFERED=\{"browserTools":\[\],"skills":\[/m);
    assert.doesNotMatch(result.stdout, /^OFFERED=.*builtin\/browser-camoucat/m);
  }
  const listing = runCli(root, [], "/skills show browser-camoucat\n/exit\n");
  assert.equal(listing.status, 0, listing.stderr);
  assert.match(listing.stdout, /builtin\/browser-camoucat @ /);
});

test("native opt-in offers the browser skill and honors image, permission, and exact-origin settings", (t) => {
  const { root, installDir } = fixture(t);
  installFixture(installDir);
  const result = runCli(
    root,
    [
      "--browser",
      "camoucat",
      "--no-images",
      "--permission",
      "read-only",
      "--browser-origin",
      "https://EXAMPLE.test/",
      "--browser-origin",
      "http://example.test:4000",
      "--allow-origin",
      "https://extra.example.test",
      "-p",
      "inspect",
    ],
    "",
    {
      AXIOM_BROWSER_INSTALL_DIR: path.join(root, "unused"),
      AXIOM_BROWSER_TEST_ACTIONS: "1",
      AXIOM_NETWORK_ALLOWLISTS: "1",
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(
    result.stdout,
    /^OFFERED=.*"browser_navigate".*"builtin\/browser-camoucat"/m,
  );
  const output = /^CAPABILITIES=(.*)$/m.exec(result.stdout)?.[1];
  assert.ok(output, result.stdout);
  const capabilities = JSON.parse(output);
  assert.equal(capabilities.network_allowlists_enabled, true);
  assert.deepEqual(capabilities.authorized_origins, [
    "https://example.test",
    "http://example.test:4000",
  ]);
  assert.equal(capabilities.actions_allowed, false);
  assert.equal(capabilities.screenshots, false);
  assert.match(
    result.stdout,
    /NAVIGATION=\{"url":"https:\/\/example\.test\/page"\}/,
  );
  assert.match(result.stdout, /FIXTURE_BROWSER_CLOSED\nMAIN_DONE/);
});

test("the CLI opens the browser without startup origin grants by default", (t) => {
  const { root, installDir } = fixture(t);
  installFixture(installDir);
  const result = runCli(
    root,
    ["--browser", "camoucat", "--permission", "read-only", "-p", "inspect"],
    "",
    { AXIOM_BROWSER_TEST_ACTIONS: "1" },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = /^CAPABILITIES=(.*)$/m.exec(result.stdout)?.[1];
  assert.ok(output, result.stdout);
  const capabilities = JSON.parse(output);
  assert.equal(capabilities.network_allowlists_enabled, false);
  assert.equal(capabilities.actions_allowed, true);
  assert.match(
    result.stdout,
    /NAVIGATION=\{"url":"https:\/\/example\.test\/page"\}/,
  );
});

test("the CLI defaults to custom page scripts in read-write browser sessions and permits opting out", (t) => {
  const { root, installDir } = fixture(t);
  installFixture(installDir);
  for (const [browserArgs, permission, scriptsEnabled] of [
    [["--browser", "camoucat"], "read-write", true],
    [["--browser", "camoucat"], "read-only", false],
    [
      ["--browser", "camoucat", "--no-browser-allow-scripts"],
      "read-write",
      false,
    ],
    [["--browser-allow-scripts"], "read-write", true],
  ] as const) {
    const result = runCli(
      root,
      [...browserArgs, "--permission", permission, "-p", "inspect"],
      "",
      { AXIOM_BROWSER_TEST_ACTIONS: "1" },
    );
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /^OFFERED=.*browser_navigate/m);
    assert.equal(
      /^OFFERED=.*browser_run_code/m.test(result.stdout),
      scriptsEnabled,
    );
    const output = /^CAPABILITIES=(.*)$/m.exec(result.stdout)?.[1];
    assert.ok(output, result.stdout);
    assert.equal(JSON.parse(output).run_code, scriptsEnabled);
  }
  const off = runCli(root, [
    "--browser",
    "off",
    "--browser-allow-scripts",
    "-p",
    "inspect",
  ]);
  assert.notEqual(off.status, 0);
  assert.match(
    off.stderr,
    /--browser-allow-scripts requires the browser extension/,
  );
});

test("bypass ignores the CLI network allowlist for web_fetch and both types of browser worker", (t) => {
  const { root, installDir } = fixture(t);
  installFixture(installDir);
  const result = runCli(
    root,
    [
      "--browser",
      "camoucat",
      "--no-browser-allow-scripts",
      "--permission=bypass-permissions",
      "-p",
      "Inspect pages with a graph",
    ],
    "",
    {
      AXIOM_NETWORK_ALLOWLISTS: "1",
      AXIOM_BROWSER_TEST_DAG: "1",
      AXIOM_BROWSER_TEST_FETCH: "1",
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^DAG_PARENT_FETCH=.*fixture web content/m);
  assert.match(result.stdout, /^DAG_PARENT_PAGE=.*example\.test\/parent/m);
  const children = [...result.stdout.matchAll(/^DAG_CHILD=(.*)$/gm)].map(
    ([, value]) => JSON.parse(value!),
  );
  assert.deepEqual(children.map(({ id }) => id).sort(), ["viewer", "writer"]);
  for (const child of children) {
    assert.equal(child.page, `https://example.test/${child.id}`);
    assert.equal(child.capabilities.network_allowlists_enabled, false);
    assert.equal(child.capabilities.actions_allowed, true);
    assert.equal(child.capabilities.run_code, false);
  }
});

test("DAG workers inherit enabled browser tools and use independent contexts and permissions", (t) => {
  const { root, installDir } = fixture(t);
  installFixture(installDir);
  const result = runCli(
    root,
    [
      "--browser",
      "camoucat",
      "--browser-origin",
      "https://example.test",
      "--no-images",
      "-p",
      "Inspect pages with a graph",
    ],
    "",
    { AXIOM_NETWORK_ALLOWLISTS: "1", AXIOM_BROWSER_TEST_DAG: "1" },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const children = [...result.stdout.matchAll(/^DAG_CHILD=(.*)$/gm)].map(
    ([, value]) => JSON.parse(value!),
  );
  assert.deepEqual(children.map((child) => child.id).sort(), [
    "viewer",
    "writer",
  ]);
  for (const child of children) {
    assert.equal(child.page, `https://example.test/${child.id}`);
    assert.deepEqual(child.close, { closed: true });
    assert.ok(child.skills.includes(browserSkill));
    assert.ok(child.skills.includes("builtin/codebase-format"));
    assert.match(child.loaded, /Loaded builtin\/codebase-format for this run/);
    assert.deepEqual(child.capabilities.authorized_origins, [
      "https://example.test",
    ]);
    assert.equal(child.capabilities.screenshots, false);
    assert.equal(child.capabilities.actions_allowed, child.id === "writer");
    assert.equal(
      child.browserTools.includes("browser_run_code"),
      child.id === "writer",
    );
  }
  const parent = /^DAG_PARENT_PAGE=(.*)$/m.exec(result.stdout);
  assert.ok(parent, result.stdout);
  assert.equal(JSON.parse(parent[1]!).title, "https://example.test/parent");
  assert.equal(result.stdout.match(/FIXTURE_DRIVER_CHECKED/g)?.length, 1);
  assert.equal(
    result.stdout.match(/^FIXTURE_BROWSER_CLOSED$/gm)?.length,
    3,
    result.stdout,
  );

  const off = runCli(root, ["--browser", "off", "-p", "Run a graph"], "", {
    AXIOM_BROWSER_TEST_DAG: "1",
  });
  assert.equal(off.status, 0, `${off.stdout}\n${off.stderr}`);
  const offlineChildren = [
    ...off.stdout.matchAll(/^DAG_CHILD_BROWSER_OFF=(.*)$/gm),
  ].map(([, value]) => JSON.parse(value!));
  assert.equal(offlineChildren.length, 2);
  for (const child of offlineChildren) {
    assert.ok(child.skills.includes("builtin/codebase-format"));
    assert.match(child.loaded, /Loaded builtin\/codebase-format for this run/);
  }
  assert.doesNotMatch(
    off.stdout,
    /FIXTURE_DRIVER_CHECKED|builtin\/browser-camoucat/,
  );
});

test("Docker defaults on only with the packaged installation and restores a disabled selection", (t) => {
  const { root, installDir } = fixture(t);
  installFixture(installDir);
  const bundle = { AXIOM_BROWSER_INSTALL_DIR: installDir };
  const guest = ["--virtualized", "--docker-transport"];
  const input = dockerInput("/extension list", "/exit");
  const withoutBundle = runCli(root, guest, input);
  assert.equal(withoutBundle.status, 0, withoutBundle.stderr);
  assert.match(withoutBundle.stdout, /browser-camoucat: off/);
  const enabled = runCli(root, guest, input, bundle);
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stdout, /browser-camoucat: on/);
  assert.match(enabled.stdout, /^FIXTURE_SCRIPT_REGISTERED$/m);
  const withoutScripts = runCli(
    root,
    [...guest, "--no-browser-allow-scripts"],
    input,
    bundle,
  );
  assert.equal(withoutScripts.status, 0, withoutScripts.stderr);
  assert.match(withoutScripts.stdout, /browser-camoucat: on/);
  assert.doesNotMatch(withoutScripts.stdout, /^FIXTURE_SCRIPT_REGISTERED$/m);
  const saved = runCli(root, [
    "--browser",
    "off",
    "-p",
    "save a disabled session",
  ]);
  assert.equal(saved.status, 0, `${saved.stdout}\n${saved.stderr}`);
  const sessionFile = readdirSync(path.join(root, "sessions")).find((file) =>
    file.endsWith(".jsonl"),
  );
  assert.ok(sessionFile);
  for (const [selection, expected] of [
    [[], "off"],
    [["--browser", "camoucat"], "on"],
    [["--browser", "off"], "off"],
  ] as const) {
    const restored = runCli(
      root,
      [...guest, "--resume", sessionFile, ...selection],
      input,
      bundle,
    );
    assert.equal(restored.status, 0, restored.stderr);
    assert.ok(
      restored.stdout.includes(`browser-camoucat: ${expected}`),
      restored.stdout,
    );
  }
});

test("extension removal, rewind, new, and exit drain or reset the active browser", async (t) => {
  const { root, installDir } = fixture(t);
  installFixture(installDir);
  const launch = cliLaunch(
    root,
    [
      "--browser",
      "camoucat",
      "--permission",
      "read-only",
      "--browser-origin",
      "https://example.test",
    ],
    {
      AXIOM_BROWSER_TEST_ACTIONS: "1",
      AXIOM_BROWSER_TEST_INTERACTIVE: "1",
    },
  );
  const child = spawn(process.execPath, launch.argv, {
    env: launch.env,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 5_000,
  });
  const commands = [
    ["axiom>", "inspect first browser"],
    ["FIXTURE_RUN_IDLE", "/extension off browser-camoucat"],
    ["browser-camoucat: off.", "/extension on browser-camoucat"],
    ["browser-camoucat: on.", "inspect second browser"],
    ["FIXTURE_RUN_IDLE", "/rewind last"],
    ["Rewound session", "wait for cancellation"],
    ["FIXTURE_BROWSER_WAITING", "/new"],
    ["Started new session", "inspect fresh browser"],
    ["FIXTURE_RUN_IDLE", "/exit"],
  ] as const;
  let step = 0;
  let scanned = 0;
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    const next = commands[step];
    if (!next) return;
    const found = stdout.indexOf(next[0], scanned);
    if (found < 0) return;
    scanned = found + next[0].length;
    ++step;
    child.stdin.write(`${next[1]}\n`);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const [status] = await once(child, "close");
  assert.equal(step, commands.length, `${stdout}\n${stderr}`);
  assert.equal(status, 0, stderr);
  const transitions = [
    ...stdout.matchAll(
      /FIXTURE_BROWSER_CLOSED|browser-camoucat: off\.|Rewound session|Started new session|MAIN_DONE/g,
    ),
  ].map(([marker]) => marker);
  assert.deepEqual(transitions, [
    "FIXTURE_BROWSER_CLOSED",
    "browser-camoucat: off.",
    "FIXTURE_BROWSER_CLOSED",
    "Rewound session",
    "FIXTURE_BROWSER_CLOSED",
    "Started new session",
    "FIXTURE_BROWSER_CLOSED",
    "MAIN_DONE",
  ]);
});

test("the CLI reports invalid flags, missing installs, and disabled explicit skill selection", (t) => {
  const { root } = fixture(t);
  const invalidMode = runCli(root, ["--browser", "unknown"]);
  assert.notEqual(invalidMode.status, 0);
  assert.match(invalidMode.stderr, /Invalid --browser.*camoucat.*off/);
  for (const origin of [
    "https://*.example.test",
    "https://example.test/some/path",
    "https://user:secret@example.test",
  ]) {
    const invalidOrigin = runCli(root, ["--browser-origin", origin]);
    assert.notEqual(invalidOrigin.status, 0);
    assert.match(
      invalidOrigin.stderr,
      /Invalid --browser-origin.*exact HTTP\(S\) scheme, host, and optional port/,
    );
    assert.doesNotMatch(invalidOrigin.stderr, /secret/);
  }
  const missing = runCli(root, ["--browser", "camoucat"]);
  assert.notEqual(missing.status, 0);
  assert.match(
    missing.stderr,
    /Could not enable --browser camoucat.*installation check failed/i,
  );
  const disabled = runCli(root, ["--skill", browserSkill, "-p", "inspect"]);
  assert.notEqual(disabled.status, 0);
  assert.match(disabled.stderr, /Skill .*browser-camoucat.*--browser camoucat/);
  const interactive = runCli(
    root,
    [],
    "/skills use browser-camoucat inspect\n",
  );
  assert.notEqual(interactive.status, 0);
  assert.match(
    interactive.stdout,
    /Skill .*browser-camoucat.*--browser camoucat/,
  );
  assert.doesNotMatch(interactive.stdout, /^OFFERED=/m);
});
