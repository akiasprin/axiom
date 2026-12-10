import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { BridgeEntry } from "../../types.ts";
import {
  copyReplyText,
  formatCount,
  formatTime,
  toolVerb,
} from "../../lib/format.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";
import { AttachmentsGrid } from "./AttachmentsGrid.tsx";
import { MarkdownView } from "./MarkdownView.tsx";
import { ReplyStatus, type ReplyStatusState } from "./ReplyStatus.tsx";
import {
  type ActiveToolPreviewItem,
  getActiveToolPreviews,
  ToolCallRows,
  ToolImagePreview,
} from "./ToolsEntry.tsx";

export type TraceBridgeEntry = Extract<
  BridgeEntry,
  { kind: "reasoning" | "tools" }
>;
export type AgentBridgeEntry = Extract<BridgeEntry, { kind: "agent" }>;

interface VerbChip {
  key: string;
  label: string;
  tone: string;
  count: number;
  running: boolean;
  hasError: boolean;
}

const MAX_HEADER_CHIPS = 4;

function isToolEntryCompleted(
  entry: Extract<BridgeEntry, { kind: "tools" }>,
): boolean {
  const items = entry.items || [];
  return items.length > 0 && items.every((item) => item.status !== "running");
}

export interface AssistantTurnCardProps {
  sessionId: string;
  traceEntries: readonly TraceBridgeEntry[];
  agentEntry?: AgentBridgeEntry;
  status?: ReplyStatusState;
  liveSeq: number;
  highlightedEntryId: string | null;
  hideCompletedTools: boolean;
  traceOpenPref?: boolean;
  onToggleTrace: (anchorId: string, open: boolean) => void;
}

function sameTurnProps(
  prev: AssistantTurnCardProps,
  next: AssistantTurnCardProps,
): boolean {
  if (
    prev.sessionId !== next.sessionId ||
    prev.agentEntry !== next.agentEntry ||
    prev.status !== next.status ||
    prev.liveSeq !== next.liveSeq ||
    prev.hideCompletedTools !== next.hideCompletedTools ||
    prev.traceOpenPref !== next.traceOpenPref ||
    prev.onToggleTrace !== next.onToggleTrace ||
    prev.traceEntries.length !== next.traceEntries.length
  ) {
    return false;
  }
  for (let i = 0; i < prev.traceEntries.length; i++) {
    if (prev.traceEntries[i] !== next.traceEntries[i]) return false;
  }
  // Only re-render when highlight enters or leaves this turn's entries.
  const affectsTurn = (id: string | null) =>
    Boolean(
      id &&
      (next.agentEntry?.id === id ||
        next.traceEntries.some((entry) => entry.id === id)),
    );
  if (prev.highlightedEntryId !== next.highlightedEntryId) {
    if (
      affectsTurn(prev.highlightedEntryId) ||
      affectsTurn(next.highlightedEntryId)
    ) {
      return false;
    }
  }
  return true;
}

