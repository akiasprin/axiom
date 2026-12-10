import assert from "node:assert/strict";
import test from "node:test";
import type { TaskGraphSnapshot, TaskLiveInfo } from "@axiom/harness";
import { formatBridgeTaskGraphs } from "../src/session_history.ts";

function plainGraph(): TaskGraphSnapshot {
  return {
    id: "graph_plain",
    callId: "call_plain",
    revision: 2,
    definitionRevision: 1,
    promptNumber: 1,
    createdAt: "2026-12-16T00:00:00.000Z",
    status: "running",
    tasks: [
      {
        id: "done",
        goal: "Finish",
        dependsOn: [],
        inputs: [],
        deliverable: "Result",
        writeScope: [],
        acceptance: [],
        verification: [],
        status: "completed",
        result: "ok",
      },
      {
        id: "next",
        goal: "Continue",
        dependsOn: ["done"],
        inputs: [],
        deliverable: "Result",
        writeScope: [],
        acceptance: [],
        verification: [],
        status: "running",
        blocker: { id: "0123456789abcdef", question: "Which one?" },
      },
    ],
  };
}

test("formatBridgeTaskGraphs output is unchanged without timing or live data", () => {
  // The byte-exact output of graphs that carry none of the newer fields.
  const expected =
    '[{"id":"graph_plain","status":"running","createdAt":"2026-12-16T00:00:00.000Z","revision":2,"nodes":[' +
    '{"id":"done","label":"Finish","status":"completed","dependsOn":[],"deliverable":"Result","summary":"ok"},' +
    '{"id":"next","label":"Continue","status":"running","dependsOn":["done"],"deliverable":"Result",' +
    '"blocker":{"id":"0123456789abcdef","question":"Which one?","status":"needs_reply"}}]}]';
  assert.equal(
    JSON.stringify(formatBridgeTaskGraphs([plainGraph()])),
    expected,
  );
  assert.equal(
    JSON.stringify(
      formatBridgeTaskGraphs([plainGraph()], {
        task: () => undefined,
        blockerAskedAt: () => undefined,
      }),
    ),
    expected,
  );
  assert.equal(formatBridgeTaskGraphs([], { slots: 2 }), undefined);
});

test("formatBridgeTaskGraphs emits timing, transcript and live task data", () => {
  const graph = plainGraph();
  graph.tasks[0] = {
    ...graph.tasks[0]!,
    resultTruncated: true,
    startedAt: "2026-12-16T00:01:00.000Z",
    finishedAt: "2026-12-16T00:03:00.000Z",
    sessionPath: "/home/me/.axiom/sessions/.agents/s1/graph_plain-done.jsonl",
  };
  graph.tasks[1] = {
    ...graph.tasks[1]!,
    startedAt: "2026-12-16T00:03:01.000Z",
  };
  const base = Date.parse("2026-12-16T00:03:02.000Z");
  const live: Record<string, TaskLiveInfo> = {
    done: { activity: [], toolCalls: 3, model: "child-model" },
    next: {
      activity: Array.from({ length: 9 }, (_, index) => ({
        at: base + index * 1000,
        kind: index % 2 ? ("read" as const) : ("exec" as const),
        text: `Step ${index}`,
      })),
      toolCalls: 9,
      model: "child-model",
      modelRequests: 4,
      turns: 3,
      outputTokens: 1240,
    },
  };
  const [formatted] = formatBridgeTaskGraphs([graph], {
    slots: 3,
    task: (graphId, taskId) =>
      graphId === "graph_plain" ? live[taskId] : undefined,
    blockerAskedAt: (id) =>
      id === "0123456789abcdef" ? "2026-12-16T00:04:00.000Z" : undefined,
  })!;
  assert.equal(formatted!.slots, 3);
  const [done, next] = formatted!.nodes;
  assert.deepEqual(done, {
    id: "done",
    label: "Finish",
    status: "completed",
    dependsOn: [],
    deliverable: "Result",
    summary: "ok",
    resultTruncated: true,
    startedAt: "2026-12-16T00:01:00.000Z",
    finishedAt: "2026-12-16T00:03:00.000Z",
    transcript: "graph_plain-done.jsonl",
    toolCalls: 3,
    model: "child-model",
  });
  assert.equal(next!.startedAt, "2026-12-16T00:03:01.000Z");
  assert.equal(next!.finishedAt, undefined);
  assert.equal(next!.transcript, undefined);
  assert.deepEqual(next!.blocker, {
    id: "0123456789abcdef",
    question: "Which one?",
    status: "needs_reply",
    askedAt: "2026-12-16T00:04:00.000Z",
  });
  // At most eight activities, oldest first, with ISO times.
  assert.deepEqual(
    next!.activity,
    Array.from({ length: 8 }, (_, offset) => {
      const index = offset + 1;
      return {
        at: new Date(base + index * 1000).toISOString(),
        kind: index % 2 ? "read" : "exec",
        text: `Step ${index}`,
      };
    }),
  );
  assert.equal(next!.toolCalls, 9);
  assert.equal(next!.modelRequests, 4);
  assert.equal(next!.turns, 3);
  assert.equal(next!.outputTokens, 1240);
  assert.equal(next!.model, "child-model");
});

