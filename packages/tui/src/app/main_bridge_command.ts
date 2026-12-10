import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { worktreeRepositoryRoot } from "@axiom/harness";
import { terminalColors } from "@axiom/settings";
import { BRIDGE_PAIRING_CODE } from "../../../bridge/src/auth.ts";
import {
  ensureBridgeDirectories,
  isAllowedLanBind,
  readGatewayRecord,
  type BridgeGatewayRecord,
  type BridgeSlashCommandResult,
} from "../../../bridge/src/protocol.ts";
import { ImageDraft } from "../terminal/image_input.ts";
import { renderTerminalQr } from "../terminal/qr_code.ts";
import { terminalText } from "../terminal/tool_activity.ts";
import { setupBridgeAndAttach } from "./main_terminal.ts";
import type { MainContext } from "./main_types.ts";

const { DIM, YELLOW, RED, RESET } = terminalColors;

const BRIDGE_USAGE =
  "Usage: /bridge [local | <lan-ipv4> [port] | status | off]";

const PREFERRED_IFACE_PREFIXES = ["en0", "en1", "wlan", "wlp", "eth0", "en"];

/** Pick the best private RFC1918 LAN IPv4 address for mobile QR takeover (undefined if offline). */
export function pickBestLanIpv4(
  ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string | undefined {
  const candidates: Array<{ name: string; address: string; score: number }> =
    [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (!isAllowedLanBind(entry.address)) continue;
      if (entry.address.startsWith("127.")) continue;
      const isLinkLocal = entry.address.startsWith("169.254.");
      let score = isLinkLocal ? 0 : 10;
      const prefixIdx = PREFERRED_IFACE_PREFIXES.findIndex((p) =>
        name.startsWith(p),
      );
      if (prefixIdx >= 0) score += 20 - prefixIdx;
      candidates.push({ name, address: entry.address, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isTcpReachable(
  host: string,
  port: number,
  timeoutMs = 450,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export async function discoverLiveGateway(
  bridgeDir?: string,
): Promise<BridgeGatewayRecord | undefined> {
  let gatewayFile: string;
  try {
    gatewayFile = ensureBridgeDirectories(bridgeDir).gatewayFile;
  } catch {
    return undefined;
  }
  const record = readGatewayRecord(gatewayFile);
  if (!record) return undefined;
  if (!isPidAlive(record.pid)) return undefined;
  const reachable = await isTcpReachable(record.bindHost, record.port);
  return reachable ? record : undefined;
}

async function spawnGatewayAttempt(options: {
  bindHost: string;
  port: number;
  allowedDirs: string[];
  sessionsDir: string;
  bridgeDir?: string;
}): Promise<BridgeGatewayRecord | undefined> {
  const currentFile = fileURLToPath(import.meta.url);
  const bridgeCli = path.resolve(
    path.dirname(currentFile),
    "../../../bridge/src/cli.ts",
  );
  const distIndex = path.resolve(
    path.dirname(currentFile),
    "../../../bridge/web/dist/index.html",
  );
  const hasDist = existsSync(distIndex);

  const args = [
    "--experimental-strip-types",
    bridgeCli,
    "--bind",
    options.bindHost,
    "--port",
    String(options.port),
    "--sessions-dir",
    options.sessionsDir,
    ...options.allowedDirs.flatMap((dir) => ["--allow-dir", dir]),
    ...(options.bridgeDir ? ["--bridge-dir", options.bridgeDir] : []),
  ];

  let exitedEarly = false;
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      ...(hasDist && process.env.AXIOM_BRIDGE_NO_AUTO_BUILD === undefined
        ? { AXIOM_BRIDGE_NO_AUTO_BUILD: "1" }
        : {}),
    },
  });
  child.once("exit", () => {
    exitedEarly = true;
  });
  child.once("error", () => {
    exitedEarly = true;
  });
  child.unref();

  const deadline = Date.now() + (hasDist ? 6_000 : 25_000);
  while (Date.now() < deadline) {
    const live = await discoverLiveGateway(options.bridgeDir);
    if (live && live.pid === child.pid) return live;
    if (exitedEarly) return undefined;
    await new Promise((r) => setTimeout(r, 100));
  }
  return await discoverLiveGateway(options.bridgeDir);
}

export async function ensureRunningGateway(options: {
  bindHost: string;
  port?: number;
  allowedDirs: string[];
  sessionsDir: string;
  bridgeDir?: string;
}): Promise<{ gateway: BridgeGatewayRecord; spawned: boolean }> {
  const existing = await discoverLiveGateway(options.bridgeDir);
  if (existing) return { gateway: existing, spawned: false };

  const requestedPort = options.port ?? 7420;
  let gateway = await spawnGatewayAttempt({
    ...options,
    port: requestedPort,
  });
  if (!gateway && options.port === undefined && requestedPort !== 0) {
    // Port 7420 may already be occupied by another process; retry on an ephemeral port.
    gateway = await spawnGatewayAttempt({
      ...options,
      port: 0,
    });
  }
  if (!gateway) {
    throw new Error(
      `Could not start Axiom Bridge gateway on ${options.bindHost}:${requestedPort}. Run 'npm run axiom:bridge -- --bind ${options.bindHost}' to inspect logs.`,
    );
  }
  return { gateway, spawned: true };
}

function sessionDeepLink(gatewayUrl: string, sessionId: string): string {
  const base = gatewayUrl.endsWith("/") ? gatewayUrl.slice(0, -1) : gatewayUrl;
  return `${base}/?session=${encodeURIComponent(sessionId)}`;
}

function writeTakeoverBanner(
  write: (text: string) => void,
  gateway: BridgeGatewayRecord,
  sessionId: string,
  options: { spawned: boolean; attachedNow: boolean; showQr: boolean },
): void {
  const link = sessionDeepLink(gateway.url, sessionId);
  const statusBits = [
    options.spawned ? "started gateway" : "reused gateway",
    options.attachedNow ? "attached this session" : "session attached",
  ].join(" · ");
  write(`Axiom Bridge active (${statusBits})\n`);
  write(`  URL:          ${link}\n`);
  write(`  Pairing code: ${BRIDGE_PAIRING_CODE}\n`);
  if (gateway.bindHost === "127.0.0.1" || gateway.bindHost === "localhost") {
    write(
      `  ${DIM}Loopback only — scan from this Mac or pass /bridge <lan-ipv4> for mobile LAN access.${RESET}\n`,
    );
  }
  if (options.showQr) {
    try {
      write(`\n${renderTerminalQr(link)}\n\n`);
      write(
        `${DIM}Scan with your phone on the same Wi-Fi to take over this session directly. Use /bridge off to detach.${RESET}\n`,
      );
    } catch {
      write(
        `${DIM}Open the URL above on your phone to take over this session.${RESET}\n`,
      );
    }
  }
}

export async function handleBridgeCommand(
  ctx: MainContext,
  argument: string,
  remote: BridgeSlashCommandResult | undefined,
  write: (text: string) => void,
): Promise<boolean> {
  if (!remote) ctx.draft = new ImageDraft();

  const failCmd = (message: string): boolean => {
    if (remote) throw new Error(message);
    write(`${RED}${terminalText(message)}${RESET}\n`);
    return true;
  };

  if (ctx.sshSession) {
    return failCmd("Bridge commands are unavailable in SSH sessions.");
  }

  const trimmed = argument.trim();
  if (trimmed === "help" || trimmed === "--help") {
    write(`${BRIDGE_USAGE}\n`);
    return true;
  }

  if (trimmed === "off") {
    if (remote) {
      return failCmd("Detach Bridge from the local terminal, not from WebUI.");
    }
    if (!ctx.bridgeHost) {
      write("This session is not attached to Bridge.\n");
      return true;
    }
    if (ctx.dockerConnection) {
      return failCmd(
        "Docker Bridge sessions stay managed by the Docker host launcher.",
      );
    }
    ctx.bridgeHost.close();
    ctx.bridgeHost = undefined;
    ctx.bridgeEnabled = false;
    write(
      "Detached this session from Axiom Bridge (gateway left running for any other sessions).\n",
    );
    return true;
  }

  if (trimmed === "status") {
    const gateway = await discoverLiveGateway();
    const attached = Boolean(ctx.bridgeHost);
    if (!gateway && !attached) {
      write(
        "Axiom Bridge: inactive. Run /bridge to start and attach with a scannable QR code.\n",
      );
      return true;
    }
    if (!gateway) {
      write(
        "Axiom Bridge: session attached locally, but no running HTTP gateway was found. Run /bridge to start one.\n",
      );
      return true;
    }
    writeTakeoverBanner(write, gateway, ctx.session.header.id, {
      spawned: false,
      attachedNow: false,
      showQr: !remote,
    });
    if (!attached) {
      write(
        `${YELLOW}This terminal session is not attached yet. Run /bridge to attach it.${RESET}\n`,
      );
    }
    return true;
  }

  if (remote) {
    const gateway = await discoverLiveGateway();
    if (gateway) {
      write(
        `Bridge URL: ${sessionDeepLink(gateway.url, ctx.session.header.id)}\nPairing code: ${BRIDGE_PAIRING_CODE}\n`,
      );
    } else {
      write("Bridge is attached for this session.\n");
    }
    return true;
  }

  // Parse optional target: "", "local", or "<ipv4> [port]"
  let targetBind: string | undefined;
  let targetPort: number | undefined;
  if (trimmed === "local") {
    targetBind = "127.0.0.1";
  } else if (trimmed) {
    const parts = trimmed.split(/\s+/);
    if (parts.length > 2) {
      return failCmd(BRIDGE_USAGE);
    }
    const candidateHost = parts[0]!;
    if (!isAllowedLanBind(candidateHost)) {
      return failCmd(
        `Refused to bind '${candidateHost}'. Only loopback or private RFC1918 LAN IPv4 addresses are allowed.`,
      );
    }
    targetBind = candidateHost;
    if (parts[1] !== undefined) {
      const parsedPort = Number(parts[1]);
      if (
        !/^\d+$/.test(parts[1]) ||
        !Number.isSafeInteger(parsedPort) ||
        parsedPort < 0 ||
        parsedPort > 65535
      ) {
        return failCmd(`Invalid port '${parts[1]}'.`);
      }
      targetPort = parsedPort;
    }
  }

  const bindHost = targetBind ?? pickBestLanIpv4() ?? "127.0.0.1";
  const allowSet = new Set<string>(ctx.session.connectedDirs);
  const repoRoot = worktreeRepositoryRoot(ctx.session);
  if (repoRoot) allowSet.add(repoRoot);
  const allowedDirs = allowSet.size ? [...allowSet] : [process.cwd()];
  const sessionsDir = path.dirname(ctx.session.filePath);

  const attachedBefore = Boolean(ctx.bridgeHost);
  try {
    if (!ctx.bridgeHost) {
      ctx.bridgeEnabled = true;
      await setupBridgeAndAttach(ctx);
    }
    const { gateway, spawned } = await ensureRunningGateway({
      bindHost,
      port: targetPort,
      allowedDirs,
      sessionsDir,
    });
    if (
      !spawned &&
      targetBind &&
      gateway.bindHost !== targetBind &&
      !(targetBind === "localhost" && gateway.bindHost === "127.0.0.1")
    ) {
      write(
        `${YELLOW}Reusing already-running gateway on ${gateway.url} (requested ${targetBind}).${RESET}\n`,
      );
    }
    writeTakeoverBanner(write, gateway, ctx.session.header.id, {
      spawned,
      attachedNow: !attachedBefore && Boolean(ctx.bridgeHost),
      showQr: true,
    });
  } catch (error) {
    return failCmd(error instanceof Error ? error.message : String(error));
  }
  return true;
}
