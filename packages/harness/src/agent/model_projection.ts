/** Rebuild a portable context when a conversation changes models. */

import type { ResponseItem } from "@axiom/core";
import { contextDefaults } from "@axiom/settings";
import { formatPriorToolResult } from "../prompts/context.ts";
import { headTailTruncate } from "../tools/files/fs_utils.ts";

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      if ("kind" in part && part.kind === "text" && "text" in part)
        return String(part.text);
      if ("kind" in part && part.kind === "image") return "[previous image]";
      if (
        "type" in part &&
        (part.type === "output_text" || part.type === "input_text") &&
        "text" in part
      )
        return String(part.text);
      return "";
    })
    .join("");
}

const PORTABLE_CALL_ID = /^[A-Za-z0-9_-]{1,64}$/;

interface PortableToolPairs {
  callIdsByIndex: Map<number, string>;
  outputIdsByIndex: Map<number, string>;
}

function collectPortableToolPairs(
  raw: readonly ResponseItem[],
): PortableToolPairs {
  const pendingCalls = new Map<string, number>();
  const callIdsByIndex = new Map<number, string>();
  const outputIdsByIndex = new Map<number, string>();
  const usedIds = new Set<string>();
  let nextSyntheticId = 1;

  const allocatePortableId = (rawId: string): string => {
    if (PORTABLE_CALL_ID.test(rawId) && !usedIds.has(rawId)) {
      usedIds.add(rawId);
      return rawId;
    }
    let candidate: string;
    do {
      candidate = `call_portable_${nextSyntheticId++}`;
    } while (usedIds.has(candidate));
    usedIds.add(candidate);
    return candidate;
  };

  for (let index = 0; index < raw.length; index++) {
    const item = raw[index]!;
    if (
      "type" in item &&
      item.type === "function_call" &&
      typeof item.call_id === "string" &&
      item.call_id.length > 0 &&
      typeof item.name === "string" &&
      item.name.length > 0 &&
      typeof item.arguments === "string" &&
      !pendingCalls.has(item.call_id)
    ) {
      pendingCalls.set(item.call_id, index);
    } else if (
      "type" in item &&
      item.type === "function_call_output" &&
      typeof item.call_id === "string" &&
      pendingCalls.has(item.call_id)
    ) {
      const callIndex = pendingCalls.get(item.call_id)!;
      pendingCalls.delete(item.call_id);
      const portableId = allocatePortableId(item.call_id);
      callIdsByIndex.set(callIndex, portableId);
      outputIdsByIndex.set(index, portableId);
    }
  }

  return { callIdsByIndex, outputIdsByIndex };
}

export function portableModelProjection(
  raw: readonly ResponseItem[],
): ResponseItem[] {
  const developer = raw.find(
    (item) => "role" in item && item.role === "developer",
  );
  const latestDeveloper = [...raw]
    .reverse()
    .find((item) => "role" in item && item.role === "developer");
  const { callIdsByIndex, outputIdsByIndex } = collectPortableToolPairs(raw);
  const portable: ResponseItem[] = [...(developer ? [developer] : [])];
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index]!;
    if ("role" in item && item.role === "user") {
      portable.push({ role: "user", content: textContent(item.content) });
    } else if (
      "type" in item &&
      item.type === "message" &&
      item.role === "assistant"
    ) {
      const text = textContent(item.content);
      if (text)
        portable.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
    } else if (
      "type" in item &&
      item.type === "function_call" &&
      callIdsByIndex.has(index)
    ) {
      portable.push({
        type: "function_call",
        call_id: callIdsByIndex.get(index)!,
        name: String(item.name),
        arguments: String(item.arguments),
      });
    } else if ("type" in item && item.type === "function_call_output") {
      const output = headTailTruncate(
        textContent(item.output),
        contextDefaults.portableToolResultChars,
      ).text;
      const portableCallId = outputIdsByIndex.get(index);
      if (portableCallId) {
        portable.push({
          type: "function_call_output",
          call_id: portableCallId,
          output,
        });
      } else {
        portable.push({
          role: "user",
          content: formatPriorToolResult(String(item.call_id), output),
        });
      }
    }
  }
  if (latestDeveloper && latestDeveloper !== developer)
    portable.push(latestDeveloper);
  return portable;
}
