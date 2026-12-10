import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { copyReplyText, formatNumber, toolVerb } from "../../lib/format.ts";
import { onPrismLanguageLoaded } from "../../lib/prism.ts";
import {
  renderDiff,
  renderInput,
  renderOutput,
} from "../../lib/tool_preview.ts";
import { useUiStore } from "../../store/uiStore.ts";

export function ToolDiffOverlay() {
  const item = useUiStore((s) => s.toolOverlayItem);
  const closeToolOverlay = useUiStore((s) => s.closeToolOverlay);
  const [grammarRev, setGrammarRev] = useState(0);

  useEffect(
    () => onPrismLanguageLoaded(() => setGrammarRev((rev) => rev + 1)),
    [],
  );

  const inBodyRef = useRef<HTMLDivElement | null>(null);
  const outBodyRef = useRef<HTMLDivElement | null>(null);

  const verb = toolVerb(item?.tool);
  const isDiff = Boolean(item?.preview?.kind === "diff" && item.preview.lines);

  const inputCopyText = item
    ? isDiff && item.preview?.lines
      ? item.preview.lines
          .map(
            (l) =>
              `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "} ${l.text}`,
          )
          .join("\n")
      : String(
          item.preview?.input ??
            item.preview?.text ??
            item.target ??
            "(No input)",
        )
    : "";

  const outputText = item
    ? String(
        item.status === "running"
          ? "Running…"
          : (item.preview?.output ??
              (item.status === "error" ? item.meta : undefined) ??
              "(No text output)"),
      )
    : "";

  const hunkLabel = item
    ? isDiff
      ? `Input · ${item.preview?.hunk || "Diff preview"}`
      : `Input${item.preview?.hunk && item.preview.hunk !== item.tool ? ` · ${item.preview.hunk}` : ""}`
    : "Input";

  useLayoutEffect(() => {
    const inBody = inBodyRef.current;
    const outBody = outBodyRef.current;
    if (!inBody || !outBody) return;
    inBody.replaceChildren();
    outBody.replaceChildren();
    if (!item) return;

    if (isDiff && item.preview?.lines) {
      const lines = item.preview.lines;
      const source = renderDiff(lines, item.preview.hunk || item.target);
      for (const [index, l] of lines.entries()) {
        const row = document.createElement("div");
        row.className = `diff-line ${l.kind}`;
        const marker = document.createElement("span");
        marker.textContent =
          l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ";
        const textNode = source?.[index] ?? document.createElement("span");
        if (!source?.[index]) textNode.textContent = l.text;
        row.append(marker, textNode);
        inBody.appendChild(row);
      }
    } else {
      const pre = document.createElement("pre");
      pre.className = "tool-io-pre";
      renderInput(pre, inputCopyText, item);
      inBody.appendChild(pre);
    }

    const outPre = document.createElement("pre");
    outPre.className = "tool-io-pre";
    renderOutput(outPre, outputText, item);
    outBody.appendChild(outPre);
  }, [item, isDiff, inputCopyText, outputText, grammarRev]);

  return (
    <div
      className="sheet-scrim"
      id="diff-scrim"
      hidden={!item}
      onClick={(e) => {
        if (e.target === e.currentTarget) closeToolOverlay();
      }}
    >
      <div className="sheet diff-sheet" aria-label="Tool details">
        <div className="sheet-head">
          <div className="sheet-title-group">
            <span className={`tool-verb-tag tone-${verb.tone}`} id="diff-verb">
              {item ? verb.label : "EDIT"}
            </span>
            <h3 id="diff-title">{item?.tool || "Tool details"}</h3>
          </div>
          <button
            type="button"
            className="pill-btn"
            id="btn-close-diff"
            onClick={closeToolOverlay}
          >
            Close
          </button>
        </div>

        <div className="diff-sheet-meta">
          <span id="diff-path">
            {item?.target || item?.preview?.hunk || ""}
          </span>
          <span className="diff-stat" id="diff-stat">
            {isDiff && item?.preview ? (
              <>
                <span className="add">
                  {`+${formatNumber(item.preview.add ?? 0)}`}
                </span>
                <span className="del">
                  {`-${formatNumber(item.preview.del ?? 0)}`}
                </span>
              </>
            ) : null}
          </span>
        </div>

        <div className="tool-diff" id="diff-in-section">
          <div className="tool-diff-head">
            <span id="diff-hunk">{hunkLabel}</span>
            <button
              type="button"
              className="tool-diff-copy"
              id="diff-copy-btn"
              onClick={() =>
                void copyReplyText(
                  inputCopyText,
                  "Input copied",
                  useUiStore.getState().showToast,
                )
              }
            >
              Copy
            </button>
          </div>
          <div ref={inBodyRef} className="tool-diff-body" id="diff-body" />
        </div>

        <div className="tool-diff" id="diff-out-section">
          <div className="tool-diff-head">
            <span id="diff-out-label">
              {item?.preview?.outputTruncated ? "Output · truncated" : "Output"}
            </span>
            <button
              type="button"
              className="tool-diff-copy"
              id="diff-out-copy-btn"
              onClick={() =>
                void copyReplyText(
                  outputText,
                  "Output copied",
                  useUiStore.getState().showToast,
                )
              }
            >
              Copy
            </button>
          </div>
          <div ref={outBodyRef} className="tool-diff-body" id="diff-out-body" />
        </div>
      </div>
    </div>
  );
}
