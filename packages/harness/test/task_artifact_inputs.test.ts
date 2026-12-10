import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ToolRegistry } from "@axiom/core";
import { SessionStore } from "../src/session/session.ts";
import { readRequiredArtifacts } from "../src/tasks/task_acceptance.ts";
import {
  TaskGraphScheduler,
  type TaskDefinition,
  type TaskGraphSnapshot,
} from "../src/tasks/task_graph.ts";
import { createTaskRunner } from "../src/tasks/task_runner.ts";
import { createTaskVerifier } from "../src/tasks/task_verifier.ts";
import { createTaskGraphTools } from "../src/tools/control/task_graph.ts";

function fixture(t: TestContext) {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-artifact-inputs-")),
  );
  const sessionsDir = path.join(root, "sessions");
  const parent = SessionStore.create({
    connectedDirs: [root],
    sessionsDir,
    modelId: "test-model",
    permission: "read-write",
  });
  const scope = { connectedDirs: [root], tempDir: parent.header.tempDir };
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(scope.tempDir, { recursive: true, force: true });
  });
  return { root, sessionsDir, parent, scope };
}

function task(id: string, files: string[] = []): TaskDefinition {
  return {
    id,
    goal: `Run ${id}`,
    inputs: [],
    dependsOn: [],
    deliverable: "Report",
    acceptance: ["Check the artifact"],
    verification: ["Read it"],
    writeScope: files,
    requiredArtifacts: files,
  };
}

function references(graph: TaskGraphSnapshot) {
  const producer = graph.tasks[0]!;
  return producer.evidence!.artifacts.map((artifact) => ({
    graphId: graph.id,
    taskId: producer.id,
    ...artifact,
  }));
}

test("dispatch rechecks earlier artifact inputs after hashing the whole set", async (t) => {
  const { root, parent, scope } = fixture(t);
  const first = path.join(root, "first.txt");
  const second = path.join(root, "second.txt");
  for (const file of [first, second]) writeFileSync(file, "accepted\n");
  const started: string[] = [];
  const scheduler = new TaskGraphScheduler(
    parent,
    scope,
    1,
    async (_graph, node) => {
      started.push(node.id);
      return {
        result: "done",
        evidence: {
          artifacts: await readRequiredArtifacts(scope, node),
          checks: [],
        },
      };
    },
  );
  const source = await scheduler.wait(
    scheduler.submit([task("producer", [first, second])], "source").id,
  );
  const originalOpen = fs.open;
  const open = t.mock.method(
    fs,
    "open",
    (...args: Parameters<typeof fs.open>) => {
      if (args[0] === second) writeFileSync(first, "changed before launch\n");
      return originalOpen(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    const graph = scheduler.submit(
      [
        {
          ...task("consumer"),
          artifactInputs: references(source),
        },
      ],
      "consumer",
    );
    const ended = await scheduler.wait(graph.id);
    assert.equal(
      open.mock.calls.filter(({ arguments: args }) => args[0] === second)
        .length,
      1,
    );
    assert.equal(ended.status, "failed");
    assert.match(
      ended.tasks[0]!.error!,
      /Artifact input changed during verification: .*first\.txt/,
    );
    assert.deepEqual(started, ["producer"]);
  } finally {
    open.mock.restore();
    syncBuiltinESMExports();
  }
});

test("cross-graph inputs accept the absolute path returned by acceptance evidence", async (t) => {
  const { root, parent, scope } = fixture(t);
  const relative = path.join("a".repeat(240), "b".repeat(240), "asset.txt");
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "accepted\n");
  const scheduler = new TaskGraphScheduler(
    parent,
    scope,
    1,
    async (_graph, node) => ({
      result: "done",
      evidence: {
        artifacts: await readRequiredArtifacts(scope, node),
        checks: [],
      },
    }),
  );
  const source = await scheduler.wait(
    scheduler.submit([task("producer", [relative])], "source").id,
  );
  const artifactInputs = references(source);
  assert.ok(artifactInputs[0]!.path.length > 500);
  const extra = path.join(root, "extra");
  mkdirSync(extra);
  scope.connectedDirs.push(extra);
  const registry = new ToolRegistry();
  for (const tool of createTaskGraphTools(scheduler)) registry.register(tool);
  const submitted = await registry.execute(
    "submit_graph",
    JSON.stringify({ tasks: [{ ...task("consumer"), artifactInputs }] }),
    { ...scope, callId: "consumer", turn: 1 },
  );
  assert.equal(
    submitted.result.isError,
    undefined,
    String(submitted.result.content),
  );
  const ended = await scheduler.wait(
    JSON.parse(submitted.result.content as string).id,
  );
  assert.equal(ended.status, "completed");
  assert.deepEqual(ended.tasks[0]!.artifactInputs, artifactInputs);
});

function reply(output: unknown[]) {
  return new Response(
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        status: "completed",
        output,
        usage: { input_tokens: 3, output_tokens: 3 },
      },
    })}\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

