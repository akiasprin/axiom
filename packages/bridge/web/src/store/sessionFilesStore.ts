import { create } from "zustand";
import {
  decodeUriComponentSafe,
  PREVIEWABLE_FILE_KINDS,
  stripFileLineSuffix,
} from "../../../src/file_link_target.ts";
import type {
  BridgeSessionFile,
  BridgeSessionFilesPayload,
} from "../../../src/protocol_types.ts";
import { api } from "../api/client.ts";
import type { TranscriptState } from "./transcriptStore.ts";

export interface SessionFilesListing {
  sessionId: string;
  ownerId: string;
  /** The latest session state fingerprint when this list was read. */
  revision: string;
  items: BridgeSessionFile[];
  truncated: boolean;
}

export interface FileReferenceFocus {
  entryId: string;
  src: string;
  seq: number;
}

export interface PendingFileReference extends FileReferenceFocus {
  sessionId: string;
}

export interface FocusedSessionFile {
  sessionId: string;
  fileId: string;
  seq: number;
}

interface SessionFilesState {
  listing: SessionFilesListing | null;
  loading: boolean;
  error: string | null;
  /** The file open in the Files panel viewer. */
  selectedId: string | null;
  /** The specific reply reference focused inside the open file viewer. */
  selectedRef: FileReferenceFocus | null;
  /** A chat file link click waiting for the Files listing to load. */
  pendingRef: PendingFileReference | null;
  /** A non-previewable or unavailable file row highlighted after a chat link click. */
  focusedFile: FocusedSessionFile | null;
  /** Incremented whenever a chat link asks to reveal the Files tab. */
  openRequestSeq: number;
  /** Incremented on each successful refresh so an open viewer re-fetches file bytes. */
  contentVersion: number;
  /** Incremented on reconnect/resync so the visible Files panel forces a fresh load. */
  staleSeq: number;
  /** Load unless this session, view and revision were already read. */
  ensure: (
    sessionId: string,
    ownerId: string,
    revision: string,
    force?: boolean,
  ) => Promise<void>;
  select: (id: string | null) => void;
  selectReference: (entryId: string, src: string) => void;
  openReference: (sessionId: string, entryId: string, src: string) => void;
  clearPendingRef: () => void;
  clearFocusedFile: () => void;
  clearForSession: (sessionId: string | null) => void;
  invalidate: () => void;
  reset: () => void;
}

let request: AbortController | null = null;
let requestKey = "";
let focusSeq = 0;

const keyOf = (sessionId: string, ownerId: string, revision: string) =>
  `${sessionId}\0${ownerId}\0${revision}`;

