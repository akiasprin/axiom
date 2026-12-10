import type { AgentTool } from "@axiom/core";
import { agentDefaults, planLimits } from "@axiom/settings";
import type { VerificationGate } from "../../agent/agent_types.ts";
import { toolPrompts } from "../../prompts/tools.ts";
import type { SessionStore } from "../../session/session.ts";

export type PlanStatus = "pending" | "in_progress" | "completed";
export interface PlanStep {
  step: string;
  status: PlanStatus;
}
export interface PlanSnapshot {
  revision: number;
  plan: PlanStep[];
  explanation?: string;
  updatedAt: string;
  promptNumber: number;
}

/** Also validate loaded session records, which bypass the tool schema. */
export function validatePlan(value: unknown): PlanStep[] {
  if (!Array.isArray(value) || value.length > planLimits.maxSteps)
    throw new Error(`Plan must contain at most ${planLimits.maxSteps} steps.`);
  const seen = new Set<string>();
  let active = 0;
  return value.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new Error("Invalid plan step.");
    const { step, status } = item as { step?: unknown; status?: unknown };
    if (
      typeof step !== "string" ||
      !step.trim() ||
      step.length > planLimits.stepChars ||
      /[\x00-\x1f\x7f]/.test(step)
    ) {
      throw new Error(
        `Each step needs text of at most ${planLimits.stepChars} characters on one line.`,
      );
    }
    if (
      status !== "pending" &&
      status !== "in_progress" &&
      status !== "completed"
    )
      throw new Error("Invalid plan status.");
    const normalized = step.trim();
    if (seen.has(normalized.toLowerCase()))
      throw new Error("Plan steps must be distinct.");
    seen.add(normalized.toLowerCase());
    if (status === "in_progress" && ++active > 1)
      throw new Error("At most one step may be in progress.");
    return { step: normalized, status };
  });
}

export function createGetPlanTool(session: SessionStore): AgentTool {
  return {
    name: "get_plan",
    description: toolPrompts.getPlan.description,
    parallelSafe: true,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute() {
      return { content: JSON.stringify(session.getPlan() ?? null) };
    },
  };
}

export function createUpdatePlanTool(
  session: SessionStore,
): AgentTool<{ plan: PlanStep[]; explanation?: string }> {
  return {
    name: "update_plan",
    description: toolPrompts.updatePlan.description,
    parameters: {
      type: "object",
      properties: {
        plan: {
          type: "array",
          maxItems: planLimits.maxSteps,
          items: {
            type: "object",
            properties: {
              step: {
                type: "string",
                minLength: 1,
                maxLength: planLimits.stepChars,
                description: toolPrompts.updatePlan.step,
              },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed"],
              },
            },
            required: ["step", "status"],
            additionalProperties: false,
          },
        },
        explanation: {
          type: "string",
          maxLength: planLimits.explanationChars,
          description: toolPrompts.updatePlan.explanation,
        },
      },
      required: ["plan"],
      additionalProperties: false,
    },
    execute(args, ctx) {
      if (!ctx.callId)
        return {
          content: "ERROR: update_plan requires a call ID.",
          isError: true,
        };
      const plan = validatePlan(args.plan);
      if (
        args.explanation !== undefined &&
        (typeof args.explanation !== "string" ||
          args.explanation.length > planLimits.explanationChars)
      ) {
        return { content: "ERROR: explanation is too long.", isError: true };
      }
      const snapshot = session.appendPlanUpdate(
        ctx.callId,
        plan,
        args.explanation,
      );
      return { content: "Plan updated", meta: { plan: snapshot } };
    },
  };
}

/** Keep the root agent executing when the current prompt's plan still has unfinished steps. */
export function createPlanContinuityGate(
  session: SessionStore,
  maxBounces = agentDefaults.maxVerifyRetries,
): VerificationGate {
  let lastKey = "";
  let bounces = 0;
  return ({ terminatingTool }) => {
    if (terminatingTool) return { ok: true };
    const snapshot = session.getPlan();
    if (!snapshot || snapshot.plan.length === 0) return { ok: true };
    if (snapshot.promptNumber < session.getUserPromptCount()) {
      return { ok: true };
    }
    const remaining = snapshot.plan.filter(
      (step) => step.status !== "completed",
    );
    if (remaining.length === 0) return { ok: true };
    const key = `${snapshot.promptNumber}:${snapshot.revision}`;
    if (key !== lastKey) {
      lastKey = key;
      bounces = 0;
    }
    if (bounces >= maxBounces) return { ok: true };
    bounces++;
    const preview = remaining
      .slice(0, 5)
      .map((step) => `- [${step.status}] ${step.step}`)
      .join("\n");
    const extra =
      remaining.length > 5
        ? `\n- ... and ${remaining.length - 5} more step(s)`
        : "";
    return {
      ok: false,
      feedback:
        `The active session plan still has ${remaining.length} unfinished step(s):\n${preview}${extra}\n` +
        "Continue executing the remaining steps, call update_plan to mark completed or removed steps (or pass an empty plan to clear it), or call request_user_input if you genuinely need a user decision before proceeding.",
    };
  };
}
