import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SharedBroadcast } from "../src/broadcast/shared_broadcast.ts";
import { WorktreeFlow, activeWorktree } from "../src/flow/worktree.ts";
import { WorktreeCoordinator } from "../src/flow/worktree_coordinator.ts";
import {
  integrateCommitIntoMain,
  packageWorktreeCommit,
  previewMainCoordination,
  promoteCommitToBranch,
  runMergeTree,
  syncWorktreeToMain,
  undoMainIntegration,
} from "../src/flow/worktree_coord_git.ts";
import { SessionStore } from "../src/session/session.ts";

function repoFixture(t: TestContext) {
  const dir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-wt-coord-")),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  const sessionsDir = path.join(dir, "sessions");
  const broadcastDir = path.join(dir, "broadcast");
  const lockDir = path.join(dir, "locks");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "coord@example.test");
  git("config", "user.name", "Coord Fixture");
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(path.join(repo, "shared.ts"), "export const v = 1;\n");
  writeFileSync(path.join(repo, "alpha.ts"), "export const a = 1;\n");
  writeFileSync(path.join(repo, "beta.ts"), "export const b = 1;\n");
  git("add", ".");
  git("commit", "-m", "initial");
  const baseCommit = git("rev-parse", "HEAD");

  const openSession = (title?: string) => {
    const s = SessionStore.create({
      connectedDirs: [repo],
      modelId: "test",
      permission: "read-write",
      sessionsDir,
      writer: true,
    });
    if (title) s.rename(title);
    t.after(() => {
      s.close();
      rmSync(s.header.tempDir, { recursive: true, force: true });
    });
    return s;
  };

  return {
    dir,
    repo,
    sessionsDir,
    broadcastDir,
    lockDir,
    baseCommit,
    git,
    openSession,
  };
}

test("start creates detached branchless worktree anchored under refs/axiom/wt", async (t) => {
  const { repo, git, baseCommit, openSession } = repoFixture(t);
  const session = openSession("direct-wt");

  const flow = new WorktreeFlow(session, repo);
  const started = flow.start();
  assert.equal(started.state, "provision");
  const entered = await flow.runner.run(started.id);
  assert.equal(entered.status, "agent");
  assert.equal(entered.snapshot.state, "work");
  assert.equal(entered.snapshot.data.branch, "");
  assert.equal(
    git("branch", "--list", "worktree/*"),
    "",
    "detached worktree must not create refs/heads/worktree/* branches",
  );
  assert.equal(
    git("rev-parse", `refs/axiom/wt/${started.id}/base`),
    baseCommit,
  );
});

