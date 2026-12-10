import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import type {
  ModelResponse,
  PermissionMode,
  ServiceTier,
  ToolApprovalRequest,
  UserInputQuestion,
  UserInputResult,
} from "@axiom/core";
import {
  ResponseReasoning,
  type Agent,
  type AgentEvent,
  type WorktreeChanges,
  type SessionStore,
  type TaskGraphSnapshot,
} from "@axiom/harness";
import { bridgeDefaults } from "@axiom/settings";
import {
  BRIDGE_RING_LIMIT,
  atomicPublishJson,
  atomicReplaceJson,
  encodeBridgeFrame,
  ensureBridgeDirectories,
  type BridgeAttachmentMeta,
  type BridgeEntry,
  type BridgeInteraction,
  type BridgeIpcMessage,
  type BridgeIpcRequest,
  type BridgePlanSnapshot,
  type BridgeQueuedMessage,
  type BridgeRunFailure,
  type BridgeSessionRecord,
  type BridgeSnapshot,
  type BridgeTaskGraphSnapshot,
  type BridgeTelemetry,
  type MessageOrigin,
  type SyncEnvelope,
  type SyncEnvelopePayload,
} from "../../../bridge/src/protocol.ts";
import {
  formatBridgeTaskGraphs,
  readBridgeSessionHistory,
  type BridgeTaskGraphLive,
} from "../../../bridge/src/session_history.ts";
import {
  arbitrateDualDeviceInteraction,
  type BridgeExternalTransport,
  type BridgeHostCallbacks,
  type BridgeHostOptions,
  type BridgeLocalInteractionHandlers,
  type BridgeToolsEntry,
  type PendingApprovalEntry,
  type PendingQuestionEntry,
} from "./bridge_host_helpers.ts";
import {
  attachBridgeSocketClient,
  buildBridgeSessionRecord,
  buildBridgeSnapshot,
  dispatchBridgeRequest,
  replyBridgeWorktreeChanges,
} from "./bridge_host_commands.ts";
import {
  handleBridgeAgentEvent,
  type ActiveToolStart,
} from "./bridge_host_events.ts";
import { BridgeHostMedia } from "./bridge_host_media.ts";

export type {
  BridgeDeliverQueuedResult,
  BridgeExternalTransport,
  BridgeHostCallbacks,
  BridgeHostOptions,
  BridgeLocalInteractionHandlers,
} from "./bridge_host_helpers.ts";

export class BridgeHost {
  readonly ownerId: string;
  readonly socketPath: string;
  readonly sessionRecordPath: string;
  private readonly server: Server | null;
  private readonly clients = new Set<Socket>();
  private externalSend:
    ((message: BridgeIpcMessage, clientId?: string) => void) | null = null;
  private externalSetTuiAttached: ((attached: boolean) => void) | null = null;
  private externalUpdateSession:
    | ((update: {
        sessionId: string;
        title: string;
        model: string;
        permission?: PermissionMode;
      }) => void)
    | null = null;
  private unsubscribeExternal: (() => void) | null = null;
  private readonly ring: SyncEnvelope[] = [];
  private entries: BridgeEntry[] = [];
  private readonly interactions: BridgeInteraction[] = [];
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly pendingQuestions = new Map<string, PendingQuestionEntry>();
  private localHandlers: BridgeLocalInteractionHandlers | null = null;
  private readonly acceptedMsgIds = new Set<string>();
  private readonly media: BridgeHostMedia;
  private readonly callbacks: BridgeHostCallbacks;
  private tuiAttached: boolean;
  private attachSocketPath?: string;
  private readonly startedAt = new Date().toISOString();
  private readonly headless: boolean;
  private readonly idleMs: number;
  private session: SessionStore;
  private readonly worktreeChanges: { current?: WorktreeChanges } = {};
  private changesGeneration = 0;
  private modelId: string;
  private serviceTier?: ServiceTier;
  private unsubscribeAgent: () => void = () => {};
  private queued: BridgeQueuedMessage[] = [];
  private plan?: BridgePlanSnapshot;
  private telemetry?: BridgeTelemetry;
  private activeReasoning?: Extract<BridgeEntry, { kind: "reasoning" }>;
  private reasoning = new ResponseReasoning();
  private graphs?: BridgeTaskGraphSnapshot[];
  /** Blocker id to the ISO time it was first seen; null for questions open at startup. */
  private blockerAskedAt?: Map<string, string | null>;
  private seq = 0;
  private running = false;
  private failure?: BridgeRunFailure;
  private activeAgentEntryId: string | null = null;
  private activeToolsEntryId: string | null = null;
  private activeToolStarts = new Map<string, ActiveToolStart>();
  private lastCoordinationJson?: string;
  private idleTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private registered = false;

