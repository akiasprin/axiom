import { randomBytes } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type {
  ImageMime,
  PermissionMode,
  ReasoningEffort,
  ServiceTier,
  ToolApprovalRequest,
  UserInputQuestion,
  UserInputResult,
} from "@axiom/core";
import type { SketchGraph, WorktreePresentation } from "@axiom/harness";
import { bridgeDefaults, dockerWorkspaceAlias } from "@axiom/settings";
import {
  BRIDGE_PROTOCOL_VERSION,
  bridgeSlashCommands,
  type BridgeImageMime,
  type BridgePermissionMode,
  type BridgeReasoningEffort,
  type BridgeServiceTier,
  type BridgeSketchGraph,
  type BridgeToolApprovalRequest,
  type BridgeUserInputQuestion,
  type BridgeUserInputResult,
  type BridgeWorktreePresentation,
  type MessageOrigin,
  type SyncEnvelope,
} from "./protocol_types.ts";

// Compile-time guard: ensure browser-safe protocol_types.ts never drifts from @axiom/core or @axiom/harness.
type AssertEqual<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : never
  : never;
type _ProtocolTypeParity = [
  AssertEqual<BridgeImageMime, ImageMime>,
  AssertEqual<BridgePermissionMode, PermissionMode>,
  AssertEqual<BridgeReasoningEffort, ReasoningEffort>,
  AssertEqual<BridgeServiceTier, ServiceTier>,
  AssertEqual<BridgeToolApprovalRequest, ToolApprovalRequest>,
  AssertEqual<BridgeUserInputQuestion, UserInputQuestion>,
  AssertEqual<BridgeUserInputResult, UserInputResult>,
  AssertEqual<BridgeSketchGraph, SketchGraph>,
  AssertEqual<BridgeWorktreePresentation, WorktreePresentation>,
];
void (null as unknown as _ProtocolTypeParity);

export { BRIDGE_PROTOCOL_VERSION, bridgeSlashCommands };
export type {
  BridgeAttachmentMeta,
  BridgeDocketSnapshot,
  BridgeEntry,
  BridgeImageMime,
  BridgeInteraction,
  BridgePermissionMode,
  BridgePlanSnapshot,
  BridgePlanStep,
  BridgeQueuedMessage,
  BridgeReasoningEffort,
  BridgeRunFailure,
  BridgeRuntime,
  BridgeServiceTier,
  BridgeSessionFile,
  BridgeSessionFileKind,
  BridgeSessionFileReference,
  BridgeSessionFilesPayload,
  BridgeSessionFileStatus,
  BridgeSessionRecord,
  BridgeSessionSettings,
  BridgeSessionSummary,
  BridgeSketchGraph,
  BridgeSketchLink,
  BridgeSketchLinkKind,
  BridgeSketchNode,
  BridgeSketchNodeKind,
  BridgeSketchNodeState,
  BridgeSketchSnapshot,
  BridgeSketchSource,
  BridgeSlashCommandResult,
  BridgeSlashCommandSpec,
  BridgeSnapshot,
  BridgeTaskGraphActivity,
  BridgeTaskGraphBlocker,
  BridgeTaskGraphEvidence,
  BridgeTaskGraphMessage,
  BridgeTaskGraphNode,
  BridgeTaskGraphSnapshot,
  BridgeTelemetry,
  BridgeToolApprovalRequest,
  BridgeToolCallItem,
  BridgeToolPreview,
  BridgeUserInputQuestion,
  BridgeUserInputResult,
  BridgeWorktreeChangedFile,
  BridgeWorktreeChangesPayload,
  BridgeWorktreeCoordSummary,
  BridgeWorktreePatchPayload,
  BridgeWorktreePresentation,
  MessageOrigin,
  SyncEnvelope,
  SyncEnvelopePayload,
} from "./protocol_types.ts";

export const BRIDGE_MAX_FRAME_BYTES = bridgeDefaults.ipc.maxFrameBytes;
export const BRIDGE_RING_LIMIT = bridgeDefaults.ipc.replayEvents;
export const BRIDGE_MAX_SOCKET_PATH_BYTES =
  bridgeDefaults.ipc.maxSocketPathBytes;
