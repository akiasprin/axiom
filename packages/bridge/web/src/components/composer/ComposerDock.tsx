import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import type { BridgeSlashCommandSpec } from "../../types.ts";
import {
  closeModelPicker,
  cycleComposerSpeed,
  openModelPicker,
  openSketchGraph,
  submitComposerForm,
  uploadImages,
} from "../../api/sync.ts";
import {
  composerSpeed,
  MODEL_EFFORT_FULL_LABELS,
  MODEL_EFFORT_LABELS,
  SPEED_MODES,
} from "../../lib/format.ts";
import {
  getActionSessionId,
  getComposerDraftId,
  useBridgeStore,
} from "../../store/bridgeStore.ts";
import { useComposerStore } from "../../store/composerStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";
import { CommandFeedback } from "./CommandFeedback.tsx";
import { DocketStrip } from "./DocketStrip.tsx";
import { DraftImagesBar } from "./DraftImagesBar.tsx";
import { MailboxBar } from "./MailboxBar.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { PlanStrip } from "./PlanStrip.tsx";
import { SlashCommandMenu } from "./SlashCommandMenu.tsx";

export function ComposerDock() {
  const activeId = useBridgeStore((s) => s.activeId);
  const sessionRequest = useBridgeStore((s) => s.sessionRequest);
  const needsSnapshot = useBridgeStore((s) => s.needsSnapshot);
  const commands = useBridgeStore((s) => s.commands);
  const meta = useTranscriptStore((s) => s.meta);

  const activeSid = getActionSessionId({
    activeId,
    sessionRequest,
    needsSnapshot,
  });
  const sid = getComposerDraftId(
    { activeId, sessionRequest, needsSnapshot },
    meta?.sessionId ?? null,
  );

  const draft = useComposerStore((s) => (sid ? (s.drafts[sid] ?? "") : ""));
  const pendingImages = useComposerStore((s) =>
    sid ? s.pendingImages[sid] : undefined,
  );
  const sending = useComposerStore((s) =>
    sid ? Boolean(s.sendingSessions[sid]) : false,
  );
  const dismissedSlashDraft = useComposerStore((s) => s.dismissedSlashDraft);
  const selectedSlashIndex = useComposerStore((s) => s.selectedSlashIndex);
  const composingDraft = useComposerStore((s) => s.composingDraft);
  const lastUserSent = useComposerStore((s) =>
    sid ? s.lastUserSent[sid] : undefined,
  );

  const composerActionsOpen = useUiStore((s) => s.composerActionsOpen);
  const setComposerActionsOpen = useUiStore((s) => s.setComposerActionsOpen);
  const modelPickerOpen = useUiStore((s) => Boolean(s.modelPicker?.open));

  const formRef = useRef<HTMLFormElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const measureRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const actionsToggleRef = useRef<HTMLButtonElement | null>(null);
  const pickImageBtnRef = useRef<HTMLButtonElement | null>(null);
  const imagePickerSidRef = useRef<string | null>(null);
  const composerTapRef = useRef<{ x: number; y: number; id: number } | null>(
    null,
  );
  const measuredDraftRef = useRef<string | undefined>(undefined);
  const measuredWidthRef = useRef<number | undefined>(undefined);

  const resizeComposerInput = useCallback(() => {
    const input = inputRef.current;
    const measure = measureRef.current;
    if (!input || !measure || useComposerStore.getState().composingDraft)
      return;
    const width = input.clientWidth;
    if (
      input.value === measuredDraftRef.current &&
      width === measuredWidthRef.current
    ) {
      return;
    }
    measuredDraftRef.current = input.value;
    measuredWidthRef.current = width;
    // Read from a separate field without collapsing the focused textarea.
    measure.hidden = false;
    measure.value = input.value;
    measure.style.width = `${width}px`;
    const height = `${Math.min(measure.scrollHeight, 150)}px`;
    if (input.style.height !== height) input.style.height = height;
  }, []);

  // Keep textarea DOM value synced when draft changes externally (reuse, withdraw, clear, session switch).
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    if (!composingDraft && input.value !== draft) {
      input.value = draft;
    }
    resizeComposerInput();
  }, [draft, sid, composingDraft, resizeComposerInput]);

  useEffect(() => {
    window.addEventListener("resize", resizeComposerInput);
    return () => window.removeEventListener("resize", resizeComposerInput);
  }, [resizeComposerInput]);

  useEffect(() => {
    const input = fileInputRef.current;
    if (!input) return;
    const onCancel = () => {
      imagePickerSidRef.current = null;
    };
    input.addEventListener("cancel", onCancel);
    return () => input.removeEventListener("cancel", onCancel);
  }, []);

  useEffect(() => {
    if (!sid && composerActionsOpen) setComposerActionsOpen(false);
    if ((!sid || sending) && modelPickerOpen) closeModelPicker();
  }, [
    sid,
    sending,
    composerActionsOpen,
    modelPickerOpen,
    setComposerActionsOpen,
  ]);

  const controlsDisabled = !sid || sending;
  const hasImages = Boolean(pendingImages?.length);
  const hasContent = Boolean(draft.trim() || hasImages);
  const canStop = Boolean(meta?.running && !hasContent && !sending);

  const slashMatches = useMemo(() => {
    if (!sid || sending) return [];
    const prefix = /^\/([a-z-]*)$/.exec(draft);
    if (!prefix || draft === dismissedSlashDraft) return [];
    return commands.filter(({ name }) => name.startsWith(prefix[1]!));
  }, [sid, sending, draft, dismissedSlashDraft, commands]);

  const completeSlashCommand = useCallback(
    (targetSid: string, command: BridgeSlashCommandSpec) => {
      const text = `/${command.name}${command.usage.includes(" ") ? " " : ""}`;
      const store = useComposerStore.getState();
      store.setDismissedSlashDraft(text);
      store.setSelectedSlashIndex(-1);
      store.setDraft(targetSid, text);
      queueMicrotask(() => {
        const input = inputRef.current;
        if (input) {
          input.focus({ preventScroll: true });
          input.setSelectionRange?.(text.length, text.length);
        }
      });
    },
    [],
  );

  const focusComposerFromTap = useCallback((target: EventTarget | null) => {
    const input = inputRef.current;
    const el = target as HTMLElement | null;
    if (
      !input ||
      input.readOnly ||
      document.activeElement === input ||
      el?.closest?.(
        "button, a, input, select, summary, [role='button'], #composer-actions, #model-picker",
      )
    ) {
      return;
    }
    input.focus();
  }, []);

  const speed = composerSpeed(meta?.serviceTier);
  const { label: speedLabel, nextLabel: speedNextLabel } = SPEED_MODES[speed];
  const speedTitle = `${speedLabel} speed. Switch to ${speedNextLabel}`;

  const model = meta?.model || "";
  const effort = meta?.reasoningEffort
    ? MODEL_EFFORT_LABELS.get(meta.reasoningEffort)
    : undefined;
  const effortFull = meta?.reasoningEffort
    ? MODEL_EFFORT_FULL_LABELS.get(meta.reasoningEffort)
    : undefined;
  const modelTitle = effortFull ? `${model} · ${effortFull} effort` : model;
  const modelAriaLabel = model
    ? `Change model or reasoning effort (${model}${effortFull ? `, ${effortFull} effort` : ""})`
    : "Change model or reasoning effort";

  const sketchSupported = commands.some(({ name }) => name === "sketch");
  const sketchActive = meta?.sketch?.active === true;
  const sketchLabel = `Sketch decision graph (${sketchActive ? "on" : "off"})`;

  const closeComposerActions = (restoreFocus = false) => {
    setComposerActionsOpen(false);
    if (restoreFocus) {
      actionsToggleRef.current?.focus({ preventScroll: true });
    }
  };

  return (
    <footer className="m-footer composer-dock" id="composer-dock">
      <div className="composer-extras">
        <DraftImagesBar />
        <SlashCommandMenu
          matches={slashMatches}
          selectedIndex={selectedSlashIndex}
          disabled={controlsDisabled}
          onSelect={(command) => {
            const actionSid = getActionSessionId(useBridgeStore.getState());
            if (
              actionSid &&
              !useComposerStore.getState().sendingSessions[actionSid]
            ) {
              completeSlashCommand(actionSid, command);
            }
          }}
        />
      </div>

      <div className="composer-stack" id="composer-stack">
        <PlanStrip />
        <DocketStrip />
        <CommandFeedback />
        <MailboxBar />

        <form
          ref={formRef}
          className="composer-box"
          id="m-form"
          onTouchStart={(e) => {
            if (e.touches.length !== 1) {
              composerTapRef.current = null;
              return;
            }
            const touch = e.touches[0]!;
            composerTapRef.current = {
              x: touch.clientX,
              y: touch.clientY,
              id: touch.identifier,
            };
          }}
          onTouchCancel={() => {
            composerTapRef.current = null;
          }}
          onTouchEnd={(e) => {
            const tap = composerTapRef.current;
            composerTapRef.current = null;
            const touch = e.changedTouches[0];
            if (
              !tap ||
              !touch ||
              touch.identifier !== tap.id ||
              Math.hypot(touch.clientX - tap.x, touch.clientY - tap.y) > 10
            ) {
              return;
            }
            focusComposerFromTap(e.target);
          }}
          onClick={(e) => focusComposerFromTap(e.target)}
          onSubmit={(e) => {
            e.preventDefault();
            void submitComposerForm();
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            id="image-file-input"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) {
                void uploadImages(
                  imagePickerSidRef.current,
                  Array.from(e.target.files),
                );
              }
              imagePickerSidRef.current = null;
              e.target.value = "";
            }}
          />

          <div className="composer-input-wrap">
            <textarea
              ref={inputRef}
              id="m-input"
              rows={2}
              readOnly={!sid}
              placeholder={
                sid
                  ? "Message or paste an image…"
                  : "Select or create a session…"
              }
              aria-label="Message"
              aria-controls="command-menu"
              onCompositionStart={() => {
                useComposerStore.getState().setComposingDraft(true);
              }}
              onCompositionEnd={(e) => {
                const store = useComposerStore.getState();
                if (!store.composingDraft) return;
                store.setComposingDraft(false);
                if (sid) {
                  store.setDraft(sid, e.currentTarget.value);
                  store.setDismissedSlashDraft(null);
                  store.setSelectedSlashIndex(-1);
                }
                resizeComposerInput();
              }}
              onChange={(e) => {
                const native = e.nativeEvent as InputEvent;
                const store = useComposerStore.getState();
                if (store.composingDraft || native?.isComposing) return;
                if (!sid) return;
                if ((store.drafts[sid] || "") === e.currentTarget.value) return;
                store.setDraft(sid, e.currentTarget.value);
                store.setDismissedSlashDraft(null);
                store.setSelectedSlashIndex(-1);
                resizeComposerInput();
              }}
              onPaste={(e) => {
                const actionSid = getActionSessionId(useBridgeStore.getState());
                if (!actionSid) return;
                const files = Array.from(e.clipboardData?.items || [])
                  .filter(
                    (i) => i.kind === "file" && i.type.startsWith("image/"),
                  )
                  .map((i) => i.getAsFile())
                  .filter((f): f is File => Boolean(f));
                if (files.length) {
                  e.preventDefault();
                  void uploadImages(actionSid, files);
                }
              }}
              onKeyDown={(e) => {
                const actionSid = getActionSessionId(useBridgeStore.getState());
                const store = useComposerStore.getState();
                const native = e.nativeEvent as KeyboardEvent;
                if (!actionSid || store.composingDraft || native.isComposing) {
                  return;
                }
                const currentValue = e.currentTarget.value;
                if (slashMatches.length) {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    store.setDismissedSlashDraft(currentValue);
                    return;
                  }
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    const step = e.key === "ArrowDown" ? 1 : -1;
                    const start =
                      selectedSlashIndex < 0 && step < 0
                        ? 0
                        : selectedSlashIndex;
                    store.setSelectedSlashIndex(
                      (start + step + slashMatches.length) %
                        slashMatches.length,
                    );
                    return;
                  }
                  if (
                    (e.key === "Tab" && !e.shiftKey) ||
                    (e.key === "Enter" &&
                      !e.shiftKey &&
                      selectedSlashIndex >= 0)
                  ) {
                    e.preventDefault();
                    const cmd = slashMatches[Math.max(0, selectedSlashIndex)];
                    if (cmd) completeSlashCommand(actionSid, cmd);
                    return;
                  }
                }
                if (e.key === "ArrowUp" && !currentValue && lastUserSent) {
                  e.preventDefault();
                  store.setDraft(actionSid, lastUserSent);
                } else if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !native.isComposing
                ) {
                  e.preventDefault();
                  if (typeof formRef.current?.requestSubmit === "function") {
                    formRef.current.requestSubmit();
                  } else {
                    void submitComposerForm();
                  }
                }
              }}
            />
            <textarea
              ref={measureRef}
              id="composer-measure"
              rows={1}
              aria-hidden="true"
              tabIndex={-1}
              readOnly
              hidden
            />
          </div>

          <div className="composer-foot">
            <div className="c-tools">
              <div className="composer-actions-wrap" id="composer-actions-wrap">
                <button
                  ref={actionsToggleRef}
                  type="button"
                  className="c-pill composer-control composer-icon"
                  id="btn-composer-actions"
                  title="Composer actions"
                  aria-label="Composer actions"
                  aria-controls="composer-actions"
                  aria-expanded={composerActionsOpen}
                  disabled={!sid}
                  onClick={() => {
                    if (!sid) return;
                    if (composerActionsOpen) {
                      setComposerActionsOpen(false);
                      return;
                    }
                    closeModelPicker();
                    setComposerActionsOpen(true);
                    queueMicrotask(() =>
                      pickImageBtnRef.current?.focus({ preventScroll: true }),
                    );
                  }}
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    aria-hidden="true"
                  >
                    <line x1="12" y1="5" x2="12" y2="19" />
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                </button>

                <div
                  className="composer-actions"
                  id="composer-actions"
                  hidden={!composerActionsOpen}
                >
                  <button
                    ref={pickImageBtnRef}
                    type="button"
                    id="btn-pick-image"
                    disabled={!sid}
                    onClick={() => {
                      const actionSid = getActionSessionId(
                        useBridgeStore.getState(),
                      );
                      imagePickerSidRef.current = actionSid;
                      if (!actionSid) return;
                      closeComposerActions(true);
                      fileInputRef.current?.click();
                    }}
                  >
                    <svg
                      className="composer-action-icon"
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                    >
                      <path d="m21 11-8.8 8.8a5 5 0 0 1-7.1-7.1l9.5-9.5a3 3 0 0 1 4.2 4.2l-9.5 9.5a1 1 0 0 1-1.4-1.4l8.8-8.8" />
                    </svg>
                    Add attachment
                  </button>

                  <button
                    type="button"
                    id="btn-open-command-panel"
                    disabled={controlsDisabled || !commands.length}
                    onClick={() => {
                      const actionSid = getActionSessionId(
                        useBridgeStore.getState(),
                      );
                      if (!actionSid) return;
                      closeComposerActions();
                      const store = useComposerStore.getState();
                      const currentDraft = store.drafts[actionSid] || "";
                      if (!currentDraft || /^\/[a-z-]*$/.test(currentDraft)) {
                        store.setDismissedSlashDraft(null);
                        store.setSelectedSlashIndex(-1);
                        if (!currentDraft) store.setDraft(actionSid, "/");
                      } else {
                        useUiStore
                          .getState()
                          .showToast(
                            "Type / in an empty message to see commands.",
                          );
                      }
                      inputRef.current?.focus({ preventScroll: true });
                    }}
                  >
                    <svg
                      className="composer-action-icon"
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                    >
                      <path d="m5 6 5 6-5 6m8 0h6" />
                    </svg>
                    Open command panel
                  </button>
                </div>
              </div>

              <button
                type="button"
                className="c-pill composer-control composer-icon sketch-control"
                id="btn-sketch-graph"
                aria-haspopup="dialog"
                aria-controls="sketch-graph"
                aria-label={sketchLabel}
                title={sketchLabel}
                data-active={String(sketchActive)}
                hidden={!activeId || (!sketchSupported && !meta?.sketch)}
                disabled={!activeId || meta?.sessionId !== activeId}
                onClick={() => openSketchGraph(activeSid)}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m15 5 4 4M5 19l1-5L17 3l4 4-11 11-5 1Zm8 2h8" />
                </svg>
              </button>

              <button
                type="button"
                id="btn-speed"
                className="c-pill composer-control composer-icon speed-control"
                data-speed={speed}
                aria-label={speedTitle}
                title={speedTitle}
                disabled={controlsDisabled}
                onClick={cycleComposerSpeed}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path
                    className="speed-bolt-secondary"
                    d="M13 2 5 13h6l-1 9 9-12h-6Z"
                  />
                  <path className="speed-bolt" d="M13 2 5 13h6l-1 9 9-12h-6Z" />
                </svg>
              </button>

              <button
                type="button"
                id="btn-model"
                className="c-pill composer-control model-control"
                aria-haspopup="menu"
                aria-controls="model-picker"
                aria-expanded={modelPickerOpen}
                aria-label={modelAriaLabel}
                title={modelTitle}
                hidden={!model}
                disabled={controlsDisabled}
                onClick={() => {
                  if (closeModelPicker()) return;
                  void openModelPicker(activeSid);
                }}
                onKeyDown={(event) => {
                  if (
                    controlsDisabled ||
                    (event.key !== "ArrowDown" && event.key !== "ArrowUp")
                  ) {
                    return;
                  }
                  event.preventDefault();
                  if (!modelPickerOpen) void openModelPicker(activeSid);
                }}
              >
                <span className="model-control-name" id="btn-model-name">
                  {model}
                </span>
                <span
                  className="model-control-effort"
                  id="btn-model-effort"
                  hidden={!effort}
                >
                  {effort || ""}
                </span>
              </button>
            </div>

            <button
              type="submit"
              className={canStop ? "send-btn stop" : "send-btn"}
              id="m-send-btn"
              data-action={canStop ? "stop" : "send"}
              aria-label={
                canStop ? "Stop generating" : sending ? "Sending" : "Send"
              }
              disabled={!sid || (!canStop && (!hasContent || sending))}
            >
              {canStop ? "■" : sending ? "…" : "↑"}
            </button>
          </div>

          <ModelPicker />
        </form>
      </div>
    </footer>
  );
}