  private constructor(
    ownerId: string,
    socketPath: string,
    sessionRecordPath: string,
    options: BridgeHostOptions,
    useLocalSocket = true,
  ) {
    this.ownerId = ownerId;
    this.socketPath = socketPath;
    this.sessionRecordPath = sessionRecordPath;
    this.session = options.session;
    this.modelId = options.modelId;
    this.serviceTier = options.serviceTier;
    this.tuiAttached = options.tuiAttached;
    this.attachSocketPath = options.attachSocketPath;
    this.headless = options.headless;
    this.idleMs = options.idleMs ?? bridgeDefaults.headless.idleTimeoutMs;
    this.callbacks = options.callbacks;
    this.media = new BridgeHostMedia({
      isClosed: () => this.closed,
      getSession: () => this.session,
      getEntries: () => this.entries,
      emitEntry: (entry) => this.emit({ type: "entry", entry }),
    });
    this.server = useLocalSocket
      ? createServer((socket) => this.handleClient(socket))
      : null;
    this.seedFromSession(options.session);
    this.attachAgent(options.agent);
    this.resetIdleTimer();
  }

  /** The session is the only source of the permission shown to clients. */
  private get permission(): PermissionMode {
    return this.session.header.permission;
  }

  private buildSessionRecord(): BridgeSessionRecord {
    return buildBridgeSessionRecord({
      ownerId: this.ownerId,
      session: this.session,
      modelId: this.modelId,
      permission: this.permission,
      tuiAttached: this.tuiAttached,
      headless: this.headless,
      socketPath: this.socketPath,
      attachSocketPath: this.attachSocketPath,
      startedAt: this.startedAt,
    });
  }

  private persistSessionRecord(): void {
    if (!this.registered || !this.sessionRecordPath || this.closed) return;
    atomicReplaceJson(this.sessionRecordPath, this.buildSessionRecord());
  }

  /** Opens BridgeHost over an external framed transport (used inside Docker containers). */
  static openOverTransport(
    options: BridgeHostOptions,
    transport: BridgeExternalTransport,
  ): BridgeHost {
    const ownerId = randomBytes(16).toString("hex");
    const host = new BridgeHost(ownerId, "", "", options, false);
    host.externalSend = transport.send;
    host.externalSetTuiAttached = transport.setTuiAttached ?? null;
    host.externalUpdateSession = transport.updateSession ?? null;
    host.unsubscribeExternal = transport.onRequest((clientId, req) => {
      host.dispatchRequest(req, (reply) => transport.send(reply, clientId));
    });
    transport.register({
      ownerId,
      sessionId: options.session.header.id,
      title: options.session.title ?? "",
      model: options.modelId,
      permission: options.session.header.permission,
      tuiAttached: options.tuiAttached,
      headless: options.headless,
    });
    return host;
  }

  static async open(options: BridgeHostOptions): Promise<BridgeHost> {
    const dirs = ensureBridgeDirectories(options.bridgeDir);
    const ownerId = randomBytes(16).toString("hex");
    const socketPath = path.join(dirs.socketsDir, `${ownerId}.sock`);
    const sessionRecordPath = path.join(dirs.sessionsDir, `${ownerId}.json`);
    const host = new BridgeHost(
      ownerId,
      socketPath,
      sessionRecordPath,
      options,
    );

    try {
      await new Promise<void>((resolve, reject) => {
        host.server!.once("error", reject);
        host.server!.listen(socketPath, () => {
          host.server!.off("error", reject);
          resolve();
        });
      });
      if (!atomicPublishJson(sessionRecordPath, host.buildSessionRecord())) {
        throw new Error(`Bridge owner record collision: ${ownerId}`);
      }
      host.registered = true;
      return host;
    } catch (error) {
      host.close();
      throw error;
    }
  }