for (const fromScratch of [true, false]) {
  test(
    fromScratch
      ? "an artifact reference stages only the declared file from parent scratch"
      : "verify_task reruns a cached check after a cross-graph input changes",
    async (t) => {
      const { root, parent, scope, sessionsDir } = fixture(t);
      const sourceFile = path.join(
        fromScratch ? scope.tempDir : root,
        "asset.txt",
      );
      const sibling = path.join(scope.tempDir, "private-note.txt");
      writeFileSync(sourceFile, "accepted\n");
      writeFileSync(sibling, "unrelated parent data\n");
      let copiedPath: string | undefined;
      const runner = createTaskRunner({
        parent,
        model: () => ({
          id: "test-model",
          baseUrl: "https://example.test/v1",
          apiKey: "key",
        }),
        tools: { virtualized: true },
      });
      t.mock.method(
        globalThis,
        "fetch",
        async (_url: unknown, init?: RequestInit) => {
          const { input } = JSON.parse(String(init?.body));
          if (fromScratch) {
            const output = input.findLast(
              (item: { type?: string }) => item.type === "function_call_output",
            );
            if (!output) {
              const prompt = input.find(
                (item: { role?: string }) => item.role === "user",
              ).content;
              copiedPath =
                /Cross-graph artifact inputs:\n(.+) · [a-f0-9]{64}/.exec(
                  prompt,
                )?.[1];
              assert.ok(copiedPath);
              assert.notEqual(copiedPath, sourceFile);
              return reply([
                {
                  type: "function_call",
                  call_id: "read-artifacts",
                  name: "read",
                  arguments: JSON.stringify({
                    files: [copiedPath, sourceFile, sibling].map((path) => ({
                      path,
                    })),
                  }),
                },
              ]);
            }
            assert.match(
              output.output,
              /lines 1-2 of 2[^\n]*format=raw\]\naccepted\n/,
            );
            assert.equal(
              output.output.match(/outside connected directories/g)?.length,
              2,
            );
            assert.doesNotMatch(output.output, /unrelated parent data/);
          }
          return reply([
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Verified input." }],
            },
          ]);
        },
      );
      const scheduler = new TaskGraphScheduler(
        parent,
        scope,
        1,
        async (graph, node, ...args) =>
          node.id === "producer"
            ? {
                result: "done",
                evidence: {
                  artifacts: await readRequiredArtifacts(scope, node),
                  checks: [],
                },
              }
            : runner(graph, node, ...args),
      );
      const source = await scheduler.wait(
        scheduler.submit([task("producer", [sourceFile])], "source").id,
      );
      const consumer = await scheduler.wait(
        scheduler.submit(
          [
            {
              ...task("consumer"),
              artifactInputs: references(source),
              requiredChecks: [
                { command: 'grep -qx accepted "$AXIOM_ARTIFACT_INPUT_1"' },
              ],
            },
          ],
          "consumer",
        ).id,
      );
      const node = consumer.tasks[0]!;
      assert.equal(node.status, "completed", node.error);
      const child = SessionStore.open(node.sessionPath!, {
        sessionsDir,
        repair: false,
      });
      t.after(() =>
        rmSync(child.header.tempDir, { recursive: true, force: true }),
      );
      assert.deepEqual(child.header.connectedDirs, [root]);
      if (fromScratch) {
        assert.ok(
          copiedPath?.startsWith(realpathSync(child.header.tempDir) + path.sep),
        );
        assert.equal(readFileSync(copiedPath!, "utf8"), "accepted\n");
      }
      const verify = createTaskVerifier({ parent, virtualized: true });
      const before = await scheduler.verifyTask(
        consumer.id,
        node.id,
        verify,
        1,
      );
      assert.equal(before.checks[0]?.status, "reused");
      writeFileSync(sourceFile, "changed\n");
      const after = await scheduler.verifyTask(consumer.id, node.id, verify, 2);
      assert.equal(after.checks[0]?.status, "failed");
      if (fromScratch) {
        assert.match(
          after.checks[0]?.error ?? "",
          /Artifact input version changed/,
        );
      } else {
        assert.ok(after.checks[0]?.callId);
        assert.notEqual(after.checks[0]?.callId, before.checks[0]?.callId);
        assert.match(after.checks[0]?.error ?? "", /exit code 1/);
      }
      assert.deepEqual(
        scheduler.get(consumer.id).tasks[0]!.evidence?.checks,
        [],
      );
    },
  );
}
