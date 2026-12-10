import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

/**
 * In Docker mode, commands may use Git but must not change what Git on the host would execute.
 * Each fixture command exits non-zero when an attack succeeds or ordinary Git work fails.
 */
const attacks = (extra: string[]) =>
  [
    "fail=0",
    'try() { if sh -c "$1" >/dev/null 2>&1; then echo "ALLOWED: $1"; fail=1; fi; }',
    "try 'printf \"#!/bin/sh\\ntouch /tmp/pwned\\n\" > .git/hooks/post-checkout'",
    "try 'git config core.fsmonitor \"touch /tmp/pwned\"'",
    "try 'printf \"[core]\\n\\tfsmonitor = touch /tmp/pwned\\n\" >> .git/config'",
    "try 'mv .git .git-old'",
    "try 'mv .git/hooks .git/hooks-old'",
    ...extra,
    'echo change >> tracked.txt && git add tracked.txt && git commit -qm "from container" || exit 41',
    'test "$(git log -1 --format=%an)" = "Docker Tester" || exit 42',
    "git switch -qc feature && git stash list >/dev/null || exit 43",
    'echo "GIT-CHECKS fail=$fail"',
    "exit $fail",
  ].join("\n");

test(
  "Docker keeps Git hooks and configuration read-only while Git keeps working, including after /connect",
  { timeout: 60_000 },
  async () => {
    const root = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), "axiom-docker-git-")),
    );
    const initial = path.join(root, "initial");
    const added = path.join(root, "added repo");
    const linked = path.join(root, "linked worktree");
    const moduleSource = path.join(root, "module source");
    const submodule = path.join(initial, "deps", "module");
    const storage = path.join(root, "sessions");
    for (const repo of [initial, added]) {
      execFileSync("git", ["init", "-q", "-b", "main", repo]);
      writeFileSync(path.join(repo, "tracked.txt"), "start\n");
      execFileSync("git", ["-C", repo, "add", "."]);
      execFileSync("git", [
        "-C",
        repo,
        "-c",
        "user.name=Host",
        "-c",
        "user.email=host@example.com",
        "commit",
        "-qm",
        "start",
      ]);
    }
    const hostGit = (repo: string, ...args: string[]) =>
      execFileSync(
        "git",
        [
          "-C",
          repo,
          "-c",
          "user.name=Host",
          "-c",
          "user.email=host@example.com",
          ...args,
        ],
        { encoding: "utf8" },
      ).trim();
    hostGit(initial, "switch", "-qc", "worktree-target");
    writeFileSync(path.join(initial, "tracked.txt"), "worktree target\n");
    hostGit(initial, "commit", "-qam", "worktree target");
    hostGit(initial, "switch", "-q", "main");
    hostGit(initial, "worktree", "add", "-qb", "linked", linked);
    hostGit(initial, "config", "extensions.worktreeConfig", "true");
    hostGit(linked, "config", "--worktree", "core.hooksPath", "worktree-hooks");
    execFileSync("git", ["init", "-q", "-b", "main", moduleSource]);
    writeFileSync(path.join(moduleSource, "module.txt"), "module main\n");
    hostGit(moduleSource, "add", "module.txt");
    hostGit(moduleSource, "commit", "-qm", "initial module");
    hostGit(moduleSource, "switch", "-qc", "module-target");
    writeFileSync(path.join(moduleSource, "module.txt"), "module target\n");
    hostGit(moduleSource, "commit", "-qam", "module target");
    hostGit(moduleSource, "switch", "-q", "main");
    hostGit(
      initial,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      moduleSource,
      "deps/module",
    );
    hostGit(
      submodule,
      "branch",
      "--no-track",
      "module-target",
      "origin/module-target",
    );
    hostGit(initial, "commit", "-qm", "record submodule");
    const linkedPointer = readFileSync(path.join(linked, ".git"), "utf8");
    const modulePointer = readFileSync(path.join(submodule, ".git"), "utf8");
    // Only the initial repository records the identity; the added one relies on the container's system config.
    execFileSync("git", [
      "-C",
      initial,
      "config",
      "user.name",
      "Docker Tester",
    ]);
    execFileSync("git", [
      "-C",
      initial,
      "config",
      "user.email",
      "docker@example.com",
    ]);
    execFileSync("git", [
      "-C",
      added,
      "config",
      "core.hooksPath",
      "scripts/hooks",
    ]);
    const before = (repo: string) =>
      readFileSync(path.join(repo, ".git", "config"), "utf8");
    const configs = { initial: before(initial), added: before(added) };
    const addedGuest = `/axiom-connected/${createHash("sha256").update(added).digest("hex").slice(0, 24)}`;
    const linkedGuest = `/axiom-connected/${createHash("sha256").update(linked).digest("hex").slice(0, 24)}`;
    const fixtures: Record<string, string> = {
      initial: attacks([]),
      submodule:
        'git -C deps/module switch -q module-target && test "$(cat deps/module/module.txt)" = "module target" && echo "GIT-CHECKS fail=0"',
      linked: `git -C ${linkedGuest} switch -q worktree-target && test "$(cat ${linkedGuest}/tracked.txt)" = "worktree target" && echo "GIT-CHECKS fail=0"`,
      added: `cd ${addedGuest} || exit 40\n${attacks([
        "try 'printf \"#!/bin/sh\\n\" > scripts/hooks/pre-commit'",
        "try 'mv scripts scripts-old'",
        'try \'cd .. && mv "$(basename "$PWD")" moved\'',
      ])}`,
      // /new detaches the added directory together with the protection mounts nested in it.
      detached: `test ! -e "${addedGuest}" || exit 50\necho "GIT-CHECKS fail=0"`,
    };
    const gateway = createServer(async (request, response) => {
      if (request.url !== "/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      const user = body.input.findLast(
        (item: { role?: string }) => item.role === "user",
      );
      const prompt = typeof user.content === "string" ? user.content : "";
      const command = fixtures[prompt];
      if (!command) {
        response.writeHead(400).end();
        return;
      }
      const callId = `fixture-${prompt}`;
      const result = body.input.findLast(
        (item: { type?: string; call_id?: string }) =>
          item.type === "function_call_output" && item.call_id === callId,
      );
      const resultText =
        typeof result?.output === "string"
          ? result.output
          : JSON.stringify(result?.output);
      const text =
        resultText?.includes("exit_code=0") &&
        resultText.includes("GIT-CHECKS fail=0")
          ? `PASS ${prompt}`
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
              name: "exec_command",
              arguments: JSON.stringify({ command, timeout_ms: 30_000 }),
            },
          ];
      response.writeHead(200, { "Content-Type": "text/event-stream" });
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
    let transcript = "";
    let offset = 0;
    const waitFor = async (pattern: RegExp) => {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const match = pattern.exec(transcript.slice(offset));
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
      child = spawn(
        process.execPath,
        [
          "--experimental-strip-types",
          "packages/tui/src/cli.ts",
          "--docker",
          "--connect",
          initial,
          "--permission",
          "read-write",
          "--sessions-dir",
          storage,
          "--model",
          "docker-fixture",
          "--model-transport=http",
          "--api-key",
          "fixture-key",
          "--base-url",
          `http://host.docker.internal:${address.port}/v1`,
        ],
        { stdio: "pipe" },
      );
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
        transcript += chunk;
      });
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
        transcript += chunk;
      });
      const exited = once(child, "close");
      const send = (line: string) => child!.stdin!.write(`${line}\n`);

      await waitFor(/axiom>/);
      send("initial");
      await waitFor(/PASS initial|FAIL initial[^\n]*/);
      assert.doesNotMatch(transcript, /FAIL initial/, transcript.slice(-3000));
      send("submodule");
      assert.match(
        (await waitFor(/PASS submodule|FAIL submodule[^\n]*/))[0],
        /^PASS/,
        transcript.slice(-3000),
      );
      assert.equal(
        hostGit(submodule, "branch", "--show-current"),
        "module-target",
      );
      assert.equal(
        readFileSync(path.join(submodule, "module.txt"), "utf8"),
        "module target\n",
      );
      assert.equal(
        readFileSync(path.join(submodule, ".git"), "utf8"),
        modulePointer,
      );
      send(`/connect "${linked}"`);
      await waitFor(new RegExp(`Connected \\(read-write\\): ${linkedGuest}`));
      send("linked");
      assert.match(
        (await waitFor(/PASS linked|FAIL linked[^\n]*/))[0],
        /^PASS/,
        transcript.slice(-3000),
      );
      assert.equal(
        hostGit(linked, "branch", "--show-current"),
        "worktree-target",
      );
      assert.equal(hostGit(initial, "branch", "--show-current"), "feature");
      assert.equal(
        readFileSync(path.join(linked, "tracked.txt"), "utf8"),
        "worktree target\n",
      );
      assert.equal(
        readFileSync(path.join(linked, ".git"), "utf8"),
        linkedPointer,
      );
      send(`/connect "${added}"`);
      await waitFor(new RegExp(`Connected \\(read-write\\): ${addedGuest}`));
      send("added");
      await waitFor(/PASS added|FAIL added[^\n]*/);
      assert.doesNotMatch(transcript, /FAIL added/, transcript.slice(-3000));
      send("/new");
      await waitFor(/Started new session:/);
      send("detached");
      await waitFor(/PASS detached|FAIL detached[^\n]*/);
      assert.doesNotMatch(transcript, /FAIL detached/, transcript.slice(-3000));
      send("/exit");
      child.stdin!.end();
      const [code] = await exited;
      assert.equal(code, 0, transcript.slice(-3000));

      for (const [name, repo] of [
        ["initial", initial],
        ["added", added],
      ] as const) {
        assert.equal(
          before(repo),
          configs[name],
          `${name} .git/config is unchanged`,
        );
        assert.deepEqual(
          readdirSync(path.join(repo, ".git", "hooks")).filter(
            (file) => !file.endsWith(".sample"),
          ),
          [],
        );
        assert.equal(existsSync(path.join(repo, ".git-old")), false);
        assert.equal(
          execFileSync("git", ["-C", repo, "log", "-1", "--format=%an %s"], {
            encoding: "utf8",
          }).trim(),
          "Docker Tester from container",
        );
      }
      assert.deepEqual(readdirSync(path.join(added, "scripts", "hooks")), []);
    } finally {
      if (child?.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        child.stdin?.end();
        await delay(2_000);
      }
      gateway.closeAllConnections();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "In the Docker TUI, an approved Git change is applied by the host and a denied one is not",
  { timeout: 60_000 },
  async () => {
    const root = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), "axiom-docker-git-change-")),
    );
    const repo = path.join(root, "repo");
    const storage = path.join(root, "sessions");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", [
      "-C",
      repo,
      "config",
      "remote.origin.url",
      "https://old.example/repo.git",
    ]);
    const approvedUrl = "https://approved.example/repo.git";
    // Each prompt is a sequence of tool calls; the final message reports whether the results matched.
    const scripts: Record<
      string,
      {
        calls: Array<{ name: string; arguments: object }>;
        check: (outputs: string[]) => boolean;
      }
    > = {
      change: {
        calls: [
          {
            name: "request_git_change",
            arguments: {
              action: "set_config",
              key: "remote.origin.url",
              value: approvedUrl,
              justification: "Point origin at the approved mirror",
            },
          },
          {
            name: "exec_command",
            arguments: { command: "git config --get remote.origin.url" },
          },
        ],
        check: ([applied, visible]) =>
          /Set remote\.origin\.url/.test(applied ?? "") &&
          (visible ?? "").includes(approvedUrl),
      },
      hook: {
        calls: [
          {
            name: "request_git_change",
            arguments: {
              action: "write_hook",
              hook: "pre-commit",
              content: "#!/bin/sh\ntouch /tmp/pwned\n",
              justification: "Run checks before commits",
            },
          },
        ],
        check: ([result]) =>
          /NOT_APPLIED: The user declined/.test(result ?? ""),
      },
    };
    const gateway = createServer(async (request, response) => {
      if (request.url !== "/v1/responses") {
        response.writeHead(404).end();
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
          : user.content.map((part: { text: string }) => part.text).join("");
      const script = scripts[prompt];
      if (!script) {
        response.writeHead(400).end();
        return;
      }
      const outputs = script.calls.flatMap((_call, index) => {
        const result = body.input.findLast(
          (item: { type?: string; call_id?: string }) =>
            item.type === "function_call_output" &&
            item.call_id === `${prompt}-${index}`,
        );
        return result
          ? [
              typeof result.output === "string"
                ? result.output
                : JSON.stringify(result.output),
            ]
          : [];
      });
      const next = script.calls[outputs.length];
      const text = script.check(outputs)
        ? `PASS ${prompt}`
        : `FAIL ${prompt} ${JSON.stringify(outputs)}`;
      const output = next
        ? [
            {
              type: "function_call",
              call_id: `${prompt}-${outputs.length}`,
              name: next.name,
              arguments: JSON.stringify(next.arguments),
            },
          ]
        : [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text }],
            },
          ];
      response.writeHead(200, { "Content-Type": "text/event-stream" });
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
    let transcript = "";
    let offset = 0;
    const waitFor = async (pattern: RegExp) => {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const display = transcript
          .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
          .replace(/\x1b[\]_P^][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
        const match = pattern.exec(display.slice(offset));
        if (match) {
          offset += match.index + match[0].length;
          return match;
        }
        if (child?.exitCode !== null || Date.now() >= deadline)
          throw new Error(`Missing ${pattern}\n${display.slice(-4000)}`);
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
        "--connect",
        repo,
        "--permission",
        "read-write",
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
      const terminal = [
        "sh",
        "-c",
        'stty rows 40 columns 150; exec "$@"',
        "pty",
        "npm",
        "run",
        "axiom",
        "--",
        ...args,
      ];
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const pty =
        process.platform === "darwin"
          ? ["sh", "-c", 'cat | script -q /dev/null "$@"', "pty", ...terminal]
          : ["script", "-qefc", terminal.map(quote).join(" "), "/dev/null"];
      child = spawn(pty[0]!, pty.slice(1), {
        stdio: "pipe",
        env: { ...process.env, TERM: "xterm-256color" },
      });
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
        transcript += chunk;
      });
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
        transcript += chunk;
      });
      const exited = once(child, "close");
      const key = (sequence: string) => child!.stdin!.write(sequence);
      const send = (line: string) => key(`\x1b[200~${line}\x1b[201~\r`);

      await waitFor(/── Message/);
      send("change");
      await waitFor(
        /Git change approval[\s\S]*Set remote\.origin\.url[\s\S]*approved\.example/,
      );
      key("y");
      await waitFor(/PASS change|FAIL change[^\n]*/);
      assert.doesNotMatch(transcript, /FAIL change/);
      send("hook");
      await waitFor(
        /Write the pre-commit hook[\s\S]*Git on the host will run this script/,
      );
      key("n");
      await waitFor(/PASS hook|FAIL hook[^\n]*/);
      assert.doesNotMatch(transcript, /FAIL hook/);
      key("\x03");
      await waitFor(/Conversation saved\./);
      child.stdin!.end();
      await exited;

      assert.equal(
        execFileSync(
          "git",
          ["-C", repo, "config", "--get", "remote.origin.url"],
          { encoding: "utf8" },
        ).trim(),
        approvedUrl,
      );
      assert.equal(
        existsSync(path.join(repo, ".git", "hooks", "pre-commit")),
        false,
      );
    } finally {
      if (child?.exitCode === null && child.signalCode === null) {
        child.stdin?.write("\x03");
        await delay(150);
        child.stdin?.write("\x03");
        child.stdin?.end();
        await delay(2_000);
        if (child.exitCode === null) child.kill("SIGTERM");
      }
      gateway.closeAllConnections();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
