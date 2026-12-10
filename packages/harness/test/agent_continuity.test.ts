import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry, type ResponseItem } from "@axiom/core";
import { Agent } from "../src/agent/agent.ts";
import { SessionStore } from "../src/session/session.ts";
import {
  createPlanContinuityGate,
  createUpdatePlanTool,
} from "../src/tools/control/update_plan.ts";
import { eventStream as rawEventStream } from "./helpers.ts";

const eventStream = (events: unknown[]) => rawEventStream(events, 7);
const model = {
  id: "test",
  baseUrl: "https://example.test/v1",
  apiKey: "key",
};

test("commentary-only turns auto-continue up to cap and reset after a tool call", async (t) => {
  const requests: ResponseItem[][] = [];
  let turn = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)).input);
      turn++;
      if (turn === 1) {
        return eventStream([
          {
            type: "response.completed",
            response: {
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  phase: "commentary",
                  content: [
                    { type: "output_text", text: "Let me inspect the repo." },
                  ],
                },
              ],
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          },
        ]);
      }
      if (turn === 2) {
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
              usage: { input_tokens: 12, output_tokens: 4 },
            },
          },
        ]);
      }
      if (turn === 3) {
        return eventStream([
          {
            type: "response.completed",
            response: {
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  phase: "commentary",
                  content: [
                    { type: "output_text", text: "Checking one more thing." },
                  ],
                },
              ],
              usage: { input_tokens: 15, output_tokens: 5 },
            },
          },
        ]);
      }
      return eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                phase: "final_answer",
                content: [{ type: "output_text", text: "Completed." }],
              },
            ],
            usage: { input_tokens: 18, output_tokens: 4 },
          },
        },
      ]);
    },
  );

  const registry = new ToolRegistry().register({
    name: "ping",
    description: "Ping",
    parameters: { type: "object", properties: {} },
    execute: () => ({ content: "pong" }),
  });
  const agent = new Agent(
    {
      model,
      systemPrompt: "sys",
      maxCommentaryContinuations: 1,
      commentaryContinuationReminder: "Continue working.",
    },
    registry,
  );
  const internalSources: string[] = [];
  const result = await agent.run("Do the task", {
    persistItems: (items, source) => {
      if (source === "internal") {
        for (const item of items) {
          if ("content" in item && typeof item.content === "string")
            internalSources.push(item.content);
        }
      }
    },
  });
  assert.equal(result.stopReason, "final_answer");
  assert.equal(result.finalText, "Completed.");
  assert.equal(requests.length, 4);
  assert.deepEqual(internalSources, ["Continue working.", "Continue working."]);
});

test("max_output_tokens continuations keep every part when the last attempt completes", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls <= 2) {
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
                content: [{ type: "output_text", text: `Part ${calls}` }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 100 },
          },
        },
      ]);
    }
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Final part" }],
            },
          ],
          usage: { input_tokens: 20, output_tokens: 10 },
        },
      },
    ]);
  });

  const agent = new Agent({
    model,
    systemPrompt: "sys",
    maxIncompleteContinuations: 2,
    incompleteContinuationReminder: "Resume from truncation.",
  });
  const result = await agent.run("Write long output");
  assert.equal(result.stopReason, "final_answer");
  assert.equal(result.finalText, "Part 1Part 2Final part");
  assert.equal(calls, 3);
});

test("pending internal notice arriving during a plain-text turn triggers a follow-up turn", async (t) => {
  let calls = 0;
  let pendingNotice: string | undefined;
  const requests: ResponseItem[][] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)).input);
      calls++;
      if (calls === 1) {
        // Simulate a background command finishing while the model is streaming plain text.
        pendingNotice = '[internal] Command job {"type":"finished"}';
        return eventStream([
          {
            type: "response.completed",
            response: {
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Waiting on build." }],
                },
              ],
              usage: { input_tokens: 10, output_tokens: 4 },
            },
          },
        ]);
      }
      return eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Build finished!" }],
              },
            ],
            usage: { input_tokens: 15, output_tokens: 4 },
          },
        },
      ]);
    },
  );

  const agent = new Agent({ model, systemPrompt: "sys" });
  const result = await agent.run("Run build", {
    nextInternalNotice: () =>
      pendingNotice
        ? {
            content: pendingNotice,
            acknowledge: () => {
              pendingNotice = undefined;
            },
          }
        : undefined,
  });
  assert.equal(result.stopReason, "final_answer");
  assert.equal(result.finalText, "Build finished!");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1]?.at(-1), {
    role: "user",
    content: '[internal] Command job {"type":"finished"}',
  });
});

test("createPlanContinuityGate bounces unfinished plans and accepts completed or stale plans", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-plan-gate-"));
  const session = SessionStore.create({
    connectedDirs: [root],
    modelId: model.id,
    permission: "read-write",
    sessionsDir: root,
  });
  t.after(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(session.header.tempDir, { recursive: true, force: true });
  });

  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 1) {
      return eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: "plan-1",
                name: "update_plan",
                arguments: JSON.stringify({
                  plan: [
                    { step: "Inspect", status: "in_progress" },
                    { step: "Patch", status: "pending" },
                  ],
                }),
              },
            ],
            usage: { input_tokens: 10, output_tokens: 10 },
          },
        },
      ]);
    }
    if (calls === 2) {
      // Premature plain-text stop while steps remain unfinished.
      return eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "I will inspect now." }],
              },
            ],
            usage: { input_tokens: 15, output_tokens: 5 },
          },
        },
      ]);
    }
    if (calls === 3) {
      return eventStream([
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: "plan-2",
                name: "update_plan",
                arguments: JSON.stringify({
                  plan: [
                    { step: "Inspect", status: "completed" },
                    { step: "Patch", status: "completed" },
                  ],
                }),
              },
            ],
            usage: { input_tokens: 20, output_tokens: 10 },
          },
        },
      ]);
    }
    return eventStream([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "All steps done." }],
            },
          ],
          usage: { input_tokens: 25, output_tokens: 5 },
        },
      },
    ]);
  });

  const registry = new ToolRegistry().register(createUpdatePlanTool(session));
  const agent = new Agent(
    {
      model,
      systemPrompt: "sys",
      tempDir: session.header.tempDir,
      verificationGate: createPlanContinuityGate(session),
    },
    registry,
  );
  const failedFeedback: string[] = [];
  agent.subscribe((ev) => {
    if (ev.type === "verification_failed") failedFeedback.push(ev.feedback);
  });

  const result = await agent.run("Finish the feature", {
    recovery: { session },
  });
  assert.equal(result.stopReason, "final_answer");
  assert.equal(result.finalText, "All steps done.");
  assert.equal(calls, 4);
  assert.equal(failedFeedback.length, 1);
  assert.match(failedFeedback[0]!, /2 unfinished step\(s\)/);

  // A plan from an earlier prompt never blocks a subsequent prompt.
  const gate = createPlanContinuityGate(session, 1);
  session.appendPlanUpdate("plan-old", [
    { step: "Old step", status: "pending" },
  ]);
  session.appendItems([{ role: "user", content: "New topic" }], "user_prompt");
  assert.deepEqual(
    await gate({ turn: 1, input: [], finalText: "New answer" }),
    { ok: true },
  );
});
