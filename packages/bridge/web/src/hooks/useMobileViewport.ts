import { useEffect } from "react";
import { closeModelPicker } from "../api/sync.ts";
import { isMobileViewport, MOBILE_MEDIA_QUERY } from "../lib/format.ts";
import {
  revealWorktreeQuestion,
  syncTranscriptScroll,
  updateMobileHeaderTitle,
} from "../lib/scroll_controller.ts";
import { useComposerStore } from "../store/composerStore.ts";
import { useUiStore } from "../store/uiStore.ts";

export function useMobileViewport(): void {
  useEffect(() => {
    if (window.history && "scrollRestoration" in window.history) {
      window.history.scrollRestoration = "manual";
    }

    const mobileMq = window.matchMedia?.(MOBILE_MEDIA_QUERY);
    const onBreakpointChange = () => {
      const ui = useUiStore.getState();
      ui.setMobileDrawerOpen(false);
      ui.setComposerActionsOpen(false);
      closeModelPicker();
      syncTranscriptScroll();
      requestAnimationFrame(revealWorktreeQuestion);
    };
    mobileMq?.addEventListener?.("change", onBreakpointChange);

    window.addEventListener("scroll", updateMobileHeaderTitle, {
      passive: true,
    });
    window.addEventListener("resize", updateMobileHeaderTitle);
    updateMobileHeaderTitle();

    let dockResizeObserver: ResizeObserver | null = null;
    const dock = document.getElementById("composer-dock");
    const shell = document.getElementById("app-shell");
    if (typeof window.ResizeObserver === "function" && dock && shell) {
      dockResizeObserver = new window.ResizeObserver(() => {
        const ui = useUiStore.getState();
        // The fixed mobile dock is padded into the page; desktop docks are in flow.
        if (ui.subpageOpen || !isMobileViewport()) return;
        const height = Math.ceil(dock.getBoundingClientRect().height);
        shell.style.setProperty("--composer-dock-height", `${height}px`);
        // Safari scrolls a newly focused composer into view; following now would fight it.
        const input = document.getElementById("m-input");
        if (ui.mobileKeyboardOpen || document.activeElement !== input) {
          syncTranscriptScroll();
        }
      });
      dockResizeObserver.observe(dock, { box: "border-box" });
    }

    const viewport = window.visualViewport;
    let frame = 0;
    let keyboardHeight = 0;
    let cleanupViewport: (() => void) | null = null;

    if (viewport && shell) {
      const input = document.getElementById("m-input");
      const positionComposer = (mobile: boolean) => {
        if (mobile && useComposerStore.getState().composingDraft) return;
        const minHeight = parseFloat(
          window.getComputedStyle(document.documentElement).minHeight,
        );
        const height =
          mobile &&
          viewport.scale === 1 &&
          document.activeElement === input &&
          Number.isFinite(minHeight) &&
          Math.round(viewport.height) < Math.round(minHeight)
            ? Math.round(viewport.height)
            : 0;
        // Ignore Safari's scroll-time panning when the keyboard size is unchanged.
        if (height === keyboardHeight) return;

        const wasOpen = useUiStore.getState().mobileKeyboardOpen;
        const open = height > 0;
        keyboardHeight = height;
        useUiStore.getState().setMobileKeyboardOpen(open);
        if (open) {
          shell.style.setProperty("--composer-keyboard-height", `${height}px`);
        } else {
          shell.style.removeProperty("--composer-keyboard-height");
        }
        shell.classList.toggle("keyboard-open", open);
        // The page keeps scrolling under the keyboard; settle the deferred follow.
        if (open !== wasOpen) syncTranscriptScroll();
      };

      const positionShell = () => {
        frame = 0;
        const mobile = isMobileViewport();
        positionComposer(mobile);
        if (mobile) {
          updateMobileHeaderTitle();
          return;
        }
        if (viewport.scale === 1) {
          shell.style.setProperty(
            "--visual-viewport-top",
            `${viewport.offsetTop}px`,
          );
          shell.style.setProperty(
            "--visual-viewport-height",
            `${viewport.height}px`,
          );
        } else {
          shell.style.removeProperty("--visual-viewport-top");
          shell.style.removeProperty("--visual-viewport-height");
        }
      };

      const schedulePosition = () => {
        if (!frame) frame = requestAnimationFrame(positionShell);
      };
      const onWindowScrollDesktop = () => {
        if (!isMobileViewport()) schedulePosition();
      };

      input?.addEventListener("focus", schedulePosition);
      input?.addEventListener("blur", schedulePosition);
      input?.addEventListener("compositionend", schedulePosition);
      viewport.addEventListener("resize", schedulePosition);
      viewport.addEventListener("scroll", schedulePosition);
      window.addEventListener("resize", schedulePosition);
      window.addEventListener("scroll", onWindowScrollDesktop, {
        passive: true,
      });
      positionShell();

      cleanupViewport = () => {
        if (frame) cancelAnimationFrame(frame);
        input?.removeEventListener("focus", schedulePosition);
        input?.removeEventListener("blur", schedulePosition);
        input?.removeEventListener("compositionend", schedulePosition);
        viewport.removeEventListener("resize", schedulePosition);
        viewport.removeEventListener("scroll", schedulePosition);
        window.removeEventListener("resize", schedulePosition);
        window.removeEventListener("scroll", onWindowScrollDesktop);
      };
    }

    return () => {
      mobileMq?.removeEventListener?.("change", onBreakpointChange);
      window.removeEventListener("scroll", updateMobileHeaderTitle);
      window.removeEventListener("resize", updateMobileHeaderTitle);
      dockResizeObserver?.disconnect();
      cleanupViewport?.();
    };
  }, []);
}