  setAttachSocketPath(attachSocketPath: string | undefined): void {
    this.attachSocketPath = attachSocketPath;
    this.persistSessionRecord();
  }

  isTuiAttached(): boolean {
    return this.tuiAttached;
  }

  hasClients(): boolean {
    return this.clients.size > 0;
  }

  setTuiAttached(attached: boolean): void {
    if (this.closed || this.tuiAttached === attached) return;
    this.tuiAttached = attached;
    this.persistSessionRecord();
    this.externalSetTuiAttached?.(attached);
    this.emit({ type: "tui_attached", tuiAttached: attached });
    this.resetIdleTimer();
  }

  setLocalInteractionHandlers(
    handlers: BridgeLocalInteractionHandlers | null,
  ): void {
    for (const pending of this.pendingApprovals.values()) pending.detachLocal();
    for (const pending of this.pendingQuestions.values()) pending.detachLocal();
    this.localHandlers = handlers;
    if (handlers?.requestApproval) {
      for (const pending of this.pendingApprovals.values()) {
        pending.attachLocal(handlers.requestApproval);
      }
    }
    if (handlers?.requestUserInput) {
      for (const pending of this.pendingQuestions.values()) {
        pending.attachLocal(handlers.requestUserInput);
      }
    }
  }

  private seedFromSession(session: SessionStore): void {
    const { entries, plan, graphs } = readBridgeSessionHistory(session);
    this.entries = entries;
    this.plan = plan;
    this.graphs = graphs;
    const settings = session.getCurrentModelSettings?.();
    this.telemetry = settings?.contextWindowTokens
      ? { contextWindow: settings.contextWindowTokens }
      : undefined;
  }

  rebindSession(
    session: SessionStore,
    agent: Agent,
    modelId: string,
    serviceTier?: ServiceTier,
  ): void {
    if (this.session.header.id !== session.header.id) {
      this.acceptedMsgIds.clear();
      this.blockerAskedAt = undefined;
    }
    this.changesGeneration++;
    this.worktreeChanges.current = undefined;
    this.session = session;
    this.modelId = modelId;
    this.serviceTier = serviceTier;
    this.media.clearAll(false);
    this.seedFromSession(session);
    this.ring.length = 0;
    this.interactions.length = 0;
    this.queued = [];
    this.failure = undefined;
    this.activeAgentEntryId = null;
    this.activeReasoning = undefined;
    this.reasoning = new ResponseReasoning();
    this.activeToolsEntryId = null;
    this.activeToolStarts.clear();
    this.lastCoordinationJson = undefined;
    this.attachAgent(agent);
    this.persistSessionRecord();
    this.externalUpdateSession?.({
      sessionId: session.header.id,
      title: session.title ?? "",
      model: this.modelId,
      permission: this.permission,
    });
    this.emit({
      type: "resync_required",
      reason: "session_rebound",
      sessionId: session.header.id,
    });
  }

  attachAgent(agent: Agent): void {
    this.unsubscribeAgent();
    this.unsubscribeAgent = agent.subscribe((ev: AgentEvent) =>
      this.onAgentEvent(ev),
    );
  }

  recordUserMessage(
    text: string,
    origin: MessageOrigin,
    attachments?: BridgeAttachmentMeta[],
    queued?: Pick<BridgeQueuedMessage, "id" | "ts">,
    clientMsgId?: string,
  ): void {
    this.touchActivity();
    this.activeToolsEntryId = null;
    const entry: BridgeEntry = {
      id: queued?.id ?? `u_${randomBytes(6).toString("hex")}`,
      kind: "user",
      clientMsgId,
      origin,
      ts: queued?.ts ?? new Date().toISOString(),
      text,
      attachments: attachments?.length ? attachments : undefined,
    };
    this.entries.push(entry);
    this.emit({ type: "entry", entry });
  }

