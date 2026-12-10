import { create } from "zustand";
import type { BridgeWorktreeChangedFile } from "../../../src/protocol_types.ts";
import { api } from "../api/client.ts";
import {
  formatCount,
  hasWorktreeChangesView,
  worktreeFileStats,
} from "../lib/format.ts";
import { getActionSessionId, useBridgeStore } from "./bridgeStore.ts";
import { useTranscriptStore } from "./transcriptStore.ts";
import { useUiStore } from "./uiStore.ts";

export const WORKTREE_PAGE_SIZE = 500;

export interface WorktreeSelectionState {
  snapshot: string;
  index: number;
  path: string;
  lineLimit: number;
  loading: boolean;
  failed: boolean;
  errorMessage: string | null;
  patch: string | null;
  truncated: boolean;
  updated: boolean;
  samePathReload: boolean;
  selectionSeq: number;
}

export interface WorktreeViewState {
  viewId: number;
  sessionId: string;
  ownerId: string;
  flowId: string | undefined;
  base: string;
  description: string;
  title: string;
  summary: string;
  refreshing: boolean;
  snapshot: string | null;
  files: BridgeWorktreeChangedFile[];
  selection: WorktreeSelectionState | null;
  filesCommitSeq: number;
}

interface WorktreeStoreState {
  view: WorktreeViewState | null;
  fetchWorktreeChanges: () => Promise<void>;
  scheduleChangesRefresh: () => void;
  selectWorktreeFile: (index: number) => Promise<void>;
  showMoreLines: () => void;
  clearWorktreeChanges: () => void;
  reset: () => void;
}

let nextViewId = 0;
let nextSelectionSeq = 0;
let listAbort: AbortController | null = null;
let patchAbort: AbortController | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshQueued = false;

function cancelChangesRefresh(): void {
  if (refreshTimer !== null) clearTimeout(refreshTimer);
  refreshTimer = null;
  refreshQueued = false;
}

function isCurrentChangesView(view: WorktreeViewState | null): boolean {
  const ui = useUiStore.getState();
  const bridge = useBridgeStore.getState();
  const meta = useTranscriptStore.getState().meta;
  return Boolean(
    ui.changesOpen &&
    view &&
    useWorktreeStore.getState().view?.viewId === view.viewId &&
    view.sessionId === bridge.activeId &&
    view.ownerId === meta?.ownerId &&
    view.flowId === meta?.docket?.presentation?.id,
  );
}

