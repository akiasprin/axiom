import type {
  BridgeAttachmentMeta,
  BridgeEntry,
  BridgeInteraction,
  BridgeQueuedMessage,
  BridgeSessionSummary,
  BridgeSnapshot,
  SyncEnvelope,
} from "../../../src/protocol_types.ts";
import { recentSnapshot } from "../../../src/recent_snapshot.ts";
import {
  api,
  type AuthMePayload,
  type DeviceSummary,
  requestSlashCommand,
  setUnauthorizedHandler,
} from "./client.ts";
import { clearReplyTyping } from "../lib/dom_markdown.ts";
import { capturePrependScrollAnchor } from "../lib/scroll_controller.ts";
import {
  composerSpeed,
  hasWorktreeChangesView,
  isMobileViewport,
  pageScroller,
  RECENT_TURN_LIMIT,
  SESSION_QUERY_PARAM,
  SPEED_MODES,
} from "../lib/format.ts";
import {
  getActionSessionId,
  getSessionName,
  type SessionNavigation,
  useBridgeStore,
} from "../store/bridgeStore.ts";
import {
  type SendFeedbackEntry,
  useComposerStore,
} from "../store/composerStore.ts";
import { useSessionFilesStore } from "../store/sessionFilesStore.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import { useUiStore } from "../store/uiStore.ts";
import { useSessionChangesStore } from "../store/sessionChangesStore.ts";
import { useWorktreeStore } from "../store/worktreeStore.ts";

const sessionCache = new Map<string, BridgeSnapshot>();
const sessionPrefetches = new Map<
  string,
  Promise<{ ok: boolean; status: number; data: BridgeSnapshot } | undefined>
>();
const prefetchAttempts = new Map<string, string | undefined>();
/**
 * The last "session, snapshot owner, listed owner" disagreement that was
 * reloaded. If a fresh snapshot still comes from the same host, reloading again
 * would only loop, so the page waits for the session list to change instead.
 */
let reloadedOwnerMismatch: string | null = null;

let directorySource: EventSource | null = null;
let sessionSse: EventSource | null = null;
let earlierRequest: AbortController | null = null;
let modelPickerAbort: AbortController | null = null;
let workspaceRequest: AbortController | null = null;
let flushActiveDeltas: (() => void) | null = null;
let cancelActiveDeltaFrame: (() => void) | null = null;

function handleUnauthorized(): void {
  stopSessionSync();
  modelPickerAbort?.abort();
  modelPickerAbort = null;
  workspaceRequest?.abort();
  workspaceRequest = null;
  useBridgeStore.getState().clearAuth();
  directorySource?.close();
  directorySource = null;
  sessionCache.clear();
  sessionPrefetches.clear();
  prefetchAttempts.clear();
  useUiStore.getState().setPairOpen(true);
}

setUnauthorizedHandler(handleUnauthorized);

