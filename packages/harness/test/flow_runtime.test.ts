import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { FlowDefinition } from "../src/flow/definition.ts";
import { FlowRunner, type FlowBindings } from "../src/flow/runtime.ts";
import type { FlowQuestion } from "../src/flow/state.ts";
import { SessionStore } from "../src/session/session.ts";

function lockedSession(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "axiom-flow-"));
  let session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test",
    permission: "read-write",
    sessionsDir: root,
    writer: true,
  });
  t.after(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  return {
    session,
    reopen() {
      session.close();
      session = SessionStore.open(session.filePath, {
        sessionsDir: root,
        writer: true,
      });
      return session;
    },
  };
}

const emptyBindings: FlowBindings = {
  actions: {},
  requirements: {},
  questions: {},
  commandScopes: {},
  decoders: {},
};

const approvalDefinition: FlowDefinition = {
  id: "release-approval",
  version: 1,
  initial: "review",
  states: {
    review: {
      type: "agent",
      stage: "review",
      handler: "reviewRelease",
      scope: "review",
      on: { revise: "review", requestApproval: "approval" },
    },
    approval: {
      type: "command",
      stage: "approval",
      command: {
        tool: "request_user_input",
        args: { questions: { from: "releaseApproval" } },
        decode: "request_user_input_choice",
      },
      on: { approved: "release", declined: "declined" },
    },
    release: {
      type: "action",
      stage: "release",
      handler: "applyRelease",
      on: { applied: "done" },
    },
    done: { type: "end", outcome: "applied" },
    declined: { type: "end", outcome: "declined" },
  },
};

const approvalPrompt: FlowQuestion = {
  question: {
    id: "release_approval",
    header: "Release",
    question: "Approve the proposed release?",
    options: [
      { id: "approve", label: "Approve", description: "Apply this release." },
      { id: "decline", label: "Decline", description: "End this release." },
    ],
  },
  options: {
    approve: {
      event: "approved",
      data: { approvedCandidate: "issued-candidate" },
    },
    decline: { event: "declined" },
  },
};

test("a pending approval keeps its originally bound options across cancellation, unavailable input, and reopen", async (t) => {
  const { session, reopen } = lockedSession(t);
  const releases: unknown[] = [];
  const bindings: FlowBindings = {
    ...emptyBindings,
    questions: { releaseApproval: () => approvalPrompt },
    actions: {
      applyRelease: {
        run: ({ snapshot }) => {
          releases.push(snapshot.data.approvedCandidate);
          return { event: "applied" };
        },
      },
    },
  };
  let runner = new FlowRunner(
    approvalDefinition,
    session.getFlowJournal(),
    bindings,
  );
  session.appendItems(
    [{ role: "user", content: "Review the release" }],
    "user_prompt",
  );
  const { id, revision } = runner.start({ project: "example" });
  await runner.acceptAgentResult(id, revision, { event: "requestApproval" });

  const pending = await runner.run(id, {
    requestUserInput: async (questions) => {
      assert.deepEqual(questions, [approvalPrompt.question]);
      assert.deepEqual(runner.get(id).pending, {
        kind: "question",
        prompt: approvalPrompt,
      });
      return { status: "cancelled", reason: "User dismissed the prompt." };
    },
  });
  assert.equal(pending.status, "waiting");
  assert.equal(pending.reason, "User dismissed the prompt.");

  const resumed = reopen();
  runner = new FlowRunner(approvalDefinition, resumed.getFlowJournal(), {
    ...bindings,
    questions: {
      releaseApproval: () =>
        assert.fail("A saved question was reissued with new bindings"),
    },
  });
  assert.deepEqual(runner.get(id), pending.snapshot);
  const unavailable = await runner.run(id);
  assert.equal(unavailable.status, "waiting");
  assert.match(unavailable.reason, /unavailable/i);
  assert.deepEqual(unavailable.snapshot, pending.snapshot);
  assert.deepEqual(releases, []);

  const approved = await runner.run(id, {
    requestUserInput: async (questions) => {
      assert.deepEqual(questions, [approvalPrompt.question]);
      return {
        status: "answered",
        answers: [{ id: "release_approval", selected: ["approve"] }],
      };
    },
  });
  assert.equal(approved.status, "ended");
  assert.equal(approved.outcome, "applied");
  assert.equal(approved.snapshot.pending, undefined);
  assert.deepEqual(approved.snapshot.data, {
    project: "example",
    approvedCandidate: "issued-candidate",
  });
  assert.deepEqual(releases, ["issued-candidate"]);

  assert.equal(resumed.rewindToUserMessage(1).removedItems, 1);
  assert.deepEqual(resumed.getUserPrompts(), []);
  const afterRewind = reopen();
  assert.deepEqual(afterRewind.getFlowJournal().list(), [approved.snapshot]);
  runner = new FlowRunner(
    approvalDefinition,
    afterRewind.getFlowJournal(),
    bindings,
  );
  assert.deepEqual(await runner.run(id), approved);
  assert.deepEqual(releases, ["issued-candidate"]);
});

