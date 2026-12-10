import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionStore } from "../src/session/session.ts";

test("turn_closed persists optional reason and truncated error and reloads cleanly", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-turn-closed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const model = { id: "test-model", baseUrl: "https://example.test/v1" };
  const session = SessionStore.create({
    sessionsDir: dir,
    modelId: model.id,
    connectedDirs: [dir],
    permission: "read-write",
  });
  try {
    const turn = session.beginModelTurn(model, 1);
    session.closeModelTurn(turn.request.id, {
      reason: "cancelled",
      error: "Aborted by user",
    });

    const lines = readFileSync(session.filePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const closed = lines.find((record) => record.type === "turn_closed");
    assert.ok(closed);
    assert.equal(closed.id, turn.request.id);
    assert.equal(closed.reason, "cancelled");
    assert.equal(closed.error, "Aborted by user");
  } finally {
    session.close();
  }

  const reopened = SessionStore.open(session.filePath, { sessionsDir: dir });
  try {
    assert.equal(reopened.getRecoverableTurn(model), undefined);
  } finally {
    reopened.close();
  }
});
