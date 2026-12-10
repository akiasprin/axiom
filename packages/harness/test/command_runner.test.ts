import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ToolRegistry } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import {
  runCapturedCommand,
  startCapturedCommand,
  type CommandEvent,
  type CommandHandle,
  type CommandRunOptions,
} from "../src/tools/command/command_runner.ts";
import { CommandJobs } from "../src/tools/command/command_jobs.ts";
import { deferred } from "./helpers.ts";
import {
  createExecCommandTool,
  supportsSandboxedCommands,
  type ExecCommandArgs,
} from "../src/tools/command/exec_command.ts";

function nodeCommandOptions(
  script: string,
  overrides: Partial<CommandRunOptions> = {},
): CommandRunOptions {
  return {
    executable: process.execPath,
    args: ["-e", script],
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 5_000,
    maxOutputChars: toolDefaults.execCommand.maxOutputChars,
    label: "capture test",
    ...overrides,
  };
}

function nodeCommand(script: string) {
  return runCapturedCommand(nodeCommandOptions(script));
}

test("captures the actual final bytes after more than 1 MB of UTF-8 output", async () => {
  const prefix = "HEAD\n";
  const suffix = "\nREAL_END_OF_OUTPUT";
  const repetitions = 410_000;
  const result = await nodeCommand(
    `process.stdout.write(${JSON.stringify(prefix)} + "€".repeat(${repetitions}) + ${JSON.stringify(suffix)})`,
  );
  const totalBytes =
    Buffer.byteLength(prefix) +
    repetitions * Buffer.byteLength("€") +
    Buffer.byteLength(suffix);

  assert.equal(result.isError, false, String(result.content));
  assert.equal(result.truncated, true);
  assert.equal(
    result.meta?.omittedBytes,
    totalBytes - toolDefaults.execCommand.maxCaptureBytes,
  );
  assert.match(String(result.content), /HEAD/);
  assert.match(String(result.content), /capture omitted \d+ bytes/);
  assert.ok(
    String(result.content).endsWith(suffix.trimStart()),
    "the real end must survive capture and output truncation",
  );
  assert.doesNotMatch(
    String(result.content),
    /\uFFFD/,
    "cut capture boundaries must not create invalid UTF-8",
  );
});

test("decodes stdout and stderr independently across interleaved byte chunks", async () => {
  const script = `
    const out = Buffer.from("🌍");
    const err = Buffer.from("汉");
    process.stdout.write(out.subarray(0, 2), () => {
      process.stderr.write(err.subarray(0, 1), () => {
        setTimeout(() => {
          process.stdout.write(out.subarray(2), () => process.stderr.write(err.subarray(1)));
        }, 30);
      });
    });
  `;
  const events: CommandEvent[] = [];
  const handle = startCapturedCommand(
    nodeCommandOptions(script, {
      onEvent: (event) => events.push(event),
    }),
  );
  assert.equal(await handle.started, true);
  const result = await handle.completion;

  assert.equal(result.isError, false, String(result.content));
  assert.equal(result.truncated, false);
  assert.equal(result.meta?.omittedBytes, 0);
  assert.match(String(result.content), /🌍/);
  assert.match(String(result.content), /汉/);
  assert.doesNotMatch(String(result.content), /\uFFFD/);
  assert.equal(handle.exited, true);
  assert.deepEqual(
    events.filter((event) => event.type === "exited"),
    [{ type: "exited", exitCode: 0, signal: null }],
  );
  assert.deepEqual(
    events
      .filter((event) => event.type === "output")
      .sort((a, b) => a.stream.localeCompare(b.stream)),
    [
      { type: "output", stream: "stderr", text: "汉" },
      { type: "output", stream: "stdout", text: "🌍" },
    ],
  );
});

test("shared runner preserves exit status, empty output, spawn failure and pre-abort", async () => {
  const failed = await nodeCommand(
    "process.stderr.write('failure'); process.exit(7)",
  );
  assert.equal(failed.isError, true);
  assert.equal(failed.meta?.exitCode, 7);
  assert.equal(failed.meta?.signal, null);
  assert.equal(failed.meta?.timedOut, false);
  assert.equal(failed.meta?.aborted, false);
  assert.match(String(failed.content), /exit_code=7/);
  assert.match(String(failed.content), /failure/);

  const empty = await nodeCommand("");
  assert.equal(empty.isError, false);
  assert.match(String(empty.content), /\(no output\)$/);

  const controller = new AbortController();
  controller.abort();
  for (const [overrides, error] of [
    [
      { executable: path.join(process.cwd(), "cmdcapture-no-such-executable") },
      /ERROR: failed to start capture test:/,
    ],
    [{ executable: "" }, /ERROR: failed to start capture test:/],
    [{ signal: controller.signal }, /aborted before execution/],
  ] as const) {
    let cleanups = 0;
    const events: CommandEvent[] = [];
    const handle = startCapturedCommand(
      nodeCommandOptions("console.log('unexpected')", {
        ...overrides,
        cleanup: async () => {
          cleanups++;
        },
        onEvent: (event) => events.push(event),
      }),
    );
    assert.equal(await handle.started, false);
    const result = await handle.completion;
    assert.equal(result.isError, true);
    assert.match(String(result.content), error);
    assert.doesNotMatch(String(result.content), /unexpected/);
    assert.equal(handle.exited, false);
    assert.deepEqual(events, []);
    assert.equal(cleanups, 1);
  }
});

