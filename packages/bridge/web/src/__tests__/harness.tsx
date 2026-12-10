import { act, render, type RenderResult } from "@testing-library/react";
import { beforeAll, vi } from "vitest";
import type {
  BridgeSessionSummary,
  BridgeSnapshot,
} from "../../../src/protocol_types.ts";
import { App } from "../App.tsx";
import { resetBridgeRuntime } from "../api/sync.ts";
import { preloadAllSplitComponents } from "../lib/lazy_component.tsx";
import { resetScrollControllerForTests } from "../lib/scroll_controller.ts";
import { useUiStore } from "../store/uiStore.ts";

beforeAll(async () => {
  await preloadAllSplitComponents();
});

export class MockEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: MockEventSource[] = [];

  url: string;
  readyState = MockEventSource.OPEN;
  closed = false;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Array<(ev: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: MessageEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (ev: MessageEvent) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  emit(type: string, data: unknown): void {
    this.emitRaw(type, JSON.stringify(data));
  }

  emitRaw(type: string, raw: string): void {
    const ev = { data: raw } as MessageEvent;
    act(() => {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
    });
  }

  triggerError(): void {
    act(() => {
      this.onerror?.(new Event("error"));
    });
  }

  close(): void {
    this.closed = true;
    this.readyState = MockEventSource.CLOSED;
  }

  static get current(): MockEventSource | undefined {
    return MockEventSource.instances.at(-1);
  }

  static byUrl(part: string): MockEventSource | undefined {
    return MockEventSource.instances.findLast((es) => es.url.includes(part));
  }
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function makeSessionSummary(
  overrides: Partial<BridgeSessionSummary> = {},
): BridgeSessionSummary {
  return {
    id: "sess-1",
    ownerId: "owner-1",
    title: "Session 1",
    workspace: "/projects",
    runtime: "local",
    model: "claude-opus-4-6",
    permission: "read-write",
    live: true,
    tuiAttached: false,
    running: false,
    pendingCount: 0,
    preview: "",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

export function makeSnapshot(
  overrides: Partial<BridgeSnapshot> = {},
): BridgeSnapshot {
  return {
    version: 4,
    ownerId: "owner-1",
    sessionId: "sess-1",
    title: "Session 1",
    workspace: "/projects",
    runtime: "local",
    model: "claude-opus-4-6",
    permission: "read-write",
    tuiAttached: false,
    running: false,
    seq: 0,
    entries: [],
    interactions: [],
    queued: [],
    ...overrides,
  };
}

export function installHeadMeta(): void {
  if (!document.querySelector('meta[name="color-scheme"]')) {
    const meta = document.createElement("meta");
    meta.name = "color-scheme";
    meta.content = "dark";
    document.head.appendChild(meta);
  }
  if (!document.querySelector('meta[name="theme-color"]')) {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = "#19191b";
    document.head.appendChild(meta);
  }
}

export interface ControllableHistory {
  entries: Array<{ url: string; state: unknown }>;
  visited: () => Array<string | null>;
  back: () => void;
  forward: () => void;
  restore: () => void;
}

export function installControllableHistory(
  initialUrl = "/?view=chat#top",
): ControllableHistory {
  const origPush = window.history.pushState.bind(window.history);
  const origReplace = window.history.replaceState.bind(window.history);
  const origBack = window.history.back.bind(window.history);
  const origForward = window.history.forward.bind(window.history);
  const origStateDesc = Object.getOwnPropertyDescriptor(
    History.prototype,
    "state",
  );

  origReplace(null, "", initialUrl);
  const entries: Array<{ url: string; state: unknown }> = [
    { url: window.location.href, state: null },
  ];
  let index = 0;

  const traverse = (offset: number) => {
    const target = entries[index + offset];
    if (!target) return;
    index += offset;
    origReplace(target.state, "", target.url);
    act(() => {
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: target.state }),
      );
    });
  };

  Object.defineProperty(window.history, "state", {
    configurable: true,
    get: () => entries[index]!.state,
  });

  window.history.replaceState = (
    state: unknown,
    title: string,
    url?: string | URL | null,
  ) => {
    const nextUrl =
      url != null
        ? new URL(String(url), window.location.href).href
        : entries[index]!.url;
    origReplace(state, title, nextUrl);
    entries[index] = { url: window.location.href, state };
  };

  window.history.pushState = (
    state: unknown,
    title: string,
    url?: string | URL | null,
  ) => {
    const nextUrl =
      url != null
        ? new URL(String(url), window.location.href).href
        : entries[index]!.url;
    origPush(state, title, nextUrl);
    entries.splice(++index, entries.length, {
      url: window.location.href,
      state,
    });
  };

  window.history.back = () => traverse(-1);
  window.history.forward = () => traverse(1);

  return {
    entries,
    visited: () =>
      entries.map(({ url }) => new URL(url).searchParams.get("session")),
    back: () => traverse(-1),
    forward: () => traverse(1),
    restore: () => {
      window.history.pushState = origPush;
      window.history.replaceState = origReplace;
      window.history.back = origBack;
      window.history.forward = origForward;
      if (origStateDesc) {
        Object.defineProperty(window.history, "state", origStateDesc);
      } else {
        delete (window.history as unknown as Record<string, unknown>).state;
      }
      origReplace(null, "", "/");
    },
  };
}

