import { useEffect, useRef } from "react";
import { selectFromModelPicker } from "../../api/sync.ts";
import {
  MODEL_EFFORT_FULL_LABELS,
  MODEL_EFFORT_LABELS,
  MODEL_EFFORT_OPTIONS,
} from "../../lib/format.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";

function focusPickerOption(
  options: HTMLButtonElement[],
  key: string,
  focus: (opt: HTMLButtonElement) => void,
): boolean {
  if (!options.length) return false;
  const current = options.indexOf(document.activeElement as HTMLButtonElement);
  let index: number;
  if (key === "Home") index = 0;
  else if (key === "End") index = options.length - 1;
  else if (key === "ArrowUp" || key === "ArrowLeft")
    index = (current <= 0 ? options.length : current) - 1;
  else index = (current + 1) % options.length;
  focus(options[index]!);
  return true;
}

export function ModelPicker() {
  const picker = useUiStore((s) => s.modelPicker);
  const lastSelectedModel = useUiStore((s) => s.lastSelectedModel);
  const currentModel = useTranscriptStore((s) => s.meta?.model);
  const currentEffort = useTranscriptStore((s) => s.meta?.reasoningEffort);

  const optionsListRef = useRef<HTMLDivElement | null>(null);
  const effortListRef = useRef<HTMLDivElement | null>(null);

  const focusModelOptionInView = (option: HTMLButtonElement) => {
    option.focus({ preventScroll: true });
    const list = optionsListRef.current;
    if (!list) return;
    const { top, bottom } = option.getBoundingClientRect();
    const listTop = list.getBoundingClientRect().top + list.clientTop;
    const listBottom = listTop + list.clientHeight;
    if (top < listTop) list.scrollTop += top - listTop;
    else if (bottom > listBottom) list.scrollTop += bottom - listBottom;
  };

  useEffect(() => {
    if (!picker?.open || !picker.loaded || !picker.models.length) return;
    const list = optionsListRef.current;
    if (!list) return;
    const buttons = Array.from(
      list.querySelectorAll<HTMLButtonElement>(".model-picker-option"),
    );
    const target =
      buttons.find((btn) => btn.dataset.model === currentModel) ??
      (lastSelectedModel
        ? buttons.find((btn) => btn.dataset.model === lastSelectedModel)
        : undefined) ??
      buttons[0];
    if (target) focusModelOptionInView(target);
  }, [
    picker?.open,
    picker?.loaded,
    picker?.sid,
    currentModel,
    lastSelectedModel,
  ]);

  const effortLabel = currentEffort
    ? MODEL_EFFORT_LABELS.get(currentEffort)
    : undefined;
  const effortFull = currentEffort
    ? MODEL_EFFORT_FULL_LABELS.get(currentEffort)
    : undefined;

  return (
    <div
      className="composer-actions model-picker"
      id="model-picker"
      role="menu"
      aria-labelledby="model-picker-title"
      hidden={!picker?.open}
    >
      <div className="model-picker-head">
        <span className="model-picker-title" id="model-picker-title">
          Model
        </span>
        <span
          className="model-picker-status"
          id="model-picker-status"
          role="status"
          hidden={!picker?.status}
        >
          {picker?.status ?? ""}
        </span>
      </div>

      <div
        ref={optionsListRef}
        className="model-picker-options"
        id="model-picker-options"
        role="group"
        aria-label="Models"
        onKeyDown={(event) => {
          if (
            !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) ||
            !optionsListRef.current
          ) {
            return;
          }
          const buttons = Array.from(
            optionsListRef.current.querySelectorAll<HTMLButtonElement>(
              ".model-picker-option",
            ),
          );
          if (focusPickerOption(buttons, event.key, focusModelOptionInView)) {
            event.preventDefault();
          }
        }}
      >
        {picker?.open
          ? picker.models.map((id) => (
              <button
                key={id}
                type="button"
                className="model-picker-option"
                data-model={id}
                role="menuitemradio"
                aria-checked={id === currentModel}
                onClick={() =>
                  void selectFromModelPicker(
                    picker.sid,
                    id,
                    currentModel,
                    "/models",
                  )
                }
              >
                <span className="model-picker-name" title={id}>
                  {id}
                </span>
                <span className="model-picker-check" aria-hidden="true" />
              </button>
            ))
          : null}
      </div>

      <div
        className="model-effort"
        role="group"
        aria-labelledby="model-effort-title"
      >
        <div className="model-effort-head">
          <span className="model-effort-title" id="model-effort-title">
            Reasoning effort
          </span>
          <span
            className="model-effort-current"
            id="model-effort-current"
            data-state={effortLabel ? "active" : "default"}
            title={effortFull ? `${effortFull} effort` : "Default effort"}
            hidden={!currentModel && !effortLabel}
          >
            {effortLabel || "DEF"}
          </span>
        </div>

        <div
          ref={effortListRef}
          className="model-effort-options"
          id="model-effort-options"
          onKeyDown={(event) => {
            if (
              ![
                "ArrowDown",
                "ArrowUp",
                "ArrowLeft",
                "ArrowRight",
                "Home",
                "End",
              ].includes(event.key) ||
              !effortListRef.current
            ) {
              return;
            }
            const buttons = Array.from(
              effortListRef.current.querySelectorAll<HTMLButtonElement>(
                ".model-effort-option",
              ),
            );
            if (
              focusPickerOption(buttons, event.key, (opt) =>
                opt.focus({ preventScroll: true }),
              )
            ) {
              event.preventDefault();
            }
          }}
        >
          {picker?.open
            ? MODEL_EFFORT_OPTIONS.map(([effort, label, fullLabel]) => (
                <button
                  key={effort}
                  type="button"
                  className="model-effort-option"
                  data-effort={effort}
                  role="menuitemradio"
                  aria-checked={effort === currentEffort}
                  title={fullLabel}
                  aria-label={fullLabel}
                  onClick={() =>
                    void selectFromModelPicker(
                      picker.sid,
                      effort,
                      currentEffort,
                      "/effort",
                    )
                  }
                >
                  {label}
                </button>
              ))
            : null}
        </div>
      </div>
    </div>
  );
}
