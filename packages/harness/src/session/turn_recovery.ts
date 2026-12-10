import type {
  ModelResponse,
  ResponseItem,
  ToolCall,
  ToolResult,
} from "@axiom/core";
import {
  isSkillRunState,
  rememberBuiltinSkill,
  type ActiveSkill,
  type SkillRunState,
} from "../skills/run.ts";
import type { StoredToolResult } from "./generated_images.ts";
import type { ReadableReasoning } from "./response_reasoning.ts";
import { parseReplyWorkspace, type ReplyWorkspace } from "./reply_workspace.ts";

interface TurnRequest {
  type: "turn_request";
  id: string;
  ts: string;
  modelKey: string;
  turn: number;
  throughItem: number;
  skills?: SkillRunState;
  planning?: true;
  replyWorkspace?: ReplyWorkspace;
}

export type TurnRecoveryRecord =
  | TurnRequest
  | ({ id: string; ts: string } & (
      | {
          type: "turn_response";
          response: ModelResponse;
          streamedReasoning?: ReadableReasoning;
        }
      | { type: "tool_dispatch"; callId: string }
      | { type: "tool_result"; callId: string; result: StoredToolResult }
      | { type: "tool_output"; callId: string; replacement?: ToolResult }
      | { type: "turn_closed"; reason?: string; error?: string }
    ));

export interface TurnRecovery {
  request: TurnRequest;
  response?: ModelResponse;
  started: Set<string>;
  results: Map<string, StoredToolResult>;
  outputs: Map<string, StoredToolResult>;
  statsSaved: boolean;
}

export function isTurnRecoveryRecord(record: {
  type: string;
}): record is TurnRecoveryRecord {
  return (
    record.type === "turn_request" ||
    record.type === "turn_response" ||
    record.type === "tool_dispatch" ||
    record.type === "tool_result" ||
    record.type === "tool_output" ||
    record.type === "turn_closed"
  );
}

/** References into the projected conversation, including events between items. */
export function createJournalConversation() {
  return {
    // An empty output can share its item boundary with the next response.
    responses: new Map<
      number,
      { end: number; ts: string; streamedReasoning?: ReadableReasoning }[]
    >(),
    replyWorkspaces: new Map<string, ReplyWorkspace>(),
    replyOutputs: new Map<number, { requestId: string; outputIndex: number }>(),
    planningCalls: new Set<string>(),
    planningRequestBoundaries: new Set<number>(),
    activeBuiltinSkills: new Map<string, ActiveSkill>(),
    toolStarts: new Map<number, ToolCall[]>(),
    toolResults: new Map<
      number,
      Pick<
        StoredToolResult,
        | "isError"
        | "truncated"
        | "meta"
        | "attachments"
        | "generatedImage"
        | "generatedImages"
      >
    >(),
  };
}

type AppendItems = (items: readonly ResponseItem[], ts: string) => void;

