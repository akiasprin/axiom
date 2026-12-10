/**
 * Minimal, zero-dependency, browser-safe ISO/IEC 18004 QR Code encoder
 * (Byte mode, ECC Level L, Versions 1–6 up to 134 UTF-8 bytes).
 */

interface QrVersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecPerBlock: number;
  blocks: number;
  maxBytes: number;
  alignment: readonly number[];
}

// ISO/IEC 18004 Table 9 & Annex E (Error Correction Level L, Versions 1..6)
const VERSION_SPECS: readonly QrVersionSpec[] = [
  {
    version: 1,
    size: 21,
    dataCodewords: 19,
    ecPerBlock: 7,
    blocks: 1,
    maxBytes: 17,
    alignment: [],
  },
  {
    version: 2,
    size: 25,
    dataCodewords: 34,
    ecPerBlock: 10,
    blocks: 1,
    maxBytes: 32,
    alignment: [6, 18],
  },
  {
    version: 3,
    size: 29,
    dataCodewords: 55,
    ecPerBlock: 15,
    blocks: 1,
    maxBytes: 53,
    alignment: [6, 22],
  },
  {
    version: 4,
    size: 33,
    dataCodewords: 80,
    ecPerBlock: 20,
    blocks: 1,
    maxBytes: 78,
    alignment: [6, 26],
  },
  {
    version: 5,
    size: 37,
    dataCodewords: 108,
    ecPerBlock: 26,
    blocks: 1,
    maxBytes: 106,
    alignment: [6, 30],
  },
  {
    version: 6,
    size: 41,
    dataCodewords: 136,
    ecPerBlock: 18,
    blocks: 2,
    maxBytes: 134,
    alignment: [6, 34],
  },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGenerator(ecCount: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

export function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j]! ^= gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

/** ISO/IEC 18004 Annex C 15-bit format info for ECC Level L (indicator 01) and mask 0..7. */
export function formatInfoBitsLevelL(mask: number): number {
  const data = (0b01 << 3) | (mask & 0x7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function encodeBytePayload(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  // Mode 0100 (Byte), 8-bit length (Versions 1..9)
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const byte of bytes) pushBits(byte, 8);

  const totalBits = spec.dataCodewords * 8;
  const terminator = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(spec.dataCodewords);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i + b]!;
    codewords[idx++] = byte;
  }
  let padToggle = false;
  while (idx < spec.dataCodewords) {
    codewords[idx++] = padToggle ? 0x11 : 0xec;
    padToggle = !padToggle;
  }

  // Split into equal blocks (V1–V5: 1 block, V6-L: 2 blocks of 68 bytes) and interleave
  const blockSize = spec.dataCodewords / spec.blocks;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = codewords.subarray(b * blockSize, (b + 1) * blockSize);
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
  }
  const interleaved = new Uint8Array(
    spec.dataCodewords + spec.blocks * spec.ecPerBlock,
  );
  let out = 0;
  for (let i = 0; i < blockSize; i++) {
    for (let b = 0; b < spec.blocks; b++)
      interleaved[out++] = dataBlocks[b]![i]!;
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) interleaved[out++] = ecBlocks[b]![i]!;
  }
  return interleaved;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function writeFormatInfo(matrix: boolean[][], mask: number): void {
  const size = matrix.length;
  const bits = formatInfoBitsLevelL(mask);
  const bit = (i: number) => ((bits >>> i) & 1) === 1;

  // Copy 1: around top-left finder
  const coords1: ReadonlyArray<readonly [number, number]> = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  for (let k = 0; k < 15; k++) {
    const [r, c] = coords1[k]!;
    matrix[r]![c] = bit(14 - k);
  }

  // Copy 2: bottom-left vertical (bits 14..8) + top-right horizontal (bits 7..0)
  for (let k = 0; k < 7; k++) {
    matrix[size - 1 - k]![8] = bit(14 - k);
  }
  for (let k = 0; k < 8; k++) {
    matrix[8]![size - 8 + k] = bit(7 - k);
  }
}