function snapshotUrl(sessionId: string, fullHistory = false): string {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/snapshot`;
  return fullHistory ? base : `${base}?turns=${RECENT_TURN_LIMIT}`;
}

function sessionOwner(session: BridgeSessionSummary): string | undefined {
  return session.ownerId ?? (session.live === false ? "history" : undefined);
}

export function showSessionToast(sessionId: string, msg: string): void {
  const name = getSessionName(
    sessionId,
    useBridgeStore.getState().sessions,
    useTranscriptStore.getState().meta,
  );
  useUiStore.getState().showToast(`“${name}” · ${msg}`);
}

export function sessionIdFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get(SESSION_QUERY_PARAM);
}

export function initialSessionId(): string | null {
  const requestedId = sessionIdFromUrl();
  const bridge = useBridgeStore.getState();
  const historyState = window.history.state as {
    axiomSessionNavigation?: { back?: boolean; forward?: boolean };
  } | null;
  if (bridge.restoredEmptyRoute || historyState?.axiomSessionNavigation) {
    return requestedId;
  }
  return (
    bridge.sessions.find((session) => session.id === requestedId)?.id ??
    bridge.sessions[0]?.id ??
    null
  );
}

export function setSessionDirectory(
  sessions: BridgeSessionSummary[],
  animateMoves = false,
): void {
  useBridgeStore.getState().setSessions(sessions, animateMoves);
  const listed = new Map(sessions.map((session) => [session.id, session]));
  for (const [id, snapshot] of sessionCache) {
    const session = listed.get(id);
    if (
      !session ||
      (sessionOwner(session) && sessionOwner(session) !== snapshot.ownerId)
    ) {
      sessionCache.delete(id);
    }
  }
  for (const [id, owner] of prefetchAttempts) {
    const session = listed.get(id);
    if (!session || sessionOwner(session) !== owner) {
      prefetchAttempts.delete(id);
    }
  }
}

export function rememberRecentSnapshot(snapshot: BridgeSnapshot): void {
  const recent = recentSnapshot(snapshot, RECENT_TURN_LIMIT);
  // Preserve the cache's shallow copy of untrimmed snapshots and their entries.
  sessionCache.set(
    snapshot.sessionId,
    recent === snapshot
      ? {
          ...snapshot,
          entries: snapshot.entries.slice(),
          hasEarlierEntries: snapshot.hasEarlierEntries || undefined,
        }
      : recent,
  );
}

export function prefetchSessionSnapshots(): void {
  const bridge = useBridgeStore.getState();
  const device = bridge.device;
  if (!device || bridge.sessionRequest) return;
  for (const session of bridge.sessions) {
    const { id } = session;
    if (sessionPrefetches.size >= 2) break;
    if (
      id === bridge.activeId ||
      sessionCache.has(id) ||
      sessionPrefetches.has(id) ||
      prefetchAttempts.has(id)
    ) {
      continue;
    }
    prefetchAttempts.set(id, sessionOwner(session));
    const request = api<BridgeSnapshot>(snapshotUrl(id))
      .then(
        (res) => {
          const latest = useBridgeStore.getState();
          const listed = latest.sessions.find((item) => item.id === id);
          if (latest.device !== device || !listed) return undefined;
          if (res.ok && res.data?.sessionId === id) {
            const owner = sessionOwner(listed);
            if (owner && owner !== res.data.ownerId) return undefined;
            rememberRecentSnapshot(res.data);
          }
          return res;
        },
        () => undefined,
      )
      .finally(() => {
        sessionPrefetches.delete(id);
        prefetchSessionSnapshots();
      });
    sessionPrefetches.set(id, request);
  }
}

function parseSseJson<T>(event: Event): T | null {
  const raw = (event as MessageEvent).data;
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as T)
      : null;
  } catch {
    return null;
  }
}

export function connectSessionDirectory(): void {
  directorySource?.close();
  const source = new EventSource("/api/sessions/events");
  directorySource = source;
  source.addEventListener("sessions", (event) => {
    if (directorySource !== source) return;
    const payload = parseSseJson<{ sessions?: BridgeSessionSummary[] }>(event);
    if (!payload) return;
    setSessionDirectory(payload.sessions ?? [], true);
    const bridge = useBridgeStore.getState();
    if (
      !bridge.activeId &&
      !bridge.sessionRequest &&
      !bridge.sessionError &&
      bridge.sessions.length
    ) {
      const sessionId = initialSessionId();
      if (sessionId) void selectSession(sessionId, "replace");
    } else {
      prefetchSessionSnapshots();
    }
  });
}

function writeSessionHistory(
  sessionId: string,
  navigation: SessionNavigation,
): void {
  if (navigation !== "push" && navigation !== "replace") return;
  const url = new URL(window.location.href);
  if (url.searchParams.get(SESSION_QUERY_PARAM) === sessionId) return;
  url.searchParams.set(SESSION_QUERY_PARAM, sessionId);
  const history = window.history;
  const current = (history.state ?? {}) as Record<string, unknown> & {
    axiomSessionNavigation?: { back?: boolean; forward?: boolean };
  };
  if (navigation === "push") {
    // Store the reachable directions on each entry so swipes also work after reload.
    if (!current?.axiomSessionNavigation?.forward) {
      history.replaceState(
        {
          ...current,
          axiomSessionNavigation: {
            ...current?.axiomSessionNavigation,
            forward: true,
          },
        },
        "",
      );
    }
    history.pushState(
      {
        ...current,
        axiomSessionNavigation: { back: true, forward: false },
      },
      "",
      url,
    );
  } else {
    history.replaceState(history.state, "", url);
  }
}

function reconcileSendFeedback(sid: string | null): void {
  if (!sid) return;
  const feedback = useComposerStore.getState().sendFeedback[sid];
  if (!feedback) return;
  const transcript = useTranscriptStore.getState();
  if (transcript.meta?.sessionId !== sid) return;
  let latestMessage: BridgeEntry | undefined;
  for (let i = transcript.entryOrder.length - 1; i >= 0; i--) {
    const entry = transcript.entriesById[transcript.entryOrder[i]!];
    if (entry && entry.kind !== "tools" && entry.kind !== "notice") {
      latestMessage = entry;
      break;
    }
  }
  const justDelivered =
    latestMessage?.kind === "user" &&
    latestMessage.clientMsgId === feedback.id &&
    !transcript.meta.running;
  const delivered =
    !justDelivered &&
    (transcript.entryOrder.some((id) => {
      const e = transcript.entriesById[id];
      return e?.kind === "user" && e.clientMsgId === feedback.id;
    }) ||
      transcript.queued.some((item) => item.clientMsgId === feedback.id));
  if (delivered) {
    useComposerStore.getState().clearSendFeedback(sid, feedback);
  }
}

export function setSubpageOpen(open: boolean, changes = false): void {
  const next = Boolean(open);
  const ui = useUiStore.getState();
  const meta = useTranscriptStore.getState().meta;
  if (changes && !hasWorktreeChangesView(meta)) return;
  if (next === ui.subpageOpen && ui.changesOpen === changes) return;

  const returnFocus =
    changes && !ui.changesOpen
      ? ((document.activeElement as HTMLElement | null) ?? null)
      : undefined;
  ui.setDocketMenuOpen(false);
  const wasChanges = ui.changesOpen;
  ui.setSubpageState(next, changes, returnFocus);

  // On mobile the page scroller carries the subpage, so open it at its top.
  if (next && isMobileViewport()) pageScroller().scrollTop = 0;
  if (wasChanges) useWorktreeStore.getState().clearWorktreeChanges();
  if (changes) {
    void useWorktreeStore.getState().fetchWorktreeChanges();
  }
}

export function showSessionSnapshot(
  snapshot: BridgeSnapshot | null,
  navigation?: SessionNavigation,
): void {
  const sessionId = snapshot?.sessionId ?? null;
  const bridge = useBridgeStore.getState();
  const ui = useUiStore.getState();
  if (sessionId !== bridge.activeId) {
    useComposerStore.getState().resetComposerUiForSwitch();
    ui.setDocketMenuOpen(false);
    ui.closeToolOverlay();
    ui.closeImageLightbox();
    ui.setSelectedDag(null, null);
    ui.setDagDetailSheetOpen(false);
    useSessionFilesStore.getState().clearForSession(sessionId);
    if (ui.changesOpen) setSubpageOpen(false);
  }
  bridge.setActiveId(sessionId);
  useTranscriptStore.getState().loadSnapshot(snapshot);
  if (snapshot) {
    bridge.setRestoredEmptyRoute(false);
    writeSessionHistory(snapshot.sessionId, navigation);
  }
  reconcileSendFeedback(sessionId);
  if (
    useUiStore.getState().changesOpen &&
    !hasWorktreeChangesView(useTranscriptStore.getState().meta)
  ) {
    setSubpageOpen(false);
  }
}

export function stopSessionSync(): void {
  clearReplyTyping();
  cancelActiveDeltaFrame?.();
  cancelActiveDeltaFrame = null;
  flushActiveDeltas = null;
  earlierRequest?.abort();
  earlierRequest = null;
  useTranscriptStore.getState().setLoadingEarlier(false);
  const bridge = useBridgeStore.getState();
  bridge.sessionRequest?.controller.abort();
  bridge.setSessionRequest(null);
  const previousSource = sessionSse;
  sessionSse = null;
  bridge.setOnline(false);
  previousSource?.close();
}

function connectSse(
  snap: BridgeSnapshot,
  { fromCache = false }: { fromCache?: boolean } = {},
): void {
  const sessionId = snap.sessionId;
  const ownerId = snap.ownerId;
  let seq = snap.seq;
  let isFromCache = fromCache;
  const cursor = `${ownerId}:${seq}`;
  const es = new EventSource(
    `/api/sessions/${encodeURIComponent(sessionId)}/events?after=${encodeURIComponent(cursor)}`,
  );
  sessionSse = es;
  const snapshotToken = useTranscriptStore.getState().snapshotToken;

  const isCurrent = () =>
    sessionSse === es &&
    useTranscriptStore.getState().snapshotToken === snapshotToken;
  const live = () => useBridgeStore.getState().online && !isFromCache;

  const pendingDeltas = new Map<string, { delta: string; animate: boolean }>();
  const pendingReasoning: string[] = [];
  let lastReasoningSummary: string | undefined =
    snap.telemetry?.reasoningSummary;
  let transcriptFrame = 0;

  const flushDeltas = () => {
    if (transcriptFrame) {
      cancelAnimationFrame(transcriptFrame);
      transcriptFrame = 0;
    }
    if (pendingDeltas.size === 0 && pendingReasoning.length === 0) return;
    if (isCurrent()) {
      if (pendingDeltas.size > 0) {
        const batch = new Map(pendingDeltas);
        pendingDeltas.clear();
        useTranscriptStore.getState().applyTextDeltas(batch);
        if (!useUiStore.getState().transcriptPinned && live()) {
          useUiStore.getState().setHasUnreadBelow(true);
        }
      }
      if (pendingReasoning.length > 0) {
        const summaries = pendingReasoning.splice(0);
        useTranscriptStore.getState().applyReasoningBatch(summaries, seq);
      }
      const meta = useTranscriptStore.getState().meta;
      if (meta && meta.seq < seq) {
        useTranscriptStore.setState({ meta: { ...meta, seq } });
      }
    } else {
      pendingDeltas.clear();
      pendingReasoning.length = 0;
    }
  };

  flushActiveDeltas = flushDeltas;
  cancelActiveDeltaFrame = () => {
    if (transcriptFrame) {
      cancelAnimationFrame(transcriptFrame);
      transcriptFrame = 0;
    }
    pendingDeltas.clear();
    pendingReasoning.length = 0;
  };

  const scheduleTranscriptUpdate = () => {
    if (transcriptFrame) return;
    transcriptFrame = requestAnimationFrame(() => {
      transcriptFrame = 0;
      flushDeltas();
    });
  };

  let sawDisconnect = false;

  const reconcile = () => {
    if (!isCurrent()) return;
    useBridgeStore.getState().setNeedsSnapshot(true);
    useSessionFilesStore.getState().invalidate();
    void selectSession(sessionId);
  };

  const setOnline = (online: boolean) => {
    if (!isCurrent()) return;
    useBridgeStore.getState().setOnline(online);
    if (!online) {
      sawDisconnect = true;
      clearReplyTyping();
    } else if (sawDisconnect) {
      sawDisconnect = false;
      useSessionFilesStore.getState().invalidate();
    }
  };

  es.onerror = () => setOnline(false);

  es.addEventListener("sessions", (e) => {
    if (!isCurrent()) return;
    const payload = parseSseJson<{ sessions?: BridgeSessionSummary[] }>(e);
    if (!payload) {
      reconcile();
      return;
    }
    const sessions = payload.sessions || [];
    // The conversation stream also supplies a directory for the replay handshake.
    if (!directorySource || directorySource.readyState !== EventSource.OPEN) {
      setSessionDirectory(sessions, true);
    }
    const active = sessions.find((session) => session.id === sessionId);
    const activeOwnerId = active && sessionOwner(active);
    const ownerMismatch =
      activeOwnerId && activeOwnerId !== ownerId
        ? JSON.stringify([sessionId, ownerId, activeOwnerId])
        : null;
    if (isFromCache && !active) {
      reconcile();
      return;
    }
    if (
      ownerMismatch &&
      (isFromCache || ownerMismatch !== reloadedOwnerMismatch)
    ) {
      reloadedOwnerMismatch = ownerMismatch;
      reconcile();
      return;
    }
    if (!ownerMismatch) reloadedOwnerMismatch = null;
    // The gateway sends the session list after replaying missed updates.
    if (isFromCache) {
      isFromCache = false;
      useBridgeStore.getState().setNeedsSnapshot(false);
      sessionCache.delete(sessionId);
      useWorktreeStore.getState().scheduleChangesRefresh();
    }
    if (!useBridgeStore.getState().online) setOnline(true);
    prefetchSessionSnapshots();
  });

  es.addEventListener("resync", reconcile);

  es.addEventListener("sync", (e) => {
    if (!isCurrent()) return;
    const env = parseSseJson<SyncEnvelope>(e);
    if (!env) {
      reconcile();
      return;
    }
    if (env.ownerId !== ownerId) {
      reconcile();
      return;
    }
    if (env.seq <= seq) return;
    if (env.type === "resync_required" || env.seq !== seq + 1) {
      reconcile();
      return;
    }
    seq = env.seq;
    const transcript = useTranscriptStore.getState();

    if (env.type === "entry") {
      if (pendingReasoning.length > 0) {
        const summaries = pendingReasoning.splice(0);
        transcript.applyReasoningBatch(summaries, env.seq);
      }
      pendingDeltas.delete(env.entry.id);
      const isLive = live();
      transcript.applyEntry(env.entry, env.beforeEntryId, env.seq, isLive);
      if (isLive && !useUiStore.getState().transcriptPinned) {
        useUiStore.getState().setHasUnreadBelow(true);
      }
      reconcileSendFeedback(sessionId);
    } else if (env.type === "text_delta") {
      const entry = transcript.entriesById[env.entryId];
      if (entry?.kind === "agent" || entry?.kind === "reasoning") {
        const prev = pendingDeltas.get(env.entryId);
        pendingDeltas.set(env.entryId, {
          delta: (prev?.delta ?? "") + env.delta,
          animate: Boolean(prev?.animate || live()),
        });
        scheduleTranscriptUpdate();
      }
    } else if (env.type === "reply_interrupted") {
      const pending = pendingDeltas.get(env.entryId);
      pendingDeltas.delete(env.entryId);
      transcript.applyReplyInterrupted(env.entryId, pending?.delta, env.seq);
    } else if (env.type === "interaction") {
      transcript.applyInteraction(env.interaction, env.seq);
      if (live() && env.interaction.status === "pending") {
        const name = getSessionName(
          sessionId,
          useBridgeStore.getState().sessions,
          useTranscriptStore.getState().meta,
        );
        if (env.interaction.kind === "approval") {
          const req = env.interaction.request;
          const body =
            req.kind === "host_command"
              ? req.command
              : req.kind === "connect_directory"
                ? `Connect directory ${req.directory}`
                : `Subscribe to ${req.targetLabel || req.target}`;
          useUiStore.getState().pushBackgroundAlert({
            sessionId,
            kind: "approval",
            title: `Approval needed · ${name}`,
            body,
          });
        } else {
          useUiStore.getState().pushBackgroundAlert({
            sessionId,
            kind: "question",
            title: `Question · ${name}`,
            body:
              env.interaction.questions[0]?.question ||
              "Input requested by session",
          });
        }
      }
      if (
        env.interaction.status === "pending" &&
        env.interaction.callId.startsWith("flow_") &&
        isMobileViewport()
      ) {
        requestAnimationFrame(() =>
          useUiStore.getState().requestRevealWorktreeQuestion(),
        );
      }
    } else if (env.type === "mailbox") {
      transcript.applyMailbox(env.queued, env.seq);
      reconcileSendFeedback(sessionId);
      if (env.queued.length <= 1) {
        useComposerStore.getState().setMailboxExpanded(sessionId, false);
      }
    } else if (env.type === "plan") {
      transcript.applyPlan(env.plan, env.seq);
    } else if (env.type === "telemetry") {
      const { reasoningSummary, ...nonReasoning } = env.telemetry;
      if (Object.keys(nonReasoning).length > 0) {
        transcript.applyTelemetry(nonReasoning, env.seq);
      }
      if (
        reasoningSummary !== undefined &&
        reasoningSummary !== lastReasoningSummary
      ) {
        lastReasoningSummary = reasoningSummary;
        pendingReasoning.push(reasoningSummary);
        scheduleTranscriptUpdate();
      }
    } else if (env.type === "graphs") {
      transcript.applyGraphs(env.graphs, env.seq);
    } else if (env.type === "sketch") {
      transcript.applySketch(env.sketch, env.seq);
    } else if (env.type === "docket") {
      transcript.applyDocket(env.docket, env.seq);
      if (
        useUiStore.getState().changesOpen &&
        !hasWorktreeChangesView(useTranscriptStore.getState().meta)
      ) {
        setSubpageOpen(false);
      } else {
        useWorktreeStore.getState().scheduleChangesRefresh();
      }
    } else if (env.type === "coordination") {
      transcript.applyCoordination(env.coordination, env.seq);
    } else if (env.type === "session_settings") {
      transcript.applySessionSettings(env.settings, env.seq);
    } else if (env.type === "run") {
      const wasRunning = Boolean(transcript.meta?.running);
      if (env.running) {
        pendingReasoning.length = 0;
        lastReasoningSummary = "";
      }
      transcript.applyRun(env, env.seq);
      reconcileSendFeedback(sessionId);
      if (live() && wasRunning && !env.running) {
        const name = getSessionName(
          sessionId,
          useBridgeStore.getState().sessions,
          useTranscriptStore.getState().meta,
        );
        useUiStore.getState().pushBackgroundAlert({
          sessionId,
          kind: env.failure ? "failed" : "done",
          title: env.failure
            ? `Run failed · ${name}`
            : `Run finished · ${name}`,
          body: env.failure?.message || "Ready for your next message.",
        });
      }
      if (!env.running) {
        useWorktreeStore.getState().scheduleChangesRefresh();
      }
    } else if (env.type === "tui_attached") {
      transcript.applyTuiAttached(env.tuiAttached, env.seq);
    }
  });
}

export async function selectSession(
  sessionId: string,
  navigation?: SessionNavigation,
): Promise<boolean> {
  const bridge = useBridgeStore.getState();
  const transcript = useTranscriptStore.getState();
  const switching = sessionId !== bridge.activeId;
  const cached = switching ? sessionCache.get(sessionId) : undefined;
  const fullHistory = !switching && transcript.showingFullHistory;

  if (switching) {
    flushActiveDeltas?.();
    const currentSnap = useTranscriptStore.getState().toSnapshot();
    if (currentSnap && !bridge.needsSnapshot) {
      rememberRecentSnapshot(currentSnap);
    }
    closeModelPicker();
    closeSketchGraph();
  }

  stopSessionSync();

  const replayCached = Boolean(cached && cached.ownerId !== "history");
  const request = { sessionId, controller: new AbortController() };
  bridge.setSessionRequest(replayCached ? null : request);
  bridge.setSessionError(null);

  if (cached) {
    bridge.setNeedsSnapshot(true);
    showSessionSnapshot(cached, navigation);
  }

  if (replayCached && cached) {
    connectSse(cached, { fromCache: true });
    prefetchSessionSnapshots();
    return true;
  }

  let res:
    | { ok: boolean; status: number; data: BridgeSnapshot & { error?: string } }
    | undefined;
  try {
    const prefetch = !fullHistory
      ? sessionPrefetches.get(sessionId)
      : undefined;
    if (prefetch) res = await prefetch;
    if (!res && !request.controller.signal.aborted) {
      res = await api<BridgeSnapshot & { error?: string }>(
        snapshotUrl(sessionId, fullHistory),
        { signal: request.controller.signal },
      );
    }
  } catch {
    // A superseded request is ignored below, including when aborting it rejects fetch.
  }

  if (useBridgeStore.getState().sessionRequest !== request) return false;
  useBridgeStore.getState().setSessionRequest(null);

  const loaded = Boolean(res?.ok && res.data?.sessionId === sessionId);
  if (loaded && res) {
    const unchanged =
      cached && JSON.stringify(res.data) === JSON.stringify(cached);
    showSessionSnapshot(unchanged ? cached : res.data, navigation);
    sessionCache.delete(sessionId);
    useBridgeStore.getState().setNeedsSnapshot(false);
  } else {
    if (res?.status === 401 || res?.status === 403 || res?.status === 404) {
      sessionCache.delete(sessionId);
      if (useTranscriptStore.getState().meta?.sessionId === sessionId) {
        useTranscriptStore.getState().loadSnapshot(null);
        useBridgeStore.getState().setNeedsSnapshot(true);
      }
    }
    if (
      navigation === "traverse" &&
      useTranscriptStore.getState().meta?.sessionId !== sessionId
    ) {
      showSessionSnapshot(null);
      useBridgeStore.getState().setNeedsSnapshot(false);
    }
    const message = res
      ? res.data?.error || "Try again."
      : "Check your connection and try again.";
    useBridgeStore.getState().setSessionError({
      sessionId,
      message,
      navigation,
    });
  }

  const finalSnap = useTranscriptStore.getState().toSnapshot();
  if (finalSnap && !useBridgeStore.getState().needsSnapshot) {
    connectSse(finalSnap);
    useWorktreeStore.getState().scheduleChangesRefresh();
  }
  prefetchSessionSnapshots();
  return loaded;
}

export async function loadEarlierMessages(): Promise<void> {
  const bridge = useBridgeStore.getState();
  const transcript = useTranscriptStore.getState();
  const meta = transcript.meta;
  const token = transcript.snapshotToken;
  if (!meta || !getActionSessionId(bridge) || earlierRequest) return;

  const request = new AbortController();
  earlierRequest = request;
  transcript.setLoadingEarlier(true);
  try {
    const res = await api<BridgeSnapshot>(snapshotUrl(meta.sessionId, true), {
      signal: request.signal,
    });
    const latest = useTranscriptStore.getState();
    if (latest.snapshotToken !== token || request.signal.aborted) return;
    if (!res.ok || res.data?.sessionId !== meta.sessionId) {
      useUiStore
        .getState()
        .showToast("Couldn't load earlier messages. Try again.");
      return;
    }
    const firstId = latest.entryOrder[0];
    const first = res.data.entries.findIndex((entry) => entry.id === firstId);
    if (res.data.ownerId !== meta.ownerId || first < 0) {
      useUiStore
        .getState()
        .showToast(
          "The conversation changed. Reload it to see earlier messages.",
        );
      return;
    }
    const liveInteractions = new Map<string, BridgeInteraction>(
      latest.interactionOrder
        .map((id) => latest.interactionsById[id])
        .filter((item): item is BridgeInteraction => Boolean(item))
        .map((item) => [item.callId, item]),
    );
    const earlierEntries = res.data.entries.slice(0, first);
    // Keep the host's request order and use newer state from the live view.
    const historyInteractions = res.data.interactions.map((item) => {
      const current = liveInteractions.get(item.callId);
      liveInteractions.delete(item.callId);
      return current ?? item;
    });
    const mergedInteractions = [
      ...historyInteractions,
      ...liveInteractions.values(),
    ];
    capturePrependScrollAnchor();
    latest.prependEarlierMessages(earlierEntries, mergedInteractions);
  } catch {
    if (!request.signal.aborted) {
      useUiStore
        .getState()
        .showToast("Couldn't load earlier messages. Try again.");
    }
  } finally {
    if (earlierRequest === request) earlierRequest = null;
    useTranscriptStore.getState().setLoadingEarlier(false);
  }
}

export async function bootstrap(): Promise<void> {
  useUiStore.getState().initPreferences();
  const me = await api<AuthMePayload>("/api/auth/me");
  if (!me.ok) return;
  useUiStore.getState().setPairOpen(false);
  useBridgeStore.getState().setAuthInfo({
    device: me.data.device,
    host: me.data.host,
    workspaces: me.data.workspaces || [],
    commands: me.data.commands || [],
  });

  const sessRes = await api<{ sessions?: BridgeSessionSummary[] }>(
    "/api/sessions",
  );
  if (useBridgeStore.getState().device) connectSessionDirectory();
  if (sessRes.ok) {
    setSessionDirectory(sessRes.data.sessions || [], false);
    const sessionId = initialSessionId();
    if (sessionId) {
      await selectSession(sessionId, "replace");
    }
  }
}

export async function pairDevice(
  code: string,
  deviceName: string,
): Promise<boolean> {
  const ui = useUiStore.getState();
  const res = await api<{ error?: string }>("/api/pair/exchange", {
    method: "POST",
    body: JSON.stringify({ code, deviceName }),
  });
  if (!res.ok) {
    ui.setPairError(res.data.error || "Pairing failed");
    return false;
  }
  ui.setPairError("");
  ui.setPairOpen(false);
  ui.showToast("Device paired");
  await bootstrap();
  return true;
}

export function handlePopState(): void {
  const sid = sessionIdFromUrl();
  const bridge = useBridgeStore.getState();
  const meta = useTranscriptStore.getState().meta;
  bridge.setRestoredEmptyRoute(!sid);
  if (sid && !bridge.sessionRequest && sid === meta?.sessionId) return;

  useUiStore.getState().setMobileDrawerOpen(false);
  setSubpageOpen(false);
  if (sid) {
    void selectSession(sid, "traverse");
    return;
  }
  flushActiveDeltas?.();
  const currentSnap = useTranscriptStore.getState().toSnapshot();
  if (currentSnap && !bridge.needsSnapshot) {
    rememberRecentSnapshot(currentSnap);
  }
  stopSessionSync();
  closeModelPicker();
  closeSketchGraph();
  showSessionSnapshot(null);
  bridge.setNeedsSnapshot(false);
  bridge.setSessionError(null);
}

export async function submitSlashCommand(
  sid: string,
  text: string,
  draft?: string,
  onError: (message: string) => void = (message) =>
    showSessionToast(sid, message),
  { showOutput = false }: { showOutput?: boolean } = {},
): Promise<boolean> {
  const bridge = useBridgeStore.getState();
  const composer = useComposerStore.getState();
  if (getActionSessionId(bridge) !== sid || composer.sendingSessions[sid]) {
    return false;
  }
  const wasOffline =
    !bridge.online || useTranscriptStore.getState().meta?.ownerId === "history";
  composer.setSending(sid, true);
  closeModelPicker();
  try {
    const res = await requestSlashCommand(sid, text);
    if (!res.ok) {
      onError(res.data.error || "Command failed");
      return false;
    }
    const modelMatch = /^\/models\s+(\S+)$/.exec(text.trim());
    if (modelMatch?.[1]) {
      useUiStore.getState().setLastSelectedModel(modelMatch[1]);
    }
    if (draft !== undefined || showOutput) {
      if (res.data.output) {
        useComposerStore.getState().setCommandFeedback(sid, {
          output: res.data.output,
          permissions:
            text === "/permission" ? res.data.permissions : undefined,
        });
      } else if (draft !== undefined) {
        useComposerStore.getState().clearCommandFeedback(sid);
      }
    }
    if (
      draft !== undefined &&
      useComposerStore.getState().drafts[sid] === draft
    ) {
      useComposerStore.getState().deleteDraft(sid);
    }
    if (wasOffline && getActionSessionId(useBridgeStore.getState()) === sid) {
      await selectSession(sid);
    }
    return true;
  } catch {
    onError("Couldn't confirm the command ran. Check your connection.");
    return false;
  } finally {
    useComposerStore.getState().setSending(sid, false);
  }
}

export async function submitSessionAction<
  T extends { error?: string } = { error?: string },
>(
  sid: string | null | undefined,
  path: string,
  init: RequestInit,
  options: {
    success?: string;
    failure: string;
    conflict?:
      string | ((res: { ok: boolean; status: number; data: T }) => string);
    notFound?:
      string | ((res: { ok: boolean; status: number; data: T }) => string);
  },
) {
  if (!sid || getActionSessionId(useBridgeStore.getState()) !== sid)
    return null;
  try {
    const res = await api<T>(
      `/api/sessions/${encodeURIComponent(sid)}${path}`,
      init,
    );
    if (res.status === 409 && options.conflict) {
      showSessionToast(
        sid,
        typeof options.conflict === "function"
          ? options.conflict(res)
          : options.conflict,
      );
      if (getActionSessionId(useBridgeStore.getState()) === sid) {
        void selectSession(sid);
      }
    } else if (res.status === 404 && options.notFound) {
      showSessionToast(
        sid,
        typeof options.notFound === "function"
          ? options.notFound(res)
          : options.notFound,
      );
      if (getActionSessionId(useBridgeStore.getState()) === sid) {
        void selectSession(sid);
      }
    } else if (!res.ok) {
      showSessionToast(sid, res.data.error || options.failure);
    } else if (options.success) {
      showSessionToast(sid, options.success);
    }
    return res;
  } catch {
    showSessionToast(sid, `${options.failure}. Check your connection.`);
    return null;
  }
}

export function submitInteraction(
  sid: string,
  interaction: BridgeInteraction,
  payload: unknown,
) {
  const approval = interaction.kind === "approval";
  return submitSessionAction(
    sid,
    `/interactions/${encodeURIComponent(interaction.callId)}`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    {
      failure: approval ? "Couldn't submit approval" : "Couldn't submit answer",
      conflict: approval
        ? "Approval resolved on another device"
        : "Answer submitted on another device",
    },
  );
}

export async function uploadImages(
  sid: string | null,
  files: File[],
): Promise<void> {
  if (!sid) return;
  const url = `/api/sessions/${encodeURIComponent(sid)}/attachments`;
  for (const file of files) {
    try {
      const res = await api<{
        attachment?: BridgeAttachmentMeta;
        error?: string;
      }>(url, {
        method: "POST",
        headers: {
          "Content-Type": file.type || "image/png",
          "X-File-Name": encodeURIComponent(file.name || "image.png"),
        },
        body: file,
      });
      if (!res.ok || !res.data.attachment) {
        showSessionToast(sid, res.data.error || `Couldn't upload ${file.name}`);
        continue;
      }
      const meta = res.data.attachment;
      useComposerStore.getState().addPendingImage(sid, {
        ...meta,
        url: `${url}/${encodeURIComponent(meta.id)}`,
      });
    } catch {
      showSessionToast(
        sid,
        `Couldn't upload ${file.name}. Check your connection.`,
      );
    }
  }
}

