import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { detectImageMime, ToolRegistry, type ContentPart } from "@axiom/core";
import { imageDefaults } from "@axiom/settings";
import { downscalePng } from "../src/tools/files/png_downscale.ts";
import { createViewImageTool } from "../src/tools/files/view_image.ts";

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
const limits = { maxEdge: 1568, maxPixels: 1_150_000, maxSourcePixels: 1e8 };

function chunk(type: string, data: Uint8Array): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, "latin1");
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(crc32(data, crc32(header.subarray(4))), 0);
  return Buffer.concat([header, data, trailer]);
}

/** Encode unfiltered rows; `pixel` returns one sample per channel. */
function encodePng(options: {
  width: number;
  height: number;
  colorType: number;
  bitDepth?: number;
  interlace?: number;
  extra?: Buffer[];
  pixel: (x: number, y: number) => number[];
}): Buffer {
  const { width, height, colorType, bitDepth = 8, interlace = 0 } = options;
  const channels = CHANNELS[colorType] ?? 1;
  const sampleBytes = bitDepth / 8;
  const stride = width * channels * sampleBytes;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      options.pixel(x, y).forEach((value, c) => {
        const offset = y * (stride + 1) + 1 + (x * channels + c) * sampleBytes;
        if (sampleBytes === 2) raw.writeUInt16BE(value, offset);
        else raw[offset] = value;
      });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[12] = interlace;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    ...(options.extra ?? []),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Decode an 8-bit, non-interlaced PNG written by downscalePng. */
function decodePng(png: Buffer) {
  let offset = 8;
  const chunks: { type: string; data: Buffer }[] = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    assert.equal(
      png.readUInt32BE(offset + 8 + length),
      crc32(data, crc32(png.subarray(offset + 4, offset + 8))),
    );
    chunks.push({ type, data });
    offset += 12 + length;
  }
  const ihdr = chunks[0]!.data;
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const channels = CHANNELS[ihdr[9]!]!;
  assert.equal(ihdr[8], 8);
  const raw = inflateSync(
    Buffer.concat(chunks.filter((c) => c.type === "IDAT").map((c) => c.data)),
  );
  const stride = width * channels;
  const rows: Uint8Array[] = [];
  let previous = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = Uint8Array.from(
      raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)),
    );
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? row[i - channels]! : 0;
      const up = previous[i]!;
      const upLeft = i >= channels ? previous[i - channels]! : 0;
      const p = left + up - upLeft;
      const paeth =
        Math.abs(p - left) <= Math.abs(p - up) &&
        Math.abs(p - left) <= Math.abs(p - upLeft)
          ? left
          : Math.abs(p - up) <= Math.abs(p - upLeft)
            ? up
            : upLeft;
      row[i] =
        row[i]! + [0, left, up, (left + up) >> 1, paeth][filter as number]!;
    }
    rows.push(row);
    previous = row;
  }
  return {
    width,
    height,
    colorType: ihdr[9],
    types: chunks.map((c) => c.type),
    pixel: (x: number, y: number) => [
      ...rows[y]!.subarray(x * channels, (x + 1) * channels),
    ],
  };
}

test("downscalePng averages opaque RGBA screenshots into a smaller RGB PNG", () => {
  const source = encodePng({
    width: 3136,
    height: 4,
    colorType: 6,
    extra: [chunk("sRGB", Buffer.from([0])), chunk("pHYs", Buffer.alloc(9))],
    pixel: (x, y) => [x % 2 ? 100 : 200, 50, y * 10, 255],
  });
  const result = downscalePng(source, limits);
  assert.ok(result);
  assert.deepEqual(
    [result.width, result.height, result.originalWidth, result.originalHeight],
    [1568, 2, 3136, 4],
  );
  assert.equal(detectImageMime(result.bytes), "image/png");
  assert.ok(result.bytes.length < source.length);
  const decoded = decodePng(result.bytes);
  assert.equal(decoded.colorType, 2);
  // Color-space chunks survive; size-dependent metadata does not.
  assert.deepEqual(decoded.types, ["IHDR", "sRGB", "IDAT", "IEND"]);
  assert.deepEqual(decoded.pixel(0, 0), [150, 50, 5]);
  assert.deepEqual(decoded.pixel(1567, 1), [150, 50, 25]);
});

