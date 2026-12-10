import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BridgeEntry } from "../../../src/protocol_types.ts";
import { showSessionSnapshot } from "../api/sync.ts";
import { useBridgeStore } from "../store/bridgeStore.ts";
import { useUiStore } from "../store/uiStore.ts";
import {
  type BootHandle,
  bootApp,
  makeSessionSummary,
  makeSnapshot,
} from "./harness.tsx";

const COLLAPSED_KEY = "axiom_bridge_collapsed_workspaces";

// Directory order interleaves workspaces on purpose.
const directory = [
  makeSessionSummary({
    id: "b",
    title: "Build",
    workspace: "axiom",
    running: true,
    branch: "feat/drawer",
  }),
  makeSessionSummary({ id: "c", title: "Cleanup", workspace: "ops" }),
  makeSessionSummary({
    id: "a",
    title: "Approve",
    workspace: "axiom",
    pendingCount: 1,
  }),
  makeSessionSummary({
    id: "d",
    title: "Docs",
    workspace: "docs",
    live: false,
  }),
  makeSessionSummary({ id: "e", title: "Edit", workspace: "axiom" }),
];

const rowNames = () =>
  Array.from(
    document.querySelectorAll("#session-list .session-item .s-name"),
    (n) => n.textContent,
  );
const workspaces = () =>
  Array.from(
    document.querySelectorAll("#session-list .ws-head"),
    (h) =>
      `${h.querySelector(".ws-name")?.textContent}:${h.querySelector(".ws-count")?.textContent}`,
  );
const row = (name: string) =>
  Array.from(
    document.querySelectorAll<HTMLElement>("#session-list .session-item"),
  ).find((el) => el.querySelector(".s-name")?.textContent === name);