  setRunning(running: boolean, failure?: BridgeRunFailure): void {
    this.running = running;
    this.failure = running ? undefined : failure;
    if (!running) this.finishToolPreviews();
    this.emit({
      type: "run",
      running,
      title: this.session.title ?? "",
      failure: this.failure,
    });
    if (!running) this.finishReasoning();
    this.resetIdleTimer();
  }

  publishSessionSettings(
    model = this.modelId,
    serviceTier = this.serviceTier,
  ): void {
    this.modelId = model;
    this.serviceTier = serviceTier;
    const { permission } = this;
    this.persistSessionRecord();
    this.externalUpdateSession?.({
      sessionId: this.session.header.id,
      title: this.session.title ?? "",
      model,
      permission,
    });
    this.emit({
      type: "session_settings",
      settings: {
        title: this.session.title ?? "",
        model,
        serviceTier,
        reasoningEffort: this.session.getReasoningEffort?.(),
        permission,
      },
    });
  }

  publishSketch(sketch = this.callbacks.getSketch?.()): void {
    if (!sketch) return;
    this.emit({ type: "sketch", sketch });
    this.resetIdleTimer();
  }

  publishDocket(docket = this.callbacks.getDocket?.()): void {
    this.changesGeneration++;
    this.worktreeChanges.current = undefined;
    this.emit({ type: "docket", docket: docket ?? null });
  }

  publishCoordination(coordination = this.callbacks.getCoordination?.()): void {
    const next = coordination ?? null;
    const serialized = JSON.stringify(next);
    if (serialized === this.lastCoordinationJson) return;
    this.lastCoordinationJson = serialized;
    this.emit({ type: "coordination", coordination: next });
  }

  addNoticeEntry(notice: {
    kicker: string;
    label?: string;
    title: string;
    meta?: string;
    tone?: "resolved" | "denied" | "neutral";
  }): void {
    const entry: BridgeEntry = {
      id: `n_${randomBytes(6).toString("hex")}`,
      kind: "notice",
      ts: new Date().toISOString(),
      ...notice,
    };
    this.entries.push(entry);
    this.emit({ type: "entry", entry });
    this.resetIdleTimer();
  }

  setQueuedMessages(queued: BridgeQueuedMessage[]): void {
    this.queued = queued;
    this.emit({ type: "mailbox", queued });
  }

  /**
   * Publish the scheduler's graphs. The first call records the open blocker
   * questions without a time; later questions get the time they first appear.
   */
  setGraphs(
    graphs: readonly TaskGraphSnapshot[],
    live?: Omit<BridgeTaskGraphLive, "blockerAskedAt">,
  ): void {
    const startup = !this.blockerAskedAt;
    const askedAt = (this.blockerAskedAt ??= new Map());
    const now = new Date().toISOString();
    for (const graph of graphs) {
      for (const task of graph.tasks) {
        const id = task.blocker?.id;
        if (id && !askedAt.has(id)) askedAt.set(id, startup ? null : now);
      }
    }
    const next =
      formatBridgeTaskGraphs(graphs, {
        ...live,
        blockerAskedAt: (id) => askedAt.get(id) ?? undefined,
      }) ?? [];
    const prev = this.graphs ?? [];
    if (JSON.stringify(prev) === JSON.stringify(next)) return;
    this.graphs = next.length ? next : undefined;
    this.emit({ type: "graphs", graphs: structuredClone(next) });
  }

