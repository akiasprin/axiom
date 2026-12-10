import { create } from "zustand";
import type {
  BridgeDocketSnapshot,
  BridgeEntry,
  BridgeInteraction,
  BridgePlanSnapshot,
  BridgeQueuedMessage,
  BridgeRunFailure,
  BridgeSessionSettings,
  BridgeSketchSnapshot,
  BridgeSnapshot,
  BridgeTaskGraphSnapshot,
  BridgeTelemetry,
  BridgeWorktreeCoordSummary,
} from "../../../src/protocol_types.ts";
import { sameTranscriptData } from "../lib/format.ts";

export const REASONING_EXPANDED_KEY = "axiom_bridge_reasoning_expanded";
const REASONING_THOUGHT_LIMIT = 12;

export interface ReasoningThought {
  id: string;
  text: string;
  anchor: string | null;
}

export interface DismissedFailure {
  sessionId: string;
  reason: BridgeRunFailure["reason"];
  message: string;
}

export type SnapshotMeta = Omit<
  BridgeSnapshot,
  "entries" | "interactions" | "queued"
>;

let nextReasoningBlockId = 0;

function readStoredReasoningExpanded(): boolean {
  try {
    return localStorage.getItem(REASONING_EXPANDED_KEY) === "1";
  } catch {
    return false;
  }
}

// The host appends to one summary per model request and keeps only its tail.
function continuesThought(previous: string, next: string): boolean {
  return (
    next.startsWith(previous) ||
    (next.length > 3000 && previous.includes(next.slice(0, 80)))
  );
}

function latestAgentEntryId(
  entryOrder: string[],
  entriesById: Record<string, BridgeEntry>,
): string | null {
  for (let i = entryOrder.length - 1; i >= 0; i--) {
    const entry = entriesById[entryOrder[i]!];
    if (entry?.kind === "agent") return entry.id;
  }
  return null;
}

function updateReasoningLog(
  thoughts: ReasoningThought[],
  current: ReasoningThought | null,
  rawText: string | undefined,
  anchor: string | null,
): { thoughts: ReasoningThought[]; current: ReasoningThought | null } {
  const summary = rawText?.trim() ? rawText : "";
  if (summary === (current?.text ?? "")) {
    return { thoughts, current };
  }
  if (current && summary && continuesThought(current.text, summary)) {
    return {
      thoughts,
      current: { ...current, text: summary },
    };
  }
  const nextThoughts = current
    ? [...thoughts, current].slice(-REASONING_THOUGHT_LIMIT)
    : thoughts;
  const nextCurrent: ReasoningThought | null = summary
    ? {
        id: `reasoning-${++nextReasoningBlockId}`,
        text: summary,
        anchor,
      }
    : null;
  return { thoughts: nextThoughts, current: nextCurrent };
}

export interface TranscriptState {
  snapshotToken: number;
  meta: SnapshotMeta | null;
  entryOrder: string[];
  entriesById: Record<string, BridgeEntry>;
  entryLiveSeq: Record<string, number>;
  liveCounter: number;
  interactionOrder: string[];
  interactionsById: Record<string, BridgeInteraction>;
  queued: BridgeQueuedMessage[];
  showingFullHistory: boolean;
  loadingEarlier: boolean;
  prependedHistorySeq: number;
  reasoningThoughts: ReasoningThought[];
  currentReasoning: ReasoningThought | null;
  reasoningExpanded: boolean;
  dismissedFailure: DismissedFailure | null;
  animateFailureSeq: number;

