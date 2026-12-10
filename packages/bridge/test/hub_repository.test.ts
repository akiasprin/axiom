import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { dockerDefaults, dockerWorkspaceAlias } from "@axiom/settings";
import {
  hostRepository,
  liveSnapshot,
  summarizeLiveSession,
  summarizeSavedSession,
  type HostConnection,
  type SavedSession,
} from "../src/hub_helpers.ts";
import {
  BRIDGE_PROTOCOL_VERSION,
  type BridgeSessionRecord,
  type BridgeSnapshot,
} from "../src/protocol.ts";

function hostRepo(t: TestContext): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "axiom-repo-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "axiom");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  return repo;
}

const guestDir = (hostDir: string) =>
  path.posix.join(
    dockerDefaults.guestWorkspaceRoot,
    dockerWorkspaceAlias(hostDir),
  );

test("Docker guest repository paths map to their host repository", (t) => {
  const repo = hostRepo(t);
  const other = path.join(path.dirname(repo), "other");
  const resolve = (dir: string) =>
    dir === guestDir(other) ? other : undefined;
  assert.equal(hostRepository("docker", repo, guestDir(repo)), repo);
  assert.equal(
    hostRepository("docker", repo, `${guestDir(other)}/nested`, resolve),
    path.join(other, "nested"),
  );
  // Unknown mounts and local paths are left unchanged.
  const unknown = `${dockerDefaults.guestWorkspaceRoot}/${"0".repeat(24)}`;
  assert.equal(hostRepository("docker", repo, unknown, resolve), unknown);
  assert.equal(hostRepository("local", repo, guestDir(repo)), guestDir(repo));
});

test("Live Docker and local sessions of one repository report the same repository", (t) => {
  const repo = hostRepo(t);
  const record: BridgeSessionRecord = {
    version: BRIDGE_PROTOCOL_VERSION,
    ownerId: "owner_docker",
    sessionId: "sess_docker",
    title: "",
    workspace: repo,
    runtime: "docker",
    model: "fixture",
    permission: "read-write",
    tuiAttached: false,
    headless: true,
    pid: 1,
    socketPath: "/tmp/unused.sock",
    startedAt: new Date(0).toISOString(),
  };
  const guestSnapshot = {
    version: BRIDGE_PROTOCOL_VERSION,
    ownerId: record.ownerId,
    sessionId: record.sessionId,
    title: "",
    model: "fixture",
    workspace: dockerWorkspaceAlias(repo),
    repository: guestDir(repo),
    worktreeRole: "main",
    permission: "read-write",
    tuiAttached: false,
    running: false,
    seq: 0,
    entries: [],
    interactions: [],
    queued: [],
  } as BridgeSnapshot;
  const snapshot = liveSnapshot(record, guestSnapshot);
  assert.equal(snapshot.workspace, "axiom");
  assert.equal(snapshot.repository, repo);
  const conn = { record, snapshot } as unknown as HostConnection;
  assert.equal(summarizeLiveSession(conn).repository, repo);
  // A cached snapshot that still carries the guest path is mapped too.
  const stale = {
    record,
    snapshot: guestSnapshot,
  } as unknown as HostConnection;
  assert.equal(summarizeLiveSession(stale).repository, repo);

  // Guests started before repository reports still group by their host checkout.
  const { repository: _, worktreeRole: __, ...olderGuest } = guestSnapshot;
  const older = liveSnapshot(record, olderGuest as BridgeSnapshot);
  assert.equal(older.repository, repo);
  assert.equal(older.worktreeRole, "main");
  const pending = { record, snapshot: null } as unknown as HostConnection;
  assert.equal(summarizeLiveSession(pending).repository, repo);
  // A local host without a repository report stays ungrouped.
  const local = { ...record, runtime: "local" as const };
  assert.equal(
    liveSnapshot(local, olderGuest as BridgeSnapshot).repository,
    undefined,
  );
});

test("Saved Docker sessions report their host repository", (t) => {
  const repo = hostRepo(t);
  const saved = (runtime: SavedSession["runtime"]) =>
    ({
      summary: {
        id: `sess_${runtime}`,
        filePath: path.join(path.dirname(repo), `${runtime}.jsonl`),
        modelId: "fixture",
        permission: "read-write",
        createdAt: new Date(0).toISOString(),
        connectedDirs: [runtime === "docker" ? guestDir(repo) : repo],
      },
      hostWorkspace: repo,
      runtime,
      sessionsDir: path.dirname(repo),
    }) as unknown as SavedSession;
  for (const runtime of ["docker", "local"] as const) {
    const summary = summarizeSavedSession(saved(runtime));
    assert.equal(summary.workspace, "axiom");
    assert.equal(summary.repository, repo, runtime);
    assert.equal(summary.worktreeRole, "main", runtime);
  }
});
