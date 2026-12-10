/** Keep model requests within the image budget by replacing older images with a note. */

import {
  summarizeContent,
  type InputContent,
  type ResponseItem,
} from "@axiom/core";
import { imageDefaults } from "@axiom/settings";

export interface ContextImageLimits {
  /** Images left after a prune. */
  kept: number;
  /** Prune once more images than this are in context. */
  pruneCount: number;
  /** Bytes left after a prune. */
  keptBytes: number;
  /** Prune once images exceed this many bytes. */
  pruneBytes: number;
}

export const contextImageLimits: ContextImageLimits = {
  kept: imageDefaults.contextImagesKept,
  pruneCount: imageDefaults.contextImagesPruneCount,
  keptBytes: imageDefaults.contextImageKeptBytes,
  pruneBytes: imageDefaults.contextImagePruneBytes,
};

export const prunedImageNote =
  "[Earlier image removed from the model context to stay within the image budget. View it again if you still need it.]";

interface ImageRef {
  item: number;
  part: number;
  bytes: number;
}

function imageParts(item: ResponseItem): unknown[] | undefined {
  const content =
    "role" in item && (item.role === "user" || item.role === "developer")
      ? item.content
      : "type" in item && item.type === "function_call_output"
        ? item.output
        : undefined;
  return Array.isArray(content) ? content : undefined;
}

function imageBytes(part: unknown): number | undefined {
  const summary = summarizeContent([part] as InputContent);
  return summary.imageCount ? summary.imageBytes : undefined;
}

function note(part: unknown): unknown {
  return (part as { type?: unknown }).type === "input_image"
    ? { type: "input_text", text: prunedImageNote }
    : { kind: "text", text: prunedImageNote };
}

/**
 * Replace images that arrived before the newest ones. Pruning is replayed in
 * arrival order, so a longer history only ever removes more of the oldest
 * images, and it happens once per batch rather than for every new image. The
 * latest user message with images is never pruned: it is usually the request
 * being worked on, and compaction must find it unchanged.
 */
export function pruneContextImages(
  items: readonly ResponseItem[],
  limits: ContextImageLimits = contextImageLimits,
): ResponseItem[] {
  const refs: ImageRef[] = [];
  let protectedItem = -1;
  items.forEach((item, index) => {
    imageParts(item)?.forEach((part, partIndex) => {
      const bytes = imageBytes(part);
      if (bytes === undefined) return;
      refs.push({ item: index, part: partIndex, bytes });
      if ("role" in item && item.role === "user") protectedItem = index;
    });
  });
  let start = 0;
  let keptBytes = 0;
  for (let index = 0; index < refs.length; index++) {
    keptBytes += refs[index]!.bytes;
    if (
      index - start + 1 <= limits.pruneCount &&
      keptBytes <= limits.pruneBytes
    )
      continue;
    while (
      start < index &&
      (index - start + 1 > limits.kept || keptBytes > limits.keptBytes)
    )
      keptBytes -= refs[start++]!.bytes;
  }
  const pruned = new Map<number, Set<number>>();
  for (const ref of refs.slice(0, start)) {
    if (ref.item === protectedItem) continue;
    const parts = pruned.get(ref.item) ?? new Set<number>();
    parts.add(ref.part);
    pruned.set(ref.item, parts);
  }
  if (!pruned.size) return [...items];
  return items.map((item, index) => {
    const parts = pruned.get(index);
    if (!parts) return item;
    const content = imageParts(item)!.map((part, partIndex) =>
      parts.has(partIndex) ? note(part) : part,
    );
    return (
      "type" in item && item.type === "function_call_output"
        ? { ...item, output: content }
        : { ...item, content }
    ) as ResponseItem;
  });
}
