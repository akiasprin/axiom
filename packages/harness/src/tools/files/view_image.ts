import {
  detectImageMime,
  imagePartFromBytes,
  type AgentTool,
  type ContentPart,
} from "@axiom/core";
import { imageDefaults } from "@axiom/settings";
import { toolPrompts } from "../../prompts/tools.ts";
import { resolveSafePath, type FileScope } from "./fs_utils.ts";
import { downscalePng } from "./png_downscale.ts";
import { readScopedFile } from "./scoped_read.ts";

type ImagePart = Extract<ContentPart, { kind: "image" }>;

export interface ViewImageArgs {
  path: string;
}

async function readImageFile(
  scope: FileScope,
  filePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ data: Buffer; relPath: string }> {
  signal?.throwIfAborted();
  const target = resolveSafePath(scope, filePath);
  const { relPath } = target;
  const file = await readScopedFile(scope, target, maxBytes, signal);
  signal?.throwIfAborted();
  if (file.kind === "oversized")
    throw new Error(`IMAGE_TOO_LARGE: '${relPath}' exceeds ${maxBytes} bytes.`);
  if (file.kind !== "file")
    throw new Error(`IMAGE_NOT_FILE: '${relPath}' is not a file.`);
  return { data: file.buffer, relPath };
}

export async function loadImageFromFile(
  scope: FileScope,
  filePath: string,
  signal?: AbortSignal,
): Promise<{ part: ImagePart; relPath: string; bytes: number }> {
  const { data, relPath } = await readImageFile(
    scope,
    filePath,
    imageDefaults.maxImageBytes,
    signal,
  );
  return { part: imagePartFromBytes(data), relPath, bytes: data.length };
}

export async function loadImageReferenceFromFile(
  scope: FileScope,
  filePath: string,
  signal?: AbortSignal,
): Promise<ImagePart> {
  const { data } = await readImageFile(
    scope,
    filePath,
    imageDefaults.maxAttachmentImageBytes,
    signal,
  );
  const mimeType = detectImageMime(data);
  if (!mimeType)
    throw new Error(
      "INVALID_IMAGE: unsupported, animated, or malformed image header.",
    );
  return {
    kind: "image",
    mimeType,
    payload: {
      kind: "inline",
      encoding: "base64",
      data: data.toString("base64"),
    },
    detail: "auto",
  };
}

export function createViewImageTool(): AgentTool<ViewImageArgs> {
  return {
    name: "view_image",
    parallelSafe: true,
    description: toolPrompts.viewImage.description,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: toolPrompts.viewImage.path },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args, ctx) {
      if (typeof args.path !== "string" || !args.path.trim())
        return {
          content: "ERROR: 'path' must be a non-empty string.",
          isError: true,
        };
      const { data, relPath } = await readImageFile(
        ctx,
        args.path,
        imageDefaults.maxImageBytes,
        ctx.signal,
      );
      const resized =
        detectImageMime(data) === "image/png"
          ? downscalePng(data, {
              maxEdge: imageDefaults.viewImageMaxEdge,
              maxPixels: imageDefaults.viewImageMaxPixels,
              maxSourcePixels: imageDefaults.viewImageMaxSourcePixels,
            })
          : undefined;
      const part = imagePartFromBytes(resized?.bytes ?? data);
      const bytes = resized?.bytes.length ?? data.length;
      const note = resized
        ? `, downscaled from ${resized.originalWidth}x${resized.originalHeight} (${data.length} bytes) to ${resized.width}x${resized.height}`
        : "";
      return {
        content: [
          {
            kind: "text",
            text: `[image: ${relPath} | ${part.mimeType} | ${bytes} bytes${note}]`,
          },
          part,
        ],
        meta: {
          path: relPath,
          mimeType: part.mimeType,
          bytes,
          ...(resized
            ? {
                width: resized.width,
                height: resized.height,
                originalWidth: resized.originalWidth,
                originalHeight: resized.originalHeight,
                originalBytes: data.length,
              }
            : {}),
        },
      };
    },
  };
}
