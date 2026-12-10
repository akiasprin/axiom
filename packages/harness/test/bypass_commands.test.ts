import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry } from "@axiom/core";
import { WorkspaceChanges } from "../src/changes/workspace_changes.ts";
import { CommandJobs } from "../src/tools/command/command_jobs.ts";
import {
  createExecCommandTool,
  resolveExecCommandAccess,
} from "../src/tools/command/exec_command.ts";
import { registerUniversalTools } from "../src/tools/index.ts";

const permission = "bypass-permissions";
function fixture(t: test.TestContext) {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-bypass-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const tempDir = path.join(root, "scratch");
  const outside = path.join(root, "outside");
  for (const dir of [workspace, tempDir, outside]) mkdirSync(dir);
  return {
    root,
    workspace,
    outside,
    ctx: { connectedDirs: [workspace], tempDir, turn: 1 },
  };
}

for (const virtualized of [false, true]) {
  const backend = virtualized ? "virtualized" : "host";
  test(`bypass runs directly on ${backend} and accounts for legacy read-only commands as writes`, async (t) => {
    const { root, outside, ctx } = fixture(t);
    for (const key of ["AXIOM_API_KEY", "OPENAI_API_KEY"]) {
      const previous = process.env[key];
      process.env[key] = "fixture";
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    const registry = registerUniversalTools(new ToolRegistry(), {
      permission,
      virtualized,
      artifactInputPaths: [outside],
    });
    const shell = registry
      .getDefinitions()
      .find((tool) => tool.name === "exec_command");
    assert.ok(shell);
    assert.match(
      shell.description,
      virtualized ? /VM or container/ : /execution host/,
    );
    const legacy = {
      workspace_access: "read_only",
      allow_stale_reads: true,
      sandbox_permissions: "require_escalated",
      justification: null,
    };
    const properties = shell.parameters.properties;
    assert.ok(properties && typeof properties === "object");
    for (const key of Object.keys(legacy))
      assert.ok(!Object.hasOwn(properties, key));
    const command =
      'printf "%s" "$TMPDIR" > ../outside/output && test "$AXIOM_ARTIFACT_INPUT_1" = "$(cd ../outside && pwd)" && test -z "$AXIOM_API_KEY$OPENAI_API_KEY"';
    const purpose = "Check inherited environment";
    const raw = { command, purpose, ...legacy };
    assert.deepEqual(resolveExecCommandAccess(raw, permission), {
      readOnly: false,
      allowStaleReads: false,
    });
    let guarded;
    registry.setBeforeExecute((_name, args) => {
      guarded = args;
      return undefined;
    });
    const { result } = await registry.execute(
      "exec_command",
      JSON.stringify(raw),
      {
        ...ctx,
        requestApproval: async () => assert.fail("unexpected host approval"),
      },
    );
    assert.deepEqual(guarded, { command, purpose });
    assert.equal(result.meta?.exitCode, 0, String(result.content));
    assert.equal(result.meta?.commandPermission, permission);
    assert.ok(
      String(result.content).includes(
        `exec_command (bypass-permissions, ${backend})`,
      ),
    );
    assert.doesNotMatch(
      String(result.content),
      /read-only|stale reads|approval/,
    );
    assert.equal(
      readFileSync(path.join(outside, "output"), "utf8"),
      ctx.tempDir,
    );
    const changes = new WorkspaceChanges({
      sessionFile: path.join(root, "test.jsonl"),
      connectedDirs: () => ctx.connectedDirs,
    });
    assert.equal(await changes.record("exec_command", raw, result), true);
    const failed = await registry.execute(
      "exec_command",
      JSON.stringify({ command: "false | true" }),
      ctx,
    );
    assert.equal(failed.result.meta?.exitCode, 1);
  });
}

test("bypass keeps argument, cwd, cancellation and Worktree checks", async (t) => {
  const { workspace, outside, ctx } = fixture(t);
  const registry = registerUniversalTools(new ToolRegistry(), { permission });
  const command = "touch unexpected";
  let calls = 0;
  registry.setBeforeExecute(() => {
    calls++;
    return undefined;
  });
  for (const invalid of [
    { workspace_access: "invalid" },
    { sandbox_permissions: "invalid" },
    { justification: 42 },
    { allow_stale_reads: true },
    { allow_stale_reads: "no" },
    { extra: true },
  ]) {
    const { result } = await registry.execute(
      "exec_command",
      JSON.stringify({ command, ...invalid }),
      ctx,
    );
    assert.equal(result.isError, true, String(result.content));
  }
  assert.equal(calls, 0);
  const tool = createExecCommandTool(permission);
  symlinkSync(outside, path.join(workspace, "link"));
  for (const result of [
    await tool.execute({ command, cwd: outside }, ctx),
    await tool.execute(
      { command, cwd: "link" },
      { ...ctx, flowWorkspaceRoot: workspace },
    ),
    await tool.execute(
      { command, workspace_access: "read_only" },
      { ...ctx, flowForegroundOnly: true },
    ),
    await tool.execute({ command }, { ...ctx, signal: AbortSignal.abort() }),
  ])
    assert.equal(result.isError, true, String(result.content));
  for (const dir of [workspace, outside])
    assert.equal(existsSync(path.join(dir, "unexpected")), false);
  const run = await tool.execute(
    { command: "pwd" },
    { ...ctx, flowWorkspaceRoot: workspace },
  );
  assert.equal(String(run.content).trimEnd().split("\n").at(-1), workspace);
});

test("bypass managed commands get progress scratch and auto commands can be cancelled after handoff", async (t) => {
  const { workspace, ctx } = fixture(t);
  const jobs = new CommandJobs();
  t.after(() => jobs.stopAll());
  const tool = createExecCommandTool(permission, false, [], jobs);
  for (const mode of ["managed", "auto"] as const) {
    const result = await tool.execute(
      mode === "managed"
        ? {
            mode,
            watch_progress: true,
            workspace_access: "read_only",
            command:
              'printf "%s" "$AXIOM_EXEC_PROGRESS_FILE" > progress-path; printf \'{"state":"ready","condition":"ok"}\' > "$AXIOM_EXEC_PROGRESS_FILE"',
          }
        : {
            mode,
            yield_after_ms: 0,
            command: "sleep 30",
            sandbox_permissions: "require_escalated",
          },
      ctx,
    );
    assert.equal(result.meta?.commandJobStarted, true, String(result.content));
    assert.equal(result.meta?.commandPermission, permission);
    const { jobId } = JSON.parse(String(result.content));
    if (mode === "auto") jobs.cancel(jobId);
    let seq = 0;
    while (true) {
      const waited = await jobs.wait(jobId, seq, 4000, {});
      const { snapshot, nextSeq, reason } = JSON.parse(String(waited.content));
      assert.notEqual(reason, "timeout");
      if (snapshot.result) {
        assert.equal(snapshot.result.meta.aborted, mode === "auto");
        if (mode === "managed") assert.equal(snapshot.result.meta.exitCode, 0);
        break;
      }
      seq = nextSeq;
    }
  }
  const progress = readFileSync(path.join(workspace, "progress-path"), "utf8");
  assert.equal(path.basename(progress), "progress.json");
  assert.equal(path.dirname(path.dirname(progress)), ctx.tempDir);
  assert.equal(existsSync(path.dirname(progress)), false);
});