  loadSnapshot: (snapshot: BridgeSnapshot | null) => void;
  toSnapshot: () => BridgeSnapshot | null;
  applyEntry: (
    entry: BridgeEntry,
    beforeEntryId: string | undefined,
    seq: number,
    live: boolean,
  ) => void;
  applyTextDeltas: (
    deltas: Map<string, { delta: string; animate: boolean }>,
  ) => void;
  applyReplyInterrupted: (
    entryId: string,
    pendingDelta: string | undefined,
    seq: number,
  ) => void;
  applyInteraction: (interaction: BridgeInteraction, seq: number) => void;
  applyMailbox: (queued: BridgeQueuedMessage[], seq: number) => void;
  removeQueuedItem: (messageId: string) => void;
  applyPlan: (plan: BridgePlanSnapshot | null, seq: number) => void;
  applyReasoningBatch: (summaries: string[], seq: number) => void;
  applyTelemetry: (telemetry: BridgeTelemetry, seq: number) => void;
  applyGraphs: (graphs: BridgeTaskGraphSnapshot[], seq: number) => void;
  applySketch: (sketch: BridgeSketchSnapshot, seq: number) => void;
  applyDocket: (docket: BridgeDocketSnapshot | null, seq: number) => void;
  applyCoordination: (
    coordination: BridgeWorktreeCoordSummary | null,
    seq: number,
  ) => void;
  applySessionSettings: (settings: BridgeSessionSettings, seq: number) => void;
  applyRun: (
    env: { running: boolean; title?: string; failure?: BridgeRunFailure },
    seq: number,
  ) => void;
  applyTuiAttached: (tuiAttached: boolean, seq: number) => void;
  setLoadingEarlier: (loading: boolean) => void;
  prependEarlierMessages: (
    earlierEntries: BridgeEntry[],
    mergedInteractions: BridgeInteraction[],
  ) => void;
  recordReasoning: (text?: string) => void;
  resetReasoning: () => void;
  setReasoningExpanded: (expanded: boolean) => void;
  dismissFailure: (failure: DismissedFailure) => void;
  reset: () => void;
}

function createInitialTranscriptData() {
  return {
    snapshotToken: 0,
    meta: null as SnapshotMeta | null,
    entryOrder: [] as string[],
    entriesById: {} as Record<string, BridgeEntry>,
    entryLiveSeq: {} as Record<string, number>,
    liveCounter: 0,
    interactionOrder: [] as string[],
    interactionsById: {} as Record<string, BridgeInteraction>,
    queued: [] as BridgeQueuedMessage[],
    showingFullHistory: false,
    loadingEarlier: false,
    prependedHistorySeq: 0,
    reasoningThoughts: [] as ReasoningThought[],
    currentReasoning: null as ReasoningThought | null,
    reasoningExpanded: readStoredReasoningExpanded(),
    dismissedFailure: null as DismissedFailure | null,
    animateFailureSeq: 0,
  };
}

