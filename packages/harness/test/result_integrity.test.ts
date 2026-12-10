import assert from "node:assert/strict";
import test from "node:test";
import { ToolRegistry } from "@axiom/core";
import { Agent } from "../src/agent/agent.ts";
import {
  graphResult,
  taskDetailResult,
} from "../src/tools/control/task_graph_format.ts";
import type { TaskGraphSnapshot } from "../src/tasks/task_graph_types.ts";
import { eventStream as rawEventStream } from "./helpers.ts";

const eventStream = (events: unknown[]) => rawEventStream(events, 7);
const model = { id: "test", baseUrl: "https://example.test/v1", apiKey: "key" };

function incomplete(text: string) {
  return eventStream([
    {
      type: "response.incomplete",
      response: {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    },
  ]);
}

function complete(text: string) {
  return eventStream([
    {
      type: "response.completed",
      response: {
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    },
  ]);
}

test("a completed continuation returns all parts, not just its final model response", async (t) => {
  const answers = ["Part 1", "Part 2", "Final part"];
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () =>
    calls++ < 2 ? incomplete(answers[calls - 1]!) : complete(answers[2]!),
  );
  const result = await new Agent({ model, systemPrompt: "sys" }).run(
    "Write the complete report",
  );
  assert.equal(calls, 3);
  assert.equal(result.stopReason, "final_answer");
  assert.equal(result.finalText, answers.join(""));
});

test("exhausting max_output_tokens continuations is an incomplete provider failure", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => incomplete(`Part ${++calls}`));
  const result = await new Agent({
    model,
    systemPrompt: "sys",
    maxIncompleteContinuations: 1,
  }).run("Write");
  assert.equal(calls, 2);
  assert.equal(result.stopReason, "provider_error");
  assert.equal(result.finalText, null);
  assert.match(result.error!, /max_output_tokens.*continuation limit/);
});

test("a tool call discards an unfinished answer instead of leaking it into the next response", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 1) return incomplete("Unfinished answer");
    if (calls === 2)
      return eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: "call_1",
                name: "ping",
                arguments: "{}",
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
      ]);
    return complete("New answer");
  });
  const tools = new ToolRegistry().register({
    name: "ping",
    description: "Ping",
    parameters: { type: "object", properties: {} },
    execute: () => ({ content: "pong" }),
  });
  const result = await new Agent({ model, systemPrompt: "sys" }, tools).run(
    "Write",
  );
  assert.equal(result.stopReason, "final_answer");
  assert.equal(result.finalText, "New answer");
});

test("task detail returns the stored result while summaries disclose both truncation boundaries", () => {
  const graph = (
    result: string,
    sessionPath?: string,
    resultTruncated = false,
  ): TaskGraphSnapshot => ({
    id: "0123456789abcdef",
    callId: "call",
    revision: 1,
    definitionRevision: 1,
    promptNumber: 1,
    createdAt: new Date().toISOString(),
    status: "completed",
    tasks: [
      {
        id: "report",
        goal: "Report",
        dependsOn: [],
        inputs: [],
        deliverable: "Report",
        writeScope: [],
        acceptance: [],
        verification: [],
        status: "completed",
        result,
        ...(resultTruncated ? { resultTruncated: true } : {}),
        sessionPath,
      },
    ],
  });
  for (const length of [1599, 1601, 3000]) {
    const result = "a".repeat(length - 3) + "END";
    const current = graph(result);
    const detail = JSON.parse(taskDetailResult(current, "report").content);
    assert.equal(
      detail.tasks[0].result.length,
      result.length,
      `detail length for ${length}`,
    );
    assert.ok(
      detail.tasks[0].result === result,
      `detail content for ${length}`,
    );
    const summary = JSON.parse(graphResult(current).content).tasks[0];
    assert.equal(summary.resultPreviewTruncated, length > 1600 || undefined);
    if (length > 1600) assert.match(summary.resultNote, /get_graph.*taskId/);
  }
  const result = "a".repeat(6500);
  const current = graph(result.slice(0, 6000), "/tmp/child.jsonl", true);
  const summary = JSON.parse(graphResult(current).content).tasks[0];
  assert.equal(summary.resultPreviewTruncated, true);
  assert.match(summary.resultNote, /Stored result truncated.*child transcript/);
  const detail = JSON.parse(taskDetailResult(current, "report").content)
    .tasks[0];
  assert.equal(detail.result, "a".repeat(6000));
  assert.equal(detail.resultPreviewTruncated, undefined);
  assert.match(detail.resultNote, /Stored result truncated.*child transcript/);
});
