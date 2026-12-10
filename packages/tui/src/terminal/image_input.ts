import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  imagePartFromBytes,
  type ContentPart,
  type InputContent,
} from "@axiom/core";
import { imageDefaults, terminalDefaults } from "@axiom/settings";
import {
  getNativeClipboard,
  type NativeClipboard,
} from "@earendil-works/pi-tui";

type ImagePart = Extract<ContentPart, { kind: "image" }>;
export type DraftAttachment = { id: number; part: ImagePart };
export type DraftSubmission = { line: string; attachments: DraftAttachment[] };
const markerPattern = /\[Image (\d+)\]/g;

/** An explicit paste authorizes a one-time read of the referenced local image. */
export async function readImageFile(filePath: string): Promise<ImagePart> {
  const info = await stat(filePath);
  if (!info.isFile())
    throw new Error(`IMAGE_NOT_FILE: '${filePath}' is not a file.`);
  if (info.size > imageDefaults.maxImageBytes) {
    throw new Error(
      `IMAGE_TOO_LARGE: '${filePath}' exceeds ${imageDefaults.maxImageBytes} bytes.`,
    );
  }
  return imagePartFromBytes(await readFile(filePath));
}

/** Recognize only a single absolute image path, not arbitrary path-like text. */
export function imagePathFromPaste(pastedText: string): string | undefined {
  let value = pastedText.trim();
  if (
    !value ||
    value.length > terminalDefaults.maxPastedImagePathChars ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    return undefined;
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1);
  }
  let filePath: string;
  try {
    filePath = /^file:/i.test(value) ? fileURLToPath(value) : value;
  } catch {
    return undefined;
  }
  if (
    !path.isAbsolute(filePath) ||
    /[\x00-\x1f\x7f]/.test(filePath) ||
    !/\.(?:png|jpe?g|webp|gif)$/i.test(filePath)
  )
    return undefined;
  return filePath;
}

/** Read the clipboard through the TUI library's native platform helper. */
export async function readClipboardImage(
  clipboard: NativeClipboard | undefined = getNativeClipboard(),
  platform: NodeJS.Platform = process.platform,
): Promise<ImagePart> {
  if (!clipboard)
    throw new Error("Clipboard image access is unavailable on this terminal.");
  const bytes = await clipboard.getImage();
  if (bytes) return imagePartFromBytes(bytes);
  // Finder can put only a file URL on the clipboard when an image file is copied.
  if (platform === "darwin" && clipboard.getFilePaths) {
    const paths = await clipboard.getFilePaths();
    if (paths?.length === 1) return readImageFile(paths[0]!);
    if (paths && paths.length > 1)
      throw new Error("Copy one image file at a time.");
  }
  throw new Error("No image found in the clipboard.");
}

/** Keep image bytes behind the visible markers while the user edits a message. */
export class ImageDraft {
  private nextId = 1;
  private images = new Map<number, Promise<ImagePart>>();
  private failed = new Set<number>();
  private failureFallbacks = new Map<number, string>();

  paste(
    load: () => Promise<ImagePart> = readClipboardImage,
    onError?: (error: Error) => void,
    failureFallback = "",
  ): string {
    const id = this.nextId++;
    if (failureFallback) this.failureFallbacks.set(id, failureFallback);
    const pending = Promise.resolve()
      .then(load)
      .then((image) => {
        this.failureFallbacks.delete(id);
        return image;
      })
      .catch((error) => {
        this.failed.add(id);
        onError?.(error instanceof Error ? error : new Error(String(error)));
        throw error;
      });
    void pending.catch(() => {}); // A marker may be deleted before the image finishes loading.
    this.images.set(id, pending);
    return `[Image ${id}]`;
  }

  removeFailedMarkers(line: string): string {
    return line.replace(markerPattern, (marker, rawId: string) => {
      const id = Number(rawId);
      if (!this.failed.has(id)) return marker;
      this.images.delete(id);
      this.failed.delete(id);
      const fallback = this.failureFallbacks.get(id) ?? "";
      this.failureFallbacks.delete(id);
      return fallback;
    });
  }

  async attachments(line: string): Promise<DraftAttachment[]> {
    const ids = new Set(
      Array.from(line.matchAll(markerPattern), (match) => Number(match[1])),
    );
    const attachments: DraftAttachment[] = [];
    for (const id of ids) {
      const image = this.images.get(id);
      if (image) attachments.push({ id, part: await image });
    }
    return attachments;
  }

  restore(attachments: readonly DraftAttachment[]): void {
    this.images.clear();
    this.failed.clear();
    this.failureFallbacks.clear();
    for (const { id, part } of attachments) {
      this.images.set(id, Promise.resolve(part));
      this.nextId = Math.max(this.nextId, id + 1);
    }
  }

  async compose(line: string): Promise<InputContent> {
    const parts: ContentPart[] = [];
    let offset = 0;
    let imageCount = 0;
    for (const match of line.matchAll(markerPattern)) {
      const pending = this.images.get(Number(match[1]));
      if (!pending) continue;
      if (match.index > offset)
        parts.push({ kind: "text", text: line.slice(offset, match.index) });
      parts.push(await pending);
      imageCount++;
      offset = match.index + match[0].length;
    }
    if (imageCount === 0) return line;
    if (offset < line.length)
      parts.push({ kind: "text", text: line.slice(offset) });
    return parts;
  }
}
