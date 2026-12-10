import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { deferred } from "./helpers.ts";
import {
  parseProgressSnapshot,
  progressFilePath,
  readProgressSnapshot,
} from "../src/tools/command/command_progress.ts";
import {
  startCapturedCommand,
  type CommandEvent,
} from "../src/tools/command/command_runner.ts";

const checkpoint = { phase: "test.run_1:/#-a", completed: 0, stallAfterMs: 1 };

function makeScratch(t: TestContext) {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "axiom-progress-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scratch = path.join(root, "job");
  fs.mkdirSync(scratch);
  return { root, scratch, file: progressFilePath(scratch) };
}

test("parses exact progress samples and bounds their fields", () => {
  const upper = {
    phase: "a".repeat(64),
    completed: Number.MAX_SAFE_INTEGER,
    stallAfterMs: Number.MAX_SAFE_INTEGER,
  };
  for (const value of [{ watch: false }, checkpoint, upper]) {
    assert.deepEqual(parseProgressSnapshot(JSON.stringify(value)), value);
  }
  for (const invalid of [
    null,
    [],
    0,
    { watch: true },
    { watch: false, phase: "test" },
    { ...checkpoint, extra: 0 },
    { ...checkpoint, stallAfterMs: undefined },
    ...["", "a".repeat(65), "two words", "newline\n", "café", 3].map(
      (phase) => ({
        ...checkpoint,
        phase,
      }),
    ),
    ...[-1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1].map((completed) => ({
      ...checkpoint,
      completed,
    })),
    ...[-1, 0, 1.5, "1", Number.MAX_SAFE_INTEGER + 1].map((stallAfterMs) => ({
      ...checkpoint,
      stallAfterMs,
    })),
  ]) {
    const json = JSON.stringify(invalid);
    assert.equal(parseProgressSnapshot(json), undefined, json);
  }
  assert.equal(parseProgressSnapshot("{"), undefined);
  assert.equal(
    parseProgressSnapshot(
      '{"phase":"test","completed":1e400,"stallAfterMs":1}',
    ),
    undefined,
  );
});

test("parses ready and blocked with one bounded line of command-supplied detail", () => {
  for (const report of [
    { state: "ready", condition: "Service accepts requests" },
    { state: "blocked", reason: "等待缓存锁" },
    { state: "blocked", reason: "a".repeat(160) },
  ]) {
    assert.deepEqual(parseProgressSnapshot(JSON.stringify(report)), report);
  }
  assert.deepEqual(
    parseProgressSnapshot('{"state":"ready","condition":"  healthy  "}'),
    { state: "ready", condition: "healthy" },
  );
  for (const invalid of [
    { state: "ready" },
    { state: "ready", reason: "unavailable" },
    { state: "blocked", condition: "healthy" },
    { state: "blocked", reason: "locked", ...checkpoint },
    { state: "ready", condition: "healthy", watch: false },
    { state: "needs_input", reason: "pick an option" },
    ...[
      true,
      0,
      "",
      "   ",
      "a".repeat(161),
      "carriage\rreturn",
      "\u001b[31m",
      "line\u2028break",
    ].map((reason) => ({ state: "blocked", reason })),
  ]) {
    const json = JSON.stringify(invalid);
    assert.equal(parseProgressSnapshot(json), undefined, json);
  }
});

