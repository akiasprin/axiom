import type { ResponseItem, ToolResult, UserInputQuestion } from "@axiom/core";
import type { TurnSummary } from "../agent/agent_types.ts";
import type { TaskGraphSnapshot, TaskNode } from "../tasks/task_graph.ts";
import { readUserInputCallQuestions } from "../tools/control/request_user_input.ts";
import {
  generatedImageReferences,
  generatedImageToolName,
  type StoredToolResult,
} from "./generated_images.ts";
import type {
  SessionItemRecord,
  SessionPlanUpdateRecord,
  SessionTurnStatsRecord,
} from "./session_records.ts";
import type { TurnRecovery } from "./turn_recovery.ts";

export function findPendingUserInputCalls(
  items: readonly ResponseItem[],
  turnRecovery: TurnRecovery | undefined,
  isPlanningToolCall: (callId: string) => boolean,
): Array<{
  callId: string;
  questions: UserInputQuestion[];
  planning?: true;
}> {
  const pending = new Map<string, UserInputQuestion[]>();
  for (const item of items) {
    if (
      "type" in item &&
      item.type === "function_call" &&
      item.name === "request_user_input" &&
      typeof item.call_id === "string" &&
      typeof item.arguments === "string"
    ) {
      try {
        pending.set(item.call_id, readUserInputCallQuestions(item.arguments));
      } catch {
        /* The usual interrupted-tool repair will report malformed calls. */
      }
    } else if (
      "type" in item &&
      item.type === "function_call_output" &&
      typeof item.call_id === "string"
    )
      pending.delete(item.call_id);
  }
  return [...pending]
    .filter(([callId]) => !turnRecovery?.results.has(callId))
    .map(([callId, questions]) => ({
      callId,
      questions,
      ...(isPlanningToolCall(callId) ? { planning: true as const } : {}),
    }));
}

export function normalizeStoredToolResult(
  turnRecovery: TurnRecovery | undefined,
  callId: string,
  result: StoredToolResult,
): StoredToolResult {
  const call = turnRecovery?.response?.toolCalls.find(
    (tool) => tool.id === callId,
  );
  if (call?.name === generatedImageToolName && result.attachments?.length) {
    const images = generatedImageReferences(result);
    if (images.length === result.attachments.length) {
      const { attachments, ...rest } = result;
      return result.generatedImages
        ? { ...rest, generatedImages: images }
        : { ...rest, generatedImage: images[0] };
    }
  }
  return result;
}

export function buildInterruptedToolResult(
  callId: string,
  started: boolean | undefined,
  planUpdates: readonly SessionPlanUpdateRecord[],
  taskGraphs: ReadonlyMap<string, TaskGraphSnapshot>,
  getDeliveredTaskMessageIds: (
    graphId: string,
    task: Pick<TaskNode, "id" | "retryId">,
  ) => ReadonlySet<string> | undefined,
): ToolResult {
  if (planUpdates.some((record) => record.callId === callId))
    return { content: "Plan updated" };
  for (const graph of taskGraphs.values()) {
    for (const task of graph.tasks) {
      const message = task.messages?.find((entry) => entry.callId === callId);
      if (!message) continue;
      let { status } = message;
      if (status === "queued" || status === "unconfirmed") {
        const delivered = getDeliveredTaskMessageIds(graph.id, {
          id: task.id,
          retryId: message.retryId,
        });
        if (delivered?.has(message.id)) status = "delivered";
        else if (delivered && status === "unconfirmed") status = "undelivered";
      }
      return {
        content: JSON.stringify({
          graphId: graph.id,
          taskId: task.id,
          messageId: message.id,
          status,
          retryId: message.retryId,
        }),
      };
    }
  }
  const graph = [...taskGraphs.values()].find(
    (entry) => entry.callId === callId || entry.retryCallId === callId,
  );
  if (graph)
    return {
      content: JSON.stringify({
        id: graph.id,
        status: graph.status,
        ...(graph.retryCallId === callId
          ? {
              revision: graph.revision,
              definitionRevision: graph.definitionRevision,
            }
          : {}),
        tasks: graph.tasks.map((task) => ({
          id: task.id,
          status: task.status,
        })),
      }),
    };
  if (started === false)
    return {
      isError: true,
      content:
        "ERROR: This tool call was skipped because the previous run was interrupted before dispatch.",
    };
  const detail =
    "The previous run stopped before this tool result was recorded. The tool may have run; inspect current state before retrying.";
  return {
    isError: true,
    content: `ERROR: ${started ? "Tool outcome unknown. " : ""}${detail}`,
  };
}

