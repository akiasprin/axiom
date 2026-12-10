import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BridgeEntry } from "../../types.ts";
import { getActionSessionId, useBridgeStore } from "../../store/bridgeStore.ts";
import { useComposerStore } from "../../store/composerStore.ts";
import {
  type ReasoningThought,
  useTranscriptStore,
} from "../../store/transcriptStore.ts";
import { MarkdownView } from "./MarkdownView.tsx";

export function useReplyStatus() {
  const sid = useBridgeStore((s) => getActionSessionId(s));
  const online = useBridgeStore((s) => s.online);

  const meta = useTranscriptStore((s) => s.meta);
  const entryOrder = useTranscriptStore((s) => s.entryOrder);
  const entriesById = useTranscriptStore((s) => s.entriesById);
  const interactionOrder = useTranscriptStore((s) => s.interactionOrder);
  const interactionsById = useTranscriptStore((s) => s.interactionsById);
  const queued = useTranscriptStore((s) => s.queued);
  const reasoningThoughts = useTranscriptStore((s) => s.reasoningThoughts);
  const currentReasoning = useTranscriptStore((s) => s.currentReasoning);
  const reasoningExpanded = useTranscriptStore((s) => s.reasoningExpanded);
  const feedback = useComposerStore((s) =>
    sid ? s.sendFeedback[sid] : undefined,
  );
  const sending = useComposerStore((s) =>
    sid ? Boolean(s.sendingSessions[sid]) : false,
  );

  const computed = useMemo(() => {
    let latestMessage: BridgeEntry | undefined;
    let latestMessageIndex = -1;
    let latestAgentId: string | null = null;
    for (let i = entryOrder.length - 1; i >= 0; i--) {
      const entry = entriesById[entryOrder[i]!];
      if (!entry) continue;
      if (latestAgentId === null && entry.kind === "agent") {
        latestAgentId = entry.id;
      }
      if (
        latestMessageIndex < 0 &&
        entry.kind !== "tools" &&
        entry.kind !== "notice"
      ) {
        latestMessage = entry;
        latestMessageIndex = i;
      }
    }

    const justDelivered = Boolean(
      feedback &&
      latestMessage?.kind === "user" &&
      latestMessage.clientMsgId === feedback.id &&
      !meta?.running,
    );
    const delivered = Boolean(
      feedback &&
      !justDelivered &&
      (entryOrder.some((id) => {
        const e = entriesById[id];
        return e?.kind === "user" && e.clientMsgId === feedback.id;
      }) ||
        queued.some((item) => item.clientMsgId === feedback.id)),
    );

    const hasPendingInteraction = interactionOrder.some(
      (id) => interactionsById[id]?.status === "pending",
    );
    const canShowReplyStatus = Boolean(sid && online && !hasPendingInteraction);
    const active = Boolean(
      canShowReplyStatus &&
      meta?.running &&
      !(latestMessage?.kind === "agent" && latestMessage.streaming),
    );
    const thoughts: ReasoningThought[] = active
      ? [...reasoningThoughts, ...(currentReasoning ? [currentReasoning] : [])]
      : [];
    // Collapsed, show only what the agent thought since its latest reply text.
    const shown = reasoningExpanded
      ? thoughts
      : thoughts.filter(
          (thought) =>
            thought === currentReasoning || thought.anchor === latestAgentId,
        );
    let usingTools = false;
    if (active) {
      for (let i = latestMessageIndex + 1; i < entryOrder.length; i++) {
        if (entriesById[entryOrder[i]!]?.kind === "tools") {
          usingTools = true;
          break;
        }
      }
    }
    const awaitingReply = Boolean(
      canShowReplyStatus &&
      (meta?.running || justDelivered) &&
      latestMessage?.kind === "user",
    );

    let text = "";
    let mode = "";
    if (feedback && !delivered && !justDelivered) {
      text = sending ? "Sending…" : "Waiting for host sync…";
      mode = "sending";
    } else if (active && currentReasoning) {
      text = "Thinking";
      mode = "thinking";
    } else if (active && (shown.length || usingTools)) {
      // Between model requests the agent runs tools; keep its last thought.
      text = "Working";
      mode = "working";
    } else if (awaitingReply) {
      text = "Waiting for response";
      mode = "waiting";
    }

    return {
      text,
      mode,
      thoughts,
      shown,
      delivered,
      currentReasoning,
      reasoningExpanded,
    };
  }, [
    sid,
    online,
    meta,
    entryOrder,
    entriesById,
    interactionOrder,
    interactionsById,
    queued,
    reasoningThoughts,
    currentReasoning,
    reasoningExpanded,
    feedback,
    sending,
  ]);

  useEffect(() => {
    if (sid && feedback && computed.delivered) {
      useComposerStore.getState().clearSendFeedback(sid, feedback);
    }
  }, [sid, feedback, computed.delivered]);

  return computed.text ? computed : null;
}