test("the launch handle reports the deadline and exit before cleanup finishes", async () => {
  let beginCleanup!: () => void;
  let releaseCleanup!: () => void;
  const cleaning = new Promise<void>((resolve) => {
    beginCleanup = resolve;
  });
  const cleanupGate = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  let cleanups = 0;
  const events: CommandEvent[] = [];
  const handle = startCapturedCommand(
    nodeCommandOptions("setInterval(() => {}, 1000)", {
      timeoutMs: 100,
      onEvent: (event) => {
        events.push(event);
        if (event.type === "exited") throw new Error("observer failure");
      },
      cleanup: async () => {
        cleanups++;
        beginCleanup();
        await cleanupGate;
      },
    }),
  );
  let completed = false;
  const completion = handle.completion.then((result) => {
    completed = true;
    return result;
  });
  try {
    assert.equal(await handle.started, true);
    await cleaning;
    assert.equal(handle.exited, true);
    assert.deepEqual(events, [
      { type: "deadline_exceeded" },
      { type: "exited", exitCode: null, signal: "SIGTERM" },
    ]);
    assert.equal(completed, false);
  } finally {
    releaseCleanup();
  }
  const result = await completion;
  assert.equal(result.meta?.timedOut, true);
  assert.match(String(result.content), /timed out after 100ms/);
  assert.equal(cleanups, 1);
});