export async function deliverQueuedMessages(sid: string | null): Promise<void> {
  const bridge = useBridgeStore.getState();
  const composer = useComposerStore.getState();
  if (
    !sid ||
    getActionSessionId(bridge) !== sid ||
    !bridge.online ||
    composer.mailboxPending[sid]
  ) {
    return;
  }
  composer.setMailboxPending(sid, true);
  try {
    const res = await submitSessionAction(
      sid,
      "/mailbox/deliver",
      { method: "POST" },
      { success: "Delivery requested", failure: "Couldn't request delivery" },
    );
    if (
      res?.status === 409 &&
      res.data?.error === "No queued messages to send." &&
      getActionSessionId(useBridgeStore.getState()) === sid
    ) {
      void selectSession(sid);
    }
  } finally {
    useComposerStore.getState().setMailboxPending(sid, false);
  }
}

export async function withdrawQueuedMessage(
  sid: string | null,
  target: BridgeQueuedMessage | undefined,
): Promise<void> {
  const bridge = useBridgeStore.getState();
  const composer = useComposerStore.getState();
  if (
    !sid ||
    !target ||
    getActionSessionId(bridge) !== sid ||
    !bridge.online ||
    composer.mailboxPending[sid]
  ) {
    return;
  }
  composer.setMailboxPending(sid, true);
  try {
    const res = await submitSessionAction(
      sid,
      `/mailbox/${encodeURIComponent(target.id)}`,
      { method: "DELETE" },
      {
        success: "Queued message withdrawn",
        failure: "Couldn't withdraw message",
        notFound: "Queued message was already sent or withdrawn",
      },
    );
    if (res?.ok) {
      const currentDraft = useComposerStore.getState().drafts[sid] || "";
      if (target.text && !currentDraft.trim()) {
        useComposerStore.getState().setDraft(sid, target.text);
      }
    } else if (
      res?.status === 404 &&
      useTranscriptStore.getState().meta?.sessionId === sid
    ) {
      useTranscriptStore.getState().removeQueuedItem(target.id);
    }
  } finally {
    useComposerStore.getState().setMailboxPending(sid, false);
  }
}

