import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import {
  BRIDGE_PROTOCOL_VERSION,
  atomicPublishJson,
  atomicReplaceJson,
  encodeBridgeFrame,
  ensureBridgeDirectories,
  readBridgeFrames,
  rememberDockerWorkspace,
  type BridgeIpcMessage,
  type BridgeIpcRequest,
  type BridgeSessionRecord,
} from "../../../bridge/src/protocol.ts";

export interface DockerBridgeRegisterPayload {
  ownerId: string;
  sessionId: string;
  title: string;
  model: string;
  permission: BridgeSessionRecord["permission"];
  tuiAttached: boolean;
  headless: boolean;
}

/**
 * Runs on the Mac host inside `docker_launcher.ts`.
 * Exposes a host-side Unix Socket in `~/.axiom/bridge/` for a containerized Axiom session
 * and relays NDJSON IPC frames over the authenticated Docker FrameChannel.
 */
export class DockerBridgeProxy {
  readonly ownerId: string;
  readonly socketPath: string;
  readonly sessionRecordPath: string;
  readonly attachSocketPath?: string;
  private readonly payload: DockerBridgeRegisterPayload;
  private readonly hostWorkspace: string;
  private readonly startedAt: string;
  private tuiAttached: boolean;
  private readonly server: Server;
  private readonly clients = new Map<string, Socket>();
  private readonly forwardRequest: (
    clientId: string,
    req: BridgeIpcRequest,
  ) => void;
  private readonly onClientClose?: (clientId: string) => void;
  private registered = false;
  private closed = false;

  private constructor(
    payload: DockerBridgeRegisterPayload,
    hostWorkspace: string,
    socketPath: string,
    sessionRecordPath: string,
    forwardRequest: (clientId: string, req: BridgeIpcRequest) => void,
    attachSocketPath?: string,
    onClientClose?: (clientId: string) => void,
  ) {
    this.ownerId = payload.ownerId;
    this.payload = payload;
    this.hostWorkspace = hostWorkspace;
    this.startedAt = new Date().toISOString();
    this.tuiAttached = payload.tuiAttached;
    this.socketPath = socketPath;
    this.sessionRecordPath = sessionRecordPath;
    this.attachSocketPath = attachSocketPath;
    this.forwardRequest = forwardRequest;
    this.onClientClose = onClientClose;
    this.server = createServer((socket) => this.handleClient(socket));
  }

  private buildRecord(): BridgeSessionRecord {
    return {
      version: BRIDGE_PROTOCOL_VERSION,
      ownerId: this.payload.ownerId,
      sessionId: this.payload.sessionId,
      title: this.payload.title,
      workspace: this.hostWorkspace,
      runtime: "docker",
      model: this.payload.model,
      permission: this.payload.permission,
      tuiAttached: this.tuiAttached,
      headless: this.payload.headless,
      pid: process.pid,
      socketPath: this.socketPath,
      ...(this.attachSocketPath
        ? { attachSocketPath: this.attachSocketPath }
        : {}),
      startedAt: this.startedAt,
    };
  }

  static async open(
    payload: DockerBridgeRegisterPayload,
    hostWorkspace: string,
    forwardRequest: (clientId: string, req: BridgeIpcRequest) => void,
    bridgeDir?: string,
    attachSocketPath?: string,
    onClientClose?: (clientId: string) => void,
  ): Promise<DockerBridgeProxy> {
    const dirs = ensureBridgeDirectories(bridgeDir);
    const socketPath = path.join(dirs.socketsDir, `${payload.ownerId}.sock`);
    const sessionRecordPath = path.join(
      dirs.sessionsDir,
      `${payload.ownerId}.json`,
    );
    const proxy = new DockerBridgeProxy(
      payload,
      hostWorkspace,
      socketPath,
      sessionRecordPath,
      forwardRequest,
      attachSocketPath,
      onClientClose,
    );

    try {
      await new Promise<void>((resolve, reject) => {
        proxy.server.once("error", reject);
        proxy.server.listen(socketPath, () => {
          proxy.server.off("error", reject);
          resolve();
        });
      });
      if (!atomicPublishJson(sessionRecordPath, proxy.buildRecord())) {
        throw new Error(
          `Docker Bridge proxy owner collision: ${payload.ownerId}`,
        );
      }
      proxy.registered = true;
      rememberDockerWorkspace(dirs, hostWorkspace);
      return proxy;
    } catch (error) {
      proxy.close();
      throw error;
    }
  }

  setTuiAttached(attached: boolean): void {
    if (this.closed || !this.registered || this.tuiAttached === attached)
      return;
    this.tuiAttached = attached;
    try {
      atomicReplaceJson(this.sessionRecordPath, this.buildRecord());
    } catch {
      /* Best-effort session record update. */
    }
  }

  updateSession(update: {
    sessionId?: string;
    title?: string;
    model?: string;
    permission?: BridgeSessionRecord["permission"];
  }): void {
    if (this.closed) return;
    let changed = false;
    if (
      update.sessionId !== undefined &&
      update.sessionId !== this.payload.sessionId
    ) {
      this.payload.sessionId = update.sessionId;
      changed = true;
    }
    if (update.title !== undefined && update.title !== this.payload.title) {
      this.payload.title = update.title;
      changed = true;
    }
    if (update.model !== undefined && update.model !== this.payload.model) {
      this.payload.model = update.model;
      changed = true;
    }
    // The host services validate the permission before publishing it for new clients.
    if (
      update.permission !== undefined &&
      update.permission !== this.payload.permission
    ) {
      this.payload.permission = update.permission;
      changed = true;
    }
    if (!changed || !this.registered) return;
    try {
      atomicReplaceJson(this.sessionRecordPath, this.buildRecord());
    } catch {
      /* Best-effort session record update. */
    }
  }

  private handleClient(socket: Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    const clientId = randomBytes(6).toString("hex");
    this.clients.set(clientId, socket);
    readBridgeFrames(socket, (line) => {
      try {
        const req = JSON.parse(line) as BridgeIpcRequest;
        this.forwardRequest(clientId, req);
      } catch {
        // Ignore malformed client frames.
      }
    });
    const dropClient = () => {
      if (!this.clients.delete(clientId)) return;
      this.onClientClose?.(clientId);
    };
    socket.on("close", dropClient);
    socket.on("error", dropClient);
  }

  deliverFromGuest(message: BridgeIpcMessage, clientId?: string): void {
    if (this.closed) return;
    if (message.type === "reply") {
      const sock = clientId ? this.clients.get(clientId) : undefined;
      if (!sock || sock.destroyed) return;
      const frame = encodeBridgeFrame(message);
      if (frame) sock.write(frame);
      else sock.destroy();
      return;
    }
    const frame = encodeBridgeFrame(message);
    if (!frame) return;
    for (const sock of this.clients.values()) {
      if (!sock.destroyed) sock.write(frame);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.registered) rmSync(this.sessionRecordPath, { force: true });
      rmSync(this.socketPath, { force: true });
    } finally {
      for (const sock of this.clients.values()) sock.destroy();
      this.clients.clear();
      this.server.close();
    }
  }
}
