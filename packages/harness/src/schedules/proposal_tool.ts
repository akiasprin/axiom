import {
  resolvePermissions,
  type AgentTool,
  type PermissionMode,
} from "@axiom/core";
import { validateScheduleSpec } from "./calendar.ts";
import type { ScheduleProposalResult, ScheduleSpec } from "./types.ts";

export function createProposeScheduleTool(
  propose: (
    spec: ScheduleSpec,
    requestId: string,
    signal?: AbortSignal,
  ) => Promise<ScheduleProposalResult>,
  permission?: PermissionMode,
): AgentTool<ScheduleSpec> {
  const autoApprove =
    permission !== undefined && resolvePermissions(permission).autoApprove;
  return {
    name: "propose_schedule",
    description: [
      "Propose a future prompt schedule for the current session.",
      autoApprove
        ? "The current permission automatically approves valid schedules."
        : "The user must confirm this exact trigger and full prompt before anything is saved.",
      "Use plain text for the prompt and include the context needed for a future turn. Use this tool only for future runs. Report a schedule as saved only when the result status is created.",
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          minLength: 1,
          description:
            "The full plain text prompt to submit to this session on each scheduled run.",
        },
        trigger: {
          type: "object",
          description:
            "Supply kind and the fields for that kind. Once requires at. Interval requires everyMs. Calendar requires time, timeZone, and on.",
          properties: {
            kind: { type: "string", enum: ["once", "interval", "calendar"] },
            at: {
              type: "string",
              description:
                "For once, an ISO timestamp with Z or an explicit UTC offset.",
            },
            everyMs: {
              type: "integer",
              minimum: 1,
              description: "For interval, the repeat interval in milliseconds.",
            },
            time: {
              type: "string",
              description:
                "For calendar, the local time in 24-hour HH:MM format.",
            },
            timeZone: {
              type: "string",
              description:
                "For calendar, an IANA time zone such as America/New_York.",
            },
            on: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["daily", "weekly", "monthly"] },
                days: {
                  type: "array",
                  items: { type: "integer", minimum: 0, maximum: 31 },
                  minItems: 1,
                  maxItems: 31,
                  description:
                    "For weekly, list weekdays from Sunday (0) to Saturday (6). For monthly, list days from 1 to 31. Omit days for daily.",
                },
              },
              required: ["kind"],
              additionalProperties: false,
            },
          },
          required: ["kind"],
          additionalProperties: false,
        },
      },
      required: ["prompt", "trigger"],
      additionalProperties: false,
    },
    async execute(args, ctx) {
      const spec = validateScheduleSpec(args);
      const result: ScheduleProposalResult = ctx.callId
        ? await propose(spec, ctx.callId, ctx.signal)
        : {
            status: "unavailable",
            reason: "A tool call ID is required to propose a schedule.",
          };
      return {
        content: JSON.stringify(result),
        ...(autoApprove && result.status === "created"
          ? { meta: { approval: "automatic" } }
          : {}),
      };
    },
  };
}
