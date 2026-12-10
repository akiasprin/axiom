import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ToolRegistry } from "@axiom/core";
import { CommandJobs } from "../src/tools/command/command_jobs.ts";
import {
  createExecCommandTool,
  supportsSandboxedCommands,
} from "../src/tools/command/exec_command.ts";

function fixture(t: TestContext) {
  const parent = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "axiom-flow-command-")),
  );
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const checkout = path.join(parent, "checkout");
  const outside = path.join(parent, "checkout-private");
  const scratch = path.join(parent, "scratch");
  for (const directory of [checkout, outside, scratch]) mkdirSync(directory);
  symlinkSync(outside, path.join(checkout, "escape"), "dir");
  const checkoutAlias = path.join(parent, "alias");
  symlinkSync(checkout, checkoutAlias, "dir");
  writeFileSync(path.join(outside, "HEAD"), "trusted\n");
  writeFileSync(path.join(checkout, ".git"), `gitdir: ${outside}\n`);
  return {
    checkout,
    outside,
    checkoutAlias,
    ctx: {
      connectedDirs: [checkout],
      flowWorkspaceRoot: checkout,
      tempDir: scratch,
      turn: 1,
      requestApproval: async () =>
        assert.fail("Flow commands cannot request host execution"),
    },
  };
}

const foregroundOnlyJobs = {
  launch: async () => assert.fail("Unexpected background command launch"),
} as unknown as CommandJobs;

for (const virtualized of [false, true]) {
  const backend = virtualized ? "virtualized" : "native";
  test(`${backend} Flow commands enforce escalation gates and reject cwd escapes`, async (t) => {
    const { checkout, outside, checkoutAlias, ctx } = fixture(t);
    const tool = createExecCommandTool(
      "read-write",
      virtualized,
      [],
      foregroundOnlyJobs,
    );
    const command = "printf changed > command-started";
    const registry = new ToolRegistry().register(tool);
    const { result: spoofed } = await registry.execute(
      tool.name,
      JSON.stringify({ command, flowWorkspaceRoot: outside }),
      ctx,
    );
    assert.equal(spoofed.isError, true);
    assert.match(String(spoofed.content), /flowWorkspaceRoot/);

    const blockedOutsideWork = await tool.execute(
      { command, sandbox_permissions: "require_escalated" },
      { ...ctx, flowWorkspaceRoot: undefined, flowForegroundOnly: true },
    );
    assert.equal(blockedOutsideWork.isError, true);
    assert.match(String(blockedOutsideWork.content), /HOST_EXEC_DISABLED/);
    if (!virtualized) {
      const missingReason = await tool.execute(
        { command, sandbox_permissions: "require_escalated" },
        ctx,
      );
      assert.equal(missingReason.isError, true);
      assert.match(
        String(missingReason.content),
        /HOST_EXEC_JUSTIFICATION_REQUIRED/,
      );
      const denied = await tool.execute(
        {
          command,
          sandbox_permissions: "require_escalated",
          justification: "Need network access for test fixture",
        },
        { ...ctx, requestApproval: async () => false },
      );
      assert.equal(denied.isError, true);
      assert.match(String(denied.content), /HOST_EXEC_DENIED/);
    }
    for (const cwd of [outside, "escape", ctx.tempDir]) {
      const blocked = await tool.execute({ command, cwd }, ctx);
      assert.equal(blocked.isError, true);
      assert.match(
        String(blocked.content),
        /cwd must be inside the Worktree Flow checkout/,
      );
    }
    const extraRoot = await tool.execute(
      { command },
      { ...ctx, connectedDirs: [checkout, outside] },
    );
    assert.equal(extraRoot.isError, true);
    assert.match(
      String(extraRoot.content),
      /connected directory must be exactly/,
    );
    const aliasedRoot = await tool.execute(
      { command },
      {
        ...ctx,
        connectedDirs: [checkoutAlias],
        flowWorkspaceRoot: checkoutAlias,
      },
    );
    assert.equal(aliasedRoot.isError, true);
    assert.match(
      String(aliasedRoot.content),
      /checkout must be a canonical directory/,
    );
    assert.equal(existsSync(path.join(checkout, "command-started")), false);
    assert.equal(existsSync(path.join(outside, "command-started")), false);
  });
}

test("Flow background modes follow root session defaults during Work", async (t) => {
  const { ctx } = fixture(t);
  const launches: { mode: string; yieldMs: number }[] = [];
  const jobs: Pick<CommandJobs, "launch"> = {
    async launch({ mode, yieldMs }) {
      launches.push({ mode, yieldMs });
      return { content: "job started" };
    },
  };
  const tool = createExecCommandTool(
    "read-write",
    true,
    [],
    jobs as CommandJobs,
  );
  const pending = {
    ...ctx,
    flowWorkspaceRoot: undefined,
    flowForegroundOnly: true,
  };
  for (const command of [
    { command: "printf scoped" },
    { command: "printf scoped", workspace_access: "read_only" as const },
  ]) {
    for (const mode of [undefined, "auto", "managed"] as const) {
      const args = {
        ...command,
        ...(mode ? { mode } : {}),
        yield_after_ms: 20,
      };
      const launched = await tool.execute(args, ctx);
      assert.equal(launched.content, "job started");
      if (mode) {
        const blocked = await tool.execute(args, pending);
        assert.equal(blocked.isError, true);
        assert.match(
          String(blocked.content),
          /foreground inspection outside the Work stage/,
        );
      }
    }
  }
  await tool.execute(
    { command: "printf inspection", workspace_access: "read_only" },
    pending,
  );
  const workModes = [
    { mode: "auto", yieldMs: 20 },
    { mode: "auto", yieldMs: 20 },
    { mode: "managed", yieldMs: 0 },
  ];
  assert.deepEqual(launches, [...workModes, ...workModes]);
});

