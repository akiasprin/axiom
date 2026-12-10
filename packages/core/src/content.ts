import { imageDefaults } from "@axiom/settings";
import type {
  ContentPart,
  ImageMime,
  InputContent,
} from "./provider_contract.ts";
import type { ToolResult } from "./types.ts";

export interface ContentSummary {
  textChars: number;
  imageCount: number;
  imageBytes: number;
  mimeTypes: string[];
}

const validatedImages = new WeakMap<
  object,
  { data: string; mimeType: ImageMime; bytes: number }
>();

export function detectImageMime(bytes: Uint8Array): ImageMime | null {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes.length >= 45 &&
    view.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    const png = view;
    const validHeader =
      png.readUInt32BE(8) === 13 &&
      png.toString("ascii", 12, 16) === "IHDR" &&
      png.readUInt32BE(16) > 0 &&
      png.readUInt32BE(20) > 0;
    const validEnd =
      png.readUInt32BE(png.length - 12) === 0 &&
      png.toString("ascii", png.length - 8, png.length - 4) === "IEND";
    return validHeader && validEnd ? "image/png" : null;
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    view.lastIndexOf(Buffer.from([0xff, 0xd9])) >= 2
  )
    return "image/jpeg";
  if (
    bytes.length >= 20 &&
    view.toString("ascii", 0, 4) === "RIFF" &&
    view.toString("ascii", 8, 12) === "WEBP"
  ) {
    const webp = view;
    if (webp.readUInt32LE(4) + 8 !== bytes.length) return null;
    const chunk = webp.toString("ascii", 12, 16);
    if (!["VP8 ", "VP8L", "VP8X"].includes(chunk)) return null;
    if (chunk === "VP8X" && bytes.length >= 21 && (bytes[20] & 0x02) !== 0)
      return null;
    return "image/webp";
  }
  const signature = view.toString("ascii", 0, 6);
  if (signature === "GIF87a" || signature === "GIF89a")
    return isSingleFrameGif(bytes) ? "image/gif" : null;
  return null;
}

function skipGifSubBlocks(bytes: Uint8Array, start: number): number {
  let offset = start;
  while (offset < bytes.length) {
    const size = bytes[offset++]!;
    if (size === 0) return offset;
    offset += size;
  }
  return bytes.length + 1;
}

function isSingleFrameGif(bytes: Uint8Array): boolean {
  if (bytes.length < 14) return false;
  let offset = 13;
  if (bytes[10]! & 0x80) offset += 3 * (1 << ((bytes[10]! & 0x07) + 1));
  let frames = 0;
  while (offset < bytes.length) {
    const marker = bytes[offset++]!;
    if (marker === 0x3b) return frames === 1;
    if (marker === 0x21) {
      offset++; // extension label
      offset = skipGifSubBlocks(bytes, offset);
    } else if (marker === 0x2c) {
      frames++;
      if (frames > 1 || offset + 9 > bytes.length) return false;
      const packed = bytes[offset + 8]!;
      offset += 9;
      if (packed & 0x80) offset += 3 * (1 << ((packed & 0x07) + 1));
      offset++; // LZW minimum code size
      offset = skipGifSubBlocks(bytes, offset);
    } else {
      return false;
    }
  }
  return false;
}

export function imagePartFromBytes(
  bytes: Uint8Array,
  detail: "auto" | "low" | "high" | "original" = "auto",
): Extract<ContentPart, { kind: "image" }> {
  if (bytes.length === 0 || bytes.length > imageDefaults.maxImageBytes) {
    throw new Error(
      `IMAGE_TOO_LARGE: image must be 1-${imageDefaults.maxImageBytes} bytes.`,
    );
  }
  const mimeType = detectImageMime(bytes);
  if (!mimeType)
    throw new Error(
      "INVALID_IMAGE: unsupported, animated, or malformed image header.",
    );
  const data = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).toString("base64");
  const part: Extract<ContentPart, { kind: "image" }> = {
    kind: "image",
    mimeType,
    payload: { kind: "inline", encoding: "base64", data },
    detail,
  };
  validatedImages.set(part, { data, mimeType, bytes: bytes.length });
  return part;
}

