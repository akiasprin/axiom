import { memo, useLayoutEffect, useRef } from "react";
import type { BridgeEntry } from "../../types.ts";
import { animateChatArrival, formatTime } from "../../lib/format.ts";
import { getActionSessionId, useBridgeStore } from "../../store/bridgeStore.ts";
import { useComposerStore } from "../../store/composerStore.ts";
import { AttachmentsGrid } from "./AttachmentsGrid.tsx";

interface UserEntryProps {
  entry: Extract<BridgeEntry, { kind: "user" }>;
  sessionId: string;
  isLiveArrival: boolean;
  highlighted?: boolean;
}

export const UserEntry = memo(function UserEntry({
  entry,
  sessionId,
  isLiveArrival,
  highlighted = false,
}: UserEntryProps) {
  const canAct = useBridgeStore((s) => getActionSessionId(s) === sessionId);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const animatedRef = useRef(false);

  useLayoutEffect(() => {
    if (isLiveArrival && !animatedRef.current) {
      animatedRef.current = true;
      animateChatArrival(bubbleRef.current);
    }
  }, [isLiveArrival]);

  const isTui = entry.origin === "tui";
  const originText = isTui
    ? "Host TUI"
    : entry.origin === "desktop"
      ? "Web"
      : "Mobile";

  return (
    <div
      className={`msg-row mine ${isTui ? "from-tui" : ""}`}
      data-entry-id={entry.id}
      data-search-hit={highlighted ? "true" : undefined}
    >
      <div className="msg-meta">
        {entry.text ? (
          <button
            type="button"
            className="msg-act"
            disabled={!canAct}
            data-session-action=""
            onClick={() => {
              if (getActionSessionId(useBridgeStore.getState()) !== sessionId)
                return;
              useComposerStore.getState().setDraft(sessionId, entry.text);
              document
                .getElementById("m-input")
                ?.focus({ preventScroll: true });
            }}
          >
            Reuse
          </button>
        ) : null}
        <span className={`origin-tag ${entry.origin}`}>{originText}</span>
        <span>{formatTime(entry.ts)}</span>
      </div>
      <div ref={bubbleRef} className="bubble">
        {entry.text ? <div>{entry.text}</div> : null}
        <AttachmentsGrid
          attachments={entry.attachments}
          sessionId={sessionId}
        />
      </div>
    </div>
  );
});