  private arbitratePending<
    TInteraction extends BridgeInteraction,
    TResult,
    TLocalAsk,
  >(options: {
    callId: string;
    interaction: TInteraction;
    targetMap: Map<
      string,
      {
        interaction: TInteraction;
        resolve: (result: TResult, actor: string) => void;
        attachLocal: (ask: TLocalAsk) => void;
        detachLocal: () => void;
      }
    >;
    signal: AbortSignal | undefined;
    cancelledResult: TResult;
    effectiveLocalAsk?: (sig: AbortSignal) => Promise<TResult>;
    adaptLocalAsk: (ask: TLocalAsk) => (sig: AbortSignal) => Promise<TResult>;
    applyResolution: (
      item: TInteraction,
      result: TResult,
      actor: string,
    ) => void;
  }): Promise<TResult> {
    const adaptedMap = new Map<
      string,
      {
        interaction: TInteraction;
        resolve: (result: TResult, actor: string) => void;
        attachLocal: (ask: (sig: AbortSignal) => Promise<TResult>) => void;
        detachLocal: () => void;
      }
    >();
    const promise = arbitrateDualDeviceInteraction({
      callId: options.callId,
      interaction: options.interaction,
      pendingMap: adaptedMap,
      signal: options.signal,
      cancelledResult: options.cancelledResult,
      effectiveLocalAsk: options.effectiveLocalAsk,
      applyResolution: options.applyResolution,
      onStart: () => {
        this.interactions.push(options.interaction);
        this.emit({ type: "interaction", interaction: options.interaction });
        this.clearIdleTimer();
      },
      onFinish: (item) => {
        options.targetMap.delete(options.callId);
        this.emit({ type: "interaction", interaction: item });
        this.resetIdleTimer();
      },
    });
    const entry = adaptedMap.get(options.callId);
    if (entry) {
      options.targetMap.set(options.callId, {
        interaction: entry.interaction,
        resolve: entry.resolve,
        attachLocal: (ask) => entry.attachLocal(options.adaptLocalAsk(ask)),
        detachLocal: entry.detachLocal,
      });
    }
    return promise;
  }

  /**
   * Dual-device atomic CAS arbitration for tool approvals (`host_command`, `connect_directory`).
   */
  async arbitrateApproval(
    request: ToolApprovalRequest,
    signal: AbortSignal | undefined,
    localAsk?: (req: ToolApprovalRequest, sig: AbortSignal) => Promise<boolean>,
  ): Promise<boolean> {
    const callId = request.callId ?? `appr_${randomBytes(6).toString("hex")}`;
    const effective = localAsk ?? this.localHandlers?.requestApproval;
    return this.arbitratePending({
      callId,
      interaction: {
        kind: "approval",
        callId,
        ts: new Date().toISOString(),
        afterEntryId: this.entries.at(-1)?.id ?? null,
        request,
        status: "pending",
      },
      targetMap: this.pendingApprovals,
      signal,
      cancelledResult: false,
      effectiveLocalAsk: effective
        ? (sig) => effective(request, sig)
        : undefined,
      adaptLocalAsk: (ask) => (sig) => ask(request, sig),
      applyResolution: (item, allowed, actor) => {
        item.status = allowed ? "approved" : "denied";
        item.resolvedBy = actor;
        item.resolvedAt = new Date().toISOString();
      },
    });
  }

  /**
   * Dual-device atomic CAS arbitration for `request_user_input`.
   */
  async arbitrateUserInput(
    questions: readonly UserInputQuestion[],
    signal: AbortSignal | undefined,
    localAsk?: (
      qs: readonly UserInputQuestion[],
      sig: AbortSignal,
    ) => Promise<UserInputResult>,
    explicitCallId?: string,
  ): Promise<UserInputResult> {
    const callId = explicitCallId ?? `ask_${randomBytes(6).toString("hex")}`;
    const effective = localAsk ?? this.localHandlers?.requestUserInput;
    return this.arbitratePending({
      callId,
      interaction: {
        kind: "question",
        callId,
        ts: new Date().toISOString(),
        afterEntryId: this.entries.at(-1)?.id ?? null,
        questions,
        status: "pending",
      },
      targetMap: this.pendingQuestions,
      signal,
      cancelledResult: { status: "cancelled", reason: "Aborted" },
      effectiveLocalAsk: effective
        ? (sig) => effective(questions, sig)
        : undefined,
      adaptLocalAsk: (ask) => (sig) => ask(questions, sig),
      applyResolution: (item, result, actor) => {
        item.status = result.status === "answered" ? "answered" : "cancelled";
        item.result = result;
        item.resolvedBy = actor;
        item.resolvedAt = new Date().toISOString();
      },
    });
  }

