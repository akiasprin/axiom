import {
  useVirtualizer,
  useWindowVirtualizer,
  type ReactVirtualizer,
  type Virtualizer,
} from "@tanstack/react-virtual";
import {
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { BridgeEntry, BridgeInteraction } from "../../types.ts";
import { loadEarlierMessages } from "../../api/sync.ts";
import { useMobileViewportMode } from "../../hooks/useMobileViewportMode.ts";
import { transcriptScroller } from "../../lib/format.ts";
import {
  restorePrependScrollAnchor,
  syncTranscriptScroll,
  updateMobileComposerDock,
} from "../../lib/scroll_controller.ts";
import { getActionSessionId, useBridgeStore } from "../../store/bridgeStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";
import { ErrorBoundary } from "../common/ErrorBoundary.tsx";
import {
  type AgentBridgeEntry,
  AssistantTurnCard,
  type TraceBridgeEntry,
} from "./AssistantTurnCard.tsx";
import { InteractionCard } from "./InteractionCard.tsx";
import { NoticeEntry } from "./NoticeEntry.tsx";
import {
  ReplyStatus,
  type ReplyStatusState,
  useReplyStatus,
} from "./ReplyStatus.tsx";
import { RunFailureCard } from "./RunFailureCard.tsx";
import { registerTranscriptScrollToEntry } from "./SessionSearchBar.tsx";
import styles from "./TranscriptStream.module.css";
import { UserEntry } from "./UserEntry.tsx";

export const VIRTUALIZE_THRESHOLD = 50;

type OrderedStreamItem =
  | { kind: "entry"; id: string }
  | { kind: "interaction"; id: string }
  | {
      kind: "turn";
      key: string;
      traceIds: string[];
      agentId: string | null;
      allEntryIds: string[];
      status?: ReplyStatusState;
    };

const TranscriptEntrySlot = memo(function TranscriptEntrySlot({
  id,
  sessionId,
  frozenEntry,
}: {
  id: string;
  sessionId: string;
  frozenEntry?: BridgeEntry;
}) {
  const storeEntry = useTranscriptStore((s) =>
    frozenEntry ? undefined : s.entriesById[id],
  );
  const entry = frozenEntry ?? storeEntry;
  const liveSeq = useTranscriptStore((s) =>
    frozenEntry ? 0 : (s.entryLiveSeq[id] ?? 0),
  );
  const highlighted = useUiStore((s) => s.highlightedEntryId === id);

  if (!entry) return null;
  const rawText = entry.kind === "user" ? entry.text : undefined;
  let content;
  switch (entry.kind) {
    case "user":
      content = (
        <UserEntry
          entry={entry}
          sessionId={sessionId}
          isLiveArrival={liveSeq > 0}
          highlighted={highlighted}
        />
      );
      break;
    case "notice":
      content = <NoticeEntry entry={entry} highlighted={highlighted} />;
      break;
    default:
      return null;
  }
  return (
    <ErrorBoundary
      label="message"
      rawText={rawText}
      resetKey={`${sessionId}:${id}`}
    >
      {content}
    </ErrorBoundary>
  );
});

const TranscriptTurnSlot = memo(function TranscriptTurnSlot({
  turnKey,
  traceIds,
  agentId,
  status,
  sessionId,
  frozenEntries,
  traceOpenPref,
  onToggleTrace,
}: {
  turnKey: string;
  traceIds: readonly string[];
  agentId: string | null;
  status?: ReplyStatusState;
  sessionId: string;
  frozenEntries?: Record<string, BridgeEntry>;
  traceOpenPref?: boolean;
  onToggleTrace: (anchorId: string, open: boolean) => void;
}) {
  const storeEntries = useTranscriptStore((s) =>
    frozenEntries ? undefined : s.entriesById,
  );
  const liveSeq = useTranscriptStore((s) =>
    frozenEntries || !agentId ? 0 : (s.entryLiveSeq[agentId] ?? 0),
  );
  const highlightedEntryId = useUiStore((s) => s.highlightedEntryId);
  const hideCompletedTools = useUiStore((s) => s.hideCompletedTools);

  const map = frozenEntries ?? storeEntries;
  if (!map) return null;

  const traceEntries: TraceBridgeEntry[] = [];
  for (const id of traceIds) {
    const entry = map[id];
    if (entry && (entry.kind === "reasoning" || entry.kind === "tools")) {
      traceEntries.push(entry);
    }
  }
  const rawAgent = agentId ? map[agentId] : undefined;
  const agentEntry: AgentBridgeEntry | undefined =
    rawAgent?.kind === "agent" ? rawAgent : undefined;

  if (traceEntries.length === 0 && !agentEntry) return null;

  return (
    <ErrorBoundary
      label="message"
      rawText={agentEntry?.text}
      resetKey={`${sessionId}:${turnKey}`}
    >
      <AssistantTurnCard
        sessionId={sessionId}
        traceEntries={traceEntries}
        agentEntry={agentEntry}
        status={status}
        liveSeq={liveSeq}
        highlightedEntryId={highlightedEntryId}
        hideCompletedTools={hideCompletedTools}
        traceOpenPref={traceOpenPref}
        onToggleTrace={onToggleTrace}
      />
    </ErrorBoundary>
  );
});

const TranscriptInteractionSlot = memo(function TranscriptInteractionSlot({
  callId,
  sessionId,
  frozenInteraction,
}: {
  callId: string;
  sessionId: string;
  frozenInteraction?: BridgeInteraction;
}) {
  const storeInteraction = useTranscriptStore((s) =>
    frozenInteraction ? undefined : s.interactionsById[callId],
  );
  const interaction = frozenInteraction ?? storeInteraction;
  if (!interaction) return null;
  return (
    <ErrorBoundary label="interaction" resetKey={`${sessionId}:${callId}`}>
      <InteractionCard interaction={interaction} sessionId={sessionId} />
    </ErrorBoundary>
  );
});

function VirtualRow({
  index,
  measureElement,
  children,
}: {
  index: number;
  measureElement: (node: Element | null) => void;
  children: ReactNode;
}) {
  return (
    <div ref={measureElement} data-index={index} className={styles.virtualRow}>
      {children}
    </div>
  );
}

interface VirtualListProps {
  items: readonly OrderedStreamItem[];
  sessionId: string;
  /** Keep the card's measured layout stable while the drawer is open. */
  frozen?: boolean;
  frozenEntries?: Record<string, BridgeEntry>;
  frozenInteractions?: Record<string, BridgeInteraction>;
  traceOpenMap: Record<string, boolean>;
  onToggleTrace: (anchorId: string, open: boolean) => void;
}

function transcriptVirtualOptions(
  items: readonly OrderedStreamItem[],
  sessionId: string,
  frozen = false,
) {
  return {
    count: items.length,
    estimateSize: () => 96,
    // While the reader is at the latest message, measured row heights and the
    // scroll adjustment are committed together instead of painting a jump.
    anchorTo: "end" as const,
    // Commit measured row positions and the track height with the scroll
    // adjustment, without waiting for another React render / paint.
    directDomUpdates: true,
    directDomUpdatesMode: "transform" as const,
    useCachedMeasurements: frozen,
    overscan: 8,
    measureElement: (
      el: Element,
      _entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<any, Element, any>,
    ) => {
      if (frozen) {
        const key = instance.options.getItemKey(instance.indexFromElement(el));
        const cached = instance.itemSizeCache.get(key);
        if (cached !== undefined) return cached;
      }
      const h = el.getBoundingClientRect().height;
      if (h > 0) return h;
      const child = el.firstElementChild as HTMLElement | null;
      if (child && getComputedStyle(child).display === "none") return 0;
      return 96;
    },
    getItemKey: (index: number) => {
      const item = items[index]!;
      if (item.kind === "turn") return `${sessionId}:${item.key}`;
      return `${sessionId}:${item.kind === "entry" ? "e" : "i"}:${item.id}`;
    },
  };
}

function VirtualizedTranscriptList(props: VirtualListProps) {
  return useMobileViewportMode() ? (
    <PageVirtualizedList {...props} />
  ) : (
    <ElementVirtualizedList {...props} />
  );
}

/** Desktop: the transcript column is its own scroll container. */
function ElementVirtualizedList({
  items,
  sessionId,
  frozen,
  frozenEntries,
  frozenInteractions,
  traceOpenMap,
  onToggleTrace,
}: VirtualListProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    ...transcriptVirtualOptions(items, sessionId, frozen),
    getScrollElement: () => transcriptScroller(),
  });
  return (
    <VirtualTrack
      trackRef={trackRef}
      virtualizer={virtualizer}
      items={items}
      sessionId={sessionId}
      frozenEntries={frozenEntries}
      frozenInteractions={frozenInteractions}
      traceOpenMap={traceOpenMap}
      onToggleTrace={onToggleTrace}
    />
  );
}

