import { act, fireEvent, render } from "@testing-library/react";
import { type ReactElement, Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeEntry } from "../../../src/protocol_types.ts";
import { setSubpageOpen, showSessionSnapshot } from "../api/sync.ts";
import { VIRTUALIZE_THRESHOLD } from "../components/transcript/TranscriptStream.tsx";
import { pageScroller } from "../lib/format.ts";
import { createSplitComponent } from "../lib/lazy_component.tsx";
import { useBridgeStore } from "../store/bridgeStore.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import Prism, { ensurePrismLanguage } from "../lib/prism.ts";
import {
  type BootHandle,
  bootApp,
  jsonResponse,
  makeSnapshot,
} from "./harness.tsx";

describe("Phase 3 enhancements: lazy Prism grammars, split chunks, and adaptive virtual scroll", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
    vi.restoreAllMocks();
  });

  it("suspends and resolves lazy split components on first mount, then renders synchronously", async () => {
    let resolveChunk!: (mod: { default: () => ReactElement }) => void;
    const split = createSplitComponent(
      () =>
        new Promise<{ default: () => ReactElement }>((resolve) => {
          resolveChunk = resolve;
        }),
      { register: false },
    );
    const LazyWidget = split.Component;

    const view = render(
      <Suspense fallback={<div data-testid="fallback">Loading chunk…</div>}>
        <LazyWidget />
      </Suspense>,
    );
    expect(view.getByTestId("fallback")).toBeTruthy();

    await act(async () => {
      resolveChunk({
        default: () => <div data-testid="loaded">Loaded chunk</div>,
      });
      await Promise.resolve();
    });
    expect(view.getByTestId("loaded")).toBeTruthy();
  });

  it("loads specialized Prism grammars lazily on demand and upgrades Worktree diff highlighting", async () => {
    // Rust is not in the eager core set until loaded on demand.
    expect(Prism.languages.typescript).toBeTruthy();
    expect(Prism.languages.rust).toBeUndefined();

    const patchRs =
      "diff --git a/src/main.rs b/src/main.rs\n" +
      "--- a/src/main.rs\n" +
      "+++ b/src/main.rs\n" +
      "@@ -1,1 +1,1 @@\n" +
      "-fn old_fn() {}\n" +
      "+pub fn main() {}\n";

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url) => {
        if (url.endsWith("/worktree/changes")) {
          return jsonResponse({
            sessionId: "sess-rs",
            snapshot: "a1b2",
            files: [
              { path: "src/main.rs", kind: "modified", added: 1, removed: 1 },
            ],
          });
        }
        return jsonResponse({
          sessionId: "sess-rs",
          snapshot: "a1b2",
          index: 0,
          patch: patchRs,
        });
      },
    });

    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: "sess-rs",
          ownerId: "owner",
          docket: { title: "Worktree", stage: "Work", status: "Active" },
        }),
      );
      setSubpageOpen(true, true);
    });
    await handle.flush();
    await act(async () => {
      await ensurePrismLanguage("rust");
    });

    const card = document.getElementById("bento-diff-card")!;
    expect(Prism.languages.rust).toBeTruthy();
    expect(
      card.querySelector(".diff-line.add .source-token-keyword")?.textContent,
    ).toBe("pub");
  });

  it("activates adaptive virtual scrolling only above threshold with measured viewport height", async () => {
    const entries: BridgeEntry[] = [];
    for (let i = 0; i < VIRTUALIZE_THRESHOLD + 30; i++) {
      entries.push({
        id: `e_${i}`,
        kind: i % 2 === 0 ? "user" : "agent",
        origin: "desktop",
        ts: "2026-01-01T00:00:00.000Z",
        text: `Message number ${i}`,
      } as BridgeEntry);
    }

    handle = bootApp({ autoBootstrap: false, innerWidth: 1280 });
    const scrollEl = document.getElementById("m-stream")!;
    Object.defineProperty(scrollEl, "clientHeight", {
      configurable: true,
      value: 600,
    });
    vi.spyOn(scrollEl, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 600,
      height: 600,
      width: 800,
      left: 0,
      right: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    // Small session (<= threshold) renders directly without virtualization
    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: "sess-small",
          ownerId: "owner",
          entries: entries.slice(0, 10),
        }),
      );
    });
    handle.resize();
    expect(document.querySelector('[data-virtualized="true"]')).toBeNull();
    expect(document.querySelectorAll("#m-stream [data-entry-id]").length).toBe(
      10,
    );

    // Large session (> threshold) with measured container activates virtualization
    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: "sess-large",
          ownerId: "owner",
          entries,
        }),
      );
    });
    handle.resize();

    const track = document.querySelector<HTMLElement>(
      '[data-virtualized="true"]',
    );
    expect(track).toBeTruthy();
    // Renders only viewport + overscan items, far fewer than all 80 entries
    const renderedCount = document.querySelectorAll(
      "#m-stream [data-entry-id]",
    ).length;
    expect(renderedCount).toBeGreaterThan(0);
    expect(renderedCount).toBeLessThan(entries.length);
    // CSP-safe: height applied via CSSOM style property rather than broken attributes
    expect(
      Number.parseFloat(track!.style.getPropertyValue("height")),
    ).toBeGreaterThan(1000);

    // In-session search still finds items across the entire 80-entry conversation
    fireEvent.keyDown(document, { key: "f", metaKey: true, shiftKey: true });
    const searchInput = document.getElementById(
      "session-search-input",
    ) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "Message number 79" } });
    expect(document.getElementById("session-search-count")?.textContent).toBe(
      "1/1",
    );
  });

  it("moves virtual rows with the page scroll on mobile, where the page is the scroller", () => {
    const entries: BridgeEntry[] = [];
    for (let i = 0; i < VIRTUALIZE_THRESHOLD + 30; i++) {
      entries.push({
        id: `m_${i}`,
        kind: i % 2 === 0 ? "user" : "agent",
        origin: "mobile",
        ts: "2026-01-01T00:00:00.000Z",
        text: `Mobile message ${i}`,
      } as BridgeEntry);
    }

    handle = bootApp({ autoBootstrap: false, innerWidth: 390 });
    // The window virtualizer scrolls the page; jsdom does not implement it.
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const page = pageScroller();
    const saved = (
      [
        [page, "clientHeight"],
        [window, "innerHeight"],
        [window, "scrollY"],
      ] as Array<[object, string]>
    ).map(
      ([target, key]) =>
        [target, key, Object.getOwnPropertyDescriptor(target, key)] as const,
    );
    try {
      Object.defineProperty(page, "clientHeight", {
        configurable: true,
        value: 800,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: 800,
      });
      Object.defineProperty(window, "scrollY", {
        configurable: true,
        writable: true,
        value: 0,
      });

      act(() => {
        showSessionSnapshot(
          makeSnapshot({ sessionId: "sess-mobile", ownerId: "owner", entries }),
        );
      });
      handle.resize();

      const renderedRows = () =>
        Array.from(
          document.querySelectorAll<HTMLElement>("#m-stream [data-index]"),
          (row) => Number(row.dataset.index),
        );
      expect(document.querySelector('[data-virtualized="true"]')).toBeTruthy();
      expect(renderedRows()).toContain(0);

      // Page scroll events fire on window, not on document.documentElement.
      act(() => {
        (window as { scrollY: number }).scrollY = 70 * 96;
        window.dispatchEvent(new Event("scroll"));
      });
      const rows = renderedRows();
      expect(rows).toContain(75);
      expect(rows).not.toContain(0);

      // The live status belongs inside the measured last row, even while the
      // tool list is collapsed. Streaming replaces it without adding a row.
      const ts = "2026-01-01T00:00:01.000Z";
      act(() => {
        useBridgeStore.getState().setOnline(true);
        const transcript = useTranscriptStore.getState();
        transcript.applyRun({ running: true }, 1);
        transcript.applyEntry(
          {
            id: "tools",
            kind: "tools",
            ts,
            summary: "1 tool call",
            items: [
              { callId: "c1", tool: "read", target: "a.ts", status: "ok" },
            ],
          },
          undefined,
          2,
          true,
        );
      });
      const card = document.querySelector('[data-index="80"] .turn-card');
      expect(card?.querySelector(".reply-status-label")?.textContent).toBe(
        "Working",
      );
      expect(document.querySelector("#m-stream > .reply-status")).toBeNull();
      act(() =>
        useTranscriptStore
          .getState()
          .applyEntry(
            { id: "reply", kind: "agent", ts, text: "Ready", streaming: true },
            undefined,
            3,
            true,
          ),
      );
      expect(document.querySelector('[data-index="80"] .turn-card')).toBe(card);
      expect(card?.querySelector(".reply-status")).toBeNull();
      expect(card?.querySelector(".reply-content")?.textContent).toContain(
        "Ready",
      );
    } finally {
      for (const [target, key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else delete (target as Record<string, unknown>)[key];
      }
    }
  });
});