export const BRIDGE_OWNER_PATTERN = /^[a-f0-9]{16,64}$/;

export interface BridgeImagePayload {
  mimeType: ImageMime;
  base64: string;
  bytes: number;
  /** Host path of a generated image, used to verify links to its saved file. */
  filePath?: string;
}

export interface BridgeAttachmentPayload extends BridgeImagePayload {
  id: string;
  name: string;
  width?: number;
  height?: number;
}

export type BridgeMediaRequest =
  | { id: string; type: "attachment"; sessionId: string; attachmentId: string }
  | {
      id: string;
      type: "entry_media";
      sessionId: string;
      entryId: string;
      textHash: string;
      src: string;
    };

export type BridgeIpcRequest =
  | BridgeMediaRequest
  | {
      id: string;
      type: "entry_file";
      sessionId: string;
      entryId: string;
      textHash: string;
      src: string;
    }
  | {
      // A separate type: an older host would ignore `ref` and return `src`.
      id: string;
      type: "entry_ref";
      sessionId: string;
      entryId: string;
      textHash: string;
      /** A Markdown file the reply links to. */
      src: string;
      /** A relative path inside that file. */
      ref: string;
      /** Only the tokenized HTML preview route may resolve script/assets. */
      htmlAsset?: true;
      image: boolean;
    }
  | { id: string; type: "entry_files"; sessionId: string }
  // Legacy request name kept for already-running TUI/Docker hosts during upgrades.
  | { id: string; type: "entry_artifacts"; sessionId: string }
  | { id: string; type: "subscribe"; afterSeq: number }
  | { id: string; type: "snapshot" }
  | {
      id: string;
      type: "command";
      sessionId: string;
      command:
        | {
            op: "send";
            clientMsgId: string;
            text: string;
            origin: MessageOrigin;
            attachments?: BridgeAttachmentPayload[];
          }
        | { op: "slash"; text: string }
        | { op: "withdraw"; msgId: string }
        | { op: "deliver_now" }
        | { op: "stop" }
        | {
            op: "answer_approval";
            callId: string;
            decision: "allow" | "deny";
            actor: string;
          }
        | {
            op: "answer_question";
            callId: string;
            result: UserInputResult;
            actor: string;
          }
        | {
            op: "get_worktree_changes";
            file?: { snapshot: string; index: number };
          };
    };

export type BridgeIpcMessage =
  | { type: "event"; envelope: SyncEnvelope }
  | {
      type: "reply";
      id: string;
      ok: boolean;
      status: number;
      data?: unknown;
      error?: string;
      resolution?: unknown;
    };

export function encodeBridgeFrame(
  message: BridgeIpcRequest | BridgeIpcMessage,
): string | undefined {
  const frame = `${JSON.stringify(message)}\n`;
  return Buffer.byteLength(frame) <= BRIDGE_MAX_FRAME_BYTES ? frame : undefined;
}

/** Enforce the limit per NDJSON frame, independent of socket chunk boundaries. */
export function readBridgeFrames(
  socket: Socket,
  onFrame: (line: string) => void,
): void {
  socket.setEncoding("utf8");
  let parts: string[] = [];
  let bytes = 0;
  socket.on("data", (chunk: string) => {
    let start = 0;
    while (start < chunk.length && !socket.destroyed) {
      const newline = chunk.indexOf("\n", start);
      const part = chunk.slice(start, newline < 0 ? undefined : newline);
      bytes += Buffer.byteLength(part);
      if (bytes + 1 > BRIDGE_MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      parts.push(part);
      if (newline < 0) break;
      const line = parts.join("").trim();
      parts = [];
      bytes = 0;
      if (line) onFrame(line);
      start = newline + 1;
    }
  });
}

export interface BridgeDirectories {
  root: string;
  sessionsDir: string;
  socketsDir: string;
  dockerWorkspacesDir: string;
  devicesFile: string;
  gatewayFile: string;
}

export interface BridgeGatewayRecord {
  version: number;
  pid: number;
  bindHost: string;
  port: number;
  url: string;
  allowedDirs: string[];
  startedAt: string;
}

export function resolveBridgeRoot(customDir?: string): string {
  return path.resolve(
    customDir ??
      process.env.AXIOM_BRIDGE_DIR ??
      path.join(homedir(), ".axiom", "bridge"),
  );
}

export function ensurePrivateDirectory(
  directory: string,
  uid = process.getuid?.(),
): string {
  if (uid === undefined)
    throw new Error(
      "Axiom Bridge requires a POSIX local Unix socket environment.",
    );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(
      `Bridge directory must be private (0700) and owned by current user: ${directory}`,
    );
  }
  return realpathSync(directory);
}

