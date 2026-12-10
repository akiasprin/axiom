import { useLayoutEffect, useRef } from "react";
import type { BridgeRunFailure } from "../../types.ts";
import { animateChatArrival, copyReplyText } from "../../lib/format.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";

function runFailureMeta(reason: BridgeRunFailure["reason"]) {
  switch (reason) {
    case "empty_response":
      return { title: "Empty response", badge: null, neutral: true };
    case "provider_error":
      return { title: "Run failed", badge: "Provider error", neutral: false };
    case "verification_failed":
      return {
        title: "Run failed",
        badge: "Verification failed",
        neutral: false,
      };
    case "max_turns":
      return { title: "Run failed", badge: "Turn limit", neutral: false };
    default:
      return { title: "Run failed", badge: "Error", neutral: false };
  }
}

export function RunFailureCard() {
  const meta = useTranscriptStore((s) => s.meta);
  const dismissedFailure = useTranscriptStore((s) => s.dismissedFailure);
  const dismissFailure = useTranscriptStore((s) => s.dismissFailure);
  const animateFailureSeq = useTranscriptStore((s) => s.animateFailureSeq);

  const nodeRef = useRef<HTMLDivElement | null>(null);
  const lastAnimatedSeqRef = useRef(0);

  const failure = meta && !meta.running ? meta.failure : null;
  const dismissed = Boolean(
    failure &&
    meta &&
    dismissedFailure &&
    dismissedFailure.sessionId === meta.sessionId &&
    dismissedFailure.reason === failure.reason &&
    dismissedFailure.message === failure.message,
  );

  const visible = Boolean(meta && failure?.message && !dismissed);

  useLayoutEffect(() => {
    if (
      visible &&
      animateFailureSeq > 0 &&
      animateFailureSeq !== lastAnimatedSeqRef.current
    ) {
      lastAnimatedSeqRef.current = animateFailureSeq;
      animateChatArrival(nodeRef.current);
    }
  }, [visible, animateFailureSeq]);

  if (!visible || !meta || !failure) return null;

  const info = runFailureMeta(failure.reason);

  return (
    <div
      ref={nodeRef}
      className={info.neutral ? "run-failure neutral" : "run-failure"}
      role={info.neutral ? "status" : "alert"}
    >
      <div className="run-failure-head">
        <div className="run-failure-meta">
          <svg
            className="run-failure-icon"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <circle
              cx="8"
              cy="8"
              r="6.25"
              stroke="currentColor"
              strokeWidth="1.4"
            />
            {info.neutral ? (
              <path
                d="M8 7.2v3.6M8 4.9h.01"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            ) : (
              <path
                d="M8 4.8v3.9M8 11.2h.01"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            )}
          </svg>
          <span className="run-failure-title">{info.title}</span>
          {info.badge ? (
            <span className="run-failure-badge">{info.badge}</span>
          ) : null}
        </div>
        <div className="run-failure-actions">
          <button
            type="button"
            className="run-failure-btn run-failure-copy"
            aria-label="Copy error details"
            onClick={() =>
              void copyReplyText(
                failure.message,
                "Error copied",
                useUiStore.getState().showToast,
              )
            }
          >
            Copy
          </button>
          <button
            type="button"
            className="run-failure-btn run-failure-dismiss"
            aria-label="Dismiss error"
            title="Dismiss"
            onClick={() =>
              dismissFailure({
                sessionId: meta.sessionId,
                reason: failure.reason,
                message: failure.message,
              })
            }
          >
            ×
          </button>
        </div>
      </div>
      <div className="run-failure-detail">{failure.message}</div>
    </div>
  );
}
