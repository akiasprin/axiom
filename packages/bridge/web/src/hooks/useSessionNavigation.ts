import { useEffect } from "react";
import { handlePopState } from "../api/sync.ts";
import { isMobileViewport } from "../lib/format.ts";
import { useUiStore } from "../store/uiStore.ts";

export function useSessionNavigation(): void {
  useEffect(() => {
    window.addEventListener("popstate", handlePopState);

    const chatScroll = document.getElementById("chat-scroll");
    if (!chatScroll) {
      return () => window.removeEventListener("popstate", handlePopState);
    }

    let sessionSwipe: { x: number; y: number; id: number } | null = null;

    const onTouchStart = (event: TouchEvent) => {
      sessionSwipe = null;
      const ui = useUiStore.getState();
      const target = event.target as HTMLElement | null;
      if (
        !isMobileViewport() ||
        ui.subpageOpen ||
        ui.mobileKeyboardOpen ||
        event.touches.length !== 1 ||
        target?.closest?.(
          "a, button, input, textarea, select, summary, [contenteditable], pre, table, .katex-display, .cmd-block",
        )
      ) {
        return;
      }
      const touch = event.touches[0]!;
      // Keep the browser's native edge gestures available.
      if (touch.clientX < 32 || touch.clientX > window.innerWidth - 32) return;
      sessionSwipe = {
        x: touch.clientX,
        y: touch.clientY,
        id: touch.identifier,
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!sessionSwipe) return;
      if (event.touches.length !== 1) {
        sessionSwipe = null;
        return;
      }
      const touch = event.touches[0]!;
      const dx = Math.abs(touch.clientX - sessionSwipe.x);
      const dy = Math.abs(touch.clientY - sessionSwipe.y);
      if (dy > 24 && dy > dx) sessionSwipe = null;
    };

    const onTouchCancel = () => {
      sessionSwipe = null;
    };

    const onTouchEnd = (event: TouchEvent) => {
      const swipe = sessionSwipe;
      sessionSwipe = null;
      const touch = event.changedTouches[0];
      if (
        !swipe ||
        event.touches.length ||
        touch?.identifier !== swipe.id ||
        window.getSelection?.()?.isCollapsed === false
      ) {
        return;
      }
      const dx = touch.clientX - swipe.x;
      const dy = Math.abs(touch.clientY - swipe.y);
      if (Math.abs(dx) < 72 || dy > 45 || Math.abs(dx) < 1.6 * dy) return;
      const direction = dx < 0 ? "back" : "forward";
      const nav = (
        window.history.state as {
          axiomSessionNavigation?: { back?: boolean; forward?: boolean };
        } | null
      )?.axiomSessionNavigation;
      if (nav?.[direction]) window.history[direction]();
    };

    chatScroll.addEventListener("touchstart", onTouchStart, { passive: true });
    chatScroll.addEventListener("touchmove", onTouchMove, { passive: true });
    chatScroll.addEventListener("touchcancel", onTouchCancel, {
      passive: true,
    });
    chatScroll.addEventListener("touchend", onTouchEnd, { passive: true });

    return () => {
      window.removeEventListener("popstate", handlePopState);
      chatScroll.removeEventListener("touchstart", onTouchStart);
      chatScroll.removeEventListener("touchmove", onTouchMove);
      chatScroll.removeEventListener("touchcancel", onTouchCancel);
      chatScroll.removeEventListener("touchend", onTouchEnd);
    };
  }, []);
}
