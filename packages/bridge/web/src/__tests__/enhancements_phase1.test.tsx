import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectSession, setSessionDirectory } from "../api/sync.ts";
import { ErrorBoundary } from "../components/common/ErrorBoundary.tsx";
import {
  COMPOSER_STORAGE_KEY,
  useComposerStore,
} from "../store/composerStore.ts";
import { useUiStore } from "../store/uiStore.ts";
import {
  type BootHandle,
  bootApp,
  jsonResponse,
  makeSessionSummary,
  makeSnapshot,
  MockEventSource,
} from "./harness.tsx";

describe("Phase 1 enhancements: ErrorBoundary, persistence, scroll pill, background alerts", () => {
  let handle: BootHandle | null = null;
  const origTitle = document.title;

  afterEach(() => {
    handle?.teardown();
    handle = null;
    document.title = origTitle;
    vi.restoreAllMocks();
  });

  it("isolates render errors with raw content fallback and recovers on Retry", () => {
    let shouldThrow = true;
    function FlakyChild() {
      if (shouldThrow) throw new Error("KaTeX parse boom");
      return <div>Recovered ok</div>;
    }

    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
    const view = render(
      <ErrorBoundary label="message" rawText="raw **markdown**">
        <FlakyChild />
      </ErrorBoundary>,
    );
    expect(view.getByRole("alert").textContent).toContain(
      "Couldn't render message",
    );
    expect(view.getByRole("alert").textContent).toContain("KaTeX parse boom");
    expect(view.getByText("raw **markdown**")).toBeTruthy();

    shouldThrow = false;
    fireEvent.click(view.getByRole("button", { name: "Retry" }));
    expect(view.getByText("Recovered ok")).toBeTruthy();
    consoleErr.mockRestore();
  });

  it("persists composer drafts and sidebarCollapsed preference to localStorage", () => {
    handle = bootApp({ autoBootstrap: false });
    act(() => {
      useComposerStore
        .getState()
        .setDraft("sess-persist", "Saved across reload");
      useUiStore.getState().setSidebarCollapsed(true);
    });

    const raw = localStorage.getItem(COMPOSER_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as {
      state: { drafts: Record<string, string> };
    };
    expect(parsed.state.drafts["sess-persist"]).toBe("Saved across reload");
    expect(localStorage.getItem("axiom_bridge_sidebar_collapsed")).toBe("1");

    // Rehydrate preferences cleanly
    act(() => {
      useUiStore.getState().initPreferences();
    });
    expect(useUiStore.getState().sidebarCollapsed).toBe(true);
  });

  it("shows scroll-to-bottom button when scrolled up, marks unread on live arrival, and pins on click", async () => {
    const snap = makeSnapshot({
      sessionId: "sess-scroll",
      ownerId: "owner",
      seq: 1,
      entries: [
        {
          id: "e1",
          kind: "user",
          origin: "desktop",
          ts: "2026-01-01T00:00:00Z",
          text: "First",
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async () => jsonResponse(snap),
    });

    const stream = document.getElementById("m-stream")!;
    Object.defineProperty(stream, "scrollHeight", {
      configurable: true,
      value: 1000,
    });
    Object.defineProperty(stream, "clientHeight", {
      configurable: true,
      value: 300,
    });

    await act(async () => {
      await selectSession("sess-scroll");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    // Pinned at bottom -> no button
    expect(document.getElementById("btn-scroll-bottom")).toBeNull();

    // User scrolls upward -> unpinned -> button appears
    stream.scrollTop = 100;
    fireEvent.scroll(stream);
    const btn = document.getElementById("btn-scroll-bottom")!;
    expect(btn).toBeTruthy();
    expect(btn.textContent).toBe("Latest ↓");

    // Live entry arrives while unpinned -> shows "New messages ↓"
    source.emit("sync", {
      ownerId: "owner",
      seq: 2,
      type: "entry",
      entry: {
        id: "e2",
        kind: "agent",
        ts: "2026-01-01T00:00:01Z",
        text: "New response",
      },
    });
    expect(document.getElementById("btn-scroll-bottom")?.textContent).toBe(
      "New messages ↓",
    );

    // Click jumps to end and hides button
    fireEvent.click(document.getElementById("btn-scroll-bottom")!);
    expect(document.getElementById("btn-scroll-bottom")).toBeNull();
    expect(stream.scrollTop).toBe(1000);
  });

  it("updates document.title for attention counts and dispatches Notification in hidden secure context", async () => {
    const notified: Array<{ title: string; options?: NotificationOptions }> =
      [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn(async () => "granted" as const);
      onclick: (() => void) | null = null;
      constructor(title: string, options?: NotificationOptions) {
        notified.push({ title, options });
      }
      close() {}
    }

    const origSecure = Object.getOwnPropertyDescriptor(
      window,
      "isSecureContext",
    );
    const origVis = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    });
    vi.stubGlobal("Notification", FakeNotification);

    const snap = makeSnapshot({
      sessionId: "sess-alert",
      title: "Build PR",
      ownerId: "owner",
      seq: 1,
      running: true,
    });
    handle = bootApp({
      autoBootstrap: false,
      preferences: { axiom_bridge_notifications: "1" },
      fetch: async () => jsonResponse(snap),
    });

    await act(async () => {
      await selectSession("sess-alert");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", {
      sessions: [
        makeSessionSummary({
          id: "sess-alert",
          ownerId: "owner",
          title: "Build PR",
          pendingCount: 2,
        }),
      ],
    });
    expect(document.title).toBe("(1) Attention · Axiom Bridge");

    // Clear attention count and simulate tab hidden when run finishes
    act(() => {
      setSessionDirectory([
        makeSessionSummary({
          id: "sess-alert",
          ownerId: "owner",
          title: "Build PR",
          pendingCount: 0,
        }),
      ]);
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });

    source.emit("sync", {
      ownerId: "owner",
      seq: 2,
      type: "run",
      running: false,
    });

    expect(document.title).toBe("Done · Axiom Bridge");
    expect(notified.length).toBe(1);
    expect(notified[0]?.title).toBe("Run finished · Build PR");

    // Returning to foreground clears title back to default
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(document.title).toBe("Axiom Bridge");

    if (origSecure) {
      Object.defineProperty(window, "isSecureContext", origSecure);
    }
    if (origVis) {
      Object.defineProperty(document, "visibilityState", origVis);
    } else {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
  });
});
