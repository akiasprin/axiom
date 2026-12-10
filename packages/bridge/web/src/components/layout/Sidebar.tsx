import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  BridgeSessionSummary,
  BridgeWorktreeChangedFile,
} from "../../types.ts";
import {
  openDevicesSheet,
  openNewSession,
  openSessionWorktreeChanges,
  selectSession,
} from "../../api/sync.ts";
import { useMobileDrawerMotion } from "../../hooks/useMobileDrawerMotion.ts";
import {
  formatCount,
  formatNumber,
  formatSessionTime,
  prefersChatMotion,
  sessionDisplayTitle,
} from "../../lib/format.ts";
import { type SessionFilter, useBridgeStore } from "../../store/bridgeStore.ts";
import { useSessionChangesStore } from "../../store/sessionChangesStore.ts";
import {
  clampSidebarWidth,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  useUiStore,
} from "../../store/uiStore.ts";

function needsAttention(session: BridgeSessionSummary): boolean {
  const coord =
    session.coordination ?? session.docket?.presentation?.coordination;
  return (
    session.pendingCount > 0 ||
    session.docket?.presentation?.status === "paused" ||
    Boolean(coord?.pendingReadyForMain) ||
    coord?.mergeStatus === "conflict"
  );
}

function repoShortName(key: string): string {
  const parts = key.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || key;
}

function coordinationChip(s: BridgeSessionSummary): {
  label: string;
  tone: "ready" | "conflict" | "behind" | "overlap";
  title: string;
} | null {
  const coord = s.coordination ?? s.docket?.presentation?.coordination;
  if (!coord) return null;
  if (coord.role === "main" && coord.pendingReadyForMain > 0) {
    return {
      label: `${coord.pendingReadyForMain} ready`,
      tone: "ready",
      title: `${coord.pendingReadyForMain} worktree delivery ready for main`,
    };
  }
  if (coord.mergeStatus === "conflict") {
    const count = coord.conflictFiles?.length;
    return {
      label: count ? `conflict (${count})` : "conflict",
      tone: "conflict",
      title: coord.conflictFiles?.length
        ? `Merge conflict with main: ${coord.conflictFiles.join(", ")}`
        : "Merge conflict with main",
    };
  }
  if (coord.behindMain && coord.behindMain > 0) {
    return {
      label: `↓${coord.behindMain}`,
      tone: "behind",
      title: `${coord.behindMain} commit${coord.behindMain === 1 ? "" : "s"} behind main`,
    };
  }
  if (coord.pathOverlaps > 0) {
    return {
      label: `${coord.pathOverlaps} overlap`,
      tone: "overlap",
      title: `${coord.pathOverlaps} overlapping path${coord.pathOverlaps === 1 ? "" : "s"} with peer worktrees`,
    };
  }
  return null;
}

function hasChangesView(s: BridgeSessionSummary): boolean {
  if (!s.live || !s.docket) return false;
  if (s.docket.presentation) {
    return s.docket.presentation.actions.includes("changes");
  }
  return s.docket.stage === "Work" || s.docket.stage === "Exit";
}

