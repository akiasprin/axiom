import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { BRIDGE_PAIRING_CODE } from "../../bridge/src/auth.ts";
import {
  BRIDGE_PROTOCOL_VERSION,
  ensureBridgeDirectories,
  readGatewayRecord,
} from "../../bridge/src/protocol.ts";
import { BridgeServer } from "../../bridge/src/server.ts";
import {
  discoverLiveGateway,
  pickBestLanIpv4,
} from "../src/app/main_bridge_command.ts";
import {
  encodeQrMatrix,
  formatInfoBitsLevelL,
  renderTerminalQr,
  rsRemainder,
} from "../src/terminal/qr_code.ts";

// GF(256) helpers for independent Reed-Solomon syndrome verification in tests.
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
function gfEval(poly: Uint8Array, x: number): number {
  let acc = 0;
  for (const coeff of poly) {
    acc = (acc === 0 ? 0 : GF_EXP[GF_LOG[acc]! + GF_LOG[x]!]!) ^ coeff;
  }
  return acc;
}

const MASK_FN: ReadonlyArray<(r: number, c: number) => boolean> = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

const VERSION_BY_SIZE: Record<
  number,
  { data: number; ec: number; blocks: number; align: number[] }
> = {
  21: { data: 19, ec: 7, blocks: 1, align: [] },
  25: { data: 34, ec: 10, blocks: 1, align: [6, 18] },
  29: { data: 55, ec: 15, blocks: 1, align: [6, 22] },
  33: { data: 80, ec: 20, blocks: 1, align: [6, 26] },
  37: { data: 108, ec: 26, blocks: 1, align: [6, 30] },
  41: { data: 136, ec: 18, blocks: 2, align: [6, 34] },
};

/** Independently read format info, unmask, verify RS syndromes = 0, and decode Byte payload. */
function decodeAndVerifyQr(matrix: boolean[][]): string {
  const size = matrix.length;
  const spec = VERSION_BY_SIZE[size];
  assert.ok(spec, `unexpected QR size ${size}`);

  // Verify dark module and timing patterns
  assert.equal(matrix[size - 8]![8], true, "fixed dark module must be dark");
  for (let i = 8; i < size - 8; i++) {
    assert.equal(matrix[6]![i], i % 2 === 0);
    assert.equal(matrix[i]![6], i % 2 === 0);
  }

  // Read both format info copies and confirm identical valid Level-L mask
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
  let fmt1 = 0;
  for (const [r, c] of coords1) fmt1 = (fmt1 << 1) | (matrix[r]![c] ? 1 : 0);
  let fmt2 = 0;
  for (let k = 0; k < 7; k++)
    fmt2 = (fmt2 << 1) | (matrix[size - 1 - k]![8] ? 1 : 0);
  for (let k = 0; k < 8; k++)
    fmt2 = (fmt2 << 1) | (matrix[8]![size - 8 + k] ? 1 : 0);
  assert.equal(fmt1, fmt2, "both QR format info copies must match");

  const unmaskedFmt = fmt1 ^ 0x5412;
  const ecl = (unmaskedFmt >>> 13) & 0x3;
  const mask = (unmaskedFmt >>> 10) & 0x7;
  assert.equal(ecl, 0b01, "expected ECC Level L");
  assert.equal(fmt1, formatInfoBitsLevelL(mask));

  // Build function-module mask
  const isFn = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );
  const mark = (r: number, c: number) => {
    if (r >= 0 && r < size && c >= 0 && c < size) isFn[r]![c] = true;
  };
  for (const [tr, tc] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ] as const) {
    for (let dr = -1; dr <= 7; dr++)
      for (let dc = -1; dc <= 7; dc++) mark(tr + dr, tc + dc);
  }
  for (let i = 0; i < size; i++) {
    mark(6, i);
    mark(i, 6);
  }
  for (const cy of spec.align) {
    for (const cx of spec.align) {
      if (
        (cy < 9 && cx < 9) ||
        (cy < 9 && cx >= size - 8) ||
        (cy >= size - 8 && cx < 9)
      )
        continue;
      for (let dr = -2; dr <= 2; dr++)
        for (let dc = -2; dc <= 2; dc++) mark(cy + dr, cx + dc);
    }
  }
  for (let i = 0; i <= 8; i++) {
    mark(8, i);
    mark(i, 8);
  }
  for (let i = size - 8; i < size; i++) {
    mark(8, i);
    mark(i, 8);
  }

  // Extract zig-zag unmasked bits
  const totalBytes = spec.data + spec.blocks * spec.ec;
  const bytes = new Uint8Array(totalBytes);
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right--;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFn[r]![c]) continue;
        if (bitIdx < totalBytes * 8) {
          const bit = matrix[r]![c]! !== MASK_FN[mask]!(r, c);
          if (bit) bytes[bitIdx >>> 3]! |= 1 << (7 - (bitIdx & 7));
          bitIdx++;
        }
      }
    }
    upward = !upward;
  }

  // De-interleave blocks and verify every RS syndrome is 0
  const blockData = spec.data / spec.blocks;
  const dataOut = new Uint8Array(spec.data);
  for (let b = 0; b < spec.blocks; b++) {
    const codewordBlock = new Uint8Array(blockData + spec.ec);
    for (let i = 0; i < blockData; i++) {
      const v = bytes[i * spec.blocks + b]!;
      codewordBlock[i] = v;
      dataOut[b * blockData + i] = v;
    }
    for (let i = 0; i < spec.ec; i++) {
      codewordBlock[blockData + i] = bytes[spec.data + i * spec.blocks + b]!;
    }
    for (let root = 0; root < spec.ec; root++) {
      assert.equal(
        gfEval(codewordBlock, GF_EXP[root]!),
        0,
        `RS syndrome failed at block ${b}, root ${root}`,
      );
    }
  }

  // Decode Byte mode header + payload
  const mode = (dataOut[0]! >>> 4) & 0xf;
  assert.equal(mode, 0b0100, "expected Byte mode");
  const len = ((dataOut[0]! & 0xf) << 4) | ((dataOut[1]! >>> 4) & 0xf);
  const payload = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    payload[i] =
      ((dataOut[1 + i]! & 0xf) << 4) | ((dataOut[2 + i]! >>> 4) & 0xf);
  }
  return new TextDecoder().decode(payload);
}