function evaluatePenalty(matrix: boolean[][]): number {
  const size = matrix.length;
  let penalty = 0;

  const scoreLine = (get: (i: number) => boolean) => {
    let runColor = get(0);
    let runLen = 1;
    let pattern = runColor ? 1 : 0;
    for (let i = 1; i < size; i++) {
      const val = get(i);
      if (val === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = val;
        runLen = 1;
      }
      pattern = ((pattern << 1) | (val ? 1 : 0)) & 0x7ff;
      if (i >= 10 && (pattern === 0b10111010000 || pattern === 0b00001011101)) {
        penalty += 40;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  };

  for (let r = 0; r < size; r++) scoreLine((c) => matrix[r]![c]!);
  for (let c = 0; c < size; c++) scoreLine((r) => matrix[r]![c]!);

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = matrix[r]![c]!;
      if (
        matrix[r]![c + 1] === v &&
        matrix[r + 1]![c] === v &&
        matrix[r + 1]![c + 1] === v
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark ratio balance
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) if (matrix[r]![c]) dark++;
  }
  const total = size * size;
  penalty += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  return penalty;
}

/** Encode a UTF-8 string (up to 134 bytes) into a QR boolean matrix (true = dark module). */
export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS.find((s) => bytes.length <= s.maxBytes);
  if (!spec) {
    throw new Error(
      `QR code payload too long (${bytes.length} bytes; max ${VERSION_SPECS.at(-1)!.maxBytes}).`,
    );
  }

  const { size } = spec;
  const base: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );
  const isFn: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r]![c] = dark;
    isFn[r]![c] = true;
  };

  // 1. Finder patterns + 1-module white separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const border = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFn(top + dr, left + dc, inOuter && (border || core));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // 2. Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // 3. Alignment patterns
  for (const cy of spec.alignment) {
    for (const cx of spec.alignment) {
      if (
        (cy < 9 && cx < 9) ||
        (cy < 9 && cx >= size - 8) ||
        (cy >= size - 8 && cx < 9)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(cy + dr, cx + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // 4. Reserve format information cells + fixed dark module
  for (let i = 0; i <= 8; i++) {
    setFn(8, i, false);
    setFn(i, 8, false);
  }
  for (let i = size - 8; i < size; i++) {
    setFn(8, i, false);
    setFn(i, 8, false);
  }
  // Restore timing intersections at (6, 8) and (8, 6) overwritten above
  setFn(6, 8, true);
  setFn(8, 6, true);
  setFn(size - 8, 8, true);

  // 5. Place interleaved data + EC codewords in zig-zag order
  const codewords = encodeBytePayload(bytes, spec);
  let bitIdx = 0;
  const totalPayloadBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right--;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFn[r]![c]) continue;
        let dark = false;
        if (bitIdx < totalPayloadBits) {
          dark = ((codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        base[r]![c] = dark;
      }
    }
    upward = !upward;
  }

  // 6. Pick optimal mask (0..7)
  let bestMatrix: boolean[][] | null = null;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) =>
      row.map((val, c) => (!isFn[r]![c] && maskBit(mask, r, c) ? !val : val)),
    );
    writeFormatInfo(candidate, mask);
    const penalty = evaluatePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMatrix = candidate;
    }
  }
  return bestMatrix!;
}

/** Merge contiguous horizontal dark modules into a compact single SVG path string. */
export function qrMatrixToSvgPath(
  matrix: readonly (readonly boolean[])[],
  quietZone = 2,
): { viewBoxSize: number; path: string } {
  const size = matrix.length;
  const q = Math.max(0, quietZone);
  const parts: string[] = [];
  for (let r = 0; r < size; r++) {
    const row = matrix[r]!;
    let c = 0;
    while (c < size) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < size && row[c]) c++;
      const run = c - start;
      parts.push(`M${start + q} ${r + q}h${run}v1h-${run}z`);
    }
  }
  return { viewBoxSize: size + q * 2, path: parts.join("") };
}