  private addAgentEntry(
    text: string,
    streaming: boolean,
    requestId?: string,
  ): string {
    this.activeToolsEntryId = null;
    const entry: BridgeEntry = {
      id: `a_${randomBytes(6).toString("hex")}`,
      kind: "agent",
      ts: new Date().toISOString(),
      text,
      streaming,
      ...(requestId ? { requestId } : {}),
    };
    this.entries.push(entry);
    this.emit({ type: "entry", entry: { ...entry } });
    return entry.id;
  }

  private interruptAgentEntry(): void {
    const id = this.activeAgentEntryId;
    if (!id) return;
    this.activeAgentEntryId = null;
    const entry = this.entries.find((item) => item.id === id);
    if (entry?.kind !== "agent") return;
    entry.streaming = false;
    entry.interrupted = true;
    this.emit({ type: "reply_interrupted", entryId: id });
  }

  private publishReasoning(
    reasoningKind: "text" | "summary",
    text: string,
    streaming: boolean,
    interrupted = false,
  ): void {
    let entry = this.activeReasoning;
    let beforeEntryId: string | undefined;
    if (!entry) {
      entry = {
        id: `r_${randomBytes(6).toString("hex")}`,
        kind: "reasoning",
        reasoningKind,
        ts: new Date().toISOString(),
        text,
        streaming,
      };
      // Some gateways only include reasoning in the completed response.
      beforeEntryId = this.activeAgentEntryId ?? undefined;
      const before = beforeEntryId
        ? this.entries.findLastIndex((e) => e.id === beforeEntryId)
        : -1;
      if (before >= 0) this.entries.splice(before, 0, entry);
      else this.entries.push(entry);
    } else {
      entry.reasoningKind = reasoningKind;
      entry.text = text;
      entry.streaming = streaming;
      if (interrupted) entry.interrupted = true;
    }
    this.activeReasoning = streaming ? entry : undefined;
    this.emit({
      type: "entry",
      entry: { ...entry },
      ...(beforeEntryId ? { beforeEntryId } : {}),
    });
  }

  private appendReasoning(
    ev: Extract<AgentEvent, { type: "reasoning_delta" }>,
  ): void {
    const delta = this.reasoning.append(ev);
    if (!delta) return;
    const entry = this.activeReasoning;
    if (!entry || entry.reasoningKind !== ev.kind) {
      // Upgrade the same row when readable text follows a summary.
      this.publishReasoning(ev.kind, this.reasoning.text, true);
      return;
    }
    entry.text = this.reasoning.text;
    this.emit({ type: "text_delta", entryId: entry.id, delta });
  }

  private finishReasoning(response?: ModelResponse): void {
    const { kind, text } = this.reasoning.complete(response);
    this.reasoning = new ResponseReasoning();
    if (text) this.publishReasoning(kind, text, false, !response);
  }

  private onAgentEvent(ev: AgentEvent): void {
    handleBridgeAgentEvent(
      {
        session: this.session,
        entries: this.entries,
        activeToolStarts: this.activeToolStarts,
        media: this.media,
        getActiveAgentEntryId: () => this.activeAgentEntryId,
        setActiveAgentEntryId: (id) => {
          this.activeAgentEntryId = id;
        },
        getActiveToolsEntryId: () => this.activeToolsEntryId,
        setActiveToolsEntryId: (id) => {
          this.activeToolsEntryId = id;
        },
        hasActiveReasoning: () => Boolean(this.activeReasoning),
        getTelemetry: () => this.telemetry,
        setTelemetry: (telemetry) => {
          this.telemetry = telemetry;
        },
        setPlan: (plan) => {
          this.plan = plan;
        },
        touchActivity: () => this.touchActivity(),
        addAgentEntry: (text, streaming, requestId) =>
          this.addAgentEntry(text, streaming, requestId),
        interruptAgentEntry: () => this.interruptAgentEntry(),
        appendReasoning: (delta) => this.appendReasoning(delta),
        finishReasoning: (response) => this.finishReasoning(response),
        finishToolPreviews: () => this.finishToolPreviews(),
        findToolEntry: (callId) => this.findToolEntry(callId),
        emit: (payload) => this.emit(payload),
      },
      ev,
    );
  }

