import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  detectImageMime,
  type ContentPart,
  type ToolResult,
} from "@axiom/core";
import { imageDefaults } from "@axiom/settings";
import { sessionArtifactDirectories } from "./session_paths.ts";

export const generatedImageToolName = "generate_image";

export type ImagePart = Extract<ContentPart, { kind: "image" }>;

export interface GeneratedImageReference {
  id: string;
  mimeType: "image/png";
  bytes: number;
}

export interface GeneratedImageMeta extends GeneratedImageReference {
  name: string;
  path: string;
}

export type StoredToolResult = ToolResult & {
  /** Older journals stored a single sidecar reference. */
  generatedImage?: GeneratedImageReference;
  generatedImages?: GeneratedImageReference[];
};

export interface GeneratedImage extends GeneratedImageMeta {
  image: ImagePart;
}

export function newGeneratedImageId(): string {
  return `img_${randomBytes(12).toString("hex")}`;
}

export function isGeneratedImageId(value: unknown): value is string {
  return typeof value === "string" && /^img_[a-f0-9]{24}$/.test(value);
}

export function generatedImagePath(journal: string, id: string): string {
  return path.join(sessionArtifactDirectories(journal).images, `${id}.png`);
}

type ImageResult = Pick<
  StoredToolResult,
  "generatedImage" | "generatedImages" | "attachments" | "meta" | "isError"
>;

export type GeneratedImageEntry = readonly [
  ImageResult,
  GeneratedImageReference,
];

export function hasGeneratedImageSidecars(result: ImageResult): boolean {
  return (
    result.generatedImages !== undefined || result.generatedImage !== undefined
  );
}

export function generatedImageReferences(
  result: ImageResult | undefined,
): GeneratedImageReference[] {
  if (!result || result.isError) return [];
  const legacy = result.attachments?.[0];
  const candidates = Array.isArray(result.generatedImages)
    ? result.generatedImages
    : [
        result.generatedImage ?? {
          id: result.meta?.generatedImageId,
          mimeType: legacy?.mimeType,
          bytes:
            legacy?.payload?.kind === "inline" &&
            typeof legacy.payload.data === "string"
              ? Buffer.byteLength(legacy.payload.data, "base64")
              : 0,
        },
      ];
  return candidates.flatMap((candidate) => {
    const { id, mimeType, bytes } = candidate ?? {};
    if (
      !isGeneratedImageId(id) ||
      mimeType !== "image/png" ||
      typeof bytes !== "number" ||
      !Number.isSafeInteger(bytes) ||
      bytes <= 0 ||
      bytes > imageDefaults.maxAttachmentImageBytes
    )
      return [];
    return [{ id, mimeType, bytes }];
  });
}

export function generatedImageMetadata(
  journal: string,
  reference: GeneratedImageReference,
): GeneratedImageMeta {
  const { id } = reference;
  return {
    ...reference,
    name: `${id}.png`,
    path: generatedImagePath(journal, id),
  };
}

function isCanonicalBase64(data: string, bytes: number): boolean {
  if (bytes === 0) return data.length === 0;
  if (data.length !== 4 * Math.ceil(bytes / 3)) return false;
  const rem = bytes % 3;
  if (rem === 0) return /^[A-Za-z0-9+/]+$/.test(data);
  if (rem === 1) return /^[A-Za-z0-9+/]+[AQgw]==$/.test(data);
  return /^[A-Za-z0-9+/]+[AEIMQUYcgkosw048]=$/.test(data);
}

function decodeLegacyInlineImage(
  result: ImageResult,
  reference: GeneratedImageReference,
): Buffer | undefined {
  // Journals written before sidecar references may only have an inline copy.
  const { mimeType, bytes } = reference;
  const payload = result.attachments?.[0]?.payload;
  if (
    payload?.kind !== "inline" ||
    payload.encoding !== "base64" ||
    !isCanonicalBase64(payload.data, bytes)
  )
    return undefined;
  const buffer = Buffer.from(payload.data, "base64");
  return buffer.length === bytes && detectImageMime(buffer) === mimeType
    ? buffer
    : undefined;
}

function canonicalImageDirectory(journal: string): string {
  const dir = path.join(
    realpathSync(path.dirname(journal)),
    path.basename(sessionArtifactDirectories(journal).images),
  );
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir)
    throw new Error("The session image location must be a directory.");
  return dir;
}

async function canonicalImageDirectoryAsync(journal: string): Promise<string> {
  const dir = path.join(
    await realpath(path.dirname(journal)),
    path.basename(sessionArtifactDirectories(journal).images),
  );
  if (!(await lstat(dir)).isDirectory() || (await realpath(dir)) !== dir)
    throw new Error("The session image location must be a directory.");
  return dir;
}

export function readGeneratedImageBytes(
  journal: string,
  result: ImageResult,
  reference: GeneratedImageReference,
): Buffer | undefined {
  const { id, mimeType, bytes } = reference;
  if (!isGeneratedImageId(id)) return undefined;
  if (!hasGeneratedImageSidecars(result))
    return decodeLegacyInlineImage(result, reference);
  try {
    const dir = canonicalImageDirectory(journal);
    const target = path.join(dir, `${id}.png`);
    const fd = openSync(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const file = fstatSync(fd, { bigint: true });
      const current = lstatSync(target, { bigint: true });
      if (
        !file.isFile() ||
        file.size !== BigInt(bytes) ||
        current.dev !== file.dev ||
        current.ino !== file.ino ||
        realpathSync(target) !== target
      )
        return undefined;
      const buffer = Buffer.allocUnsafe(bytes);
      let offset = 0;
      while (offset < bytes) {
        const read = readSync(fd, buffer, offset, bytes - offset, offset);
        if (read === 0) return undefined;
        offset += read;
      }
      return detectImageMime(buffer) === mimeType ? buffer : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export async function readGeneratedImageBytesAsync(
  journal: string,
  result: ImageResult,
  reference: GeneratedImageReference,
): Promise<Buffer | undefined> {
  const { id, mimeType, bytes } = reference;
  if (!isGeneratedImageId(id)) return undefined;
  if (!hasGeneratedImageSidecars(result))
    return decodeLegacyInlineImage(result, reference);
  try {
    const dir = await canonicalImageDirectoryAsync(journal);
    const target = path.join(dir, `${id}.png`);
    const handle = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const [file, current, resolved] = await Promise.all([
        handle.stat({ bigint: true }),
        lstat(target, { bigint: true }),
        realpath(target),
      ]);
      if (
        !file.isFile() ||
        file.size !== BigInt(bytes) ||
        current.dev !== file.dev ||
        current.ino !== file.ino ||
        resolved !== target
      )
        return undefined;
      const buffer = Buffer.allocUnsafe(bytes);
      let offset = 0;
      while (offset < bytes) {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          bytes - offset,
          offset,
        );
        if (bytesRead === 0) return undefined;
        offset += bytesRead;
      }
      return detectImageMime(buffer) === mimeType ? buffer : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

export function removeGeneratedImage(journal: string, id: string): void {
  if (!isGeneratedImageId(id)) return;
  try {
    const dir = canonicalImageDirectory(journal);
    unlinkSync(path.join(dir, `${id}.png`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function saveGeneratedImage(
  target: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  const dir = path.dirname(target);
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await lstat(dir)).isDirectory())
    throw new Error("The session image location must be a directory.");
  const staging = await mkdtemp(path.join(dir, ".image-"));
  try {
    const file = path.join(staging, "image.png");
    await writeFile(file, bytes, { mode: 0o600, signal, flush: true });
    signal?.throwIfAborted();
    await link(file, target);
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
