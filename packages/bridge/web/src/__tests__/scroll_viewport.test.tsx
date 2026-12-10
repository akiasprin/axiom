import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectSession, setSubpageOpen } from "../api/sync.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import { useUiStore } from "../store/uiStore.ts";
import {
  type BootHandle,
  bootApp,
  jsonResponse,
  makeSnapshot,
} from "./harness.tsx";

function installScrollMetrics(
  element: HTMLElement,
  initial: { scrollHeight: number; clientHeight: number },
) {
  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;
  let top = 0;

  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
    set: (v: number) => {
      scrollHeight = v;
    },
  });
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
    set: (v: number) => {
      clientHeight = v;
    },
  });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = Math.max(0, Math.min(v, scrollHeight - clientHeight));
    },
  });

  return {
    setScrollHeight: (v: number) => {
      scrollHeight = v;
    },
  };
}

describe("Scroll anchoring and mobile visualViewport keyboard", () => {
  let handle: BootHandle | null = null;
  const origInnerHeight = Object.getOwnPropertyDescriptor(
    window,
    "innerHeight",
  );

  afterEach(() => {
    handle?.teardown();
    handle = null;
    if (origInnerHeight) {
      Object.defineProperty(window, "innerHeight", origInnerHeight);
    }
    vi.restoreAllMocks();
  });

  it("follows the newest message until the reader scrolls back and keeps their place when the scroller changes", async () => {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      writable: true,
      value: 150,
    });
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 1,
      entries: Array.from({ length: 6 }, (_, index) => ({
        id: `m${index}`,
        kind: "user" as const,
        origin: "desktop" as const,
        ts: "2026-01-01T00:00:00.000Z",
        text: `Message ${index}`,
      })),
    });

    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 1024,
      fetch: async () => jsonResponse(snap),
    });

    const stream = document.getElementById("m-stream")!;
    const docEl = document.documentElement;
    const streamMetrics = installScrollMetrics(stream, {
      scrollHeight: 1000,
      clientHeight: 400,
    });
    const docMetrics = installScrollMetrics(docEl, {
      scrollHeight: 500,
      clientHeight: 150,
    });
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});

    await act(async () => {
      await selectSession("session");
    });

    const scrollStream = (top: number) => {
      stream.scrollTop = top;
      fireEvent.scroll(stream);
    };
    const setWidth = (width: number) => {
      handle!.setInnerWidth(width);
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
    };

    // A conversation opens at its newest message and follows growth after it.
    expect(stream.scrollTop).toBe(600);
    streamMetrics.setScrollHeight(1200);
    handle.resize();
    expect(stream.scrollTop).toBe(800);

    // Scrolling toward older messages stops following; returning to the end resumes it.
    scrollStream(300);
    streamMetrics.setScrollHeight(1300);
    handle.resize();
    expect(stream.scrollTop).toBe(300);
    scrollStream(900);
    streamMetrics.setScrollHeight(1400);
    handle.resize();
    expect(stream.scrollTop).toBe(1000);

    // A pinned view crossing the breakpoint opens the page scroller at its end.
    docMetrics.setScrollHeight(2400);
    setWidth(390);
    expect(docEl.scrollTop).toBe(2250);
    setWidth(1024);
    docEl.scrollTop = 0;
    expect(stream.scrollTop).toBe(1000);

    // An unpinned reader keeps the first visible message at the same offset.
    const wide = () => window.innerWidth > 920;
    const header = document.querySelector(".m-header")!;
    vi.spyOn(header, "getBoundingClientRect").mockImplementation(
      () => ({ top: 8, bottom: 60, height: 52 }) as DOMRect,
    );
    vi.spyOn(stream, "getBoundingClientRect").mockImplementation(
      () => ({ top: 50, bottom: 450, height: 400 }) as DOMRect,
    );
    Array.from(stream.children).forEach((node, index) => {
      vi.spyOn(node, "getBoundingClientRect").mockImplementation(() => {
        const top = wide()
          ? 50 + index * 200 - stream.scrollTop
          : 100 + index * 300 - docEl.scrollTop;
        return { top, bottom: top + 150, height: 150 } as DOMRect;
      });
    });

    scrollStream(300);
    setWidth(390);
    // Message 1 sat 100px above the column top; it now sits 100px above the header.
    expect(docEl.scrollTop).toBe(440);
    docMetrics.setScrollHeight(2600);
    handle.resize();
    expect(docEl.scrollTop).toBe(440);

    // The mobile subpage borrows the page scroller and hands the place back.
    act(() => setSubpageOpen(true));
    expect(docEl.scrollTop).toBe(0);
    handle.resize();
    expect(docEl.scrollTop).toBe(0);
    act(() => setSubpageOpen(false));
    expect(docEl.scrollTop).toBe(440);

    // Another conversation opens at its newest message again.
    act(() => {
      useTranscriptStore.getState().loadSnapshot({
        ...snap,
        sessionId: "other",
      });
    });
    expect(docEl.scrollTop).toBe(2450);
  });

  it("keeps the newest message in view while the mobile on-screen keyboard opens and closes", async () => {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      writable: true,
      value: 150,
    });
    const viewport = Object.assign(new EventTarget(), {
      scale: 1,
      height: 800,
      offsetTop: 0,
    });
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      if (el === document.documentElement) {
        return { minHeight: "659px" } as CSSStyleDeclaration;
      }
      return origGetComputedStyle(el);
    });
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});

    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 1,
      entries: [
        {
          id: "m",
          kind: "user",
          origin: "mobile",
          ts: "2026-01-01T00:00:00.000Z",
          text: "Message",
        },
      ],
    });

    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 390,
      manualRaf: true,
      visualViewport: viewport,
      fetch: async () => jsonResponse(snap),
    });

    const docEl = document.documentElement;
    const docMetrics = installScrollMetrics(docEl, {
      scrollHeight: 3000,
      clientHeight: 150,
    });

    await act(async () => {
      await selectSession("session");
    });
    expect(docEl.scrollTop).toBe(2850);

    const input = document.getElementById("m-input") as HTMLTextAreaElement;
    act(() => {
      input.focus();
      viewport.height = 380;
      viewport.dispatchEvent(new Event("resize"));
    });
    handle.nextFrame();
    expect(useUiStore.getState().mobileKeyboardOpen).toBe(true);
    expect(docEl.scrollTop).toBe(2850);

    docMetrics.setScrollHeight(3400);
    handle.resize();
    expect(docEl.scrollTop).toBe(3250);

    act(() => {
      input.blur();
      viewport.height = 800;
      viewport.dispatchEvent(new Event("resize"));
    });
    handle.nextFrame();
    expect(useUiStore.getState().mobileKeyboardOpen).toBe(false);
    expect(docEl.scrollTop).toBe(3250);
  });
});
