import { useMemo } from "react";
import { openDevicesSheet, setSubpageOpen } from "../../api/sync.ts";
import { formatNumber, sessionDisplayTitle } from "../../lib/format.ts";
import { useBridgeStore } from "../../store/bridgeStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";

export function ChatHeader() {
  const sessions = useBridgeStore((s) => s.sessions);

  const meta = useTranscriptStore((s) => s.meta);

  const theme = useUiStore((s) => s.theme);
  const toggleTheme = useUiStore((s) => s.toggleTheme);
  const toggleSidebarCollapsed = useUiStore((s) => s.toggleSidebarCollapsed);
  const setMobileDrawerOpen = useUiStore((s) => s.setMobileDrawerOpen);
  const subpageOpen = useUiStore((s) => s.subpageOpen);
  const sessionSearchOpen = useUiStore((s) => s.sessionSearchOpen);
  const setSessionSearchOpen = useUiStore((s) => s.setSessionSearchOpen);

  const attentionCount = useMemo(
    () =>
      sessions.filter(
        (s) =>
          s.pendingCount > 0 || s.docket?.presentation?.status === "paused",
      ).length,
    [sessions],
  );

  const hasRunningTasks = useMemo(
    () =>
      Boolean(
        meta?.graphs?.some(
          (g) =>
            g.status === "running" ||
            g.nodes.some((n) => n.status === "running"),
        ),
      ),
    [meta?.graphs],
  );

  const titleText = meta
    ? sessionDisplayTitle(meta)
    : "Select or create a session";
  const light = theme === "light";
  const themeLabel = light ? "Switch to dark mode" : "Switch to light mode";

  return (
    <header className="m-header">
      <button
        type="button"
        className="float-pill icon-only desk-only"
        id="btn-toggle-sidebar"
        title="Toggle sidebar (⌘B)"
        aria-label="Toggle sidebar"
        onClick={toggleSidebarCollapsed}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
        >
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <line x1="9" y1="4" x2="9" y2="20" />
        </svg>
      </button>

      <button
        type="button"
        className="float-pill icon-only mobile-only"
        id="btn-open-drawer"
        aria-label="Sessions"
        onClick={() => {
          // The inspector sits outside the page that slides aside as a card.
          if (subpageOpen) setSubpageOpen(false);
          setMobileDrawerOpen(true);
        }}
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <rect x="3.5" y="4.5" width="17" height="15" rx="3.5" />
          <path d="M10 4.5v15M6 9h1.5M6 12h1.5M6 15h1.5" />
        </svg>
        <span
          className="badge-count"
          id="drawer-badge"
          hidden={attentionCount === 0}
        >
          {formatNumber(attentionCount)}
        </span>
      </button>

      <div className="m-title" id="m-title" title={titleText}>
        {titleText}
      </div>

      {meta ? (
        <button
          type="button"
          className={
            sessionSearchOpen
              ? "float-pill icon-only active"
              : "float-pill icon-only"
          }
          id="btn-session-search"
          aria-label="Search in conversation"
          aria-pressed={sessionSearchOpen}
          title="Search in conversation (⌘⇧F)"
          onClick={() => setSessionSearchOpen(!sessionSearchOpen)}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
        </button>
      ) : null}

      <button
        type="button"
        className="float-pill icon-only desk-only"
        id="btn-qr-connect"
        aria-label="Open on phone via QR code"
        title="Open on phone (QR code)"
        onClick={() => void openDevicesSheet()}
      >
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
          <rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1" />
          <rect x="14" y="3.5" width="6.5" height="6.5" rx="1" />
          <rect x="3.5" y="14" width="6.5" height="6.5" rx="1" />
          <path d="M14 14h2.5v2.5H14zM18.5 14h2M14 18.5v2M18 18.5h2.5v2" />
        </svg>
      </button>

      <button
        type="button"
        className="float-pill icon-only"
        id="btn-theme"
        aria-label={themeLabel}
        title={themeLabel}
        onClick={toggleTheme}
      >
        <svg
          id="theme-sun"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          aria-hidden="true"
          {...({ hidden: light } as Record<string, unknown>)}
        >
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4" />
        </svg>
        <svg
          id="theme-moon"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
          aria-hidden="true"
          {...({ hidden: !light } as Record<string, unknown>)}
        >
          <path d="M20.5 13.6A8.7 8.7 0 0 1 10.4 3.5a8.7 8.7 0 1 0 10.1 10.1Z" />
        </svg>
      </button>

      <button
        type="button"
        className={
          subpageOpen ? "float-pill icon-only active" : "float-pill icon-only"
        }
        id="btn-toggle-bento"
        aria-label={subpageOpen ? "Close tasks & sync" : "Open tasks & sync"}
        aria-controls="bento-pane"
        aria-expanded={subpageOpen}
        title="Tasks & sync (⌘.)"
        onClick={() => {
          setMobileDrawerOpen(false);
          setSubpageOpen(!subpageOpen);
        }}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          aria-hidden="true"
        >
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <line x1="15" y1="4" x2="15" y2="20" />
        </svg>
        {hasRunningTasks ? (
          <span className="inspector-badge-dot" aria-hidden="true" />
        ) : null}
      </button>
    </header>
  );
}
