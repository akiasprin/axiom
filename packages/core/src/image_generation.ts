import { imageDefaults, providerDefaults } from "@axiom/settings";
import { createParser } from "eventsource-parser";
import { validateContent } from "./content.ts";
import { fetchModel } from "./model_transport.ts";
import type {
  ContentPart,
  ImagePayload,
  ModelConfig,
} from "./provider_contract.ts";

type ImagePart = Extract<ContentPart, { kind: "image" }>;
type InlineImagePart = ImagePart & {
  payload: Extract<ImagePayload, { kind: "inline" }>;
};

export const maxGeneratedImages = 4;
const maxImageBytes = imageDefaults.maxAttachmentImageBytes;
const maxImageBase64Bytes = 4 * Math.ceil(maxImageBytes / 3);
const responseMetadataBytes = 64 * 1024;
const errorResponseBytes = 16 * 1024;
const partialImages = 2;

type ImagesResponse = { data?: { b64_json?: unknown }[]; error?: unknown };

async function* readImageBody(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
) {
  if (!body) {
    signal.throwIfAborted();
    return;
  }
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let complete = false;
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        complete = true;
        return;
      }
      yield value;
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

async function readImageJson(
  response: Response,
  n: number,
  signal: AbortSignal,
) {
  const maxBytes = response.ok
    ? n * maxImageBase64Bytes + responseMetadataBytes
    : errorResponseBytes;
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let remaining = maxBytes;
  let truncated = false;
  for await (const chunk of readImageBody(response.body, signal)) {
    if (chunk.byteLength > remaining) {
      if (response.ok)
        throw new Error(
          `RESPONSE_TOO_LARGE: Images API response exceeds ${maxBytes} bytes.`,
        );
      chunks.push(
        decoder.decode(chunk.subarray(0, remaining), { stream: true }),
      );
      truncated = true;
      break;
    }
    remaining -= chunk.byteLength;
    chunks.push(decoder.decode(chunk, { stream: true }));
  }
  signal.throwIfAborted();
  chunks.push(decoder.decode());
  const text = chunks.join("");
  let result: ImagesResponse | null;
  try {
    result = JSON.parse(text) as ImagesResponse | null;
  } catch {
    if (response.ok) throw new Error("Images API returned invalid JSON.");
    result = null;
  }
  return { result, text: response.ok ? "" : text, truncated };
}

function providerErrorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  )
    return error.message;
  return undefined;
}

function isImageStream(response: Response): boolean {
  return /^text\/event-stream\s*(?:;|$)/i.test(
    response.headers.get("content-type")?.trim() ?? "",
  );
}

