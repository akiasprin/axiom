import assert from "node:assert/strict";
import test from "node:test";
import type { SessionStore } from "@axiom/harness";
import { formatWorktreeStatusLine } from "../src/app/main_worktree.ts";

test("worktree status marks an unavailable merge preview as unknown", () => {
  const active = {
    id: "01234567-89ab-cdef-0123-456789abcdef",
    definition: "worktree",
    state: "work",
    revision: 1,
    data: { branch: "refs/heads/feature", checkout: "/tmp/feature" },
  };
  const session = {
    getFlowJournal: () => ({ list: () => [active] }),
    getWorktreeDir: () => undefined,
  } as unknown as SessionStore;
  const coordination: NonNullable<
    Parameters<typeof formatWorktreeStatusLine>[2]
  > = {
    role: "worktree",
    pathOverlaps: 0,
    pendingReadyForMain: 0,
    pendingTotal: 0,
    subscribedCount: 0,
    declinedCount: 0,
    subscriptions: [],
    declined: [],
    previewError:
      "Merge preview failed. Conflict status is unknown. Upgrade Git.",
  };
  const status = formatWorktreeStatusLine(session, true, coordination);
  assert.match(status, /merge preview unknown/);
  assert.doesNotMatch(status, /conflict \(0\)/);
});