test("downscalePng weights color by alpha, keeps transparency, and reads 16-bit samples", () => {
  const transparent = downscalePng(
    encodePng({
      width: 3136,
      height: 2,
      colorType: 6,
      pixel: (x) => (x % 2 ? [0, 0, 255, 0] : [255, 0, 0, 255]),
    }),
    limits,
  );
  assert.ok(transparent);
  const decoded = decodePng(transparent.bytes);
  assert.equal(decoded.colorType, 6);
  assert.deepEqual(decoded.pixel(10, 0), [255, 0, 0, 128]);

  const deep = downscalePng(
    encodePng({
      width: 2,
      height: 3200,
      colorType: 2,
      bitDepth: 16,
      pixel: () => [0x1234, 0xff00, 0x80ff],
    }),
    limits,
  );
  assert.ok(deep);
  assert.deepEqual([deep.width, deep.height], [1, 1568]);
  assert.deepEqual(decodePng(deep.bytes).pixel(0, 783), [0x12, 0xff, 0x80]);
});

test("downscalePng keeps the area within the pixel limit", () => {
  const result = downscalePng(
    encodePng({
      width: 1500,
      height: 1500,
      colorType: 0,
      pixel: (x) => [Math.floor(x / 8) % 256],
    }),
    limits,
  );
  assert.ok(result);
  assert.ok(result.width * result.height <= limits.maxPixels);
  assert.equal(result.width, result.height);
  assert.equal(decodePng(result.bytes).colorType, 0);
});

test("downscalePng keeps the original when the smaller image is not smaller in bytes", () => {
  const noise = encodePng({
    width: 1500,
    height: 1500,
    colorType: 0,
    pixel: (x, y) => [(x * y) % 256],
  });
  assert.equal(downscalePng(noise, limits), undefined);
});

test("downscalePng leaves fitting, unsupported, oversized, and malformed PNGs unchanged", () => {
  const fits = encodePng({
    width: 1568,
    height: 733,
    colorType: 2,
    pixel: () => [1, 2, 3],
  });
  assert.equal(downscalePng(fits, limits), undefined);
  const large = { width: 2000, height: 2, pixel: () => [7] };
  assert.equal(
    downscalePng(encodePng({ ...large, colorType: 3 }), limits),
    undefined,
  );
  assert.equal(
    downscalePng(encodePng({ ...large, colorType: 0, interlace: 1 }), limits),
    undefined,
  );
  assert.equal(
    downscalePng(encodePng({ ...large, colorType: 0 }), {
      ...limits,
      maxSourcePixels: 3999,
    }),
    undefined,
  );
  const valid = encodePng({ ...large, colorType: 0 });
  const ihdr = valid.subarray(0, 33);
  // IDAT that inflates to fewer bytes than the header promises.
  const short = Buffer.concat([
    ihdr,
    chunk("IDAT", deflateSync(Buffer.alloc(10))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  assert.equal(downscalePng(short, limits), undefined);
  assert.equal(downscalePng(valid.subarray(0, 40), limits), undefined);
  assert.equal(downscalePng(Buffer.from("not a png"), limits), undefined);
});

test("view_image sends a downscaled PNG and reports both sizes", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-view-image-"));
  try {
    writeFileSync(
      path.join(dir, "tall.png"),
      encodePng({
        width: 390,
        height: imageDefaults.viewImageMaxEdge * 3,
        colorType: 6,
        pixel: (x, y) => [x % 256, y % 256, 90, 255],
      }),
    );
    writeFileSync(
      path.join(dir, "small.png"),
      encodePng({ width: 4, height: 4, colorType: 2, pixel: () => [9, 9, 9] }),
    );
    const registry = new ToolRegistry().register(createViewImageTool());
    const view = async (file: string) =>
      (
        await registry.execute("view_image", JSON.stringify({ path: file }), {
          connectedDirs: [dir],
          tempDir: dir,
          turn: 1,
        })
      ).result;
    const tall = await view("tall.png");
    assert.equal(tall.isError, undefined);
    const [text, image] = tall.content as ContentPart[];
    assert.equal(image?.kind, "image");
    assert.match(
      (text as { text: string }).text,
      /^\[image: tall\.png \| image\/png \| \d+ bytes, downscaled from 390x4704 \(\d+ bytes\) to 130x1568\]$/,
    );
    assert.deepEqual(
      [tall.meta?.width, tall.meta?.height, tall.meta?.originalHeight],
      [130, 1568, 4704],
    );
    assert.ok(Number(tall.meta?.bytes) < Number(tall.meta?.originalBytes));

    const small = await view("small.png");
    assert.match(
      ((small.content as ContentPart[])[0] as { text: string }).text,
      /^\[image: small\.png \| image\/png \| \d+ bytes\]$/,
    );
    assert.equal(small.meta?.originalBytes, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
