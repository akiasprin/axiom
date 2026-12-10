import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { SessionRecord } from "../src/session/session_records.ts";
import { createHash } from "node:crypto";
import type { ResponseItem } from "@axiom/core";
import { SessionStore } from "../src/session/session.ts";
import { createSourceHasher } from "../src/session/session_helpers.ts";

function fixture(t: test.TestContext) {
  const previous = process.env.AXIOM_SESSION_WRITER_LOCK;
  delete process.env.AXIOM_SESSION_WRITER_LOCK;
  t.after(() =>
    previous === undefined
      ? delete process.env.AXIOM_SESSION_WRITER_LOCK
      : (process.env.AXIOM_SESSION_WRITER_LOCK = previous),
  );
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-journal-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = SessionStore.create({
    connectedDirs: [dir],
    sessionsDir: dir,
    modelId: "test",
    permission: "read-write",
    writer: true,
  });
  t.after(() => {
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  return { dir, session };
}

test("checkpoint hashing is incremental and preserves the existing journal projection", () => {
  const items: ResponseItem[] = [
    { role: "user", content: "你好😀" },
    { role: "user", content: "Result" },
  ];
  const hash = createSourceHasher();
  const sourceHash = (part: readonly ResponseItem[]) =>
    createHash("sha256").update(JSON.stringify(part)).digest("hex");
  for (let n = 1; n <= items.length; n++)
    assert.equal(hash(items, n), sourceHash(items.slice(0, n)));
  hash([{ role: "user", content: "Another" }], 1);
  assert.equal(hash(items, 2), sourceHash(items));
});

test("streamed journal parsing repairs only a final truncated record and lists inconsistent sessions", async (t) => {
  const { dir, session } = fixture(t);
  const text = "中文😀".repeat(60_000); // Deliberately crosses the 256 KiB stream boundary.
  session.appendItems([{ role: "user", content: text }], "user_prompt");
  const size = statSync(session.filePath).size;
  assert.ok(size > 256 * 1024);
  session.close();
  appendFileSync(session.filePath, '{"type":"turn_request"');
  const before = readFileSync(session.filePath);
  const readonly = SessionStore.open(session.filePath, {
    sessionsDir: dir,
    writer: false,
  });
  assert.equal(readonly.getUserPrompts()[0], text);
  readonly.close();
  assert.ok(
    readFileSync(session.filePath).equals(before),
    "read-only opening must not repair the journal",
  );
  const summary = SessionStore.list(dir)[0];
  assert.equal(summary?.id, session.header.id);
  assert.equal(summary?.recoveryError, undefined);
  const reopened = SessionStore.open(session.filePath, {
    sessionsDir: dir,
    writer: true,
  });
  assert.equal(reopened.getUserPrompts()[0], text);
  assert.equal(
    readFileSync(session.filePath, "utf8").endsWith('{"type":"turn_request"'),
    false,
  );
  const records = readFileSync(session.filePath, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as SessionRecord);
  assert.equal(records.at(-1)?.type, "item");
  reopened.close();
  t.after(() =>
    rmSync(reopened.header.tempDir, { recursive: true, force: true }),
  );

  appendFileSync(
    session.filePath,
    JSON.stringify({
      type: "turn_request",
      id: "one",
      ts: new Date().toISOString(),
      turn: 1,
      modelId: "test",
      input: [{ role: "user", content: "first" }],
    }) + "\n",
  );
  appendFileSync(
    session.filePath,
    JSON.stringify({
      type: "turn_response",
      id: "two",
      ts: new Date().toISOString(),
      response: { output: [] },
    }) + "\n",
  );
  const original = readFileSync(session.filePath);
  const broken = SessionStore.list(dir)[0];
  assert.match(broken?.recoveryError ?? "", /Inconsistent turn/);
  assert.match(broken?.title ?? "", /Needs recovery/);
  assert.throws(
    () =>
      SessionStore.open(session.filePath, { sessionsDir: dir, writer: false }),
    /Cannot replay.*journal is unchanged/s,
  );
  assert.ok(readFileSync(session.filePath).equals(original));
});

test("a wall-clock step cannot orphan a live writer's PID lock", (t) => {
  const { dir, session } = fixture(t);
  const actual = Date.now;
  t.mock.method(Date, "now", () => actual() + 120_000);
  assert.throws(
    () =>
      SessionStore.open(session.filePath, { sessionsDir: dir, writer: true }),
    /SESSION_LOCKED/,
  );
});

test(
  "only one contender can reclaim a stale PID lock",
  { timeout: 20_000 },
  async (t) => {
    const { dir, session } = fixture(t);
    session.close();
    const previous = process.env.AXIOM_SESSION_WRITER_LOCK;
    delete process.env.AXIOM_SESSION_WRITER_LOCK;
    t.after(() =>
      previous === undefined
        ? delete process.env.AXIOM_SESSION_WRITER_LOCK
        : (process.env.AXIOM_SESSION_WRITER_LOCK = previous),
    );
    for (let trial = 0; trial < 6; trial++) {
      const file = session.filePath;
      const lock = `${file}.lock`;
      writeFileSync(
        lock,
        JSON.stringify({ pid: 2 ** 22 + 1, host: os.hostname(), boot: 1 }),
      );
      const script = `
      import { acquireWriterLock } from ${JSON.stringify(new URL("../src/session/writer_lock.ts", import.meta.url).href)};
      setTimeout(() => {
        try {
          const release = acquireWriterLock(process.argv[1], process.argv[1]);
          console.log("acquired");
          setTimeout(() => { release(); process.exit(0); }, 150);
        } catch (error) { console.log("locked"); process.exit(0); }
      }, 100);
    `;
      const children = [0, 1].map(() =>
        spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            script,
            file,
          ],
          { stdio: ["ignore", "pipe", "inherit"], signal: t.signal },
        ),
      );
      const output = await Promise.all(
        children.map(async (child) => {
          let text = "";
          child.stdout.on("data", (chunk) => (text += chunk));
          const [code] = await once(child, "close");
          assert.equal(code, 0);
          return text;
        }),
      );
      assert.deepEqual(output.map((text) => text.trim()).sort(), [
        "acquired",
        "locked",
      ]);
    }
    assert.equal(existsSync(`${session.filePath}.lock`), false);
  },
);
