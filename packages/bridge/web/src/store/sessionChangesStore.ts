import { create } from "zustand";
import type { BridgeWorktreeChangedFile } from "../../../src/protocol_types.ts";
import { api } from "../api/client.ts";

/** Coalesce refreshes while a worktree session streams updates. */
export const SESSION_CHANGES_REFRESH_MS = 3_000;

export interface SessionChanges {
  /** The session state the list was read for. */
  key: string;
  files: BridgeWorktreeChangedFile[];
}

interface SessionChangesState {
  bySession: Record<string, SessionChanges | undefined>;
  /** Read the changed files for a session once per distinct key. */
  request: (sessionId: string, key: string) => void;
  reset: () => void;
}

interface Pending {
  key: string;
  timer: ReturnType<typeof setTimeout> | null;
  abort: AbortController | null;
  lastFetchAt: number;
  queuedKey: string | null;
}

const pending = new Map<string, Pending>();

function isFileList(value: unknown): value is BridgeWorktreeChangedFile[] {
  return (
    Array.isArray(value) &&
    value.every(
      (file) =>
        typeof file?.path === "string" &&
        (file.kind === "created" ||
          file.kind === "modified" ||
          file.kind === "deleted"),
    )
  );
}

export const useSessionChangesStore = create<SessionChangesState>(
  (set, get) => {
    const fetchChanges = async (sessionId: string, key: string) => {
      const entry = pending.get(sessionId);
      if (!entry) return;
      entry.timer = null;
      const request = new AbortController();
      entry.abort = request;
      entry.lastFetchAt = Date.now();
      let files: BridgeWorktreeChangedFile[] = [];
      try {
        const result = await api<{
          sessionId?: string;
          files?: unknown;
        }>(`/api/sessions/${encodeURIComponent(sessionId)}/worktree/changes`, {
          signal: request.signal,
        });
        if (
          result.ok &&
          (result.data?.sessionId === undefined ||
            result.data.sessionId === sessionId) &&
          isFileList(result.data?.files)
        ) {
          files = result.data.files;
        }
      } catch {
        // An unreadable list shows no excerpt until the session changes again.
      }
      if (request.signal.aborted || pending.get(sessionId) !== entry) return;
      entry.abort = null;
      set((s) => ({
        bySession: { ...s.bySession, [sessionId]: { key, files } },
      }));
      const queued = entry.queuedKey;
      entry.queuedKey = null;
      if (queued && queued !== key) get().request(sessionId, queued);
    };

    return {
      bySession: {},

      request: (sessionId, key) => {
        if (get().bySession[sessionId]?.key === key) return;
        let entry = pending.get(sessionId);
        if (entry?.key === key && (entry.timer || entry.abort)) return;
        if (entry?.abort) {
          entry.queuedKey = key;
          return;
        }
        if (entry?.timer) clearTimeout(entry.timer);
        entry = {
          key,
          timer: null,
          abort: null,
          lastFetchAt: entry?.lastFetchAt ?? 0,
          queuedKey: null,
        };
        pending.set(sessionId, entry);
        const delay = Math.max(
          0,
          entry.lastFetchAt + SESSION_CHANGES_REFRESH_MS - Date.now(),
        );
        if (delay === 0) void fetchChanges(sessionId, key);
        else
          entry.timer = setTimeout(
            () => void fetchChanges(sessionId, key),
            delay,
          );
      },

      reset: () => {
        for (const entry of pending.values()) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.abort?.abort();
        }
        pending.clear();
        set({ bySession: {} });
      },
    };
  },
);