function worktreeTooltip(s: BridgeSessionSummary): string {
  if (s.docket?.presentation) {
    return [
      s.docket.presentation.summary,
      s.docket.presentation.base,
      s.docket.presentation.branch,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (s.docket) {
    return [
      s.branch,
      s.docket.title,
      s.docket.stage,
      s.docket.status,
      s.docket.detail,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  return s.branch || "";
}

/**
 * Short ref for the row: the worktree or session branch, else a detached
 * commit. An empty string marks a worktree whose host sent no ref (icon only).
 */
function branchLabel(s: BridgeSessionSummary): string | null {
  const presentation = s.docket?.presentation;
  const branch = presentation?.branch || s.branch;
  if (branch) return branch;
  if (presentation?.baseCommit)
    return `@${presentation.baseCommit.slice(0, 7)}`;
  return s.docket ? "" : null;
}

interface WorkspaceGroup {
  key: string;
  label: string;
  hasRepoTree: boolean;
  items: BridgeSessionSummary[];
}

/**
 * Group by canonical Git repository (falling back to workspace name).
 * Ordinary groups preserve exact directory order; repository groups containing
 * both main and parallel worktree sessions order main parents before indented worktree children.
 */
function groupByWorkspace(sessions: BridgeSessionSummary[]): WorkspaceGroup[] {
  const groups = new Map<
    string,
    { label: string; items: BridgeSessionSummary[] }
  >();
  for (const session of sessions) {
    const key = session.repository || session.workspace || "Workspace";
    const label = session.repository
      ? repoShortName(session.repository)
      : session.workspace || "Workspace";
    const existing = groups.get(key);
    if (existing) existing.items.push(session);
    else groups.set(key, { label, items: [session] });
  }
  return Array.from(groups, ([key, { label, items }]) => {
    const hasMain = items.some((s) => s.worktreeRole === "main");
    const hasWorktree = items.some(
      (s) =>
        s.worktreeRole === "worktree" ||
        (Boolean(s.repository) && Boolean(s.docket)),
    );
    const hasRepoTree = hasMain && hasWorktree;
    if (!hasRepoTree) {
      return { key, label, hasRepoTree: false, items };
    }
    const mains = items.filter(
      (s) => s.worktreeRole !== "worktree" && !s.docket,
    );
    const worktrees = items.filter(
      (s) => s.worktreeRole === "worktree" || Boolean(s.docket),
    );
    return {
      key,
      label,
      hasRepoTree: true,
      items: [...mains, ...worktrees],
    };
  });
}

const COLLAPSED_WORKSPACES_KEY = "axiom_bridge_collapsed_workspaces";

function readCollapsedWorkspaces(): Set<string> {
  try {
    const stored = JSON.parse(
      localStorage.getItem(COLLAPSED_WORKSPACES_KEY) ?? "[]",
    ) as unknown;
    return new Set(
      Array.isArray(stored)
        ? stored.filter((v): v is string => typeof v === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

function writeCollapsedWorkspaces(keys: ReadonlySet<string>): void {
  try {
    localStorage.setItem(COLLAPSED_WORKSPACES_KEY, JSON.stringify([...keys]));
  } catch {
    // The fold still applies for this page session.
  }
}

function WorktreeIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="4.5" cy="3.5" r="1.75" />
      <circle cx="4.5" cy="12.5" r="1.75" />
      <circle cx="11.5" cy="5.5" r="1.75" />
      <path d="M4.5 5.25v5.5M11.5 7.25c0 2.5-2.2 3-7 3" />
    </svg>
  );
}

/** A container for Docker sessions, a laptop for host sessions. */
function RuntimeIcon({
  runtime,
}: {
  runtime: BridgeSessionSummary["runtime"];
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {runtime === "docker" ? (
        <path d="M8 1.75 2.5 4.6v6.8L8 14.25l5.5-2.85V4.6zM2.5 4.6 8 7.45l5.5-2.85M8 7.45v6.8" />
      ) : (
        <path d="M3.25 3.5h9.5a.75.75 0 0 1 .75.75v6H2.5v-6a.75.75 0 0 1 .75-.75zM1.5 12.5h13" />
      )}
    </svg>
  );
}

const CHANGES_EXCERPT_FILES = 3;

const changeMarks: Record<BridgeWorktreeChangedFile["kind"], string> = {
  created: "A",
  modified: "M",
  deleted: "D",
};

/** Read the list again when the worktree or its activity changes. */
function changesKey(s: BridgeSessionSummary): string {
  const view = s.docket?.presentation;
  return [view?.id, view?.revision, s.docket?.stage, s.updatedAt, s.running]
    .map(String)
    .join("|");
}

/** The first changed files of a worktree session; opens its Changes view. */
function WorktreeChangesExcerpt({
  session,
  onOpen,
}: {
  session: BridgeSessionSummary;
  onOpen: () => void;
}) {
  const key = changesKey(session);
  const request = useSessionChangesStore((s) => s.request);
  const files = useSessionChangesStore((s) => s.bySession[session.id]?.files);
  useEffect(() => {
    request(session.id, key);
  }, [request, session.id, key]);
  if (!files?.length) return null;
  const shown = files.slice(0, CHANGES_EXCERPT_FILES);
  const more = files.length - shown.length;
  return (
    <button
      type="button"
      className="s-changes"
      title="Open worktree changes"
      aria-label={`Changes in ${sessionDisplayTitle(session)}: ${formatCount(files.length, "file")}`}
      onClick={onOpen}
    >
      {shown.map((file) => (
        <span
          key={file.path}
          className="s-change"
          data-kind={file.kind}
          title={file.path}
        >
          <span className="s-change-mark" aria-hidden="true">
            {changeMarks[file.kind]}
          </span>
          <span className="s-change-name">
            {file.path.split("/").filter(Boolean).at(-1) || file.path}
          </span>
          {file.added === null || file.removed === null ? (
            <span className="s-change-stat">bin</span>
          ) : (
            <span className="s-change-stat">
              <span className="add">+{formatNumber(file.added)}</span>{" "}
              <span className="del">−{formatNumber(file.removed)}</span>
            </span>
          )}
        </span>
      ))}
      {more > 0 ? (
        <span className="s-change-more">+{formatNumber(more)} more</span>
      ) : null}
    </button>
  );
}

function FolderIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2h7.4A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function Sidebar() {
  const sessions = useBridgeStore((s) => s.sessions);
  const sessionsLoaded = useBridgeStore((s) => s.sessionsLoaded);
  const activeId = useBridgeStore((s) => s.activeId);
  const filter = useBridgeStore((s) => s.filter);
  const search = useBridgeStore((s) => s.search);
  const host = useBridgeStore((s) => s.host);
  const online = useBridgeStore((s) => s.online);
  const animateSessionMovesSeq = useBridgeStore(
    (s) => s.animateSessionMovesSeq,
  );
  const setFilter = useBridgeStore((s) => s.setFilter);
  const setSearch = useBridgeStore((s) => s.setSearch);

  const mobileDrawerOpen = useUiStore((s) => s.mobileDrawerOpen);
  const setMobileDrawerOpen = useUiStore((s) => s.setMobileDrawerOpen);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const setSidebarWidth = useUiStore((s) => s.setSidebarWidth);
  const toggleSidebarCollapsed = useUiStore((s) => s.toggleSidebarCollapsed);

  const [resizing, setResizing] = useState(false);
  const resizeHandleRef = useRef<HTMLDivElement | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const maxSidebarWidth = () => {
    const viewportW = typeof window !== "undefined" ? window.innerWidth : 1440;
    return Math.max(
      SIDEBAR_WIDTH_MIN,
      Math.min(SIDEBAR_WIDTH_MAX, Math.floor(viewportW * 0.45)),
    );
  };

  const applyLiveSidebarWidth = (width: number) => {
    document
      .getElementById("app-shell")
      ?.style.setProperty("--sb-custom-w", `${width}px`);
    resizeHandleRef.current?.setAttribute("aria-valuenow", String(width));
  };

  const handleResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (sidebarCollapsed) return;
    if (!Number.isFinite(e.clientX)) return;
    e.preventDefault();
    resizeCleanupRef.current?.();

    const startX = e.clientX;
    const measured = sidebarRef.current?.getBoundingClientRect().width ?? 0;
    const startWidth =
      measured > 0 ? Math.round(measured) : useUiStore.getState().sidebarWidth;
    const pointerId = e.pointerId;
    const handleEl = resizeHandleRef.current;
    try {
      handleEl?.setPointerCapture?.(pointerId);
    } catch {
      // Synthetic pointer events in tests may not register an active pointer ID.
    }

    let latestWidth = startWidth;
    let moved = false;
    setResizing(true);
    document.documentElement.dataset.sidebarResize = "true";

    const matchesPointer = (ev?: PointerEvent) =>
      !ev ||
      typeof pointerId !== "number" ||
      typeof ev.pointerId !== "number" ||
      ev.pointerId === pointerId;

    const onMove = (moveEvent: PointerEvent) => {
      if (!matchesPointer(moveEvent)) return;
      if (!Number.isFinite(moveEvent.clientX)) return;
      const delta = moveEvent.clientX - startX;
      if (delta !== 0) moved = true;
      latestWidth = clampSidebarWidth(startWidth + delta, maxSidebarWidth());
      applyLiveSidebarWidth(latestWidth);
    };

    const finish = (endEvent?: PointerEvent) => {
      if (!matchesPointer(endEvent)) return;
      cleanup();
      if (moved) {
        setSidebarWidth(latestWidth);
      }
    };

    const cancel = (cancelEvent?: PointerEvent) => {
      if (!matchesPointer(cancelEvent)) return;
      cleanup();
      applyLiveSidebarWidth(useUiStore.getState().sidebarWidth);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      try {
        handleEl?.releasePointerCapture?.(pointerId);
      } catch {
        // Ignore if capture was already released.
      }
      delete document.documentElement.dataset.sidebarResize;
      setResizing(false);
      resizeCleanupRef.current = null;
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
  };

  const handleResizeKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (sidebarCollapsed) return;
    const step = e.shiftKey ? 40 : 16;
    const maxW = maxSidebarWidth();
    if (e.key === "ArrowRight") {
      e.preventDefault();
      setSidebarWidth(clampSidebarWidth(sidebarWidth + step, maxW));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setSidebarWidth(clampSidebarWidth(sidebarWidth - step, maxW));
    } else if (e.key === "Home") {
      e.preventDefault();
      setSidebarWidth(SIDEBAR_WIDTH_MIN);
    } else if (e.key === "End") {
      e.preventDefault();
      setSidebarWidth(maxW);
    } else if (e.key === "Enter" || e.key === "0") {
      e.preventDefault();
      setSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
    }
  };

  const sidebarRef = useRef<HTMLElement | null>(null);
  const scrimRef = useRef<HTMLButtonElement | null>(null);
  const drawer = useMobileDrawerMotion(mobileDrawerOpen, setMobileDrawerOpen, {
    sidebar: sidebarRef,
    scrim: scrimRef,
  });

  const attentionCount = useMemo(
    () => sessions.filter(needsAttention).length,
    [sessions],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (filter === "attention" && !needsAttention(s)) return false;
      if (filter === "running" && !s.running) return false;
      if (
        q &&
        !`${sessionDisplayTitle(s)} ${s.workspace} ${s.repository ?? ""} ${s.worktreeRole ?? ""} ${s.branch ?? ""} ${s.docket?.stage ?? ""} ${s.docket?.detail ?? ""} ${s.id ?? ""}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [sessions, filter, search]);

  const [collapsed, setCollapsed] = useState(readCollapsedWorkspaces);
  const searching = search.trim().length > 0;
  const groups = useMemo(() => groupByWorkspace(filtered), [filtered]);
  // Search shows every match, even inside folded workspaces.
  const isOpen = (key: string) => searching || !collapsed.has(key);
  const displayed = groups.flatMap((group) =>
    isOpen(group.key) ? group.items : [],
  );
  // Folded workspaces still list their headers; only an empty filter result,
  // or a directory that has not arrived yet, shows the empty state.
  const emptyMessage = !sessionsLoaded
    ? "Loading sessions…"
    : sessions.length === 0
      ? "No sessions yet"
      : searching
        ? "No matching sessions"
        : filter === "attention"
          ? "Nothing needs your attention"
          : filter === "running"
            ? "No running sessions"
            : "No matching sessions";
  const toggleWorkspace = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeCollapsedWorkspaces(next);
      return next;
    });
  };

  const listRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const prevOrderRef = useRef<string[]>([]);
  const prevPositionsRef = useRef(
    new Map<string, { top: number; height: number }>(),
  );
  const prevListWidthRef = useRef(0);
  const prevAnimSeqRef = useRef(0);
  const motionsRef = useRef(new Map<string, Animation>());

  useEffect(() => {
    const onResize = () => {
      prevPositionsRef.current.clear();
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      for (const anim of motionsRef.current.values()) anim.cancel();
      motionsRef.current.clear();
    };
  }, []);

  // FLIP animation for reordered session items on live directory pushes.
  const orderKey = displayed.map((s) => s.id).join("\0");
  useLayoutEffect(() => {
    const list = listRef.current;
    const ids = displayed.map((s) => s.id);
    const prevIds = prevOrderRef.current;
    const orderChanged =
      prevIds.length !== ids.length || ids.some((id, i) => prevIds[i] !== id);
    const bounds = list?.getBoundingClientRect();
    const widthStable =
      Boolean(bounds) &&
      Math.abs((bounds?.width ?? 0) - prevListWidthRef.current) < 1;
    const shouldAnimate =
      orderChanged &&
      widthStable &&
      animateSessionMovesSeq !== prevAnimSeqRef.current &&
      prevPositionsRef.current.size > 0 &&
      Boolean(list?.clientHeight) &&
      prefersChatMotion() &&
      Boolean(list && window.getComputedStyle(list).visibility !== "hidden");

    if (shouldAnimate && list && bounds) {
      const scrollTop = list.scrollTop;
      const viewBottom = scrollTop + list.clientHeight;
      const inView = (pos: { top: number; height: number }) =>
        pos.top + pos.height > scrollTop && pos.top < viewBottom;
      for (const id of ids) {
        const before = prevPositionsRef.current.get(id);
        const button = rowRefs.current.get(id);
        if (!before || !button?.animate) continue;
        motionsRef.current.get(id)?.cancel();
        const afterRect = button.getBoundingClientRect();
        const after = {
          top: afterRect.top - bounds.top + scrollTop,
          height: afterRect.height,
        };
        const distance = before.top - after.top;
        if (Math.abs(distance) < 1 || (!inView(before) && !inView(after)))
          continue;
        motionsRef.current.set(
          id,
          button.animate(
            [
              { transform: `translateY(${distance}px)` },
              { transform: "translateY(0)" },
            ],
            { duration: 190, easing: "cubic-bezier(0.22, 0.8, 0.25, 1)" },
          ),
        );
      }
    }

    prevOrderRef.current = ids;
    prevAnimSeqRef.current = animateSessionMovesSeq;
    const nextPositions = new Map<string, { top: number; height: number }>();
    if (list && bounds) {
      prevListWidthRef.current = bounds.width;
      const scrollTop = list.scrollTop;
      for (const id of ids) {
        const btn = rowRefs.current.get(id);
        if (btn) {
          const rect = btn.getBoundingClientRect();
          nextPositions.set(id, {
            top: rect.top - bounds.top + scrollTop,
            height: rect.height,
          });
        }
      }
    }
    prevPositionsRef.current = nextPositions;
  }, [orderKey, animateSessionMovesSeq]);

  const filters: Array<{ id: SessionFilter; label: string }> = [
    { id: "all", label: "All" },
    { id: "attention", label: "Attention" },
    { id: "running", label: "Running" },
  ];

  const renderSession = (s: BridgeSessionSummary, hasRepoTree: boolean) => {
    const attention = needsAttention(s);
    const badgeClass = attention ? "approval" : s.running ? "running" : "idle";
    const coord = s.coordination ?? s.docket?.presentation?.coordination;
    const badgeText =
      s.pendingCount > 0
        ? "Attention"
        : coord?.pendingReadyForMain
          ? `${coord.pendingReadyForMain} ready`
          : coord?.mergeStatus === "conflict"
            ? "Conflict"
            : s.docket?.presentation?.status === "paused"
              ? "Paused"
              : s.running
                ? "Running"
                : s.live
                  ? "Live"
                  : "History";
    const state = attention
      ? "attention"
      : s.running
        ? "running"
        : s.live
          ? "live"
          : "idle";
    const branch = branchLabel(s);
    const isWorktreeChild =
      hasRepoTree && (s.worktreeRole === "worktree" || Boolean(s.docket));
    const isMainParent = hasRepoTree && s.worktreeRole === "main" && !s.docket;
    const chip = coordinationChip(s);
    const showChanges = hasChangesView(s);
    const runtimeLabel = s.runtime === "docker" ? "Docker" : "Host";
    const rowButton = (
      <button
        key={s.id}
        ref={(node) => {
          if (node) rowRefs.current.set(s.id, node);
          else rowRefs.current.delete(s.id);
        }}
        type="button"
        className={
          isWorktreeChild ? "session-item is-wt-child" : "session-item"
        }
        data-state={state}
        data-role={s.worktreeRole}
        data-worktree-child={isWorktreeChild ? "true" : undefined}
        aria-current={s.id === activeId}
        onClick={() => {
          void selectSession(s.id, "push");
          setMobileDrawerOpen(false);
        }}
      >
        <span
          className="s-runtime"
          data-runtime={s.runtime}
          title={`${runtimeLabel} session`}
        >
          <RuntimeIcon runtime={s.runtime} />
          <span className="sr-only">{runtimeLabel}</span>
        </span>
        <span className="s-name">{sessionDisplayTitle(s)}</span>
        {isMainParent ? <span className="s-role-tag">main</span> : null}
        {chip ? (
          <span className={`s-coord-pill ${chip.tone}`} title={chip.title}>
            {chip.label}
          </span>
        ) : null}
        {branch !== null ? (
          <span
            className={s.docket ? "s-branch worktree" : "s-branch"}
            title={worktreeTooltip(s) || "Worktree"}
          >
            <WorktreeIcon />
            {branch ? <span className="s-branch-name">{branch}</span> : null}
          </span>
        ) : !chip && !isMainParent ? (
          <time className="s-time" dateTime={s.updatedAt}>
            {formatSessionTime(s.updatedAt)}
          </time>
        ) : null}
        <span className={`s-badge ${badgeClass}`}>{badgeText}</span>
      </button>
    );
    if (!showChanges) return rowButton;
    return (
      <div
        key={s.id}
        className={
          isWorktreeChild ? "session-row-wrap is-wt-child" : "session-row-wrap"
        }
      >
        {rowButton}
        <WorktreeChangesExcerpt
          session={s}
          onOpen={() => {
            void openSessionWorktreeChanges(s.id);
            setMobileDrawerOpen(false);
          }}
        />
      </div>
    );
  };

  return (
    <>
      <button
        ref={scrimRef}
        type="button"
        className="drawer-scrim"
        id="drawer-scrim"
        aria-label="Close sessions"
        hidden={!mobileDrawerOpen && !drawer.active}
        onClick={() => {
          if (drawer.consumeDragClick()) return;
          setMobileDrawerOpen(false);
        }}
      />

      <aside
        ref={sidebarRef}
        className={mobileDrawerOpen ? "sidebar open" : "sidebar"}
        id="sidebar"
        aria-label="Sessions"
      >
        <div className="sidebar-head">
          <div className="brand">
            <img
              className="axiom-mark"
              src="/axiom-icon.svg"
              width={24}
              height={24}
              alt=""
            />
            <h2>Axiom</h2>
          </div>
          <div className="sidebar-head-actions">
            <button
              type="button"
              className="ibtn sidebar-new"
              id="btn-new-session"
              title="New session"
              aria-label="New session"
              onClick={openNewSession}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
            <button
              type="button"
              className="ibtn desk-only"
              id="btn-collapse-sidebar"
              title="Collapse sidebar (⌘B)"
              aria-label="Collapse sidebar"
              onClick={toggleSidebarCollapsed}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                aria-hidden="true"
              >
                <rect x="3" y="4" width="18" height="16" rx="3" />
                <line x1="9" y1="4" x2="9" y2="20" />
              </svg>
            </button>
          </div>
        </div>

        <div className="sidebar-search">
          <svg
            className="s-ico"
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            id="session-search"
            type="search"
            placeholder="Search sessions, paths, IDs…"
            autoComplete="off"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <span className="kbd" aria-hidden="true">
            ⌘K
          </span>
        </div>

        <div className="sidebar-filter" id="drawer-filter">
          {filters.map((item) => (
            <button
              key={item.id}
              type="button"
              className="filter-pill"
              data-filter={item.id}
              aria-pressed={filter === item.id}
              onClick={() => setFilter(item.id)}
            >
              {item.label}
              {item.id === "attention" ? (
                <>
                  {" "}
                  <span
                    className="filter-count"
                    id="filter-attn-count"
                    hidden={attentionCount === 0}
                  >
                    {formatNumber(attentionCount)}
                  </span>
                </>
              ) : null}
            </button>
          ))}
        </div>

        <div className="session-list" id="session-list" ref={listRef}>
          {!filtered.length ? (
            <div className="empty-state" role="status">
              {emptyMessage}
            </div>
          ) : (
            groups.map((group) => {
              const open = isOpen(group.key);
              return (
                <div
                  key={group.key}
                  className="ws-group"
                  role="group"
                  aria-label={group.key}
                >
                  <button
                    type="button"
                    className="ws-head"
                    aria-expanded={open}
                    title={group.key}
                    onClick={() => toggleWorkspace(group.key)}
                  >
                    <span className="ws-chev">
                      <ChevronIcon />
                    </span>
                    <span className="ws-folder">
                      <FolderIcon />
                    </span>
                    <span className="ws-name">{group.label}</span>
                    <span className="ws-count">
                      {formatNumber(group.items.length)}
                    </span>
                  </button>
                  {open ? (
                    <div
                      className={
                        group.hasRepoTree ? "ws-rows has-repo-tree" : "ws-rows"
                      }
                    >
                      {group.items.map((item) =>
                        renderSession(item, group.hasRepoTree),
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        <div className="sidebar-foot">
          <span className="host-meta">
            <span className={online ? "dot ok" : "dot warn"} />
            <span>{online ? "Connected" : "Offline"}</span>
          </span>
          <button
            type="button"
            className="host-label host-label-btn"
            id="host-label"
            title="Show QR code & paired devices"
            onClick={() => {
              setMobileDrawerOpen(false);
              void openDevicesSheet();
            }}
          >
            {host ? `LAN ${host}` : "LAN gateway"}
          </button>
        </div>

        <div
          ref={resizeHandleRef}
          id="sidebar-resize-handle"
          className="sidebar-resize-handle desk-only"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          aria-controls="sidebar"
          aria-valuemin={SIDEBAR_WIDTH_MIN}
          aria-valuemax={SIDEBAR_WIDTH_MAX}
          aria-valuenow={sidebarWidth}
          data-resizing={resizing ? "true" : undefined}
          title="Drag to resize · Double-click to reset"
          tabIndex={sidebarCollapsed ? -1 : 0}
          onPointerDown={handleResizePointerDown}
          onDoubleClick={() => setSidebarWidth(SIDEBAR_WIDTH_DEFAULT)}
          onKeyDown={handleResizeKeyDown}
        />
      </aside>
    </>
  );
}
