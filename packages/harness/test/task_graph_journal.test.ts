import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SessionStore } from "../src/session/session.ts";
import type { SessionRecord } from "../src/session/session_records.ts";
import type { TaskGraphSnapshot, TaskNode } from "../src/tasks/task_graph.ts";

const model = { id: "test", baseUrl: "https://example.test/v1" };
const createdAt = "2026-01-01T00:00:00.000Z";
const longInput = "Large definition data. ".repeat(150).trim();
const longResult = "Child outcome. ".repeat(350).trim();
const evidence = {
  artifacts: [{ path: "artifact.txt", revision: "updated" }],
  checks: [
    {
      command: "npm test",
      cwd: "/workspace",
      callId: "check-1",
      exitCode: 0 as const,
    },
  ],
};

function task(id: string, dependsOn: string[] = []): TaskNode {
  return {
    id,
    goal: `Finish ${id}`,
    dependsOn,
    inputs: [longInput],
    deliverable: "An artifact",
    writeScope: [],
    acceptance: ["Test passes"],
    verification: ["npm test"],
    status: dependsOn.length ? "blocked" : "ready",
  };
}

function fixture(t: TestContext) {
  const sessionsDir = mkdtempSync(
    path.join(os.tmpdir(), "axiom-task-graph-journal-"),
  );
  const session = SessionStore.create({
    connectedDirs: [sessionsDir],
    modelId: model.id,
    permission: "read-write",
    sessionsDir,
  });
  t.after(() => {
    session.close();
    rmSync(sessionsDir, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });
  session.appendItems(
    [{ role: "user", content: "Submit a graph" }],
    "user_prompt",
  );
  const initial: TaskGraphSnapshot = {
    id: "0123456789abcdef",
    callId: "submit-graph-1",
    revision: 1,
    definitionRevision: 1,
    promptNumber: 1,
    createdAt,
    status: "running",
    tasks: [task("first"), task("second", ["first"])],
  };
  const read = () => readFileSync(session.filePath, "utf8");
  const open = (repair = false) => {
    const store = SessionStore.open(session.filePath, {
      sessionsDir,
      repair,
      writer: repair,
    });
    if (repair) t.after(() => store.close());
    return store;
  };
  return { session, initial, read, open };
}

test("task result truncation survives journal replay and clears on retry", (t) => {
  const { session, initial, open } = fixture(t);
  session.appendTaskGraph(initial);
  const finished: TaskGraphSnapshot = {
    ...initial,
    revision: 2,
    tasks: [
      {
        ...initial.tasks[0]!,
        status: "completed",
        result: longResult,
        resultTruncated: true,
      },
      initial.tasks[1]!,
    ],
  };
  session.appendTaskGraph(finished, "state");
  assert.deepEqual(open().getTaskGraphs(), [finished]);
  const retry = { ...initial, revision: 3 };
  session.appendTaskGraph(retry, "state");
  assert.deepEqual(open().getTaskGraphs(), [retry]);
});

test("attempt start and finish times survive journal replay and clear on retry", (t) => {
  const { session, initial, read, open } = fixture(t);
  const startedAt = "2026-01-01T00:01:00.000Z";
  const finishedAt = "2026-01-01T00:02:30.000Z";
  session.appendTaskGraph(initial);
  const running: TaskGraphSnapshot = {
    ...initial,
    revision: 2,
    tasks: [
      { ...initial.tasks[0]!, status: "running", startedAt },
      initial.tasks[1]!,
    ],
  };
  session.appendTaskGraph(running, "state");
  const finished: TaskGraphSnapshot = {
    ...running,
    revision: 3,
    tasks: [
      {
        ...running.tasks[0]!,
        status: "failed",
        error: "Broken",
        finishedAt,
      },
      { ...initial.tasks[1]!, status: "cancelled" },
    ],
    status: "failed",
  };
  session.appendTaskGraph(finished, "state");
  const states = read()
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as SessionRecord)
    .filter((record) => record.type === "task_graph_state");
  assert.deepEqual(
    states.map((record) => record.tasks[0]),
    [
      { id: "first", status: "running", startedAt },
      { id: "first", status: "failed", error: "Broken", finishedAt },
    ],
  );
  assert.deepEqual(open().getTaskGraphs(), [finished]);

  const retried: TaskGraphSnapshot = {
    ...finished,
    revision: 4,
    status: "running",
    tasks: [
      {
        ...initial.tasks[0]!,
        previousError: "Broken",
        startedAt: undefined,
        finishedAt: undefined,
      },
      initial.tasks[1]!,
    ],
  };
  session.appendTaskGraph(retried, "state");
  const [reloaded] = open().getTaskGraphs();
  assert.equal(reloaded!.tasks[0]!.startedAt, undefined);
  assert.equal(reloaded!.tasks[0]!.finishedAt, undefined);
  assert.equal("startedAt" in reloaded!.tasks[0]!, false);
  assert.deepEqual(reloaded, {
    ...retried,
    tasks: [
      { ...initial.tasks[0]!, previousError: "Broken" },
      initial.tasks[1]!,
    ],
  });

  // A full snapshot keeps the times of started tasks as written.
  const snapshot: TaskGraphSnapshot = {
    ...finished,
    revision: 5,
    definitionRevision: 5,
  };
  session.appendTaskGraph(snapshot);
  assert.deepEqual(open().getTaskGraphs(), [snapshot]);
});