export interface BootOptions {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  innerWidth?: number;
  autoBootstrap?: boolean;
  manualRaf?: boolean;
  visualViewport?: EventTarget & {
    height: number;
    offsetTop: number;
    scale: number;
  };
  preferences?: Record<string, string>;
  reducedMotion?: boolean;
}

export interface BootHandle {
  renderResult: RenderResult;
  requests: Array<{ url: string; init?: RequestInit }>;
  flush: () => Promise<void>;
  nextFrame: (now?: number) => void;
  resize: () => void;
  setInnerWidth: (width: number, dispatchMediaChange?: boolean) => void;
  teardown: () => void;
}

export function bootApp(options: BootOptions = {}): BootHandle {
  installHeadMeta();
  resetBridgeRuntime();
  resetScrollControllerForTests();
  MockEventSource.instances = [];

  if (options.preferences) {
    for (const [k, v] of Object.entries(options.preferences)) {
      localStorage.setItem(k, v);
    }
    useUiStore.getState().initPreferences();
  }

  let currentWidth = options.innerWidth ?? 1280;
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: currentWidth,
  });

  const mediaListeners = new Map<string, Set<() => void>>();
  const reducedMotion = options.reducedMotion ?? true;
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      if (query.includes("prefers-reduced-motion: no-preference")) {
        return !reducedMotion;
      }
      if (query.includes("max-width: 920px")) {
        return currentWidth <= 920;
      }
      return false;
    },
    media: query,
    onchange: null,
    addListener: (fn: () => void) => {
      const set = mediaListeners.get(query) ?? new Set();
      set.add(fn);
      mediaListeners.set(query, set);
    },
    removeListener: (fn: () => void) => {
      mediaListeners.get(query)?.delete(fn);
    },
    addEventListener: (_type: string, fn: () => void) => {
      const set = mediaListeners.get(query) ?? new Set();
      set.add(fn);
      mediaListeners.set(query, set);
    },
    removeEventListener: (_type: string, fn: () => void) => {
      mediaListeners.get(query)?.delete(fn);
    },
    dispatchEvent: () => false,
  }));

  const resizeCallbacks: Array<() => void> = [];
  class TestResizeObserver {
    private trigger: () => void;
    constructor(cb: ResizeObserverCallback) {
      this.trigger = () => cb([], this as unknown as ResizeObserver);
      resizeCallbacks.push(this.trigger);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      const idx = resizeCallbacks.indexOf(this.trigger);
      if (idx >= 0) resizeCallbacks.splice(idx, 1);
    }
  }
  vi.stubGlobal("ResizeObserver", TestResizeObserver);

  const origVisualViewport = Object.getOwnPropertyDescriptor(
    window,
    "visualViewport",
  );
  if (options.visualViewport) {
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      writable: true,
      value: options.visualViewport,
    });
  }

  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  if (options.manualRaf) {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
  }

  vi.stubGlobal("EventSource", MockEventSource);

  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      requests.push({ url, init });
      if (options.fetch) return options.fetch(url, init);
      return new Promise(() => {});
    },
  );
  vi.stubGlobal("fetch", fetchMock);

  const renderResult = render(
    <App autoBootstrap={options.autoBootstrap ?? true} />,
  );

  return {
    renderResult,
    requests,
    flush: async () => {
      await act(async () => {
        for (let i = 0; i < 6; i++) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      });
    },
    nextFrame: (now = performance.now()) => {
      act(() => {
        const queued = Array.from(frames.values());
        frames.clear();
        for (const cb of queued) cb(now);
      });
    },
    resize: () => {
      act(() => {
        for (const cb of [...resizeCallbacks]) cb();
      });
    },
    setInnerWidth: (width: number, dispatchMediaChange = false) => {
      currentWidth = width;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: width,
      });
      if (dispatchMediaChange) {
        act(() => {
          for (const set of mediaListeners.values()) {
            for (const fn of set) fn();
          }
        });
      }
    },
    teardown: () => {
      renderResult.unmount();
      resetBridgeRuntime();
      resetScrollControllerForTests();
      if (options.visualViewport) {
        if (origVisualViewport) {
          Object.defineProperty(window, "visualViewport", origVisualViewport);
        } else {
          delete (window as unknown as Record<string, unknown>).visualViewport;
        }
      }
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    },
  };
}
