import { memo, useLayoutEffect, useRef } from "react";
import type {
  BridgeAttachmentMeta,
  BridgeEntry,
  BridgeToolCallItem,
} from "../../types.ts";
import { attachmentUrl, formatCount, toolVerb } from "../../lib/format.ts";
import { syncTranscriptScroll } from "../../lib/scroll_controller.ts";
import { useUiStore } from "../../store/uiStore.ts";
import { AttachmentsGrid } from "./AttachmentsGrid.tsx";

interface ToolImagePreviewProps {
  sessionId: string;
  index: number;
  attachment: BridgeAttachmentMeta;
}

export const ToolImagePreview = memo(function ToolImagePreview({
  sessionId,
  index,
  attachment,
}: ToolImagePreviewProps) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const captionRef = useRef<HTMLElement | null>(null);
  const pendingRef = useRef<HTMLImageElement | null>(null);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    const caption = captionRef.current;
    if (!slot || !caption) return;

    const label = `Image preview ${index + 1}`;
    const image = document.createElement("img");
    image.alt = "In-progress generated image";
    const onLoad = () => {
      if (pendingRef.current !== image) return;
      pendingRef.current = null;
      slot.replaceChildren(image);
      caption.textContent = label;
      syncTranscriptScroll();
    };
    const onError = () => {
      if (pendingRef.current !== image) return;
      pendingRef.current = null;
      if (!slot.firstChild) caption.textContent = "Image preview unavailable";
    };
    image.addEventListener("load", onLoad);
    image.addEventListener("error", onError);
    pendingRef.current = image;
    image.setAttribute("src", attachmentUrl(sessionId, attachment.id));

    return () => {
      image.removeEventListener("load", onLoad);
      image.removeEventListener("error", onError);
      if (pendingRef.current === image) {
        pendingRef.current = null;
        image.removeAttribute("src");
      }
    };
  }, [sessionId, attachment.id, index]);

  return (
    <figure className="msg-img-card tool-image-preview">
      <div ref={slotRef} />
      <figcaption ref={captionRef} className="msg-img-cap">
        Image preview
      </figcaption>
    </figure>
  );
});

export type ActiveToolPreviewItem = BridgeToolCallItem & {
  imagePreview: NonNullable<BridgeToolCallItem["imagePreview"]>;
};

export function getActiveToolPreviews(
  items: readonly BridgeToolCallItem[],
): ActiveToolPreviewItem[] {
  return items.filter(
    (item): item is ActiveToolPreviewItem =>
      item.status === "running" && Boolean(item.imagePreview),
  );
}

export function ToolCallRows({
  items,
  sessionId,
}: {
  items: readonly BridgeToolCallItem[];
  sessionId: string;
}) {
  const openToolOverlay = useUiStore((s) => s.openToolOverlay);
  return (
    <div className="tool-list">
      {items.map((it) => {
        const verb = toolVerb(it.tool);
        const tone = it.status === "error" ? "err" : verb.tone;
        return (
          <div key={it.callId} className="tool-row">
            <button
              type="button"
              className="tool-row-btn"
              onClick={() => openToolOverlay(it)}
            >
              <span className={`tool-verb-tag tone-${tone}`}>{verb.label}</span>
              <span className="tool-name">{it.tool}</span>
              <span className="tool-target">{it.target || ""}</span>
              {it.status === "running" ? (
                <span className="tool-row-state is-running">running</span>
              ) : it.status === "error" ? (
                <span className="tool-row-state is-error">err</span>
              ) : null}
              <span className="tool-row-arrow" aria-hidden="true">
                ›
              </span>
            </button>
            <AttachmentsGrid
              attachments={it.attachments}
              sessionId={sessionId}
            />
          </div>
        );
      })}
    </div>
  );
}

interface ToolsEntryProps {
  entry: Extract<BridgeEntry, { kind: "tools" }>;
  sessionId: string;
  highlighted?: boolean;
}

export const ToolsEntry = memo(function ToolsEntry({
  entry,
  sessionId,
  highlighted = false,
}: ToolsEntryProps) {
  const items = entry.items || [];
  const completed =
    items.length > 0 && items.every((item) => item.status !== "running");

  const activePreviews = getActiveToolPreviews(items);

  return (
    <div
      className={`tool-entry${completed ? " is-completed" : ""}`}
      data-entry-id={entry.id}
      data-search-hit={highlighted ? "true" : undefined}
    >
      <details className="tool-strip">
        <summary>
          <span className="tool-summary-title">
            {formatCount(items.length, "tool call")}
          </span>
          <span className="tool-chevron" aria-hidden="true">
            ▸
          </span>
        </summary>
        <ToolCallRows items={items} sessionId={sessionId} />
      </details>

      {activePreviews.map((item) => (
        <ToolImagePreview
          key={item.callId}
          sessionId={sessionId}
          index={item.imagePreview.index}
          attachment={item.imagePreview.attachment}
        />
      ))}
    </div>
  );
});
