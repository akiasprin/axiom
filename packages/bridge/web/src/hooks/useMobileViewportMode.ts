import { useSyncExternalStore } from "react";
import { isMobileViewport, MOBILE_MEDIA_QUERY } from "../lib/format.ts";

function subscribeViewportMode(onChange: () => void): () => void {
  const mq = window.matchMedia?.(MOBILE_MEDIA_QUERY);
  mq?.addEventListener?.("change", onChange);
  // Safari can report a breakpoint change late, so a resize re-reads it too.
  window.addEventListener("resize", onChange);
  return () => {
    mq?.removeEventListener?.("change", onChange);
    window.removeEventListener("resize", onChange);
  };
}

/** Re-renders when the layout crosses the phone breakpoint. */
export function useMobileViewportMode(): boolean {
  return useSyncExternalStore(
    subscribeViewportMode,
    isMobileViewport,
    () => false,
  );
}
