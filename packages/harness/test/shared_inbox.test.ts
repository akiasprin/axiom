import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { broadcastDefaults } from "@axiom/settings";
import { SharedInbox } from "../src/broadcast/shared_inbox.ts";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function inboxFixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-inbox-retention-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const messages = path.join(dir, "messages");
  const acks = path.join(dir, "acks");
  mkdirSync(messages, { recursive: true });
  mkdirSync(acks, { recursive: true });
  const group = createHash("sha256").update("group-a").digest("hex");
  return { dir, messages, acks, group };
}

test("SharedInbox defaults to 7-day retention and expires messages + acks once past 7 days", (t) => {
  assert.equal(broadcastDefaults.inboxRetentionMs, SEVEN_DAYS_MS);
  const { messages, acks, group } = inboxFixture(t);

  let clock = 1_700_000_000_000;
  const sender = new SharedInbox({
    group,
    conversationId: "sender",
    messages,
    acks,
    now: () => clock,
  });
  const receiverA = new SharedInbox({
    group,
    conversationId: "recv-a",
    messages,
    acks,
    now: () => clock,
  });
  const receiverB = new SharedInbox({
    group,
    conversationId: "recv-b",
    messages,
    acks,
    now: () => clock,
  });

  const sent = sender.send(
    {
      messageId: "msg-1",
      audience: ["recv-a", "recv-b"],
      text: "Release build ready",
    },
    () => ["recv-a", "recv-b"],
  );
  assert.equal(sent.reused, false);
  assert.equal(readdirSync(messages).length, 1);

  // Acknowledge on recv-a while unexpired; recv-b still sees it at 7d - 1ms.
  const entryA = receiverA.list()[0]!;
  assert.equal(receiverA.acknowledge(entryA.deliveryId), true);
  assert.equal(readdirSync(acks).length, 1);

  clock += SEVEN_DAYS_MS - 1;
  assert.equal(receiverB.list().length, 1);
  assert.ok(receiverB.fromHint(sent.key, "sender"));

  // At exactly 7 days, reading/listing expires the message and cleans up both message & ack files.
  clock += 1;
  assert.equal(receiverB.list().length, 0);
  assert.equal(receiverB.fromHint(sent.key, "sender"), undefined);
  assert.equal(readdirSync(messages).length, 0);
  assert.equal(readdirSync(acks).length, 0);

  // After expiration, the same messageId can be cleanly sent again.
  const resent = sender.send(
    {
      messageId: "msg-1",
      audience: ["recv-b"],
      text: "Fresh message after 7 days",
    },
    () => ["recv-b"],
  );
  assert.equal(resent.reused, false);
  assert.equal(receiverB.list().length, 1);
  assert.equal(receiverB.list()[0]?.text, "Fresh message after 7 days");
});

test("SharedInbox expires worktree_coord messages and prunes orphan acks, stale tmp files, and old cross-group files", (t) => {
  const { messages, acks, group } = inboxFixture(t);
  let clock = 1_700_000_000_000;

  const worker = new SharedInbox({
    group,
    conversationId: "worker-1",
    messages,
    acks,
    now: () => clock,
  });
  const main = new SharedInbox({
    group,
    conversationId: "main-1",
    messages,
    acks,
    now: () => clock,
  });

  const coordSent = worker.send(
    {
      messageId: "ready-1",
      audience: ["main-1"],
      text: "Feature ready",
      topic: broadcastDefaults.worktreeCoordTopic,
      payload: {
        kind: "ready_for_main",
        commit: "a".repeat(40),
        baseCommit: "b".repeat(40),
        targetRef: "refs/heads/main",
        summary: "Feature ready",
        changedPaths: ["src/index.ts"],
      },
    },
    () => ["main-1"],
  );
  assert.equal(main.listCoord().length, 1);
  assert.ok(main.fromCoordHint(coordSent.key, "worker-1"));

  // Create an orphan ack (no parent message), a fresh tmp, a stale tmp, and an expired other-group file.
  const otherGroup = createHash("sha256").update("group-b").digest("hex");
  const fakeKey = "c".repeat(64);
  const orphanAck = path.join(
    acks,
    `${group}.${fakeKey}.${"d".repeat(24)}.ack`,
  );
  const staleTmp = path.join(messages, `${group}.${fakeKey}.json.deadbeef.tmp`);
  const freshTmp = path.join(messages, `${group}.${fakeKey}.json.12345678.tmp`);
  const oldOtherMsg = path.join(messages, `${otherGroup}.${fakeKey}.json`);
  const freshOtherMsg = path.join(
    messages,
    `${otherGroup}.${"e".repeat(64)}.json`,
  );

  writeFileSync(orphanAck, "");
  writeFileSync(staleTmp, "{}");
  writeFileSync(freshTmp, "{}");
  writeFileSync(oldOtherMsg, "{}");
  writeFileSync(freshOtherMsg, "{}");

  const eightDaysAgo = new Date(Date.now() - SEVEN_DAYS_MS - 86_400_000);
  utimesSync(staleTmp, eightDaysAgo, eightDaysAgo);
  utimesSync(oldOtherMsg, eightDaysAgo, eightDaysAgo);

  // Advance virtual clock by 7 days so the worktree_coord message expires too.
  clock += SEVEN_DAYS_MS;
  const removed = main.pruneExpired();
  assert.ok(removed >= 4, `expected at least 4 pruned files, got ${removed}`);

  assert.equal(main.listCoord().length, 0);
  assert.equal(main.fromCoordHint(coordSent.key, "worker-1"), undefined);
  assert.deepEqual(readdirSync(acks), []);
  assert.deepEqual(
    readdirSync(messages).sort(),
    [path.basename(freshTmp), path.basename(freshOtherMsg)].sort(),
  );
});
