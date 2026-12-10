import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ToolRegistry, type ToolResult } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import {
  CommandJobs,
  CommandOutputCache,
  createCommandJobTools,
  createUniversalTools,
} from "../src/tools/index.ts";

function commandTools(jobs?: CommandJobs): ToolRegistry {
  return new ToolRegistry().withTools([
    ...createUniversalTools({ virtualized: true, commandJobs: jobs }),
    ...(jobs ? createCommandJobTools(jobs) : []),
  ]);
}

async function invoke(
  registry: ToolRegistry,
  name: string,
  args: Record<string, unknown>,
  tempDir = process.cwd(),
) {
  const { result } = await registry.execute(name, JSON.stringify(args), {
    turn: 1,
    connectedDirs: [process.cwd()],
    tempDir,
  });
  return result;
}

async function jobFixture(t: TestContext) {
  const jobs = new CommandJobs();
  const tempDir = await mkdtemp(path.join(tmpdir(), "axiom-command-log-"));
  t.after(async () => {
    await jobs.dispose();
    await rm(tempDir, { recursive: true, force: true });
  });
  return { jobs, registry: commandTools(jobs), tempDir };
}

async function waitForJob(registry: ToolRegistry, jobId: string) {
  const result = await invoke(registry, "exec_wait", {
    job_id: jobId,
    after_seq: Number.MAX_SAFE_INTEGER,
  });
  const { snapshot } = JSON.parse(content(result));
  assert.equal(snapshot.state, "finished");
  return snapshot;
}

function content(result: ToolResult): string {
  assert.ok(!result.isError, String(result.content));
  assert.ok(typeof result.content === "string");
  return result.content;
}

async function reassemble(
  registry: ToolRegistry,
  preview: string,
): Promise<string> {
  const match =
    /^\[exec_command[^\n]+\]\n\[Read omitted captured output with exec_read_output and cursor "([^"]+)"\.\]\n([\s\S]*)\n\n\.\.\. \[truncated (\d+) chars\] \.\.\.\n\n([\s\S]*)$/.exec(
      preview,
    );
  assert.ok(match);
  let cursor: string | undefined = match[1];
  const seen = new Set<string>();
  const pages: string[] = [];
  while (cursor) {
    assert.ok(!seen.has(cursor));
    seen.add(cursor);
    const page: { text: string; next_cursor?: string } = JSON.parse(
      content(await invoke(registry, "exec_read_output", { cursor })),
    );
    assert.ok(
      Buffer.byteLength(page.text) <= toolDefaults.commandOutput.pageBytes,
    );
    assert.ok(!page.text.includes("\uFFFD"));
    pages.push(page.text);
    cursor = page.next_cursor;
  }
  assert.ok(pages.length > 1);
  const middle = pages.join("");
  assert.equal(middle.length, Number(match[3]));
  return match[2] + middle + match[4];
}