export function findOpenToolCallIds(
  items: readonly ResponseItem[],
  excludeCallIds: ReadonlySet<string>,
): string[] {
  const pending = new Map<string, string>();
  for (const item of items) {
    if (
      "type" in item &&
      item.type === "function_call" &&
      typeof item.call_id === "string"
    ) {
      pending.set(item.call_id, typeof item.name === "string" ? item.name : "");
    } else if (
      "type" in item &&
      item.type === "function_call_output" &&
      typeof item.call_id === "string"
    ) {
      pending.delete(item.call_id);
    }
  }
  for (const callId of excludeCallIds) pending.delete(callId);
  return [...pending.keys()];
}

export function assertNoDuplicateToolCallIds(
  items: readonly ResponseItem[],
  callIds: ReadonlySet<string>,
): void {
  if (
    callIds.size &&
    items.some(
      (item) =>
        "type" in item &&
        item.type === "function_call" &&
        typeof item.call_id === "string" &&
        callIds.has(item.call_id),
    )
  ) {
    throw new Error(
      "Model response reused a tool call ID already present in this session.",
    );
  }
}

export function serializeSessionItems(
  newItems: readonly ResponseItem[],
  currentModelId: string,
  isPrompt: (
    item: ResponseItem,
    source?: SessionItemRecord["source"],
  ) => boolean,
  source?: SessionItemRecord["source"],
  taskMessageIds?: readonly string[],
  scheduledPrompt?: SessionItemRecord["scheduledPrompt"],
): { ts: string; serialized: string } {
  if (
    scheduledPrompt &&
    (newItems.length !== 1 || !isPrompt(newItems[0]!, source))
  )
    throw new Error("A scheduled prompt requires one user item.");
  if (
    taskMessageIds &&
    (taskMessageIds.length !== newItems.length ||
      newItems.some((item) => !isPrompt(item, source)))
  )
    throw new Error("Task message IDs require matching user items.");
  const ts = new Date().toISOString();
  const lines = newItems.map((item, index) =>
    JSON.stringify({
      type: "item",
      ts,
      modelId: currentModelId,
      item,
      ...(source ? { source } : {}),
      ...(taskMessageIds ? { taskMessageId: taskMessageIds[index] } : {}),
      ...(scheduledPrompt ? { scheduledPrompt } : {}),
    }),
  );
  return { ts, serialized: `${lines.join("\n")}\n` };
}

export function buildTurnStatsRecord(
  currentModelId: string,
  summary: TurnSummary,
  turnRecovery: TurnRecovery | undefined,
  recoveryId?: string,
): SessionTurnStatsRecord | undefined {
  if (recoveryId && turnRecovery?.request.id !== recoveryId)
    throw new Error("Turn statistics do not match the active model turn.");
  if (recoveryId && turnRecovery?.statsSaved) return undefined;
  return {
    type: "turn_stats",
    ts: new Date().toISOString(),
    modelId: currentModelId,
    turn: summary.turn,
    usage: summary.usage,
    latencyMs: summary.latencyMs,
    ...(summary.performance ? { performance: summary.performance } : {}),
    toolCount: summary.toolCalls.length,
    ...(turnRecovery?.request.skills?.active.length
      ? { transientContext: true }
      : {}),
    ...(recoveryId ? { recoveryId } : {}),
  };
}

export function abandonTurnRecovery(
  recovery: TurnRecovery | undefined,
  questions: ReadonlySet<string>,
  getInterruptedToolResult: (callId: string, started?: boolean) => ToolResult,
  saveToolResult: (
    id: string,
    callId: string,
    result: StoredToolResult,
  ) => void,
  projectToolResult: (id: string, callId: string) => void,
  closeModelTurn: (id: string) => void,
): number {
  let interrupted = 0;
  if (!recovery) return interrupted;
  for (const call of recovery.response?.toolCalls.slice(
    recovery.outputs.size,
  ) ?? []) {
    if (questions.has(call.id)) break;
    if (!recovery.results.has(call.id)) {
      saveToolResult(
        recovery.request.id,
        call.id,
        getInterruptedToolResult(call.id, recovery.started.has(call.id)),
      );
      interrupted++;
    }
    projectToolResult(recovery.request.id, call.id);
  }
  closeModelTurn(recovery.request.id);
  return interrupted;
}

export function getRecoverableTurnForModel(
  turnRecovery: TurnRecovery | undefined,
  modelKey: string,
  itemCount: number,
): TurnRecovery | undefined {
  if (!turnRecovery || turnRecovery.request.modelKey !== modelKey)
    return undefined;
  const end =
    turnRecovery.request.throughItem +
    (turnRecovery.response?.output.length ?? 0) +
    turnRecovery.outputs.size;
  return end === itemCount ? turnRecovery : undefined;
}

export function buildInterruptedToolOutputItems(
  items: readonly ResponseItem[],
  questions: ReadonlySet<string>,
  getInterruptedToolResult: (callId: string) => ToolResult,
): ResponseItem[] {
  return findOpenToolCallIds(items, questions).map((callId) => ({
    type: "function_call_output",
    call_id: callId,
    output: getInterruptedToolResult(callId).content,
  }));
}
