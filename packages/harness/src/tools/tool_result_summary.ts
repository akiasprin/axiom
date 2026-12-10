import { summarizeContent, type ToolResultSummary } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import {
  generatedImageReferences,
  hasGeneratedImageSidecars,
  type StoredToolResult,
} from "../session/generated_images.ts";

function resultText(result: StoredToolResult): string {
  return typeof result.content === "string"
    ? result.content
    : result.content
        .filter((part) => part.kind === "text")
        .map((part) => part.text)
        .join("\n");
}

/** The first lines and the last line of a result's text, on one line. */
export function toolResultPreview(
  result: StoredToolResult,
): string | undefined {
  const lines = resultText(result)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const selected: string[] = [];
  for (const line of [...lines.slice(0, 3), lines.at(-1)]) {
    if (line && !selected.includes(line)) selected.push(line);
  }
  return (
    selected.join(" · ").slice(0, toolDefaults.resultPreview.maxErrorChars) ||
    undefined
  );
}

export function summarizeToolResult(
  result: StoredToolResult,
  includeOutputPreview = false,
): ToolResultSummary {
  const summary: ToolResultSummary = {
    ...summarizeContent(
      result.attachments?.length
        ? [
            ...(typeof result.content === "string"
              ? [{ kind: "text" as const, text: result.content }]
              : result.content),
            ...result.attachments,
          ]
        : result.content,
    ),
    isError: Boolean(result.isError),
    truncated: Boolean(result.truncated),
  };
  if (hasGeneratedImageSidecars(result) && !result.attachments?.length) {
    for (const image of generatedImageReferences(result)) {
      summary.imageCount++;
      summary.imageBytes += image.bytes;
      summary.mimeTypes.push(image.mimeType);
    }
  }
  const elapsedMs = result.meta?.elapsedMs;
  if (
    typeof elapsedMs === "number" &&
    Number.isFinite(elapsedMs) &&
    elapsedMs >= 0
  )
    summary.elapsedMs = elapsedMs;
  if (!summary.isError && !includeOutputPreview) return summary;

  const text = resultText(result);
  if (summary.isError) {
    const errorPreview = toolResultPreview(result);
    if (errorPreview) summary.errorPreview = errorPreview;
  }
  if (includeOutputPreview && text) {
    const limit = toolDefaults.resultPreview.maxOutputChars;
    summary.outputPreview =
      text.length > limit
        ? `${text.slice(0, limit)}\n… [preview truncated: ${text.length - limit} more chars]`
        : text;
  }
  return summary;
}