export const AssistantTurnCard = memo(function AssistantTurnCard({
  sessionId,
  traceEntries,
  agentEntry,
  status,
  liveSeq,
  highlightedEntryId,
  hideCompletedTools,
  traceOpenPref,
  onToggleTrace,
}: AssistantTurnCardProps) {
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasStreamingRef = useRef(Boolean(agentEntry?.streaming));

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const isAgentStreaming = Boolean(agentEntry?.streaming);
  const reveal = liveSeq > 0 && (isAgentStreaming || wasStreamingRef.current);

  useLayoutEffect(() => {
    wasStreamingRef.current = isAgentStreaming;
  }, [isAgentStreaming]);

  const summary = useMemo(() => {
    let hasReasoning = false;
    let reasoningStreaming = false;
    let reasoningInterrupted = false;
    let anyToolRunning = false;
    let anyToolError = false;
    let visibleToolEntryCount = 0;
    let totalToolCalls = 0;
    let completedToolsOnly = traceEntries.length > 0 && !agentEntry;
    const activePreviews: ActiveToolPreviewItem[] = [];
    const chipMap = new Map<string, VerbChip>();

    for (const entry of traceEntries) {
      if (entry.kind === "reasoning") {
        hasReasoning = true;
        completedToolsOnly = false;
        if (entry.streaming) reasoningStreaming = true;
        if (entry.interrupted) reasoningInterrupted = true;
        continue;
      }
      const items = entry.items || [];
      const completed = isToolEntryCompleted(entry);
      if (!completed) completedToolsOnly = false;
      activePreviews.push(...getActiveToolPreviews(items));

      if (hideCompletedTools && completed) continue;
      if (items.length > 0) visibleToolEntryCount++;
      totalToolCalls += items.length;
      for (const item of items) {
        const running = item.status === "running";
        const isErr = item.status === "error";
        if (running) anyToolRunning = true;
        if (isErr) anyToolError = true;
        const verb = toolVerb(item.tool);
        const existing = chipMap.get(verb.label);
        if (existing) {
          existing.count++;
          if (running) existing.running = true;
          if (isErr) existing.hasError = true;
        } else {
          chipMap.set(verb.label, {
            key: verb.label,
            label: verb.label,
            tone: verb.tone,
            count: 1,
            running,
            hasError: isErr,
          });
        }
      }
    }

    const chips: VerbChip[] = [];
    if (hasReasoning) {
      chips.push({
        key: "__think__",
        label: reasoningStreaming ? "THINK…" : "THINK",
        tone: "think",
        count: 1,
        running: reasoningStreaming,
        hasError: false,
      });
    }
    chips.push(...chipMap.values());

    return {
      chips,
      hasVisibleTrace: hasReasoning || visibleToolEntryCount > 0,
      hasReasoning,
      reasoningStreaming,
      reasoningInterrupted,
      anyToolRunning,
      anyToolError,
      totalToolCalls,
      completedToolsOnly,
      activePreviews,
    };
  }, [traceEntries, agentEntry, hideCompletedTools]);

  const anchorId = traceEntries[0]?.id ?? agentEntry?.id ?? "";
  const traceHighlighted = Boolean(
    highlightedEntryId &&
    traceEntries.some((entry) => entry.id === highlightedEntryId),
  );
  const traceOpen = summary.hasVisibleTrace
    ? traceHighlighted
      ? true
      : (traceOpenPref ?? summary.reasoningStreaming)
    : false;

  const hasText = Boolean(agentEntry?.text?.trim());
  const hasAttachments = Boolean(agentEntry?.attachments?.length);
  const showBody = Boolean(agentEntry);
  const displayTs =
    agentEntry?.ts ?? traceEntries[traceEntries.length - 1]?.ts ?? "";
  const isRunning =
    Boolean(status) ||
    isAgentStreaming ||
    summary.reasoningStreaming ||
    summary.anyToolRunning;
  const isInterrupted = Boolean(
    agentEntry?.interrupted || summary.reasoningInterrupted,
  );
  const statusClass = isRunning
    ? "is-running"
    : summary.anyToolError
      ? "is-error"
      : isInterrupted
        ? "is-warn"
        : "is-ok";

  const visibleChips = summary.chips.slice(0, MAX_HEADER_CHIPS);
  const overflowCount = Math.max(0, summary.chips.length - MAX_HEADER_CHIPS);
  const fullChipTooltip = summary.chips
    .map((chip) =>
      chip.key === "__think__"
        ? chip.label
        : chip.count > 1
          ? `${chip.label} ×${chip.count}`
          : chip.label,
    )
    .join(" · ");

  // Hidden completed tools must not hide the live status or leave an empty header.
  if (status && !summary.hasVisibleTrace)
    return <ReplyStatus status={status} />;

  const hasContentBelowBar =
    traceOpen || summary.activePreviews.length > 0 || showBody || status;

  const cardClasses = [
    "msg-row",
    "turn-card",
    agentEntry ? "agent" : "turn-trace-only",
    summary.completedToolsOnly && !status ? "is-completed" : "",
    hasContentBelowBar ? "" : "is-bar-only",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <article
      className={cardClasses}
      role="group"
      aria-label={agentEntry ? "Assistant reply" : "Assistant activity"}
      tabIndex={agentEntry ? 0 : undefined}
      data-entry-id={agentEntry?.id}
      data-search-hit={
        agentEntry && highlightedEntryId === agentEntry.id ? "true" : undefined
      }
    >
      <div className="turn-bar">
        {summary.hasVisibleTrace ? (
          <button
            type="button"
            className="turn-trace-trigger"
            aria-expanded={traceOpen}
            title={fullChipTooltip}
            onClick={() => onToggleTrace(anchorId, !traceOpen)}
          >
            <span
              className={`turn-status-dot ${statusClass}`}
              aria-hidden="true"
            />
            <span className="turn-chip-strip">
              {visibleChips.map((chip) => {
                const tone = chip.hasError ? "err" : chip.tone;
                return (
                  <span
                    key={chip.key}
                    className={`turn-verb-chip tone-${tone}${chip.running ? " is-running" : ""}`}
                  >
                    <span>{chip.label}</span>
                    {chip.key !== "__think__" && chip.count > 1 ? (
                      <span className="turn-chip-cnt">×{chip.count}</span>
                    ) : null}
                    {chip.key !== "__think__" && chip.running ? (
                      <span className="turn-chip-live">· running</span>
                    ) : null}
                  </span>
                );
              })}
              {overflowCount > 0 ? (
                <span className="turn-verb-chip tone-more">
                  +{overflowCount}
                </span>
              ) : null}
            </span>
            <svg
              className="turn-trace-chev"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path
                d="m6 4 4 4-4 4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        ) : (
          <div className="turn-quiet-label">
            {isAgentStreaming ? (
              <span className="turn-status-dot is-running" aria-hidden="true" />
            ) : (
              <svg
                className="turn-star-icon"
                viewBox="0 0 16 16"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d="M8 1.5 9.8 6.2 14.5 8 9.8 9.8 8 14.5 6.2 9.8 1.5 8 6.2 6.2Z" />
              </svg>
            )}
            <span>{isAgentStreaming ? "Replying…" : "Reply"}</span>
          </div>
        )}

        <div className="msg-meta reply-meta turn-bar-right">
          {displayTs ? (
            <time dateTime={displayTs}>{formatTime(displayTs)}</time>
          ) : null}
          {agentEntry ? (
            <button
              type="button"
              className="msg-act reply-copy"
              hidden={!hasText}
              data-copied={copied ? "" : undefined}
              onClick={async () => {
                const current =
                  useTranscriptStore.getState().entriesById[agentEntry.id];
                const text =
                  current?.kind === "agent" ? current.text : agentEntry.text;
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
          ) : null}
        </div>
      </div>

      {traceEntries.length > 0 ? (
        <div className="turn-trace-drawer" hidden={!traceOpen}>
          {traceEntries.map((entry) => {
            const hit = highlightedEntryId === entry.id ? "true" : undefined;
            if (entry.kind === "reasoning") {
              return (
                <div
                  key={entry.id}
                  className="reasoning-entry turn-trace-section"
                  data-entry-id={entry.id}
                  data-search-hit={hit}
                >
                  <div className="turn-trace-label">
                    <span className="reasoning-label">
                      {entry.reasoningKind === "text"
                        ? "Reasoning"
                        : "Reasoning summary"}
                    </span>
                    <span
                      className="reply-status-dots"
                      aria-hidden="true"
                      hidden={!entry.streaming}
                    >
                      ...
                    </span>
                    <span
                      className="reply-interrupted"
                      hidden={!entry.interrupted}
                    >
                      Interrupted
                    </span>
                  </div>
                  <MarkdownView
                    mode="reasoning"
                    text={entry.text}
                    idPrefix={entry.id}
                    className="reasoning-content"
                  />
                </div>
              );
            }
            const items = entry.items || [];
            const completed = isToolEntryCompleted(entry);
            return (
              <div
                key={entry.id}
                className={`tool-entry turn-trace-section${completed ? " is-completed" : ""}`}
                data-entry-id={entry.id}
                data-search-hit={hit}
              >
                <div className="turn-trace-label">
                  <span className="tool-summary-title">
                    {formatCount(items.length, "tool call")}
                  </span>
                </div>
                <ToolCallRows items={items} sessionId={sessionId} />
              </div>
            );
          })}
        </div>
      ) : null}

      {summary.activePreviews.length > 0 ? (
        <div className="turn-previews">
          {summary.activePreviews.map((item) => (
            <ToolImagePreview
              key={item.callId}
              sessionId={sessionId}
              index={item.imagePreview.index}
              attachment={item.imagePreview.attachment}
            />
          ))}
        </div>
      ) : null}

      {status ? <ReplyStatus status={status} /> : null}
      {agentEntry ? (
        <div className="turn-body">
          <div className="bubble">
            <MarkdownView
              mode="reply"
              entry={agentEntry}
              sessionId={sessionId}
              reveal={reveal}
              className="reply-content markdown-body"
              hidden={!hasText}
            />
            <div className="reply-attachments" hidden={!hasAttachments}>
              <AttachmentsGrid
                attachments={agentEntry.attachments}
                sessionId={sessionId}
              />
            </div>
          </div>

          <span className="reply-interrupted" hidden={!agentEntry.interrupted}>
            Reply interrupted
          </span>
        </div>
      ) : null}
    </article>
  );
}, sameTurnProps);