export async function submitComposerForm(): Promise<void> {
  const bridge = useBridgeStore.getState();
  const composer = useComposerStore.getState();
  const transcript = useTranscriptStore.getState();
  const sid = getActionSessionId(bridge);
  if (!sid || composer.composingDraft || composer.sendingSessions[sid]) return;

  const draft = composer.drafts[sid] || "";
  const images = composer.pendingImages[sid] || [];
  const hasContent = Boolean(draft.trim() || images.length > 0);
  const canStop = Boolean(transcript.meta?.running && !hasContent);

  if (canStop) {
    await submitSessionAction(
      sid,
      "/cancel",
      { method: "POST" },
      { success: "Stop requested", failure: "Couldn't request a stop" },
    );
    return;
  }

  const text = draft.trim();
  if (text === "/") return;
  if (/^\/sketch\s+graph$/i.test(text)) {
    openSketchGraph(sid);
    return;
  }
  if (text === "/new" || text === "/sessions" || text === "/models") {
    composer.deleteDraft(sid);
    if (text === "/new") openNewSession();
    else if (text === "/sessions")
      useUiStore.getState().setMobileDrawerOpen(true);
    else void openModelPicker(sid);
    return;
  }
  if (/^\/[a-z][\w-]*(?:\s|$)/i.test(text)) {
    await submitSlashCommand(sid, text, draft);
    return;
  }
  const attachments = images.map((image) => image.id);
  if (!text && !attachments.length) return;

  composer.setSending(sid, true);
  let feedback: SendFeedbackEntry | undefined;
  try {
    // getRandomValues also works on the Bridge's plain HTTP LAN origin.
    const messageId = Array.from(
      crypto.getRandomValues(new Uint8Array(16)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    feedback = { id: messageId, timer: null };
    useComposerStore.getState().setSendFeedback(sid, feedback);
    useUiStore.getState().requestPinTranscript();
    const res = await api<{ error?: string }>(
      `/api/sessions/${encodeURIComponent(sid)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          text: text.replace(/^\/\//, "/"),
          attachments,
          client_msg_id: messageId,
          origin: window.innerWidth < 921 ? "mobile" : "desktop",
        }),
      },
    );
    if (!res.ok) {
      showSessionToast(sid, res.data.error || "Couldn't send message");
      return;
    }

    if (useComposerStore.getState().sendFeedback[sid] === feedback) {
      // Older hosts can acknowledge without echoing the client message ID.
      const capturedFeedback = feedback;
      capturedFeedback.timer = setTimeout(() => {
        useComposerStore.getState().clearSendFeedback(sid, capturedFeedback);
      }, 3000);
    }
    if (text) useComposerStore.getState().setLastUserSent(sid, text);
    if (useComposerStore.getState().drafts[sid] === draft) {
      useComposerStore.getState().deleteDraft(sid);
    }
    if (attachments.length) {
      useComposerStore.getState().removePendingImages(sid, attachments);
    }
  } catch {
    showSessionToast(
      sid,
      "Couldn't confirm delivery. Check your connection. Your draft is saved.",
    );
  } finally {
    useComposerStore.getState().setSending(sid, false);
    if (feedback && feedback.timer === null) {
      useComposerStore.getState().clearSendFeedback(sid, feedback);
    }
  }
}

export function cycleComposerSpeed(): void {
  const sid = getActionSessionId(useBridgeStore.getState());
  if (!sid) return;
  const speed = composerSpeed(useTranscriptStore.getState().meta?.serviceTier);
  void submitSlashCommand(sid, `/fast ${SPEED_MODES[speed].command}`);
}

const SHOW_WORKTREE_COMMAND_OUTPUT = new Set([
  "status",
  "inbox",
  "accept",
  "ready",
  "sync",
  "undo",
]);

export function runWorktreeCommand(command: string): void {
  const sid = getActionSessionId(useBridgeStore.getState());
  useUiStore.getState().setDocketMenuOpen(false);
  if (!sid) return;
  useComposerStore.getState().clearCommandFeedback(sid);
  const subcommand = command.trim().split(/\s+/)[0] ?? "";
  void submitSlashCommand(sid, `/worktree ${command}`, undefined, undefined, {
    showOutput: SHOW_WORKTREE_COMMAND_OUTPUT.has(subcommand),
  });
}

export async function openSessionWorktreeChanges(
  sessionId: string,
): Promise<void> {
  const activeId = useBridgeStore.getState().activeId;
  if (activeId !== sessionId) {
    await selectSession(sessionId, "push");
  }
  if (
    useBridgeStore.getState().activeId === sessionId &&
    hasWorktreeChangesView(useTranscriptStore.getState().meta)
  ) {
    setSubpageOpen(true, true);
  }
}

// --- Sketch dialog ---

export function openSketchGraph(sid: string | null): void {
  const bridge = useBridgeStore.getState();
  const meta = useTranscriptStore.getState().meta;
  if (!sid || getActionSessionId(bridge) !== sid || meta?.sessionId !== sid) {
    return;
  }
  if (useUiStore.getState().sketchDialog?.open) return;
  useUiStore.getState().openSketchDialog(sid);
}

export function closeSketchGraph(): void {
  useUiStore.getState().closeSketchDialog();
}

export function toggleSketchMode(): void {
  const dialog = useUiStore.getState().sketchDialog;
  const meta = useTranscriptStore.getState().meta;
  if (!dialog) return;
  const sid = dialog.sid;
  const supported = useBridgeStore
    .getState()
    .commands.some(({ name }) => name === "sketch");
  if (
    !supported ||
    meta?.running ||
    useComposerStore.getState().sendingSessions[sid]
  ) {
    return;
  }
  useUiStore.getState().setSketchError(sid, "");
  void submitSlashCommand(
    sid,
    meta?.sketch?.active ? "/sketch off" : "/sketch",
    undefined,
    (message) => {
      const latestDialog = useUiStore.getState().sketchDialog;
      if (latestDialog && latestDialog.sid === sid) {
        useUiStore.getState().setSketchError(sid, message);
      } else {
        showSessionToast(sid, message);
      }
    },
  );
}

// --- Model & effort picker ---

export function closeModelPicker(restoreFocus = false): boolean {
  const wasOpen = Boolean(useUiStore.getState().modelPicker?.open);
  modelPickerAbort?.abort();
  modelPickerAbort = null;
  useUiStore.getState().setModelPicker(null);
  if (restoreFocus && wasOpen) {
    document.getElementById("btn-model")?.focus({ preventScroll: true });
  }
  return wasOpen;
}

export async function openModelPicker(sid: string | null): Promise<void> {
  const bridge = useBridgeStore.getState();
  if (
    !sid ||
    getActionSessionId(bridge) !== sid ||
    useComposerStore.getState().sendingSessions[sid]
  ) {
    return;
  }
  closeModelPicker();
  useUiStore.getState().setComposerActionsOpen(false);

  const controller = new AbortController();
  modelPickerAbort = controller;
  useUiStore.getState().setModelPicker({
    open: true,
    sid,
    status: "Loading models…",
    models: [],
    loaded: false,
  });

  try {
    const res = await requestSlashCommand(sid, "/models", controller.signal);
    if (modelPickerAbort !== controller) return;
    if (!res.ok || !res.data.models?.length) {
      useUiStore.getState().updateModelPicker({
        status: res.data.error || res.data.output || "No models available.",
        models: [],
        loaded: true,
      });
      return;
    }
    const current = useTranscriptStore.getState().meta?.model;
    const models = Array.from(
      new Set([current, ...res.data.models].filter(Boolean) as string[]),
    );
    useUiStore.getState().updateModelPicker({
      status: "",
      models,
      loaded: true,
    });
  } catch {
    if (modelPickerAbort === controller) {
      useUiStore.getState().updateModelPicker({
        status: "Couldn't load models. Check your connection.",
        models: [],
        loaded: true,
      });
    }
  }
}

export async function selectFromModelPicker(
  sid: string,
  value: string,
  current: string | undefined,
  command: "/models" | "/effort",
): Promise<void> {
  const picker = useUiStore.getState().modelPicker;
  if (!picker || picker.sid !== sid) return;
  closeModelPicker(true);
  if (value !== current) {
    await submitSlashCommand(sid, `${command} ${value}`);
  } else if (command === "/models") {
    useUiStore.getState().setLastSelectedModel(value);
  }
}

// --- Devices sheet ---

export async function openDevicesSheet(): Promise<void> {
  const res = await api<{
    host?: string;
    url?: string;
    bindHost?: string;
    loopbackOnly?: boolean;
    pairingCode?: string;
    devices?: DeviceSummary[];
  }>("/api/devices");
  if (!res.ok) return;
  const host = res.data.host ?? "";
  const url =
    res.data.url ?? (host ? `http://${host}` : window.location.origin);
  const loopbackOnly =
    res.data.loopbackOnly ??
    /^(?:127\.|localhost(?::|$))/i.test(res.data.bindHost ?? host);
  useUiStore.getState().setDevicesSheet(true, host, res.data.devices ?? [], {
    url,
    loopbackOnly,
    pairingCode: res.data.pairingCode ?? "",
  });
}

export async function revokeDevice(deviceId: string): Promise<void> {
  const del = await api(`/api/devices/${encodeURIComponent(deviceId)}`, {
    method: "DELETE",
  });
  if (del.ok) {
    useUiStore
      .getState()
      .showToast("Device access revoked. Device disconnected.");
    await openDevicesSheet();
  }
}

export async function requestPairingCode(): Promise<void> {
  const res = await api<{ code?: string }>("/api/pair/code", {
    method: "POST",
  });
  if (res.ok && res.data.code) {
    useUiStore.getState().showToast(`Pairing code · ${res.data.code}`);
  }
}

// --- New session sheet & workspace browser ---

export async function browseWorkspace(
  trail: string[],
  { showLoadingLocation = false }: { showLoadingLocation?: boolean } = {},
): Promise<void> {
  const ui = useUiStore.getState();
  if (ui.newSessionCreating) return;
  workspaceRequest?.abort();
  const directory = trail.at(-1);

  if (!directory) {
    workspaceRequest = null;
    const folders = useBridgeStore
      .getState()
      .workspaces.map((path) => ({ name: path, path }));
    ui.setWorkspaceBrowser({
      trail: [],
      location: "Authorized folders",
      folders,
      status: folders.length ? "" : "No authorized folders",
      loading: false,
    });
    return;
  }

  const request = new AbortController();
  workspaceRequest = request;
  const loading = "Loading folders…";
  if (showLoadingLocation) {
    ui.setWorkspaceBrowser({
      location: directory,
      folders: [],
      status: loading,
      loading: true,
    });
  } else {
    ui.setWorkspaceBrowser({ status: loading, loading: true });
  }

  try {
    const result = await api<{
      path?: string;
      directories?: Array<{ name: string; path: string }>;
      error?: string;
    }>(`/api/workspaces?path=${encodeURIComponent(directory)}`, {
      signal: request.signal,
    });
    if (workspaceRequest !== request) return;
    if (!result.ok || !result.data.path) {
      useUiStore.getState().setWorkspaceBrowser({
        status: result.data.error || "Couldn't open this folder",
      });
      return;
    }
    const resolvedTrail = [...trail.slice(0, -1), result.data.path];
    const directories = result.data.directories ?? [];
    useUiStore.getState().setWorkspaceBrowser({
      trail: resolvedTrail,
      location: result.data.path,
      folders: directories,
      status: directories.length ? "" : "No subfolders",
    });
  } catch {
    if (workspaceRequest === request) {
      useUiStore
        .getState()
        .setWorkspaceBrowser({ status: "Couldn't load folders" });
    }
  } finally {
    if (workspaceRequest === request) {
      workspaceRequest = null;
      useUiStore.getState().setWorkspaceBrowser({ loading: false });
    }
  }
}

export function openNewSession(): void {
  const ui = useUiStore.getState();
  if (ui.newSessionCreating) return;
  ui.setNewSessionWorktree(false);
  ui.setWorkspaceBrowser({ trail: [] });
  ui.setNewSessionOpen(true);
  ui.setMobileDrawerOpen(false);
  const workspaces = useBridgeStore.getState().workspaces;
  const initialTrail = workspaces.length === 1 ? [workspaces[0]!] : [];
  void browseWorkspace(initialTrail, { showLoadingLocation: true });
}

export function closeNewSession(): void {
  const ui = useUiStore.getState();
  if (ui.newSessionCreating) return;
  workspaceRequest?.abort();
  workspaceRequest = null;
  ui.setWorkspaceBrowser({ loading: false });
  ui.setNewSessionOpen(false);
}

export async function createNewSession(): Promise<void> {
  const ui = useUiStore.getState();
  const workspace = ui.workspaceTrail.at(-1);
  if (!workspace || workspaceRequest || ui.newSessionCreating) return;
  const runtime = ui.newSessionRuntime;
  const worktree = ui.newSessionWorktree;

  ui.setNewSessionCreating(true);
  try {
    const payload = worktree
      ? { workspace, runtime, worktree: true }
      : { workspace, runtime };
    const res = await api<{
      snapshot?: { sessionId: string };
      error?: string;
    }>("/api/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!res.ok || !res.data.snapshot) {
      useUiStore
        .getState()
        .showToast(res.data.error || "Couldn't create session");
      return;
    }
    useUiStore.getState().setWorkspaceBrowser({ trail: [] });
    useUiStore.getState().setNewSessionOpen(false);
    const sessRes = await api<{ sessions?: BridgeSessionSummary[] }>(
      "/api/sessions",
    );
    if (sessRes.ok) {
      setSessionDirectory(sessRes.data.sessions || [], true);
    }
    if (await selectSession(res.data.snapshot.sessionId, "push")) {
      const docket = useTranscriptStore.getState().meta?.docket;
      useUiStore
        .getState()
        .showToast(
          worktree
            ? docket?.stage === "Work"
              ? "Worktree ready"
              : docket
                ? "Choose a workspace to continue"
                : "Session opened in the current checkout"
            : runtime === "docker"
              ? "Docker session ready"
              : "Local sandbox session ready",
        );
    }
  } catch {
    useUiStore
      .getState()
      .showToast("Couldn't complete the new session request");
  } finally {
    useUiStore.getState().setNewSessionCreating(false);
  }
}

export function resetBridgeRuntime(): void {
  stopSessionSync();
  directorySource?.close();
  directorySource = null;
  modelPickerAbort?.abort();
  modelPickerAbort = null;
  workspaceRequest?.abort();
  workspaceRequest = null;
  sessionCache.clear();
  sessionPrefetches.clear();
  prefetchAttempts.clear();
  reloadedOwnerMismatch = null;
  useBridgeStore.getState().reset();
  useTranscriptStore.getState().reset();
  useComposerStore.getState().reset();
  useWorktreeStore.getState().reset();
  useSessionChangesStore.getState().reset();
  useSessionFilesStore.getState().reset();
  useUiStore.getState().reset();
  setUnauthorizedHandler(handleUnauthorized);
}
