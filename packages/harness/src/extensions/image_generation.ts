import path from "node:path";
import {
  maxGeneratedImages,
  requestImages,
  type AgentTool,
  type ModelConfig,
  type ToolImagePreview,
} from "@axiom/core";
import { imageDefaults } from "@axiom/settings";
import {
  generatedImagePath,
  generatedImageToolName,
  isGeneratedImageId,
  newGeneratedImageId,
  removeGeneratedImage,
  saveGeneratedImage,
  type GeneratedImageReference,
  type ImagePart,
  type StoredToolResult,
} from "../session/generated_images.ts";
import type { SessionStore } from "../session/session.ts";
import { loadImageReferenceFromFile } from "../tools/files/view_image.ts";
import type { HarnessExtension } from "./host.ts";

interface GenerateImageArgs {
  prompt: string;
  n?: number;
  size?: "auto" | "1024x1024" | "1024x1536" | "1536x1024";
  references?: string[];
}

const attachedImageId = /^attachment:(\d+)$/;
const latestImage = "latest_generated";
const imageModelDefault = "gpt-image-2";
const defaultImageCount = 3;

export function createImageGenerationExtension(options: {
  model: ModelConfig;
  getSession: () => SessionStore;
  imageModel?: string;
}): HarnessExtension {
  const { model, getSession } = options;
  const imageModel = options.imageModel?.trim() || imageModelDefault;
  const tool: AgentTool<GenerateImageArgs> = {
    name: generatedImageToolName,
    description: `Generate or edit up to ${maxGeneratedImages} raster images in one call. Request ${defaultImageCount} images by default. Each returned image is a PNG with a session image ID.`,
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          minLength: 1,
          maxLength: 12000,
          description:
            "Describe the image, or name exactly what should change and what should stay in an edit.",
        },
        n: {
          type: "integer",
          minimum: 1,
          maximum: maxGeneratedImages,
          description: `Output count explicitly requested by the user, from 1 to ${maxGeneratedImages}. Omit this field when the user leaves the count unspecified. This requests ${defaultImageCount} images.`,
        },
        size: {
          type: "string",
          enum: ["auto", "1024x1024", "1024x1536", "1536x1024"],
          description: "Output dimensions, or auto.",
        },
        references: {
          type: "array",
          maxItems: imageDefaults.maxImagesPerMessage,
          items: { type: "string", minLength: 1, maxLength: 4096 },
          description:
            "Selected references in prompt order. Use attachment:1, attachment:2, etc. for images in the latest user message, a returned img_ ID or latest_generated for an earlier generation, or an absolute path in an allowed directory. Use an empty list for a fresh image.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    async execute(args, ctx): Promise<StoredToolResult> {
      const { signal: runSignal, interruptSignal } = ctx;
      const signal =
        runSignal && interruptSignal
          ? AbortSignal.any([runSignal, interruptSignal])
          : (runSignal ?? interruptSignal);
      signal?.throwIfAborted();
      if (!ctx.callId)
        throw new Error("Image generation requires a tool call ID.");
      const prompt = args.prompt.trim();
      if (!prompt) throw new Error("Image generation needs a prompt.");
      const session = getSession();
      const attachments = session.getLatestUserImages();
      const references: ImagePart[] = [];
      for (const reference of args.references ?? []) {
        const attachment = attachedImageId.exec(reference);
        let image: ImagePart | undefined;
        if (attachment) {
          const index = Number(attachment[1]);
          if (
            !Number.isSafeInteger(index) ||
            index < 1 ||
            index > attachments.length
          )
            throw new Error(`Image reference is unavailable: ${reference}`);
          image = attachments[index - 1];
        } else if (reference === latestImage || isGeneratedImageId(reference)) {
          image = session.getGeneratedImage(
            reference === latestImage ? undefined : reference,
          )?.image;
        } else if (path.isAbsolute(reference)) {
          image = await loadImageReferenceFromFile(ctx, reference, signal);
        }
        if (!image)
          throw new Error(`Image reference is unavailable: ${reference}`);
        references.push(image);
      }

      const n = args.n ?? defaultImageCount;
      const publishImagePreview = ctx.publishImagePreview;
      let nextPreviewIndex = 0;
      const request = {
        model: imageModel,
        prompt,
        size: args.size,
        references,
        signal,
        onPreview: publishImagePreview
          ? (image: ToolImagePreview["image"]) =>
              publishImagePreview({ index: nextPreviewIndex++, image })
          : undefined,
      };
      const images = await requestImages(model, { ...request, n });
      let followUpError: string | undefined;
      try {
        while (images.length < n) {
          const additional = await requestImages(model, { ...request, n: 1 });
          images.push(...additional);
        }
      } catch (error) {
        signal?.throwIfAborted();
        followUpError = error instanceof Error ? error.message : String(error);
      }

      const generatedImages: GeneratedImageReference[] = [];
      const lines: string[] = [];
      try {
        for (const image of images) {
          signal?.throwIfAborted();
          const id = newGeneratedImageId();
          const target = generatedImagePath(session.filePath, id);
          const bytes = Buffer.from(image.payload.data, "base64");
          await saveGeneratedImage(target, bytes, signal);
          generatedImages.push({
            id,
            mimeType: "image/png",
            bytes: bytes.length,
          });
          lines.push(`Generated image ${id}. Saved to ${target}`);
        }
        signal?.throwIfAborted();
      } catch (error) {
        const cleanupErrors: unknown[] = [];
        for (const { id } of generatedImages) {
          try {
            removeGeneratedImage(session.filePath, id);
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        if (cleanupErrors.length > 0)
          throw new AggregateError(
            [error, ...cleanupErrors],
            `Failed to clean up an incomplete image batch after: ${String(error)}`,
          );
        throw error;
      }
      if (followUpError !== undefined)
        lines.push(
          `The provider returned ${images.length} of ${n} requested images.`,
          `Follow-up image request failed: ${followUpError}`,
        );
      return {
        content: lines.join("\n"),
        attachments: images,
        generatedImages,
      };
    },
  };
  return {
    id: "image-generation",
    defaultEnabled: model.supportsImages !== false,
    description: "Generate and edit images through the configured Images API",
    instructions: [
      "Use generate_image when the user requests an image or image edit.",
      `For requests without an explicit output count, omit n to request ${defaultImageCount} images in one call. Requests such as 'draw a cat' or 'edit this image' use this default.`,
      `Pass an integer from 1 to ${maxGeneratedImages} only when the user explicitly requests that many outputs.`,
      "For an attached reference use attachment:1 (or its attachment position). For an edit of the last generated image use latest_generated unless the user selected a specific image.",
      "Each returned image is already visible to the user and saved as a session image. Use the saved path if the user needs the image as a project asset.",
    ].join(" "),
    check() {
      if (model.supportsImages === false)
        throw new Error("Image generation is unavailable with --no-images.");
    },
    tools: () => (model.supportsImages === false ? [] : [tool]),
  };
}
