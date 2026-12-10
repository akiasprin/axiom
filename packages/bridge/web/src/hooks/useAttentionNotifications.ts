import { useEffect, useMemo, useRef } from "react";
import { selectSession } from "../api/sync.ts";
import { useBridgeStore } from "../store/bridgeStore.ts";
import { useUiStore } from "../store/uiStore.ts";

const DEFAULT_TITLE = "Axiom Bridge";

export function useAttentionNotifications(): void {
  const sessions = useBridgeStore((s) => s.sessions);
  const notificationsEnabled = useUiStore((s) => s.notificationsEnabled);
  const backgroundAlert = useUiStore((s) => s.backgroundAlert);
  const clearBackgroundAlert = useUiStore((s) => s.clearBackgroundAlert);

  const lastNotifiedAlertIdRef = useRef(0);

  const attentionCount = useMemo(
    () =>
      sessions.filter(
        (s) =>
          s.pendingCount > 0 || s.docket?.presentation?.status === "paused",
      ).length,
    [sessions],
  );

  // Clear one-shot completion alerts when the tab returns to foreground.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        clearBackgroundAlert();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [clearBackgroundAlert]);

  // Keep document.title informative on both localhost and plain HTTP LAN origins.
  useEffect(() => {
    if (attentionCount > 0) {
      document.title = `(${attentionCount}) Attention · ${DEFAULT_TITLE}`;
      return;
    }
    if (backgroundAlert && document.visibilityState === "hidden") {
      const prefix =
        backgroundAlert.kind === "failed"
          ? "Run failed"
          : backgroundAlert.kind === "approval"
            ? "Approval needed"
            : backgroundAlert.kind === "question"
              ? "Question"
              : "Done";
      document.title = `${prefix} · ${DEFAULT_TITLE}`;
      return;
    }
    document.title = DEFAULT_TITLE;
  }, [attentionCount, backgroundAlert]);

  // Progressively fire native Notification when running in a secure context and permitted.
  useEffect(() => {
    if (
      !backgroundAlert ||
      backgroundAlert.id === lastNotifiedAlertIdRef.current
    ) {
      return;
    }
    lastNotifiedAlertIdRef.current = backgroundAlert.id;

    if (
      !notificationsEnabled ||
      document.visibilityState !== "hidden" ||
      !window.isSecureContext ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    ) {
      return;
    }

    try {
      const notification = new Notification(backgroundAlert.title, {
        body: backgroundAlert.body,
        tag: `axiom-bridge-${backgroundAlert.sessionId}-${backgroundAlert.kind}`,
      });
      notification.onclick = () => {
        window.focus();
        void selectSession(backgroundAlert.sessionId, "push");
        notification.close();
      };
    } catch {
      // Ignore notification construction errors on restricted mobile browsers.
    }
  }, [backgroundAlert, notificationsEnabled]);
}

export async function toggleBackgroundAlerts(): Promise<void> {
  const ui = useUiStore.getState();
  if (ui.notificationsEnabled) {
    ui.setNotificationsEnabled(false);
    ui.showToast("Background alerts off");
    return;
  }

  if (
    window.isSecureContext &&
    typeof Notification !== "undefined" &&
    Notification.permission === "default"
  ) {
    try {
      const permission = await Notification.requestPermission();
      if (permission === "denied") {
        ui.setNotificationsEnabled(true);
        ui.showToast("Tab title alerts on (browser notifications blocked)");
        return;
      }
    } catch {
      // Fall back to tab title alerts.
    }
  }
  ui.setNotificationsEnabled(true);
  ui.showToast(
    window.isSecureContext &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
      ? "Background notifications enabled"
      : "Tab title alerts enabled",
  );
}
