import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  ToolRegistry,
  type UserInputQuestion,
  type UserInputResult,
} from "@axiom/core";
import {
  readWorktreeChanges,
  verifyReplyWorktree,
  type ReplyWorkspace,
} from "@axiom/harness";
import { Agent } from "../src/agent/agent.ts";
import {
  createWorktreeAgentControls,
  worktreeTaskScope,
} from "../src/flow/worktree_agent.ts";
import {
  activeWorktree,
  checkWorktreeOverlap,
  readWorktreeDocket,
  resolveWorktreeDir,
  WorktreeFlow,
} from "../src/flow/worktree.ts";
import { SessionStore } from "../src/session/session.ts";
import { createReadTool } from "../src/tools/files/read.ts";
import { createWriteTool } from "../src/tools/files/write.ts";

function fixture(
  t: TestContext,
  permission: "read-write" | "bypass-permissions" = "read-write",
) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "axiom-flow-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  const sessionsDir = path.join(dir, "sessions");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "flow@example.test");
  git("config", "user.name", "Flow fixture");
  writeFileSync(path.join(repo, "tracked.txt"), "original\n");
  git("add", ".");
  git("commit", "-m", "base");
  const session = SessionStore.create({
    connectedDirs: [repo],
    modelId: "test",
    permission,
    sessionsDir,
    writer: true,
  });
  t.after(() => {
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  return { dir, repo, git, session, sessionsDir };
}

function choose(question: UserInputQuestion, id: string): UserInputResult {
  assert.ok(
    question.options.some((option) => option.id === id),
    `missing ${id} in ${question.id}`,
  );
  return { status: "answered", answers: [{ id: question.id, selected: [id] }] };
}

async function enterWorktree(
  session: SessionStore,
  repo: string,
  baseHint?: string,
) {
  const flow = new WorktreeFlow(session, repo);
  const started = flow.start(baseHint);
  const result = await flow.runner.run(started.id);
  return { flow, result };
}

const model = {
  id: "test",
  baseUrl: "https://example.test/v1",
  apiKey: "test",
};

const call = (name: string, id: string, args: object) => ({
  type: "function_call",
  name,
  call_id: id,
  arguments: JSON.stringify(args),
});

function reply(output: unknown[]): Response {
  return new Response(
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

test("Agent edits in an isolated detached worktree and records verified reply provenance", async (t) => {
  const { repo, git, session } = fixture(t);
  const registry = new ToolRegistry();
  registry.register(createReadTool());
  registry.register(createWriteTool());

  const { result: entered } = await enterWorktree(session, repo);
  assert.equal(entered.status, "agent");
  assert.equal(entered.snapshot.state, "work");
  const checkout = String(entered.snapshot.data.checkout);
  assert.equal(entered.snapshot.data.branch, "");
  assert.equal(git("branch", "--list", "worktree/*"), "");
  assert.equal(worktreeTaskScope(session), checkout);

  const controls = createWorktreeAgentControls(session, {
    requestUserInput: async ([question]) => choose(question, "keep"),
  });
  assert.ok(controls);
  assert.equal(
    controls.tools.some((tool) => tool.name === "worktree_flow_status"),
    true,
  );
  assert.equal(
    controls.tools.some((tool) =>
      [
        "choose_worktree",
        "mark_worktree_status",
        "continue_worktree_flow",
      ].includes(tool.name),
    ),
    false,
  );

  let turn = 0;
  t.mock.method(globalThis, "fetch", async () => {
    turn++;
    if (turn === 1) {
      return reply([
        call("write", "c1", {
          path: path.join(checkout, "feature.txt"),
          content: "hello from worktree\n",
        }),
      ]);
    }
    return reply([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Done in worktree." }],
      },
    ]);
  });

  const agent = new Agent(
    { model, systemPrompt: "test", connectedDirs: [repo] },
    registry,
  );
  const ids: string[] = [];
  agent.subscribe((event) => {
    if (event.type !== "model_response") return;
    assert.ok(event.requestId);
    ids.push(event.requestId);
  });
  const result = await agent.run("Implement feature", {
    flow: controls,
    recovery: { session },
  });
  assert.equal(result.stopReason, "final_answer");
  assert.equal(activeWorktree(session)?.state, "work");
  assert.equal(ids.length, 2);
  for (const id of ids) {
    const source = session.getReplyWorkspace(id);
    assert.deepEqual(source, {
      version: 1,
      kind: "worktree",
      flowId: entered.snapshot.id,
      repository: repo,
      checkout,
    });
    assert.ok(source?.kind === "worktree");
    assert.equal(await verifyReplyWorktree(session, source), true);
  }
  assert.equal(
    readFileSync(path.join(checkout, "feature.txt"), "utf8"),
    "hello from worktree\n",
  );
  // Main checkout stays completely clean and untouched
  assert.equal(existsSync(path.join(repo, "feature.txt")), false);
  assert.equal(git("status", "--porcelain"), "");
});

test("historical retained reply worktrees verify only against the original Flow and existing storage", async (t) => {
  const { dir, repo, session, sessionsDir } = fixture(t);
  session.setWorktreeDir(path.join(dir, "custom"));
  const {
    result: { snapshot },
  } = await enterWorktree(session, repo);
  const checkout = String(snapshot.data.checkout);
  const begin = (roots: string[]) => {
    const { id } = session.beginModelTurn(
      model,
      1,
      undefined,
      false,
      roots,
    ).request;
    session.closeModelTurn(id);
    return id;
  };
  for (const roots of [[], [repo], [checkout, repo]])
    assert.equal(session.getReplyWorkspace(begin(roots))?.kind, "unavailable");
  const id = begin([checkout]);
  const source = session.getReplyWorkspace(id);
  assert.ok(source?.kind === "worktree");
  assert.equal(await verifyReplyWorktree(session, source), true);
  // Simulate a historical retained snapshot (checkout left on disk while a new worktree starts)
  session.getFlowJournal().save({
    ...snapshot,
    revision: snapshot.revision + 1,
    state: "retained",
    lastEvent: "mark_retained",
    pending: undefined,
  });
  session.setWorktreeDir(null);
  const { result: later } = await enterWorktree(session, repo);
  const reopened = await SessionStore.openReadOnlyAsync(session.filePath, {
    sessionsDir,
  });
  assert.deepEqual(reopened.getReplyWorkspace(id), source);
  assert.equal(await verifyReplyWorktree(reopened, source), true);
  for (const mismatch of [
    { flowId: later.snapshot.id },
    { checkout: String(later.snapshot.data.checkout) },
    { repository: dir },
  ])
    assert.equal(
      await verifyReplyWorktree(reopened, { ...source, ...mismatch }),
      false,
    );
  reopened.header.permission = "read-only";
  assert.equal(await verifyReplyWorktree(reopened, source), false);

  const admin = execFileSync(
    "git",
    ["-C", checkout, "rev-parse", "--absolute-git-dir"],
    { encoding: "utf8" },
  ).trim();
  const pointer = path.join(admin, "gitdir");
  const original = readFileSync(pointer);
  writeFileSync(pointer, path.join(checkout, "other"));
  assert.equal(await verifyReplyWorktree(session, source), false);
  writeFileSync(pointer, original);
  assert.equal(await verifyReplyWorktree(session, source), true);
  const identity = path.join(path.dirname(checkout), "repository");
  rmSync(identity);
  assert.equal(await verifyReplyWorktree(session, source), false);
  assert.equal(existsSync(identity), false);
  rmSync(path.dirname(checkout), { recursive: true });
  assert.equal(await verifyReplyWorktree(session, source), false);
  assert.equal(existsSync(path.dirname(checkout)), false);
});

test("reply verification rejects changing or malformed worktree snapshots", async (t) => {
  const { repo, session } = fixture(t);
  const {
    result: { snapshot },
  } = await enterWorktree(session, repo);
  const source: ReplyWorkspace = {
    version: 1,
    kind: "worktree",
    flowId: snapshot.id,
    repository: repo,
    checkout: String(snapshot.data.checkout),
  };
  const journal = session.getFlowJournal();
  const checking = verifyReplyWorktree(session, source);
  journal.save({
    ...snapshot,
    revision: snapshot.revision + 1,
    state: "delete_worktree",
  });
  assert.equal(await checking, false);
  assert.equal(await verifyReplyWorktree(session, source), false);
  journal.save({
    ...snapshot,
    revision: snapshot.revision + 2,
    data: { ...snapshot.data, storage_base: null },
  });
  assert.equal(await verifyReplyWorktree(session, source), false);
});

test("discard review covers local commits, supports keep/revise, refreshes on edits, and cleans up storage", async (t) => {
  const { git, repo, session } = fixture(t);
  const { flow, result: entered } = await enterWorktree(session, repo);
  assert.equal(entered.status, "agent");
  const checkout = String(entered.snapshot.data.checkout);

  writeFileSync(path.join(checkout, "tracked.txt"), "edited\n");
  execFileSync("git", ["-C", checkout, "add", "tracked.txt"]);
  execFileSync("git", ["-C", checkout, "commit", "-m", "local work"]);
  writeFileSync(path.join(checkout, "untracked.txt"), "draft\n");

  // First keep -> returns cleanly to work
  const firstDiscard = await flow.discard(entered.snapshot);
  const kept = await flow.runner.run(firstDiscard.id, {
    requestUserInput: async ([q]) => {
      assert.equal(q.id, "discard_worktree");
      return choose(q, "keep");
    },
  });
  assert.equal(kept.status, "agent");
  assert.equal(kept.snapshot.state, "work");

  // Second discard: edit during confirmation -> refreshes before deletion
  let confirmAttempts = 0;
  const discarding = await flow.discard(kept.snapshot);
  const discarded = await flow.runner.run(discarding.id, {
    requestUserInput: async ([q]) => {
      assert.equal(q.id, "discard_worktree");
      confirmAttempts++;
      assert.equal(q.presentation?.requireSelection, true);
      assert.match(q.presentation?.details ?? "", /1 local commit/);
      if (confirmAttempts === 1) {
        writeFileSync(path.join(checkout, "extra.txt"), "changed mid-review\n");
      }
      return choose(q, "discard");
    },
  });

  assert.equal(confirmAttempts, 2);
  assert.equal(discarded.status, "ended");
  assert.equal(discarded.snapshot.state, "abandoned");
  assert.equal(existsSync(checkout), false);
  assert.equal(activeWorktree(session), undefined);
  assert.throws(() =>
    git("rev-parse", "--verify", `refs/axiom/wt/${entered.snapshot.id}/base`),
  );
  assert.equal(git("status", "--porcelain"), "");
});

test("an unverifiable worktree cannot be deleted even after confirmation", async (t) => {
  const { dir, repo, session } = fixture(t);
  const { flow, result: entered } = await enterWorktree(session, repo);
  assert.equal(entered.status, "agent");
  const checkout = String(entered.snapshot.data.checkout);

  const rogue = path.join(dir, "rogue.git");
  mkdirSync(rogue);
  writeFileSync(path.join(checkout, ".git"), `gitdir: ${rogue}\n`);

  await assert.rejects(
    () => flow.discard(entered.snapshot),
    /could not be verified/,
  );
  assert.equal(existsSync(checkout), true);
});

test("discard review rejects a symlinked git index inside worktree metadata", async (t) => {
  const { dir, repo, session } = fixture(t);
  const { flow, result: entered } = await enterWorktree(session, repo);
  assert.equal(entered.status, "agent");
  const checkout = String(entered.snapshot.data.checkout);

  const pointer = readFileSync(path.join(checkout, ".git"), "utf8").trim();
  const gitDir = path.resolve(checkout, pointer.replace(/^gitdir:\s*/, ""));
  const indexFile = path.join(gitDir, "index");
  const outside = path.join(dir, "outside-index");
  writeFileSync(outside, "tampered");
  unlinkSync(indexFile);
  symlinkSync(outside, indexFile);

  const discarding = await flow.discard(entered.snapshot);
  let sawBlocked = false;
  await flow.runner.run(discarding.id, {
    requestUserInput: async ([q]) => {
      assert.equal(q.id, "discard_worktree");
      assert.equal(q.header, "Deletion blocked");
      assert.match(
        q.question,
        /Missing or unsafe Worktree Flow checkout index|Unsafe Git metadata path/,
      );
      assert.equal(
        q.options.some((opt) => opt.id === "discard"),
        false,
      );
      sawBlocked = true;
      return choose(q, "keep");
    },
  });
  assert.equal(sawBlocked, true);
  assert.equal(existsSync(checkout), true);
});

test("a pending confirm_discard blocks bypass commands even when labelled read_only", async (t) => {
  for (const permission of ["read-write", "bypass-permissions"] as const) {
    const { repo, session } = fixture(t, permission);
    const { flow, result } = await enterWorktree(session, repo);
    await flow.discard(result.snapshot);
    const controls = createWorktreeAgentControls(session)!;
    assert.equal(controls.requiresForegroundCommands?.(), true);
    const decision = controls.admit("exec_command", {
      workspace_access: "read_only",
    });
    if (permission === "read-write") assert.equal(decision, undefined);
    else assert.match(decision ?? "", /Editing is paused/);
  }
});

test("residual writers block enter and discard", async (t) => {
  const { session } = fixture(t);
  let busy = true;
  const controls = createWorktreeAgentControls(session, {
    writersBusy: () => busy,
    requestUserInput: async ([q]) => choose(q, "keep"),
  })!;
  await assert.rejects(
    () => controls.runCommand("enter"),
    /Wait for command jobs/,
  );

  busy = false;
  await controls.runCommand("enter");
  assert.equal(activeWorktree(session)?.state, "work");

  busy = true;
  await assert.rejects(
    () => controls.runCommand("discard"),
    /Wait for command jobs/,
  );
});

test("Changes requires a verified active checkout and reflects live edits in work and confirm_discard", async (t) => {
  const { repo, session } = fixture(t);
  assert.equal(await readWorktreeChanges(session), undefined);

  const { flow, result: entered } = await enterWorktree(session, repo);
  assert.equal(entered.status, "agent");
  const checkout = String(entered.snapshot.data.checkout);
  writeFileSync(path.join(checkout, "live.txt"), "live edit\n");

  const inWork = await readWorktreeChanges(session);
  assert.ok(inWork);
  assert.equal(inWork.files.length, 1);
  assert.equal(inWork.files[0]?.path, "live.txt");
  assert.match((await inWork.patch(0, 4096)).patch, /\+live edit/);
  assert.equal(
    readWorktreeDocket(session)?.presentation.primaryAction.id,
    "ready",
  );

  // Pause at confirm_discard -> Changes still works
  const discarding = await flow.discard(entered.snapshot);
  const paused = await flow.runner.run(discarding.id, {
    requestUserInput: async () => ({
      status: "cancelled",
      reason: "Cancelled by user.",
    }),
  });
  assert.equal(paused.status, "waiting");
  assert.equal(paused.snapshot.state, "confirm_discard");

  const docket = readWorktreeDocket(session);
  assert.ok(docket);
  assert.equal(docket.presentation.stage, "exit");
  assert.equal(docket.presentation.status, "paused");
  assert.equal(docket.presentation.branch, undefined);
  assert.ok(docket.presentation.actions.includes("changes"));

  const inExit = await readWorktreeChanges(session);
  assert.ok(inExit);
  assert.equal(inExit.files[0]?.path, "live.txt");
});

test("resolveWorktreeDir and checkWorktreeOverlap validate unsafe paths, and custom worktreeDir persists", async (t) => {
  const { dir, repo, session } = fixture(t);
  assert.throws(() => resolveWorktreeDir(session, "/"), /overlap/);

  const customDir = path.join(dir, "custom-wt");
  mkdirSync(customDir);
  session.setWorktreeDir(customDir);
  assert.throws(
    () => checkWorktreeOverlap(session, customDir),
    /overlap|inside/i,
  );
  assert.equal(session.getWorktreeDir(), customDir);

  const { result: entered } = await enterWorktree(session, repo);
  assert.equal(entered.status, "agent");
  const checkout = String(entered.snapshot.data.checkout);
  assert.ok(checkout.startsWith(customDir));

  // Verify persisted worktreeDir survives reopening the session
  const reopened = SessionStore.open(session.filePath, {
    sessionsDir: path.dirname(session.filePath),
    repair: false,
    restoreTemp: false,
  });
  assert.equal(reopened.getWorktreeDir(), customDir);
  assert.equal(activeWorktree(reopened)?.data.checkout, checkout);
});

test("markIntegrated cleans up clean worktree while keeping worktree open when extra dirty edits exist", async (t) => {
  const { repo, git, session } = fixture(t);
  const { flow, result: entered } = await enterWorktree(session, repo);
  assert.equal(entered.status, "agent");
  const checkout = String(entered.snapshot.data.checkout);

  writeFileSync(path.join(checkout, "done.txt"), "merged feature\n");
  execFileSync("git", ["-C", checkout, "add", "done.txt"]);
  execFileSync("git", ["-C", checkout, "commit", "-m", "add done"]);
  const commit = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  git("merge", "--ff-only", commit);

  // Uncommitted extra edit blocks clean_integrated and returns cleanly to work
  writeFileSync(path.join(checkout, "dirty.txt"), "uncommitted\n");
  const markedDirty = await flow.markIntegrated(
    entered.snapshot,
    "Landed",
    undefined,
    {
      landedCommit: commit,
    },
  );
  const source: ReplyWorkspace = {
    version: 1,
    kind: "worktree",
    flowId: entered.snapshot.id,
    repository: repo,
    checkout,
  };
  assert.equal(markedDirty.state, "clean_integrated");
  assert.equal(await verifyReplyWorktree(session, source), false);
  const blockedDirty = await flow.runner.run(markedDirty.id);
  assert.equal(blockedDirty.status, "agent");
  assert.equal(blockedDirty.snapshot.state, "work");
  assert.equal(existsSync(checkout), true);

  // Removing dirty file allows clean_integrated to clean up and end in merged
  rmSync(path.join(checkout, "dirty.txt"));
  const cleanNext = await flow.markIntegrated(
    blockedDirty.snapshot,
    "Landed",
    undefined,
    { landedCommit: commit },
  );
  const cleaned = await flow.runner.run(cleanNext.id);
  assert.equal(cleaned.status, "ended");
  assert.equal(cleaned.snapshot.state, "merged");
  assert.equal(await verifyReplyWorktree(session, source), false);
  assert.equal(existsSync(path.dirname(checkout)), false);
  assert.equal(existsSync(checkout), false);
  assert.equal(activeWorktree(session), undefined);
});
