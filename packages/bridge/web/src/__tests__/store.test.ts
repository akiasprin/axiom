import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeSnapshot } from "../../../src/protocol_types.ts";
import { bootstrap, resetBridgeRuntime, selectSession } from "../api/sync.ts";
import { useBridgeStore } from "../store/bridgeStore.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import { useUiStore } from "../store/uiStore.ts";

class MockEventSource {
  static OPEN = 1;
  static instances: MockEventSource[] = [];
  readyState = MockEventSource.OPEN;
  closed = false;
  url: string;
  onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Array<(ev: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: MessageEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  emit(type: string, payload: unknown) {
    const ev = { data: JSON.stringify(payload) } as MessageEvent;
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

function makeSnapshot(overrides: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return {
    version: 4,
    ownerId: "owner-1",
    sessionId: "sess-1",
    title: "Session 1",
    workspace: "/repo",
    runtime: "local",
    model: "claude-opus-4-6",
    permission: "read-write",
    tuiAttached: false,
    running: false,
    seq: 1,
    entries: [
      {
        id: "e1",
        kind: "user",
        origin: "desktop",
        ts: "2026-01-01T00:00:00.000Z",
        text: "Hello",
      },
    ],
    interactions: [],
    queued: [],
    ...overrides,
  };
}

describe("Bridge stores & SSE sync", () => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    window.history.replaceState(null, "", "/");
    resetBridgeRuntime();
  });

  afterEach(() => {
    resetBridgeRuntime();
    vi.stubGlobal("EventSource", originalEventSource);
    vi.stubGlobal("fetch", originalFetch);
    vi.restoreAllMocks();
  });

  it("bootstraps auth, selects initial session, and applies batched text_delta preserving unchanged entries", async () => {
    const snap = makeSnapshot();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/me") {
        return new Response(
          JSON.stringify({
            device: { id: "dev-1", name: "Mac" },
            host: "192.168.1.5",
            workspaces: ["/repo"],
            commands: [],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            sessions: [
              {
                id: "sess-1",
                ownerId: "owner-1",
                title: "Session 1",
                workspace: "/repo",
                runtime: "local",
                model: "claude-opus-4-6",
                permission: "read-write",
                live: true,
                tuiAttached: false,
                running: false,
                pendingCount: 0,
                preview: "",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/sessions/sess-1/snapshot")) {
        return new Response(JSON.stringify(snap), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await bootstrap();

    expect(useBridgeStore.getState().activeId).toBe("sess-1");
    expect(useTranscriptStore.getState().entryOrder).toEqual(["e1"]);
    const userEntryBefore = useTranscriptStore.getState().entriesById["e1"];

    const sessionSource = MockEventSource.instances.find((es) =>
      es.url.includes("/api/sessions/sess-1/events"),
    )!;
    expect(sessionSource).toBeTruthy();

    sessionSource.emit("sessions", {
      sessions: useBridgeStore.getState().sessions,
    });
    expect(useBridgeStore.getState().online).toBe(true);

    // Emit streaming agent entry + two deltas in same frame
    sessionSource.emit("sync", {
      seq: 2,
      ownerId: "owner-1",
      type: "entry",
      entry: {
        id: "e2",
        kind: "agent",
        ts: "2026-01-01T00:00:01.000Z",
        text: "Hi",
        streaming: true,
      },
    });
    sessionSource.emit("sync", {
      seq: 3,
      ownerId: "owner-1",
      type: "text_delta",
      entryId: "e2",
      delta: " there",
    });
    sessionSource.emit("sync", {
      seq: 4,
      ownerId: "owner-1",
      type: "text_delta",
      entryId: "e2",
      delta: "!",
    });

    await new Promise((resolve) => requestAnimationFrame(resolve));

    const transcript = useTranscriptStore.getState();
    expect(transcript.entryOrder).toEqual(["e1", "e2"]);
    // Unchanged entry e1 retains exact object reference
    expect(transcript.entriesById["e1"]).toBe(userEntryBefore);
    expect(transcript.entriesById["e2"]).toMatchObject({
      id: "e2",
      kind: "agent",
      text: "Hi there!",
      streaming: true,
    });
  });

  it("opens pair modal, closes active session SSE, and clears auth on 401", async () => {
    const snap = makeSnapshot();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(snap), { status: 200 })),
    );
    await selectSession("sess-1");
    const sessionEs = MockEventSource.instances.at(-1)!;
    sessionEs.emit("sessions", { sessions: [] });
    expect(sessionEs.closed).toBe(false);
    expect(useBridgeStore.getState().online).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 401 })),
    );
    await bootstrap();
    expect(sessionEs.closed).toBe(true);
    expect(useBridgeStore.getState().online).toBe(false);
    expect(useBridgeStore.getState().device).toBeNull();
    expect(useUiStore.getState().pairOpen).toBe(true);
  });

  it("records and archives reasoning summaries across telemetry updates and resets on new run", async () => {
    const snap = makeSnapshot({ running: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(snap), { status: 200 })),
    );
    await selectSession("sess-1");

    const es = MockEventSource.instances.at(-1)!;
    es.emit("sync", {
      seq: 2,
      ownerId: "owner-1",
      type: "telemetry",
      telemetry: { reasoningSummary: "First thought" },
    });
    es.emit("sync", {
      seq: 3,
      ownerId: "owner-1",
      type: "telemetry",
      telemetry: { reasoningSummary: "First thought continued" },
    });
    es.emit("sync", {
      seq: 4,
      ownerId: "owner-1",
      type: "telemetry",
      telemetry: { reasoningSummary: "Second thought" },
    });

    await new Promise((resolve) => requestAnimationFrame(resolve));

    let ts = useTranscriptStore.getState();
    expect(ts.reasoningThoughts.map((t) => t.text)).toEqual([
      "First thought continued",
    ]);
    expect(ts.currentReasoning?.text).toBe("Second thought");

    es.emit("sync", {
      seq: 5,
      ownerId: "owner-1",
      type: "run",
      running: false,
    });
    es.emit("sync", { seq: 6, ownerId: "owner-1", type: "run", running: true });
    ts = useTranscriptStore.getState();
    expect(ts.reasoningThoughts).toEqual([]);
    expect(ts.currentReasoning).toBeNull();
  });
});