export function ensureBridgeDirectories(customDir?: string): BridgeDirectories {
  const uid = process.getuid?.();
  if (uid === undefined)
    throw new Error(
      "Axiom Bridge requires a POSIX local Unix socket environment.",
    );
  const root = ensurePrivateDirectory(resolveBridgeRoot(customDir), uid);
  const sessionsDir = ensurePrivateDirectory(path.join(root, "sessions"), uid);
  const dockerWorkspacesDir = ensurePrivateDirectory(
    path.join(root, "docker-workspaces"),
    uid,
  );
  const preferredSockets = path.join(root, "sockets");
  const sampleSocket = path.join(
    preferredSockets,
    `${"0".repeat(32)}.attach.sock`,
  );
  const socketsDir = ensurePrivateDirectory(
    Buffer.byteLength(sampleSocket) <= BRIDGE_MAX_SOCKET_PATH_BYTES
      ? preferredSockets
      : path.join(realpathSync("/tmp"), `axiom-bridge-${uid}`),
    uid,
  );
  return {
    root,
    sessionsDir,
    socketsDir,
    dockerWorkspacesDir,
    devicesFile: path.join(root, "devices.json"),
    gatewayFile: path.join(root, "gateway.json"),
  };
}

export function readGatewayRecord(
  filePath: string,
): BridgeGatewayRecord | undefined {
  const raw = readSafeJson(filePath, 64 * 1024);
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Partial<BridgeGatewayRecord>;
  if (
    rec.version !== BRIDGE_PROTOCOL_VERSION ||
    !Number.isSafeInteger(rec.pid) ||
    (rec.pid ?? 0) <= 0 ||
    typeof rec.bindHost !== "string" ||
    !isAllowedLanBind(rec.bindHost) ||
    !Number.isSafeInteger(rec.port) ||
    (rec.port ?? 0) <= 0 ||
    (rec.port ?? 0) > 65535 ||
    typeof rec.url !== "string" ||
    !Array.isArray(rec.allowedDirs) ||
    !rec.allowedDirs.every((d) => typeof d === "string") ||
    typeof rec.startedAt !== "string"
  ) {
    return undefined;
  }
  return rec as BridgeGatewayRecord;
}

export function rememberDockerWorkspace(
  dirs: Pick<BridgeDirectories, "dockerWorkspacesDir">,
  hostWorkspace: string,
): void {
  if (!path.isAbsolute(hostWorkspace)) return;
  try {
    const canonical = realpathSync.native(hostWorkspace);
    if (!statSync(canonical).isDirectory()) return;
    const alias = dockerWorkspaceAlias(canonical);
    atomicPublishJson(
      path.join(dirs.dockerWorkspacesDir, `${alias}.json`),
      canonical,
    );
  } catch {
    // Best-effort: ignore synthetic or unavailable workspace paths.
  }
}

export function atomicPublishJson(targetFile: string, value: unknown): boolean {
  const staged = `${targetFile}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(staged, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  try {
    linkSync(staged, targetFile);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(staged, { force: true });
  }
}

export function atomicReplaceJson(targetFile: string, value: unknown): void {
  const staged = `${targetFile}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(staged, JSON.stringify(value, null, 2), {
    flag: "wx",
    mode: 0o600,
  });
  try {
    // A missing session record tells the directory watcher to disconnect its host.
    renameSync(staged, targetFile);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

export function readSafeJson(
  filePath: string,
  maxBytes = BRIDGE_MAX_FRAME_BYTES,
): unknown {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (error instanceof SyntaxError || code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Strictly allows loopback and private RFC1918 / link-local IPv4 addresses only.
 * Rejects 0.0.0.0, public IPs, and non-IPv4 strings.
 */
export function isAllowedLanBind(host: string): boolean {
  if (host === "localhost") return true;
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  return false;
}
