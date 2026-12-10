import { randomBytes } from "node:crypto";
import {
  readdirSync,
  realpathSync,
  statSync,
  rmSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { UserInputResult } from "@axiom/core";
import { resolveSessionsDir, saveUserPreferences } from "@axiom/harness";
import { bridgeDefaults, sessionDefaults } from "@axiom/settings";
import {
  BRIDGE_OWNER_PATTERN,
  encodeBridgeFrame,
  ensureBridgeDirectories,
  readBridgeFrames,
  rememberDockerWorkspace,
  type BridgeAttachmentMeta,
  type BridgeAttachmentPayload,
  type BridgeDirectories,
  type BridgeIpcMessage,
  type BridgeIpcRequest,
  type BridgeRuntime,
  type BridgeSessionFilesPayload,
  type BridgeSessionRecord,
  type BridgeSessionSummary,
  type BridgeSnapshot,
  type SyncEnvelope,
} from "./protocol.ts";
import {
  isCanonicalWorkspaceAllowed,
  isWorkspaceAllowed,
  listSavedSessions,
  resolveDockerHostDirectories,
  resolveDockerHostWorkspace,
  savedSessionDirectories,
  type HubWorkspaceScope,
} from "./hub_workspaces.ts";
import {
  applyEnvelopeToCache,
  compareSessionSummaries,
  latestMessageAt,
  listWorkspaceDirectoriesInScope,
  liveSnapshot,
  parseSessionRecord,
  readOfflineSnapshot,
  realpathNative,
  spawnHeadlessHostProcess,
  summarizeLiveSession,
  summarizeSavedSession,
  validateDocketEvent,
  type BridgeHubOptions,
  type HostConnection,
  type SavedSession,
  type SessionListener,
  type SpawnWaiter,
  type StoredAttachment,
} from "./hub_helpers.ts";
import { HubMediaStore } from "./hub_media.ts";

export {
  startupDiagnostic,
  type BridgeHubOptions,
  type StoredAttachment,
} from "./hub_helpers.ts";

export class BridgeHub {
  readonly dirs: BridgeDirectories;
  readonly allowedDirs: string[];
  private readonly sessionsDir?: string;
  private readonly cliEntryPath: string;
  private readonly spawnIdleMs: number;
  private readonly dockerPortArgs: string[];
  private readonly extensionArgs: string[];
  private readonly imageModel?: string;
  private readonly hosts = new Map<string, HostConnection>(); // ownerId -> ready conn
  private readonly pendingHosts = new Map<string, HostConnection>(); // ownerId -> connecting conn
  private readonly sessionToOwner = new Map<string, string>(); // sessionId -> ownerId
  private readonly listeners = new Map<string, Set<SessionListener>>();
  private readonly directoryListeners = new Set<
    (sessions: BridgeSessionSummary[]) => void
  >();
  private directoryVersion?: string;
  private readonly media: HubMediaStore;
  private readonly spawnedWaiters = new Map<number, SpawnWaiter>();
  private readonly resumingHosts = new Map<string, Promise<HostConnection>>();
  private watcher: FSWatcher | null = null;
  private scanTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: BridgeHubOptions = {}) {
    if (
      options.portForwardLanAddress !== undefined &&
      !options.allowPortForward
    )
      throw new Error(
        "--port-forward-lan-address requires --allow-port-forward.",
      );
    this.dockerPortArgs = [
      ...(options.allowPortForward ? ["--allow-port-forward"] : []),
      ...(options.portForwardLanAddress !== undefined
        ? [`--port-forward-lan-address=${options.portForwardLanAddress}`]
        : []),
    ];
    this.extensionArgs = (options.extensions ?? []).map(
      (id) => `--extension=${id}`,
    );
    this.imageModel = options.imageModel;
    this.dirs = ensureBridgeDirectories(options.bridgeDir);
    this.sessionsDir = options.sessionsDir
      ? resolveSessionsDir(options.sessionsDir)
      : options.sessionsDir;
    const rawAllowed = options.allowedDirs?.length
      ? options.allowedDirs
      : [process.cwd()];
    this.allowedDirs = rawAllowed.map((dir) => {
      const resolved = path.resolve(dir);
      try {
        return realpathSync.native(resolved);
      } catch {
        return resolved;
      }
    });
    const currentFile = fileURLToPath(import.meta.url);
    this.cliEntryPath =
      options.cliEntryPath ??
      path.resolve(path.dirname(currentFile), "../../tui/src/cli.ts");
    this.spawnIdleMs =
      options.spawnIdleMs ?? bridgeDefaults.headless.idleTimeoutMs;
    this.media = new HubMediaStore({
      isClosed: () => this.closed,
      scanSessions: () => {
        if (!this.closed) this.scanSessions();
      },
      waitForLiveHost: (sessionId) => this.waitForLiveHost(sessionId),
      getLiveHost: (sessionId) => this.getLiveHost(sessionId),
      sendRpc: (conn, req, timeoutMs) => this.sendRpc(conn, req, timeoutMs),
      savedSessionDirectories: () => this.savedSessionDirectories(),
      resolveDockerHostWorkspace: (guestDir) =>
        this.resolveDockerHostWorkspace(guestDir),
      isWorkspaceAllowed: (dir) => this.isWorkspaceAllowed(dir),
    });
  }

  start(): void {
    this.scanSessions();
    try {
      this.watcher = watch(this.dirs.sessionsDir, () => {
        if (!this.closed) this.scanSessions();
      });
      this.watcher.on("error", () => {});
    } catch {
      // Fallback to periodic scan.
    }
    this.scanTimer = setInterval(() => {
      if (this.closed) return;
      this.scanSessions();
      if (this.directoryListeners.size || this.listeners.size)
        this.refreshSavedDirectory();
    }, bridgeDefaults.ipc.scanIntervalMs);
    this.scanTimer.unref();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.watcher?.close();
    this.watcher = null;
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.scanTimer = null;
    for (const waiter of this.spawnedWaiters.values()) {
      waiter.cancel(new Error("Bridge hub closed."));
    }
    for (const conn of [
      ...this.hosts.values(),
      ...this.pendingHosts.values(),
    ]) {
      conn.closed = true;
      conn.resolveReady(undefined);
      for (const rpc of conn.pending.values()) {
        clearTimeout(rpc.timer);
        rpc.reject(new Error("Bridge hub closed."));
      }
      conn.pending.clear();
      conn.socket.destroy();
    }
    this.hosts.clear();
    this.pendingHosts.clear();
    this.sessionToOwner.clear();
    this.listeners.clear();
    this.directoryListeners.clear();
    this.media.clear();
  }

  subscribe(sessionId: string, listener: SessionListener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.listeners.delete(sessionId);
    };
  }

  subscribeDirectory(
    listener: (sessions: BridgeSessionSummary[]) => void,
  ): () => void {
    this.directoryListeners.add(listener);
    return () => {
      this.directoryListeners.delete(listener);
    };
  }

  async whenPendingHostsSettled(timeoutMs = 250): Promise<void> {
    if (!this.pendingHosts.size) return;
    const pending = Promise.all(
      [...this.pendingHosts.values()].map((conn) => conn.readyPromise),
    ).then(() => {});
    if (timeoutMs <= 0) return pending;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref();
      void pending.finally(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  scanSessions(): void {
    let files: string[] = [];
    try {
      files = readdirSync(this.dirs.sessionsDir);
    } catch {
      return;
    }
    const seenOwners = new Set<string>();
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const ownerId = file.slice(0, -5);
      if (!BRIDGE_OWNER_PATTERN.test(ownerId)) continue;
      seenOwners.add(ownerId);
      if (this.hosts.has(ownerId) || this.pendingHosts.has(ownerId)) continue;
      const record = parseSessionRecord(path.join(this.dirs.sessionsDir, file));
      if (!record || record.ownerId !== ownerId) continue;
      this.connectHost(record);
    }
    for (const map of [this.hosts, this.pendingHosts]) {
      for (const [ownerId, conn] of map) {
        if (!seenOwners.has(ownerId)) conn.socket.destroy();
      }
    }
  }

  private connectHost(record: BridgeSessionRecord): void {
    const socket = createConnection({ path: record.socketPath });
    let resolveReady!: (conn: HostConnection | undefined) => void;
    const readyPromise = new Promise<HostConnection | undefined>((resolve) => {
      resolveReady = resolve;
    });
    const conn: HostConnection = {
      record,
      socket,
      pending: new Map(),
      snapshot: null,
      ready: false,
      readyPromise,
      resolveReady,
      closed: false,
    };
    this.pendingHosts.set(record.ownerId, conn);

    socket.on("connect", () => {
      void this.bootstrapHost(conn);
    });
    readBridgeFrames(socket, (line) => this.handleHostLine(conn, line));
    socket.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
        rmSync(path.join(this.dirs.sessionsDir, `${record.ownerId}.json`), {
          force: true,
        });
        rmSync(record.socketPath, { force: true });
      }
    });
    socket.on("close", () => {
      conn.closed = true;
      conn.resolveReady(undefined);
      for (const rpc of conn.pending.values()) {
        clearTimeout(rpc.timer);
        rpc.reject(new Error("CLI host disconnected."));
      }
      conn.pending.clear();
      if (this.pendingHosts.get(record.ownerId) === conn) {
        this.pendingHosts.delete(record.ownerId);
      }
      let wasLive = false;
      if (this.hosts.get(record.ownerId) === conn) {
        wasLive = true;
        this.hosts.delete(record.ownerId);
        this.releaseSession(conn.record.sessionId, record.ownerId);
      }
      if (wasLive) this.broadcastSessions();
    });
  }

  private async bootstrapHost(conn: HostConnection): Promise<void> {
    const waiter = this.spawnedWaiters.get(conn.record.pid);
    if (waiter) waiter.connection = conn;
    try {
      const snapReply = await this.sendRpc(conn, {
        id: randomBytes(8).toString("hex"),
        type: "snapshot",
      });
      if (
        snapReply.ok &&
        snapReply.data &&
        typeof snapReply.data === "object"
      ) {
        const snapshot = snapReply.data as BridgeSnapshot;
        if (
          waiter?.sessionId !== undefined &&
          waiter.sessionId !== snapshot.sessionId
        ) {
          waiter.cancel(
            new Error(
              "Headless Axiom CLI registered a different session than requested.",
            ),
          );
          conn.resolveReady(undefined);
          conn.socket.destroy();
          return;
        }
        this.acceptSnapshot(conn, snapshot);
      }
      const subscription = await this.sendRpc(conn, {
        id: randomBytes(8).toString("hex"),
        type: "subscribe",
        afterSeq: conn.snapshot?.seq ?? 0,
      });
      if (
        !conn.snapshot ||
        !subscription.ok ||
        conn.closed ||
        conn.socket.destroyed
      ) {
        waiter?.cancel(
          new Error(
            "Headless Axiom CLI failed to complete the Bridge startup handshake.",
          ),
        );
        conn.resolveReady(undefined);
        conn.socket.destroy();
        return;
      }
      if (this.pendingHosts.get(conn.record.ownerId) === conn) {
        this.pendingHosts.delete(conn.record.ownerId);
      }
      conn.ready = true;
      this.hosts.set(conn.record.ownerId, conn);
      this.sessionToOwner.set(conn.record.sessionId, conn.record.ownerId);
      conn.resolveReady(conn);
      waiter?.resolve(conn);
      for (const [otherPid, otherWaiter] of this.spawnedWaiters) {
        if (
          otherPid !== conn.record.pid &&
          otherWaiter.sessionId === conn.record.sessionId
        ) {
          otherWaiter.adopt?.(conn);
        }
      }
      this.broadcastSessions();
    } catch {
      waiter?.cancel(
        new Error(
          "Headless Axiom CLI disconnected during the Bridge startup handshake.",
        ),
      );
      conn.resolveReady(undefined);
      conn.socket.destroy();
    }
  }

  private handleHostLine(conn: HostConnection, line: string): void {
    let msg: BridgeIpcMessage;
    try {
      msg = JSON.parse(line) as BridgeIpcMessage;
    } catch {
      return;
    }
    if (msg.type === "reply") {
      const rpc = conn.pending.get(msg.id);
      if (!rpc) return;
      conn.pending.delete(msg.id);
      clearTimeout(rpc.timer);
      rpc.resolve(msg);
      return;
    }
    if (msg.type === "event") {
      const envelope = validateDocketEvent(msg.envelope);
      if (
        envelope.type === "resync_required" &&
        envelope.reason === "session_rebound" &&
        envelope.sessionId !== conn.record.sessionId
      ) {
        conn.reboundSequence = envelope.seq;
        const previousId = conn.record.sessionId;
        const servedPrevious = this.reachesViewers(conn, previousId);
        if (envelope.sessionId) this.bindSession(conn, envelope.sessionId);
        conn.snapshot = null;
        conn.lastMessageAt = undefined;
        if (servedPrevious) this.emitSessionEnvelope(previousId, envelope);
        if (previousId !== conn.record.sessionId)
          this.emitSessionEnvelope(conn.record.sessionId, envelope);
        void this.refreshHostSnapshot(conn).then(
          () => this.broadcastSessions(),
          () => conn.socket.destroy(),
        );
        return;
      }
      applyEnvelopeToCache(conn, envelope);
      // Keep the cache current so this host can take over the session later,
      // but only the bound host's events reach the session's viewers.
      if (!this.reachesViewers(conn, conn.record.sessionId)) return;
      this.emitSessionEnvelope(conn.record.sessionId, envelope);
      if (
        envelope.type === "run" ||
        envelope.type === "session_settings" ||
        envelope.type === "interaction" ||
        envelope.type === "entry" ||
        envelope.type === "tui_attached" ||
        envelope.type === "docket" ||
        envelope.type === "coordination"
      ) {
        this.broadcastSessions();
      }
    }
  }

  private bindSession(conn: HostConnection, sessionId: string): void {
    const { ownerId, sessionId: previousId } = conn.record;
    if (previousId === sessionId) return;
    conn.record.sessionId = sessionId;
    if (!conn.ready) return;
    this.releaseSession(previousId, ownerId);
    this.sessionToOwner.set(sessionId, ownerId);
  }

  /**
   * Unbinds a session from a host that left it. Another live host that still
   * serves the session (for example a second terminal on it) takes over, so
   * the session stays live.
   */
  private releaseSession(sessionId: string, ownerId: string): void {
    if (this.sessionToOwner.get(sessionId) !== ownerId) return;
    this.sessionToOwner.delete(sessionId);
    for (const other of this.hosts.values()) {
      if (
        other.record.ownerId !== ownerId &&
        other.record.sessionId === sessionId &&
        !other.closed &&
        !other.socket.destroyed
      )
        this.sessionToOwner.set(sessionId, other.record.ownerId);
    }
  }

  /** False while another live host is bound to the session. */
  private reachesViewers(conn: HostConnection, sessionId: string): boolean {
    const bound = this.getLiveHost(sessionId);
    return !bound || bound === conn;
  }

  private acceptSnapshot(
    conn: HostConnection,
    snapshot: BridgeSnapshot & { entryFilesRpc?: boolean },
  ): boolean {
    if (
      conn.closed ||
      snapshot.seq < (conn.reboundSequence ?? 0) ||
      snapshot.seq < (conn.snapshot?.seq ?? 0)
    )
      return false;
    conn.reboundSequence = undefined;
    if (snapshot.entryFilesRpc === true) conn.supportsEntryFiles = true;
    this.bindSession(conn, snapshot.sessionId);
    conn.record.title = snapshot.title;
    conn.record.model = snapshot.model;
    conn.record.permission = snapshot.permission;
    conn.record.tuiAttached = snapshot.tuiAttached;
    conn.snapshot = liveSnapshot(conn.record, snapshot, (guestDir) =>
      this.resolveDockerHostWorkspace(guestDir),
    );
    conn.lastMessageAt = snapshot.entries.reduce<string | undefined>(
      latestMessageAt,
      undefined,
    );
    return true;
  }

  private async refreshHostSnapshot(conn: HostConnection): Promise<void> {
    const reply = await this.sendRpc(conn, {
      id: randomBytes(8).toString("hex"),
      type: "snapshot",
    });
    if (reply.ok && reply.data)
      this.acceptSnapshot(conn, reply.data as BridgeSnapshot);
  }

  private emitSessionEnvelope(sessionId: string, envelope: SyncEnvelope): void {
    const set = this.listeners.get(sessionId);
    if (set) {
      for (const fn of set) fn({ kind: "envelope", envelope });
    }
  }

  private refreshSavedDirectory(): void {
    const version = this.savedSessionDirectories().map(([dir]) => {
      try {
        return readdirSync(dir)
          .filter((name) => name.endsWith(sessionDefaults.fileExt))
          .sort()
          .map((name) => {
            const info = statSync(path.join(dir, name), {
              throwIfNoEntry: false,
            });
            return [name, info?.mtimeMs, info?.ctimeMs, info?.size];
          });
      } catch {
        return [];
      }
    });
    const next = JSON.stringify(version);
    if (next === this.directoryVersion) return;
    this.directoryVersion = next;
    this.broadcastSessions();
  }

  private broadcastSessions(): void {
    if (!this.listeners.size && !this.directoryListeners.size) return;
    const sessions = this.listSessions();
    for (const listener of this.directoryListeners) listener(sessions);
    for (const set of this.listeners.values()) {
      for (const fn of set) fn({ kind: "sessions", sessions });
    }
  }

  private sendRpc(
    conn: HostConnection,
    req: BridgeIpcRequest,
    timeoutMs: number = bridgeDefaults.ipc.rpcTimeoutMs,
  ): Promise<Extract<BridgeIpcMessage, { type: "reply" }>> {
    if (conn.closed) return Promise.reject(new Error("CLI host is closed."));
    const frame = encodeBridgeFrame(req);
    if (!frame)
      return Promise.resolve({
        type: "reply",
        id: req.id,
        ok: false,
        status: 413,
        error: "Bridge request is too large.",
      });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(req.id);
        reject(new Error(`Bridge IPC timeout for ${req.type}`));
      }, timeoutMs);
      conn.pending.set(req.id, { resolve, reject, timer });
      conn.socket.write(frame, (err) => {
        if (err) {
          conn.pending.delete(req.id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  private workspaceScope(): HubWorkspaceScope {
    return {
      allowedDirs: this.allowedDirs,
      dirs: this.dirs,
      sessionsDir: this.sessionsDir,
    };
  }

  private isWorkspaceAllowed(dir: string): boolean {
    return isWorkspaceAllowed(this.allowedDirs, dir);
  }

  private isCanonicalWorkspaceAllowed(dir: string): boolean {
    return isCanonicalWorkspaceAllowed(this.allowedDirs, dir);
  }

  private resolveDockerHostWorkspace(guestDir: string): string | undefined {
    return resolveDockerHostWorkspace(this.workspaceScope(), guestDir);
  }

  private resolveDockerHostDirectories(
    connectedDirs: readonly string[],
    primaryHostWorkspace: string,
  ): string[] {
    return resolveDockerHostDirectories(
      this.workspaceScope(),
      connectedDirs,
      primaryHostWorkspace,
    );
  }

  private savedSessionDirectories(): Array<[string, BridgeRuntime]> {
    return savedSessionDirectories(this.sessionsDir);
  }

  private listSavedSessions(): SavedSession[] {
    return listSavedSessions(this.workspaceScope());
  }

  listSessions(): BridgeSessionSummary[] {
    const map = new Map<string, BridgeSessionSummary>();
    const resolveGuestDir = (guestDir: string) =>
      this.resolveDockerHostWorkspace(guestDir);
    for (const saved of this.listSavedSessions()) {
      map.set(saved.summary.id, summarizeSavedSession(saved, resolveGuestDir));
    }
    // Live hosts replace their saved summaries. When several hosts claim one
    // session, list the bound host: it answers snapshots, events and commands,
    // and the WebUI reloads whenever the list names a different host.
    for (const conn of this.hosts.values()) {
      if (this.getLiveHost(conn.record.sessionId) !== conn) continue;
      map.set(
        conn.record.sessionId,
        summarizeLiveSession(
          conn,
          map.get(conn.record.sessionId)?.updatedAt,
          resolveGuestDir,
        ),
      );
    }
    return [...map.values()].sort(compareSessionSummaries);
  }

  async getSnapshot(sessionId: string): Promise<BridgeSnapshot | null> {
    if (!this.closed && !this.getLiveHost(sessionId)) this.scanSessions();
    const conn = await this.waitForLiveHost(sessionId);
    if (conn) {
      const reply = await this.sendRpc(conn, {
        id: randomBytes(8).toString("hex"),
        type: "snapshot",
      });
      if (reply.ok && reply.data) {
        const previousId = conn.record.sessionId;
        this.acceptSnapshot(conn, reply.data as BridgeSnapshot);
        if (previousId !== conn.record.sessionId) this.broadcastSessions();
        if (conn.snapshot?.sessionId === sessionId) return conn.snapshot;
      }
    }
    return this.readOfflineSnapshot(sessionId);
  }

  private readOfflineSnapshot(
    sessionId: string,
    match = this.listSavedSessions().find((s) => s.summary.id === sessionId),
  ): BridgeSnapshot | null {
    return readOfflineSnapshot(match, (guestDir) =>
      this.resolveDockerHostWorkspace(guestDir),
    );
  }

  async listWorkspaceDirectories(dir: string): Promise<{
    path: string;
    directories: Array<{ name: string; path: string }>;
  } | null> {
    return listWorkspaceDirectoriesInScope(dir, (canonicalDir) =>
      this.isCanonicalWorkspaceAllowed(canonicalDir),
    );
  }

  async createSession(
    workspace?: string,
    runtime: BridgeRuntime = "local",
    options?: { worktree?: boolean },
  ): Promise<BridgeSnapshot> {
    const targetDir = await realpathNative(workspace || this.allowedDirs[0]!);
    if (!this.isCanonicalWorkspaceAllowed(targetDir)) {
      throw new Error(`Workspace is not in --allow-dir list: ${targetDir}`);
    }
    if (runtime === "docker") {
      // Keep the reverse mount lookup on the host, outside shared Docker session storage.
      rememberDockerWorkspace(this.dirs, targetDir);
    }
    const extra = [
      ...(runtime === "docker" ? ["--docker"] : []),
      "--connect",
      targetDir,
      ...(options?.worktree ? ["--worktree"] : []),
    ];
    const conn = await this.spawnHeadlessHost(extra, runtime);
    return conn.snapshot!;
  }

  async ensureLiveHost(sessionId: string): Promise<HostConnection> {
    const pending = this.resumingHosts.get(sessionId);
    if (pending) return pending;
    const existing = this.getLiveHost(sessionId);
    if (existing) return existing;
    this.scanSessions();
    const connecting = await this.waitForLiveHost(sessionId);
    if (connecting) return connecting;

    const match = this.listSavedSessions().find(
      (s) => s.summary.id === sessionId,
    );
    if (!match) throw new Error(`Session not found: ${sessionId}`);
    const { summary: saved, hostWorkspace, runtime } = match;
    const dockerConnectArgs =
      runtime === "docker"
        ? [
            "--docker",
            ...this.resolveDockerHostDirectories(
              saved.connectedDirs,
              hostWorkspace,
            ).flatMap((dir) => ["--connect", dir]),
          ]
        : [];
    const args = [
      ...dockerConnectArgs,
      "--permission",
      saved.permission,
      "--resume",
      saved.filePath,
    ];
    const startup = this.spawnHeadlessHost(args, runtime, sessionId)
      .catch(async (error) => {
        // A TUI or Docker host may have opened the session journal first and finished
        // registering with Bridge while our headless spawn hit SESSION_LOCKED.
        if (
          error instanceof Error &&
          error.message.includes("already open for writing")
        ) {
          this.scanSessions();
          const live = await this.waitForLiveHost(sessionId);
          if (live) return live;
        }
        throw error;
      })
      .finally(() => {
        this.resumingHosts.delete(sessionId);
      });
    this.resumingHosts.set(sessionId, startup);
    return startup;
  }

  private spawnHeadlessHost(
    extraArgs: string[],
    runtime: SavedSession["runtime"],
    sessionId?: string,
  ): Promise<HostConnection> {
    return spawnHeadlessHostProcess({
      closed: this.closed,
      cliEntryPath: this.cliEntryPath,
      spawnIdleMs: this.spawnIdleMs,
      sessionsDir: this.sessionsDir,
      dockerPortArgs: this.dockerPortArgs,
      extensionArgs: this.extensionArgs,
      imageModel: this.imageModel,
      cwd: this.allowedDirs[0]!,
      bridgeRoot: this.dirs.root,
      spawnedWaiters: this.spawnedWaiters,
      extraArgs,
      runtime,
      sessionId,
    });
  }

  async sendCommand(
    sessionId: string,
    command: Extract<BridgeIpcRequest, { type: "command" }>["command"],
  ): Promise<Extract<BridgeIpcMessage, { type: "reply" }>> {
    // Reading the saved decision graph should never start a session runtime.
    if (command.op === "slash" && /^\/sketch\s+graph$/.test(command.text)) {
      const snapshot = await this.getSnapshot(sessionId);
      if (snapshot) {
        const revision = snapshot.sketch?.graph.revision ?? 0;
        return {
          type: "reply",
          id: "",
          ok: true,
          status: 200,
          data: {
            output: revision
              ? `Sketch decision graph · revision ${revision}`
              : "No Sketch graph yet.",
            sketch: snapshot.sketch,
          },
        };
      }
      return {
        type: "reply",
        id: "",
        ok: false,
        status: 404,
        error: "Session not found.",
      };
    }
    const conn =
      command.op === "send" || command.op === "slash"
        ? await this.ensureLiveHost(sessionId)
        : await this.waitForLiveHost(sessionId);
    if (!conn) {
      return {
        type: "reply",
        id: "",
        ok: false,
        status: 503,
        error: "Session is offline.",
      };
    }
    if (this.getLiveHost(sessionId) !== conn) {
      return {
        type: "reply",
        id: "",
        ok: false,
        status: 409,
        error: "The host is no longer bound to the requested session.",
      };
    }
    const reply = await this.sendRpc(conn, {
      id: randomBytes(8).toString("hex"),
      type: "command",
      sessionId,
      command,
    });
    if (reply.ok && command.op === "slash") {
      const match = /^\/models\s+(\S+)$/.exec(command.text.trim());
      if (match?.[1]) {
        saveUserPreferences({ lastModelId: match[1] }, this.sessionsDir);
      }
    }
    return reply;
  }

  private getLiveHost(sessionId: string): HostConnection | undefined {
    const ownerId = this.sessionToOwner.get(sessionId);
    const conn = ownerId ? this.hosts.get(ownerId) : undefined;
    return conn && !conn.closed && !conn.socket.destroyed ? conn : undefined;
  }

  private async waitForLiveHost(
    sessionId: string,
  ): Promise<HostConnection | undefined> {
    const live = this.getLiveHost(sessionId);
    if (live) return live;
    const pending = [...this.pendingHosts.values()].filter(
      (conn) => !conn.closed && conn.record.sessionId === sessionId,
    );
    if (!pending.length) return undefined;
    const settled = await Promise.all(pending.map((conn) => conn.readyPromise));
    return (
      this.getLiveHost(sessionId) ??
      settled.find(
        (conn): conn is HostConnection =>
          conn !== undefined &&
          !conn.closed &&
          conn.record.sessionId === sessionId,
      )
    );
  }

  async replayEvents(
    sessionId: string,
    cursor: string | undefined,
  ): Promise<{ envelopes: SyncEnvelope[]; resync: boolean }> {
    const conn = await this.waitForLiveHost(sessionId);
    if (!conn) return { envelopes: [], resync: false };
    if (!cursor) return { envelopes: [], resync: false };
    const [cursorOwner, rawSeq] = cursor.split(":");
    const afterSeq = Number(rawSeq);
    if (
      cursorOwner !== conn.record.ownerId ||
      !Number.isSafeInteger(afterSeq) ||
      afterSeq < 0
    ) {
      return { envelopes: [], resync: true };
    }
    const reply = await this.sendRpc(conn, {
      id: randomBytes(8).toString("hex"),
      type: "subscribe",
      afterSeq,
    });
    if (
      !reply.ok ||
      this.getLiveHost(sessionId) !== conn ||
      conn.reboundSequence !== undefined
    )
      return { envelopes: [], resync: true };
    const data = reply.data as
      { envelopes?: SyncEnvelope[]; resyncRequired?: boolean } | undefined;
    return {
      envelopes: data?.envelopes?.map(validateDocketEvent) ?? [],
      resync: Boolean(data?.resyncRequired),
    };
  }

  storeAttachment(
    sessionId: string,
    name: string,
    mimeType: string,
    buffer: Buffer,
    width?: number,
    height?: number,
  ): BridgeAttachmentMeta {
    return this.media.storeAttachment(
      sessionId,
      name,
      mimeType,
      buffer,
      width,
      height,
    );
  }

  getAttachment(
    sessionId: string,
    attachmentId: string,
  ): StoredAttachment | undefined {
    return this.media.getAttachment(sessionId, attachmentId);
  }

  async readAttachment(
    sessionId: string,
    attachmentId: string,
  ): Promise<Pick<StoredAttachment, "mimeType" | "buffer"> | undefined> {
    return this.media.readAttachment(sessionId, attachmentId);
  }

  async readEntryMedia(
    sessionId: string,
    entryId: string,
    src: string,
    ref?: string,
  ): Promise<Pick<StoredAttachment, "mimeType" | "buffer"> | undefined> {
    return this.media.readEntryMedia(sessionId, entryId, src, ref);
  }

  async readEntryFile(
    sessionId: string,
    entryId: string,
    src: string,
    ref?: string,
    htmlAsset = false,
  ): Promise<
    | {
        name: string;
        download: boolean;
        buffer: Buffer;
      }
    | undefined
  > {
    return this.media.readEntryFile(sessionId, entryId, src, ref, htmlAsset);
  }

  /** The files the session's replies link to, for the WebUI Files panel. */
  async listFiles(
    sessionId: string,
  ): Promise<BridgeSessionFilesPayload | undefined> {
    return this.media.listFiles(sessionId);
  }

  resolveAttachmentPayloads(
    sessionId: string,
    ids: readonly string[],
  ): BridgeAttachmentPayload[] {
    return this.media.resolveAttachmentPayloads(sessionId, ids);
  }

  async submitInteraction(
    sessionId: string,
    callId: string,
    payload:
      | { kind: "approval"; decision: "allow" | "deny"; actor: string }
      | { kind: "question"; result: UserInputResult; actor: string },
  ): Promise<Extract<BridgeIpcMessage, { type: "reply" }>> {
    if (payload.kind === "approval") {
      return this.sendCommand(sessionId, {
        op: "answer_approval",
        callId,
        decision: payload.decision,
        actor: payload.actor,
      });
    }
    return this.sendCommand(sessionId, {
      op: "answer_question",
      callId,
      result: payload.result,
      actor: payload.actor,
    });
  }
}