test("QR encoder matches ISO 18004 Annex C format vectors, RS math, and round-trips V1–V6 URLs", () => {
  // ISO/IEC 18004 Annex C exact 15-bit format info for ECC L masks 0..7
  const expectedLevelL = [
    0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
  ];
  for (let mask = 0; mask < 8; mask++) {
    assert.equal(formatInfoBitsLevelL(mask), expectedLevelL[mask]);
  }

  // ISO/IEC 18004 Annex I Version 1-M sample Reed-Solomon vector
  const isoData = new Uint8Array([
    32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17,
  ]);
  assert.deepEqual(
    [...rsRemainder(isoData, 10)],
    [196, 35, 39, 119, 235, 215, 231, 226, 93, 23],
  );

  // Round-trip & RS-verify across all supported versions (V1 through V6 2-block)
  const samples = [
    "http://10.0.0.2", // V1 (15 bytes)
    "http://192.168.1.42:7420/", // V2 (25 bytes)
    "http://192.168.1.42:7420/?session=abcd1234", // V3 (42 bytes)
    "http://192.168.100.200:7420/?session=12345678-1234-1234-1234-1234567890ab", // V4 (73 bytes)
    `http://192.168.1.10:7420/?session=${"a".repeat(60)}`, // V5 (94 bytes)
    `http://192.168.1.10:7420/?session=${"b".repeat(96)}`, // V6 2-block (130 bytes)
  ];
  for (const sample of samples) {
    const matrix = encodeQrMatrix(sample);
    assert.equal(decodeAndVerifyQr(matrix), sample);
  }

  const rendered = renderTerminalQr(samples[3]!);
  assert.ok(rendered.includes("\x1b[30;47m"));
  assert.ok(rendered.includes("\x1b[0m"));
  assert.match(rendered, /[█▀▄ ]/);
  // Version 4 (33x33) + quietZone 2*2 = 37 rows -> ceil(37/2) = 19 terminal lines
  assert.equal(rendered.split("\n").length, 19);
});

test("pickBestLanIpv4 prefers private RFC1918 Wi-Fi interfaces and skips loopback/public IPs", () => {
  const picked = pickBestLanIpv4({
    lo0: [
      {
        address: "127.0.0.1",
        netmask: "255.0.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: true,
        cidr: "127.0.0.1/8",
      },
    ],
    utun0: [
      {
        address: "8.8.8.8",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: "8.8.8.8/24",
      },
    ],
    en5: [
      {
        address: "169.254.12.34",
        netmask: "255.255.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: "169.254.12.34/16",
      },
    ],
    en0: [
      {
        address: "192.168.1.88",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: "192.168.1.88/24",
      },
    ],
  });
  assert.equal(picked, "192.168.1.88");
  assert.equal(pickBestLanIpv4({}), undefined);
});