test("native foreground Flow commands use checkout and per-command scratch", async (t) => {
  const { checkout, outside, ctx } = fixture(t);
  const tool = createExecCommandTool(
    "read-write",
    false,
    [],
    foregroundOnlyJobs,
  );
  const docs = path.join(path.dirname(checkout), "session.docs");
  const note = path.join(docs, "note");
  const result = await tool.execute(
    {
      command: `printf scoped > result && printf scratch > "$TMPDIR/probe" && cat "$TMPDIR/probe" && ! (printf changed > escape/HEAD) && printf saved > ${JSON.stringify(note)}`,
      mode: "foreground",
    },
    { ...ctx, sessionArtifactDirs: [docs] },
  );
  if (!supportsSandboxedCommands()) {
    assert.equal(result.isError, true);
    assert.match(
      String(result.content),
      /sandboxed command execution is unavailable/,
    );
    assert.equal(existsSync(path.join(checkout, "result")), false);
    return t.skip("Native sandbox execution is unavailable");
  }
  assert.equal(result.isError, false, String(result.content));
  assert.match(String(result.content), /scratch/);
  assert.equal(readFileSync(path.join(checkout, "result"), "utf8"), "scoped");
  assert.equal(readFileSync(note, "utf8"), "saved");
  assert.equal(readFileSync(path.join(outside, "HEAD"), "utf8"), "trusted\n");
  assert.equal(existsSync(path.join(ctx.tempDir, "probe")), false);
});

test("virtualized Flow commands use the direct backend with the checkout as cwd", async (t) => {
  const { checkout, outside, ctx } = fixture(t);
  const jobs = new CommandJobs();
  t.after(() => jobs.dispose());
  const tool = createExecCommandTool("read-write", true, [], jobs);
  const result = await tool.execute(
    {
      command:
        'printf worktree > result && printf scratch > "$TMPDIR/probe" && cat escape/HEAD',
    },
    ctx,
  );
  assert.equal(result.isError, false, String(result.content));
  assert.match(
    String(result.content),
    /\[exec_command \(session read-write; environment read-write\)/,
  );
  assert.match(String(result.content), /\btrusted$/m);
  assert.equal(readFileSync(path.join(checkout, "result"), "utf8"), "worktree");
  assert.equal(
    readFileSync(path.join(ctx.tempDir, "probe"), "utf8"),
    "scratch",
  );
  assert.equal(existsSync(path.join(outside, "result")), false);
});

test("default auto hands off a running writable Flow command in the checkout", async (t) => {
  const { checkout, ctx } = fixture(t);
  const jobs = new CommandJobs();
  t.after(() => jobs.dispose());
  const tool = createExecCommandTool("read-write", true, [], jobs);
  const result = await tool.execute(
    {
      command:
        "while [ ! -f release ]; do sleep 0.01; done; printf background > result",
      timeout_ms: 5_000,
      yield_after_ms: 0,
    },
    ctx,
  );
  assert.equal(result.meta?.commandJobStarted, true, String(result.content));
  assert.equal(jobs.activeCount, 1);
  const { jobId, snapshot } = JSON.parse(String(result.content));
  writeFileSync(path.join(checkout, "release"), "");
  const finished = await jobs.wait(jobId, snapshot.seq, 5_000, {});
  const outcome = JSON.parse(String(finished.content)).snapshot;
  assert.equal(outcome.state, "finished", String(finished.content));
  assert.equal(outcome.result.meta.exitCode, 0);
  assert.equal(jobs.activeCount, 0);
  assert.equal(
    readFileSync(path.join(checkout, "result"), "utf8"),
    "background",
  );
});

test("explicit read-only virtualized Flow commands keep the read-only backend", async (t) => {
  const { checkout, ctx } = fixture(t);
  const tool = createExecCommandTool("read-write", true);
  const result = await tool.execute(
    {
      command: "printf changed > result",
      workspace_access: "read_only",
    },
    ctx,
  );
  assert.equal(result.isError, true, String(result.content));
  assert.match(
    String(result.content),
    /READ_ONLY_SANDBOX_UNAVAILABLE|\[exec_command \(session read-write; workspace read-only[^)]*\)/,
  );
  assert.equal(existsSync(path.join(checkout, "result")), false);
});

test("native Flow commands allow user-approved escalated host execution inside checkout", async (t) => {
  const { checkout, outside, ctx } = fixture(t);
  const tool = createExecCommandTool(
    "read-write",
    false,
    [],
    foregroundOnlyJobs,
  );
  const approvals: { command: string; cwd?: string }[] = [];
  const result = await tool.execute(
    {
      command: "printf escalated > host-result",
      sandbox_permissions: "require_escalated",
      justification: "Install dependencies requiring network access",
    },
    {
      ...ctx,
      requestApproval: async (request) => {
        if (request.kind === "host_command") {
          approvals.push({ command: request.command, cwd: request.cwd });
          return true;
        }
        return false;
      },
    },
  );
  assert.equal(result.isError, false, String(result.content));
  assert.match(String(result.content), /\[exec_command \(host\)/);
  assert.deepEqual(approvals, [
    { command: "printf escalated > host-result", cwd: checkout },
  ]);
  assert.equal(
    readFileSync(path.join(checkout, "host-result"), "utf8"),
    "escalated",
  );
  assert.equal(existsSync(path.join(outside, "host-result")), false);
});