test("an agent result or custom text cannot fabricate an approval", async (t) => {
  const { session } = lockedSession(t);
  const applyRelease = t.mock.fn(() => ({ event: "applied" }));
  const runner = new FlowRunner(approvalDefinition, session.getFlowJournal(), {
    ...emptyBindings,
    questions: { releaseApproval: () => approvalPrompt },
    actions: { applyRelease: { run: applyRelease } },
  });
  const { id } = runner.start();
  const review = await runner.run(id);
  assert.equal(review.status, "agent");
  const revised = await runner.acceptAgentResult(id, review.snapshot.revision, {
    event: "revise",
  });
  assert.equal(revised.state, "review");
  const savedReview = runner.get(id);
  await assert.rejects(
    runner.acceptAgentResult(id, review.snapshot.revision, {
      event: "requestApproval",
    }),
    /stale/i,
  );
  assert.deepEqual(runner.get(id), savedReview);

  const approval = await runner.acceptAgentResult(id, revised.revision, {
    event: "requestApproval",
  });
  const custom = await runner.run(id, {
    requestUserInput: async () => ({
      status: "answered",
      answers: [
        { id: "release_approval", selected: [], customText: "approve" },
      ],
    }),
  });
  assert.equal(custom.status, "waiting");
  assert.equal(custom.snapshot.state, "approval");
  assert.equal(custom.snapshot.pending?.kind, "question");
  assert.equal(custom.snapshot.lastEvent, approval.lastEvent);
  assert.deepEqual(custom.snapshot.data, {});
  await assert.rejects(
    runner.acceptAgentResult(id, custom.snapshot.revision, {
      event: "approved",
      data: { approvedCandidate: "fabricated-candidate" },
    }),
    /agent step/i,
  );
  assert.deepEqual(runner.get(id), custom.snapshot);
  assert.equal(applyRelease.mock.callCount(), 0);
});

const commandDefinition: FlowDefinition = {
  id: "check-release",
  version: 1,
  initial: "check",
  states: {
    check: {
      type: "command",
      stage: "check",
      scope: "workspace",
      command: {
        argv: ["check-release", { from: "candidate.name" }],
        cwd: { from: "workspace.cwd" },
        timeout_ms: 1000,
        decode: "checkOutput",
        exits: { "0": "passed" },
        otherwise: "failed",
      },
      on: { passed: "ready", failed: "failed" },
    },
    ready: { type: "end", outcome: "ready" },
    failed: { type: "end", outcome: "failed" },
  },
};

test("command and decoder failures follow the configured failed event", async (t) => {
  const cases = [
    {
      name: "unmapped command exit",
      execute: () => ({
        exitCode: 2,
        stdout: "",
        stderr: "release check failed",
      }),
      decode: () => undefined,
      detail: /release check failed/,
    },
    {
      name: "command scope throws",
      execute: () => {
        throw new Error("could not start command");
      },
      decode: () => undefined,
      detail: /could not start command/,
    },
    {
      name: "decoder rejects malformed output",
      execute: () => ({ exitCode: 0, stdout: "invalid", stderr: "" }),
      decode: () => {
        throw new Error("malformed check output");
      },
      detail: /malformed check output/,
    },
    {
      name: "decoder returns invalid Flow data",
      execute: () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      decode: () => ({ score: NaN }),
      detail: /JSON values/,
    },
  ];
  for (const { name, execute, decode, detail } of cases) {
    await t.test(name, async (subtest) => {
      const { session, reopen } = lockedSession(subtest);
      const data = {
        candidate: { name: "candidate 1" },
        workspace: { cwd: session.connectedDirs[0]! },
      };
      const bindings: FlowBindings = {
        ...emptyBindings,
        commandScopes: {
          workspace: (invocation) => {
            assert.deepEqual(invocation, {
              argv: ["check-release", "candidate 1"],
              cwd: data.workspace.cwd,
              timeoutMs: 1000,
            });
            return execute();
          },
        },
        decoders: { checkOutput: decode },
      };
      const runner = new FlowRunner(
        commandDefinition,
        session.getFlowJournal(),
        bindings,
      );
      const { id } = runner.start(data);
      const result = await runner.run(id);
      assert.equal(result.status, "ended");
      assert.equal(result.outcome, "failed");
      assert.equal(result.snapshot.lastEvent, "failed");
      assert.match(result.snapshot.detail ?? "", detail);
      assert.deepEqual(result.snapshot.data, data);
      assert.deepEqual(reopen().getFlowJournal().get(id), result.snapshot);
    });
  }
});