export const useWorktreeStore = create<WorktreeStoreState>((set, get) => ({
  view: null,

  clearWorktreeChanges: () => {
    cancelChangesRefresh();
    listAbort?.abort();
    listAbort = null;
    patchAbort?.abort();
    patchAbort = null;
    set({ view: null });
  },

  scheduleChangesRefresh: () => {
    if (!useUiStore.getState().changesOpen) return;
    cancelChangesRefresh();
    const currentView = get().view;
    if (listAbort && isCurrentChangesView(currentView)) {
      refreshQueued = true;
      return;
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void get().fetchWorktreeChanges();
    }, 150);
  },

  fetchWorktreeChanges: async () => {
    const bridge = useBridgeStore.getState();
    const meta = useTranscriptStore.getState().meta;
    const sessionId = getActionSessionId(bridge);
    if (
      !sessionId ||
      !useUiStore.getState().changesOpen ||
      !meta?.docket ||
      !hasWorktreeChangesView(meta)
    ) {
      return;
    }

    const presentation = meta.docket.presentation;
    const descriptionText = `Workspace since ${presentation?.base ?? "the recorded base"}${presentation?.baseCommit ? ` · ${presentation.baseCommit.slice(0, 12)}` : ""}`;

    let currentView = get().view;
    if (!isCurrentChangesView(currentView)) {
      if (currentView) get().clearWorktreeChanges();
      const created: WorktreeViewState = {
        viewId: ++nextViewId,
        sessionId,
        ownerId: meta.ownerId,
        flowId: presentation?.id,
        base: `/api/sessions/${encodeURIComponent(sessionId)}/worktree/changes`,
        description: descriptionText,
        title: "Comparing with the worktree base…",
        summary: "",
        refreshing: false,
        snapshot: null,
        files: [],
        selection: null,
        filesCommitSeq: 0,
      };
      set({ view: created });
      currentView = created;
    }

    const targetView = currentView!;
    // Listing must leave the current patch (including an in-flight selection) alone.
    cancelChangesRefresh();
    listAbort?.abort();
    const request = new AbortController();
    listAbort = request;

    set((s) =>
      s.view && s.view.viewId === targetView.viewId
        ? { view: { ...s.view, refreshing: true } }
        : s,
    );

    let report: {
      sessionId?: string;
      snapshot?: string;
      files?: BridgeWorktreeChangedFile[];
    };
    try {
      const result = await api<typeof report>(targetView.base, {
        signal: request.signal,
      });
      if (request.signal.aborted || !isCurrentChangesView(targetView)) return;
      report = result.data;
      if (result.status === 413) {
        set((s) =>
          s.view && s.view.viewId === targetView.viewId
            ? {
                view: {
                  ...s.view,
                  title:
                    "The file list is too large for Bridge. Open Changes in the terminal.",
                },
              }
            : s,
        );
        return;
      }
      if (
        !result.ok ||
        report?.sessionId !== sessionId ||
        !Array.isArray(report.files) ||
        report.files.some((file) => typeof file?.path !== "string") ||
        typeof report.snapshot !== "string" ||
        !/^[a-f0-9]+$/.test(report.snapshot)
      ) {
        throw new Error("Invalid worktree report");
      }
    } catch {
      if (!request.signal.aborted && isCurrentChangesView(targetView)) {
        set((s) =>
          s.view && s.view.viewId === targetView.viewId
            ? {
                view: {
                  ...s.view,
                  title: "Couldn’t load worktree changes. Refresh to retry.",
                },
              }
            : s,
        );
      }
      return;
    } finally {
      if (listAbort === request) {
        listAbort = null;
        if (get().view?.viewId === targetView.viewId) {
          set((s) =>
            s.view && s.view.viewId === targetView.viewId
              ? { view: { ...s.view, refreshing: false } }
              : s,
          );
          if (refreshQueued) get().scheduleChangesRefresh();
        }
      }
    }

    const latestView = get().view;
    if (!latestView || !isCurrentChangesView(latestView)) return;

    if (latestView.snapshot === report.snapshot) {
      set((s) =>
        s.view && s.view.viewId === latestView.viewId
          ? {
              view: {
                ...s.view,
                description: descriptionText,
                title: s.view.summary,
              },
            }
          : s,
      );
      if (latestView.selection?.failed) {
        await get().selectWorktreeFile(latestView.selection.index);
      }
      return;
    }

    const files = report.files!;
    const snapshot = report.snapshot!;

    if (!files.length) {
      patchAbort?.abort();
      patchAbort = null;
      const summary = "No changes since the worktree base.";
      set((s) =>
        s.view && s.view.viewId === latestView.viewId
          ? {
              view: {
                ...s.view,
                description: descriptionText,
                snapshot,
                files: [],
                selection: null,
                summary,
                title: summary,
                filesCommitSeq: s.view.filesCommitSeq + 1,
              },
            }
          : s,
      );
      return;
    }

    const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0);
    const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
    const stats = files.some((file) => file.added !== null)
      ? ` · ${worktreeFileStats({ added, removed })}`
      : "";
    const summary = `${formatCount(files.length, "file")} changed${stats}`;

    // Resolve the path at commit time: the reader may have switched files mid-scan.
    const prevPath = latestView.selection?.path;
    const index = Math.max(
      0,
      files.findIndex((file) => file.path === prevPath),
    );

    set((s) =>
      s.view && s.view.viewId === latestView.viewId
        ? {
            view: {
              ...s.view,
              description: descriptionText,
              snapshot,
              files,
              summary,
              title: summary,
              filesCommitSeq: s.view.filesCommitSeq + 1,
            },
          }
        : s,
    );

    await get().selectWorktreeFile(index);
  },

  selectWorktreeFile: async (index) => {
    const currentView = get().view;
    if (!currentView || !isCurrentChangesView(currentView)) return;
    const file = currentView.files[index];
    if (!file || !currentView.snapshot) return;
    const snapshot = currentView.snapshot;
    const previous = currentView.selection;

    if (
      previous?.snapshot === snapshot &&
      previous.index === index &&
      !previous.failed
    ) {
      return;
    }

    patchAbort?.abort();
    const samePath = previous?.path === file.path;
    const prevPatch = samePath ? (previous?.patch ?? null) : null;
    const request = new AbortController();
    patchAbort = request;

    const selectionSeq = ++nextSelectionSeq;
    const nextSelection: WorktreeSelectionState = {
      snapshot,
      index,
      path: file.path,
      lineLimit: samePath && previous ? previous.lineLimit : WORKTREE_PAGE_SIZE,
      loading: true,
      failed: false,
      errorMessage: null,
      patch: null,
      truncated: false,
      updated: false,
      samePathReload: Boolean(samePath),
      selectionSeq,
    };

    set((s) =>
      s.view && s.view.viewId === currentView.viewId
        ? { view: { ...s.view, selection: nextSelection } }
        : s,
    );

    const setError = (errorMessage: string) => {
      set((s) =>
        s.view &&
        s.view.viewId === currentView.viewId &&
        s.view.selection?.selectionSeq === selectionSeq
          ? {
              view: {
                ...s.view,
                selection: {
                  ...s.view.selection,
                  loading: false,
                  failed: true,
                  errorMessage,
                },
              },
            }
          : s,
      );
    };

    try {
      const { ok, data, status } = await api<{
        sessionId?: string;
        snapshot?: string;
        index?: number;
        patch?: string;
        truncated?: boolean;
      }>(`${currentView.base}/${snapshot}/${index}`, {
        signal: request.signal,
      });
      if (request.signal.aborted || !isCurrentChangesView(currentView)) return;
      if (status === 409) {
        setError(
          "Worktree snapshot expired. Refresh to see the latest changes.",
        );
        return;
      }
      if (
        !ok ||
        data?.sessionId !== currentView.sessionId ||
        data.snapshot !== snapshot ||
        data.index !== index ||
        !data.patch
      ) {
        throw new Error("Invalid worktree patch");
      }
      const updated = Boolean(
        samePath && prevPatch && prevPatch !== data.patch,
      );
      set((s) =>
        s.view &&
        s.view.viewId === currentView.viewId &&
        s.view.selection?.selectionSeq === selectionSeq
          ? {
              view: {
                ...s.view,
                selection: {
                  ...s.view.selection,
                  loading: false,
                  failed: false,
                  errorMessage: null,
                  patch: data.patch!,
                  truncated: Boolean(data.truncated),
                  updated,
                },
              },
            }
          : s,
      );
    } catch {
      if (!request.signal.aborted && isCurrentChangesView(currentView)) {
        setError("Couldn’t load this diff. Refresh to retry.");
      }
    } finally {
      if (patchAbort === request) patchAbort = null;
    }
  },

  showMoreLines: () =>
    set((s) =>
      s.view?.selection
        ? {
            view: {
              ...s.view,
              selection: {
                ...s.view.selection,
                lineLimit: s.view.selection.lineLimit + WORKTREE_PAGE_SIZE,
              },
            },
          }
        : s,
    ),

  reset: () => {
    cancelChangesRefresh();
    listAbort?.abort();
    listAbort = null;
    patchAbort?.abort();
    patchAbort = null;
    nextViewId = 0;
    nextSelectionSeq = 0;
    set({ view: null });
  },
}));
