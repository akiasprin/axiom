import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  openDevicesSheet,
  openModelPicker,
  openNewSession,
  openSketchGraph,
  selectSession,
  setSubpageOpen,
} from "../../api/sync.ts";
import { toggleBackgroundAlerts } from "../../hooks/useAttentionNotifications.ts";
import { hasWorktreeChangesView } from "../../lib/format.ts";
import { useBridgeStore } from "../../store/bridgeStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";
import styles from "./CommandPalette.module.css";

interface PaletteItem {
  id: string;
  section: "sessions" | "actions";
  title: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: "warn" | "accent" | "muted";
  shortcut?: string;
  searchText: string;
  run: () => void;
}

function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) {
    return 1000 - idx * 2 - (t.length - q.length) * 0.1;
  }
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      streak++;
      score += 10 + streak * 4;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : -1;
}

export function CommandPalette() {
  const open = useUiStore((s) => s.commandPaletteOpen);
  const setOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const theme = useUiStore((s) => s.theme);
  const hideCompletedTools = useUiStore((s) => s.hideCompletedTools);
  const notificationsEnabled = useUiStore((s) => s.notificationsEnabled);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);

  const sessions = useBridgeStore((s) => s.sessions);
  const activeId = useBridgeStore((s) => s.activeId);
  const meta = useTranscriptStore((s) => s.meta);

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (open) {
      prevFocusRef.current = document.activeElement as HTMLElement | null;
      setQuery("");
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (prevFocusRef.current?.isConnected) {
      prevFocusRef.current.focus({ preventScroll: true });
      prevFocusRef.current = null;
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const close = () => setOpen(false);
    const ui = useUiStore.getState();

    const sessionItems: PaletteItem[] = sessions.map((s) => {
      const needsAttention =
        s.pendingCount > 0 || s.docket?.presentation?.status === "paused";
      const badge = needsAttention
        ? "Attention"
        : s.running
          ? "Running"
          : s.id === activeId
            ? "Current"
            : undefined;
      const badgeTone = needsAttention
        ? "warn"
        : s.running || s.id === activeId
          ? "accent"
          : "muted";
      const subtitle = [s.workspace, s.branch].filter(Boolean).join(" · ");
      return {
        id: `session:${s.id}`,
        section: "sessions",
        title: s.title || s.id,
        subtitle,
        badge,
        badgeTone,
        searchText: `${s.title} ${s.id} ${s.workspace} ${s.branch || ""}`,
        run: () => {
          close();
          ui.setMobileDrawerOpen(false);
          void selectSession(s.id, "push");
        },
      };
    });

    const actionItems: PaletteItem[] = [
      {
        id: "action:new-session",
        section: "actions",
        title: "New session",
        subtitle: "Start a local or Docker session",
        searchText: "new session create start docker local",
        run: () => {
          close();
          openNewSession();
        },
      },
      ...(meta
        ? [
            {
              id: "action:search-session",
              section: "actions" as const,
              title: "Search in conversation",
              subtitle: "Find messages or jump to a user turn",
              shortcut: "⌘⇧F",
              searchText: "search find conversation transcript turns jump",
              run: () => {
                close();
                ui.setSessionSearchOpen(true);
              },
            },
          ]
        : []),
      {
        id: "action:tasks-sync",
        section: "actions",
        title: "Tasks & sync",
        subtitle: "Open context, task DAG, and sync panel",
        shortcut: "⌘.",
        searchText: "tasks sync inspector subpage dag graph context",
        run: () => {
          close();
          setSubpageOpen(true, false);
        },
      },
      ...(hasWorktreeChangesView(meta)
        ? [
            {
              id: "action:worktree-changes",
              section: "actions" as const,
              title: "Workspace changes",
              subtitle: "Inspect modified files and diffs in worktree",
              searchText: "workspace changes worktree diff files patch",
              run: () => {
                close();
                setSubpageOpen(true, true);
              },
            },
          ]
        : []),
      ...(meta?.sketch?.graph?.nodes?.length
        ? [
            {
              id: "action:sketch-graph",
              section: "actions" as const,
              title: "Sketch decision graph",
              subtitle: "Browse confirmed and open decisions",
              searchText: "sketch decision graph nodes",
              run: () => {
                close();
                openSketchGraph(meta.sessionId);
              },
            },
          ]
        : []),
      ...(meta
        ? [
            {
              id: "action:model-picker",
              section: "actions" as const,
              title: "Switch model & reasoning effort",
              subtitle: meta.model || "Choose model",
              searchText: "model effort switch reasoning picker",
              run: () => {
                close();
                void openModelPicker(meta.sessionId);
              },
            },
          ]
        : []),
      {
        id: "action:toggle-theme",
        section: "actions",
        title:
          theme === "light" ? "Switch to dark mode" : "Switch to light mode",
        subtitle: "Toggle appearance theme",
        searchText: "theme dark light mode appearance",
        run: () => {
          close();
          ui.toggleTheme();
        },
      },
      {
        id: "action:toggle-completed-tools",
        section: "actions",
        title: hideCompletedTools
          ? "Show completed tool calls"
          : "Hide completed tool calls",
        subtitle: "Toggle visibility of finished tool strips",
        searchText: "tools completed hide show toggle",
        run: () => {
          close();
          ui.toggleHideCompletedTools();
        },
      },
      {
        id: "action:toggle-alerts",
        section: "actions",
        title: notificationsEnabled
          ? "Disable background alerts"
          : "Enable background alerts",
        subtitle: "Tab title badge & desktop notifications",
        searchText: "alerts notifications background sound badge",
        run: () => {
          close();
          void toggleBackgroundAlerts();
        },
      },
      {
        id: "action:toggle-sidebar",
        section: "actions",
        title: sidebarCollapsed ? "Show sidebar" : "Hide sidebar",
        subtitle: "Toggle session navigation sidebar",
        shortcut: "⌘B",
        searchText: "sidebar sessions toggle panel",
        run: () => {
          close();
          ui.toggleSidebarCollapsed();
        },
      },
      {
        id: "action:qr-connect",
        section: "actions",
        title: "Open on phone (QR code)",
        subtitle: "Show scannable QR code and pairing code for mobile handoff",
        searchText: "qr code scan phone mobile handoff takeover 二维码 扫码",
        run: () => {
          close();
          void openDevicesSheet();
        },
      },
      {
        id: "action:devices",
        section: "actions",
        title: "Devices & connection",
        subtitle: "Inspect paired devices, QR code, and pairing status",
        searchText: "devices pairing connection host qr",
        run: () => {
          close();
          void openDevicesSheet();
        },
      },
    ];

    const scoreList = (list: PaletteItem[]) =>
      list
        .map((item) => ({ item, score: fuzzyScore(query, item.searchText) }))
        .filter((entry) => entry.score >= 0)
        .sort((a, b) => b.score - a.score)
        .map((entry) => entry.item);

    return [...scoreList(sessionItems), ...scoreList(actionItems)];
  }, [
    sessions,
    activeId,
    meta,
    theme,
    hideCompletedTools,
    notificationsEnabled,
    sidebarCollapsed,
    query,
    setOpen,
  ]);

  const clampedIndex =
    items.length === 0 ? 0 : Math.min(activeIndex, items.length - 1);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [clampedIndex, open]);

  if (!open) return null;

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length > 0) {
        setActiveIndex((idx) => (idx + 1) % items.length);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length > 0) {
        setActiveIndex((idx) => (idx - 1 + items.length) % items.length);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      items[clampedIndex]?.run();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  };

  let lastSection: PaletteItem["section"] | null = null;

  return (
    <div
      className={styles.backdrop}
      id="command-palette-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        className={styles.dialog}
        id="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={handleKeyDown}
      >
        <div className={styles.searchRow}>
          <svg
            className={styles.searchIcon}
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            ref={inputRef}
            id="command-palette-input"
            type="search"
            className={styles.input}
            placeholder="Search sessions or commands…"
            aria-label="Search sessions or commands"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
          />
          <span className={styles.kbdHint}>Esc</span>
        </div>

        <div
          className={styles.list}
          role="listbox"
          aria-label="Command palette results"
        >
          {items.length === 0 ? (
            <div className={styles.empty}>No matching sessions or commands</div>
          ) : (
            items.map((item, idx) => {
              const showHeader = item.section !== lastSection;
              lastSection = item.section;
              const isActive = idx === clampedIndex;
              return (
                <div key={item.id}>
                  {showHeader ? (
                    <div className={styles.sectionLabel}>
                      {item.section === "sessions" ? "Sessions" : "Actions"}
                    </div>
                  ) : null}
                  <button
                    ref={isActive ? activeItemRef : null}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    data-palette-id={item.id}
                    className={
                      isActive
                        ? `${styles.item} ${styles.itemActive}`
                        : styles.item
                    }
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={item.run}
                  >
                    <span className={styles.itemMain}>
                      <span className={styles.itemTitle}>{item.title}</span>
                      {item.subtitle ? (
                        <span className={styles.itemMeta}>{item.subtitle}</span>
                      ) : null}
                    </span>
                    <span className={styles.itemRight}>
                      {item.badge ? (
                        <span
                          className={[
                            styles.badge,
                            item.badgeTone === "warn"
                              ? styles.badgeWarn
                              : item.badgeTone === "accent"
                                ? styles.badgeAccent
                                : "",
                          ]
                            .filter(Boolean)
                            .join(" ")}
                        >
                          {item.badge}
                        </span>
                      ) : null}
                      {item.shortcut ? (
                        <span className={styles.kbdHint}>{item.shortcut}</span>
                      ) : null}
                    </span>
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className={styles.footer}>
          <span>↑↓ Navigate · ↵ Select · Esc Close</span>
          <span>⌘K</span>
        </div>
      </div>
    </div>
  );
}
