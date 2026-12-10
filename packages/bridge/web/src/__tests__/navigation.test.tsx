import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { closeNewSession, openNewSession, selectSession } from "../api/sync.ts";
import { useBridgeStore } from "../store/bridgeStore.ts";
import { useComposerStore } from "../store/composerStore.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import {
  type BootHandle,
  bootApp,
  type ControllableHistory,
  installControllableHistory,
  jsonResponse,
  makeSessionSummary,
  makeSnapshot,
  MockEventSource,
} from "./harness.tsx";

describe("Navigation, workspace picker, and cache/replay", () => {
  let handle: BootHandle | null = null;
  let historyCtrl: ControllableHistory | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
    historyCtrl?.restore();
    historyCtrl = null;
  });

  async function setupSessionNavigation(
    width: number,
    sessionIds = ["a", "b", "c", "d"],
  ) {
    historyCtrl = installControllableHistory("/?view=chat#top");
    const directory = sessionIds.map((id) =>
      makeSessionSummary({ id, title: id, ownerId: "history", live: false }),
    );
    const pendingSnapshots: Array<{
      finish: () => void;
      signal?: AbortSignal | null;
    }> = [];
    let holdSnapshot: string | null = null;
    let unavailableSnapshot: string | null = null;

    handle = bootApp({
      innerWidth: width,
      fetch: async (url, init) => {
        if (url === "/api/auth/me") {
          return jsonResponse({
            device: { id: "d1", name: "paired" },
            host: "127.0.0.1",
            workspaces: ["/projects"],
            commands: [],
          });
        }
        if (url === "/api/sessions") {
          return jsonResponse({ sessions: directory });
        }
        const match = /^\/api\/sessions\/([^/]+)\/snapshot/.exec(url);
        if (match) {
          const sessionId = decodeURIComponent(match[1]!);
          if (sessionId === unavailableSnapshot) {
            return jsonResponse({ error: "Session unavailable" }, 404);
          }
          const response = jsonResponse(
            makeSnapshot({
              sessionId,
              title: sessionId,
              ownerId: "history",
              seq: 0,
              entries: [
                {
                  kind: "user",
                  id: sessionId,
                  origin: "desktop",
                  ts: "2026-01-01T00:00:00.000Z",
                  text: `Conversation ${sessionId}`,
                },
              ],
            }),
          );
          if (sessionId === holdSnapshot) {
            return new Promise<Response>((resolve) => {
              pendingSnapshots.push({
                finish: () => resolve(response),
                signal: init?.signal,
              });
            });
          }
          return response;
        }
        return jsonResponse({}, 404);
      },
    });

    await handle.flush();

    const open = async (id: string) => {
      const btn = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          "#session-list .session-item",
        ),
      ).find((el) => el.querySelector(".s-name")?.textContent === id);
      expect(btn).toBeTruthy();
      fireEvent.click(btn!);
      await handle!.flush();
    };

    const assertCurrent = (id: string | null) => {
      expect(new URLSearchParams(window.location.search).get("session")).toBe(
        id,
      );
      expect(useBridgeStore.getState().activeId).toBe(id);
      expect(useTranscriptStore.getState().meta?.sessionId ?? null).toBe(id);
    };

    return {
      handle,
      historyCtrl,
      open,
      assertCurrent,
      pendingSnapshots,
      setHold: (id: string | null) => {
        holdSnapshot = id;
      },
      setUnavailable: (id: string | null) => {
        unavailableSnapshot = id;
      },
    };
  }

  it("traverses sessions in both directions and replaces the forward branch on a new selection", async () => {
    const nav = await setupSessionNavigation(1280);
    nav.assertCurrent("a");
    expect(nav.historyCtrl.visited()).toEqual(["a"]);

    act(() => useComposerStore.getState().setDraft("a", "Unsent draft"));
    await nav.open("b");
    await nav.open("c");
    await nav.open("c");
    expect(nav.historyCtrl.visited()).toEqual(["a", "b", "c"]);
    nav.assertCurrent("c");

    nav.historyCtrl.back();
    await nav.handle.flush();
    nav.assertCurrent("b");

    nav.historyCtrl.back();
    await nav.handle.flush();
    nav.assertCurrent("a");
    expect(
      (document.getElementById("m-input") as HTMLTextAreaElement).value,
    ).toBe("Unsent draft");

    nav.historyCtrl.forward();
    await nav.handle.flush();
    nav.assertCurrent("b");

    await act(async () => {
      await selectSession("b");
    });
    expect(nav.historyCtrl.visited()).toEqual(["a", "b", "c"]);

    nav.historyCtrl.forward();
    await nav.handle.flush();
    nav.assertCurrent("c");
    expect(new URLSearchParams(window.location.search).get("view")).toBe(
      "chat",
    );
    expect(window.location.hash).toBe("#top");

    nav.historyCtrl.back();
    await nav.handle.flush();
    await nav.open("d");
    nav.historyCtrl.forward();
    await nav.handle.flush();
    nav.assertCurrent("d");
    expect(nav.historyCtrl.visited()).toEqual(["a", "b", "d"]);
  });

  it("ignores superseded history loads and keeps the URL when a past session is unavailable", async () => {
    const nav = await setupSessionNavigation(1280);
    await nav.open("b");
    await nav.open("c");

    // Simulate cache invalidation via unauthorized/session directory reset without losing activeId.
    act(() => {
      useBridgeStore.getState().clearAuth();
    });
    // Force snapshot refetch for "b" by emitting directory where b has a new ownerId, then restoring.
    MockEventSource.byUrl("/api/sessions/events")?.emit("sessions", {
      sessions: ["a", "b", "c", "d"].map((id) =>
        makeSessionSummary({
          id,
          title: id,
          ownerId: id === "b" ? "history-v2" : "history",
          live: false,
        }),
      ),
    });

    nav.setHold("b");
    nav.historyCtrl.back();
    expect(new URLSearchParams(window.location.search).get("session")).toBe(
      "b",
    );
    expect(useBridgeStore.getState().sessionRequest?.sessionId).toBe("b");

    nav.historyCtrl.forward();
    expect(nav.pendingSnapshots[0]?.signal?.aborted).toBe(true);
    nav.pendingSnapshots[0]?.finish();
    await nav.handle.flush();
    nav.assertCurrent("c");
    expect(nav.historyCtrl.visited()).toEqual(["a", "b", "c"]);

    // Invalidate b again and make it return 404.
    MockEventSource.byUrl("/api/sessions/events")?.emit("sessions", {
      sessions: ["a", "b", "c", "d"].map((id) =>
        makeSessionSummary({
          id,
          title: id,
          ownerId: id === "b" ? "history-v3" : "history",
          live: false,
        }),
      ),
    });
    nav.setHold(null);
    nav.setUnavailable("b");
    nav.historyCtrl.back();
    await nav.handle.flush();
    expect(new URLSearchParams(window.location.search).get("session")).toBe(
      "b",
    );
    expect(useTranscriptStore.getState().meta).toBeNull();
    expect(useBridgeStore.getState().sessionError?.sessionId).toBe("b");

    nav.historyCtrl.forward();
    await nav.handle.flush();
    nav.assertCurrent("c");
  });

  it("restores an empty history entry and can move forward after the session list refreshes", async () => {
    const nav = await setupSessionNavigation(1280, []);
    nav.assertCurrent(null);

    await act(async () => {
      await selectSession("a", "push");
    });
    expect(nav.historyCtrl.visited()).toEqual([null, "a"]);

    nav.historyCtrl.back();
    nav.assertCurrent(null);

    MockEventSource.byUrl("/api/sessions/events")?.emit("sessions", {
      sessions: [
        makeSessionSummary({
          id: "a",
          title: "a",
          ownerId: "history",
          live: false,
        }),
      ],
    });
    await nav.handle.flush();
    nav.assertCurrent(null);

    nav.historyCtrl.forward();
    await nav.handle.flush();
    nav.assertCurrent("a");
  });

  it("discovers the first external conversation without refreshing the page", async () => {
    historyCtrl = installControllableHistory("/");
    handle = bootApp({
      fetch: async (url) => {
        if (url === "/api/auth/me") {
          return jsonResponse({
            device: { id: "d1", name: "paired" },
            host: "127.0.0.1",
            workspaces: [],
            commands: [],
          });
        }
        if (url === "/api/sessions") return jsonResponse({ sessions: [] });
        const id = url.split("/")[3]!;
        return jsonResponse(
          makeSnapshot({
            sessionId: id,
            ownerId: "owner",
            seq: 0,
            title: "Other project",
          }),
        );
      },
    });
    await handle.flush();

    expect(document.getElementById("session-list")?.textContent).toBe(
      "No sessions yet",
    );

    const directory = MockEventSource.byUrl("/api/sessions/events")!;
    const first = makeSessionSummary({
      id: "first",
      title: "Other project",
      ownerId: "owner",
      live: true,
    });
    directory.emit("sessions", { sessions: [first] });
    await handle.flush();

    expect(document.getElementById("m-title")?.textContent).toBe(
      "Other project",
    );
    expect(useBridgeStore.getState().activeId).toBe("first");

    directory.emit("sessions", {
      sessions: [{ ...first, id: "second", title: "New project" }, first],
    });
    expect(
      document.querySelector("#session-list .session-item .s-name")
        ?.textContent,
    ).toBe("New project");
    expect(useBridgeStore.getState().activeId).toBe("first");
  });

  it("creates a session in the folder selected through workspace navigation", async () => {
    historyCtrl = installControllableHistory("/");
    const workspacePosts: string[] = [];
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url === "/api/workspaces?path=%2Fprojects") {
          return jsonResponse({
            path: "/projects",
            directories: [{ name: "Project A", path: "/projects/Project A" }],
          });
        }
        if (url === "/api/workspaces?path=%2Fprojects%2FProject%20A") {
          return jsonResponse({ path: "/projects/Project A", directories: [] });
        }
        if (url === "/api/sessions" && init?.method === "POST") {
          workspacePosts.push(String(init.body));
          return jsonResponse({ snapshot: { sessionId: "created" } });
        }
        if (url.startsWith("/api/sessions/created/snapshot")) {
          return jsonResponse(
            makeSnapshot({
              sessionId: "created",
              title: "Created",
              workspace: "/projects/Project A",
            }),
          );
        }
        return jsonResponse({ sessions: [] });
      },
    });

    act(() => {
      useBridgeStore.setState({ workspaces: ["/projects", "/other"] });
      openNewSession();
    });

    const list = document.getElementById("workspace-folders")!;
    const location = document.getElementById("workspace-location")!;
    const submit = document.getElementById(
      "btn-confirm-new-session",
    ) as HTMLButtonElement;
    const back = document.getElementById(
      "btn-workspace-back",
    ) as HTMLButtonElement;

    expect(location.textContent).toBe("Authorized folders");
    expect(submit.disabled).toBe(true);

    fireEvent.click(list.children[0]!);
    await handle.flush();
    expect(location.textContent).toBe("/projects");
    expect(list.firstElementChild?.firstElementChild?.textContent).toBe(
      "Project A",
    );

    fireEvent.click(list.firstElementChild!);
    await handle.flush();
    expect(location.textContent).toBe("/projects/Project A");
    expect(document.getElementById("workspace-status")?.textContent).toBe(
      "No subfolders",
    );
    expect(submit.disabled).toBe(false);

    fireEvent.click(back);
    await handle.flush();
    expect(location.textContent).toBe("/projects");

    fireEvent.click(list.firstElementChild!);
    await handle.flush();
    fireEvent.submit(document.getElementById("new-session-form")!);
    await handle.flush();

    expect(JSON.parse(workspacePosts[0]!)).toEqual({
      workspace: "/projects/Project A",
      runtime: "local",
    });
    expect(useBridgeStore.getState().activeId).toBe("created");
    expect(historyCtrl.visited()).toEqual([null, "created"]);
    expect(document.getElementById("new-session-scrim")?.hidden).toBe(true);
    expect(submit.disabled).toBe(true);
  });

  it("starts the single-root workspace picker with a fresh selection", async () => {
    let finishBrowsing: ((res: Response) => void) | null = null;
    const workspacePosts: string[] = [];
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url === "/api/workspaces?path=%2Fprevious") {
          return jsonResponse({ path: "/previous", directories: [] });
        }
        if (url === "/api/workspaces?path=%2Fcurrent") {
          return new Promise<Response>((resolve) => {
            finishBrowsing = resolve;
          });
        }
        if (url === "/api/sessions" && init?.method === "POST") {
          workspacePosts.push(String(init.body));
          return jsonResponse({ error: "Try again" }, 500);
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    act(() => {
      useBridgeStore.setState({ workspaces: ["/previous", "/current"] });
      openNewSession();
    });
    fireEvent.click(
      document.getElementById("workspace-folders")!.firstElementChild!,
    );
    await handle.flush();

    const form = document.getElementById("new-session-form")!;
    const submit = document.getElementById(
      "btn-confirm-new-session",
    ) as HTMLButtonElement;
    const location = document.getElementById("workspace-location")!;
    const status = document.getElementById("workspace-status")!;
    expect(location.textContent).toBe("/previous");
    expect(submit.disabled).toBe(false);

    act(() => {
      closeNewSession();
      useBridgeStore.setState({ workspaces: ["/current"] });
      openNewSession();
    });

    expect(location.textContent).toBe("/current");
    expect(status.textContent).toBe("Loading folders…");
    expect(document.getElementById("workspace-folders")?.children.length).toBe(
      0,
    );
    expect(submit.disabled).toBe(true);
    fireEvent.submit(form);

    act(() => {
      finishBrowsing?.(jsonResponse({ error: "Folder unavailable" }, 500));
    });
    await handle.flush();
    expect(status.textContent).toBe("Folder unavailable");
    expect(submit.disabled).toBe(true);
    fireEvent.submit(form);
    expect(workspacePosts.length).toBe(0);

    fireEvent.click(document.getElementById("btn-workspace-back")!);
    expect(location.textContent).toBe("Authorized folders");

    fireEvent.click(
      document.getElementById("workspace-folders")!.firstElementChild!,
    );
    act(() => {
      finishBrowsing?.(jsonResponse({ path: "/current", directories: [] }));
    });
    await handle.flush();
    expect(submit.disabled).toBe(false);

    fireEvent.submit(form);
    await handle.flush();
    expect(JSON.parse(workspacePosts[0]!)).toEqual({
      workspace: "/current",
      runtime: "local",
    });
    expect(submit.disabled).toBe(false);
  });

  it("hides the stale queue until the session event replay completes", async () => {
    const snap = makeSnapshot({
      sessionId: "session",
      title: "Test",
      workspace: "Test",
      model: "test",
      ownerId: "owner",
      seq: 10,
      queued: [
        {
          id: "q0",
          text: "Old pending message",
          origin: "desktop",
          ts: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url) => {
        if (url.startsWith("/api/sessions/session/snapshot")) {
          return jsonResponse(snap);
        }
        return jsonResponse({}, 404);
      },
    });

    await act(async () => {
      await selectSession("session");
    });

    const stream = MockEventSource.byUrl("/api/sessions/session/events")!;
    stream.emit("sessions", {
      sessions: [
        makeSessionSummary({ id: "session", ownerId: "owner", live: true }),
      ],
    });

    const bar = document.getElementById("mailbox-bar")!;
    const label = document.getElementById("mailbox-text")!;
    const sync = document.getElementById("m-sync-text")!;
    expect(bar.hidden).toBe(false);
    expect(sync.dataset.status).toBe("online");
    expect(sync.textContent).toBe("Connected");

    stream.triggerError();
    expect(bar.hidden).toBe(true);
    expect(label.textContent).toBe("");
    expect(sync.dataset.status).toBe("offline");
    expect(sync.textContent).toBe("Offline");

    stream.emit("sync", {
      ownerId: "owner",
      seq: 11,
      type: "mailbox",
      queued: [],
    });
    stream.emit("sessions", { sessions: [] });
    expect(bar.hidden).toBe(true);
    expect(sync.dataset.status).toBe("online");
    expect(sync.textContent).toBe("Connected");

    stream.emit("sync", {
      ownerId: "owner",
      seq: 12,
      type: "mailbox",
      queued: [
        {
          id: "q1",
          text: "New pending message",
          origin: "desktop",
          ts: "2026-01-01T00:00:01.000Z",
        },
      ],
    });
    expect(bar.hidden).toBe(false);
    expect(label.textContent).toBe("1 queued · New pending message");

    stream.emit("sync", {
      ownerId: "owner",
      seq: 13,
      type: "mailbox",
      queued: [],
    });
    expect(bar.hidden).toBe(true);
    expect(label.textContent).toBe("");

    stream.emit("sync", {
      ownerId: "owner",
      seq: 14,
      type: "mailbox",
      queued: [
        {
          id: "q_7d9c671a-4e09-4ec8-8f92-39db68c46bd7",
          text: "Pending message",
          origin: "desktop",
          ts: "2026-01-01T00:00:02.000Z",
        },
      ],
    });
    expect(bar.hidden).toBe(false);
    stream.emit("sync", {
      ownerId: "owner",
      seq: 15,
      type: "run",
      running: false,
    });
    expect(bar.hidden).toBe(false);
    stream.emit("sync", {
      ownerId: "owner",
      seq: 16,
      type: "mailbox",
      queued: [],
    });
    expect(bar.hidden).toBe(true);
    expect(
      handle.requests.filter((r) =>
        r.url.startsWith("/api/sessions/session/snapshot"),
      ).length,
    ).toBe(1);
  });

  it("reloads once per host disagreement instead of looping", async () => {
    const snap = makeSnapshot({
      sessionId: "session",
      title: "Test",
      workspace: "Test",
      model: "test",
      ownerId: "owner-a",
      seq: 1,
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url) =>
        url.startsWith("/api/sessions/session/snapshot")
          ? jsonResponse(snap)
          : jsonResponse({}, 404),
    });
    await act(async () => {
      await selectSession("session");
    });

    const snapshots = () =>
      handle!.requests.filter((r) =>
        r.url.startsWith("/api/sessions/session/snapshot"),
      ).length;
    const list = (ownerId: string) => {
      MockEventSource.byUrl("/api/sessions/session/events")!.emit("sessions", {
        sessions: [makeSessionSummary({ id: "session", ownerId, live: true })],
      });
    };
    const sync = document.getElementById("m-sync-text")!;
    expect(snapshots()).toBe(1);

    // The list names another host, so the page reloads the session.
    list("owner-b");
    await handle.flush();
    expect(snapshots()).toBe(2);

    // The gateway still serves owner-a. Another reload would loop, so the
    // page keeps the fresh snapshot and goes online.
    list("owner-b");
    await handle.flush();
    expect(snapshots()).toBe(2);
    expect(sync.dataset.status).toBe("online");

    // Once the list agrees, a later disagreement reloads again.
    list("owner-a");
    await handle.flush();
    expect(snapshots()).toBe(2);
    list("owner-b");
    await handle.flush();
    expect(snapshots()).toBe(3);
  });

  it("toggles the right inspector column via header button, shortcut, and close button", async () => {
    await setupSessionNavigation(1280, ["a"]);

    const shell = document.getElementById("app-shell")!;
    const pane = document.getElementById("bento-pane")!;
    const toggle = document.getElementById("btn-toggle-bento")!;
    const close = document.getElementById("btn-close-bento")!;

    expect(pane.parentElement).toBe(shell);
    expect(pane.hidden).toBe(true);
    expect(shell.classList.contains("view-subpage")).toBe(false);
    expect(close.textContent?.trim()).not.toContain("Back to chat");

    fireEvent.click(toggle);
    expect(pane.hidden).toBe(false);
    expect(shell.classList.contains("view-subpage")).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(close);
    expect(pane.hidden).toBe(true);
    expect(shell.classList.contains("view-subpage")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.keyDown(document, { key: ".", metaKey: true });
    expect(pane.hidden).toBe(false);
    expect(shell.classList.contains("view-subpage")).toBe(true);

    fireEvent.keyDown(document, { key: ".", metaKey: true });
    expect(pane.hidden).toBe(true);
  });

  it("recovers cleanly from malformed SSE JSON frames without crashing sync", async () => {
    await setupSessionNavigation(1280, ["a"]);

    const dirStream = MockEventSource.instances.find(
      (es) => es.url === "/api/sessions/events",
    )!;
    const sessionStream = MockEventSource.instances.find((es) =>
      es.url.startsWith("/api/sessions/a/events"),
    )!;
    const initialSnapshots = handle!.requests.filter((r) =>
      r.url.startsWith("/api/sessions/a/snapshot"),
    ).length;

    // Malformed directory frame is ignored safely and later frames still apply.
    expect(() => dirStream.emitRaw("sessions", "{truncated")).not.toThrow();
    expect(() => dirStream.emitRaw("sessions", "null")).not.toThrow();
    expect(useBridgeStore.getState().sessions.map((s) => s.id)).toEqual(["a"]);

    // Malformed sync frame triggers snapshot reconciliation instead of throwing.
    expect(() => sessionStream.emitRaw("sync", "{broken-json")).not.toThrow();
    await handle!.flush();
    expect(
      handle!.requests.filter((r) =>
        r.url.startsWith("/api/sessions/a/snapshot"),
      ).length,
    ).toBe(initialSnapshots + 1);

    // Malformed sessions frame on the active session stream also reconciles cleanly.
    const nextStream = MockEventSource.instances.at(-1)!;
    expect(() => nextStream.emitRaw("sessions", "[]")).not.toThrow();
    await handle!.flush();
    expect(
      handle!.requests.filter((r) =>
        r.url.startsWith("/api/sessions/a/snapshot"),
      ).length,
    ).toBe(initialSnapshots + 2);
  });
});