test("reads only a bounded regular file at the exact scratch path", async (t) => {
  const { root, scratch, file } = makeScratch(t);
  const sample = JSON.stringify(checkpoint);
  assert.equal(await readProgressSnapshot(scratch), undefined);
  fs.writeFileSync(file, sample.padEnd(1024));
  assert.deepEqual(await readProgressSnapshot(scratch), checkpoint);
  fs.writeFileSync(file, sample.padEnd(1025));
  assert.equal(await readProgressSnapshot(scratch), undefined, "oversized");
  fs.writeFileSync(file, "{incomplete");
  assert.equal(await readProgressSnapshot(scratch), undefined, "malformed");
  fs.unlinkSync(file);

  const inside = path.join(scratch, "inside.json");
  const outside = path.join(root, "outside.json");
  fs.writeFileSync(inside, sample);
  fs.writeFileSync(outside, sample);
  for (const target of [inside, outside, path.join(root, "missing")]) {
    fs.symlinkSync(target, file);
    assert.equal(await readProgressSnapshot(scratch), undefined, target);
    fs.unlinkSync(file);
  }
  fs.linkSync(outside, file);
  assert.equal(await readProgressSnapshot(scratch), undefined, "hard link");
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.equal(await readProgressSnapshot(scratch), undefined, "directory");
  fs.rmdirSync(file);
  assert.equal(spawnSync("mkfifo", [file]).status, 0);
  assert.equal(await readProgressSnapshot(scratch), undefined, "FIFO");
  fs.unlinkSync(file);

  fs.renameSync(inside, file);
  const alias = path.join(root, "alias");
  fs.symlinkSync(scratch, alias);
  assert.equal(
    await readProgressSnapshot(alias),
    undefined,
    "noncanonical scratch",
  );
  assert.deepEqual(await readProgressSnapshot(scratch), checkpoint);
});

test(
  "a progress read retries an unstable descriptor path",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { scratch, file } = makeScratch(t);
    fs.writeFileSync(file, JSON.stringify(checkpoint));
    const readlink = fs.promises.readlink;
    let mismatches = 0;
    const mock = t.mock.method(
      fs.promises,
      "readlink",
      async (...args: Parameters<typeof readlink>) => {
        if (String(args[0]).startsWith("/proc/self/fd/") && mismatches++ === 0)
          return `${file} (deleted)`;
        return readlink(...args);
      },
    );
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await readProgressSnapshot(scratch), checkpoint);
      assert.ok(mismatches > 1);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

for (const stop of ["exit", "cancel", "deadline"] as const) {
  test(
    `progress polling stops on ${stop} and drains before scratch cleanup`,
    { timeout: 6_000 },
    async (t) => {
      const { scratch, file } = makeScratch(t);
      fs.writeFileSync(file, JSON.stringify(checkpoint));
      const pending = deferred();
      const release = deferred();
      const originalOpen = fs.promises.open;
      const open = t.mock.method(
        fs.promises,
        "open",
        async (...args: Parameters<typeof originalOpen>) => {
          const handle = await originalOpen(...args);
          if (args[0] === file) {
            pending.resolve();
            await release.promise;
          }
          return handle;
        },
      );
      syncBuiltinESMExports();
      const controller = new AbortController();
      const events: CommandEvent[] = [];
      const exited = deferred();
      const exitFile = path.join(scratch, "exit");
      let cleanups = 0;
      const handle = startCapturedCommand({
        executable: "/bin/bash",
        args: [
          "-c",
          'while [ ! -f "$1" ]; do sleep 0.02; done',
          "bash",
          exitFile,
        ],
        cwd: scratch,
        env: process.env,
        timeoutMs: stop === "deadline" ? 1_500 : 5_000,
        maxOutputChars: 1_000,
        label: "poll lifecycle test",
        progressScratch: scratch,
        signal: controller.signal,
        onEvent: (event) => {
          events.push(event);
          if (event.type === "exited") exited.resolve();
        },
        cleanup: async () => {
          cleanups++;
          await fs.promises.rm(scratch, { recursive: true, force: true });
        },
      });
      try {
        assert.equal(await handle.started, true);
        await Promise.race([pending.promise, exited.promise]);
        assert.equal(open.mock.callCount(), 1, "a read is pending");
        if (stop === "exit") fs.writeFileSync(exitFile, "");
        if (stop === "cancel") controller.abort();
        await exited.promise;
        await delay(50);
        assert.equal(cleanups, 0);
        assert.ok(fs.existsSync(scratch));
        assert.equal(open.mock.callCount(), 1, "polls never overlap");
        release.resolve();
        const result = await handle.completion;
        assert.equal(cleanups, 1);
        assert.equal(fs.existsSync(scratch), false);
        assert.equal(result.meta?.aborted, stop === "cancel");
        assert.equal(result.meta?.timedOut, stop === "deadline");
        assert.equal(
          events.some((event) => event.type === "progress_snapshot"),
          false,
        );
      } finally {
        release.resolve();
        controller.abort();
        await handle.completion;
        open.mock.restore();
        syncBuiltinESMExports();
      }
    },
  );
}