test("foreground commands page through the exact omitted text, including Unicode", async () => {
  const registry = commandTools();
  const shell = registry
    .getDefinitions()
    .find((tool) => tool.name === "exec_command");
  assert.match(shell!.description!, /snapshot\.outputLog\.path/);
  assert.match(shell!.description!, /command's \$TMPDIR/);
  assert.doesNotMatch(
    shell!.description!,
    /redirect to writable session scratch/,
  );
  assert.match(shell!.description!, /16 MiB/);
  assert.match(shell!.description!, /sed -n '101,160p;160q'/);
  assert.match(shell!.description!, /exec_read_output/);
  const small = await invoke(registry, "exec_command", {
    command: "printf short",
  });
  assert.equal(small.truncated, false);
  assert.doesNotMatch(content(small), /cursor/);

  const result = await invoke(registry, "exec_command", {
    command: "printf 'START|'; printf 'a😀é%.0s' {1..12000}; printf '|END'",
  });
  assert.equal(result.truncated, true);
  assert.equal(
    await reassemble(registry, content(result)),
    `START|${"a😀é".repeat(12_000)}|END`,
  );
});

test("auto commands that finish before handoff keep the foreground preview and discard the log", async (t) => {
  const { registry, tempDir } = await jobFixture(t);
  const line = '{"ok":"yes","tag":"x"}';
  const result = await invoke(
    registry,
    "exec_command",
    {
      command: `printf '${line}\\n%.0s' {1..850}`,
    },
    tempDir,
  );
  assert.equal(result.truncated, false);
  const preview = content(result);
  assert.equal(
    preview.slice(preview.indexOf("\n") + 1),
    `${line}\n`.repeat(850).trimEnd(),
  );
  assert.deepEqual(await readdir(tempDir), []);
});

test("managed jobs save both output streams beyond the capture limit and remove logs on disposal", async (t) => {
  const { jobs, registry, tempDir } = await jobFixture(t);
  const shell = registry
    .getDefinitions()
    .find((tool) => tool.name === "exec_command");
  assert.match(
    shell!.description!,
    /snapshot\.outputLog\.path \(up to 128 MiB\)/,
  );
  assert.equal(shell!.description!.match(/16 MiB/g)?.length, 1);
  const launch = await invoke(
    registry,
    "exec_command",
    {
      mode: "managed",
      command: "printf '%01100000d\\n' 0; printf 'from stderr\\n' >&2",
    },
    tempDir,
  );
  const initial = JSON.parse(content(launch));
  const logPath = initial.snapshot.outputLog.path;
  assert.equal(path.dirname(logPath), tempDir);
  assert.equal((await stat(logPath)).mode & 0o777, 0o600);
  const snapshot = await waitForJob(registry, initial.jobId);
  assert.deepEqual(snapshot.outputLog, {
    path: logPath,
    state: "complete",
    bytesWritten: 1_100_013,
  });
  const log = await readFile(logPath, "utf8");
  assert.match(log, /from stderr\n/);
  assert.equal(log.replace("from stderr\n", ""), `${"0".repeat(1_100_000)}\n`);
  assert.match(content(snapshot.result), /capture omitted/);
  assert.doesNotMatch(content(snapshot.result), /exec_read_output/);
  await jobs.dispose();
  await assert.rejects(stat(logPath), { code: "ENOENT" });
});

test("auto handoff retains output from before and after handing off", async (t) => {
  const { registry, tempDir } = await jobFixture(t);
  const launch = await invoke(
    registry,
    "exec_command",
    {
      mode: "auto",
      yield_after_ms: 100,
      timeout_ms: 5000,
      command: `printf 'before\\n'; while [ ! -f "$TMPDIR/release" ]; do sleep 0.01; done; printf 'after\\n' >&2`,
    },
    tempDir,
  );
  const initial = JSON.parse(content(launch));
  assert.equal(initial.snapshot.outputLog.state, "writing");
  const logPath = initial.snapshot.outputLog.path;
  assert.equal(await readFile(logPath, "utf8"), "before\n");
  await writeFile(path.join(tempDir, "release"), "continue");
  const snapshot = await waitForJob(registry, initial.jobId);
  assert.deepEqual(snapshot.outputLog, {
    path: logPath,
    state: "complete",
    bytesWritten: 13,
  });
  assert.equal(await readFile(logPath, "utf8"), "before\nafter\n");
  const page = await invoke(
    registry,
    "read",
    { files: [{ path: logPath, offset: 2, limit: 1 }] },
    tempDir,
  );
  assert.match(content(page), /lines 2-2 of 3[^\n]*format=raw\]\nafter\n/);
});

test("managed logs report their storage limit and support bounded reads above the file tool limit", async (t) => {
  const { registry, tempDir } = await jobFixture(t);
  const asciiBytes = toolDefaults.commandJobs.maxLogBytes - 2;
  const header = "first\nsecond\n";
  const bodyBytes = asciiBytes - Buffer.byteLength(header);
  const launch = await invoke(
    registry,
    "exec_command",
    {
      mode: "managed",
      command: `printf '${header}'; printf '%0${bodyBytes}d😀' 0`,
    },
    tempDir,
  );
  const { jobId } = JSON.parse(content(launch));
  const snapshot = await waitForJob(registry, jobId);
  assert.equal(snapshot.outputLog.state, "limit_reached");
  assert.equal(snapshot.outputLog.bytesWritten, asciiBytes);
  assert.equal((await stat(snapshot.outputLog.path)).size, asciiBytes);
  assert.match(content(snapshot.result), /exec_read_output/);

  const page = await invoke(
    registry,
    "exec_command",
    {
      mode: "foreground",
      command: `sed -n '2p;2q' "$TMPDIR/${path.basename(snapshot.outputLog.path)}"`,
    },
    tempDir,
  );
  assert.equal(page.truncated, false);
  assert.match(content(page), /\nsecond$/);
});