export function applyTurnRecoveryRecord(
  state: TurnRecovery | undefined,
  record: TurnRecoveryRecord,
  itemCount: number,
  append: AppendItems,
  persist?: () => void,
  conversation?: ReturnType<typeof createJournalConversation>,
): TurnRecovery | undefined {
  if (record.type === "turn_request") {
    if (
      record.throughItem !== itemCount ||
      !Number.isSafeInteger(record.turn) ||
      record.turn < 1 ||
      typeof record.modelKey !== "string" ||
      !/^[a-f0-9]{24}$/.test(record.id) ||
      (record.skills !== undefined && !isSkillRunState(record.skills)) ||
      (record.planning !== undefined && record.planning !== true) ||
      (state?.response &&
        state.outputs.size !== state.response.toolCalls.length)
    ) {
      throw new Error("Invalid model turn recovery boundary.");
    }
    persist?.();
    if (conversation) {
      // Never let a duplicated ID redirect an earlier reply to a different root.
      conversation.replyWorkspaces.set(
        record.id,
        conversation.replyWorkspaces.has(record.id)
          ? { version: 1, kind: "unavailable" }
          : parseReplyWorkspace(record.replyWorkspace),
      );
      if (record.planning)
        conversation.planningRequestBoundaries.add(record.throughItem);
      for (const skill of record.skills?.active ?? [])
        rememberBuiltinSkill(
          conversation.activeBuiltinSkills,
          skill,
          skill.paths,
        );
    }
    return {
      request: record,
      started: new Set(),
      results: new Map(),
      outputs: new Map(),
      statsSaved: false,
    };
  }
  if (!state || state.request.id !== record.id)
    throw new Error("Recovery record belongs to a different model turn.");
  switch (record.type) {
    case "turn_response": {
      const { output, toolCalls } = record.response;
      if (
        state.response ||
        state.request.throughItem !== itemCount ||
        !Array.isArray(output) ||
        !Array.isArray(toolCalls)
      ) {
        throw new Error("Invalid model response recovery record.");
      }
      const calls = output.filter((item) => item.type === "function_call");
      if (
        calls.length !== toolCalls.length ||
        new Set(toolCalls.map((call) => call.id)).size !== calls.length ||
        calls.some(
          (item, index) =>
            !item.call_id ||
            item.call_id !== toolCalls[index]!.id ||
            item.name !== toolCalls[index]!.name ||
            item.arguments !== toolCalls[index]!.argumentsJson,
        )
      ) {
        throw new Error(
          "Model response contains invalid or duplicate tool call IDs.",
        );
      }
      persist?.();
      state.response = record.response;
      if (conversation) {
        const fallback = record.streamedReasoning;
        const streamedReasoning =
          (fallback?.kind === "text" || fallback?.kind === "summary") &&
          typeof fallback.text === "string"
            ? fallback
            : undefined;
        if (output.length || streamedReasoning) {
          const responses = conversation.responses.get(itemCount) ?? [];
          responses.push({
            end: itemCount + output.length,
            ts: record.ts,
            streamedReasoning,
          });
          conversation.responses.set(itemCount, responses);
        }
      }
      // Legacy requests have no binding. Preserve the raw output index even
      // when preceding reasoning or calls are hidden from conversation history.
      if (conversation && state.request.replyWorkspace !== undefined) {
        for (const [outputIndex, item] of output.entries()) {
          if (
            item.type === "message" &&
            (item.role === "assistant" || item.role === undefined)
          )
            conversation.replyOutputs.set(itemCount + outputIndex, {
              requestId: record.id,
              outputIndex,
            });
        }
      }
      if (state.request.planning && conversation)
        for (const call of toolCalls) conversation.planningCalls.add(call.id);
      append(output, record.ts);
      return state;
    }
    case "tool_dispatch": {
      const call = state.response?.toolCalls.find(
        (tool) => tool.id === record.callId,
      );
      if (
        !call ||
        state.started.has(record.callId) ||
        state.results.has(record.callId)
      ) {
        throw new Error(
          "Tool call has already been dispatched or is absent from this response.",
        );
      }
      persist?.();
      state.started.add(record.callId);
      if (conversation) {
        const starts = conversation.toolStarts.get(itemCount);
        if (starts) starts.push(call);
        else conversation.toolStarts.set(itemCount, [call]);
      }
      return state;
    }
    case "tool_result":
      if (
        !state.response?.toolCalls.some((call) => call.id === record.callId) ||
        state.results.has(record.callId)
      ) {
        throw new Error("Invalid or duplicate tool result in model turn.");
      }
      persist?.();
      state.results.set(record.callId, record.result);
      return state;
    case "tool_output": {
      const result: StoredToolResult | undefined =
        record.replacement ?? state.results.get(record.callId);
      const { response } = state;
      const call = response?.toolCalls[state.outputs.size];
      if (
        !result ||
        !state.results.has(record.callId) ||
        !response ||
        call?.id !== record.callId ||
        state.request.throughItem +
          response.output.length +
          state.outputs.size !==
          itemCount
      ) {
        throw new Error("Tool outputs must enter history in model call order.");
      }
      persist?.();
      state.outputs.set(record.callId, result);
      if (conversation && !result.isError) {
        const skill = result.meta?.skill;
        if (call.name === "skill_load")
          rememberBuiltinSkill(conversation.activeBuiltinSkills, skill);
        else if (
          call.name === "skill_read" &&
          skill &&
          typeof skill === "object" &&
          "path" in skill &&
          typeof skill.path === "string"
        )
          rememberBuiltinSkill(conversation.activeBuiltinSkills, skill, [
            skill.path,
          ]);
      }
      const { elapsedMs, generatedImageId } = result.meta ?? {};
      conversation?.toolResults.set(itemCount, {
        isError: result.isError,
        truncated: result.truncated,
        ...(result.generatedImages
          ? { generatedImages: result.generatedImages }
          : {}),
        ...(result.generatedImage
          ? { generatedImage: result.generatedImage }
          : {}),
        ...(result.attachments?.length
          ? { attachments: result.attachments }
          : {}),
        ...(typeof elapsedMs === "number" ||
        typeof generatedImageId === "string"
          ? { meta: { elapsedMs, generatedImageId } }
          : {}),
      });
      append(
        [
          {
            type: "function_call_output",
            call_id: record.callId,
            output: result.content,
          },
        ],
        record.ts,
      );
      return state;
    }
    case "turn_closed":
      persist?.();
      return undefined;
  }
}
