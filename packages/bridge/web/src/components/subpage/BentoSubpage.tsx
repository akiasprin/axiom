import {
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { openDevicesSheet, setSubpageOpen } from "../../api/sync.ts";
import { toggleBackgroundAlerts } from "../../hooks/useAttentionNotifications.ts";
import { formatNumber, hasWorktreeChangesView } from "../../lib/format.ts";
import { createSplitComponent } from "../../lib/lazy_component.tsx";
import { useSessionFilesStore } from "../../store/sessionFilesStore.ts";
import { useBridgeStore } from "../../store/bridgeStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";
import { useWorktreeStore } from "../../store/worktreeStore.ts";
import { ErrorBoundary } from "../common/ErrorBoundary.tsx";
import { ContextCard } from "./ContextCard.tsx";
import { TaskGraphIdleCard } from "./TaskGraphIdleCard.tsx";

const { Component: LazyTaskDagCard } = createSplitComponent(() =>
  import("./TaskDagCard.tsx").then((m) => ({ default: m.TaskDagCard })),
);
const { Component: LazyWorktreeChangesCard } = createSplitComponent(() =>
  import("./WorktreeChangesCard.tsx").then((m) => ({
    default: m.WorktreeChangesCard,
  })),
);
const { Component: LazyFilesCard } = createSplitComponent(() =>
  import("./FilesCard.tsx").then((m) => ({ default: m.FilesCard })),
);

type InspectorSubTab = "tasks" | "session" | "sync" | "files";

const SYNC_LABELS: Record<string, string> = {
  connecting: "Connecting…",
  online: "Connected",
  offline: "Offline",
  history: "History",
};

function EyeIcon({ hidden }: { hidden: boolean }) {
  return hidden ? (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10.7 5.1A10.6 10.6 0 0 1 12 5c6.5 0 10 7 10 7a18.5 18.5 0 0 1-2.6 3.7" />
      <path d="M6.6 6.6A18.3 18.3 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6" />
      <path d="M14.1 14.1a3 3 0 0 1-4.2-4.2" />
      <path d="m2 2 20 20" />
    </svg>
  ) : (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function BellIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    </svg>
  );
}

function DevicesIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.5" y="4.5" width="14" height="10" rx="2" />
      <path d="M6.5 19.5h6M9.5 14.5v5" />
      <rect x="16.5" y="9.5" width="5" height="10" rx="1.2" />
    </svg>
  );
}

