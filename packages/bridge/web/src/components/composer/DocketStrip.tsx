import { useEffect, useMemo, useRef } from "react";
import { runWorktreeCommand, setSubpageOpen } from "../../api/sync.ts";
import {
  activeWorktreeQuestion,
  copyReplyText,
  hasWorktreeChangesView,
} from "../../lib/format.ts";
import { getActionSessionId, useBridgeStore } from "../../store/bridgeStore.ts";
import { useComposerStore } from "../../store/composerStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";

export function DocketStrip() {
  const sid = useBridgeStore((s) => getActionSessionId(s));
  const meta = useTranscriptStore((s) => s.meta);
  const interactionOrder = useTranscriptStore((s) => s.interactionOrder);
  const interactionsById = useTranscriptStore((s) => s.interactionsById);
  const sending = useComposerStore((s) =>
    sid ? Boolean(s.sendingSessions[sid]) : false,
  );
  const docketMenuOpen = useUiStore((s) => s.docketMenuOpen);
  const setDocketMenuOpen = useUiStore((s) => s.setDocketMenuOpen);

  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const statusBtnRef = useRef<HTMLButtonElement | null>(null);

  const docket = meta?.docket;
  const view = docket?.presentation;
  const primary = view?.primaryAction;
  const canAct = Boolean(docket && sid && !sending);
  const busy = !canAct || Boolean(meta?.running);
  const isSetup = docket?.stage === "Setup";
  const hasChanges = hasWorktreeChangesView(meta);
  const mainCoord =
    !docket && meta?.coordination?.role === "main"
      ? meta.coordination
      : undefined;
  const mainPendingReady = mainCoord?.pendingReadyForMain ?? 0;
  const mainPendingTotal = mainCoord?.pendingTotal ?? 0;
  const showMainWorkbench = Boolean(
    mainCoord && (mainPendingReady > 0 || mainPendingTotal > 0),
  );
  const mainCanAct = Boolean(showMainWorkbench && sid && !sending);
  const mainBusy = !mainCanAct || Boolean(meta?.running);
  const mainSummary =
    mainPendingReady > 0
      ? `${mainPendingReady} worktree${mainPendingReady === 1 ? "" : "s"} ready for main`
      : `${mainPendingTotal} worktree notice${mainPendingTotal === 1 ? "" : "s"} in inbox`;

  const pendingQuestion = useMemo(() => {
    const list = interactionOrder
      .map((id) => interactionsById[id])
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    return activeWorktreeQuestion(view, list);
  }, [view, interactionOrder, interactionsById]);

  useEffect(() => {
    if (!canAct && docketMenuOpen) setDocketMenuOpen(false);
  }, [canAct, docketMenuOpen, setDocketMenuOpen]);

  const refName = view?.branch ?? view?.base;
  const coord = view?.coordination;
  const coordBadge =
    coord?.mergeStatus === "conflict"
      ? `conflict (${coord.conflictFiles?.length ?? 1})`
      : coord?.behindMain
        ? `↓${coord.behindMain} behind main`
        : coord?.pathOverlaps
          ? `${coord.pathOverlaps} overlap`
          : null;
  const label = view ? "Worktree" : (docket?.title ?? "");
  const text = view
    ? [
        view.status === "active" || view.summary === primary?.label
          ? null
          : view.summary,
        refName,
        coordBadge,
      ]
        .filter(Boolean)
        .join(" · ") ||
      view.repository.split("/").filter(Boolean).at(-1) ||
      view.summary
    : docket
      ? [
          docket.stage,
          docket.status,
          docket.detail?.replace(/^refs\/heads\//, ""),
        ]
          .filter(Boolean)
          .join(" · ")
      : "";

  const review = primary?.id === "review";
  const exitLabel =
    primary?.label ?? (docket?.stage === "Exit" ? "Resume" : "Send to main");
  const exitDisabled = review
    ? !sid || !pendingQuestion
    : busy || primary?.id === "busy";
  const discardHidden = view
    ? !view.actions.includes("discard")
    : docket?.stage !== "Work";

  const closeMenu = (focusMore = false) => {
    setDocketMenuOpen(false);
    if (focusMore) moreBtnRef.current?.focus({ preventScroll: true });
  };

  return (
    <div
      className="docket-status"
      role="status"
      aria-label="Worktree"
      aria-atomic="true"
    >
      <div
        className="docket-strip"
        id="docket-strip"
        hidden={!docket}
        title={docket ? [label, text].join(" · ") : ""}
      >
        <div className="docket-info">
          <strong id="docket-title">{label}</strong>
          <span id="docket-summary">{text}</span>
        </div>
        <div className="docket-actions" id="docket-actions">
          <button
            type="button"
            className="docket-act"
            id="btn-docket-changes"
            aria-controls="bento-pane"
            hidden={!hasChanges}
            disabled={!sid}
            onClick={() => setSubpageOpen(true, true)}
          >
            Changes
          </button>

          <button
            type="button"
            className="docket-act"
            id="btn-docket-exit"
            hidden={!primary && isSetup}
            disabled={exitDisabled}
            title={
              !review && meta?.running ? "Wait for this run to finish" : ""
            }
            onClick={() => {
              const action =
                view?.primaryAction.id ??
                (docket?.stage === "Exit" ? "resume" : "ready");
              if (action === "review") {
                if (!pendingQuestion) return;
                const callId = pendingQuestion.callId;
                const node = document.querySelector<HTMLElement>(
                  `#m-stream [data-interaction-call-id="${CSS.escape ? CSS.escape(callId) : callId}"]`,
                );
                node?.focus({ preventScroll: true });
                node?.scrollIntoView?.({ block: "start" });
              } else if (
                action === "ready" ||
                action === "resume" ||
                action === "finish" ||
                action === "status"
              ) {
                closeMenu(true);
                runWorktreeCommand(action === "finish" ? "ready" : action);
              }
            }}
          >
            {exitLabel}
          </button>

          <button
            ref={moreBtnRef}
            type="button"
            className="docket-act"
            id="btn-docket-more"
            aria-label="Worktree options"
            aria-controls="docket-menu"
            aria-expanded={docketMenuOpen}
            disabled={!canAct}
            onClick={() => {
              if (docketMenuOpen) {
                setDocketMenuOpen(false);
                return;
              }
              setDocketMenuOpen(true);
              queueMicrotask(() =>
                statusBtnRef.current?.focus({ preventScroll: true }),
              );
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="currentColor"
              aria-hidden="true"
            >
              <circle cx="5" cy="12" r="1.65" />
              <circle cx="12" cy="12" r="1.65" />
              <circle cx="19" cy="12" r="1.65" />
            </svg>
          </button>

          <div
            id="docket-menu"
            className="docket-menu"
            role="group"
            aria-label="Worktree options"
            hidden={!docketMenuOpen}
          >
            <button
              ref={statusBtnRef}
              type="button"
              className="docket-act"
              id="btn-docket-status"
              disabled={!canAct}
              onClick={() => {
                closeMenu(true);
                runWorktreeCommand("status");
              }}
            >
              Status
            </button>
            <button
              type="button"
              className="docket-act"
              id="btn-docket-sync"
              hidden={view?.stage !== "work"}
              disabled={busy}
              onClick={() => {
                closeMenu(true);
                runWorktreeCommand("sync");
              }}
            >
              Sync with main
            </button>
            <button
              type="button"
              className="docket-act"
              id="btn-docket-ready"
              hidden={view?.stage !== "work"}
              disabled={busy}
              onClick={() => {
                closeMenu(true);
                runWorktreeCommand("ready");
              }}
            >
              Send to main
            </button>
            <button
              type="button"
              className="docket-act"
              id="btn-docket-copy"
              hidden={!view?.checkout}
              disabled={!canAct}
              onClick={() => {
                const checkout = view?.checkout;
                closeMenu(true);
                if (checkout) {
                  void copyReplyText(
                    checkout,
                    "Checkout path copied",
                    useUiStore.getState().showToast,
                  );
                }
              }}
            >
              Copy checkout path
            </button>
            <button
              type="button"
              className="docket-act danger"
              id="btn-docket-discard"
              hidden={discardHidden}
              disabled={busy}
              onClick={() => {
                closeMenu(true);
                runWorktreeCommand("discard");
              }}
            >
              Discard worktree…
            </button>
          </div>
        </div>
      </div>
      <div
        className="docket-strip main-workbench"
        id="main-workbench-strip"
        hidden={!showMainWorkbench}
        title={showMainWorkbench ? `Main workbench · ${mainSummary}` : ""}
      >
        <div className="docket-info">
          <strong id="main-workbench-title">Main workbench</strong>
          <span id="main-workbench-summary">{mainSummary}</span>
        </div>
        <div className="docket-actions" id="main-workbench-actions">
          <button
            type="button"
            className="docket-act"
            id="btn-main-inbox"
            disabled={!mainCanAct}
            onClick={() => runWorktreeCommand("inbox")}
          >
            Inbox
          </button>
          <button
            type="button"
            className="docket-act primary"
            id="btn-main-accept"
            hidden={mainPendingReady === 0}
            disabled={mainBusy}
            title={meta?.running ? "Wait for this run to finish" : ""}
            onClick={() => runWorktreeCommand("accept")}
          >
            Accept into main
          </button>
          <button
            type="button"
            className="docket-act"
            id="btn-main-undo"
            disabled={mainBusy}
            onClick={() => runWorktreeCommand("undo")}
          >
            Undo
          </button>
        </div>
      </div>
    </div>
  );
}