/**
 * Mobile: the page scrolls, and its scroll events reach window rather than
 * document.documentElement. Follow the window and offset rows by whatever
 * sits above the list (header, banners, "Load earlier messages").
 */
function PageVirtualizedList({
  items,
  sessionId,
  frozen,
  frozenEntries,
  frozenInteractions,
  traceOpenMap,
  onToggleTrace,
}: VirtualListProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const virtualizer = useWindowVirtualizer({
    ...transcriptVirtualOptions(items, sessionId, frozen),
    scrollMargin,
  });

  useLayoutEffect(() => {
    const track = trackRef.current;
    // The transcript has no layout while the mobile inspector replaces it, and
    // is scaled inside the drawer card while frozen.
    if (frozen || !track || track.getClientRects().length === 0) return;
    const next = Math.round(track.getBoundingClientRect().top + window.scrollY);
    if (next !== scrollMargin) setScrollMargin(next);
  });

  return (
    <VirtualTrack
      trackRef={trackRef}
      virtualizer={virtualizer}
      items={items}
      sessionId={sessionId}
      frozenEntries={frozenEntries}
      frozenInteractions={frozenInteractions}
      traceOpenMap={traceOpenMap}
      onToggleTrace={onToggleTrace}
    />
  );
}

function VirtualTrack<TScroll extends Element | Window>({
  trackRef,
  virtualizer,
  items,
  sessionId,
  frozenEntries,
  frozenInteractions,
  traceOpenMap,
  onToggleTrace,
}: VirtualListProps & {
  trackRef: RefObject<HTMLDivElement | null>;
  virtualizer: ReactVirtualizer<TScroll, Element>;
}) {
  const setTrackRef = useCallback(
    (node: HTMLDivElement | null) => {
      trackRef.current = node;
      virtualizer.containerRef(node);
    },
    [trackRef, virtualizer],
  );

  useLayoutEffect(() => {
    // The virtualizer owns track height and row transforms. Re-anchor after
    // its direct DOM writes, before the browser paints the updated layout.
    if (!trackRef.current) return;
    syncTranscriptScroll();
    updateMobileComposerDock();
  });

  useEffect(() => {
    registerTranscriptScrollToEntry((entryId) => {
      const idx = items.findIndex(
        (it) =>
          (it.kind === "entry" && it.id === entryId) ||
          (it.kind === "turn" && it.allEntryIds.includes(entryId)),
      );
      if (idx < 0) return false;
      virtualizer.scrollToIndex(idx, { align: "center" });
      return true;
    });
    return () => registerTranscriptScrollToEntry(null);
  }, [items, virtualizer]);

  return (
    <div
      ref={setTrackRef}
      className={styles.virtualTrack}
      data-virtualized="true"
    >
      {virtualizer.getVirtualItems().map((vRow) => {
        const item = items[vRow.index]!;
        return (
          <VirtualRow
            key={String(vRow.key)}
            index={vRow.index}
            measureElement={virtualizer.measureElement}
          >
            {item.kind === "turn" ? (
              <TranscriptTurnSlot
                turnKey={item.key}
                traceIds={item.traceIds}
                agentId={item.agentId}
                status={item.status}
                sessionId={sessionId}
                frozenEntries={frozenEntries}
                traceOpenPref={
                  traceOpenMap[item.traceIds[0] ?? item.agentId ?? ""]
                }
                onToggleTrace={onToggleTrace}
              />
            ) : item.kind === "entry" ? (
              <TranscriptEntrySlot
                id={item.id}
                sessionId={sessionId}
                frozenEntry={frozenEntries?.[item.id]}
              />
            ) : (
              <TranscriptInteractionSlot
                callId={item.id}
                sessionId={sessionId}
                frozenInteraction={frozenInteractions?.[item.id]}
              />
            )}
          </VirtualRow>
        );
      })}
    </div>
  );
}