export function BentoSubpage() {
  const subpageOpen = useUiStore((s) => s.subpageOpen);
  const changesOpen = useUiStore((s) => s.changesOpen);
  const hideCompletedTools = useUiStore((s) => s.hideCompletedTools);
  const toggleHideCompletedTools = useUiStore(
    (s) => s.toggleHideCompletedTools,
  );
  const notificationsEnabled = useUiStore((s) => s.notificationsEnabled);
  const selectedDagGraphId = useUiStore((s) => s.selectedDagGraphId);
  const setDagDetailSheetOpen = useUiStore((s) => s.setDagDetailSheetOpen);
  const sessionRequest = useBridgeStore((s) => s.sessionRequest);
  const needsSnapshot = useBridgeStore((s) => s.needsSnapshot);
  const sessionError = useBridgeStore((s) => s.sessionError);
  const online = useBridgeStore((s) => s.online);
  const meta = useTranscriptStore((s) => s.meta);
  const hasChanges = hasWorktreeChangesView(meta);
  const graphs = useMemo(
    () => (meta?.graphs || []).filter((g) => g?.nodes?.length),
    [meta?.graphs],
  );
  const hasGraphs = graphs.length > 0;
  const hasWorktreeView = useWorktreeStore((s) => Boolean(s.view));
  const fileCount = useSessionFilesStore((s) =>
    s.listing && s.listing.sessionId === meta?.sessionId
      ? s.listing.items.length
      : null,
  );
  const fileOpen = useSessionFilesStore(
    (s) =>
      Boolean(s.selectedId) &&
      s.listing !== null &&
      s.listing.sessionId === meta?.sessionId &&
      s.listing.items.some((item) => item.id === s.selectedId),
  );
  const filesOpenRequestSeq = useSessionFilesStore((s) => s.openRequestSeq);

  const [subTab, setSubTab] = useState<InspectorSubTab>("tasks");

  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevChangesOpenRef = useRef(false);

  useEffect(() => {
    // The Files tab stays open while moving between conversations.
    setSubTab((tab) => (tab === "files" ? tab : "tasks"));
  }, [meta?.sessionId]);

  useEffect(() => {
    if (filesOpenRequestSeq > 0) setSubTab("files");
  }, [filesOpenRequestSeq]);

  useEffect(() => {
    if (!hasGraphs && (subTab === "session" || subTab === "sync")) {
      setSubTab("tasks");
    }
  }, [hasGraphs, subTab]);

  const effectiveTab: InspectorSubTab | "changes" = changesOpen
    ? "changes"
    : subTab === "files" || hasGraphs
      ? subTab
      : "tasks";

  const isDagSplit = hasGraphs && effectiveTab === "tasks";

  const activeGraph = useMemo(
    () =>
      graphs.find((g) => g.id === selectedDagGraphId) ||
      graphs.find((g) => g.status === "running") ||
      graphs[graphs.length - 1],
    [graphs, selectedDagGraphId],
  );

  const dagAttentionCount = useMemo(() => {
    if (!activeGraph) return 0;
    return activeGraph.nodes.filter(
      (n) => n.status === "failed" || n.blocker?.status === "needs_reply",
    ).length;
  }, [activeGraph]);

  const dagRunning = useMemo(
    () =>
      Boolean(
        activeGraph &&
        (activeGraph.status === "running" ||
          activeGraph.nodes.some((n) => n.status === "running")),
      ),
    [activeGraph],
  );

  const contextPct = useMemo(() => {
    const used = meta?.telemetry?.inputTokens;
    const win = meta?.telemetry?.contextWindow;
    if (!used || !win) return null;
    return Math.min(100, Math.round((used / win) * 100));
  }, [meta?.telemetry?.contextWindow, meta?.telemetry?.inputTokens]);

  const syncStatus =
    sessionRequest || (needsSnapshot && !sessionError)
      ? "connecting"
      : meta?.ownerId === "history"
        ? "history"
        : online
          ? "online"
          : "offline";

  const syncText =
    syncStatus === "online" && meta?.tuiAttached
      ? "TUI connected"
      : SYNC_LABELS[syncStatus]!;

  useLayoutEffect(() => {
    const wasChanges = prevChangesOpenRef.current;
    prevChangesOpenRef.current = changesOpen;

    if (changesOpen && !wasChanges) {
      closeBtnRef.current?.focus({ preventScroll: true });
    } else if (wasChanges && !changesOpen) {
      const ui = useUiStore.getState();
      const latestMeta = useTranscriptStore.getState().meta;
      if (!ui.subpageOpen && hasWorktreeChangesView(latestMeta)) {
        const origin = ui.changesReturnFocus;
        const target = origin?.isConnected
          ? origin
          : document.getElementById("btn-docket-changes");
        target?.focus({ preventScroll: true });
      }
      useUiStore.setState({ changesReturnFocus: null });
    }
  }, [changesOpen, subpageOpen]);

  const selectInspectorTab = (tab: InspectorSubTab) => {
    setDagDetailSheetOpen(false);
    setSubTab(tab);
    if (changesOpen) setSubpageOpen(true, false);
  };

  const titleText =
    effectiveTab === "changes"
      ? "Workspace changes"
      : effectiveTab === "files"
        ? "Files"
        : effectiveTab === "session"
          ? "Session"
          : effectiveTab === "sync"
            ? "Sync & settings"
            : "Tasks & sync";

  const showActionsInBody = hasGraphs
    ? effectiveTab === "session" || effectiveTab === "sync"
    : effectiveTab === "tasks";

  const actionsWrapClass = hasGraphs
    ? effectiveTab === "session"
      ? "inspector-actions-wrap desk-only"
      : "inspector-actions-wrap"
    : "inspector-actions-wrap mobile-only";

  return (
    <aside
      className={
        subpageOpen
          ? "bento subpage inspector-pane open"
          : "bento subpage inspector-pane"
      }
      id="bento-pane"
      hidden={!subpageOpen}
      data-wide={
        isDagSplit
          ? "dag"
          : changesOpen
            ? "changes"
            : effectiveTab === "files" && fileOpen
              ? "files"
              : undefined
      }
      aria-labelledby="subpage-title"
    >
      <div className="inspector-head">
        {/* Files is always available, so the views are always tabs. */}
        <>
          <h3 id="subpage-title" className="sr-only">
            {titleText}
          </h3>
          <div
            className="inspector-tabs"
            role="tablist"
            aria-label="Inspector views"
          >
            <button
              type="button"
              role="tab"
              className="inspector-tab"
              id="btn-inspector-tasks"
              aria-selected={effectiveTab === "tasks"}
              onClick={() => selectInspectorTab("tasks")}
            >
              {hasGraphs ? (
                <span>Tasks</span>
              ) : (
                <>
                  {/* On a desktop the header carries sync; leave room for Files. */}
                  <span className="desk-only">Tasks</span>
                  <span className="mobile-only">Tasks &amp; sync</span>
                </>
              )}
              {hasGraphs && dagAttentionCount > 0 ? (
                <span className="inspector-tab-badge" data-tone="danger">
                  {formatNumber(dagAttentionCount)}
                </span>
              ) : hasGraphs && dagRunning ? (
                <span className="dot accent pulse" aria-hidden="true" />
              ) : null}
            </button>

            {hasGraphs ? (
              <button
                type="button"
                role="tab"
                className="inspector-tab"
                id="btn-inspector-session"
                aria-selected={effectiveTab === "session"}
                onClick={() => selectInspectorTab("session")}
              >
                <span>Session</span>
                {contextPct !== null ? (
                  <span className="inspector-tab-meta">{`${contextPct}%`}</span>
                ) : null}
              </button>
            ) : null}

            {hasGraphs ? (
              <button
                type="button"
                role="tab"
                className="inspector-tab mobile-only"
                id="btn-inspector-sync"
                aria-selected={effectiveTab === "sync"}
                onClick={() => selectInspectorTab("sync")}
              >
                <span
                  className="inspector-tab-dot"
                  data-status={syncStatus}
                  aria-hidden="true"
                />
                <span>Sync</span>
              </button>
            ) : null}

            <button
              type="button"
              role="tab"
              className="inspector-tab"
              id="btn-inspector-files"
              aria-selected={effectiveTab === "files"}
              onClick={() => selectInspectorTab("files")}
            >
              <span>Files</span>
              {fileCount ? (
                <span className="inspector-tab-meta">
                  {formatNumber(fileCount)}
                </span>
              ) : null}
            </button>

            {hasChanges ? (
              <button
                type="button"
                role="tab"
                className="inspector-tab"
                id="btn-inspector-changes"
                aria-selected={changesOpen}
                onClick={() => {
                  setDagDetailSheetOpen(false);
                  setSubpageOpen(true, true);
                }}
              >
                Changes
              </button>
            ) : null}
          </div>
        </>

        <div className="inspector-head-actions">
          <div
            className="inspector-quick-bar desk-only"
            role="group"
            aria-label="Quick actions"
          >
            <button
              type="button"
              className="ibtn inspector-quick-btn"
              id="btn-toggle-completed-tools"
              aria-pressed={hideCompletedTools}
              data-active={hideCompletedTools ? "true" : undefined}
              title={
                hideCompletedTools
                  ? "Hide completed tool calls (Hidden in chat)"
                  : "Hide completed tool calls (Visible in chat)"
              }
              onClick={toggleHideCompletedTools}
            >
              <EyeIcon hidden={hideCompletedTools} />
              <span className="sr-only" id="tool-vis-text">
                Hide completed tool calls
              </span>
            </button>

            <button
              type="button"
              className="ibtn inspector-quick-btn"
              id="btn-toggle-alerts"
              aria-pressed={notificationsEnabled}
              data-active={notificationsEnabled ? "true" : undefined}
              title={
                notificationsEnabled
                  ? "Background alerts (Title badge and notifications)"
                  : "Background alerts (Title badge only)"
              }
              onClick={() => void toggleBackgroundAlerts()}
            >
              <BellIcon />
              <span className="sr-only">Background alerts</span>
            </button>

            <button
              type="button"
              className="inspector-status-pill"
              id="btn-devices"
              title={`Devices & connection (${syncText})`}
              aria-label={`Devices & connection: ${syncText}`}
              onClick={() => void openDevicesSheet()}
            >
              <span
                className="inspector-action-status"
                id="m-sync-text"
                data-status={syncStatus}
              >
                <span className="inspector-status-label">{syncText}</span>
              </span>
            </button>
          </div>

          <span
            className="inspector-head-divider desk-only"
            aria-hidden="true"
          />
          <kbd className="inspector-kbd desk-only" aria-hidden="true">
            ⌘.
          </kbd>
          <button
            ref={closeBtnRef}
            type="button"
            className="ibtn inspector-close"
            id="btn-close-bento"
            aria-label="Close panel"
            title="Close panel (Esc)"
            onClick={() => setSubpageOpen(false)}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>

      <div
        className={
          isDagSplit ? "inspector-body is-dag-split" : "inspector-body"
        }
      >
        <div
          className={
            isDagSplit ? "subpage-inner is-dag-split" : "subpage-inner"
          }
        >
          <ErrorBoundary label="context card" resetKey={meta?.sessionId ?? ""}>
            <ContextCard
              hidden={
                changesOpen ||
                effectiveTab === "files" ||
                (hasGraphs && effectiveTab !== "session")
              }
            />
          </ErrorBoundary>

          <ErrorBoundary label="task graph" resetKey={meta?.sessionId ?? ""}>
            {hasGraphs ? (
              <Suspense
                fallback={
                  <TaskGraphIdleCard
                    hidden={changesOpen || effectiveTab !== "tasks"}
                    loading
                  />
                }
              >
                <LazyTaskDagCard
                  hidden={changesOpen || effectiveTab !== "tasks"}
                />
              </Suspense>
            ) : (
              <TaskGraphIdleCard hidden={effectiveTab !== "tasks"} />
            )}
          </ErrorBoundary>

          <ErrorBoundary label="files" resetKey={meta?.sessionId ?? ""}>
            {effectiveTab === "files" ? (
              <Suspense fallback={null}>
                <LazyFilesCard hidden={false} />
              </Suspense>
            ) : null}
          </ErrorBoundary>

          <ErrorBoundary
            label="workspace changes"
            resetKey={meta?.sessionId ?? ""}
          >
            <div
              className="subpage-diff-card"
              id="bento-diff-card"
              hidden={!changesOpen}
            >
              {hasWorktreeView ? (
                <Suspense fallback={null}>
                  <LazyWorktreeChangesCard />
                </Suspense>
              ) : null}
            </div>
          </ErrorBoundary>

          <div className={actionsWrapClass} hidden={!showActionsInBody}>
            <div
              className="inspector-actions"
              role="group"
              aria-label="Preferences and sync"
            >
              <button
                type="button"
                className="inspector-action-btn"
                aria-pressed={hideCompletedTools}
                data-active={hideCompletedTools ? "true" : undefined}
                onClick={toggleHideCompletedTools}
              >
                <span className="inspector-action-icon" aria-hidden="true">
                  <EyeIcon hidden={hideCompletedTools} />
                </span>
                <span className="inspector-action-copy">
                  <span className="inspector-action-label">
                    Hide completed tool calls
                  </span>
                  <span className="inspector-action-meta">
                    {hideCompletedTools ? "Hidden in chat" : "Visible in chat"}
                  </span>
                </span>
                <span className="inspector-switch" aria-hidden="true" />
              </button>

              <button
                type="button"
                className="inspector-action-btn"
                aria-pressed={notificationsEnabled}
                data-active={notificationsEnabled ? "true" : undefined}
                onClick={() => void toggleBackgroundAlerts()}
              >
                <span className="inspector-action-icon" aria-hidden="true">
                  <BellIcon />
                </span>
                <span className="inspector-action-copy">
                  <span className="inspector-action-label">
                    Background alerts
                  </span>
                  <span className="inspector-action-meta">
                    {notificationsEnabled
                      ? "Title badge and notifications"
                      : "Title badge only"}
                  </span>
                </span>
                <span className="inspector-switch" aria-hidden="true" />
              </button>

              <button
                type="button"
                className="inspector-action-btn"
                onClick={() => void openDevicesSheet()}
              >
                <span className="inspector-action-icon" aria-hidden="true">
                  <DevicesIcon />
                </span>
                <span className="inspector-action-copy">
                  <span className="inspector-action-label">
                    Devices &amp; connection
                  </span>
                  <span
                    className="inspector-action-meta inspector-action-status"
                    data-status={syncStatus}
                  >
                    {syncText}
                  </span>
                </span>
                <svg
                  className="inspector-action-chevron"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m9 6 6 6-6 6" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