test("mixed graph records retain full revisions and only write changed runtime fields", (t) => {
  const { session, initial, read, open } = fixture(t);
  const [first, second] = initial.tasks as [TaskNode, TaskNode];
  session.appendTaskGraph(initial);
  assert.deepEqual(open().getTaskGraphs(), [initial]);

  const running: TaskGraphSnapshot = {
    ...initial,
    revision: 2,
    tasks: [{ ...first, status: "running" }, second],
  };
  session.appendTaskGraph(running, "state");
  const childEvidence = structuredClone(evidence);
  const finishedFirst: TaskNode = {
    ...first,
    status: "completed",
    result: longResult,
    sessionPath: "child-first.jsonl",
    evidence: childEvidence,
  };
  const readySecond: TaskNode = { ...second, status: "ready" };
  const progress = {
    ...initial,
    revision: 3,
    tasks: [finishedFirst, readySecond],
  };
  const expectedProgress = structuredClone(progress);
  session.appendTaskGraph(progress, "state");
  childEvidence.artifacts[0]!.revision = "external mutation";
  assert.deepEqual(session.getTaskGraphs(), [expectedProgress]);
  finishedFirst.evidence = structuredClone(evidence);

  session.appendItems(
    [{ role: "user", content: "Revise the remaining task" }],
    "user_prompt",
  );
  const revisedSecond = {
    ...readySecond,
    goal: "Revise the second deliverable",
  };
  const revised = {
    ...progress,
    revision: 4,
    definitionRevision: 4,
    tasks: [finishedFirst, revisedSecond],
  };
  session.appendTaskGraph(revised, "snapshot");
  const failed: TaskGraphSnapshot = {
    ...revised,
    revision: 5,
    status: "failed",
    tasks: [
      finishedFirst,
      {
        ...revisedSecond,
        status: "failed",
        error: "Missing artifact",
        sessionPath: "child-second.jsonl",
      },
    ],
  };
  session.appendTaskGraph(failed, "state");

  const records = read()
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as SessionRecord)
    .filter(
      (record) =>
        record.type === "task_graph" || record.type === "task_graph_state",
    );
  assert.deepEqual(
    records.map((record) =>
      record.type === "task_graph" ? record.graph.revision : record.revision,
    ),
    [1, 2, 3, 4, 5],
  );
  const [submitted, dispatched, completed, revisedRecord, failedRecord] =
    records;
  assert.equal(submitted?.type, "task_graph");
  assert.equal(Object.hasOwn(submitted.graph, "definitionRevision"), false);
  assert.deepEqual({ ...submitted.graph, definitionRevision: 1 }, initial);
  assert.equal(dispatched?.type, "task_graph_state");
  assert.deepEqual(dispatched.tasks, [{ id: "first", status: "running" }]);
  assert.equal(completed?.type, "task_graph_state");
  assert.deepEqual(completed.tasks, [
    {
      id: "first",
      status: "completed",
      result: longResult,
      sessionPath: "child-first.jsonl",
      evidence,
    },
    { id: "second", status: "ready" },
  ]);
  assert.equal(revisedRecord?.type, "task_graph");
  assert.deepEqual({ ...revisedRecord.graph, definitionRevision: 4 }, revised);
  assert.equal(failedRecord?.type, "task_graph_state");
  assert.deepEqual(failedRecord.tasks, [
    {
      id: "second",
      status: "failed",
      error: "Missing artifact",
      sessionPath: "child-second.jsonl",
    },
  ]);
  assert.ok(
    JSON.stringify(failedRecord).length <
      JSON.stringify(revisedRecord).length / 10,
  );
  assert.ok(
    records
      .filter((record) => record.type === "task_graph_state")
      .every((record) => !JSON.stringify(record).includes(longInput)),
  );

  const reopened = open();
  assert.deepEqual(reopened.getTaskGraphs(), [failed]);
  reopened.rewindToUserMessage(2);
  assert.deepEqual(reopened.getTaskGraphs(), [expectedProgress]);
  assert.deepEqual(open().getTaskGraphs(), [expectedProgress]);
});

