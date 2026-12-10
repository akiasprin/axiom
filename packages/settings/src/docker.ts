import { createHash } from "node:crypto";
import { bridgeDefaults } from "./bridge.ts";
import { providerDefaults } from "./provider.ts";

// The attach channel carries nested JSON requests, base64 SSE, and Bridge frames.
const maxTerminalFrameChars =
  Math.max(
    2 * providerDefaults.maxRequestBodyBytes,
    4 * Math.ceil(providerDefaults.webSocket.maxMessageBytes / 3),
    bridgeDefaults.ipc.maxFrameBytes,
  ) + 4_096;

/** Derive the Docker mount name from the canonical host directory. */
export function dockerWorkspaceAlias(directory: string): string {
  return createHash("sha256").update(directory).digest("hex").slice(0, 24);
}

/** Runtime defaults and resource limits for Docker mode. */
export const dockerDefaults = {
  imageTag: "axiom-runtime:live-mount",
  hostSessionsDir: ".axiom/docker/sessions",
  guestStateDir: "/axiom-state",
  guestWorkspaceRoot: "/workspace",
  contextInspectTimeoutMs: 10_000,
  commandTimeoutMs: 30_000,
  startTimeoutMs: 5_000,
  startPollIntervalMs: 50,
  model: {
    maxActiveRequests: 64,
    maxRedirects: 20,
  },
  portForwards: {
    maxBindings: 16,
    maxTcpConnections: 32,
    maxUdpPeers: 64,
    udpIdleMs: 60_000,
    relayTimeoutMs: 5_000,
    controlTimeoutMs: 15_000,
    maxUdpBufferedBytes: 262_144,
  },
  terminal: {
    protocolVersion: "12",
    permissionCheckTimeoutMs: 5_000,
    scheduleRequestTimeoutMs: 5_000,
    maxFrameChars: maxTerminalFrameChars,
    stateUpdateIntervalMs: 250,
    maxViewWidth: 2_000,
    maxEarlyFrames: 10_000,
    prepareDraftTimeoutMs: 2_000,
    maxGitChangeMessageChars: 2_000,
    maxCachedViews: 32,
    viewRefreshIntervalMs: 350,
    viewTimeoutMs: 5_000,
    maxSubmittedDrafts: 32,
    maxDiagnosticLines: 100,
  },
  git: {
    commandTimeoutMs: 10_000,
    maxScannedDirectories: 50_000,
    maxProtectedMounts: 400,
    maxPointerBytes: 64 * 1024,
  },
} as const;
