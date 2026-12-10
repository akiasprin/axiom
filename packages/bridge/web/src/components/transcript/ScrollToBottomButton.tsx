import { isMobileViewport } from "../../lib/format.ts";
import { pinTranscript } from "../../lib/scroll_controller.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";
import styles from "./ScrollToBottomButton.module.css";

export function ScrollToBottomButton() {
  const hasSession = useTranscriptStore((s) => Boolean(s.meta));
  const pinned = useUiStore((s) => s.transcriptPinned);
  const hasUnreadBelow = useUiStore((s) => s.hasUnreadBelow);
  const subpageOpen = useUiStore((s) => s.subpageOpen);

  if (!hasSession || pinned || (subpageOpen && isMobileViewport())) return null;

  return (
    <div className={styles.wrap}>
      <button
        type="button"
        id="btn-scroll-bottom"
        className={
          hasUnreadBelow ? `${styles.button} ${styles.unread}` : styles.button
        }
        aria-label={
          hasUnreadBelow ? "Jump to new messages" : "Jump to latest message"
        }
        onClick={() => pinTranscript()}
      >
        {hasUnreadBelow ? (
          <span className={styles.dot} aria-hidden="true" />
        ) : null}
        <span>{hasUnreadBelow ? "New messages ↓" : "Latest ↓"}</span>
      </button>
    </div>
  );
}