test("Git 2.39 merge-tree fallback preserves the base and surfaces preview failures", async (t) => {
  const { repo, git, baseCommit, openSession, lockDir } = repoFixture(t);
  git("checkout", "-b", "incoming");
  writeFileSync(path.join(repo, "beta.ts"), "export const b = 2;\n");
  git("add", "beta.ts");
  git("commit", "-m", "incoming");
  const theirs = git("rev-parse", "HEAD");
  git("checkout", "main");
  writeFileSync(path.join(repo, "alpha.ts"), "export const a = 2;\n");
  git("add", "alpha.ts");
  git("commit", "-m", "ours");
  const ours = git("rev-parse", "HEAD");
  const original = childProcess.spawnSync;
  const before = git("for-each-ref", "--format=%(refname):%(objectname)");
  let attempts = 0;
  const mock = t.mock.method(
    childProcess,
    "spawnSync",
    (command: string, args: string[], options: object) => {
      if (
        command === "git" &&
        args.includes("merge-tree") &&
        args.some((arg) => arg.startsWith("--merge-base="))
      ) {
        attempts++;
        return {
          status: 129,
          stdout: "",
          stderr: "error: unknown option merge-base",
          encoding: "utf8",
        };
      }
      return original(command, args, options);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const merged = runMergeTree({
    repositoryRoot: repo,
    base: baseCommit,
    ours,
    theirs,
  });
  assert.equal(merged.status, "clean");
  assert.equal(attempts, 1);
  assert.equal(
    git("cat-file", "-p", `${merged.tree}:alpha.ts`),
    "export const a = 2;",
  );
  assert.equal(
    git("cat-file", "-p", `${merged.tree}:beta.ts`),
    "export const b = 2;",
  );
  assert.equal(
    git("for-each-ref", "--format=%(refname):%(objectname)"),
    before,
  );

  const session = openSession("preview-warning");
  const flow = new WorktreeFlow(session, repo);
  const entered = await flow.runner.run(flow.start().id);
  const checkout = String(entered.snapshot.data.checkout);
  const coordinator = new WorktreeCoordinator({
    session,
    repositoryRoot: repo,
    lockDir,
    getBroadcast: () => undefined,
  });
  const missing = await coordinator.refresh();
  assert.equal(missing.previewError, undefined);
  rmSync(checkout, { recursive: true, force: true });
  const warning = await coordinator.refresh();
  assert.match(warning.previewError ?? "", /Conflict status is unknown/);
  assert.match(warning.previewError ?? "", /Merge preview failed/);
});

test("deterministic sync aligns cleanly without stash, preserves isolated deps, and never corrupts on conflict", async (t) => {
  const { repo, git, baseCommit, openSession } = repoFixture(t);
  const session = openSession("sync-test");
  const flow = new WorktreeFlow(session, repo);
  const entered = await flow.runner.run(flow.start().id);
  const checkout = String(entered.snapshot.data.checkout);
  const scratchParent = path.dirname(checkout);

  // Create isolated dep dir + uncommitted edit in alpha.ts
  mkdirSync(path.join(checkout, "node_modules", "dep"), { recursive: true });
  writeFileSync(path.join(checkout, "node_modules", "dep", "ok.txt"), "warm\n");
  writeFileSync(path.join(checkout, "alpha.ts"), "export const a = 2;\n");

  // Also dirty main on shared.ts WITHOUT committing — must NOT leak into worktree!
  writeFileSync(
    path.join(repo, "shared.ts"),
    "UNCOMMITTED BROKEN SYNTAX {{{\n",
  );

  // Commit unrelated beta.ts change on main
  writeFileSync(path.join(repo, "beta.ts"), "export const b = 20;\n");
  git("add", "beta.ts");
  git("commit", "-m", "main updates beta");
  const mainHead2 = git("rev-parse", "HEAD");

  // Preview detects clean merge + reports dirty shared.ts path only
  const preview = previewMainCoordination({
    repositoryRoot: repo,
    checkout,
    scratchParent,
    baseCommit,
    targetRef: "refs/heads/main",
  });
  assert.equal(preview.behindMain, 1);
  assert.equal(preview.mergeStatus, "clean");
  assert.deepEqual(preview.mainDirtyPaths, ["shared.ts"]);
  assert.deepEqual(preview.wtTouchedPaths, ["alpha.ts"]);
  assert.deepEqual(preview.dirtyOverlap, []);

  // Sync advances worktree deterministically to mainHead2 without leaking main's dirty shared.ts!
  const synced = syncWorktreeToMain({
    repositoryRoot: repo,
    checkout,
    scratchParent,
    baseCommit,
    targetRef: "refs/heads/main",
    refKey: entered.snapshot.id,
  });
  assert.equal(synced.status, "synced");
  assert.equal(synced.newBase, mainHead2);
  assert.equal(
    readFileSync(path.join(checkout, "alpha.ts"), "utf8"),
    "export const a = 2;\n",
  );
  assert.equal(
    readFileSync(path.join(checkout, "beta.ts"), "utf8"),
    "export const b = 20;\n",
  );
  assert.equal(
    readFileSync(path.join(checkout, "shared.ts"), "utf8"),
    "export const v = 1;\n",
    "Red Line 2: main's uncommitted dirty file must NEVER leak into worktree",
  );
  assert.equal(
    readFileSync(path.join(checkout, "node_modules", "dep", "ok.txt"), "utf8"),
    "warm\n",
  );

  // Now commit conflicting edit to alpha.ts on main -> sync must return conflict and leave checkout untouched
  writeFileSync(path.join(repo, "alpha.ts"), "export const a = 999;\n");
  git("add", "alpha.ts");
  git("commit", "-m", "main conflicts alpha");
  const conflictRes = syncWorktreeToMain({
    repositoryRoot: repo,
    checkout,
    scratchParent,
    baseCommit: mainHead2,
    targetRef: "refs/heads/main",
    refKey: entered.snapshot.id,
  });
  assert.equal(conflictRes.status, "conflict");
  assert.deepEqual(conflictRes.conflictFiles, ["alpha.ts"]);
  assert.equal(
    readFileSync(path.join(checkout, "alpha.ts"), "utf8"),
    "export const a = 2;\n",
    "conflicting sync must not overwrite worktree files",
  );
});

test("Red Line 1: Main Fast-Forward integration preserves unrelated dirty edits, refuses overlapping dirty edits, and supports safe undo & branch promotion", async (t) => {
  const { repo, git, lockDir, baseCommit, openSession } = repoFixture(t);
  const session = openSession("land-test");
  const flow = new WorktreeFlow(session, repo);
  const entered = await flow.runner.run(flow.start().id);
  const checkout = String(entered.snapshot.data.checkout);
  const scratchParent = path.dirname(checkout);

  writeFileSync(path.join(checkout, "alpha.ts"), "export const a = 100;\n");
  const packaged = packageWorktreeCommit({
    repositoryRoot: repo,
    checkout,
    scratchParent,
    baseCommit,
    refKey: entered.snapshot.id,
    summary: "feat: update alpha to 100",
  });
  assert.deepEqual(packaged.changedPaths, ["alpha.ts"]);

  // 1. Overlapping uncommitted edit in main -> MUST REFUSE atomically with zero writes!
  writeFileSync(path.join(repo, "alpha.ts"), "user local edit\n");
  const blocked = integrateCommitIntoMain({
    repositoryRoot: repo,
    lockDir,
    commit: packaged.commit,
    baseCommit,
    targetRef: "refs/heads/main",
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "main_dirty_overlap");
  assert.deepEqual(blocked.overlappingPaths, ["alpha.ts"]);
  assert.equal(git("rev-parse", "HEAD"), baseCommit);
  assert.equal(
    readFileSync(path.join(repo, "alpha.ts"), "utf8"),
    "user local edit\n",
  );

  // 2. Restore alpha.ts, leave UNRELATED uncommitted edit in beta.ts -> MUST SUCCEED and preserve beta.ts untouched!
  git("checkout", "--", "alpha.ts");
  writeFileSync(path.join(repo, "beta.ts"), "user unrelated dirty edit\n");
  const landed = integrateCommitIntoMain({
    repositoryRoot: repo,
    lockDir,
    commit: packaged.commit,
    baseCommit,
    targetRef: "refs/heads/main",
  });
  assert.equal(landed.ok, true);
  assert.equal(landed.workingTreeUpdated, true);
  assert.equal(git("rev-parse", "HEAD"), landed.mainCommit);
  assert.equal(
    readFileSync(path.join(repo, "alpha.ts"), "utf8"),
    "export const a = 100;\n",
  );
  assert.equal(
    readFileSync(path.join(repo, "beta.ts"), "utf8"),
    "user unrelated dirty edit\n",
  );
  assert.equal(
    git("diff", "--name-only"),
    "beta.ts",
    "git diff in main must stay strictly unmixed and show only the user's beta.ts edit",
  );

  // 3. Safe undo reverts main back to baseCommit while still preserving beta.ts!
  const undone = undoMainIntegration({
    repositoryRoot: repo,
    lockDir,
    targetRef: "refs/heads/main",
    expectedMainCommit: landed.mainCommit,
    prevHead: baseCommit,
  });
  assert.equal(undone.ok, true);
  assert.equal(git("rev-parse", "HEAD"), baseCommit);
  assert.equal(
    readFileSync(path.join(repo, "alpha.ts"), "utf8"),
    "export const a = 1;\n",
  );
  assert.equal(
    readFileSync(path.join(repo, "beta.ts"), "utf8"),
    "user unrelated dirty edit\n",
  );

  // 4. On-demand branch promotion creates a real refs/heads/<name> only when explicitly requested
  const promoted = promoteCommitToBranch({
    repositoryRoot: repo,
    commit: packaged.commit,
    branchName: "feat/alpha-100",
  });
  assert.equal(promoted, "refs/heads/feat/alpha-100");
  assert.equal(git("rev-parse", "refs/heads/feat/alpha-100"), packaged.commit);
});

test("role-scoped minimal tools, path overlap radar, simple notices, and ready_for_main -> accept -> main_advanced loop", async (t) => {
  const { repo, broadcastDir, lockDir, git, openSession } = repoFixture(t);
  const mainSession = openSession("main-session");
  const wtSessionA = openSession("wt-session-a");
  const wtSessionB = openSession("wt-session-b");

  const flowA = new WorktreeFlow(wtSessionA, repo);
  const enteredA = await flowA.runner.run(flowA.start().id);
  const checkoutA = String(enteredA.snapshot.data.checkout);
  const flowB = new WorktreeFlow(wtSessionB, repo);
  const enteredB = await flowB.runner.run(flowB.start().id);
  const checkoutB = String(enteredB.snapshot.data.checkout);

  const eventsMain: string[] = [];
  const eventsA: string[] = [];
  const eventsB: string[] = [];

  const bMain = await SharedBroadcast.open({
    conversationId: mainSession.header.id,
    transcript: mainSession.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: (ev) => eventsMain.push(ev.type),
  });
  const bA = await SharedBroadcast.open({
    conversationId: wtSessionA.header.id,
    transcript: wtSessionA.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: (ev) => eventsA.push(ev.type),
  });
  const bB = await SharedBroadcast.open({
    conversationId: wtSessionB.header.id,
    transcript: wtSessionB.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: (ev) => eventsB.push(ev.type),
  });
  t.after(() => {
    bMain.close();
    bA.close();
    bB.close();
  });

  const coordMain = new WorktreeCoordinator({
    session: mainSession,
    repositoryRoot: repo,
    getBroadcast: () => bMain,
    lockDir,
  });
  const coordA = new WorktreeCoordinator({
    session: wtSessionA,
    repositoryRoot: repo,
    getBroadcast: () => bA,
    lockDir,
  });
  const coordB = new WorktreeCoordinator({
    session: wtSessionB,
    repositoryRoot: repo,
    getBroadcast: () => bB,
    lockDir,
  });

  // Role-scoped tools stay strictly minimal (3 per role)
  assert.deepEqual(
    coordMain.createTools("main").map((tool) => tool.name),
    ["worktree_inbox", "worktree_integrate", "worktree_notify"],
  );
  assert.deepEqual(
    coordA.createTools("worktree").map((tool) => tool.name),
    ["worktree_sync", "worktree_ready", "worktree_notify"],
  );

  // Optimistic default: zero subscriptions and zero status-change socket chatter on refresh
  assert.deepEqual(coordB.listSubscriptions(), []);
  writeFileSync(path.join(checkoutA, "shared.ts"), "export const v = 2;\n");
  writeFileSync(path.join(checkoutB, "shared.ts"), "export const v = 3;\n");
  await coordMain.refresh();
  await coordA.refresh();
  const beforeSub = await coordB.refresh();
  assert.equal(eventsMain.length, 0);
  assert.equal(eventsA.length, 0);
  assert.equal(eventsB.length, 0);
  assert.equal(beforeSub.analysis.pathOverlaps.length, 0);

  // After explicitly opting in to Worktree A, B detects overlapping path (names only)
  coordB.subscribe({ kind: "session", conversationId: wtSessionA.header.id });
  const afterSub = await coordB.refresh();
  assert.equal(afterSub.analysis.pathOverlaps.length, 1);
  assert.deepEqual(afterSub.analysis.pathOverlaps[0]?.paths, ["shared.ts"]);

  // Simple notice communication when needed
  const noticeSent = await coordB.sendNotice({
    recipients: wtSessionA.header.id,
    text: "I will leave shared.ts untouched",
    relatedPaths: ["shared.ts"],
  });
  assert.equal(noticeSent.recipients, 1);
  assert.ok(
    coordA
      .listInbox()
      .some(
        (e) =>
          e.payload.kind === "notice" &&
          e.payload.text === "I will leave shared.ts untouched",
      ),
  );

  // Worktree A edits alpha.ts and sends durable ready_for_main -> Main integrates -> notifies A & B
  writeFileSync(path.join(checkoutA, "shared.ts"), "export const v = 1;\n");
  writeFileSync(path.join(checkoutA, "alpha.ts"), "export const a = 42;\n");
  const submitted = await coordA.submitReadyForMain({
    summary: "feat: set alpha to 42",
    verification: "unit tests pass",
  });
  assert.equal(submitted.mode, "notified_main");
  assert.ok(submitted.onlineMainIds.includes(mainSession.header.id));

  const mainInbox = coordMain.listInbox();
  const delivery = mainInbox.find((e) => e.payload.kind === "ready_for_main");
  assert.ok(
    delivery,
    "Main session must receive ready_for_main in durable inbox",
  );

  const integrated = await coordMain.integrateDelivery(delivery.deliveryId);
  assert.equal(integrated.result.ok, true);
  assert.equal(
    readFileSync(path.join(repo, "alpha.ts"), "utf8"),
    "export const a = 42;\n",
  );
  assert.equal(git("rev-parse", "HEAD"), integrated.result.mainCommit);

  const aReplies = coordA
    .listInbox()
    .filter((e) => e.payload.kind === "integration_reply");
  assert.equal(aReplies.length, 1);
  assert.equal(
    aReplies[0]!.payload.kind === "integration_reply" &&
      aReplies[0]!.payload.status,
    "integrated",
  );
  assert.ok(
    eventsB.includes("coord_notification"),
    "Worktree B must receive live main_advanced broadcast",
  );
  assert.ok(activeWorktree(wtSessionA));
});

test("optimistic low-chatter subscription approval: countdown timeout stays permanently muted, confirmation follows continuously, and delayed opt-in re-enables notices", async (t) => {
  const { repo, broadcastDir, lockDir, openSession } = repoFixture(t);
  const mainSession = openSession("main-opt");
  const wtSessionA = openSession("wt-opt-a");
  const wtSessionB = openSession("wt-opt-b");

  const flowA = new WorktreeFlow(wtSessionA, repo);
  await flowA.runner.run(flowA.start().id);
  const flowB = new WorktreeFlow(wtSessionB, repo);
  await flowB.runner.run(flowB.start().id);

  const bMain = await SharedBroadcast.open({
    conversationId: mainSession.header.id,
    transcript: mainSession.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: () => {},
  });
  const bA = await SharedBroadcast.open({
    conversationId: wtSessionA.header.id,
    transcript: wtSessionA.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: () => {},
  });
  const bB = await SharedBroadcast.open({
    conversationId: wtSessionB.header.id,
    transcript: wtSessionB.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: () => {},
  });
  t.after(() => {
    bMain.close();
    bA.close();
    bB.close();
  });

  const coordMain = new WorktreeCoordinator({
    session: mainSession,
    repositoryRoot: repo,
    getBroadcast: () => bMain,
    lockDir,
  });
  await coordMain.refresh();

  // 1. Timeout without user selection -> permanently declined/muted until explicit delayed opt-in
  let timeoutPromptCount = 0;
  let capturedTimeoutMs = 0;
  const coordB = new WorktreeCoordinator({
    session: wtSessionB,
    repositoryRoot: repo,
    getBroadcast: () => bB,
    lockDir,
    subscriptionTimeoutMs: 120,
    requestApproval: (request, signal) => {
      timeoutPromptCount++;
      assert.equal(request.kind, "worktree_subscription");
      capturedTimeoutMs = request.timeoutMs;
      assert.ok(request.deadlineAt > Date.now());
      return new Promise<boolean>((resolve) => {
        signal?.addEventListener("abort", () => resolve(false), { once: true });
      });
    },
  });

  const mainNotice1 = {
    type: "coord_notification" as const,
    senderId: mainSession.header.id,
    messageId: "msg_main_1",
    summary: "Main advanced to abc123",
    payload: {
      kind: "main_advanced" as const,
      targetRef: "refs/heads/main",
      prevHead: "0000000",
      newHead: "abc1234",
      summary: "Main advanced to abc123",
      changedPaths: ["shared.ts"],
    },
  };
  const r1 = await coordB.handleIncomingEvent(mainNotice1);
  assert.equal(r1.action, "ignored");
  assert.equal(timeoutPromptCount, 1);
  assert.equal(capturedTimeoutMs, 120);
  assert.equal(coordB.getSubscriptionDecision({ kind: "main" }), "declined");
  assert.deepEqual(coordB.listDeclined(), ["main"]);

  // Future events from main stay permanently muted with ZERO re-prompting
  const r2 = await coordB.handleIncomingEvent(mainNotice1);
  assert.equal(r2.action, "ignored");
  assert.equal(timeoutPromptCount, 1);

  // Declined target is excluded from coordination analysis
  const afterDecline = await coordB.refresh();
  assert.equal(afterDecline.analysis.subscribedPeers.length, 0);
  assert.equal(afterDecline.analysis.pathOverlaps.length, 0);
  assert.equal(coordB.getCachedSummary()?.declinedCount, 1);

  // Delayed opt-in via subscribe({ kind: "main" }) clears declined and immediately follows future notices
  assert.equal(coordB.subscribe({ kind: "main" }), true);
  assert.equal(coordB.getSubscriptionDecision({ kind: "main" }), "subscribed");
  assert.deepEqual(coordB.listDeclined(), []);
  const r3 = await coordB.handleIncomingEvent(mainNotice1);
  assert.equal(r3.action, "notify");
  assert.equal(timeoutPromptCount, 1);

  // 2. Confirming approval within countdown -> continuously follows future notices until unsub
  let approvePromptCount = 0;
  const coordA = new WorktreeCoordinator({
    session: wtSessionA,
    repositoryRoot: repo,
    getBroadcast: () => bA,
    lockDir,
    subscriptionTimeoutMs: 5_000,
    requestApproval: async (request) => {
      approvePromptCount++;
      assert.equal(request.kind, "worktree_subscription");
      return true;
    },
  });

  const peerNotice = {
    type: "coord_notification" as const,
    senderId: wtSessionB.header.id,
    messageId: "msg_peer_1",
    summary: "Quick heads up on beta.ts",
    payload: {
      kind: "notice" as const,
      text: "Quick heads up on beta.ts",
    },
  };
  const a1 = await coordA.handleIncomingEvent(peerNotice);
  assert.equal(a1.action, "notify");
  assert.equal(approvePromptCount, 1);
  assert.equal(
    coordA.getSubscriptionDecision({
      kind: "session",
      conversationId: wtSessionB.header.id,
    }),
    "subscribed",
  );

  // Subsequent notice from wtSessionB delivers smoothly with ZERO extra prompts
  const a2 = await coordA.handleIncomingEvent(peerNotice);
  assert.equal(a2.action, "notify");
  assert.equal(approvePromptCount, 1);

  // Explicit unsubscribe re-mutes permanently
  assert.equal(
    coordA.unsubscribe({
      kind: "session",
      conversationId: wtSessionB.header.id,
    }),
    true,
  );
  const a3 = await coordA.handleIncomingEvent(peerNotice);
  assert.equal(a3.action, "ignored");
  assert.equal(approvePromptCount, 1);

  // 3. UI busy ("defer") ignores the current notice without permanently muting the target
  let busyAttempts = 0;
  const wtSessionC = openSession("wt-opt-c");
  const coordC = new WorktreeCoordinator({
    session: wtSessionC,
    repositoryRoot: repo,
    getBroadcast: () => bB,
    lockDir,
    subscriptionTimeoutMs: 5_000,
    requestApproval: async () => {
      busyAttempts++;
      return busyAttempts === 1 ? "defer" : true;
    },
  });
  const d1 = await coordC.handleIncomingEvent(mainNotice1);
  assert.equal(d1.action, "ignored");
  assert.equal(coordC.getSubscriptionDecision({ kind: "main" }), "undecided");
  assert.deepEqual(coordC.listDeclined(), []);
  const d2 = await coordC.handleIncomingEvent(mainNotice1);
  assert.equal(d2.action, "notify");
  assert.equal(coordC.getSubscriptionDecision({ kind: "main" }), "subscribed");
  assert.equal(busyAttempts, 2);
});

test("directFallback integrates uncommitted worktree edits and cleans up the checkout cleanly", async (t) => {
  const { repo, git, lockDir, openSession } = repoFixture(t);
  const session = openSession("direct-dirty");
  const flow = new WorktreeFlow(session, repo);
  const entered = await flow.runner.run(flow.start().id);
  const checkout = String(entered.snapshot.data.checkout);

  // Leave edit uncommitted inside the worktree checkout
  writeFileSync(path.join(checkout, "alpha.ts"), "export const a = 777;\n");

  const coord = new WorktreeCoordinator({
    session,
    repositoryRoot: repo,
    getBroadcast: () => undefined,
    lockDir,
  });
  const res = await coord.submitReadyForMain({
    summary: "feat: direct uncommitted integration",
    directFallback: true,
  });
  assert.equal(res.mode, "integrated_direct");
  assert.equal(res.integration.ok, true);
  assert.equal(res.cleaned, true);
  assert.equal(activeWorktree(session), undefined);
  assert.equal(existsSync(checkout), false);
  assert.equal(
    readFileSync(path.join(repo, "alpha.ts"), "utf8"),
    "export const a = 777;\n",
  );
  assert.equal(git("rev-parse", "HEAD"), res.integration.mainCommit);
});

test("rejects empty or ambiguous delivery selectors in the CLI and AI tools", async (t) => {
  const { repo, broadcastDir, lockDir, openSession } = repoFixture(t);
  const mainSession = openSession("main-strict");
  const wtSessionA = openSession("wt-strict-a");
  const wtSessionB = openSession("wt-strict-b");

  const flowA = new WorktreeFlow(wtSessionA, repo);
  const enteredA = await flowA.runner.run(flowA.start().id);
  const checkoutA = String(enteredA.snapshot.data.checkout);

  const flowB = new WorktreeFlow(wtSessionB, repo);
  const enteredB = await flowB.runner.run(flowB.start().id);
  const checkoutB = String(enteredB.snapshot.data.checkout);

  const bMain = await SharedBroadcast.open({
    conversationId: mainSession.header.id,
    transcript: mainSession.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: () => {},
  });
  const bA = await SharedBroadcast.open({
    conversationId: wtSessionA.header.id,
    transcript: wtSessionA.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: () => {},
  });
  const bB = await SharedBroadcast.open({
    conversationId: wtSessionB.header.id,
    transcript: wtSessionB.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: () => {},
  });
  t.after(() => {
    bMain.close();
    bA.close();
    bB.close();
  });

  const coordMain = new WorktreeCoordinator({
    session: mainSession,
    repositoryRoot: repo,
    getBroadcast: () => bMain,
    lockDir,
  });
  const coordA = new WorktreeCoordinator({
    session: wtSessionA,
    repositoryRoot: repo,
    getBroadcast: () => bA,
    lockDir,
  });
  const coordB = new WorktreeCoordinator({
    session: wtSessionB,
    repositoryRoot: repo,
    getBroadcast: () => bB,
    lockDir,
  });

  writeFileSync(path.join(checkoutA, "alpha.ts"), "export const a = 100;\n");
  await coordA.submitReadyForMain({ summary: "from A" });
  writeFileSync(path.join(checkoutB, "beta.ts"), "export const b = 200;\n");
  await coordB.submitReadyForMain({ summary: "from B" });

  const deliveries = coordMain
    .listInbox()
    .filter((entry) => entry.payload.kind === "ready_for_main");
  assert.equal(deliveries.length, 2);
  const deliveryA = deliveries.find(
    (entry) => entry.senderId === wtSessionA.header.id,
  )!;
  const deliveryB = deliveries.find(
    (entry) => entry.senderId === wtSessionB.header.id,
  )!;

  // An empty selector or a shared prefix matches both deliveries and is refused.
  await assert.rejects(
    () => coordMain.integrateDelivery(""),
    new RegExp(
      `2 pending ready_for_main deliveries match\\. Specify one delivery ID: .*(${deliveryA.deliveryId}.*${deliveryB.deliveryId}|${deliveryB.deliveryId}.*${deliveryA.deliveryId})`,
    ),
  );
  const sharedSenderPrefix = deliveryA.senderId.slice(0, 8);
  assert.equal(deliveryB.senderId.startsWith(sharedSenderPrefix), true);
  await assert.rejects(
    () => coordMain.integrateDelivery(sharedSenderPrefix),
    /2 pending ready_for_main deliveries match '/,
  );
  await assert.rejects(
    () => coordMain.integrateDelivery("no-such-delivery"),
    /No pending ready_for_main delivery matches 'no-such-delivery'/,
  );

  // AI tools follow the same rule.
  const tools = new Map(
    coordMain.createTools("main").map((tool) => [tool.name, tool]),
  );
  const integrateTool = tools.get("worktree_integrate")!;
  const inboxTool = tools.get("worktree_inbox")!;
  const toolCtx = { connectedDirs: [repo], tempDir: repo, turn: 1 };

  const whitespaceAck = await inboxTool.execute(
    { ack_delivery_id: "   " },
    toolCtx,
  );
  assert.equal(whitespaceAck.isError, true);

  const blankRes = await integrateTool.execute(
    { action: "accept", delivery_id: "   " },
    toolCtx,
  );
  assert.equal(blankRes.isError, true);
  assert.match(String(blankRes.content), /Specify one delivery ID/);

  const prefixRes = await integrateTool.execute(
    { action: "accept", delivery_id: sharedSenderPrefix },
    toolCtx,
  );
  assert.equal(prefixRes.isError, true);
  assert.match(String(prefixRes.content), /Specify one delivery ID/);

  // Exact delivery_id integrates only delivery B, leaving A pending.
  const exactRes = await integrateTool.execute(
    { action: "accept", delivery_id: deliveryB.deliveryId },
    toolCtx,
  );
  assert.equal(exactRes.isError, undefined);
  assert.equal(
    readFileSync(path.join(repo, "beta.ts"), "utf8"),
    "export const b = 200;\n",
  );
  assert.equal(
    readFileSync(path.join(repo, "alpha.ts"), "utf8"),
    "export const a = 1;\n",
  );

  // Once only one delivery remains, CLI empty selector can unambiguously resolve it.
  const remaining = await coordMain.integrateDelivery("");
  assert.equal(remaining.entry.deliveryId, deliveryA.deliveryId);
  assert.equal(remaining.result.ok, true);
});

test("requestChanges sends feedback before acknowledging and integrateDelivery surfaces notification failures", async (t) => {
  const { repo, broadcastDir, lockDir, openSession } = repoFixture(t);
  const mainSession = openSession("main-g06");
  const wtSession = openSession("wt-g06");

  const flow = new WorktreeFlow(wtSession, repo);
  const entered = await flow.runner.run(flow.start().id);
  const checkout = String(entered.snapshot.data.checkout);

  const bMain = await SharedBroadcast.open({
    conversationId: mainSession.header.id,
    transcript: mainSession.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: () => {},
  });
  const bWt = await SharedBroadcast.open({
    conversationId: wtSession.header.id,
    transcript: wtSession.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: () => {},
  });
  t.after(() => {
    bMain.close();
    bWt.close();
  });

  const coordWt = new WorktreeCoordinator({
    session: wtSession,
    repositoryRoot: repo,
    getBroadcast: () => bWt,
    lockDir,
  });

  writeFileSync(path.join(checkout, "alpha.ts"), "export const a = 321;\n");
  await coordWt.submitReadyForMain({ summary: "feat: g06 delivery" });

  let failSend = true;
  let failAck = false;
  let failNotify = false;
  const wrappedBroadcast = new Proxy(bMain, {
    get(target, prop, receiver) {
      if (prop === "sendDurableCoord") {
        return async (
          ...args: Parameters<SharedBroadcast["sendDurableCoord"]>
        ) => {
          if (failSend) throw new Error("simulated send failure");
          return target.sendDurableCoord(...args);
        };
      }
      if (prop === "acknowledgeCoord") {
        return (...args: Parameters<SharedBroadcast["acknowledgeCoord"]>) => {
          if (failAck) throw new Error("simulated ack failure");
          return target.acknowledgeCoord(...args);
        };
      }
      if (prop === "notifyCoord") {
        return async (...args: Parameters<SharedBroadcast["notifyCoord"]>) => {
          if (failNotify) throw new Error("simulated notify failure");
          return target.notifyCoord(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const coordMain = new WorktreeCoordinator({
    session: mainSession,
    repositoryRoot: repo,
    getBroadcast: () => wrappedBroadcast,
    lockDir,
  });
  const delivery = coordMain
    .listInbox()
    .find((entry) => entry.payload.kind === "ready_for_main")!;

  // 1. If sending changes-requested feedback fails, the pending delivery must remain in inbox.
  await assert.rejects(
    () => coordMain.requestChanges(delivery.deliveryId, "please add a test"),
    /simulated send failure/,
  );
  assert.equal(
    coordMain
      .listInbox()
      .some((entry) => entry.deliveryId === delivery.deliveryId),
    true,
  );

  // 2. If sending succeeds but ack fails, the feedback result carries a warning.
  failSend = false;
  failAck = true;
  const sentButUnacked = await coordMain.requestChanges(
    delivery.deliveryId,
    "please add a test",
  );
  assert.deepEqual(sentButUnacked.warnings, [
    "Acknowledging the delivery failed: simulated ack failure",
  ]);

  // 3. When integration succeeds but notifications fail, each failure is a warning.
  failSend = true;
  failAck = false;
  failNotify = true;
  const integrated = await coordMain.integrateDelivery(delivery.deliveryId);
  assert.equal(integrated.result.ok, true);
  assert.deepEqual(integrated.warnings, [
    "Notifying the sender failed: simulated send failure",
    "Notifying peers failed: simulated notify failure",
  ]);
});

test("worktree_ready checks broadcast availability before packaging a commit", async (t) => {
  const { repo, git, broadcastDir, lockDir, openSession } = repoFixture(t);
  const wtSession = openSession("wt-g02");
  const flow = new WorktreeFlow(wtSession, repo);
  const entered = await flow.runner.run(flow.start().id);
  const checkout = String(entered.snapshot.data.checkout);
  writeFileSync(path.join(checkout, "alpha.ts"), "export const a = 888;\n");

  const refsBefore = git("for-each-ref", "refs/axiom/wt");
  const coordNoBroadcast = new WorktreeCoordinator({
    session: wtSession,
    repositoryRoot: repo,
    getBroadcast: () => undefined,
    lockDir,
  });
  const readyTool = coordNoBroadcast
    .createTools("worktree")
    .find((tool) => tool.name === "worktree_ready")!;
  const noBroadcastRes = await readyTool.execute(
    { summary: "attempt without broadcast" },
    { connectedDirs: [repo], tempDir: repo, turn: 1 },
  );
  assert.equal(noBroadcastRes.isError, true);
  assert.match(
    String(noBroadcastRes.content),
    /No commit was packaged\. Use \/worktree ready --direct/,
  );
  assert.equal(git("for-each-ref", "refs/axiom/wt"), refsBefore);

  // If broadcast exists so packaging runs, and then sendDurableCoord throws, surface the packaged commit SHA.
  const bWt = await SharedBroadcast.open({
    conversationId: wtSession.header.id,
    transcript: wtSession.filePath,
    primaryWorkspace: repo,
    directory: broadcastDir,
    onEvent: () => {},
  });
  t.after(() => bWt.close());
  const failingBroadcast = new Proxy(bWt, {
    get(target, prop, receiver) {
      if (prop === "sendDurableCoord") {
        return async () => {
          throw new Error("broadcast socket closed");
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const coordSendFail = new WorktreeCoordinator({
    session: wtSession,
    repositoryRoot: repo,
    getBroadcast: () => failingBroadcast,
    lockDir,
  });
  const sendFailTool = coordSendFail
    .createTools("worktree")
    .find((tool) => tool.name === "worktree_ready")!;
  const sendFailRes = await sendFailTool.execute(
    { summary: "packaged then notify fails" },
    { connectedDirs: [repo], tempDir: repo, turn: 1 },
  );
  assert.equal(sendFailRes.isError, true);
  assert.match(
    String(sendFailRes.content),
    /Worktree commit [0-9a-f]{10} was packaged.*notifying the main session failed: broadcast socket closed/,
  );
});