export function validateContent(
  content: InputContent,
  maxImages: number = imageDefaults.maxImagesPerMessage,
  maxTotalImageBytes = imageDefaults.maxRequestImageBytes,
  maxImageBytes = imageDefaults.maxImageBytes,
): ContentSummary {
  if (typeof content === "string")
    return {
      textChars: content.length,
      imageCount: 0,
      imageBytes: 0,
      mimeTypes: [],
    };
  if (!Array.isArray(content) || content.length === 0)
    throw new Error("INVALID_CONTENT: expected a non-empty content array.");
  const summary: ContentSummary = {
    textChars: 0,
    imageCount: 0,
    imageBytes: 0,
    mimeTypes: [],
  };
  for (const part of content) {
    if (part?.kind === "text" && typeof part.text === "string") {
      summary.textChars += part.text.length;
      continue;
    }
    if (part?.kind !== "image")
      throw new Error("INVALID_CONTENT: unsupported content item.");
    if (part.payload?.kind !== "inline" || part.payload.encoding !== "base64")
      throw new Error(
        "EXTERNAL_IMAGE_UNSUPPORTED: image references are not supported yet.",
      );
    if (
      part.detail !== undefined &&
      !["auto", "low", "high", "original"].includes(part.detail)
    )
      throw new Error("INVALID_IMAGE: unsupported detail level.");
    const data = part.payload.data;
    if (
      typeof data !== "string" ||
      data.length === 0 ||
      data.length > 4 * Math.ceil(maxImageBytes / 3)
    ) {
      throw new Error("INVALID_IMAGE: expected canonical Base64 image bytes.");
    }
    const cached = validatedImages.get(part);
    let byteLength: number;
    if (cached?.data === data && cached.mimeType === part.mimeType) {
      byteLength = cached.bytes;
    } else {
      const bytes = Buffer.from(data, "base64");
      if (bytes.length === 0 || bytes.toString("base64") !== data)
        throw new Error(
          "INVALID_IMAGE: image bytes exceed the limit or Base64 is malformed.",
        );
      const mimeType = detectImageMime(bytes);
      if (mimeType === null || mimeType !== part.mimeType)
        throw new Error(
          "INVALID_IMAGE: MIME does not match image bytes, or image is unsupported.",
        );
      byteLength = bytes.length;
      validatedImages.set(part, { data, mimeType, bytes: byteLength });
    }
    if (byteLength > maxImageBytes)
      throw new Error("INVALID_IMAGE: image bytes exceed the limit.");
    summary.imageCount++;
    summary.imageBytes += byteLength;
    summary.mimeTypes.push(part.mimeType);
    if (
      summary.imageCount > maxImages ||
      summary.imageBytes > maxTotalImageBytes
    )
      throw new Error(
        "IMAGE_BUDGET_EXCEEDED: too many image bytes or images in one content value.",
      );
  }
  return summary;
}

/** Validate the complete result and summarize the content sent to the model. */
export function validateToolResult(result: ToolResult): ContentSummary {
  const { content, attachments } = result;
  const {
    maxImagesPerToolResult,
    maxToolResultImageBytes,
    maxAttachmentImageBytes,
  } = imageDefaults;
  const summary = validateContent(
    content,
    maxImagesPerToolResult,
    maxToolResultImageBytes,
  );
  if (attachments === undefined) return summary;
  if (!Array.isArray(attachments))
    throw new Error("INVALID_CONTENT: expected an array of image attachments.");
  for (const attachment of attachments) {
    if (typeof attachment !== "object" || attachment?.kind !== "image")
      throw new Error("INVALID_CONTENT: tool attachments must be images.");
  }
  if (attachments.length > 0)
    validateContent(
      attachments,
      maxImagesPerToolResult - summary.imageCount,
      summary.imageCount === 0
        ? maxImagesPerToolResult * maxAttachmentImageBytes
        : maxToolResultImageBytes - summary.imageBytes,
      maxAttachmentImageBytes,
    );
  return summary;
}