test("managed command snapshots retain a cursor when the output log cannot be opened", async (t) => {
  const { registry, tempDir } = await jobFixture(t);
  const launch = await invoke(
    registry,
    "exec_command",
    {
      mode: "managed",
      command: "printf 'START|'; printf '\\001%.0s' {1..10000}; printf '|END'",
    },
    path.join(tempDir, "missing"),
  );
  const { jobId } = JSON.parse(content(launch));
  const snapshot = await waitForJob(registry, jobId);
  assert.deepEqual(snapshot.outputLog, {
    state: "unavailable",
    bytesWritten: 0,
  });
  assert.equal(
    await reassemble(registry, content(snapshot.result)),
    `START|${"\x01".repeat(10_000)}|END`,
  );
});

test("the output cursor reports a gap when command capture dropped bytes", async () => {
  const registry = commandTools();
  const preview = content(
    await invoke(registry, "exec_command", {
      command: "printf '%01000012d' 0",
    }),
  );
  assert.match(preview, /capture omitted 12 bytes/);
  const text = await reassemble(registry, preview);
  assert.match(text, /0\n\.\.\. \[capture omitted 12 bytes\] \.\.\.\n0/);
  assert.equal(
    text.replace(/\n\.\.\. \[capture omitted 12 bytes\] \.\.\.\n/, "").length,
    1_000_000,
  );
});

test("disposing a session cache clears its cursors and cancels its expiry timers", async (t) => {
  const cache = new CommandOutputCache();
  const registry = new ToolRegistry().withTools(
    createUniversalTools({
      virtualized: true,
      commandOutputCache: cache,
    }),
  );
  const preview = content(
    await invoke(registry, "exec_command", {
      command: "printf '%025000d' 0",
    }),
  );
  const cursor = /cursor "([^"]+)"/.exec(preview)?.[1];
  assert.ok(cursor);
  assert.equal(
    (await invoke(registry, "exec_read_output", { cursor })).isError,
    undefined,
  );

  const clearTimeout = t.mock.method(globalThis, "clearTimeout");
  cache.dispose();
  assert.equal(clearTimeout.mock.callCount(), 1);
  cache.dispose();
  assert.equal(clearTimeout.mock.callCount(), 1);
  assert.equal(cache.retain("late command output"), undefined);
  const result = await invoke(registry, "exec_read_output", { cursor });
  assert.equal(result.isError, true);
  assert.match(String(result.content), /unavailable/);
});

test("cursors are scoped to their cache, bounded by bytes, and expire", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const cache = new CommandOutputCache();
  const registry = new ToolRegistry().register(cache.tool());
  const first = cache.retain("first")!;
  const other = new ToolRegistry().register(new CommandOutputCache().tool());
  assert.match(
    String(
      (await invoke(other, "exec_read_output", { cursor: first })).content,
    ),
    /unavailable/,
  );
  for (let i = 0; i < 4; i++) cache.retain("a".repeat(1_000_000));
  assert.match(
    String(
      (await invoke(registry, "exec_read_output", { cursor: first })).content,
    ),
    /unavailable/,
  );
  const last = cache.retain("last")!;
  assert.equal(
    JSON.parse(
      content(await invoke(registry, "exec_read_output", { cursor: last })),
    ).text,
    "last",
  );
  t.mock.timers.tick(toolDefaults.commandOutput.retentionMs);
  assert.match(
    String(
      (await invoke(registry, "exec_read_output", { cursor: last })).content,
    ),
    /expired/,
  );
});
