import {
  summarizeContent,
  type InputContent,
  type ResponseItem,
  type ToolCall,
  type ToolResult,
  type UserInputQuestion,
  type UserInputResult,
} from "@axiom/core";
import { sessionDefaults } from "@axiom/settings";
import {
  formatUserInputInteraction,
  readUserInputCallQuestions,
} from "../tools/control/request_user_input.ts";
import { summarizeToolResult } from "../tools/tool_result_summary.ts";
import {
  generatedImageMetadata,
  generatedImageReferences,
  hasGeneratedImageSidecars,
} from "./generated_images.ts";
import {
  readableReasoning,
  type ReadableReasoning,
} from "./response_reasoning.ts";
import {
  assistantMessageText,
  isAssistantOutputMessage,
  isUserPrompt,
  userPreview,
  type ConversationHistoryEntry,
  type ConversationToolActivity,
  type JournalConversation,
  type RewindHistoryEntry,
  type RewindPoint,
} from "./session_helpers.ts";
import type { SessionItemRecord } from "./session_records.ts";

export interface ConversationHistoryState {
  filePath: string;
  items: readonly ResponseItem[];
  itemSources: readonly SessionItemRecord["source"][];
  itemTimestamps: readonly string[];
  scheduledPrompts: ReadonlyMap<
    number,
    NonNullable<SessionItemRecord["scheduledPrompt"]>
  >;
  journalConversation: JournalConversation;
  getTaskCheckActivity: (
    index: number,
  ) => { call: ToolCall; result: ToolResult }[];
}

export function buildConversationHistory(
  state: ConversationHistoryState,
  options?: { terminal: true },
): (ConversationHistoryEntry | ConversationToolActivity)[] {
  const history: (ConversationHistoryEntry | ConversationToolActivity)[] = [];
  const asked = new Map<string, UserInputQuestion[]>();
  const pendingTools = new Map<string, { call: ToolCall; started: boolean }>();
  const restoreToolActivity = (index: number) => {
    for (const { call, result } of state.getTaskCheckActivity(index)) {
      history.push(
        { type: "tool_start", call },
        { type: "tool_result", call, summary: summarizeToolResult(result) },
      );
    }
    for (const call of state.journalConversation.toolStarts.get(index) ?? []) {
      const pending = pendingTools.get(call.id);
      if (pending) pending.started = true;
      history.push({ type: "tool_start", call });
    }
  };
  const addReasoning = ({ text, kind }: ReadableReasoning, ts?: string) => {
    if (text)
      history.push({ role: "reasoning", text, ts, reasoningKind: kind });
  };
  let responseEnd = 0;
  for (let index = 0; index <= state.items.length; index++) {
    if (options?.terminal) restoreToolActivity(index);
    for (const {
      end,
      ts,
      streamedReasoning,
    } of state.journalConversation.responses.get(index) ?? []) {
      // Both clients show one reasoning block per response, even if its parts
      // are interleaved with messages. Keep separate reply slots for Bridge.
      responseEnd = end;
      const output = state.items.slice(index, end);
      addReasoning(readableReasoning(output, streamedReasoning), ts);
      if (options?.terminal) {
        const text = output.map(assistantMessageText).join("");
        if (text) history.push({ role: "assistant", text, ts });
      }
    }
    const item = state.items[index];
    if (!item) break;
    if (
      index < responseEnd &&
      "type" in item &&
      (item.type === "reasoning" ||
        (options?.terminal && item.type === "message"))
    )
      continue;
    if (
      "role" in item &&
      item.role === "user" &&
      state.itemSources[index] !== "internal"
    ) {
      const content = item.content as InputContent;
      let imageNumber = 0;
      const text =
        typeof content === "string"
          ? content
          : content
              .map((part) =>
                part.kind === "text" ? part.text : `[Image ${++imageNumber}]`,
              )
              .join("");
      const scheduledPrompt = state.scheduledPrompts.get(index);
      history.push({
        role: "user",
        text,
        ts: state.itemTimestamps[index],
        ...(scheduledPrompt ? { scheduledPrompt } : {}),
      });
    } else if (
      "type" in item &&
      item.type === "function_call" &&
      typeof item.call_id === "string" &&
      typeof item.name === "string" &&
      typeof item.arguments === "string"
    ) {
      if (options?.terminal) {
        const call = {
          id: item.call_id,
          name: item.name,
          argumentsJson: item.arguments,
        };
        // Older sessions recorded calls as plain items without tool dispatch records.
        const started = index >= responseEnd;
        pendingTools.set(call.id, { call, started });
        if (started) history.push({ type: "tool_start", call });
      }
      if (item.name === "request_user_input") {
        try {
          asked.set(item.call_id, readUserInputCallQuestions(item.arguments));
        } catch {
          /* Malformed historical calls are shown by the normal repair path. */
        }
      }
    } else if (
      "type" in item &&
      item.type === "function_call_output" &&
      typeof item.call_id === "string"
    ) {
      const pending = pendingTools.get(item.call_id);
      pendingTools.delete(item.call_id);
      if (pending && !pending.started)
        history.push({ type: "tool_start", call: pending.call });
      const questions = asked.get(item.call_id);
      if (questions) {
        asked.delete(item.call_id);
        try {
          const result = JSON.parse(item.output as string) as UserInputResult;
          const text = formatUserInputInteraction(questions, result);
          history.push({
            role: "interaction",
            text,
            ts: state.itemTimestamps[index],
          });
        } catch {
          /* Keep malformed tool output out of the visible transcript. */
        }
      }
      const status = state.journalConversation.toolResults.get(index);
      const generated = generatedImageReferences(status);
      if (pending) {
        const summary =
          status &&
          summarizeToolResult(
            { ...status, content: item.output as InputContent },
            generated.length > 0,
          );
        history.push({ type: "tool_result", call: pending.call, summary });
      } else if (!options?.terminal && generated.length > 0) {
        const images = generated.map((image) =>
          generatedImageMetadata(state.filePath, image),
        );
        history.push({
          role: "assistant",
          text: images
            .map(
              (metadata) =>
                `Generated image ${metadata.id}. Saved to ${metadata.path}`,
            )
            .join("\n"),
          ts: state.itemTimestamps[index],
          generatedImages: images,
        });
      }
    } else if ("type" in item && item.type === "reasoning") {
      // Older item journals have no response boundary. Group only adjacent
      // reasoning items saved together and apply the same selection rule.
      const ts = state.itemTimestamps[index];
      responseEnd = index + 1;
      while (responseEnd < state.items.length) {
        const next = state.items[responseEnd]!;
        if (
          !("type" in next) ||
          next.type !== "reasoning" ||
          state.itemTimestamps[responseEnd] !== ts ||
          state.journalConversation.responses.has(responseEnd)
        )
          break;
        responseEnd++;
      }
      addReasoning(
        readableReasoning(state.items.slice(index, responseEnd)),
        ts,
      );
    } else if (isAssistantOutputMessage(item)) {
      const text = assistantMessageText(item);
      if (text)
        history.push({
          role: "assistant",
          text,
          ts: state.itemTimestamps[index],
          ...(!options?.terminal &&
            state.journalConversation.replyOutputs.get(index)),
        });
    }
  }
  return history;
}