export const useTranscriptStore = create<TranscriptState>((set, get) => ({
  ...createInitialTranscriptData(),

  loadSnapshot: (snapshot) => {
    const prev = get();
    if (!snapshot) {
      set({
        snapshotToken: prev.snapshotToken + 1,
        meta: null,
        entryOrder: [],
        entriesById: {},
        entryLiveSeq: {},
        interactionOrder: [],
        interactionsById: {},
        queued: [],
        showingFullHistory: false,
        loadingEarlier: false,
        reasoningThoughts: [],
        currentReasoning: null,
        dismissedFailure: null,
      });
      return;
    }

    const sameSession = prev.meta?.sessionId === snapshot.sessionId;
    const { entries, interactions, queued, ...restMeta } = snapshot;

    const nextEntriesById: Record<string, BridgeEntry> = {};
    const nextEntryOrder: string[] = [];
    for (const entry of entries) {
      nextEntryOrder.push(entry.id);
      const existing = sameSession ? prev.entriesById[entry.id] : undefined;
      nextEntriesById[entry.id] =
        existing && sameTranscriptData(existing, entry) ? existing : entry;
    }

    const nextInteractionsById: Record<string, BridgeInteraction> = {};
    const nextInteractionOrder: string[] = [];
    for (const interaction of interactions) {
      nextInteractionOrder.push(interaction.callId);
      const existing = sameSession
        ? prev.interactionsById[interaction.callId]
        : undefined;
      nextInteractionsById[interaction.callId] =
        existing && sameTranscriptData(existing, interaction)
          ? existing
          : interaction;
    }

    const baseThoughts = sameSession ? prev.reasoningThoughts : [];
    const baseCurrent = sameSession ? prev.currentReasoning : null;
    const anchor = latestAgentEntryId(nextEntryOrder, nextEntriesById);
    const reasoning = updateReasoningLog(
      baseThoughts,
      baseCurrent,
      restMeta.telemetry?.reasoningSummary,
      anchor,
    );

    set({
      snapshotToken: prev.snapshotToken + 1,
      meta: restMeta,
      entryOrder: nextEntryOrder,
      entriesById: nextEntriesById,
      entryLiveSeq: sameSession ? prev.entryLiveSeq : {},
      interactionOrder: nextInteractionOrder,
      interactionsById: nextInteractionsById,
      queued: queued.slice(),
      showingFullHistory: sameSession ? prev.showingFullHistory : false,
      loadingEarlier: false,
      reasoningThoughts: reasoning.thoughts,
      currentReasoning: reasoning.current,
      dismissedFailure: sameSession ? prev.dismissedFailure : null,
    });
  },

  toSnapshot: () => {
    const s = get();
    if (!s.meta) return null;
    return {
      ...s.meta,
      entries: s.entryOrder
        .map((id) => s.entriesById[id])
        .filter((e): e is BridgeEntry => Boolean(e)),
      interactions: s.interactionOrder
        .map((id) => s.interactionsById[id])
        .filter((item): item is BridgeInteraction => Boolean(item)),
      queued: s.queued.slice(),
    };
  },

  applyEntry: (entry, beforeEntryId, seq, live) =>
    set((s) => {
      if (!s.meta) return s;
      const exists = Object.hasOwn(s.entriesById, entry.id);
      let nextOrder = s.entryOrder;
      if (!exists) {
        const beforeIdx = beforeEntryId
          ? s.entryOrder.indexOf(beforeEntryId)
          : -1;
        nextOrder = s.entryOrder.slice();
        if (beforeIdx >= 0) nextOrder.splice(beforeIdx, 0, entry.id);
        else nextOrder.push(entry.id);
      }
      const prevEntry = s.entriesById[entry.id];
      const nextEntry =
        prevEntry && sameTranscriptData(prevEntry, entry) ? prevEntry : entry;
      const nextLiveCounter = live ? s.liveCounter + 1 : s.liveCounter;
      const nextEntryLiveSeq = live
        ? { ...s.entryLiveSeq, [entry.id]: nextLiveCounter }
        : s.entryLiveSeq;
      return {
        meta: { ...s.meta, seq },
        entryOrder: nextOrder,
        entriesById:
          nextEntry === prevEntry
            ? s.entriesById
            : { ...s.entriesById, [entry.id]: nextEntry },
        liveCounter: nextLiveCounter,
        entryLiveSeq: nextEntryLiveSeq,
      };
    }),

  applyTextDeltas: (deltas) =>
    set((s) => {
      if (!s.meta || deltas.size === 0) return s;
      let changed = false;
      let nextEntriesById: Record<string, BridgeEntry> | null = null;
      let nextLiveCounter = s.liveCounter;
      let nextEntryLiveSeq: Record<string, number> | null = null;
      for (const [entryId, { delta, animate }] of deltas) {
        const entry = (nextEntriesById ?? s.entriesById)[entryId];
        if (!entry || (entry.kind !== "agent" && entry.kind !== "reasoning")) {
          continue;
        }
        if (!nextEntriesById) nextEntriesById = { ...s.entriesById };
        nextEntriesById[entryId] = { ...entry, text: entry.text + delta };
        changed = true;
        if (animate) {
          if (!nextEntryLiveSeq) nextEntryLiveSeq = { ...s.entryLiveSeq };
          nextLiveCounter += 1;
          nextEntryLiveSeq[entryId] = nextLiveCounter;
        }
      }
      if (!changed || !nextEntriesById) return s;
      return {
        entriesById: nextEntriesById,
        liveCounter: nextLiveCounter,
        entryLiveSeq: nextEntryLiveSeq ?? s.entryLiveSeq,
      };
    }),

  applyReplyInterrupted: (entryId, pendingDelta, seq) =>
    set((s) => {
      if (!s.meta) return s;
      const entry = s.entriesById[entryId];
      if (!entry || entry.kind !== "agent") {
        return { meta: { ...s.meta, seq } };
      }
      const nextEntry: BridgeEntry = {
        ...entry,
        text: pendingDelta ? entry.text + pendingDelta : entry.text,
        streaming: false,
        interrupted: true,
      };
      return {
        meta: { ...s.meta, seq },
        entriesById: { ...s.entriesById, [entryId]: nextEntry },
      };
    }),

  applyInteraction: (interaction, seq) =>
    set((s) => {
      if (!s.meta) return s;
      const exists = Object.hasOwn(s.interactionsById, interaction.callId);
      const nextOrder = exists
        ? s.interactionOrder
        : [...s.interactionOrder, interaction.callId];
      const prev = s.interactionsById[interaction.callId];
      const next =
        prev && sameTranscriptData(prev, interaction) ? prev : interaction;
      return {
        meta: { ...s.meta, seq },
        interactionOrder: nextOrder,
        interactionsById:
          next === prev
            ? s.interactionsById
            : { ...s.interactionsById, [interaction.callId]: next },
      };
    }),

  applyMailbox: (queued, seq) =>
    set((s) => (s.meta ? { meta: { ...s.meta, seq }, queued } : s)),

  removeQueuedItem: (messageId) =>
    set((s) => ({
      queued: s.queued.filter((item) => item.id !== messageId),
    })),

  applyPlan: (plan, seq) =>
    set((s) =>
      s.meta ? { meta: { ...s.meta, seq, plan: plan ?? undefined } } : s,
    ),

  applyReasoningBatch: (summaries, seq) =>
    set((s) => {
      if (!s.meta || summaries.length === 0) return s;
      const anchor = latestAgentEntryId(s.entryOrder, s.entriesById);
      let thoughts = s.reasoningThoughts;
      let current = s.currentReasoning;
      for (const summary of summaries) {
        const updated = updateReasoningLog(thoughts, current, summary, anchor);
        thoughts = updated.thoughts;
        current = updated.current;
      }
      const last = summaries[summaries.length - 1]!;
      return {
        meta: {
          ...s.meta,
          seq: Math.max(s.meta.seq, seq),
          telemetry: { ...s.meta.telemetry, reasoningSummary: last },
        },
        reasoningThoughts: thoughts,
        currentReasoning: current,
      };
    }),

  applyTelemetry: (telemetryPatch, seq) =>
    set((s) => {
      if (!s.meta) return s;
      const previous = s.meta.telemetry;
      const telemetry: BridgeTelemetry = { ...previous, ...telemetryPatch };
      return {
        meta: { ...s.meta, seq: Math.max(s.meta.seq, seq), telemetry },
      };
    }),

  applyGraphs: (graphs, seq) =>
    set((s) => (s.meta ? { meta: { ...s.meta, seq, graphs } } : s)),

  applySketch: (sketch, seq) =>
    set((s) => (s.meta ? { meta: { ...s.meta, seq, sketch } } : s)),

  applyDocket: (docket, seq) =>
    set((s) =>
      s.meta
        ? {
            meta: {
              ...s.meta,
              seq,
              docket: docket ?? undefined,
              worktreeRole: docket
                ? "worktree"
                : s.meta.repository
                  ? "main"
                  : undefined,
            },
          }
        : s,
    ),

  applyCoordination: (coordination, seq) =>
    set((s) =>
      s.meta
        ? {
            meta: {
              ...s.meta,
              seq,
              coordination: coordination ?? undefined,
            },
          }
        : s,
    ),

  applySessionSettings: (settings, seq) =>
    set((s) => (s.meta ? { meta: { ...s.meta, ...settings, seq } } : s)),

  applyRun: (env, seq) =>
    set((s) => {
      if (!s.meta) return s;
      const startingRun = env.running && !s.meta.running;
      const nextTelemetry =
        startingRun && s.meta.telemetry?.reasoningSummary
          ? { ...s.meta.telemetry, reasoningSummary: "" }
          : s.meta.telemetry;
      const nextFailure = env.running ? undefined : env.failure;
      const shouldAnimate = Boolean(!env.running && nextFailure?.message);
      return {
        meta: {
          ...s.meta,
          seq,
          running: env.running,
          title: env.title !== undefined ? env.title : s.meta.title,
          failure: nextFailure,
          telemetry: nextTelemetry,
        },
        reasoningThoughts: startingRun ? [] : s.reasoningThoughts,
        currentReasoning: startingRun ? null : s.currentReasoning,
        dismissedFailure: null,
        animateFailureSeq: shouldAnimate
          ? s.animateFailureSeq + 1
          : s.animateFailureSeq,
      };
    }),

  applyTuiAttached: (tuiAttached, seq) =>
    set((s) => (s.meta ? { meta: { ...s.meta, seq, tuiAttached } } : s)),

  setLoadingEarlier: (loading) => set({ loadingEarlier: loading }),

  prependEarlierMessages: (earlierEntries, mergedInteractions) =>
    set((s) => {
      if (!s.meta) return s;
      const nextEntriesById = { ...s.entriesById };
      const earlierIds: string[] = [];
      for (const entry of earlierEntries) {
        earlierIds.push(entry.id);
        nextEntriesById[entry.id] = entry;
      }
      const nextInteractionsById: Record<string, BridgeInteraction> = {};
      const nextInteractionOrder: string[] = [];
      for (const item of mergedInteractions) {
        nextInteractionOrder.push(item.callId);
        const existing = s.interactionsById[item.callId];
        nextInteractionsById[item.callId] =
          existing && sameTranscriptData(existing, item) ? existing : item;
      }
      return {
        meta: { ...s.meta, hasEarlierEntries: undefined },
        entryOrder: [...earlierIds, ...s.entryOrder],
        entriesById: nextEntriesById,
        interactionOrder: nextInteractionOrder,
        interactionsById: nextInteractionsById,
        showingFullHistory: true,
        prependedHistorySeq: s.prependedHistorySeq + 1,
      };
    }),

  recordReasoning: (text) =>
    set((s) => {
      const anchor = latestAgentEntryId(s.entryOrder, s.entriesById);
      const updated = updateReasoningLog(
        s.reasoningThoughts,
        s.currentReasoning,
        text,
        anchor,
      );
      if (
        updated.thoughts === s.reasoningThoughts &&
        updated.current === s.currentReasoning
      ) {
        return s;
      }
      return {
        reasoningThoughts: updated.thoughts,
        currentReasoning: updated.current,
      };
    }),

  resetReasoning: () => set({ reasoningThoughts: [], currentReasoning: null }),

  setReasoningExpanded: (expanded) => {
    try {
      localStorage.setItem(REASONING_EXPANDED_KEY, expanded ? "1" : "0");
    } catch {
      // The choice still applies until the page reloads.
    }
    set({ reasoningExpanded: expanded });
  },

  dismissFailure: (failure) => set({ dismissedFailure: failure }),

  reset: () => {
    nextReasoningBlockId = 0;
    set(createInitialTranscriptData());
  },
}));