test("BridgeServer publishes gateway.json (0600), discoverLiveGateway verifies reachability, and /bridge hot-attaches with QR", async (t) => {
  const root = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "axiom-hotbridge-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "ws");
  const sessionsDir = path.join(root, "sessions");
  const bridgeDir = path.join(root, "bridge");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  const server = new BridgeServer({
    bind: "127.0.0.1",
    port: 0,
    allowedDirs: [workspace],
    bridgeDir,
    sessionsDir,
  });
  const started = await server.start();
  t.after(async () => {
    await server.close();
  });

  const dirs = ensureBridgeDirectories(bridgeDir);
  assert.equal(existsSync(dirs.gatewayFile), true);
  assert.equal(statSync(dirs.gatewayFile).mode & 0o777, 0o600);
  const record = readGatewayRecord(dirs.gatewayFile);
  assert.ok(record);
  assert.equal(record.version, BRIDGE_PROTOCOL_VERSION);
  assert.equal(record.pid, process.pid);
  assert.equal(record.url, started.url);

  const live = await discoverLiveGateway(bridgeDir);
  assert.ok(live);
  assert.equal(live.url, started.url);

  // Hot-start /bridge inside a running TUI launched WITHOUT --bridge
  const cliUrl = new URL("../src/cli.ts", import.meta.url).href;
  const terminalUrl = new URL(
    "../src/terminal/interactive_input.ts",
    import.meta.url,
  ).href;
  const script = `
    import { main } from ${JSON.stringify(cliUrl)};
    import { InteractiveTerminal } from ${JSON.stringify(terminalUrl)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    const cmds = ["/bridge local", "/bridge status", "/bridge off", "/exit"];
    let idx = 0;
    InteractiveTerminal.prototype.read = async () => cmds[idx++];
    await main([
      "--connect", ${JSON.stringify(workspace)},
      "--sessions-dir", ${JSON.stringify(sessionsDir)},
      "--model", "test",
      "--model-transport=http",
      "--api-key", "key",
    ]);
  `;
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      cwd: workspace,
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        AXIOM_BRIDGE_DIR: bridgeDir,
        AXIOM_TEMP_PARENT_DIR: root,
      },
    },
  );
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  const plain = stripTerminalSequences(run.stdout);
  assert.match(
    plain,
    /Axiom Bridge active \(reused gateway · attached this session\)/,
  );
  assert.ok(plain.includes(`${started.url}/?session=`));
  assert.ok(plain.includes(`Pairing code: ${BRIDGE_PAIRING_CODE}`));
  assert.match(run.stdout, /\x1b\[30;47m/);
  assert.match(plain, /Detached this session from Axiom Bridge/);

  // Closing the server removes gateway.json cleanly
  await server.close();
  assert.equal(existsSync(dirs.gatewayFile), false);

  // Stale gateway.json with unreachable port is ignored by discoverLiveGateway
  writeFileSync(
    dirs.gatewayFile,
    JSON.stringify({
      version: BRIDGE_PROTOCOL_VERSION,
      pid: 999999,
      bindHost: "127.0.0.1",
      port: 1,
      url: "http://127.0.0.1:1",
      allowedDirs: [workspace],
      startedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  assert.equal(await discoverLiveGateway(bridgeDir), undefined);
});

test("/bridge hot-starts a detached background gateway automatically when none is running", async (t) => {
  const root = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "axiom-hotspawn-")),
  );
  const bridgeDir = path.join(root, "bridge");
  const workspace = path.join(root, "ws");
  const sessionsDir = path.join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  t.after(() => {
    try {
      const dirs = ensureBridgeDirectories(bridgeDir);
      const rec = readGatewayRecord(dirs.gatewayFile);
      if (rec && rec.pid !== process.pid) {
        try {
          process.kill(rec.pid, "SIGTERM");
        } catch {
          // Already exited.
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
    rmSync(root, { recursive: true, force: true });
  });

  const cliUrl = new URL("../src/cli.ts", import.meta.url).href;
  const terminalUrl = new URL(
    "../src/terminal/interactive_input.ts",
    import.meta.url,
  ).href;
  const script = `
    import { main } from ${JSON.stringify(cliUrl)};
    import { InteractiveTerminal } from ${JSON.stringify(terminalUrl)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    const cmds = ["/bridge 127.0.0.1 0", "/exit"];
    let idx = 0;
    InteractiveTerminal.prototype.read = async () => cmds[idx++];
    await main([
      "--connect", ${JSON.stringify(workspace)},
      "--sessions-dir", ${JSON.stringify(sessionsDir)},
      "--model", "test",
      "--model-transport=http",
      "--api-key", "key",
    ]);
  `;
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      cwd: workspace,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        AXIOM_BRIDGE_DIR: bridgeDir,
        AXIOM_TEMP_PARENT_DIR: root,
        AXIOM_BRIDGE_NO_AUTO_BUILD: "1",
      },
    },
  );
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  const plain = stripTerminalSequences(run.stdout);
  assert.match(
    plain,
    /Axiom Bridge active \(started gateway · attached this session\)/,
  );
  assert.match(plain, /http:\/\/127\.0\.0\.1:\d+\/\?session=/);
  const live = await discoverLiveGateway(bridgeDir);
  assert.ok(live, "spawned detached gateway should remain reachable");
  assert.equal(live.bindHost, "127.0.0.1");
});