export function TranscriptStream() {
  const hideCompletedTools = useUiStore((s) => s.hideCompletedTools);
  const sessionRequest = useBridgeStore((s) => s.sessionRequest);
  const sessionError = useBridgeStore((s) => s.sessionError);
  const canAct = useBridgeStore((s) => Boolean(getActionSessionId(s)));

  const meta = useTranscriptStore((s) => s.meta);
  const entryOrder = useTranscriptStore((s) => s.entryOrder);
  const entriesById = useTranscriptStore((s) => s.entriesById);
  const interactionOrder = useTranscriptStore((s) => s.interactionOrder);
  const interactionsById = useTranscriptStore((s) => s.interactionsById);
  const loadingEarlier = useTranscriptStore((s) => s.loadingEarlier);
  const prependedHistorySeq = useTranscriptStore((s) => s.prependedHistorySeq);
  const drawerActive = useUiStore((s) => s.mobileDrawerActive);

  // The page scroller exists before the transcript mounts, so a long session
  // can be virtualized on its very first render instead of flashing the full
  // non-virtualized list for one commit.
  const [scrollerHeight, setScrollerHeight] = useState(
    () => transcriptScroller()?.clientHeight || window.innerHeight || 0,
  );
  const [traceOpenMap, setTraceOpenMap] = useState<Record<string, boolean>>({});
  const onToggleTrace = useCallback((anchorId: string, open: boolean) => {
    if (!anchorId) return;
    setTraceOpenMap((prev) =>
      prev[anchorId] === open ? prev : { ...prev, [anchorId]: open },
    );
  }, []);

  useEffect(() => {
    setTraceOpenMap({});
  }, [meta?.sessionId]);

  useLayoutEffect(() => {
    const scrollEl = transcriptScroller();
    if (!scrollEl) {
      setScrollerHeight(0);
      return;
    }
    const updateHeight = () => {
      setScrollerHeight(scrollEl.clientHeight || 0);
    };
    updateHeight();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateHeight);
    ro.observe(scrollEl);
    return () => ro.disconnect();
  }, [meta?.sessionId]);

  useLayoutEffect(() => {
    if (prependedHistorySeq > 0) {
      restorePrependScrollAnchor();
      syncTranscriptScroll();
      updateMobileComposerDock();
    }
  }, [prependedHistorySeq]);

  const replyStatus = useReplyStatus();
  // Interleave interactions after their anchor entry (or top of stream if trimmed/null).
  const { items: orderedItems, standaloneStatus } = useMemo(() => {
    if (!meta) return { items: [], standaloneStatus: null };
    const entryIdSet = new Set(entryOrder);
    const entries: BridgeEntry[] = [];
    for (const id of entryOrder) {
      const entry = entriesById[id];
      if (entry) entries.push(entry);
    }

    const interactionsAfter = new Map<string | null, string[]>();
    for (const callId of interactionOrder) {
      const interaction: BridgeInteraction | undefined =
        interactionsById[callId];
      if (!interaction) continue;
      let anchor: string | null | undefined = interaction.afterEntryId;
      if (anchor === undefined) {
        // Older hosts may still identify the initiating tool by its call ID.
        const tool = entries.find(
          (entry) =>
            entry.kind === "tools" &&
            entry.items?.some((item) => item.callId === interaction.callId),
        );
        const requestedAt = Date.parse(interaction.ts);
        let fallbackId: string | undefined;
        if (!tool) {
          for (let i = entries.length - 1; i >= 0; i--) {
            const candidate = entries[i]!;
            if (
              Number.isNaN(requestedAt) ||
              Date.parse(candidate.ts) <= requestedAt
            ) {
              fallbackId = candidate.id;
              break;
            }
          }
        }
        anchor = tool?.id ?? fallbackId ?? null;
      }
      // A recent snapshot may include an interaction whose anchor was trimmed.
      const key = anchor && entryIdSet.has(anchor) ? anchor : null;
      const list = interactionsAfter.get(key);
      if (list) list.push(callId);
      else interactionsAfter.set(key, [callId]);
    }

    const rawItems: Array<{ kind: "entry" | "interaction"; id: string }> = [];
    for (const callId of interactionsAfter.get(null) ?? []) {
      rawItems.push({ kind: "interaction", id: callId });
    }
    for (const id of entryOrder) {
      rawItems.push({ kind: "entry", id });
      for (const callId of interactionsAfter.get(id) ?? []) {
        rawItems.push({ kind: "interaction", id: callId });
      }
    }

    // Fuse consecutive reasoning/tools trace entries into their following
    // assistant reply card (or a live trace-only card before the reply arrives).
    const result: OrderedStreamItem[] = [];
    // Anchor a turn to its preceding boundary. Either a trace or its reply may
    // arrive first, and adding the other must keep the mounted card and focus.
    const nextTurnKey = () => {
      const previous = result.at(-1);
      if (!previous) return "turn:first";
      return previous.kind === "turn"
        ? `turn:after-reply:${previous.agentId}`
        : `turn:after-${previous.kind}:${previous.id}`;
    };
    let pendingTraceIds: string[] = [];
    const flushPendingTrace = () => {
      if (pendingTraceIds.length === 0) return;
      result.push({
        kind: "turn",
        key: nextTurnKey(),
        traceIds: pendingTraceIds,
        agentId: null,
        allEntryIds: pendingTraceIds,
      });
      pendingTraceIds = [];
    };

    for (const item of rawItems) {
      if (item.kind === "interaction") {
        flushPendingTrace();
        result.push(item);
        continue;
      }
      const entry = entriesById[item.id];
      if (entry?.kind === "reasoning" || entry?.kind === "tools") {
        pendingTraceIds.push(item.id);
      } else if (entry?.kind === "agent") {
        const traceIds = pendingTraceIds;
        pendingTraceIds = [];
        result.push({
          kind: "turn",
          key: nextTurnKey(),
          traceIds,
          agentId: item.id,
          allEntryIds: [...traceIds, item.id],
        });
      } else {
        flushPendingTrace();
        result.push(item);
      }
    }
    flushPendingTrace();
    // Only the trailing trace without a reply belongs to the pending assistant turn.
    // Never reach back across a user message, notice or interaction.
    const tail = result.at(-1);
    if (
      tail?.kind === "turn" &&
      tail.agentId === null &&
      (replyStatus?.mode === "working" || replyStatus?.mode === "thinking")
    ) {
      tail.status = replyStatus;
      return { items: result, standaloneStatus: null };
    }
    return { items: result, standaloneStatus: replyStatus };
  }, [
    meta,
    entryOrder,
    entriesById,
    interactionOrder,
    interactionsById,
    replyStatus,
  ]);

  const sessionId = meta?.sessionId ?? "";
  // Live events and session switches can arrive while the drawer is open,
  // but the visible card is a snapshot. Freeze both item order and payloads
  // until its closing motion settles so the card never blanks mid-transition.
  const frozenSnapshotRef = useRef<{
    hasMeta: boolean;
    hasEarlierEntries: boolean;
    sessionId: string;
    items: readonly OrderedStreamItem[];
    standaloneStatus: ReplyStatusState | null;
    entriesById: Record<string, BridgeEntry>;
    interactionsById: Record<string, BridgeInteraction>;
  } | null>(null);
  if (drawerActive) {
    frozenSnapshotRef.current ??= {
      hasMeta: Boolean(meta),
      hasEarlierEntries: Boolean(meta?.hasEarlierEntries),
      sessionId,
      items: orderedItems,
      standaloneStatus,
      entriesById,
      interactionsById,
    };
  } else {
    frozenSnapshotRef.current = null;
  }
  const frozenSnapshot = drawerActive ? frozenSnapshotRef.current : null;
  const renderedHasMeta = frozenSnapshot
    ? frozenSnapshot.hasMeta
    : Boolean(meta);
  const renderedHasEarlier = frozenSnapshot
    ? frozenSnapshot.hasEarlierEntries
    : Boolean(meta?.hasEarlierEntries);
  const renderedSessionId = frozenSnapshot
    ? frozenSnapshot.sessionId
    : sessionId;
  const renderedItems = frozenSnapshot ? frozenSnapshot.items : orderedItems;
  const renderedStatus = frozenSnapshot
    ? frozenSnapshot.standaloneStatus
    : standaloneStatus;
  const shouldVirtualize =
    renderedItems.length > VIRTUALIZE_THRESHOLD && scrollerHeight > 0;

  return (
    <section
      className={
        hideCompletedTools ? "m-stream hide-completed-tools" : "m-stream"
      }
      id="m-stream"
      aria-live="polite"
    >
      {!renderedHasMeta ? (
        !sessionRequest && !sessionError ? (
          <div className="empty-state">
            <strong>No active session</strong>
            <span>
              Run axiom --bridge in your terminal, or choose New session.
            </span>
          </div>
        ) : null
      ) : (
        <>
          {renderedHasEarlier ? (
            <div className="earlier-messages">
              <button
                type="button"
                className="pill-btn"
                disabled={!canAct || loadingEarlier}
                data-session-action=""
                onClick={() => void loadEarlierMessages()}
              >
                {loadingEarlier
                  ? "Loading earlier messages…"
                  : "Load earlier messages"}
              </button>
            </div>
          ) : null}

          {shouldVirtualize ? (
            <VirtualizedTranscriptList
              items={renderedItems}
              sessionId={renderedSessionId}
              frozen={drawerActive}
              frozenEntries={frozenSnapshot?.entriesById}
              frozenInteractions={frozenSnapshot?.interactionsById}
              traceOpenMap={traceOpenMap}
              onToggleTrace={onToggleTrace}
            />
          ) : (
            renderedItems.map((item) =>
              item.kind === "turn" ? (
                <TranscriptTurnSlot
                  key={`${renderedSessionId}:${item.key}`}
                  turnKey={item.key}
                  traceIds={item.traceIds}
                  agentId={item.agentId}
                  status={item.status}
                  sessionId={renderedSessionId}
                  frozenEntries={frozenSnapshot?.entriesById}
                  traceOpenPref={
                    traceOpenMap[item.traceIds[0] ?? item.agentId ?? ""]
                  }
                  onToggleTrace={onToggleTrace}
                />
              ) : item.kind === "entry" ? (
                <TranscriptEntrySlot
                  key={`${renderedSessionId}:e:${item.id}`}
                  id={item.id}
                  sessionId={renderedSessionId}
                  frozenEntry={frozenSnapshot?.entriesById[item.id]}
                />
              ) : (
                <TranscriptInteractionSlot
                  key={`${renderedSessionId}:i:${item.id}`}
                  callId={item.id}
                  sessionId={renderedSessionId}
                  frozenInteraction={frozenSnapshot?.interactionsById[item.id]}
                />
              ),
            )
          )}

          {renderedStatus ? <ReplyStatus status={renderedStatus} /> : null}
          <RunFailureCard />
        </>
      )}
    </section>
  );
}