export type ReplyStatusState = NonNullable<ReturnType<typeof useReplyStatus>>;

export function ReplyStatus({ status }: { status: ReplyStatusState }) {
  const { text, mode, thoughts, shown, currentReasoning, reasoningExpanded } =
    status;
  const setReasoningExpanded = useTranscriptStore(
    (s) => s.setReasoningExpanded,
  );
  const summaryRef = useRef<HTMLDivElement | null>(null);
  const [clipped, setClipped] = useState(false);
  const shownSignature = shown.map((t) => `${t.id}:${t.text.length}`).join("|");

  useLayoutEffect(() => {
    const summary = summaryRef.current;
    if (!summary || !shown.length) {
      setClipped(false);
      return;
    }
    const atEnd =
      summary.scrollHeight - summary.scrollTop - summary.clientHeight < 24;
    const isClipped = summary.scrollHeight > summary.clientHeight + 1;
    setClipped(isClipped);
    summary.toggleAttribute("data-clipped", isClipped);
    // Stay on the newest text unless the reader scrolled up in the full view.
    if (!reasoningExpanded || atEnd) {
      summary.scrollTop = summary.scrollHeight;
    }
  }, [shownSignature, reasoningExpanded, text]);

  const showDots = mode === "waiting" || mode === "working";
  const showToggle =
    shown.length > 0 &&
    (reasoningExpanded || clipped || shown.length < thoughts.length);

  return (
    <div className="reply-status" data-state={mode}>
      <img
        className="agent-mini-icon"
        src="/axiom-icon.svg"
        width={20}
        height={20}
        alt=""
      />
      <div className="reply-status-body">
        <div className="reply-status-head">
          <span className="reply-status-label">{text}</span>
          <span
            className="reply-status-dots"
            aria-hidden="true"
            hidden={!showDots}
          >
            ...
          </span>
          <button
            type="button"
            className="reply-status-toggle"
            aria-controls="reply-status-summary"
            aria-expanded={reasoningExpanded}
            hidden={!showToggle}
            onClick={() => {
              setReasoningExpanded(!reasoningExpanded);
              requestAnimationFrame(() => {
                const summary = summaryRef.current;
                if (summary) summary.scrollTop = summary.scrollHeight;
              });
            }}
          >
            {reasoningExpanded ? "Show less" : "Show all"}
          </button>
        </div>

        <div
          ref={summaryRef}
          className="reply-status-summary"
          id="reply-status-summary"
          role="region"
          aria-label="Thinking summary"
          hidden={!shown.length}
          data-expanded={reasoningExpanded ? "" : undefined}
        >
          {shown.map((thought) => (
            <div
              key={thought.id}
              className="reply-status-thought"
              data-live={thought === currentReasoning ? "" : undefined}
            >
              <MarkdownView
                mode="reasoning"
                text={thought.text}
                idPrefix={thought.id}
                reasoningPreview="all"
              />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
