import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  preferencesPath,
  readUserPreferences,
  saveUserPreferences,
  SessionStore,
  syncPreferredModelToDir,
} from "../src/index.ts";

test("user preferences persist lastModelId, stay hidden from SessionStore.list, and sync newest timestamps", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-prefs-"));
  const localDir = path.join(root, "local");
  const dockerDir = path.join(root, "docker");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.deepEqual(readUserPreferences(localDir), {});

  saveUserPreferences(
    { lastModelId: "org/zeta", updatedAt: "2026-12-16T10:00:00.000Z" },
    localDir,
  );
  assert.equal(readUserPreferences(localDir).lastModelId, "org/zeta");
  assert.deepEqual(SessionStore.list(localDir), []);

  // Invalid model IDs are ignored without clobbering existing preferences.
  saveUserPreferences({ lastModelId: "bad model id" }, localDir);
  assert.equal(readUserPreferences(localDir).lastModelId, "org/zeta");

  // Sync propagates newer model choice to Docker state dir without overwriting newer targets.
  syncPreferredModelToDir(dockerDir, localDir);
  assert.equal(readUserPreferences(dockerDir).lastModelId, "org/zeta");

  saveUserPreferences(
    { lastModelId: "org/newer", updatedAt: "2026-12-16T12:00:00.000Z" },
    dockerDir,
  );
  syncPreferredModelToDir(dockerDir, localDir);
  assert.equal(readUserPreferences(dockerDir).lastModelId, "org/newer");

  // Corrupt JSON degrades safely to empty preferences.
  writeFileSync(preferencesPath(localDir), "{not json", "utf8");
  assert.deepEqual(readUserPreferences(localDir), {});
});