/**
 * Drop every image from a tool result whose media cannot be delivered, keeping
 * its text and outcome. A result without text becomes an error.
 */
export function stripToolResultMedia(
  result: ToolResult,
  error: unknown,
): ToolResult {
  const reason = error instanceof Error ? error.message : String(error);
  const texts: string[] = [];
  const content = result?.content;
  if (typeof content === "string") texts.push(content);
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.kind === "text" && typeof part.text === "string")
        texts.push(part.text);
    }
  }
  const text = texts.join("\n");
  const meta = result?.meta ? { meta: result.meta } : {};
  if (!text.trim())
    return { content: `ERROR: ${reason}`, isError: true, ...meta };
  return {
    content: `${text}\n[Media omitted: ${reason}]`,
    ...(result.isError ? { isError: true } : {}),
    ...(result.truncated ? { truncated: true } : {}),
    ...(result.terminate ? { terminate: true } : {}),
    ...meta,
  };
}

export function summarizeContent(content: InputContent): ContentSummary {
  if (typeof content === "string")
    return {
      textChars: content.length,
      imageCount: 0,
      imageBytes: 0,
      mimeTypes: [],
    };
  return content.reduce<ContentSummary>(
    (summary, part) => {
      const native = part as {
        type?: string;
        image_url?: unknown;
        text?: unknown;
      };
      if (part.kind === "text") summary.textChars += part.text.length;
      else if (part.kind === "image" && part.payload.kind === "inline") {
        summary.imageCount++;
        const cached = validatedImages.get(part);
        summary.imageBytes +=
          cached?.data === part.payload.data &&
          cached.mimeType === part.mimeType
            ? cached.bytes
            : Buffer.byteLength(part.payload.data, "base64");
        summary.mimeTypes.push(part.mimeType);
      } else if (
        native.type === "input_image" &&
        typeof native.image_url === "string"
      ) {
        const match = /^data:([^;]+);base64,(.*)$/s.exec(native.image_url);
        if (match) {
          summary.imageCount++;
          summary.imageBytes += Buffer.byteLength(match[2]!, "base64");
          summary.mimeTypes.push(match[1]!);
        }
      } else if (
        native.type === "input_text" &&
        typeof native.text === "string"
      ) {
        summary.textChars += native.text.length;
      }
      return summary;
    },
    { textChars: 0, imageCount: 0, imageBytes: 0, mimeTypes: [] },
  );
}

export function truncateContentText(
  content: InputContent,
  maxChars: number,
): { content: InputContent; truncated: boolean } {
  if (typeof content === "string" && content.length <= maxChars)
    return { content, truncated: false };
  const marker =
    maxChars >= 18
      ? "\n...[truncated]...\n"
      : "…".slice(0, Math.max(0, maxChars));
  const textBudget = Math.max(0, maxChars - marker.length);
  if (typeof content === "string") {
    const head = Math.floor(textBudget * 0.2);
    const tail = textBudget - head;
    return {
      content: `${content.slice(0, head)}${marker}${tail ? content.slice(-tail) : ""}`,
      truncated: true,
    };
  }
  const total = content.reduce(
    (sum, part) => sum + (part.kind === "text" ? part.text.length : 0),
    0,
  );
  if (total <= maxChars) return { content, truncated: false };
  const head = Math.floor(textBudget * 0.4);
  const tail = textBudget - head;
  const kept: ContentPart[] = [];
  let pos = 0;
  let marked = false;
  for (const part of content) {
    if (part.kind === "image") {
      kept.push(part);
      continue;
    }
    const start = pos;
    const end = pos + part.text.length;
    const prefix = part.text.slice(0, Math.max(0, Math.min(end, head) - start));
    const suffixStart = Math.max(start, total - tail);
    const suffix = part.text.slice(Math.max(0, suffixStart - start));
    if (prefix) kept.push({ kind: "text", text: prefix });
    if (!marked && end > head) {
      if (marker) kept.push({ kind: "text", text: marker });
      marked = true;
    }
    if (suffix && suffixStart < end) kept.push({ kind: "text", text: suffix });
    pos = end;
  }
  return { content: kept, truncated: true };
}
