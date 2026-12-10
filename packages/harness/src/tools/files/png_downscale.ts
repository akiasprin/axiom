/** Shrink oversized PNG screenshots to the size vision models actually use. */

import { crc32, deflateSync, inflateSync } from "node:zlib";

export interface PngDownscaleLimits {
  /** Longest output edge in pixels. */
  maxEdge: number;
  /** Largest output area in pixels. */
  maxPixels: number;
  /** Leave larger sources unchanged rather than decode them. */
  maxSourcePixels: number;
}

export interface DownscaledPng {
  bytes: Buffer;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
}

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 };
// Color-space chunks still describe the averaged pixels.
const COLOR_CHUNKS = new Set(["iCCP", "sRGB", "gAMA", "cHRM"]);

interface Chunk {
  type: string;
  data: Buffer;
}

function readChunks(png: Buffer): Chunk[] | undefined {
  if (png.length < 8 || !png.subarray(0, 8).equals(SIGNATURE)) return undefined;
  const chunks: Chunk[] = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > png.length) return undefined;
    const type = png.toString("latin1", offset + 4, offset + 8);
    chunks.push({ type, data: png.subarray(offset + 8, offset + 8 + length) });
    offset = end;
    if (type === "IEND") return chunks;
  }
  return undefined;
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  if (toLeft <= toUp && toLeft <= toUpLeft) return left;
  return toUp <= toUpLeft ? up : upLeft;
}

/** Reverse the per-row filters in place. Returns false for an unknown filter. */
function unfilter(
  raw: Buffer,
  height: number,
  stride: number,
  bpp: number,
): boolean {
  let previous: Uint8Array = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const filter = raw[start];
    const row = raw.subarray(start + 1, start + 1 + stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? row[i - bpp]! : 0;
      const up = previous[i]!;
      switch (filter) {
        case 0:
          break;
        case 1:
          row[i] = row[i]! + left;
          break;
        case 2:
          row[i] = row[i]! + up;
          break;
        case 3:
          row[i] = row[i]! + ((left + up) >> 1);
          break;
        case 4:
          row[i] = row[i]! + paeth(left, up, i >= bpp ? previous[i - bpp]! : 0);
          break;
        default:
          return false;
      }
    }
    previous = row;
  }
  return true;
}

/** Output edges where each source pixel maps to exactly one output pixel. */
function boxEdges(source: number, target: number): Uint32Array {
  const edges = new Uint32Array(target + 1);
  for (let index = 0; index <= target; index++)
    edges[index] = Math.floor((index * source) / target);
  return edges;
}

/** Filter each row with the type that minimizes the sum of absolute signed bytes. */
function filterRows(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: number,
): Buffer {
  const stride = width * channels;
  const out = Buffer.alloc(height * (stride + 1));
  const candidate = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  const zero = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    const previous = y ? pixels.subarray((y - 1) * stride, y * stride) : zero;
    let bestFilter = 0;
    let bestScore = Infinity;
    for (let filter = 0; filter <= 4; filter++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const left = i >= channels ? row[i - channels]! : 0;
        const up = previous[i]!;
        const upLeft = i >= channels ? previous[i - channels]! : 0;
        const predicted =
          filter === 0
            ? 0
            : filter === 1
              ? left
              : filter === 2
                ? up
                : filter === 3
                  ? (left + up) >> 1
                  : paeth(left, up, upLeft);
        const value = (row[i]! - predicted) & 0xff;
        candidate[i] = value;
        score += value < 128 ? value : 256 - value;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = filter;
        best.set(candidate);
      }
    }
    const start = y * (stride + 1);
    out[start] = bestFilter;
    out.set(best, start + 1);
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, "latin1");
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(crc32(data, crc32(header.subarray(4))), 0);
  return Buffer.concat([header, data, trailer]);
}

/**
 * Downscale a non-interlaced 8- or 16-bit grayscale or truecolor PNG to fit
 * the limits, averaging each source area with premultiplied alpha. Returns
 * undefined when the image already fits, uses an unsupported layout, is
 * malformed, or would not get smaller.
 */
