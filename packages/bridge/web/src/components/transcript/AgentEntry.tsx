import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BridgeEntry } from "../../types.ts";
import { copyReplyText, formatTime } from "../../lib/format.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";
import { AttachmentsGrid } from "./AttachmentsGrid.tsx";
import { MarkdownView } from "./MarkdownView.tsx";

interface AgentEntryProps {
  entry: Extract<BridgeEntry, { kind: "agent" }>;
  sessionId: string;
  liveSeq: number;
  highlighted?: boolean;
}

export const AgentEntry = memo(function AgentEntry({
  entry,
  sessionId,
  liveSeq,
  highlighted = false,
}: AgentEntryProps) {
  const modelName = useTranscriptStore((s) => s.meta?.model || "");
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasStreamingRef = useRef(Boolean(entry.streaming));

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const hasText = Boolean(entry.text?.trim());
  const hasAttachments = Boolean(entry.attachments?.length);
  const isStreaming = Boolean(entry.streaming);
  const reveal = liveSeq > 0 && (isStreaming || wasStreamingRef.current);

  useLayoutEffect(() => {
    wasStreamingRef.current = isStreaming;
  }, [isStreaming]);

  return (
    <div
      className="msg-row agent"
      role="group"
      aria-label="Assistant reply"
      tabIndex={0}
      data-entry-id={entry.id}
      data-search-hit={highlighted ? "true" : undefined}
    >
      <div className="bubble">
        <MarkdownView
          mode="reply"
          entry={entry}
          sessionId={sessionId}
          reveal={reveal}
          className="reply-content markdown-body"
          hidden={!hasText}
        />
        <div className="reply-attachments" hidden={!hasAttachments}>
          <AttachmentsGrid
            attachments={entry.attachments}
            sessionId={sessionId}
          />
        </div>
      </div>

      <span className="reply-interrupted" hidden={!entry.interrupted}>
        Reply interrupted
      </span>

      <div className="msg-meta reply-meta">
        {modelName ? (
          <span className="model-tag" title={modelName}>
            {modelName}
          </span>
        ) : null}
        <time dateTime={entry.ts}>{formatTime(entry.ts)}</time>
        <button
          type="button"
          className="msg-act reply-copy"
          hidden={!hasText}
          data-copied={copied ? "" : undefined}
          onClick={async () => {
            const current = useTranscriptStore.getState().entriesById[entry.id];
            const text = current?.kind === "agent" ? current.text : entry.text;
            const ok = await copyReplyText(
              text,
              "Reply copied",
              useUiStore.getState().showToast,
            );
            if (ok) {
              if (copiedTimerRef.current !== null)
                clearTimeout(copiedTimerRef.current);
              setCopied(true);
              copiedTimerRef.current = setTimeout(() => {
                copiedTimerRef.current = null;
                setCopied(false);
              }, 1600);
            }
          }}
        >
          Copy
        </button>
      </div>
    </div>
  );
});
