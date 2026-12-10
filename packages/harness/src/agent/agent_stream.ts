import {
  prepareResponsePayload,
  streamResponse,
  summarizeContent,
  type InputContent,
  type ModelConfig,
  type ModelResponse,
  type ResponseItem,
  type ResponseToolDefinition,
  type ToolChoice,
} from "@axiom/core";
import { imageDefaults, providerDefaults } from "@axiom/settings";
import { sessionTitlePrompt } from "../prompts/session_title.ts";
import { ResponseReasoning } from "../session/response_reasoning.ts";
import { SessionTitleResponse } from "../session/session_title.ts";
import type { SessionStore } from "../session/session.ts";
import { assertWithinImageBudget, errorMessageOf } from "./agent_helpers.ts";
import type {
  AgentEvent,
  AgentOptions,
  AgentRunOptions,
} from "./agent_types.ts";
import type { ContextManager } from "./context_manager.ts";

export function validateQueuedMessages(params: {
  model: ModelConfig;
  queued: readonly InputContent[];
  toolDefs: readonly ResponseToolDefinition[];
  activeImageBytes: number;
}):
  | { ok: true; items: ResponseItem[] }
  | { ok: false; rejectedIndex: number; error: string } {
  const items: ResponseItem[] = params.queued.map((content) => ({
    role: "user",
    content,
  }));
  let imageBytes = params.activeImageBytes;
  for (const [index, content] of params.queued.entries()) {
    try {
      prepareResponsePayload(params.model, {
        input: [items[index]!],
        tools: params.toolDefs,
      });
      imageBytes += summarizeContent(content).imageBytes;
      assertWithinImageBudget(imageBytes, imageDefaults.maxRequestImageBytes);
    } catch (error) {
      return {
        ok: false,
        rejectedIndex: index,
        error: `Queued message rejected: ${errorMessageOf(error)}`,
      };
    }
  }
  return { ok: true, items };
}

export async function consumeTurnResponseStream(params: {
  model: ModelConfig;
  turn: number;
  isFinalTurn: boolean;
  requestInput: ResponseItem[];
  context: ContextManager;
  instructions?: string;
  responseTransport?: AgentOptions["responseTransport"];
  toolDefs: readonly ResponseToolDefinition[];
  finalTurnToolChoice?: ToolChoice;
  temperature?: number;
  signal: AbortSignal;
  session?: SessionStore;
  needsPlanningReview: boolean;
  nameResponse?: SessionTitleResponse;
  onModelRequest?: AgentRunOptions["onModelRequest"];
  onOutputStreamed?: () => void;
  emit: (ev: AgentEvent) => void;
}): Promise<{
  response: ModelResponse | null;
  reasoning: ResponseReasoning;
  suggestedTitle?: string;
}> {
  const {
    model,
    turn,
    isFinalTurn,
    requestInput,
    context,
    instructions,
    responseTransport,
    toolDefs,
    finalTurnToolChoice,
    temperature,
    signal,
    session,
    needsPlanningReview,
    onModelRequest,
    onOutputStreamed,
    emit,
  } = params;
  let nameResponse = params.nameResponse;
  let reasoning = new ResponseReasoning();
  let response: ModelResponse | null = null;
  let suggestedTitle: string | undefined;

  // Preserve the WebSocket continuation fast path when the caller leaves instructions unset.
  const titleInInstructions =
    nameResponse && responseTransport && instructions === undefined;
  const responseStream = streamResponse(model, {
    input: context.withTransientContext(
      nameResponse && !titleInInstructions
        ? [...requestInput, { role: "developer", content: sessionTitlePrompt }]
        : requestInput,
    ),
    instructions: titleInInstructions ? sessionTitlePrompt : instructions,
    transport: responseTransport,
    tools: toolDefs,
    compactThreshold: context.serverThreshold,
    toolChoice:
      isFinalTurn && finalTurnToolChoice
        ? finalTurnToolChoice
        : providerDefaults.toolChoice,
    temperature,
    signal,
  });

  try {
    onModelRequest?.("model_start");
    for await (const ev of responseStream) {
      if (ev.type === "model_retry") {
        if (ev.afterOutput) {
          onOutputStreamed?.();
          reasoning = new ResponseReasoning();
          if (nameResponse) nameResponse = new SessionTitleResponse();
        }
        emit({ ...ev, turn, operation: "response" });
        continue;
      }
      if (ev.type !== "done") onOutputStreamed?.();
      if (ev.type === "reasoning_delta") {
        if (session) reasoning.append(ev);
        emit({
          type: "reasoning_delta",
          turn,
          delta: ev.delta,
          kind: ev.kind,
          ...(ev.outputIndex !== undefined
            ? { outputIndex: ev.outputIndex }
            : {}),
          ...(ev.partIndex !== undefined ? { partIndex: ev.partIndex } : {}),
        });
      } else if (ev.type === "text_delta") {
        const delta = nameResponse
          ? nameResponse.visibleDelta(ev.delta)
          : ev.delta;
        if (delta && !needsPlanningReview)
          emit({ type: "text_delta", turn, delta });
      } else if (ev.type === "compaction_status") {
        emit({
          type: "context_activity",
          turn,
          activity: {
            kind: "compaction",
            mode: "server",
            status: ev.status,
          },
        });
      } else if (ev.type === "done") {
        const completed = nameResponse?.complete(ev.response);
        suggestedTitle = completed?.title;
        response = completed?.response ?? ev.response;
      }
    }
  } finally {
    onModelRequest?.("model_end");
  }

  return { response, reasoning, suggestedTitle };
}