export function downscalePng(
  input: Uint8Array,
  limits: PngDownscaleLimits,
): DownscaledPng | undefined {
  const png = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const chunks = readChunks(png);
  const header = chunks?.[0];
  if (!chunks || header?.type !== "IHDR" || header.data.length !== 13)
    return undefined;
  const width = header.data.readUInt32BE(0);
  const height = header.data.readUInt32BE(4);
  const [bitDepth, colorType, compression, filterMethod, interlace] =
    header.data.subarray(8);
  const channels = CHANNELS[colorType!];
  if (
    !channels ||
    (bitDepth !== 8 && bitDepth !== 16) ||
    compression !== 0 ||
    filterMethod !== 0 ||
    interlace !== 0 ||
    width === 0 ||
    height === 0 ||
    width * height > limits.maxSourcePixels
  )
    return undefined;
  const scale = Math.min(
    1,
    limits.maxEdge / Math.max(width, height),
    Math.sqrt(limits.maxPixels / (width * height)),
  );
  if (scale >= 1) return undefined;
  const outWidth = Math.max(1, Math.floor(width * scale));
  const outHeight = Math.max(1, Math.floor(height * scale));

  const sampleBytes = bitDepth / 8;
  const bpp = channels * sampleBytes;
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw: Buffer;
  try {
    raw = inflateSync(
      Buffer.concat(
        chunks.filter(({ type }) => type === "IDAT").map(({ data }) => data),
      ),
      { maxOutputLength: expected },
    );
  } catch {
    return undefined;
  }
  if (raw.length !== expected || !unfilter(raw, height, stride, bpp))
    return undefined;

  const hasAlpha = channels === 2 || channels === 4;
  const colors = hasAlpha ? channels - 1 : channels;
  const columns = boxEdges(width, outWidth);
  const rows = boxEdges(height, outHeight);
  const columnOf = new Uint32Array(width);
  for (let column = 0; column < outWidth; column++)
    columnOf.fill(column, columns[column], columns[column + 1]);
  const pixels = new Uint8Array(outWidth * outHeight * channels);
  const sums = new Float64Array(outWidth * channels);
  let opaque = true;
  for (let outY = 0; outY < outHeight; outY++) {
    sums.fill(0);
    for (let y = rows[outY]!; y < rows[outY + 1]!; y++) {
      const row = raw.subarray(y * (stride + 1) + 1);
      for (let x = 0; x < width; x++) {
        const source = x * bpp;
        const target = columnOf[x]! * channels;
        // 16-bit samples keep their most significant byte.
        const alpha = hasAlpha ? row[source + colors * sampleBytes]! : 255;
        if (alpha !== 255) opaque = false;
        for (let c = 0; c < colors; c++)
          sums[target + c]! += row[source + c * sampleBytes]! * alpha;
        if (hasAlpha) sums[target + colors]! += alpha;
      }
    }
    const area = rows[outY + 1]! - rows[outY]!;
    for (let column = 0; column < outWidth; column++) {
      const base = column * channels;
      const count = area * (columns[column + 1]! - columns[column]!);
      const weight = hasAlpha ? sums[base + colors]! : 255 * count;
      const out = (outY * outWidth + column) * channels;
      for (let c = 0; c < colors; c++)
        pixels[out + c] = weight ? Math.round(sums[base + c]! / weight) : 0;
      if (hasAlpha) pixels[out + colors] = Math.round(weight / count);
    }
  }

  // Drop an alpha channel that carries no transparency.
  let outChannels = channels;
  let samples = pixels;
  if (hasAlpha && opaque) {
    outChannels = colors;
    samples = new Uint8Array(outWidth * outHeight * colors);
    for (let pixel = 0; pixel < outWidth * outHeight; pixel++)
      for (let c = 0; c < colors; c++)
        samples[pixel * colors + c] = pixels[pixel * channels + c]!;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(outWidth, 0);
  ihdr.writeUInt32BE(outHeight, 4);
  ihdr[8] = 8;
  ihdr[9] = { 1: 0, 2: 4, 3: 2, 4: 6 }[outChannels]!;
  const idat = deflateSync(
    filterRows(samples, outWidth, outHeight, outChannels),
    { level: 9 },
  );
  const bytes = Buffer.concat([
    SIGNATURE,
    chunk("IHDR", ihdr),
    ...chunks
      .slice(
        0,
        chunks.findIndex(({ type }) => type === "IDAT"),
      )
      .filter(({ type }) => COLOR_CHUNKS.has(type))
      .map(({ type, data }) => chunk(type, data)),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  if (bytes.length >= png.length) return undefined;
  return {
    bytes,
    width: outWidth,
    height: outHeight,
    originalWidth: width,
    originalHeight: height,
  };
}