export function findLastMessageTimestamp(
  items: readonly ResponseItem[],
  itemSources: readonly SessionItemRecord["source"][],
  itemTimestamps: readonly string[],
): string | undefined {
  let latest: string | undefined;
  for (let index = items.length - 1; index >= 0; index--) {
    const timestamp = itemTimestamps[index];
    if (!timestamp || (latest && timestamp <= latest)) continue;
    const item = items[index]!;
    if (isUserPrompt(item, itemSources[index]) || assistantMessageText(item))
      latest = timestamp;
  }
  return latest;
}

export function collectRewindPoints(
  items: readonly ResponseItem[],
  itemSources: readonly SessionItemRecord["source"][],
): RewindPoint[] {
  const points: RewindPoint[] = [];
  for (const [index, item] of items.entries()) {
    if (
      !("role" in item && item.role === "user") ||
      itemSources[index] === "internal"
    )
      continue;
    points.push({
      number: points.length + 1,
      preview: userPreview(item.content as InputContent),
    });
  }
  return points;
}

export function collectRewindHistory(
  items: readonly ResponseItem[],
  itemSources: readonly SessionItemRecord["source"][],
  journalConversation: JournalConversation,
): RewindHistoryEntry[] {
  const history: RewindHistoryEntry[] = [];
  for (const [index, item] of items.entries()) {
    if (
      "role" in item &&
      item.role === "user" &&
      itemSources[index] !== "internal"
    ) {
      history.push({
        number: history.length + 1,
        preview: userPreview(item.content as InputContent),
      });
      continue;
    }
    const prompt = history.at(-1);
    if (!prompt || !("type" in item)) continue;
    if (item.type === "function_call_output") {
      const [image] = generatedImageReferences(
        journalConversation.toolResults.get(index),
      );
      if (image) prompt.responsePreview ??= `[Generated image ${image.id}]`;
      continue;
    }
    if (!isAssistantOutputMessage(item)) continue;
    const reply = item.content
      .filter(
        (part): part is { type: "output_text"; text: string } =>
          typeof part === "object" &&
          part !== null &&
          "type" in part &&
          part.type === "output_text" &&
          "text" in part &&
          typeof part.text === "string",
      )
      .map((part) => part.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (reply)
      prompt.responsePreview = reply.slice(
        0,
        sessionDefaults.responsePreviewChars,
      );
  }
  return history;
}

export function computeSessionStats(
  items: readonly ResponseItem[],
  journalConversation: JournalConversation,
  totals: {
    turns: number;
    billedTokens: number;
    rawPromptTokens: number;
    cachedTokens: number;
  },
) {
  let images = 0;
  let imageBytes = 0;
  for (const item of items) {
    const content =
      "role" in item && item.role === "user"
        ? item.content
        : "type" in item && item.type === "function_call_output"
          ? item.output
          : null;
    if (!Array.isArray(content)) continue;
    const summary = summarizeContent(content);
    images += summary.imageCount;
    imageBytes += summary.imageBytes;
  }
  for (const result of journalConversation.toolResults.values()) {
    if (hasGeneratedImageSidecars(result)) {
      for (const image of generatedImageReferences(result)) {
        images++;
        imageBytes += image.bytes;
      }
    } else if (result.attachments?.length) {
      const summary = summarizeContent(result.attachments);
      images += summary.imageCount;
      imageBytes += summary.imageBytes;
    }
  }
  const cacheHitRate =
    totals.rawPromptTokens > 0
      ? Math.round((totals.cachedTokens / totals.rawPromptTokens) * 1000) / 10
      : 0;
  return {
    turns: totals.turns,
    items: items.length,
    billedTokens: totals.billedTokens,
    rawPromptTokens: totals.rawPromptTokens,
    cachedTokens: totals.cachedTokens,
    cacheHitRate,
    images,
    imageBytes,
  };
}