test("exec_command removes model credentials while preserving ordinary environment variables", async (t) => {
  const values = {
    AXIOM_API_KEY: "axiom-fixture",
    OPENAI_API_KEY: "openai-fixture",
    AXIOM_SHELL_FIXTURE: "kept",
  };
  const saved = Object.entries(values).map(([key, value]) => {
    const previous = process.env[key];
    process.env[key] = value;
    return [key, previous] as const;
  });
  t.after(() => {
    for (const [key, previous] of saved) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
  const command =
    'test -z "${AXIOM_API_KEY+x}${OPENAI_API_KEY+x}" && test "$AXIOM_SHELL_FIXTURE" = kept';
  const ctx = {
    connectedDirs: [process.cwd()],
    tempDir: process.cwd(),
    turn: 1,
    requestApproval: async () => true,
  };
  const virtual = await createExecCommandTool("read-write", true).execute(
    { command },
    ctx,
  );
  const host = await createExecCommandTool("read-write").execute(
    {
      command,
      sandbox_permissions: "require_escalated",
      justification: "Check the test environment",
    },
    ctx,
  );
  for (const result of [virtual, host])
    assert.equal(result.isError, false, String(result.content));
});

test("exec_command reports failures before the last pipeline stage by default", async () => {
  const ctx = {
    connectedDirs: [process.cwd()],
    tempDir: process.cwd(),
    turn: 1,
    requestApproval: async () => true,
  };
  for (const virtualized of [true, false]) {
    const tool = createExecCommandTool("read-write", virtualized);
    const permissions = virtualized
      ? {}
      : {
          sandbox_permissions: "require_escalated" as const,
          justification: "Check Bash pipeline exit status",
        };
    for (const [command, exitCode] of [
      ["(exit 7) | true", 7],
      ["true | true", 0],
      ["set +o pipefail\n(exit 7) | true", 0],
    ] as const) {
      const result = await tool.execute({ command, ...permissions }, ctx);
      assert.equal(result.meta?.exitCode, exitCode, String(result.content));
      assert.equal(result.isError, exitCode !== 0, String(result.content));
    }
  }
});

test("exec_command requires a sandboxed read-only mode and purpose for stale reads", async () => {
  const tool = createExecCommandTool("read-write");
  const ctx = { connectedDirs: [process.cwd()], tempDir: os.tmpdir(), turn: 1 };
  const probes = [
    {
      command: "true",
      allow_stale_reads: true,
      purpose: "Inspect configuration",
    },
    { command: "true", workspace_access: "read_only", allow_stale_reads: true },
    {
      command: "true",
      workspace_access: "read_only",
      sandbox_permissions: "require_escalated",
    },
  ] as const;
  const issues = [
    /requires workspace_access=read_only and a purpose/,
    /requires workspace_access=read_only and a purpose/,
    /requires sandboxed execution/,
  ];
  for (const [index, args] of probes.entries()) {
    const result = await tool.execute(args, ctx);
    assert.equal(result.isError, true);
    assert.match(String(result.content), issues[index]!);
  }
});

test("exec_command defaults to auto only for eligible launches", async () => {
  const launches: Parameters<CommandJobs["launch"]>[0][] = [];
  const manager: Pick<CommandJobs, "launch"> = {
    async launch(options) {
      launches.push(options);
      return { content: "job result" };
    },
  };
  const tool = createExecCommandTool(
    "read-write",
    true,
    [],
    manager as CommandJobs,
  );
  const legacy = createExecCommandTool("read-write", true);
  const signal = new AbortController().signal;
  const ctx = {
    connectedDirs: [process.cwd()],
    tempDir: os.tmpdir(),
    turn: 1,
    callId: "managed-call",
    signal,
  };
  const command = { command: "true", workspace_access: "read_only" } as const;
  for (const arg of ["mode", "yield_after_ms", "watch_progress"]) {
    assert.equal(
      Object.hasOwn(legacy.parameters.properties as object, arg),
      false,
    );
    assert.equal(
      Object.hasOwn(tool.parameters.properties as object, arg),
      true,
    );
  }
  const legacyManaged = await legacy.execute(
    { ...command, mode: "managed" },
    ctx,
  );
  assert.match(String(legacyManaged.content), /mode is not allowed/);
  const legacyProgress = await legacy.execute(
    { ...command, watch_progress: true },
    ctx,
  );
  assert.match(String(legacyProgress.content), /watch_progress is not allowed/);
  for (const [args, error] of [
    [{ ...command, mode: "invalid" }, /mode is not an allowed value/],
    [{ ...command, mode: null }, /mode must be a string/],
    [
      { ...command, watch_progress: true },
      /watch_progress=true requires mode=managed/,
    ],
    [
      { ...command, mode: "foreground", watch_progress: true },
      /watch_progress=true requires mode=managed/,
    ],
    [
      { ...command, mode: "auto", watch_progress: true },
      /watch_progress=true requires mode=managed/,
    ],
    [
      { command: "true", mode: "managed", watch_progress: true },
      /requires? workspace_access=read_only/,
    ],
    [
      { ...command, mode: "managed", watch_progress: "true" },
      /watch_progress must be a boolean/,
    ],
    [
      { ...command, mode: "auto", yield_after_ms: -1 },
      /yield_after_ms must be at least 0/,
    ],
    [
      { ...command, mode: "auto", yield_after_ms: 1.5 },
      /yield_after_ms must be an integer/,
    ],
    [
      { ...command, mode: "auto", timeout_ms: NaN },
      /timeout_ms must be an integer/,
    ],
    [
      { ...command, mode: "managed", sandbox_permissions: "require_escalated" },
      /requires sandboxed execution/,
    ],
  ] as const) {
    const result = await tool.execute(args as ExecCommandArgs, ctx);
    assert.equal(result.isError, true, String(result.content));
    assert.match(String(result.content), error);
  }
  const readOnly = createExecCommandTool(
    "read-only",
    true,
    [],
    manager as CommandJobs,
  );
  const host = createExecCommandTool(
    "read-write",
    false,
    [],
    manager as CommandJobs,
  );
  for (const mode of ["auto", "managed"] as const) {
    const denied = await readOnly.execute({ command: "true", mode }, ctx);
    assert.equal(denied.isError, true);
    assert.match(String(denied.content), /read-only session requires?/i);
    const escalated = await host.execute(
      { command: "true", mode, sandbox_permissions: "require_escalated" },
      ctx,
    );
    assert.equal(escalated.isError, true);
    assert.match(
      String(escalated.content),
      /direct host approval requires mode=foreground/,
    );
  }
  assert.deepEqual(launches, []);

  const registry = new ToolRegistry().register(tool);
  for (const yield_after_ms of [65_000, null]) {
    const { result } = await registry.execute(
      "exec_command",
      JSON.stringify({
        command: "printf foreground",
        mode: "foreground",
        yield_after_ms,
      }),
      ctx,
    );
    assert.equal(result.meta?.exitCode, 0, String(result.content));
    assert.match(String(result.content), /foreground$/);
  }
  const synchronous = await legacy.execute(
    { command: "printf synchronous" },
    ctx,
  );
  const readOnlyDefault = await readOnly.execute(
    { command: "printf read-only-default", yield_after_ms: 0 },
    ctx,
  );
  const approved = await host.execute(
    {
      command: "printf approved-host",
      sandbox_permissions: "require_escalated",
      justification: "Exercise approved shell execution",
    },
    { ...ctx, requestApproval: async () => true },
  );
  for (const [result, output] of [
    [synchronous, /synchronous/],
    [readOnlyDefault, /read-only-default/],
    [approved, /approved-host/],
  ] as const) {
    assert.equal(result.meta?.exitCode, 0, String(result.content));
    assert.match(String(result.content), output);
  }
  assert.deepEqual(launches, []);

  const implicit = await tool.execute({ command: "true" }, ctx);
  const auto = await readOnly.execute(command, ctx);
  const { result: autoWithNull } = await registry.execute(
    "exec_command",
    JSON.stringify({ ...command, mode: "auto", yield_after_ms: null }),
    ctx,
  );
  const { result: managed } = await registry.execute(
    "exec_command",
    JSON.stringify({ ...command, mode: "managed", yield_after_ms: 10 }),
    ctx,
  );
  const immediate = await tool.execute(
    { command: "true", yield_after_ms: 0 },
    ctx,
  );
  assert.deepEqual(
    [implicit, auto, autoWithNull, managed, immediate].map(
      (result) => result.content,
    ),
    Array(5).fill("job result"),
  );
  assert.deepEqual(
    launches.map(({ mode, yieldMs, callId, signal: runSignal }) => {
      assert.equal(runSignal, signal);
      return { mode, yieldMs, callId };
    }),
    [
      { mode: "auto", yieldMs: 65_000, callId: ctx.callId },
      { mode: "auto", yieldMs: 65_000, callId: ctx.callId },
      { mode: "auto", yieldMs: 65_000, callId: ctx.callId },
      { mode: "managed", yieldMs: 0, callId: ctx.callId },
      { mode: "auto", yieldMs: 0, callId: ctx.callId },
    ],
  );
});

for (const virtualized of [false, true]) {
  const backend = virtualized ? "virtualized" : "native sandbox";
  test(
    `${backend} writable jobs keep their deadline and support cancellation after handoff`,
    { skip: !virtualized && !supportsSandboxedCommands() },
    async (t) => {
      const root = mkdtempSync(path.join(os.tmpdir(), "axiom-writable-job-"));
      const scratch = mkdtempSync(path.join(os.tmpdir(), "axiom-job-scratch-"));
      const jobs = new CommandJobs();
      t.after(async () => {
        await jobs.stopAll();
        rmSync(root, { recursive: true, force: true });
        rmSync(scratch, { recursive: true, force: true });
      });
      const tool = createExecCommandTool("read-write", virtualized, [], jobs);
      const ctx = { connectedDirs: [root], tempDir: scratch, turn: 1 };
      for (const cancel of [true, false]) {
        const result = await tool.execute(
          {
            command: cancel
              ? "while :; do sleep 0.05; done"
              : "printf started > fixture.txt; while :; do sleep 0.05; done",
            mode: "managed",
            timeout_ms: cancel ? 10_000 : 1_000,
          },
          ctx,
        );
        assert.equal(result.isError, undefined, String(result.content));
        assert.equal(result.meta?.commandJobStarted, true);
        const { jobId } = JSON.parse(String(result.content));
        assert.ok(jobId);
        if (cancel) jobs.cancel(jobId);
        let afterSeq = 0;
        while (true) {
          const waited = await jobs.wait(jobId, afterSeq, 4_000, {});
          const { snapshot, reason, nextSeq } = JSON.parse(
            String(waited.content),
          );
          assert.notEqual(reason, "timeout", String(waited.content));
          if (snapshot.result) {
            assert.equal(snapshot.state, "finished");
            assert.equal(snapshot.result.meta.timedOut, !cancel);
            assert.equal(snapshot.result.meta.aborted, cancel);
            break;
          }
          afterSeq = nextSeq;
        }
      }
      assert.equal(
        readFileSync(path.join(root, "fixture.txt"), "utf8"),
        "started",
      );
    },
  );

  const mode = virtualized ? "Docker" : "local";
  const supported = virtualized
    ? process.platform === "linux" &&
      existsSync("/usr/local/bin/axiom-readonly-exec")
    : supportsSandboxedCommands();
  test(
    `${mode} exec_command permits scratch writes and denies workspace writes in read-only mode`,
    { skip: !supported },
    async (t) => {
      const parentDir = virtualized ? "/dev/shm" : os.tmpdir();
      const root = mkdtempSync(path.join(parentDir, "axiom-ro-workspace-"));
      const scratch = mkdtempSync(path.join(os.tmpdir(), "axiom-ro-scratch-"));
      t.after(() => {
        rmSync(root, { recursive: true, force: true });
        rmSync(scratch, { recursive: true, force: true });
      });
      const fixture = path.join(root, "fixture.txt");
      writeFileSync(fixture, "workspace data");
      const tool = createExecCommandTool("read-write", virtualized);
      const ctx = { connectedDirs: [root], tempDir: scratch, turn: 1 };
      const access = {
        workspace_access: "read_only",
        allow_stale_reads: true,
        purpose: "Probe test fixture",
      } as const;
      const probe = await tool.execute(
        {
          ...access,
          command:
            'cat fixture.txt && printf " scratch" > "$TMPDIR/out" && cat "$TMPDIR/out"',
        },
        ctx,
      );
      assert.equal(probe.isError, false, String(probe.content));
      assert.match(
        String(probe.content),
        /session read-write; workspace read-only/,
      );
      assert.match(String(probe.content), /stale reads allowed/);
      assert.doesNotMatch(String(probe.content), /session read-only/);
      assert.match(String(probe.content), /workspace data scratch/);
      const denied = await tool.execute(
        { ...access, command: 'printf "changed" > fixture.txt' },
        ctx,
      );
      assert.equal(denied.isError, true, String(denied.content));
      assert.equal(readFileSync(fixture, "utf8"), "workspace data");
    },
  );

  test(
    `${mode} managed exec_command watches scratch through handoff and uses the job signal`,
    { skip: !supported },
    async (t) => {
      const parentDir = virtualized ? "/dev/shm" : os.tmpdir();
      const root = mkdtempSync(path.join(parentDir, "axiom-job-workspace-"));
      const scratch = mkdtempSync(path.join(os.tmpdir(), "axiom-job-scratch-"));
      t.after(() => {
        rmSync(root, { recursive: true, force: true });
        rmSync(scratch, { recursive: true, force: true });
      });
      const run = new AbortController();
      const job = new AbortController();
      let running: CommandHandle | undefined;
      const progressReady = deferred<string>();
      const repeated = deferred<void>();
      const paused = deferred<void>();
      const resumed = deferred<string>();
      const snapshots: Extract<CommandEvent, { type: "progress_snapshot" }>[] =
        [];
      const manager: Pick<CommandJobs, "launch"> = {
        async launch({ start }) {
          let stdout = "";
          running = await start((event) => {
            if (event.type === "progress_snapshot") {
              snapshots.push(event);
              if (snapshots.length === 2) repeated.resolve();
              if ("watch" in event.snapshot) paused.resolve();
            }
            if (event.type !== "output" || event.stream !== "stdout") return;
            stdout += event.text;
            const [file, output] = stdout.split("\n");
            if (output !== undefined) progressReady.resolve(file!);
            if (output === "resumed") resumed.resolve(output);
          }, job.signal);
          if (!(await running.started)) return running.completion;
          return { content: "handed off" };
        },
      };
      try {
        const tool = createExecCommandTool(
          "read-write",
          virtualized,
          [],
          manager as CommandJobs,
        );
        const result = await tool.execute(
          {
            command: `
              set -eu
              progress="$AXIOM_EXEC_PROGRESS_FILE"
              test "$progress" = "$(cd "$TMPDIR" && pwd -P)/progress.json"
              printf '%s\\n' "$progress"
              printf '%s' '{"phase":"tests/1","completed":12,"stallAfterMs":30000}' > "$progress.next"
              mv "$progress.next" "$progress"
              while [ ! -f "$TMPDIR/resume" ]; do sleep 0.05; done
              printf '%s' '{"watch":false}' > "$progress.next"
              mv "$progress.next" "$progress"
              printf 'resumed\\n'
              sleep 30
            `,
            workspace_access: "read_only",
            mode: "managed",
            watch_progress: true,
            timeout_ms: 5_000,
          },
          {
            connectedDirs: [root],
            tempDir: scratch,
            turn: 1,
            signal: run.signal,
          },
        );
        assert.equal(result.content, "handed off");
        assert.ok(running);
        const file = await Promise.race([
          progressReady.promise,
          running.completion,
        ]);
        if (typeof file !== "string") assert.fail(String(file.content));
        const dir = path.dirname(file);
        assert.equal(
          file,
          path.join(realpathSync.native(dir), "progress.json"),
        );
        const first = await Promise.race([
          repeated.promise,
          running.completion,
        ]);
        if (first) assert.fail(String(first.content));
        const sample = {
          phase: "tests/1",
          completed: 12,
          stallAfterMs: 30_000,
        };
        assert.deepEqual(
          snapshots.slice(0, 2).map((event) => event.snapshot),
          [sample, sample],
        );
        assert.ok(snapshots[0]!.observedAt < snapshots[1]!.observedAt);
        assert.ok(snapshots[0]!.observedAt >= 0);
        run.abort();
        writeFileSync(path.join(dir, "resume"), "");
        const next = await Promise.race([resumed.promise, running.completion]);
        assert.equal(typeof next === "string" ? next : next.content, "resumed");
        const pause = await Promise.race([paused.promise, running.completion]);
        if (pause) assert.fail(String(pause.content));
        assert.deepEqual(snapshots.at(-1)!.snapshot, { watch: false });
        assert.ok(snapshots[1]!.observedAt < snapshots.at(-1)!.observedAt);
        assert.equal(existsSync(dir), true);
        job.abort();
        const completion = await running.completion;
        assert.equal(completion.meta?.aborted, true);
        assert.equal(completion.meta?.timedOut, false);
        assert.equal(existsSync(dir), false);
      } finally {
        job.abort();
        await running?.completion;
      }
    },
  );
}

test("exec_command host execution retains timeout and cancellation metadata", async () => {
  const tool = createExecCommandTool("read-write");
  const ctx = {
    connectedDirs: [process.cwd()],
    tempDir: process.cwd(),
    turn: 1,
    requestApproval: async () => true,
  };
  const timeout = await tool.execute(
    {
      command: "sleep 5",
      sandbox_permissions: "require_escalated",
      justification: "Test runner timeout",
      timeout_ms: 150,
    },
    ctx,
  );
  assert.equal(timeout.isError, true);
  assert.equal(timeout.meta?.timedOut, true);
  assert.equal(timeout.meta?.aborted, false);
  assert.equal(timeout.meta?.omittedBytes, 0);
  assert.match(
    String(timeout.content),
    /\[exec_command \(host\) \| timed out after 150ms/,
  );

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 150);
  try {
    const cancelled = await tool.execute(
      {
        command: "sleep 5",
        sandbox_permissions: "require_escalated",
        justification: "Test runner cancellation",
      },
      { ...ctx, signal: controller.signal },
    );
    assert.equal(cancelled.isError, true);
    assert.equal(cancelled.meta?.timedOut, false);
    assert.equal(cancelled.meta?.aborted, true);
    assert.match(
      String(cancelled.content),
      /\[exec_command \(host\) \| aborted,/,
    );
  } finally {
    clearTimeout(timer);
  }
});

function cleanupTaggedChild(file: string, marker: string) {
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  const args = spawnSync("ps", ["-p", String(pid), "-o", "args="], {
    encoding: "utf8",
  });
  if (args.stdout?.trim().split(/\s+/)[0] !== marker) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** Wait briefly for init/launchd to reap an already-terminated orphaned descendant. */
async function assertProcessGone(pid: number, maxWaitMs = 500): Promise<void> {
  const deadline = performance.now() + maxWaitMs;
  while (true) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      return;
    }
    if (performance.now() >= deadline) {
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    await delay(10);
  }
}

for (const stop of ["cancel", "timeout", "dispose", "exit"] as const) {
  test(`managed ${stop} waits for a redirected descendant that ignores SIGTERM`, async (t) => {
    const scratch = mkdtempSync(path.join(os.tmpdir(), "axiom-group-"));
    const pidFile = path.join(scratch, "pid");
    const marker = path.basename(scratch);
    const jobs = new CommandJobs();
    t.after(async () => {
      await jobs.dispose();
      cleanupTaggedChild(pidFile, marker);
      rmSync(scratch, { recursive: true, force: true });
    });
    const ready = deferred();
    const script = `
      (trap '' TERM; : > "$1.ready"; exec -a "$2" sleep 20) >/dev/null 2>&1 &
      echo "$!" > "$1"
      while [ ! -f "$1.ready" ]; do sleep 0.01; done
      echo ready
      ${stop === "exit" ? "exit 0" : "wait"}
    `;
    let handle!: CommandHandle;
    const launch = await jobs.launch({
      mode: "managed",
      yieldMs: 0,
      async start(emit, signal) {
        handle = startCapturedCommand({
          executable: "/bin/bash",
          args: ["-c", script, "bash", pidFile, marker],
          cwd: scratch,
          env: process.env,
          timeoutMs: stop === "timeout" ? 500 : 5_000,
          maxOutputChars: 1_000,
          label: "redirected child",
          signal,
          onEvent(event) {
            emit(event);
            if (event.type === "output" && event.stream === "stdout")
              ready.resolve();
          },
        });
        return handle;
      },
    });
    assert.equal(launch.meta?.commandJobStarted, true, String(launch.content));
    const { jobId } = JSON.parse(String(launch.content));
    await Promise.race([ready.promise, handle.completion]);
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    if (stop === "cancel") jobs.cancel(jobId);
    if (stop === "dispose") await jobs.dispose();
    else await handle.completion;
    // On macOS, kill(-pgid, 0) can return ESRCH as soon as SIGKILL moves the
    // orphaned descendant into zombie state, slightly before launchd reaps pid.
    await assertProcessGone(pid);
    assert.equal(jobs.activeCount, 0);
    const { snapshot } = JSON.parse(String(jobs.status(jobId).content));
    assert.equal(snapshot.state, "finished");
    assert.equal(snapshot.result.meta.groupCleanupUnconfirmed, undefined);
    assert.equal(snapshot.result.meta.timedOut, stop === "timeout");
    assert.equal(
      snapshot.result.meta.aborted,
      stop === "cancel" || stop === "dispose",
    );
    assert.equal(snapshot.result.meta.outputHeldOpen, false);
    assert.equal(snapshot.result.isError, stop !== "exit");
    assert.equal(snapshot.exit.signal, stop === "exit" ? null : "SIGTERM");
    if (stop === "exit") assert.equal(snapshot.exit.exitCode, 0);
  });
}

test("a reaped leader with a reused PID leaves cleanup unconfirmed without signalling a replacement group", async (t) => {
  // Simulate a group and a new leader with the same numeric ID after reap.
  const kill = t.mock.method(process, "kill", () => true);
  const jobs = new CommandJobs();
  const result = await jobs.launch({
    mode: "managed",
    yieldMs: 0,
    async start(onEvent) {
      return startCapturedCommand(nodeCommandOptions("", { onEvent }));
    },
  });
  const { jobId } = JSON.parse(String(result.content));
  const { snapshot } = JSON.parse(
    String((await jobs.wait(jobId, 0, 3_000, {})).content),
  );
  assert.equal(snapshot.state, "unknown");
  assert.equal(snapshot.result.meta.groupCleanupUnconfirmed, true);
  assert.match(
    snapshot.result.content,
    /could not confirm process group termination/,
  );
  assert.ok(kill.mock.calls.every(({ arguments: args }) => args[1] === 0));
});

test("transient EPERM while polling an exiting process group does not mark cleanup unknown", async (t) => {
  const realKill = process.kill.bind(process);
  let remainingEperms = 3;
  t.mock.method(
    process,
    "kill",
    (target: number, signal?: NodeJS.Signals | number) => {
      if (target < 0 && remainingEperms > 0) {
        remainingEperms--;
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      }
      return realKill(target, signal);
    },
  );
  const jobs = new CommandJobs();
  const result = await jobs.launch({
    mode: "managed",
    yieldMs: 0,
    async start(onEvent) {
      return startCapturedCommand(nodeCommandOptions("", { onEvent }));
    },
  });
  const { jobId } = JSON.parse(String(result.content));
  const { snapshot } = JSON.parse(
    String((await jobs.wait(jobId, 0, 3_000, {})).content),
  );
  assert.equal(remainingEperms, 0);
  assert.equal(snapshot.state, "finished");
  assert.equal(snapshot.result.meta.groupCleanupUnconfirmed, undefined);
});

test("the leader's exit still allows late output during the bounded drain", async () => {
  const result = await runCapturedCommand(
    nodeCommandOptions("", {
      executable: "/bin/bash",
      args: ["-c", "(sleep 0.05; echo late) & exit 7"],
    }),
  );
  assert.equal(result.meta?.exitCode, 7);
  assert.equal(result.meta?.outputHeldOpen, false);
  assert.match(String(result.content), /late$/);
});

test("a descendant that leaves the process group cannot hold the call open", async (t) => {
  const marker = `axiom-detached-${process.pid}-${Date.now()}`;
  const scratch = mkdtempSync(path.join(os.tmpdir(), "axiom-drain-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  // The grandchild keeps stdout open. Wait for it to leave the group before the leader exits.
  const detached = `
    perl -e '$0 = "${marker}"; setpgrp(0, 0); open(my $ready, ">", $ARGV[0]) or die $!; print $ready $$; close($ready); sleep 8' "$1" &
    while [ ! -s "$1" ]; do sleep 0.01; done
    echo started
  `;
  const run = (
    name: string,
    signal?: AbortSignal,
    onEvent?: (event: CommandEvent) => void,
  ) =>
    startCapturedCommand({
      executable: "/bin/bash",
      args: ["-c", detached, "bash", path.join(scratch, name)],
      cwd: process.cwd(),
      env: process.env,
      timeoutMs: 30_000,
      maxOutputChars: toolDefaults.execCommand.maxOutputChars,
      label: "detached",
      signal,
      onEvent,
    });
  const controller = new AbortController();
  try {
    for (const [name, handle] of [
      ["no timeout", run("normal")],
      [
        "abort",
        run("abort", controller.signal, (event) => {
          if (event.type === "exited") controller.abort();
        }),
      ],
    ] as const) {
      const startedAt = Date.now();
      const result = await handle.completion;
      const elapsed = Date.now() - startedAt;
      assert.ok(
        elapsed < toolDefaults.execCommand.outputDrainMs + 2_000,
        `${name} settled after ${elapsed}ms`,
      );
      assert.equal(result.meta?.outputHeldOpen, true, name);
      assert.match(String(result.content), /started/);
      // The command itself exited 0 before the abort; its own status is reported.
      assert.equal(result.meta?.exitCode, 0, name);
      assert.equal(result.meta?.aborted, false, name);
      assert.equal(result.isError, false, name);
      assert.match(String(result.content), /exit_code=0/);
    }
    for (const name of ["normal", "abort"]) {
      const pid = Number(readFileSync(path.join(scratch, name), "utf8"));
      assert.ok(
        pid > 1 && process.kill(pid, 0),
        "the separate group must survive",
      );
    }
  } finally {
    for (const name of ["normal", "abort"])
      cleanupTaggedChild(path.join(scratch, name), marker);
  }
});

test("managed JSON truncation keeps proportional output instead of dropping to one sixth", async () => {
  const lines = Array.from({ length: 400 }, (_, i) => `line-${i} "value"`).join(
    "\n",
  );
  const handle = startCapturedCommand(
    nodeCommandOptions(`process.stdout.write(${JSON.stringify(lines)})`),
  );
  const present = await handle.finished;
  const maxJsonChars = 4_000;
  const result = present(maxJsonChars);
  assert.equal(result.isError, false);
  assert.equal(result.truncated, true);
  const body = String(result.content).split("\n").slice(1).join("\n");
  assert.ok(
    JSON.stringify(body).length <= maxJsonChars,
    `JSON length ${JSON.stringify(body).length} exceeded ${maxJsonChars}`,
  );
  assert.ok(
    body.length > Math.floor(maxJsonChars / 2),
    `body length ${body.length} was over-truncated`,
  );
});

test("exec_command validates empty and null-byte commands and allows long commands without a 10,000-char cap", async (t) => {
  const workspace = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "axiom-long-ws-")),
  );
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "axiom-long-tmp-"));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });
  const ctx = {
    connectedDirs: [workspace],
    tempDir,
    turn: 1,
  };
  const virtualTool = createExecCommandTool("read-write", true);

  const empty = await virtualTool.execute({ command: "   \n\t " }, ctx);
  assert.equal(empty.isError, true);
  assert.match(String(empty.content), /non-empty/);

  const withNull = await virtualTool.execute(
    { command: "printf 'hi\0there'" },
    ctx,
  );
  assert.equal(withNull.isError, true);
  assert.match(String(withNull.content), /null bytes/);

  // > 10,000 chars, still within inlineCommandMaxBytes (runs inline via bash -c).
  const mediumCommand = `# ${"a".repeat(20_000)}\nprintf 'medium-ok'\n`;
  const medium = await virtualTool.execute({ command: mediumCommand }, ctx);
  assert.equal(medium.isError, false, String(medium.content));
  assert.match(String(medium.content), /medium-ok/);

  // > 128 KiB UTF-8 (exceeds Linux MAX_ARG_STRLEN and inlineCommandMaxBytes):
  // must spill to a temp script file, preserve pipefail, and clean up afterwards.
  const hugePadding = `# ${"x".repeat(160_000)}\n`;
  const hugeOk = await virtualTool.execute(
    { command: `${hugePadding}printf 'huge-ok'\n` },
    ctx,
  );
  assert.equal(hugeOk.isError, false, String(hugeOk.content));
  assert.match(String(hugeOk.content), /huge-ok/);
  assert.deepEqual(
    readdirSync(tempDir).filter((name) => name.startsWith("exec-script-")),
    [],
  );

  const hugePipefail = await virtualTool.execute(
    { command: `${hugePadding}false | true\n` },
    ctx,
  );
  assert.equal(hugePipefail.isError, true);
  assert.equal(hugePipefail.meta?.exitCode, 1);
  assert.deepEqual(
    readdirSync(tempDir).filter((name) => name.startsWith("exec-script-")),
    [],
  );

  // Also test > 128 KiB commands in native sandboxes (read-write, read-only, and Worktree Flow).
  if (supportsSandboxedCommands()) {
    const sandboxTool = createExecCommandTool("read-write");
    for (const [label, args, extraCtx] of [
      ["read-write sandbox", { command: `${hugePadding}printf 'sb-rw'\n` }, {}],
      [
        "read-only sandbox",
        {
          command: `${hugePadding}printf 'sb-ro'\n`,
          workspace_access: "read_only" as const,
        },
        {},
      ],
      [
        "flow-scoped sandbox",
        {
          command: `${hugePadding}printf 'sb-flow'\n`,
          workspace_access: "read_only" as const,
        },
        { flowWorkspaceRoot: workspace },
      ],
    ] as const) {
      const res = await sandboxTool.execute(args, { ...ctx, ...extraCtx });
      assert.equal(res.isError, false, `${label}: ${String(res.content)}`);
      assert.match(String(res.content), /sb-(rw|ro|flow)/, label);
      assert.deepEqual(
        readdirSync(tempDir).filter((name) => name.startsWith("exec-script-")),
        [],
        `${label} should clean up exec-script-*`,
      );
    }
  }
});
