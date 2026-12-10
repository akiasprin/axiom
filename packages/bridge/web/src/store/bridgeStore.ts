import { create } from "zustand";
import type {
  BridgeSessionSummary,
  BridgeSlashCommandSpec,
} from "../../../src/protocol_types.ts";
import type { SnapshotMeta } from "./transcriptStore.ts";
import { sessionDisplayTitle } from "../lib/format.ts";

export type SessionNavigation = "push" | "replace" | "traverse" | undefined;
export type SessionFilter = "all" | "attention" | "running";

export interface SessionRequestState {
  sessionId: string;
  controller: AbortController;
}

export interface SessionErrorState {
  sessionId: string;
  message: string;
  navigation?: SessionNavigation;
}

export interface BridgeState {
  device: { id: string; name: string } | null;
  host: string;
  workspaces: string[];
  commands: BridgeSlashCommandSpec[];
  sessions: BridgeSessionSummary[];
  /** False until the first directory arrives, so an empty list is not "no sessions". */
  sessionsLoaded: boolean;
  activeId: string | null;
  restoredEmptyRoute: boolean;
  sessionRequest: SessionRequestState | null;
  sessionError: SessionErrorState | null;
  needsSnapshot: boolean;
  online: boolean;
  filter: SessionFilter;
  search: string;
  animateSessionMovesSeq: number;

  setAuthInfo: (info: {
    device: { id: string; name: string };
    host: string;
    workspaces: string[];
    commands: BridgeSlashCommandSpec[];
  }) => void;
  clearAuth: () => void;
  setSessions: (
    sessions: BridgeSessionSummary[],
    animateMoves?: boolean,
  ) => void;
  setActiveId: (activeId: string | null) => void;
  setRestoredEmptyRoute: (restored: boolean) => void;
  setSessionRequest: (req: SessionRequestState | null) => void;
  setSessionError: (err: SessionErrorState | null) => void;
  setNeedsSnapshot: (needs: boolean) => void;
  setOnline: (online: boolean) => void;
  setFilter: (filter: SessionFilter) => void;
  setSearch: (search: string) => void;
  reset: () => void;
}

function createInitialBridgeData() {
  return {
    device: null as { id: string; name: string } | null,
    host: "",
    workspaces: [] as string[],
    commands: [] as BridgeSlashCommandSpec[],
    sessions: [] as BridgeSessionSummary[],
    sessionsLoaded: false,
    activeId: null as string | null,
    restoredEmptyRoute: false,
    sessionRequest: null as SessionRequestState | null,
    sessionError: null as SessionErrorState | null,
    needsSnapshot: false,
    online: false,
    filter: "all" as SessionFilter,
    search: "",
    animateSessionMovesSeq: 0,
  };
}

export const useBridgeStore = create<BridgeState>((set) => ({
  ...createInitialBridgeData(),

  setAuthInfo: ({ device, host, workspaces, commands }) =>
    set({ device, host, workspaces, commands }),

  clearAuth: () => set({ device: null }),

  setSessions: (sessions, animateMoves = false) =>
    set((s) => ({
      sessions,
      sessionsLoaded: true,
      animateSessionMovesSeq: animateMoves
        ? s.animateSessionMovesSeq + 1
        : s.animateSessionMovesSeq,
    })),

  setActiveId: (activeId) => set({ activeId }),

  setRestoredEmptyRoute: (restoredEmptyRoute) => set({ restoredEmptyRoute }),

  setSessionRequest: (sessionRequest) => set({ sessionRequest }),

  setSessionError: (sessionError) => set({ sessionError }),

  setNeedsSnapshot: (needsSnapshot) => set({ needsSnapshot }),

  setOnline: (online) => set({ online }),

  setFilter: (filter) => set({ filter }),

  setSearch: (search) => set({ search }),

  reset: () => set(createInitialBridgeData()),
}));

export function getActionSessionId(
  bridge: Pick<BridgeState, "sessionRequest" | "needsSnapshot" | "activeId">,
): string | null {
  return bridge.sessionRequest || bridge.needsSnapshot ? null : bridge.activeId;
}

export function getComposerDraftId(
  bridge: Pick<BridgeState, "sessionRequest" | "needsSnapshot" | "activeId">,
  snapshotSessionId: string | null,
): string | null {
  // Drafts belong to the displayed session while a different one is loading.
  return (
    snapshotSessionId ??
    getActionSessionId(bridge) ??
    bridge.sessionRequest?.sessionId ??
    null
  );
}

export function getSessionName(
  sessionId: string,
  sessions: BridgeSessionSummary[],
  snapshotMeta: SnapshotMeta | null,
): string {
  const session =
    snapshotMeta?.sessionId === sessionId
      ? snapshotMeta
      : sessions.find((item) => item.id === sessionId);
  return session ? sessionDisplayTitle(session) : sessionId;
}