test("invalid graph state records leave the last valid revision available for replay and rewind", (t) => {
  const { session, initial, open } = fixture(t);
  session.appendTaskGraph(initial);
  session.appendItems(
    [{ role: "user", content: "An internal reminder" }],
    "internal",
  );
  const state = {
    type: "task_graph_state",
    ts: createdAt,
    id: initial.id,
    revision: 2,
    status: "paused",
    tasks: [],
  };
  const invalid = [
    { ...state, id: "abcdef0123456789", revision: 1 },
    { ...state, revision: 1 },
    { ...state, revision: 3 },
    { ...state, status: "unknown" },
    { ...state, tasks: null },
    { ...state, tasks: [null] },
    { ...state, tasks: [{ id: "first", status: "missing" }] },
    {
      ...state,
      tasks: [
        { id: "first", status: "completed" },
        { id: "missing", status: "cancelled" },
      ],
    },
    {
      ...state,
      tasks: [
        { id: "first", result: "x" },
        { id: "first", error: "y" },
      ],
    },
    { ...state, tasks: [{ id: "first", sessionPath: false }] },
    {
      ...state,
      tasks: [{ id: "first", evidence: { artifacts: [null], checks: [] } }],
    },
    { ...state, tasks: [{ id: "first", goal: "Injected definition" }] },
    { ...state, promptNumber: 2 },
    {
      type: "task_graph",
      ts: createdAt,
      graph: { ...initial, revision: 2, promptNumber: 2 },
    },
  ];
  for (const record of invalid)
    appendFileSync(session.filePath, `${JSON.stringify(record)}\n`);
  const clean = open();
  assert.equal(clean.warnings.length, invalid.length);
  assert.deepEqual(clean.getTaskGraphs(), [initial]);

  const paused: TaskGraphSnapshot = {
    ...initial,
    status: "paused",
    revision: 2,
  };
  clean.appendTaskGraph(paused, "state");
  clean.appendItems([{ role: "user", content: "Next prompt" }], "user_prompt");
  clean.appendTaskGraph({ ...paused, status: "running", revision: 3 }, "state");
  const reopened = open();
  assert.equal(reopened.warnings.length, invalid.length);
  assert.deepEqual(reopened.getTaskGraphs(), [
    { ...paused, status: "running", revision: 3 },
  ]);
  reopened.rewindToUserMessage(2);
  assert.deepEqual(reopened.getTaskGraphs(), [paused]);
  assert.deepEqual(open().getTaskGraphs(), [paused]);
});

