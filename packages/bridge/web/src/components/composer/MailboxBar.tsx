import { useLayoutEffect, useRef } from "react";
import type { BridgeQueuedMessage } from "../../types.ts";
import {
  deliverQueuedMessages,
  withdrawQueuedMessage,
} from "../../api/sync.ts";
import { formatNumber } from "../../lib/format.ts";
import {
  getActionSessionId,
  getComposerDraftId,
  useBridgeStore,
} from "../../store/bridgeStore.ts";
import { useComposerStore } from "../../store/composerStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";

export function MailboxBar() {
  const activeId = useBridgeStore((s) => s.activeId);
  const sessionRequest = useBridgeStore((s) => s.sessionRequest);
  const needsSnapshot = useBridgeStore((s) => s.needsSnapshot);
  const online = useBridgeStore((s) => s.online);
  const snapshotSessionId = useTranscriptStore(
    (s) => s.meta?.sessionId ?? null,
  );
  const queued = useTranscriptStore((s) => s.queued);

  const activeSid = getActionSessionId({
    activeId,
    sessionRequest,
    needsSnapshot,
  });
  const sid = getComposerDraftId(
    { activeId, sessionRequest, needsSnapshot },
    snapshotSessionId,
  );

  const mailboxPending = useComposerStore((s) =>
    sid ? Boolean(s.mailboxPending[sid]) : false,
  );
  const expanded = useComposerStore((s) =>
    sid ? Boolean(s.mailboxExpanded[sid]) : false,
  );
  const toggleMailboxExpanded = useComposerStore(
    (s) => s.toggleMailboxExpanded,
  );

  const heldQueueRef = useRef<{
    sid: string | null;
    queue: BridgeQueuedMessage[] | undefined;
  }>({ sid: null, queue: undefined });

  // Keep the outgoing queue visible while its transcript is still on screen during a switch.
  const holdingQueue = Boolean(
    sessionRequest && heldQueueRef.current.sid === sid,
  );
  const queue: BridgeQueuedMessage[] | undefined = holdingQueue
    ? heldQueueRef.current.queue
    : activeSid && online
      ? queued
      : undefined;

  useLayoutEffect(() => {
    if (!holdingQueue) {
      heldQueueRef.current = { sid, queue };
    }
  }, [holdingQueue, sid, queue]);

  const count = queue?.length ?? 0;
  const isExpanded = count > 1 && expanded;
  const mailboxDisabled =
    !activeSid || activeSid !== sid || !online || mailboxPending;

  return (
    <div className="mailbox-bar" id="mailbox-bar" hidden={count === 0}>
      <div className="mailbox-row">
        <span id="mailbox-text">
          {count && queue
            ? `${formatNumber(count)} queued · ${queue[queue.length - 1]!.text}`
            : ""}
        </span>
        <div className="mailbox-acts">
          <button
            type="button"
            id="btn-toggle-mailbox"
            aria-expanded={isExpanded}
            aria-controls="mailbox-list"
            hidden={count <= 1}
            onClick={() => {
              if (sid) toggleMailboxExpanded(sid);
            }}
          >
            {isExpanded ? "Hide" : "View all"}
          </button>
          <button
            type="button"
            id="btn-deliver-now"
            disabled={mailboxDisabled}
            onClick={() => void deliverQueuedMessages(activeSid)}
          >
            Send now
          </button>
          <button
            type="button"
            id="btn-clear-mailbox"
            disabled={mailboxDisabled}
            onClick={() => {
              if (activeSid && queue?.length) {
                void withdrawQueuedMessage(activeSid, queue[queue.length - 1]);
              }
            }}
          >
            Withdraw
          </button>
        </div>
      </div>

      <div className="mailbox-list" id="mailbox-list" hidden={!isExpanded}>
        {isExpanded && queue && sid
          ? queue.map((item, index) => (
              <div key={item.id} className="mailbox-item" data-msg-id={item.id}>
                <span className="mailbox-item-text" title={item.text}>
                  {`${formatNumber(index + 1)}. ${item.text}`}
                </span>
                <button
                  type="button"
                  className="mailbox-item-withdraw"
                  data-msg-id={item.id}
                  disabled={mailboxDisabled}
                  onClick={() => void withdrawQueuedMessage(sid, item)}
                >
                  Withdraw
                </button>
              </div>
            ))
          : null}
      </div>
    </div>
  );
}
