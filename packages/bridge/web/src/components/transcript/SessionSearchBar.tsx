import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { BridgeEntry } from "../../types.ts";
import { loadEarlierMessages } from "../../api/sync.ts";
import { formatTime } from "../../lib/format.ts";
import { unpinTranscript } from "../../lib/scroll_controller.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";
import styles from "./SessionSearchBar.module.css";

function Icon({ path }: { path: string }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

function entrySearchableText(entry: BridgeEntry): string {
  switch (entry.kind) {
    case "user":
    case "agent":
    case "reasoning":
      return entry.text || "";
    case "tools": {
      const parts = [entry.summary || ""];
      for (const item of entry.items || []) {
        parts.push(item.tool || "", item.target || "");
        if (item.preview?.hunk) parts.push(item.preview.hunk);
        if (item.preview?.text) parts.push(item.preview.text);
        if (item.preview?.output) parts.push(item.preview.output);
      }
      return parts.join("\n");
    }
    case "notice":
      return [entry.kicker, entry.label, entry.title, entry.meta]
        .filter(Boolean)
        .join(" ");
  }
}

let virtualScrollToEntry: ((entryId: string) => boolean) | null = null;

export function registerTranscriptScrollToEntry(
  fn: ((entryId: string) => boolean) | null,
): void {
  virtualScrollToEntry = fn;
}

export function scrollToTranscriptEntry(entryId: string): void {
  unpinTranscript();
  useUiStore.getState().setHighlightedEntryId(entryId);
  if (virtualScrollToEntry?.(entryId)) return;
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(entryId)
      : entryId.replace(/["\\]/g, "\\$&");
  const el = document.querySelector<HTMLElement>(
    `#m-stream [data-entry-id="${escaped}"]`,
  );
  if (el) {
    el.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }
}

export function SessionSearchBar() {
  const open = useUiStore((s) => s.sessionSearchOpen);
  const setOpen = useUiStore((s) => s.setSessionSearchOpen);
  const setHighlightedEntryId = useUiStore((s) => s.setHighlightedEntryId);

  const meta = useTranscriptStore((s) => s.meta);
  const entryOrder = useTranscriptStore((s) => s.entryOrder);
  const entriesById = useTranscriptStore((s) => s.entriesById);
  const loadingEarlier = useTranscriptStore((s) => s.loadingEarlier);

  const [mode, setMode] = useState<"search" | "turns">("search");
  const [query, setQuery] = useState("");
  const [matchIdx, setMatchIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open && mode === "search") {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
    if (!open) {
      setHighlightedEntryId(null);
    }
  }, [open, mode, setHighlightedEntryId]);

  // Reset search highlight when switching sessions.
  useEffect(() => {
    setMatchIdx(0);
    setHighlightedEntryId(null);
  }, [meta?.sessionId, setHighlightedEntryId]);

  const matches = useMemo<string[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const ids: string[] = [];
    for (const id of entryOrder) {
      const entry = entriesById[id];
      if (!entry) continue;
      if (entrySearchableText(entry).toLowerCase().includes(q)) {
        ids.push(id);
      }
    }
    return ids;
  }, [query, entryOrder, entriesById]);

  const userTurns = useMemo(() => {
    const turns: Array<{
      id: string;
      index: number;
      text: string;
      ts: string;
    }> = [];
    for (const id of entryOrder) {
      const entry = entriesById[id];
      if (entry?.kind === "user") {
        turns.push({
          id,
          index: turns.length + 1,
          text: entry.text.trim() || "(Attachment)",
          ts: entry.ts,
        });
      }
    }
    return turns;
  }, [entryOrder, entriesById]);

  const activeMatchIdx =
    matches.length === 0 ? 0 : Math.min(matchIdx, matches.length - 1);

  const jumpToMatch = useCallback(
    (index: number) => {
      if (matches.length === 0) {
        setHighlightedEntryId(null);
        return;
      }
      const wrapped =
        ((index % matches.length) + matches.length) % matches.length;
      setMatchIdx(wrapped);
      const targetId = matches[wrapped]!;
      scrollToTranscriptEntry(targetId);
    },
    [matches, setHighlightedEntryId],
  );

  // Automatically highlight the first match whenever query or match list updates.
  useEffect(() => {
    if (!open || mode !== "search") return;
    if (matches.length === 0) {
      setHighlightedEntryId(null);
      return;
    }
    const clamped = Math.min(matchIdx, matches.length - 1);
    const targetId = matches[clamped]!;
    scrollToTranscriptEntry(targetId);
  }, [open, mode, matches, matchIdx, setHighlightedEntryId]);

  if (!open || !meta) return null;

  const closeBar = () => {
    setOpen(false);
    setHighlightedEntryId(null);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      jumpToMatch(e.shiftKey ? activeMatchIdx - 1 : activeMatchIdx + 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeBar();
    }
  };

  return (
    <div
      className={styles.bar}
      id="session-search-bar"
      role="region"
      aria-label="Conversation search and turn navigator"
    >
      <div className={styles.row}>
        <div
          className={styles.modeTabs}
          role="group"
          aria-label="Navigator mode"
        >
          <button
            type="button"
            id="btn-session-search-tab"
            className={styles.tabBtn}
            aria-pressed={mode === "search"}
            onClick={() => setMode("search")}
          >
            Find
          </button>
          <button
            type="button"
            id="btn-session-turns-tab"
            className={styles.tabBtn}
            aria-pressed={mode === "turns"}
            onClick={() => setMode("turns")}
          >
            {`Turns (${userTurns.length})`}
          </button>
        </div>

        {mode === "search" ? (
          <div className={styles.findGroup}>
            <div className={styles.inputWrap}>
              <input
                ref={inputRef}
                id="session-search-input"
                type="search"
                className={styles.input}
                placeholder="Find in conversation…"
                aria-label="Find in conversation"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setMatchIdx(0);
                }}
                onKeyDown={handleKeyDown}
              />
              <span
                className={styles.counter}
                id="session-search-count"
                aria-live="polite"
              >
                {query.trim()
                  ? matches.length > 0
                    ? `${activeMatchIdx + 1}/${matches.length}`
                    : "0/0"
                  : ""}
              </span>
            </div>
            <button
              type="button"
              id="btn-session-search-prev"
              className={styles.navBtn}
              aria-label="Previous match"
              disabled={matches.length === 0}
              onClick={() => jumpToMatch(activeMatchIdx - 1)}
            >
              <Icon path="m18 15-6-6-6 6" />
            </button>
            <button
              type="button"
              id="btn-session-search-next"
              className={styles.navBtn}
              aria-label="Next match"
              disabled={matches.length === 0}
              onClick={() => jumpToMatch(activeMatchIdx + 1)}
            >
              <Icon path="m6 9 6 6 6-6" />
            </button>
          </div>
        ) : (
          <span className={styles.turnsSummary}>
            Jump to any user prompt in this conversation
          </span>
        )}

        <button
          type="button"
          id="btn-session-search-close"
          className={`${styles.navBtn} ${styles.closeBtn}`}
          aria-label="Close search"
          onClick={closeBar}
        >
          <Icon path="M18 6 6 18M6 6l12 12" />
        </button>
      </div>

      {mode === "turns" ? (
        <div
          className={styles.turnsList}
          id="session-turns-list"
          role="list"
          aria-label="User turns"
        >
          {userTurns.length === 0 ? (
            <div className={styles.turnsSummary}>No user turns yet.</div>
          ) : (
            userTurns.map((turn) => (
              <button
                key={turn.id}
                type="button"
                className={styles.turnRow}
                data-turn-entry-id={turn.id}
                onClick={() => scrollToTranscriptEntry(turn.id)}
              >
                <span className={styles.turnIndex}>{`#${turn.index}`}</span>
                <span className={styles.turnText}>{turn.text}</span>
                <span className={styles.turnTime}>{formatTime(turn.ts)}</span>
              </button>
            ))
          )}
        </div>
      ) : null}

      {meta.hasEarlierEntries ? (
        <div className={styles.earlierHint}>
          <span>Only loaded messages are searched.</span>
          <button
            type="button"
            className={styles.earlierBtn}
            disabled={loadingEarlier}
            onClick={() => void loadEarlierMessages()}
          >
            {loadingEarlier ? "Loading…" : "Load earlier"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