  private findToolEntry(callId: string): BridgeToolsEntry | undefined {
    return this.entries.findLast(
      (entry): entry is BridgeToolsEntry =>
        entry.kind === "tools" &&
        entry.items.some((it) => it.callId === callId),
    );
  }

  private finishToolPreviews(): void {
    this.activeToolStarts.clear();
    this.media.clearImagePreviews(true);
  }

  private emit(payload: SyncEnvelopePayload): void {
    const envelope: SyncEnvelope = {
      ...payload,
      seq: ++this.seq,
      ownerId: this.ownerId,
    };
    this.ring.push(envelope);
    if (this.ring.length > BRIDGE_RING_LIMIT) this.ring.shift();
    const msg: BridgeIpcMessage = { type: "event", envelope };
    if (this.externalSend) {
      this.externalSend(msg);
      return;
    }
    const frame = encodeBridgeFrame(msg);
    if (!frame) return;
    for (const sock of this.clients) {
      if (!sock.destroyed) sock.write(frame);
    }
  }

  getSnapshot(): BridgeSnapshot {
    return buildBridgeSnapshot({
      ownerId: this.ownerId,
      session: this.session,
      modelId: this.modelId,
      serviceTier: this.serviceTier,
      permission: this.permission,
      tuiAttached: this.tuiAttached,
      running: this.running,
      failure: this.failure,
      plan: this.plan,
      telemetry: this.telemetry,
      graphs: this.graphs,
      callbacks: this.callbacks,
      seq: this.seq,
      entries: this.entries,
      interactions: this.interactions,
      queued: this.queued,
    });
  }

  private handleClient(socket: Socket): void {
    attachBridgeSocketClient(
      socket,
      this.clients,
      () => this.closed,
      (req, replyFn) => this.dispatchRequest(req, replyFn),
    );
  }

  private dispatchRequest(
    req: BridgeIpcRequest,
    replyFn: (reply: Extract<BridgeIpcMessage, { type: "reply" }>) => void,
  ): void {
    dispatchBridgeRequest(
      {
        isClosed: () => this.closed,
        getSessionId: () => this.session.header.id,
        getSeq: () => this.seq,
        ring: this.ring,
        media: this.media,
        getSnapshot: () => this.getSnapshot(),
        callbacks: this.callbacks,
        acceptedMsgIds: this.acceptedMsgIds,
        interactions: this.interactions,
        pendingApprovals: this.pendingApprovals,
        pendingQuestions: this.pendingQuestions,
        touchActivity: () => this.touchActivity(),
        clearImagePreviews: (publish) => this.media.clearImagePreviews(publish),
        replyWorktreeChanges: (fn, id, file) =>
          replyBridgeWorktreeChanges(
            {
              isClosed: () => this.closed,
              getSessionId: () => this.session.header.id,
              getChangesGeneration: () => this.changesGeneration,
              worktreeChanges: this.worktreeChanges,
              callbacks: this.callbacks,
            },
            fn,
            id,
            file,
          ),
      },
      req,
      replyFn,
    );
  }

  private touchActivity(): void {
    this.resetIdleTimer();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (
      !this.headless ||
      this.closed ||
      this.tuiAttached ||
      this.running ||
      this.pendingApprovals.size > 0 ||
      this.pendingQuestions.size > 0
    ) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      if (
        !this.tuiAttached &&
        !this.running &&
        this.pendingApprovals.size === 0 &&
        this.pendingQuestions.size === 0
      ) {
        this.callbacks.onIdleExit?.();
      }
    }, this.idleMs);
    this.idleTimer.unref();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.media.clearAll(false);
    this.unsubscribeAgent();
    this.unsubscribeExternal?.();
    this.unsubscribeExternal = null;
    this.externalSend = null;
    this.externalSetTuiAttached = null;
    this.externalUpdateSession = null;
    try {
      if (this.registered && this.sessionRecordPath)
        rmSync(this.sessionRecordPath, { force: true });
      if (this.socketPath) rmSync(this.socketPath, { force: true });
    } finally {
      for (const sock of this.clients) sock.destroy();
      this.clients.clear();
      this.server?.close();
    }
  }
}