function normalizeComparablePath(src: string): string {
  const [destination = ""] = src.trim().split("#", 1);
  const stripped = stripFileLineSuffix(destination.replace(/\?download=1$/, ""))
    .replace(/^file:\/\/(?:localhost)?/i, "")
    .replace(/^sandbox:/i, "")
    .replace(/^\.\//, "");
  return stripFileLineSuffix(decodeUriComponentSafe(stripped));
}

export function findSessionFileForReference(
  items: readonly BridgeSessionFile[],
  entryId: string,
  src: string,
): BridgeSessionFile | undefined {
  const exact = items.find(
    (item) =>
      (item.entryId === entryId && item.src === src) ||
      item.references?.some(
        (ref) => ref.entryId === entryId && ref.src === src,
      ),
  );
  if (exact) return exact;
  const targetPath = normalizeComparablePath(src);
  if (!targetPath) return undefined;
  return items.find((item) => {
    const itemPath = item.folder ? `${item.folder}/${item.name}` : item.name;
    return (
      normalizeComparablePath(item.src) === targetPath ||
      itemPath === targetPath ||
      targetPath.endsWith(`/${itemPath}`)
    );
  });
}

function canOpenInPanel(
  file: BridgeSessionFile | undefined,
): file is BridgeSessionFile {
  return Boolean(
    file &&
    file.status === "available" &&
    PREVIEWABLE_FILE_KINDS.has(file.kind),
  );
}

/**
 * Changes when any completed reply changes, a run finishes, or worktree state
 * changes, so new or edited files reload without polling while streaming.
 */
export function selectSessionFilesRevision(state: TranscriptState): string {
  let completedAgents = 0;
  let totalChars = 0;
  let totalAttachments = 0;
  let latestId = "";
  for (const id of state.entryOrder) {
    const entry = state.entriesById[id];
    if (entry?.kind !== "agent" || entry.streaming || entry.interrupted)
      continue;
    completedAgents++;
    totalChars += entry.text.length;
    totalAttachments += entry.attachments?.length ?? 0;
    latestId = entry.id;
  }
  const running = state.meta?.running ? 1 : 0;
  const docket = state.meta?.docket;
  const docketKey = docket
    ? `${docket.stage}:${docket.presentation?.revision ?? ""}`
    : "";
  return `${completedAgents}|${latestId}|${totalChars}|${totalAttachments}|${running}|${docketKey}`;
}

export const useSessionFilesStore = create<SessionFilesState>((set, get) => ({
  listing: null,
  loading: false,
  error: null,
  selectedId: null,
  selectedRef: null,
  pendingRef: null,
  focusedFile: null,
  openRequestSeq: 0,
  contentVersion: 0,
  staleSeq: 0,

  ensure: async (sessionId, ownerId, revision, force = false) => {
    const key = keyOf(sessionId, ownerId, revision);
    const { listing } = get();
    if (
      !force &&
      ((listing &&
        keyOf(listing.sessionId, listing.ownerId, listing.revision) === key) ||
        (request && requestKey === key))
    )
      return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    requestKey = key;
    set((state) => ({
      loading: true,
      error: null,
      // Keep showing this session's list while it refreshes.
      listing: state.listing?.sessionId === sessionId ? state.listing : null,
      selectedId:
        state.listing?.sessionId === sessionId ? state.selectedId : null,
      selectedRef:
        state.listing?.sessionId === sessionId ? state.selectedRef : null,
      pendingRef:
        state.pendingRef?.sessionId === sessionId ? state.pendingRef : null,
      focusedFile:
        state.focusedFile?.sessionId === sessionId ? state.focusedFile : null,
    }));
    try {
      const res = await api<Partial<BridgeSessionFilesPayload>>(
        `/api/sessions/${encodeURIComponent(sessionId)}/files`,
        { signal: controller.signal },
      );
      if (request !== controller) return;
      const { files } = res.data;
      if (!res.ok || !Array.isArray(files)) {
        set({
          loading: false,
          error: "Couldn't load files. Try again.",
          pendingRef: null,
        });
        return;
      }
      set((state) => {
        const pending =
          state.pendingRef?.sessionId === sessionId ? state.pendingRef : null;
        const matched = pending
          ? findSessionFileForReference(files, pending.entryId, pending.src)
          : undefined;
        const openMatched = canOpenInPanel(matched) ? matched : undefined;
        const nextSelectedId = openMatched
          ? openMatched.id
          : matched
            ? null
            : state.selectedId &&
                files.some((item) => item.id === state.selectedId)
              ? state.selectedId
              : null;
        return {
          loading: false,
          error: null,
          listing: {
            sessionId,
            ownerId,
            revision,
            items: files,
            truncated: res.data.truncated === true,
          },
          selectedId: nextSelectedId,
          selectedRef:
            openMatched && pending
              ? {
                  entryId: pending.entryId,
                  src: pending.src,
                  seq: pending.seq,
                }
              : nextSelectedId
                ? state.selectedRef
                : null,
          focusedFile:
            !openMatched && matched && pending
              ? { sessionId, fileId: matched.id, seq: pending.seq }
              : state.focusedFile,
          pendingRef: null,
          contentVersion: state.contentVersion + 1,
        };
      });
    } catch {
      if (request !== controller) return;
      set({
        loading: false,
        error: "Couldn't load files. Try again.",
        pendingRef: null,
      });
    } finally {
      if (request === controller) request = null;
    }
  },

  select: (id) =>
    set({
      selectedId: id,
      selectedRef: null,
      pendingRef: null,
      focusedFile: null,
    }),

  selectReference: (entryId, src) =>
    set({
      selectedRef: { entryId, src, seq: ++focusSeq },
    }),

  openReference: (sessionId, entryId, src) => {
    const seq = ++focusSeq;
    set((state) => {
      const matched =
        state.listing?.sessionId === sessionId
          ? findSessionFileForReference(state.listing.items, entryId, src)
          : undefined;
      if (canOpenInPanel(matched)) {
        return {
          selectedId: matched.id,
          selectedRef: { entryId, src, seq },
          pendingRef: null,
          focusedFile: null,
          openRequestSeq: state.openRequestSeq + 1,
        };
      }
      return {
        pendingRef: { sessionId, entryId, src, seq },
        openRequestSeq: state.openRequestSeq + 1,
      };
    });
  },

  clearPendingRef: () => set({ pendingRef: null }),

  clearFocusedFile: () => set({ focusedFile: null }),

  clearForSession: (sessionId) => {
    const current = get().listing?.sessionId ?? null;
    if (current === sessionId) return;
    request?.abort();
    request = null;
    requestKey = "";
    set((state) => ({
      listing: null,
      loading: false,
      error: null,
      selectedId: null,
      selectedRef: null,
      pendingRef:
        state.pendingRef?.sessionId === sessionId ? state.pendingRef : null,
      focusedFile: null,
    }));
  },

  invalidate: () => {
    requestKey = "";
    set((state) => ({ staleSeq: state.staleSeq + 1 }));
  },

  reset: () => {
    request?.abort();
    request = null;
    requestKey = "";
    set({
      listing: null,
      loading: false,
      error: null,
      selectedId: null,
      selectedRef: null,
      pendingRef: null,
      focusedFile: null,
      openRequestSeq: 0,
      contentVersion: 0,
      staleSeq: 0,
    });
  },
}));
