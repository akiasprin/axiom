/**
 * Smoke test for the harness-owned Agent loop:
 * Demonstrates tool execution + terminate tool + VerificationGate bouncing once before accepting.
 *
 * Run:
 *   npm run smoke:agent
 */

import { ToolRegistry, type ModelConfig } from "@axiom/core";
import { resolveModelApiKey } from "@axiom/settings";
import { Agent } from "../src/agent/agent.ts";

const model: ModelConfig = {
  id: process.env.AXIOM_MODEL ?? "deepseek/deepseek-flash",
  baseUrl: process.env.AXIOM_BASE_URL ?? "http://127.0.0.1:3425/v1",
  apiKey: resolveModelApiKey() || "magpie",
  reasoningEffort:
    (process.env.AXIOM_EFFORT as ModelConfig["reasoningEffort"]) ?? "none",
};

const registry = new ToolRegistry()
  .register({
    name: "lookup_fact",
    description:
      "Look up a simple local fact by key ('project' or 'principle').",
    parameters: {
      type: "object",
      properties: { key: { type: "string", enum: ["project", "principle"] } },
      required: ["key"],
    },
    execute: ({ key }: { key: string }) => {
      const db: Record<string, string> = {
        project: "Axiom — a general-purpose + code agent harness.",
        principle: "Minimal sufficient evidence before finalizing.",
      };
      return { content: db[key] ?? "Not found." };
    },
  })
  .register({
    name: "submit_result",
    description: "Submit the verified summary and finish the task.",
    parameters: {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
    },
    execute: ({ summary }: { summary: string }) => ({
      content: `Recorded summary (${summary.length} chars).`,
      terminate: true,
    }),
  });

const agent = new Agent(
  {
    model,
    systemPrompt:
      "You are Axiom. Use tools to gather facts, then call submit_result. " +
      "Persist until every claim is directly supported by minimal sufficient evidence; once the answer is provably complete and internally consistent, stop exploring and finalize.",
    verificationGate: ({ terminatingTool }) => {
      const summary = String(terminatingTool?.args?.summary ?? "");
      if (!summary.toLowerCase().includes("axiom")) {
        return {
          ok: false,
          feedback:
            "Final check failed: your summary must explicitly name the project ('Axiom'). Please update and resubmit.",
        };
      }
      return { ok: true };
    },
  },
  registry,
);

agent.subscribe((ev) => {
  if (ev.type === "turn_start") console.log(`\n[Turn ${ev.turn}]`);
  else if (ev.type === "tool_call_start")
    console.log(`  -> ${ev.call.name}(${JSON.stringify(ev.args)})`);
  else if (ev.type === "tool_call_end")
    console.log(
      `  <- ${ev.summary.textChars} chars, ${ev.summary.imageCount} images`,
    );
  else if (ev.type === "verification_failed")
    console.log(`  [Verification Failed] ${ev.feedback}`);
  else if (ev.type === "run_end") {
    console.log(
      `\n=== Finished in ${ev.summary.turns} turns (${ev.summary.wallTimeMs}ms) ===`,
    );
  }
});

const result = await agent.run(
  "Look up both 'project' and 'principle', then submit a 1-sentence summary.",
);
console.log("Final terminating tool:", result.terminatingTool?.args);
console.log("Total billed tokens:", result.totalUsage.effectiveBilledTokens);