const actionDefinition: FlowDefinition = {
  id: "apply-release",
  version: 1,
  initial: "release",
  states: {
    release: {
      type: "action",
      stage: "release",
      handler: "applyRelease",
      requires: ["canRelease"],
      on: { applied: "done", declined: "declined" },
    },
    done: { type: "end", outcome: "applied" },
    declined: { type: "end", outcome: "declined" },
  },
};

test("a declined requirement stops an action before it starts", async (t) => {
  const { session } = lockedSession(t);
  const applyRelease = t.mock.fn(() => ({ event: "applied" }));
  const runner = new FlowRunner(actionDefinition, session.getFlowJournal(), {
    ...emptyBindings,
    requirements: {
      canRelease: () => ({
        event: "declined",
        detail: "Release authority declined.",
      }),
    },
    actions: { applyRelease: { run: applyRelease } },
  });
  const { id } = runner.start();
  const result = await runner.run(id);
  assert.equal(result.status, "ended");
  assert.equal(result.outcome, "declined");
  assert.equal(result.snapshot.lastEvent, "declined");
  assert.equal(result.snapshot.detail, "Release authority declined.");
  assert.equal(result.snapshot.pending, undefined);
  assert.equal(applyRelease.mock.callCount(), 0);
});

test("interrupted actions and actions with an unknown effect require an explicit resume handler", async (t) => {
  for (const interruption of ["before invocation", "after an unknown effect"]) {
    await t.test(interruption, async (subtest) => {
      const { session, reopen } = lockedSession(subtest);
      const controller = new AbortController();
      const beforeInvocation = interruption === "before invocation";
      const applyRelease = subtest.mock.fn(() => {
        throw new Error("Release effect is unknown.");
      });
      const bindings: FlowBindings = {
        ...emptyBindings,
        requirements: { canRelease: () => true },
        actions: { applyRelease: { run: applyRelease } },
      };
      const runner = new FlowRunner(
        actionDefinition,
        session.getFlowJournal(),
        bindings,
      );
      const { id } = runner.start();
      const interrupted = await runner.run(
        id,
        beforeInvocation
          ? {
              signal: controller.signal,
              onState: ({ pending }) => {
                if (pending?.kind === "action") controller.abort();
              },
            }
          : {},
      );
      assert.equal(
        interrupted.status,
        beforeInvocation ? "cancelled" : "blocked",
      );
      const pending = interrupted.snapshot.pending;
      assert.equal(pending?.kind, "action");
      const runCount = beforeInvocation ? 0 : 1;
      assert.equal(applyRelease.mock.callCount(), runCount);

      const reopened = reopen();
      const journal = reopened.getFlowJournal();
      const withoutResume = new FlowRunner(actionDefinition, journal, bindings);
      assert.deepEqual(withoutResume.get(id), interrupted.snapshot);
      const blocked = await withoutResume.run(id);
      assert.equal(blocked.status, "blocked");
      assert.match(blocked.reason, /reconciliation/i);
      assert.deepEqual(blocked.snapshot.pending, pending);
      assert.equal(applyRelease.mock.callCount(), runCount);

      const reconciled = new FlowRunner(actionDefinition, journal, {
        ...bindings,
        actions: {
          applyRelease: {
            run: applyRelease,
            resume: ({ snapshot }, operationId) => {
              assert.equal(operationId, pending.operationId);
              assert.deepEqual(snapshot.pending, pending);
              return {
                event: "applied",
                data: { reconciledOperation: operationId },
              };
            },
          },
        },
      });
      const finished = await reconciled.run(id);
      assert.equal(finished.status, "ended");
      assert.equal(finished.outcome, "applied");
      assert.equal(finished.snapshot.pending, undefined);
      assert.equal(
        finished.snapshot.data.reconciledOperation,
        pending.operationId,
      );
      assert.equal(applyRelease.mock.callCount(), runCount);
      assert.deepEqual(reopen().getFlowJournal().get(id), finished.snapshot);
    });
  }
});
