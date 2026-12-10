import {
  type MouseEvent as ReactMouseEvent,
  useLayoutEffect,
  useRef,
} from "react";
import type { BridgeEntry } from "../../types.ts";
import { setSubpageOpen } from "../../api/sync.ts";
import {
  applyReplyMarkdown,
  clearReplyTypingForSlot,
  updateMarkdownContent,
} from "../../lib/dom_markdown.ts";
import {
  copyReplyText,
  isPreviewableReplyFileLink,
  resolveReasoningLink,
  resolveReplyImage,
  resolveReplyLink,
} from "../../lib/format.ts";
import { renderBridgeMarkdown } from "../../lib/markdown.ts";
import { useSessionFilesStore } from "../../store/sessionFilesStore.ts";
import { useUiStore } from "../../store/uiStore.ts";

type ReplyMarkdownProps = {
  mode: "reply";
  entry: Extract<BridgeEntry, { kind: "agent" }>;
  sessionId: string;
  reveal: boolean;
  className?: string;
  hidden?: boolean;
};

type ReasoningMarkdownProps = {
  mode: "reasoning";
  text: string;
  idPrefix: string;
  reasoningPreview?: boolean | "all";
  className?: string;
  hidden?: boolean;
};

export type MarkdownViewProps = ReplyMarkdownProps | ReasoningMarkdownProps;

export function MarkdownView(props: MarkdownViewProps) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const lastKeyRef = useRef<string | null>(null);

  const text = props.mode === "reply" ? props.entry.text : props.text;
  const streaming =
    props.mode === "reply" ? Boolean(props.entry.streaming) : false;
  const interrupted =
    props.mode === "reply" ? Boolean(props.entry.interrupted) : false;
  const idPrefix = props.mode === "reply" ? props.entry.id : props.idPrefix;
  const sessionId = props.mode === "reply" ? props.sessionId : "";
  const reveal = props.mode === "reply" ? props.reveal : false;
  const reasoningPreview =
    props.mode === "reasoning" ? props.reasoningPreview : undefined;

  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;

    const renderKey = `${props.mode}\0${sessionId}\0${idPrefix}\0${streaming ? 1 : 0}\0${interrupted ? 1 : 0}\0${String(reasoningPreview ?? "")}\0${text}`;
    if (lastKeyRef.current === renderKey) return;
    lastKeyRef.current = renderKey;

    const showToast = useUiStore.getState().showToast;
    const openImageLightbox = useUiStore.getState().openImageLightbox;

    if (props.mode === "reply") {
      const hasText = Boolean(text?.trim());
      if (!hasText) {
        clearReplyTypingForSlot(slot);
        slot.replaceChildren();
        return;
      }
      const entryFilePrefix = `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(props.entry.id)}/file?src=`;
      const rendered = renderBridgeMarkdown(text, {
        idPrefix,
        onCopyCode: (code) =>
          void copyReplyText(code, "Code copied", showToast),
        onOpenImage: (url, alt) => openImageLightbox(url, alt || "Image", ""),
        resolveImage: (source, rawSource) =>
          resolveReplyImage(props.entry, sessionId, source, rawSource),
        resolveLink: (source, rawSource) =>
          resolveReplyLink(props.entry, sessionId, source, rawSource),
        decorateLink: (anchor, source, rawSource, href) => {
          if (!href.startsWith(entryFilePrefix)) return;
          anchor.dataset.fileSrc = rawSource;
          if (isPreviewableReplyFileLink(source)) {
            anchor.dataset.filePreviewable = "true";
          }
        },
      });
      applyReplyMarkdown(slot, rendered, reveal);
    } else {
      const rendered = renderBridgeMarkdown(text, {
        reasoning: true,
        reasoningPreview,
        idPrefix,
        onCopyCode: (code) =>
          void copyReplyText(code, "Code copied", showToast),
        resolveLink: (source) => resolveReasoningLink(source),
      });
      updateMarkdownContent(slot, rendered);
    }
  }, [
    props.mode,
    text,
    streaming,
    interrupted,
    idPrefix,
    sessionId,
    reveal,
    reasoningPreview,
  ]);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    return () => {
      clearReplyTypingForSlot(slot);
    };
  }, []);

  const handleClick =
    props.mode === "reply"
      ? (event: ReactMouseEvent<HTMLDivElement>) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          const anchor = (
            event.target as Element | null
          )?.closest?.<HTMLAnchorElement>(
            'a[data-file-previewable="true"][data-file-src]',
          );
          const rawSrc = anchor?.dataset.fileSrc;
          if (!anchor || !rawSrc || streaming || interrupted) return;
          event.preventDefault();
          useSessionFilesStore
            .getState()
            .openReference(sessionId, props.entry.id, rawSrc);
          setSubpageOpen(true, false);
        }
      : undefined;

  return (
    <div
      ref={slotRef}
      className={props.className}
      hidden={props.hidden}
      onClick={handleClick}
    />
  );
}
