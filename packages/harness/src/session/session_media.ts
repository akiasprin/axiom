import type { ResponseItem, ToolResult } from "@axiom/core";
import {
  generatedImageMetadata,
  generatedImageReferences,
  hasGeneratedImageSidecars,
  readGeneratedImageBytes,
  readGeneratedImageBytesAsync,
  type GeneratedImage,
  type GeneratedImageEntry,
  type GeneratedImageMeta,
  type ImagePart,
  type StoredToolResult,
} from "./generated_images.ts";
import type { JournalConversation } from "./session_helpers.ts";
import type { SessionItemRecord } from "./session_records.ts";

export function latestUserItemIndex(
  items: readonly ResponseItem[],
  itemSources: readonly SessionItemRecord["source"][],
): number {
  return items.findLastIndex(
    (item, index) =>
      "role" in item &&
      item.role === "user" &&
      itemSources[index] !== "internal",
  );
}

export function getLatestUserImagesFromItems(
  items: readonly ResponseItem[],
  itemSources: readonly SessionItemRecord["source"][],
): ImagePart[] {
  const item = items[latestUserItemIndex(items, itemSources)];
  return item && "content" in item && Array.isArray(item.content)
    ? item.content.filter((part): part is ImagePart => part?.kind === "image")
    : [];
}

export function findGeneratedImageInConversation(
  journalConversation: JournalConversation,
  id?: string,
) {
  for (const result of [
    ...journalConversation.toolResults.values(),
  ].reverse()) {
    const images = generatedImageReferences(result);
    const image =
      id === undefined
        ? images.at(-1)
        : images.find((entry) => entry.id === id);
    if (image) return [result, image] as const;
  }
  return undefined;
}

export function getGeneratedImageFromSession(
  filePath: string,
  journalConversation: JournalConversation,
  id?: string,
): GeneratedImage | undefined {
  const match = findGeneratedImageInConversation(journalConversation, id);
  if (!match) return undefined;
  const [result, reference] = match;
  const bytes = readGeneratedImageBytes(filePath, result, reference);
  return (
    bytes && {
      ...generatedImageMetadata(filePath, reference),
      image: {
        kind: "image",
        mimeType: reference.mimeType,
        payload: {
          kind: "inline",
          encoding: "base64",
          data: bytes.toString("base64"),
        },
      },
    }
  );
}

export function readGeneratedImageFromSession(
  filePath: string,
  journalConversation: JournalConversation,
  id: string,
): { mimeType: "image/png"; buffer: Buffer } | undefined {
  const match = findGeneratedImageInConversation(journalConversation, id);
  if (!match) return undefined;
  const [result, reference] = match;
  const buffer = readGeneratedImageBytes(filePath, result, reference);
  return buffer && { mimeType: reference.mimeType, buffer };
}

export async function readGeneratedImageFromSessionAsync(
  filePath: string,
  journalConversation: JournalConversation,
  id: string,
): Promise<{ mimeType: "image/png"; buffer: Buffer } | undefined> {
  const match = findGeneratedImageInConversation(journalConversation, id);
  if (!match) return undefined;
  const [result, reference] = match;
  const buffer = await readGeneratedImageBytesAsync(
    filePath,
    result,
    reference,
  );
  return buffer && { mimeType: reference.mimeType, buffer };
}

export function getGeneratedImageEntriesFromConversation(
  journalConversation: JournalConversation,
): Map<string, GeneratedImageEntry> {
  const entries = new Map<string, GeneratedImageEntry>();
  for (const result of journalConversation.toolResults.values()) {
    for (const reference of generatedImageReferences(result)) {
      entries.set(reference.id, [result, reference]);
    }
  }
  return entries;
}

export function getGeneratedImagesForCallFromSession(
  filePath: string,
  items: readonly ResponseItem[],
  journalConversation: JournalConversation,
  callId: string,
): GeneratedImageMeta[] {
  for (const [index, result] of journalConversation.toolResults) {
    const output = items[index];
    if (output && "type" in output && output.call_id === callId)
      return generatedImageReferences(result).map((image) =>
        generatedImageMetadata(filePath, image),
      );
  }
  return [];
}

export function restoreSessionToolResult(
  filePath: string,
  result: StoredToolResult,
): ToolResult {
  if (!hasGeneratedImageSidecars(result)) return result;
  const references = generatedImageReferences(result);
  if (
    !references.length ||
    (result.generatedImages &&
      references.length !== result.generatedImages.length)
  )
    throw new Error("The saved generated image is unavailable or invalid.");
  return {
    ...result,
    attachments: references.map((reference) => {
      const bytes = readGeneratedImageBytes(filePath, result, reference);
      if (!bytes)
        throw new Error("The saved generated image is unavailable or invalid.");
      return {
        kind: "image",
        mimeType: reference.mimeType,
        payload: {
          kind: "inline",
          encoding: "base64",
          data: bytes.toString("base64"),
        },
      };
    }),
  };
}

export function hasDeliveredAttachmentSinceUser(
  items: readonly ResponseItem[],
  itemSources: readonly SessionItemRecord["source"][],
  journalConversation: JournalConversation,
): boolean {
  const from = latestUserItemIndex(items, itemSources) + 1;
  for (const [index, result] of journalConversation.toolResults) {
    if (
      index >= from &&
      !result.isError &&
      (result.attachments?.length || generatedImageReferences(result).length)
    )
      return true;
  }
  return false;
}
