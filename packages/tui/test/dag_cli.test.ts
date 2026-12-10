import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  childTaskSessionPath,
  SessionStore,
  extensionStateItem,
  type TaskGraphSnapshot,
} from "@axiom/harness";
import { getGraphRepairConfirmations, sha256 } from "@axiom/harness/tools";
import { main } from "../src/cli.ts";
import {
  graphDetailLines,
  taskPromptLines,
} from "../src/terminal/graph_display.ts";

const workspace = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const cliUrl = pathToFileURL(
  path.join(workspace, "packages/tui/src/cli.ts"),
).href;
const terminalUrl = pathToFileURL(
  path.join(workspace, "packages/tui/src/terminal/interactive_input.ts"),
).href;

function reply(output: unknown[]): Response {
  const event = {
    type: "response.completed",
    response: {
      status: "completed",
      output,
      usage: { input_tokens: 10, output_tokens: 2 },
    },
  };
  return new Response(
    `event: response.completed\ndata: ${JSON.stringify(event)}\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

const repairCases: Array<{
  name: string;
  append?: boolean;
  fallback?: boolean;
  taskFails?: boolean;
  otherFailure?: boolean;
  integrationFailsAgain?: boolean;
  artifactChanged?: boolean;
}> = [
  { name: "appends to the running graph", append: true },
  { name: "reuses an unchanged artifact in the separate repair graph" },
  {
    name: "keeps the repair child from starting when its artifact input changed",
    artifactChanged: true,
  },
  {
    name: "waits for a running graph when its failed writer prevents appending",
    fallback: true,
    taskFails: true,
  },
  {
    name: "confirms a repair after the original graph failed",
    taskFails: true,
  },
  {
    name: "preserves an unrelated failure in the original graph",
    taskFails: true,
    otherFailure: true,
  },
  {
    name: "leaves failures open when the integration rerun fails",
    taskFails: true,
    integrationFailsAgain: true,
  },
];

for (const {
  name,
  append = false,
  fallback = false,
  taskFails = false,
  otherFailure = false,
  integrationFailsAgain = false,
  artifactChanged = false,
} of repairCases) {
  const stillRunning = append || fallback;
  test(
    `coordinator ${name} while preserving the independent branch history`,
    { timeout: 7000 },
    async () => {
      const root = realpathSync(
        mkdtempSync(path.join(os.tmpdir(), "axiom-dag-repair-")),
      );
      const sessionsDir = path.join(root, "sessions");
      const session = SessionStore.create({
        connectedDirs: [root],
        sessionsDir,
        modelId: "test-model",
        permission: "read-write",
      });
      const adapter = path.join(root, "adapter.txt");
      const view = path.join(root, "view.txt");
      const repairedVersion = integrationFailsAgain ? "v3" : "v2";
      const task = (id: string, goal: string) => ({
        id,
        goal,
        dependsOn: [] as string[],
        inputs: [] as string[],
        deliverable: "Report",
        writeScope: [] as string[],
        acceptance: ["Report the result"],
        verification: ["Inspect outputs"],
      });
      const originalTasks = [
        {
          ...task("adapter", "Write adapter"),
          writeScope: [adapter],
          requiredArtifacts: [adapter],
          requiredChecks: [
            {
              command: taskFails
                ? "grep -qx v2 adapter.txt"
                : "test -s adapter.txt",
            },
          ],
        },
        {
          ...task("view", "Write independent view"),
          writeScope: [view],
          requiredArtifacts: [view],
          requiredChecks: [{ command: "grep -qx v2 view.txt" }],
        },
      ];
      const tasks = [
        ...originalTasks,
        ...(stillRunning
          ? [task("background", "Run independent inspection")]
          : []),
        ...(otherFailure
          ? [
              {
                ...task("unrelated", "Run an unrelated task"),
                requiredChecks: [{ command: "false" }],
              },
            ]
          : []),
      ];
      const sourceStatus = taskFails ? "failed" : "completed";
      const integration =
        "cmp -s adapter.txt view.txt || { printf 'adapter differs from view\\n' >&2; exit 7; }";
      const call = (call_id: string, name: string, args: object) =>
        reply([
          {
            type: "function_call",
            call_id,
            name,
            arguments: JSON.stringify(args),
          },
        ]);
      const final = (text: string) =>
        reply([
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        ]);
      const originalFetch = globalThis.fetch;
      const exitBefore = process.exitCode;
      let releaseBackground!: () => void;
      const background = new Promise<void>((resolve) => {
        releaseBackground = resolve;
      });
      let originalId = "";
      let repairId = "";
      let baseline: TaskGraphSnapshot;
      let failure = "";
      let repairChildRequests = 0;
      const childWrites: string[] = [];
      const parentCalls: string[] = [];
      const repairHeading =
        "## Coordinating repairs after integration failures";
      globalThis.fetch = (async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ id: "test-model" });
        const { input, instructions, tools } = JSON.parse(String(init.body));
        const output = input.findLast(
          (item: { type?: string }) => item.type === "function_call_output",
        );
        const coordinator = tools.some(
          ({ name }: { name: string }) => name === "submit_graph",
        );
        const repairPrompts = input
          .filter((item: { role?: string }) => item.role === "developer")
          .map((item: { content: string }) => String(item.content))
          .filter((prompt: string) => prompt.includes(repairHeading));
        assert.equal(repairPrompts.length, coordinator ? 1 : 0);
        assert.ok(!String(instructions).includes(repairHeading));
        if (!coordinator) {
          const prompt = input.find(
            (item: { role?: string; content?: unknown }) =>
              item.role === "user" &&
              typeof item.content === "string" &&
              item.content.startsWith("Task "),
          )?.content;
          const id = /^Task ([^:]+):/.exec(prompt)?.[1];
          assert.ok(id);
          assert.ok(
            !tools.some(
              ({ name }: { name: string }) => name === "confirm_graph_repair",
            ),
          );
          if (id === "background" || id === "inspect-inputs") {
            await Promise.race([
              background,
              delay(3000, undefined, {
                ref: false,
                signal: init.signal ?? undefined,
              }),
            ]);
            return final("Independent inspection completed.");
          }
          if (id === "unrelated") return final("Inspected unrelated work.");
          if (id === "repair-adapter") {
            repairChildRequests++;
            assert.equal(artifactChanged, false);
            if (output?.call_id === "read-accepted-view") {
              const lastLine = String(output.output)
                .trimEnd()
                .split("\n")
                .at(-1);
              const line = lastLine?.replace(/^1: /, "");
              assert.equal(line, "v2");
              childWrites.push(id);
              return call(`write-${id}`, "write", {
                path: adapter,
                content: `${integrationFailsAgain ? repairedVersion : line}\n`,
              });
            }
            if (output?.call_id === "read-adapter") {
              childWrites.push(id);
              return call(`write-${id}`, "write", {
                path: adapter,
                content: `${repairedVersion}\n`,
              });
            }
          }
          if (output) return final("Wrote the assigned artifact.");
          assert.ok(["adapter", "view", "repair-adapter"].includes(id));
          if (id === "repair-adapter") {
            assert.ok(prompt.includes(originalId));
            const source = baseline.tasks[0]!;
            const evidence =
              source.evidence?.artifacts[0]?.revision ?? source.error;
            assert.ok(evidence && prompt.includes(evidence));
            assert.ok(prompt.includes("adapter differs from view"));
            if (!append) {
              assert.match(prompt, /Cross-graph artifact inputs/);
              assert.ok(
                prompt.includes(
                  baseline.tasks[1]!.evidence!.artifacts[0]!.revision,
                ),
              );
              return call("read-accepted-view", "read", {
                files: [{ path: adapter }, { path: view }],
              });
            }
            return call("read-adapter", "read", {
              files: [{ path: adapter }],
            });
          }
          childWrites.push(id);
          return call(`write-${id}`, "write", {
            path: id === "view" ? view : adapter,
            content:
              id === "adapter"
                ? "v1\n"
                : id === "view"
                  ? "v2\n"
                  : `${repairedVersion}\n`,
          });
        }

        const [systemPrompt] = repairPrompts;
        assert.equal(systemPrompt.split(repairHeading).length, 2);
        assert.match(systemPrompt, /## Planning code changes/);
        assert.match(systemPrompt, /repair task with a fresh ID/);
        assert.match(
          systemPrompt,
          /revise_graph to append a repair to a running graph/,
        );
        assert.match(
          systemPrompt,
          /wait_graph until it settles, then submit_graph/,
        );
        assert.match(systemPrompt, /Reuse evidence from passing branches/);
        assert.match(
          systemPrompt,
          /If a separate completed repair graph fixed tasks in a failed graph, call confirm_graph_repair with the original integration check arguments to rerun it and record the repair/,
        );
        assert.match(
          systemPrompt,
          /In other cases, or if that tool is unavailable, rerun the check with exec_command in the parent/,
        );
        assert.match(systemPrompt, /Keep failures open if the check fails/);
        parentCalls.push(output?.call_id ?? "start");
        switch (output?.call_id) {
          case undefined:
            return call("submit-original", "submit_graph", { tasks });
          case "submit-original":
            originalId = JSON.parse(output.output).id;
            return call("wait-original", "wait_graph", {
              graphId: originalId,
              ...(stillRunning ? { taskIds: ["adapter", "view"] } : {}),
            });
          case "wait-original":
            baseline = JSON.parse(output.output);
            assert.equal(
              baseline.status,
              stillRunning ? "running" : sourceStatus,
            );
            assert.deepEqual(
              baseline.tasks.map(({ status }) => status),
              [sourceStatus, "completed", ...(otherFailure ? ["failed"] : [])],
            );
            return call("integration-before", "exec_command", {
              command: integration,
            });
          case "integration-before":
            failure = output.output;
            assert.match(failure, /exit_code=7/);
            assert.match(failure, /adapter differs from view/);
            return call("inspect-original", "get_graph", {
              graphId: originalId,
            });
          case "inspect-original":
          case "wait-to-settle": {
            const graph: TaskGraphSnapshot = JSON.parse(output.output);
            if (fallback && output.call_id === "inspect-original") {
              assert.equal(graph.status, "running");
              assert.deepEqual(
                graph.tasks.map(({ status }) => status),
                ["failed", "completed", "running"],
              );
              setImmediate(releaseBackground);
              return call("wait-to-settle", "wait_graph", {
                graphId: originalId,
              });
            }
            assert.equal(graph.status, append ? "running" : sourceStatus);
            const source = baseline.tasks[0]!;
            const passing = baseline.tasks[1]!;
            const repair = {
              ...task("repair-adapter", "Align adapter with the view"),
              dependsOn: append
                ? [source.id, passing.id]
                : artifactChanged
                  ? ["inspect-inputs"]
                  : [],
              ...(!append
                ? {
                    artifactInputs: [
                      {
                        graphId: originalId,
                        taskId: passing.id,
                        ...passing.evidence!.artifacts[0]!,
                      },
                    ],
                  }
                : {}),
              inputs: [
                `Original graph ${originalId}, task ${source.id}: ${source.evidence?.artifacts[0]?.revision ?? source.error}`,
                `Integration check failed: ${failure}`,
              ],
              writeScope: [adapter],
              requiredArtifacts: [adapter],
              acceptance: ["Adapter uses the view's v2 interface"],
              verification: ["Check adapter.txt for the v2 interface"],
              requiredChecks: [
                { command: `grep -qx ${repairedVersion} adapter.txt` },
              ],
            };
            return append
              ? call("dispatch-repair", "revise_graph", {
                  graphId: originalId,
                  expectedRevision: graph.definitionRevision,
                  tasks: [...tasks, repair],
                })
              : call("dispatch-repair", "submit_graph", {
                  tasks: artifactChanged
                    ? [task("inspect-inputs", "Inspect repair inputs"), repair]
                    : [repair],
                });
          }
          case "dispatch-repair":
            repairId = JSON.parse(output.output).id;
            assert.equal(repairId === originalId, append);
            if (artifactChanged) {
              assert.equal(
                JSON.parse(output.output).tasks.at(-1).status,
                "blocked",
              );
              return call("read-artifact", "read", {
                files: [{ path: view }],
              });
            }
            releaseBackground();
            return call("wait-repair", "wait_graph", { graphId: repairId });
          case "read-artifact":
            return call("change-artifact", "write", {
              path: view,
              content: "v3\n",
            });
          case "change-artifact":
            assert.equal(readFileSync(view, "utf8"), "v3\n");
            releaseBackground();
            return call("wait-repair", "wait_graph", { graphId: repairId });
          case "wait-repair": {
            const repaired: TaskGraphSnapshot = JSON.parse(output.output);
            const repair = repaired.tasks.find(
              ({ id }) => id === "repair-adapter",
            )!;
            if (artifactChanged) {
              assert.equal(repaired.status, "failed");
              assert.equal(repair.status, "failed");
              assert.match(repair.error!, /^Artifact input version changed:/);
              assert.ok(repair.error!.includes(view));
              assert.ok(
                repair.error!.includes(
                  baseline.tasks[1]!.evidence!.artifacts[0]!.revision,
                ),
              );
              assert.ok(repair.error!.includes(sha256("v3\n")));
              assert.equal(repair.sessionPath, undefined);
              return final(
                "The version changed. Replan from the accepted view or its verified replacement.",
              );
            }
            assert.equal(repaired.status, "completed");
            assert.equal(repair.evidence?.checks[0]?.exitCode, 0);
            return taskFails
              ? call("integration-after", "confirm_graph_repair", {
                  graphId: originalId,
                  repairGraphId: repairId,
                  taskIds: ["adapter"],
                  integrationCheck: { command: integration },
                })
              : call("integration-after", "exec_command", {
                  command: integration,
                });
          }
          case "integration-after":
            assert.match(
              output.output,
              integrationFailsAgain ? /exit_code=7/ : /exit_code=0/,
            );
            return final(
              integrationFailsAgain
                ? "Integration still fails."
                : "Integration passed after the targeted repair.",
            );
          default:
            assert.fail(`Unexpected coordinator output ${output.call_id}`);
        }
      }) as typeof fetch;
      try {
        await main([
          "--resume",
          session.filePath,
          "--sessions-dir",
          sessionsDir,
          "--connect",
          root,
          "--model",
          "test-model",
          "--model-transport=http",
          "--api-key",
          "key",
          "--virtualized",
          "--agent-slots",
          "3",
          "-p",
          "Integrate the fixture",
        ]);
        assert.equal(
          process.exitCode,
          otherFailure || integrationFailsAgain || artifactChanged
            ? 1
            : exitBefore,
        );
        assert.deepEqual(parentCalls, [
          "start",
          "submit-original",
          "wait-original",
          "integration-before",
          "inspect-original",
          ...(fallback ? ["wait-to-settle"] : []),
          "dispatch-repair",
          ...(artifactChanged ? ["read-artifact", "change-artifact"] : []),
          "wait-repair",
          ...(!artifactChanged ? ["integration-after"] : []),
        ]);
        assert.deepEqual(childWrites.sort(), [
          "adapter",
          ...(!artifactChanged ? ["repair-adapter"] : []),
          "view",
        ]);
        const restored = SessionStore.open(session.filePath, { sessionsDir });
        const graphs = restored.getTaskGraphs();
        assert.equal(graphs.length, append ? 1 : 2);
        const original = graphs.find(({ id }) => id === originalId)!;
        assert.equal(original.status, sourceStatus);
        const repaired = graphs.find(({ id }) => id === repairId)!;
        assert.equal(repaired.status, artifactChanged ? "failed" : "completed");
        const repair = repaired.tasks.find(
          ({ id }) => id === "repair-adapter",
        )!;
        assert.deepEqual(repair.writeScope, [adapter]);
        assert.deepEqual(
          repair.dependsOn,
          append
            ? ["adapter", "view"]
            : artifactChanged
              ? ["inspect-inputs"]
              : [],
        );
        assert.deepEqual(
          repair.artifactInputs,
          append
            ? undefined
            : [
                {
                  graphId: originalId,
                  taskId: "view",
                  ...baseline!.tasks[1]!.evidence!.artifacts[0]!,
                },
              ],
        );
        if (artifactChanged) {
          assert.equal(repairChildRequests, 0);
          assert.equal(
            existsSync(childTaskSessionPath(restored, repairId, repair.id)),
            false,
          );
          assert.match(
            graphDetailLines(repaired, 80, repair.id).join("\n"),
            /Artifact input version changed/,
          );
          const detail = taskPromptLines(repaired, repair, 100, [root]).join(
            "\n",
          );
          assert.match(detail, /Artifact input version changed/);
          assert.ok(detail.includes(sha256("v3\n")));
        }
        for (const source of baseline!.tasks) {
          const saved = original.tasks.find(({ id }) => id === source.id)!;
          assert.equal(saved.status, source.status);
          assert.equal(saved.error, source.error);
          assert.equal(saved.sessionPath, source.sessionPath);
          assert.equal(saved.retryId, source.retryId);
          assert.deepEqual(saved.evidence, source.evidence);
        }
        assert.deepEqual(
          getGraphRepairConfirmations(restored),
          taskFails && !integrationFailsAgain
            ? [
                {
                  graphId: originalId,
                  repairGraphId: repairId,
                  tasks: [{ id: "adapter" }],
                },
              ]
            : [],
        );
        assert.equal(
          readFileSync(adapter, "utf8"),
          artifactChanged ? "v1\n" : `${repairedVersion}\n`,
        );
        assert.equal(
          readFileSync(view, "utf8"),
          artifactChanged ? "v3\n" : "v2\n",
        );
        for (const child of graphs.flatMap(({ tasks }) => tasks)) {
          if (!child.sessionPath) continue;
          const childStore = SessionStore.open(child.sessionPath, {
            sessionsDir,
          });
          rmSync(childStore.header.tempDir, { recursive: true, force: true });
        }
      } finally {
        releaseBackground();
        globalThis.fetch = originalFetch;
        process.exitCode = exitBefore;
        rmSync(root, { recursive: true, force: true });
        rmSync(session.header.tempDir, { recursive: true, force: true });
      }
    },
  );
}

for (const piped of [false, true])
  test(
    piped
      ? "piped EOF waits for a child to finish after a quick blocker reply"
      : "one-shot CLI wakes the root for a blocker and resumes the original child",
    { timeout: 7000 },
    async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "axiom-dag-blocker-"));
      const sessionsDir = path.join(root, "sessions");
      const session = SessionStore.create({
        connectedDirs: [root],
        modelId: "test-model",
        permission: "read-write",
        sessionsDir,
      });
      session.appendItems(
        [{ role: "developer", content: extensionStateItem([], "") }],
        "internal",
      );
      const fetchBefore = globalThis.fetch;
      const exitBefore = process.exitCode;
      const stdinBefore = Object.getOwnPropertyDescriptor(process, "stdin")!;
      const answer = "Run the offline fixture.";
      let parentTurns = 0;
      let childTurns = 0;
      let graphId: string;
      const toolCall = (name: string, args: object) =>
        reply([
          {
            type: "function_call",
            call_id: name,
            name,
            arguments: JSON.stringify(args),
          },
        ]);
      const final = (text: string) =>
        reply([
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        ]);
      globalThis.fetch = (async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ id: "test-model" });
        const { input, tools } = JSON.parse(String(init.body));
        if (
          !tools.some(({ name }: { name: string }) => name === "submit_graph")
        ) {
          if (++childTurns === 1) {
            if (piped) await delay(80);
            return toolCall("report_task_blocker", {
              question: "Which fixture should I run?",
            });
          }
          assert.ok(JSON.stringify(input).includes(answer));
          if (piped)
            await delay(180, undefined, { signal: init.signal ?? undefined });
          return final("Verified the fixture");
        }
        switch (++parentTurns) {
          case 1:
            return toolCall("submit_graph", {
              tasks: [
                {
                  id: "inspect",
                  goal: "Inspect the fixture",
                  dependsOn: [],
                  inputs: [],
                  deliverable: "Report",
                  writeScope: [],
                  acceptance: ["Report findings"],
                  verification: ["Review outputs"],
                },
              ],
            });
          case 2:
            return final("The inspection is running.");
          case 3: {
            const notice = input.findLast(
              (item: { content?: unknown }) =>
                typeof item.content === "string" &&
                item.content.includes("The following tasks need a reply"),
            );
            assert.ok(notice);
            const [blocker] = JSON.parse(notice.content.split("\n").at(-1));
            graphId = blocker.graphId;
            assert.equal(blocker.question, "Which fixture should I run?");
            return toolCall("message_task", {
              graphId,
              taskId: blocker.taskId,
              blockerId: blocker.blockerId,
              message: answer,
            });
          }
          case 4:
            return piped
              ? final("Sent the answer to the child.")
              : toolCall("wait_graph", { graphId });
          default:
            return final("Inspection completed.");
        }
      }) as typeof fetch;
      try {
        if (piped)
          Object.defineProperty(process, "stdin", {
            configurable: true,
            value: Readable.from(["inspect the fixture\n"]),
          });
        await main([
          "--resume",
          session.filePath,
          "--sessions-dir",
          sessionsDir,
          "--connect",
          root,
          "--model",
          "test-model",
          "--model-transport=http",
          "--api-key",
          "key",
          ...(piped ? [] : ["-p", "inspect the fixture"]),
        ]);
        assert.equal(process.exitCode, exitBefore);
        assert.equal(parentTurns, 5);
        assert.equal(childTurns, 2);
        const graph = SessionStore.open(session.filePath, {
          sessionsDir,
        }).getTaskGraphs()[0]!;
        assert.equal(graph.status, "completed");
        const task = graph.tasks[0]!;
        assert.equal(task.retryId, undefined);
        assert.equal(task.messages?.at(-1)?.status, "delivered");
        assert.equal(task.blocker?.replyMessageId, task.messages?.at(-1)?.id);
        const child = SessionStore.open(task.sessionPath!, { sessionsDir });
        rmSync(child.header.tempDir, { recursive: true, force: true });
      } finally {
        if (piped) Object.defineProperty(process, "stdin", stdinBefore);
        globalThis.fetch = fetchBefore;
        process.exitCode = exitBefore;
        rmSync(root, { recursive: true, force: true });
        rmSync(session.header.tempDir, { recursive: true, force: true });
      }
    },
  );

test("one-shot CLI wakes the root with an internal notice when a graph finishes unobserved", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-dag-notice-"));
  const artifact = path.join(root, "report.txt");
  writeFileSync(artifact, "Report accepted");
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  session.appendItems(
    [{ role: "developer", content: extensionStateItem([], "") }],
    "internal",
  );
  const fetchBefore = globalThis.fetch;
  const exitBefore = process.exitCode;
  let parentTurns = 0;
  const notices: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    if (init?.method !== "POST") return Response.json({ id: "test-model" });
    const body = JSON.parse(String(init.body));
    if (
      !body.tools.some((tool: { name: string }) => tool.name === "submit_graph")
    ) {
      return reply([
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "child finished" }],
        },
      ]);
    }
    parentTurns++;
    if (parentTurns === 1) {
      const task = {
        id: "a",
        goal: "Inspect a",
        dependsOn: [],
        inputs: [],
        deliverable: "Report a",
        writeScope: [artifact],
        requiredArtifacts: [artifact],
        acceptance: ["Report findings"],
        verification: ["Review files"],
      };
      return reply([
        {
          type: "function_call",
          call_id: "graph-submit",
          name: "submit_graph",
          arguments: JSON.stringify({ tasks: [task] }),
        },
      ]);
    }
    if (parentTurns === 2) {
      return reply([
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Submitted" }],
        },
      ]);
    }
    if (parentTurns === 3) {
      const notice = body.input.find(
        (item: { role?: string; content?: unknown }) =>
          item.role === "user" &&
          typeof item.content === "string" &&
          item.content.startsWith("[internal] Task graph"),
      );
      assert.ok(notice);
      notices.push(notice.content);
      const graphId = /^\[internal\] Task graph ([a-f0-9]+)/.exec(
        notice.content,
      )?.[1];
      assert.ok(graphId);
      return reply([
        {
          type: "function_call",
          call_id: "verify-outcome",
          name: "verify_task",
          arguments: JSON.stringify({ graphId, taskId: "a" }),
        },
      ]);
    }
    const verification = body.input.findLast(
      (item: { type?: string; call_id?: string }) =>
        item.type === "function_call_output" &&
        item.call_id === "verify-outcome",
    );
    assert.ok(verification);
    assert.equal(JSON.parse(verification.output).artifacts[0].changed, false);
    return reply([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Graph completed" }],
      },
    ]);
  }) as typeof fetch;
  try {
    await main([
      "--resume",
      session.filePath,
      "--sessions-dir",
      sessionsDir,
      "--connect",
      root,
      "--model",
      "test-model",
      "--model-transport=http",
      "--api-key",
      "key",
      "--agent-slots",
      "1",
      "-p",
      "execute graph",
    ]);
    assert.equal(process.exitCode, exitBefore);
    assert.equal(parentTurns, 4);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /finished with status "completed"/);
    assert.match(notices[0]!, /child finished/);
    assert.match(notices[0]!, /Artifact .*report\.txt · [a-f0-9]{64}/);
    const restored = SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(
      restored.getConversationHistory().at(-1)?.text,
      "Graph completed",
    );
    assert.equal(
      restored
        .getItems()
        .some(
          (item) =>
            "role" in item &&
            item.role === "user" &&
            typeof item.content === "string" &&
            item.content.startsWith("[internal] Task graph"),
        ),
      true,
    );
    for (const task of restored.getTaskGraphs()[0]!.tasks) {
      if (!task.sessionPath) continue;
      const child = SessionStore.open(task.sessionPath, { sessionsDir });
      rmSync(child.header.tempDir, { recursive: true, force: true });
    }
  } finally {
    globalThis.fetch = fetchBefore;
    process.exitCode = exitBefore;
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("one-shot CLI submits a graph, waits for real children, and persists their transcripts", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-dag-cli-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  session.appendItems(
    [{ role: "developer", content: extensionStateItem([], "") }],
    "internal",
  );
  const fetchBefore = globalThis.fetch;
  const exitBefore = process.exitCode;
  let parentTurns = 0;
  const childPrompts: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    if (init?.method !== "POST") return Response.json({ id: "test-model" });
    const body = JSON.parse(String(init.body));
    if (
      !body.tools.some((tool: { name: string }) => tool.name === "submit_graph")
    ) {
      childPrompts.push(JSON.stringify(body.input));
      return reply([
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "Verified my assigned output" },
          ],
        },
      ]);
    }
    parentTurns++;
    if (parentTurns === 1) {
      const task = (id: string) => ({
        id,
        goal: `Inspect ${id}`,
        dependsOn: [],
        inputs: [],
        deliverable: `Report ${id}`,
        writeScope: [],
        acceptance: ["Report findings"],
        verification: ["Review files"],
      });
      return reply([
        {
          type: "function_call",
          call_id: "graph-submit",
          name: "submit_graph",
          arguments: JSON.stringify({ tasks: [task("a"), task("b")] }),
        },
      ]);
    }
    if (parentTurns === 2) {
      const output = body.input.findLast(
        (item: { type: string }) => item.type === "function_call_output",
      );
      const id = JSON.parse(output.output).id;
      return reply([
        {
          type: "function_call",
          call_id: "graph-wait",
          name: "wait_graph",
          arguments: JSON.stringify({ graphId: id }),
        },
      ]);
    }
    return reply([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Integrated results" }],
      },
    ]);
  }) as typeof fetch;
  try {
    await main([
      "--resume",
      session.filePath,
      "--sessions-dir",
      sessionsDir,
      "--connect",
      root,
      "--model",
      "test-model",
      "--model-transport=http",
      "--api-key",
      "key",
      "--agent-slots",
      "1",
      "-p",
      "execute graph",
    ]);
    assert.equal(process.exitCode, exitBefore);
    assert.equal(parentTurns, 3);
    assert.equal(childPrompts.length, 2);
    const restored = SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(restored.getTaskGraphs().length, 1);
    const graph = restored.getTaskGraphs()[0]!;
    assert.equal(graph.status, "completed");
    assert.deepEqual(
      graph.tasks.map((task) => task.status),
      ["completed", "completed"],
    );
    for (const task of graph.tasks) {
      const child = SessionStore.open(task.sessionPath!, { sessionsDir });
      assert.ok(
        child.getItems().some((item) => "role" in item && item.role === "user"),
      );
      rmSync(child.header.tempDir, { recursive: true, force: true });
    }
  } finally {
    globalThis.fetch = fetchBefore;
    process.exitCode = exitBefore;
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});

test("interactive CLI wakes an idle root and opens a child's prompt, conversation, and tool history", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-dag-wake-"));
  const sessionsDir = path.join(root, "sessions");
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: "test-model",
    permission: "read-write",
    sessionsDir,
  });
  session.appendItems(
    [{ role: "developer", content: extensionStateItem([], "") }],
    "internal",
  );
  const script = `
    import assert from "node:assert/strict";
    import { setImmediate } from "node:timers/promises";
    import { stripTerminalSequences } from "@earendil-works/pi-tui";
    import { SessionStore } from "@axiom/harness";
    import { main } from ${JSON.stringify(cliUrl)};
    import { InteractiveTerminal } from ${JSON.stringify(terminalUrl)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    let reads = 0;
    let parentTurns = 0;
    let notices = 0;
    let graphViews = 0;
    let childDetail;
    const reply = (output) => new Response('data: ' + JSON.stringify({ type: "response.completed", response: { status: "completed", output, usage: { input_tokens: 10, output_tokens: 2 } } }) + '\\n\\n');
    InteractiveTerminal.prototype.openGraphs = function () {
      const panel = this.options.graphPanel;
      const [graph] = panel.graphs();
      const [task] = graph.tasks;
      const render = (view) => stripTerminalSequences(panel.childLines(graph, task, 100, view).join("\\n"));
      const prompt = render("prompt");
      assert.match(prompt, /Task a: Inspect a/);
      assert.match(prompt, /Deliverable: Report a/);
      assert.doesNotMatch(prompt, /child done|list_dir/);
      assert.match(render("conversation"), /Task a: Inspect a[\\s\\S]*╶> list_dir[\\s\\S]*<╴ list_dir \\[ok, \\d+ chars\\][\\s\\S]*child done/);
      const tools = panel.childToolHistory(graph, task, task.retryId);
      assert.deepEqual(tools.list().map(stripTerminalSequences), ["list_dir"]);
      assert.match(panel.toolHistory.list().map(stripTerminalSequences).join("\\n"), /submit_graph/);
      childDetail = tools.detail(0, false);
      graphViews++;
    };
    InteractiveTerminal.prototype.read = async () => {
      if (reads++ === 0) return "execute graph";
      const open = () => SessionStore.open(${JSON.stringify(session.filePath)}, { sessionsDir: ${JSON.stringify(sessionsDir)}, repair: false });
      while (open().getConversationHistory().at(-1)?.text !== "Graph completed") await setImmediate();
      if (reads === 2) return "/graphs";
      return "/exit";
    };
    globalThis.fetch = async (_url, init) => {
      if (init?.method !== "POST") return Response.json({ id: "test-model" });
      const body = JSON.parse(String(init.body));
      if (!body.tools.some((tool) => tool.name === "submit_graph")) {
        return reply(body.input.some((item) => item.type === "function_call_output")
          ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "child done" }] }]
          : [{ type: "function_call", call_id: "child-list", name: "list_dir", arguments: '{}' }]);
      }
      parentTurns++;
      let output;
      if (parentTurns === 1) {
        output = [{ type: "function_call", call_id: "graph-submit", name: "submit_graph", arguments: JSON.stringify({ tasks: [{ id: "a", goal: "Inspect a", dependsOn: [], inputs: [], deliverable: "Report a", writeScope: [], acceptance: ["Report findings"], verification: ["Review files"] }] }) }];
      } else if (parentTurns === 2) {
        output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Submitted" }] }];
      } else {
        const notice = body.input.find((item) => item.role === "user" && typeof item.content === "string" && item.content.startsWith("[internal] Task graph"));
        if (notice) notices++;
        output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Graph completed" }] }];
      }
      console.log("PARENT_TURN=" + parentTurns);
      return new Response('data: ' + JSON.stringify({ type: "response.completed", response: { status: "completed", output, usage: { input_tokens: 10, output_tokens: 2 } } }) + '\\n\\n');
    };
    await main(${JSON.stringify(["--resume", session.filePath, "--sessions-dir", sessionsDir, "--connect", root, "--model", "test-model", "--model-transport=http", "--api-key", "key", "--agent-slots", "1"])});
    console.log("PARENT_TURNS=" + parentTurns);
    console.log("NOTICES=" + notices);
    assert.match(stripTerminalSequences((await childDetail).join("\\n")), /Request\\n\\{\\}\\n\\nOutput\\n\\[dir:/);
    console.log("GRAPH_VIEWS=" + graphViews);
  `;
  try {
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      { cwd: workspace, encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /PARENT_TURNS=3/);
    assert.match(result.stdout, /NOTICES=1/);
    assert.match(result.stdout, /GRAPH_VIEWS=1/);
    assert.match(result.stdout, /\[graph .* finished; continuing\]/);
    const restored = SessionStore.open(session.filePath, { sessionsDir });
    assert.equal(
      restored.getConversationHistory().at(-1)?.text,
      "Graph completed",
    );
    for (const task of restored.getTaskGraphs()[0]!.tasks) {
      if (!task.sessionPath) continue;
      const child = SessionStore.open(task.sessionPath, { sessionsDir });
      rmSync(child.header.tempDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  }
});