test("formatBridgeTaskGraphs preserves full task metadata, blocker status, messages, and evidence", () => {
  const longGoal =
    "Audit bridge session protocol and expand task graph node fields so WebUI displays full task context matching TUI";
  const longResult = "R".repeat(6_000);
  const graph: TaskGraphSnapshot = {
    id: "graph_1",
    callId: "call_1",
    revision: 4,
    definitionRevision: 1,
    promptNumber: 2,
    createdAt: "2026-12-13T04:00:00.000Z",
    status: "running",
    persistenceError: "disk full",
    tasks: [
      {
        id: "t_root",
        goal: "Inspect protocol",
        dependsOn: [],
        inputs: ["packages/bridge/src/protocol.ts"],
        deliverable: "Protocol diff",
        writeScope: ["packages/bridge/src/protocol.ts"],
        acceptance: ["Backward compatible optional fields"],
        verification: ["npm run typecheck"],
        requiredArtifacts: ["packages/bridge/src/protocol.ts"],
        requiredChecks: [
          { command: "npm run typecheck", cwd: "packages/bridge" },
        ],
        status: "completed",
        result: longResult,
        evidence: {
          artifacts: [
            {
              path: "packages/bridge/src/protocol.ts",
              revision: "abcdef123456",
            },
          ],
          checks: [
            {
              command: "npm run typecheck",
              cwd: "packages/bridge",
              callId: "c1",
              exitCode: 0,
            },
          ],
        },
      },
      {
        id: "t_ui",
        goal: longGoal,
        dependsOn: ["t_root"],
        inputs: ["packages/bridge/web/app.js"],
        deliverable: "Upgraded DAG inspector",
        writeScope: [
          "packages/bridge/web/app.js",
          "packages/bridge/web/app.css",
        ],
        acceptance: ["Shows blocker and dependencies"],
        verification: ["node --test packages/bridge/test/webui.test.ts"],
        status: "running",
        retryId: "retry_2",
        previousError: "Previous run timed out",
        blocker: {
          id: "blk_1",
          question: "Should task specs start collapsed?",
          retryId: "retry_2",
        },
        messages: [
          {
            id: "m_old",
            callId: "c_old",
            retryId: "retry_1",
            preview: "Old attempt note",
            replyTo: { id: "earlier", question: "Which file?" },
            status: "delivered",
          },
          {
            id: "m_new",
            callId: "c_new",
            retryId: "retry_2",
            preview: "Focus on parity with TUI",
            status: "queued",
          },
        ],
      },
    ],
  };

  const formatted = formatBridgeTaskGraphs([graph]);
  assert.ok(formatted);
  assert.equal(formatted.length, 1);

  const [out] = formatted;
  assert.equal(out.id, "graph_1");
  assert.equal(out.revision, 4);
  assert.equal(out.createdAt, "2026-12-13T04:00:00.000Z");
  assert.equal(out.persistenceError, "disk full");

  const [rootNode, uiNode] = out.nodes;
  assert.equal(rootNode.label, "Inspect protocol");
  assert.equal(rootNode.goal, undefined);
  assert.equal(rootNode.summary?.length, 6_000);
  assert.equal(rootNode.deliverable, "Protocol diff");
  assert.deepEqual(rootNode.evidence?.artifacts, [
    { path: "packages/bridge/src/protocol.ts", revision: "abcdef123456" },
  ]);
  assert.deepEqual(rootNode.evidence?.checks, [
    { command: "npm run typecheck", cwd: "packages/bridge", exitCode: 0 },
  ]);

  assert.equal(uiNode.label.length, 60);
  assert.ok(uiNode.label.endsWith("…"));
  assert.equal(uiNode.goal, longGoal);
  assert.equal(uiNode.retryId, "retry_2");
  assert.equal(uiNode.previousError, "Previous run timed out");
  assert.deepEqual(uiNode.blocker, {
    id: "blk_1",
    question: "Should task specs start collapsed?",
    status: "needs_reply",
  });
  assert.deepEqual(uiNode.messages, [
    {
      id: "m_new",
      status: "queued",
      preview: "Focus on parity with TUI",
    },
    {
      id: "m_old",
      status: "delivered",
      preview: "Old attempt note",
      replyTo: { id: "earlier", question: "Which file?" },
      previousAttempt: true,
    },
  ]);
});
