import {
  streamResponse,
  type ModelConfig,
  type ToolDefinition,
} from "@axiom/core";
import { changeDefaults } from "@axiom/settings";
import {
  assignLogicalGroupsDescription,
  organizeChangesInstructions,
} from "../prompts/changes.ts";

export interface ChangeForOrganization {
  id: string;
  path: string;
  before: string;
  after: string;
  context: string;
  kind: "created" | "modified" | "deleted";
}

export interface ChangeOrganizationInput {
  edits: ChangeForOrganization[];
  groups: Array<{ title: string; examples: ChangeForOrganization[] }>;
}

export interface ChangeAssignment {
  id: string;
  title: string;
}

const assignmentTool: ToolDefinition = {
  name: "assign_logical_groups",
  strict: false,
  description: assignLogicalGroupsDescription,
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["assignments"],
    properties: {
      assignments: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "title"],
          properties: {
            id: { type: "string", pattern: "^[0-9a-f]{12}$" },
            title: {
              type: "string",
              minLength: 1,
              maxLength: changeDefaults.maxGroupTitleChars,
            },
          },
        },
      },
    },
  },
};

export async function suggestChangeGroups(
  model: ModelConfig,
  input: ChangeOrganizationInput,
  goals: readonly string[],
  signal?: AbortSignal,
): Promise<ChangeAssignment[]> {
  const { maxRecentGoals, maxRecentGoalChars, outputTargetTokens } =
    changeDefaults.organization;
  const target = Math.min(
    model.maxOutputTokens ?? Infinity,
    outputTargetTokens,
  );
  for await (const event of streamResponse(model, {
    input: [
      {
        role: "developer",
        content: `${organizeChangesInstructions} Aim to return the assignments within ${target} tokens.`,
      },
      {
        role: "user",
        content: JSON.stringify({
          edits: input.edits,
          existingGroups: input.groups,
          recentGoals: goals
            .slice(-maxRecentGoals)
            .map((goal) => goal.slice(0, maxRecentGoalChars)),
        }),
      },
    ],
    tools: [assignmentTool],
    toolChoice: { type: "function", name: assignmentTool.name },
    signal,
  })) {
    if (event.type !== "done") continue;
    const [call] = event.response.toolCalls;
    if (
      event.response.toolCalls.length !== 1 ||
      call?.name !== assignmentTool.name
    )
      break;
    let decoded: { assignments?: unknown } | null;
    try {
      decoded = JSON.parse(call.argumentsJson);
    } catch {
      break;
    }
    if (
      !Array.isArray(decoded?.assignments) ||
      decoded.assignments.length > input.edits.length
    )
      break;
    const seen = new Set<string>();
    const eligible = new Set(input.edits.map(({ id }) => id));
    const assignments: ChangeAssignment[] = [];
    for (const item of decoded.assignments) {
      if (
        !item ||
        typeof item.id !== "string" ||
        typeof item.title !== "string" ||
        !item.title.trim() ||
        item.title.length > changeDefaults.maxGroupTitleChars ||
        !eligible.has(item.id) ||
        seen.has(item.id)
      ) {
        throw new Error(
          "The model returned an invalid logical group assignment.",
        );
      }
      seen.add(item.id);
      assignments.push({ id: item.id, title: item.title });
    }
    return assignments;
  }
  throw new Error("The model did not return logical group assignments.");
}
