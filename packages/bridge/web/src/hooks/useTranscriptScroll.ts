import { useEffect, useLayoutEffect, useRef } from "react";
import { isMobileViewport, pageScroller } from "../lib/format.ts";
import {
  pinTranscript,
  recordTranscriptScroll,
  resetTranscriptScrollForSession,
  revealWorktreeQuestion,
  syncTranscriptScroll,
  updateMobileComposerDock,
} from "../lib/scroll_controller.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import { useUiStore } from "../store/uiStore.ts";

export function useTranscriptScroll(): void {
  const sessionId = useTranscriptStore((s) => s.meta?.sessionId ?? null);
  const snapshotToken = useTranscriptStore((s) => s.snapshotToken);
  const entryOrderLen = useTranscriptStore((s) => s.entryOrder.length);
  const subpageOpen = useUiStore((s) => s.subpageOpen);
  const pinTranscriptSeq = useUiStore((s) => s.pinTranscriptSeq);
  const revealWorktreeQuestionSeq = useUiStore(
    (s) => s.revealWorktreeQuestionSeq,
  );

  const prevSessionIdRef = useRef<string | null>(null);

  useEffect(() => {
    const stream = document.getElementById("m-stream");
    const chatScroll = document.getElementById("chat-scroll");
    if (!stream || !chatScroll) return;

    const onStreamScroll = () => recordTranscriptScroll(stream);
    const onWindowScroll = () => recordTranscriptScroll(pageScroller());

    stream.addEventListener("scroll", onStreamScroll, { passive: true });
    window.addEventListener("scroll", onWindowScroll, { passive: true });
    window.addEventListener("resize", syncTranscriptScroll);

    let resizeObserver: ResizeObserver | null = null;
    let mutationObserver: MutationObserver | null = null;
    if (typeof window.ResizeObserver === "function") {
      // Messages, late-loading media, banners, and the scroller's own size all move the end.
      resizeObserver = new window.ResizeObserver(syncTranscriptScroll);
      resizeObserver.observe(chatScroll);
      resizeObserver.observe(stream);
      for (const child of Array.from(stream.children)) {
        resizeObserver.observe(child);
      }
      if (typeof window.MutationObserver === "function") {
        mutationObserver = new window.MutationObserver((records) => {
          for (const { removedNodes, addedNodes } of records) {
            for (const node of Array.from(removedNodes)) {
              if (node.nodeType === 1)
                resizeObserver?.unobserve(node as Element);
            }
            for (const node of Array.from(addedNodes)) {
              if (node.nodeType === 1) resizeObserver?.observe(node as Element);
            }
          }
        });
        mutationObserver.observe(stream, { childList: true });
      }
    }

    return () => {
      stream.removeEventListener("scroll", onStreamScroll);
      window.removeEventListener("scroll", onWindowScroll);
      window.removeEventListener("resize", syncTranscriptScroll);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    const sameSession =
      sessionId !== null && prevSessionIdRef.current === sessionId;
    prevSessionIdRef.current = sessionId;
    if (!sameSession) {
      resetTranscriptScrollForSession();
    }
    syncTranscriptScroll();
    updateMobileComposerDock();
    if (!sameSession && sessionId && isMobileViewport()) {
      const capturedToken = snapshotToken;
      requestAnimationFrame(() => {
        if (
          useTranscriptStore.getState().snapshotToken === capturedToken &&
          isMobileViewport()
        ) {
          revealWorktreeQuestion();
        }
      });
    }
  }, [sessionId, snapshotToken]);

  useLayoutEffect(() => {
    syncTranscriptScroll();
  }, [subpageOpen, entryOrderLen]);

  useEffect(() => {
    if (pinTranscriptSeq > 0) pinTranscript();
  }, [pinTranscriptSeq]);

  useEffect(() => {
    if (revealWorktreeQuestionSeq > 0) revealWorktreeQuestion();
  }, [revealWorktreeQuestionSeq]);
}
