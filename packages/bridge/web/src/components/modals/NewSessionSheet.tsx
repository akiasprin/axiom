import { useLayoutEffect, useRef } from "react";
import {
  browseWorkspace,
  closeNewSession,
  createNewSession,
} from "../../api/sync.ts";
import { useUiStore } from "../../store/uiStore.ts";

export function NewSessionSheet() {
  const newSessionOpen = useUiStore((s) => s.newSessionOpen);
  const runtime = useUiStore((s) => s.newSessionRuntime);
  const worktree = useUiStore((s) => s.newSessionWorktree);
  const creating = useUiStore((s) => s.newSessionCreating);
  const workspaceTrail = useUiStore((s) => s.workspaceTrail);
  const workspaceLocation = useUiStore((s) => s.workspaceLocation);
  const workspaceFolders = useUiStore((s) => s.workspaceFolders);
  const workspaceStatus = useUiStore((s) => s.workspaceStatus);
  const workspaceLoading = useUiStore((s) => s.workspaceLoading);

  const setNewSessionRuntime = useUiStore((s) => s.setNewSessionRuntime);
  const setNewSessionWorktree = useUiStore((s) => s.setNewSessionWorktree);

  const locationRef = useRef<HTMLSpanElement | null>(null);
  const foldersRef = useRef<HTMLDivElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const runtimeGridRef = useRef<HTMLDivElement | null>(null);
  const worktreeRowRef = useRef<HTMLLabelElement | null>(null);
  const wasOpenRef = useRef(false);

  useLayoutEffect(() => {
    if (pickerRef.current) pickerRef.current.inert = creating;
    if (runtimeGridRef.current) runtimeGridRef.current.inert = creating;
    if (worktreeRowRef.current) worktreeRowRef.current.inert = creating;
  }, [creating]);

  useLayoutEffect(() => {
    if (newSessionOpen && !wasOpenRef.current) {
      locationRef.current?.focus();
    }
    wasOpenRef.current = newSessionOpen;
  }, [newSessionOpen]);

  useLayoutEffect(() => {
    const list = foldersRef.current;
    if (!list) return;
    list.scrollTop = 0;
  }, [workspaceLocation, workspaceFolders]);

  const submitLabel = creating
    ? worktree
      ? "Starting worktree…"
      : runtime === "docker"
        ? "Starting Docker…"
        : "Creating session…"
    : "Create session";

  const canSubmit = !creating && !workspaceLoading && workspaceTrail.length > 0;
  const hasDirectory =
    Boolean(workspaceLocation) && workspaceLocation !== "Authorized folders";

  return (
    <div
      className="sheet-scrim"
      id="new-session-scrim"
      hidden={!newSessionOpen}
      onClick={(e) => {
        if (e.target === e.currentTarget) closeNewSession();
      }}
    >
      <form
        className="sheet new-session-sheet"
        id="new-session-form"
        aria-label="New session"
        onSubmit={(e) => {
          e.preventDefault();
          void createNewSession();
        }}
      >
        <div className="sheet-head new-session-head">
          <div className="new-session-title-wrap">
            <span className="new-session-badge" aria-hidden="true">
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="4 17 10 11 4 5" />
                <line x1="12" y1="19" x2="20" y2="19" />
              </svg>
            </span>
            <div className="new-session-title-copy">
              <h3>New session</h3>
              <p className="new-session-subtitle">
                Choose a workspace and execution environment
              </p>
            </div>
          </div>
          <button
            type="button"
            className="ibtn new-session-close"
            id="btn-close-new-session"
            aria-label="Cancel"
            title="Cancel"
            disabled={creating}
            onClick={closeNewSession}
          >
            <svg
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
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>

        <div className="new-session-body">
          <div
            ref={pickerRef}
            className="pair-label ns-section"
            id="workspace-picker"
            role="group"
            aria-labelledby="workspace-picker-label"
          >
            <div className="ns-section-head">
              <span id="workspace-picker-label" className="ns-section-label">
                Workspace directory
              </span>
              {workspaceFolders.length > 0 && (
                <span className="ns-section-count">
                  {workspaceFolders.length}{" "}
                  {workspaceFolders.length === 1 ? "folder" : "folders"}
                </span>
              )}
            </div>
            <div className="workspace-browser">
              <div className="workspace-browser-head">
                <button
                  type="button"
                  className="pill-btn workspace-back-btn"
                  id="btn-workspace-back"
                  disabled={!hasDirectory}
                  onClick={() =>
                    void browseWorkspace(workspaceTrail.slice(0, -1))
                  }
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="m15 18-6-6 6-6" />
                  </svg>
                  <span>Back</span>
                </button>
                <span ref={locationRef} id="workspace-location" tabIndex={-1}>
                  {workspaceLocation}
                </span>
              </div>

              <div
                ref={foldersRef}
                className="workspace-folders"
                id="workspace-folders"
              >
                {workspaceFolders.map(({ name, path }) => (
                  <button
                    key={path}
                    type="button"
                    className="workspace-folder"
                    onClick={() => {
                      locationRef.current?.focus();
                      void browseWorkspace([...workspaceTrail, path]);
                    }}
                  >
                    <span className="workspace-folder-main">
                      <svg
                        className="workspace-folder-icon"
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
                        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                      </svg>
                      <span className="workspace-folder-name">{name}</span>
                    </span>
                    <svg
                      className="workspace-folder-chevron"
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
                      <path d="m9 18 6-6-6-6" />
                    </svg>
                  </button>
                ))}
              </div>

              <p
                className="workspace-status"
                id="workspace-status"
                role="status"
              >
                {workspaceStatus}
              </p>
            </div>
          </div>

          <div className="pair-label ns-section">
            <span className="ns-section-label">Runtime</span>
            <div
              ref={runtimeGridRef}
              className="runtime-grid new-session-runtime-grid"
              id="runtime-grid"
            >
              <button
                type="button"
                className={
                  runtime === "local"
                    ? "choice-btn runtime-card active"
                    : "choice-btn runtime-card"
                }
                data-runtime="local"
                aria-pressed={runtime === "local"}
                onClick={() => setNewSessionRuntime("local")}
              >
                <span className="runtime-card-top">
                  <span className="runtime-card-icon" aria-hidden="true">
                    <svg
                      width="15"
                      height="15"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <rect x="2" y="3" width="20" height="14" rx="2" />
                      <line x1="8" y1="21" x2="16" y2="21" />
                      <line x1="12" y1="17" x2="12" y2="21" />
                    </svg>
                  </span>
                  <span className="runtime-card-radio" aria-hidden="true" />
                </span>
                <strong>Local sandbox</strong>
                <small>Native host sandbox with the fastest startup</small>
              </button>
              <button
                type="button"
                className={
                  runtime === "docker"
                    ? "choice-btn runtime-card active"
                    : "choice-btn runtime-card"
                }
                data-runtime="docker"
                aria-pressed={runtime === "docker"}
                onClick={() => setNewSessionRuntime("docker")}
              >
                <span className="runtime-card-top">
                  <span className="runtime-card-icon" aria-hidden="true">
                    <svg
                      width="15"
                      height="15"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
                      <path d="m3.3 7 8.7 5 8.7-5" />
                      <path d="M12 22V12" />
                    </svg>
                  </span>
                  <span className="runtime-card-radio" aria-hidden="true" />
                </span>
                <strong>Docker container</strong>
                <small>
                  Isolated container with live mounts and Git protection
                </small>
              </button>
            </div>
          </div>

          <label
            ref={worktreeRowRef}
            className="worktree-toggle worktree-card"
            id="worktree-option-row"
          >
            <span className="worktree-card-icon" aria-hidden="true">
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.85"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <line x1="6" y1="3" x2="6" y2="15" />
                <circle cx="18" cy="6" r="3" />
                <circle cx="6" cy="18" r="3" />
                <path d="M18 9a9 9 0 0 1-9 9" />
              </svg>
            </span>
            <span className="worktree-card-copy">
              <strong>Start in isolated Git worktree</strong>
              <small>
                Choose a base branch, tag, or commit when the session opens
              </small>
            </span>
            <input
              type="checkbox"
              className="worktree-switch"
              id="new-session-worktree"
              checked={worktree}
              onChange={(e) => setNewSessionWorktree(e.target.checked)}
            />
          </label>
        </div>

        <div className="sheet-actions new-session-foot">
          <button
            type="button"
            className="btn new-session-cancel"
            disabled={creating}
            onClick={closeNewSession}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn primary new-session-submit"
            id="btn-confirm-new-session"
            disabled={!canSubmit}
          >
            {submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