test("truncated graph state records preserve interrupted submit tool recovery", (t) => {
  const { session, initial, read, open } = fixture(t);
  const { id: requestId } = session.beginModelTurn(model, 1).request;
  const call = {
    id: initial.callId,
    name: "submit_graph",
    argumentsJson: "{}",
  };
  session.saveModelResponse(requestId, {
    output: [
      {
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: call.argumentsJson,
      },
    ],
    text: null,
    toolCalls: [call],
    latencyMs: 1,
    usage: {
      rawPromptTokens: 0,
      netPromptTokens: 0,
      cachedTokens: 0,
      uncachedPromptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      effectiveBilledTokens: 0,
    },
  });
  session.startToolCall(requestId, call.id);
  session.appendTaskGraph(initial);
  const dispatched: TaskGraphSnapshot = {
    ...initial,
    revision: 2,
    tasks: [{ ...initial.tasks[0]!, status: "running" }, initial.tasks[1]!],
  };
  session.appendTaskGraph(dispatched, "state");
  const beforeTail = read();
  appendFileSync(session.filePath, '{"type":"task_graph_state","revision":3');
  assert.deepEqual(open(false).getTaskGraphs(), [dispatched]);
  assert.notEqual(read(), beforeTail);

  const reopened = open(true);
  assert.equal(read(), beforeTail);
  assert.deepEqual(reopened.getTaskGraphs(), [dispatched]);
  assert.equal(reopened.closeInterruptedToolCalls(), 1);
  assert.deepEqual(reopened.getItems().at(-1), {
    type: "function_call_output",
    call_id: initial.callId,
    output: JSON.stringify({
      id: initial.id,
      status: "running",
      tasks: [
        { id: "first", status: "running" },
        { id: "second", status: "blocked" },
      ],
    }),
  });
  assert.deepEqual(open().getItems(), reopened.getItems());
});

test("failed appends preserve the previous graph and can be retried at the same revision", (t) => {
  const { session, initial, read, open } = fixture(t);
  assert.throws(
    () => session.appendTaskGraph(initial, "state"),
    /initial snapshot/,
  );
  const [first, second] = initial.tasks as [TaskNode, TaskNode];
  const populated: TaskGraphSnapshot = {
    ...initial,
    tasks: [
      {
        ...first,
        result: longResult,
        error: "previous error",
        sessionPath: "previous.jsonl",
        evidence,
      },
      second,
    ],
  };
  session.appendTaskGraph(populated);
  assert.throws(
    () => session.appendTaskGraph({ ...initial, revision: 3 }, "state"),
    /Invalid task graph revision/,
  );

  const next = { ...initial, revision: 2 };
  assert.throws(
    () => session.appendTaskGraph({ ...next, definitionRevision: 2 }, "state"),
    /previous graph definition/,
  );
  assert.throws(
    () => session.appendTaskGraph(next, "snapshot"),
    /current definition revision/,
  );
  const priorContents = read();
  const backup = `${session.filePath}.backup`;
  renameSync(session.filePath, backup);
  mkdirSync(session.filePath);
  try {
    assert.throws(() => session.appendTaskGraph(next, "state"), {
      code: "EISDIR",
    });
    assert.deepEqual(session.getTaskGraphs(), [populated]);
  } finally {
    rmSync(session.filePath, { recursive: true });
    renameSync(backup, session.filePath);
  }
  assert.equal(read(), priorContents);
  session.appendTaskGraph(next, "state");
  const record = JSON.parse(read().trimEnd().split("\n").at(-1)!);
  assert.deepEqual(record.tasks, [
    {
      id: "first",
      result: null,
      error: null,
      sessionPath: null,
      evidence: null,
    },
  ]);
  assert.deepEqual(open().getTaskGraphs(), [next]);
});