function rejectsImageStreaming(
  response: Response,
  error: unknown,
  text: string,
): boolean {
  if (![400, 422, 501].includes(response.status) || isImageStream(response))
    return false;
  if (
    error &&
    typeof error === "object" &&
    "param" in error &&
    (error.param === "stream" || error.param === "partial_images") &&
    "code" in error &&
    typeof error.code === "string" &&
    /^(?:(?:unknown|unrecognized|unsupported)_parameter|unsupported_value)$/.test(
      error.code,
    )
  )
    return true;

  const detail = providerErrorMessage(error) ?? text;
  return (
    /\b(?:unknown|unrecognized|unsupported|unexpected)\s+(?:request\s+)?(?:argument|field|parameter)(?:\s+supplied)?[\s:=]+["'`]?(?:stream|streaming|partial_images)\b/i.test(
      detail,
    ) ||
    /^\s*(?:unsupported|unrecognized|unknown)\s+["'`]?(?:stream|streaming|partial_images)["'`]?(?:\s*[.!]?$|\s+(?:for|with)\b)/i.test(
      detail,
    ) ||
    /\b(?:stream|streaming|partial_images)\b["'`]?(?:\s+(?:argument|field|parameter)|\s*=\s*true)?\s+(?:(?:is|are)\s+)?(?:not (?:supported|implemented|allowed|recognized)|unsupported|only (?:supported|allowed))\b/i.test(
      detail,
    ) ||
    /\b(?:does not|doesn't) support\s+(?:the\s+)?["'`]?(?:stream|streaming|partial_images)\b/i.test(
      detail,
    )
  );
}

function pngImagePart(data: unknown): InlineImagePart {
  if (typeof data !== "string")
    throw new Error(
      "INVALID_IMAGE: Images API did not return Base64 image bytes.",
    );
  const part: InlineImagePart = {
    kind: "image",
    mimeType: "image/png",
    payload: { kind: "inline", encoding: "base64", data },
  };
  validateContent([part], 1, maxImageBytes, maxImageBytes);
  return part;
}

async function readImageStream(
  body: ReadableStream<Uint8Array> | null,
  prefix: "image_generation" | "image_edit",
  n: number,
  onPreview: (image: InlineImagePart) => void,
  signal: AbortSignal,
): Promise<InlineImagePart[]> {
  // Each image in a batch can contribute up to two preview stages.
  const maxPreviews = n * partialImages;
  const maxEventBytes = maxImageBase64Bytes + responseMetadataBytes;
  // In addition to each image's byte limit, bound framing and keepalive traffic.
  const maxStreamBytes = (n + maxPreviews) * maxEventBytes;
  const partialType = `${prefix}.partial_image`;
  const completedType = `${prefix}.completed`;
  const errorType = `${prefix}.error`;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const images: InlineImagePart[] = [];
  let previews = 0;
  let remaining = maxStreamBytes;
  let done = false;
  let atEof = false;
  const parser = createParser({
    maxBufferSize: maxEventBytes,
    onError(error) {
      if (!done && error.type === "max-buffer-size-exceeded") throw error;
    },
    onEvent({ event, data }) {
      signal.throwIfAborted();
      if (done) return;
      if (data.length > maxEventBytes)
        throw new Error(
          "RESPONSE_TOO_LARGE: Images API stream event exceeds the byte limit.",
        );
      if (event === "ping" || event === "keepalive" || event === "keep-alive")
        return;
      const payload = data.trim();
      const namedError = event === "error" || event === errorType;
      if (!namedError) {
        if (!payload) return;
        if (payload === "[DONE]") {
          done = true;
          return;
        }
      }
      if (atEof) {
        if (images.length === n) return;
        throw new Error("Images API stream ended with an incomplete event.");
      }

      type ImageEvent = {
        type?: unknown;
        b64_json?: unknown;
        error?: unknown;
        message?: unknown;
      };
      let result: ImageEvent | null;
      try {
        result = JSON.parse(payload) as ImageEvent | null;
      } catch {
        if (namedError)
          throw new Error(
            `Images API stream failed: ${payload.slice(0, providerDefaults.streamErrorChars) || "Unknown provider error."}`,
          );
        throw new Error("Images API stream returned invalid JSON.");
      }
      const type = result?.type ?? event;
      if (
        namedError ||
        type === "error" ||
        type === errorType ||
        result?.error
      ) {
        const detail =
          providerErrorMessage(result?.error) ??
          providerErrorMessage(result) ??
          "Unknown provider error.";
        throw new Error(
          `Images API stream failed: ${detail.slice(0, providerDefaults.streamErrorChars)}`,
        );
      }
      if (
        !result ||
        typeof result !== "object" ||
        Array.isArray(result) ||
        typeof type !== "string"
      )
        throw new Error("Images API stream returned an invalid event.");
      if (type === partialType) {
        if (previews === maxPreviews)
          throw new Error("Images API stream returned too many previews.");
        previews++;
        onPreview(pngImagePart(result.b64_json));
      } else if (type === completedType) {
        if (images.length === n)
          throw new Error(`Images API returned more than ${n} images.`);
        images.push(pngImagePart(result.b64_json));
      }
    },
  });
  for await (const chunk of readImageBody(body, signal)) {
    remaining -= chunk.byteLength;
    if (remaining < 0)
      throw new Error(
        `RESPONSE_TOO_LARGE: Images API stream exceeds ${maxStreamBytes} bytes.`,
      );
    parser.feed(decoder.decode(chunk, { stream: true }));
    if (done) break;
  }
  signal.throwIfAborted();
  if (!done) {
    parser.feed(decoder.decode());
    // Expose a pending, undelimited data frame so EOF cannot silently drop it.
    atEof = true;
    parser.feed("\n\n\n");
  }
  if (images.length === 0)
    throw new Error("Images API stream ended without a completed image.");
  return images;
}

/** Generate or edit images over the authenticated model transport. */
export async function requestImages(
  gateway: Pick<ModelConfig, "baseUrl" | "apiKey" | "transport" | "timeoutMs">,
  options: {
    model: string;
    prompt: string;
    n: number;
    size?: string;
    references?: readonly ImagePart[];
    signal?: AbortSignal;
    onPreview?: (image: InlineImagePart) => void;
  },
): Promise<InlineImagePart[]> {
  const { model, prompt, n, size, references = [], onPreview } = options;
  options.signal?.throwIfAborted();
  if (!Number.isInteger(n) || n < 1 || n > maxGeneratedImages)
    throw new Error(
      `Image count must be an integer from 1 to ${maxGeneratedImages}.`,
    );
  let images: { image_url: string }[] | undefined;
  if (references.length > 0) {
    validateContent(
      [...references],
      imageDefaults.maxImagesPerMessage,
      imageDefaults.maxRequestImageBytes,
      maxImageBytes,
    );
    images = references.map(({ mimeType, payload }) => {
      if (payload.kind !== "inline")
        throw new Error("Image edits require inline image references.");
      return { image_url: `data:${mimeType};base64,${payload.data}` };
    });
  }
  const params = {
    model,
    prompt,
    n,
    output_format: "png",
    size: size === "auto" ? undefined : size,
    images,
  };
  const timeout = AbortSignal.timeout(
    gateway.timeoutMs ?? providerDefaults.timeoutMs,
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  const route = images ? "imageEdits" : "imageGenerations";
  function send(stream: boolean) {
    signal.throwIfAborted();
    const body = JSON.stringify(
      stream
        ? { ...params, stream: true, partial_images: partialImages }
        : params,
    );
    return fetchModel(gateway, { route, body }, signal);
  }
  let response = await send(onPreview !== undefined);
  if (onPreview && response.ok && isImageStream(response))
    return readImageStream(
      response.body,
      images ? "image_edit" : "image_generation",
      n,
      onPreview,
      signal,
    );

  let reply = await readImageJson(response, n, signal);
  if (
    onPreview &&
    !reply.truncated &&
    rejectsImageStreaming(response, reply.result?.error, reply.text)
  ) {
    response = await send(false);
    reply = await readImageJson(response, n, signal);
  }
  const { result, text } = reply;
  if (!response.ok || result?.error) {
    const status = response.ok ? "" : ` (HTTP ${response.status})`;
    const detail =
      providerErrorMessage(result?.error) ??
      (response.ok ? "Unknown provider error." : text);
    throw new Error(
      `Images API request failed${status}: ${detail.trim().slice(0, providerDefaults.streamErrorChars) || response.statusText || "(empty body)"}`,
    );
  }
  if (!Array.isArray(result?.data) || result.data.length === 0)
    throw new Error("Images API did not return any images.");
  if (result.data.length > n)
    throw new Error(
      `Images API returned ${result.data.length} images for a request of ${n}.`,
    );
  return result.data.map((item) => pngImagePart(item?.b64_json));
}