describe("Session sidebar and drawer", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
    localStorage.removeItem(COLLAPSED_KEY);
  });

  function boot(width: number) {
    handle = bootApp({ autoBootstrap: false, innerWidth: width });
    act(() => {
      useBridgeStore.setState({ sessions: directory, search: "" });
    });
  }

  it.each([390, 1280])(
    "groups sessions by workspace in directory order at %ipx",
    (width) => {
      boot(width);
      expect(workspaces()).toEqual(["axiom:3", "ops:1", "docs:1"]);
      expect(rowNames()).toEqual([
        "Build",
        "Approve",
        "Edit",
        "Cleanup",
        "Docs",
      ]);
    },
  );

  it("marks status with the dot and shows a branch instead of the time", () => {
    boot(1280);
    expect(
      ["Approve", "Build", "Cleanup", "Docs"].map((n) => row(n)?.dataset.state),
    ).toEqual(["attention", "running", "live", "idle"]);
    expect(row("Build")?.querySelector(".s-branch-name")?.textContent).toBe(
      "feat/drawer",
    );
    expect(row("Build")?.querySelector(".s-time")).toBeNull();
    expect(row("Edit")?.querySelector(".s-time")).toBeTruthy();
    // The status word stays available to screen readers.
    expect(row("Build")?.querySelector(".s-badge")?.textContent).toBe(
      "Running",
    );
  });

  it("folds a workspace, remembers it, and still shows search matches", () => {
    boot(1280);
    const head = () =>
      document.querySelector<HTMLButtonElement>("#session-list .ws-head")!;
    fireEvent.click(head());
    expect(head().getAttribute("aria-expanded")).toBe("false");
    expect(rowNames()).toEqual(["Cleanup", "Docs"]);
    expect(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]")).toEqual([
      "axiom",
    ]);

    fireEvent.change(document.getElementById("session-search")!, {
      target: { value: "Edit" },
    });
    expect(rowNames()).toEqual(["Edit"]);

    fireEvent.change(document.getElementById("session-search")!, {
      target: { value: "" },
    });
    expect(rowNames()).toEqual(["Cleanup", "Docs"]);
    fireEvent.click(head());
    expect(rowNames()).toHaveLength(5);
    expect(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]")).toEqual([]);
  });

  it("keeps folded workspace headers instead of claiming no sessions match", () => {
    boot(1280);
    for (const head of Array.from(
      document.querySelectorAll<HTMLButtonElement>("#session-list .ws-head"),
    )) {
      fireEvent.click(head);
    }
    expect(rowNames()).toEqual([]);
    expect(workspaces()).toEqual(["axiom:3", "ops:1", "docs:1"]);
    expect(document.querySelector("#session-list .empty-state")).toBeNull();

    // A reload keeps the fold, and the folded headers still render.
    handle?.teardown();
    boot(390);
    expect(rowNames()).toEqual([]);
    expect(workspaces()).toEqual(["axiom:3", "ops:1", "docs:1"]);
    fireEvent.click(
      document.querySelector<HTMLButtonElement>("#session-list .ws-head")!,
    );
    expect(rowNames()).toEqual(["Build", "Approve", "Edit"]);
  });

  it("explains why the list is empty", () => {
    handle = bootApp({ autoBootstrap: false, innerWidth: 1280 });
    const message = () =>
      document.querySelector("#session-list .empty-state")?.textContent;
    act(() => {
      useBridgeStore.setState({ sessions: [], sessionsLoaded: false });
    });
    expect(message()).toBe("Loading sessions…");
    act(() => {
      useBridgeStore.getState().setSessions([]);
    });
    expect(message()).toBe("No sessions yet");

    act(() => {
      useBridgeStore
        .getState()
        .setSessions([makeSessionSummary({ id: "idle", title: "Idle" })]);
      useBridgeStore.getState().setFilter("running");
    });
    expect(message()).toBe("No running sessions");
    act(() => useBridgeStore.getState().setFilter("attention"));
    expect(message()).toBe("Nothing needs your attention");
    act(() => {
      useBridgeStore.getState().setFilter("all");
      useBridgeStore.getState().setSearch("zzz");
    });
    expect(message()).toBe("No matching sessions");
    act(() => useBridgeStore.getState().setSearch(""));
  });

  it("pushes the page aside while open and settles after closing", async () => {
    boot(390);
    const root = document.documentElement;
    const scrim = document.getElementById("drawer-scrim")!;
    expect(scrim.hidden).toBe(true);
    expect(root.dataset.drawer).toBeUndefined();

    fireEvent.click(document.getElementById("btn-open-drawer")!);
    expect(document.getElementById("sidebar")?.classList.contains("open")).toBe(
      true,
    );
    expect(root.dataset.drawer).toBe("");
    expect(root.dataset.drawerOpen).toBe("");
    expect(root.style.getPropertyValue("--drawer-p")).toBe("1");
    expect(scrim.hidden).toBe(false);
    expect(useUiStore.getState().mobileDrawerActive).toBe(true);
    expect(
      document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute("content"),
    ).toBe("#252527");

    fireEvent.click(scrim);
    expect(document.getElementById("sidebar")?.classList.contains("open")).toBe(
      false,
    );
    // Closing drops data-drawer-open and theme-color immediately so Safari's
    // root backdrop transitions alongside the card instead of flashing after settle.
    expect(root.dataset.drawer).toBe("");
    expect(root.dataset.drawerOpen).toBeUndefined();
    expect(root.style.getPropertyValue("--drawer-p")).toBe("0");
    expect(
      document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute("content"),
    ).toBe("#19191b");
    // Reduced motion in tests: the closing card settles on the next task.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(root.dataset.drawer).toBeUndefined();
    expect(root.dataset.drawerOpen).toBeUndefined();
    expect(root.style.getPropertyValue("--drawer-p")).toBe("");
    expect(root.style.getPropertyValue("--drawer-max-bleed-bottom")).toBe("");
    expect(scrim.hidden).toBe(true);
    expect(useUiStore.getState().mobileDrawerActive).toBe(false);
    expect(
      document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute("content"),
    ).toBe("#19191b");
  });

  it("keeps the frozen session rendered while closing after switching to another session", async () => {
    boot(390);
    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: "sess_alpha",
          ownerId: "owner",
          entries: [
            {
              id: "alpha_1",
              kind: "agent",
              origin: "mobile",
              ts: "2026-01-01T00:00:00.000Z",
              text: "Alpha transcript line",
            } as BridgeEntry,
          ],
        }),
      );
    });
    expect(document.getElementById("m-stream")?.textContent).toContain(
      "Alpha transcript line",
    );

    fireEvent.click(document.getElementById("btn-open-drawer")!);
    // Switching to another session replaces entriesById before the closing
    // animation settles; the card must keep showing Alpha instead of blanking.
    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: "sess_beta",
          ownerId: "owner",
          entries: [
            {
              id: "beta_1",
              kind: "agent",
              origin: "mobile",
              ts: "2026-01-01T00:02:00.000Z",
              text: "Beta transcript line",
            } as BridgeEntry,
          ],
        }),
      );
    });
    expect(document.getElementById("m-stream")?.textContent).toContain(
      "Alpha transcript line",
    );
    expect(document.getElementById("m-stream")?.textContent).not.toContain(
      "Beta transcript line",
    );

    fireEvent.click(document.getElementById("drawer-scrim")!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.getElementById("m-stream")?.textContent).toContain(
      "Beta transcript line",
    );
  });

  it("blocks background wheel scrolling outside the session list while open", async () => {
    boot(390);
    fireEvent.click(document.getElementById("btn-open-drawer")!);

    const scrim = document.getElementById("drawer-scrim")!;
    const blockedWheel = new WheelEvent("wheel", {
      deltaY: 120,
      bubbles: true,
      cancelable: true,
    });
    scrim.dispatchEvent(blockedWheel);
    expect(blockedWheel.defaultPrevented).toBe(true);

    fireEvent.click(scrim);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const freeWheel = new WheelEvent("wheel", {
      deltaY: 120,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(freeWheel);
    expect(freeWheel.defaultPrevented).toBe(false);
  });

  it("freezes virtualized content until the drawer closes, then catches up", async () => {
    const entries: BridgeEntry[] = Array.from({ length: 60 }, (_, i) => ({
      id: `e_${i}`,
      kind: "agent",
      origin: "mobile",
      ts: "2026-01-01T00:00:00.000Z",
      text: `Message ${i}`,
    })) as BridgeEntry[];
    boot(390);
    act(() => {
      showSessionSnapshot(
        makeSnapshot({ sessionId: "sess_mobile", ownerId: "owner", entries }),
      );
    });
    handle!.resize();
    fireEvent.click(document.getElementById("btn-open-drawer")!);

    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: "sess_mobile",
          ownerId: "owner",
          entries: [
            ...entries,
            {
              id: "e_new",
              kind: "agent",
              origin: "mobile",
              ts: "2026-01-01T00:01:00.000Z",
              text: "Newest live message",
            } as BridgeEntry,
          ],
        }),
      );
    });
    expect(document.getElementById("m-stream")?.textContent).not.toContain(
      "Newest live message",
    );

    fireEvent.click(document.getElementById("drawer-scrim")!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.getElementById("m-stream")?.textContent).toContain(
      "Newest live message",
    );
  });

  it("leaves the desktop page alone when the drawer flag is set", () => {
    boot(1280);
    fireEvent.click(document.getElementById("btn-open-drawer")!);
    expect(document.documentElement.dataset.drawer).toBeUndefined();
  });

  it("resizes the desktop sidebar via pointer drag, keyboard, and double-click with localStorage persistence", () => {
    const pointerEvent = (
      type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
      init: {
        clientX: number;
        pointerId?: number;
        pointerType?: string;
        button?: number;
      },
    ): Event => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: init.clientX,
        button: init.button ?? 0,
      });
      Object.defineProperties(event, {
        pointerId: { value: init.pointerId ?? 1 },
        pointerType: { value: init.pointerType ?? "mouse" },
      });
      return event;
    };

    boot(1280);
    const shell = document.getElementById("app-shell")!;
    const resizer = document.getElementById("sidebar-resize-handle")!;
    expect(shell.style.getPropertyValue("--sb-custom-w")).toBe("268px");
    expect(resizer.getAttribute("aria-valuenow")).toBe("268");

    // Drag right by +92px -> 360px
    fireEvent(
      resizer,
      pointerEvent("pointerdown", {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientX: 268,
      }),
    );
    expect(document.documentElement.dataset.sidebarResize).toBe("true");
    fireEvent(
      window,
      pointerEvent("pointermove", { pointerId: 1, clientX: 360 }),
    );
    expect(shell.style.getPropertyValue("--sb-custom-w")).toBe("360px");
    expect(resizer.getAttribute("aria-valuenow")).toBe("360");

    fireEvent(
      window,
      pointerEvent("pointerup", { pointerId: 1, clientX: 360 }),
    );
    expect(document.documentElement.dataset.sidebarResize).toBeUndefined();
    expect(useUiStore.getState().sidebarWidth).toBe(360);
    expect(localStorage.getItem("axiom_bridge_sidebar_width")).toBe("360");

    // Restores persisted width on re-initialization
    act(() => {
      useUiStore.setState({ sidebarWidth: 268 });
      useUiStore.getState().initPreferences();
    });
    expect(useUiStore.getState().sidebarWidth).toBe(360);
    expect(shell.style.getPropertyValue("--sb-custom-w")).toBe("360px");

    // Clamps to min/max via keyboard shortcuts and resets on double-click
    fireEvent.keyDown(resizer, { key: "ArrowRight", shiftKey: true });
    expect(useUiStore.getState().sidebarWidth).toBe(400);
    fireEvent.keyDown(resizer, { key: "Home" });
    expect(useUiStore.getState().sidebarWidth).toBe(200);
    fireEvent.keyDown(resizer, { key: "End" });
    expect(useUiStore.getState().sidebarWidth).toBe(480);

    fireEvent.doubleClick(resizer);
    expect(useUiStore.getState().sidebarWidth).toBe(268);
    expect(shell.style.getPropertyValue("--sb-custom-w")).toBe("268px");
    expect(localStorage.getItem("axiom_bridge_sidebar_width")).toBe("268");
  });
});
