import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openNewSession,
  selectSession,
  setSubpageOpen,
  showSessionSnapshot,
} from "../api/sync.ts";
import { useBridgeStore } from "../store/bridgeStore.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import { useUiStore } from "../store/uiStore.ts";
import {
  type BootHandle,
  bootApp,
  jsonResponse,
  makeSessionSummary,
  makeSnapshot,
  MockEventSource,
} from "./harness.tsx";

describe("Worktree docket actions and changes diff viewer", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    vi.useRealTimers();
    handle?.teardown();
    handle = null;
  });

  it("restores docket status from a fresh snapshot and hides it on a terminal event", async () => {
    const snapshot = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
    });
    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 390,
      fetch: async () => jsonResponse(structuredClone(snapshot)),
    });

    await act(async () => {
      await selectSession("session");
    });

    const strip = document.getElementById("docket-strip")!;
    const title = document.getElementById("docket-title")!;
    const summary = document.getElementById("docket-summary")!;
    expect(strip.hidden).toBe(true);

    const docket = {
      title: "Worktree Flow",
      stage: "Intake",
      status: "Waiting",
      detail: "Choose the deliverable",
    };
    MockEventSource.current!.emit("sync", {
      type: "docket",
      ownerId: "owner",
      seq: 1,
      docket,
    });
    expect(strip.hidden).toBe(false);
    expect(title.textContent).toBe(docket.title);
    expect(summary.textContent).toBe(
      "Intake · Waiting · Choose the deliverable",
    );

    snapshot.seq = 4;
    snapshot.docket = {
      ...docket,
      stage: "Review",
      detail: "Choose a worktree disposition",
    };
    MockEventSource.current!.emit("resync", {});
    await handle.flush();
    expect(strip.hidden).toBe(false);
    expect(summary.textContent).toBe(
      "Review · Waiting · Choose a worktree disposition",
    );

    MockEventSource.current!.emit("sync", {
      type: "docket",
      ownerId: "owner",
      seq: 5,
      docket: null,
    });
    expect(strip.hidden).toBe(true);
    expect(summary.textContent).toBe("");
  });

  it("docket quick actions dispatch worktree slash commands and respect stage/running state", async () => {
    const commands: string[] = [];
    const snapshot = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      running: false,
      docket: {
        title: "Worktree Flow",
        stage: "Work",
        status: "Work in the selected checkout",
        detail: "refs/heads/main",
      },
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url.endsWith("/commands") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { text: string };
          commands.push(body.text);
          return jsonResponse({ output: `OK: ${body.text}` });
        }
        return jsonResponse(structuredClone(snapshot));
      },
    });

    await act(async () => {
      await selectSession("session");
    });

    const statusBtn = document.getElementById(
      "btn-docket-status",
    ) as HTMLButtonElement;
    const exitBtn = document.getElementById(
      "btn-docket-exit",
    ) as HTMLButtonElement;
    const discardBtn = document.getElementById(
      "btn-docket-discard",
    ) as HTMLButtonElement;
    const more = document.getElementById("btn-docket-more")!;
    expect(document.getElementById("btn-docket-dir")).toBeNull();
    expect(statusBtn.disabled).toBe(false);
    expect(exitBtn.hidden).toBe(false);
    expect(exitBtn.disabled).toBe(false);
    expect(discardBtn.hidden).toBe(false);

    fireEvent.click(more);
    expect(document.getElementById("docket-menu")!.hidden).toBe(false);
    fireEvent.click(statusBtn);
    expect(document.getElementById("docket-menu")!.hidden).toBe(true);
    await handle.flush();
    expect(commands).toEqual(["/worktree status"]);
    expect(document.getElementById("command-feedback")?.hidden).toBe(false);
    expect(document.getElementById("command-output")?.textContent).toBe(
      "OK: /worktree status",
    );

    fireEvent.click(exitBtn);
    await handle.flush();
    expect(commands).toEqual(["/worktree status", "/worktree ready"]);

    MockEventSource.current!.emit("sync", {
      type: "run",
      ownerId: "owner",
      seq: 1,
      running: true,
    });
    expect(statusBtn.disabled).toBe(false);
    expect(exitBtn.disabled).toBe(true);
    expect(discardBtn.disabled).toBe(true);

    MockEventSource.current!.emit("sync", {
      type: "docket",
      ownerId: "owner",
      seq: 2,
      docket: {
        title: "Worktree Flow",
        stage: "Setup",
        status: "Choose workspace and base",
      },
    });
    expect(exitBtn.hidden).toBe(true);
    expect(discardBtn.hidden).toBe(true);
  });

  it("worktree setup and delivery can resume without submitting an approval", async () => {
    const commands: string[] = [];
    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 390,
      fetch: async (_url, init) => {
        commands.push(
          (JSON.parse(String(init?.body ?? "{}")) as { text: string }).text,
        );
        return jsonResponse({
          output: "Worktree directory: /state/default (default)",
        });
      },
    });

    act(() => {
      showSessionSnapshot(
        makeSnapshot({ sessionId: "session", ownerId: "owner", seq: 1 }),
      );
      useBridgeStore.getState().setOnline(true);
    });

    for (const stage of ["setup", "exit"] as const) {
      act(() => {
        useTranscriptStore.getState().applyDocket(
          {
            title: "Worktree",
            stage: stage === "setup" ? "Setup" : "Exit",
            status: "Paused",
            presentation: {
              id: "abc",
              revision: 2,
              repository: "/repo",
              directory: "/state/default",
              customDirectory: false,
              stage,
              status: "paused",
              summary: "Paused",
              actions: ["status"],
              primaryAction: { id: "resume", label: "Resume" },
            },
          },
          2,
        );
      });
      const resume = document.getElementById(
        "btn-docket-exit",
      ) as HTMLButtonElement;
      expect(resume.textContent).toBe("Resume");
      expect(resume.hidden).toBe(false);
      expect(resume.disabled).toBe(false);
      expect(document.getElementById("btn-docket-discard")!.hidden).toBe(true);
      fireEvent.click(resume);
      await handle.flush();
    }

    fireEvent.click(document.getElementById("btn-docket-status")!);
    await handle.flush();
    expect(commands).toEqual([
      "/worktree resume",
      "/worktree resume",
      "/worktree status",
    ]);
    expect(document.getElementById("command-output")!.textContent).toMatch(
      /Worktree directory: .*default/,
    );
  });

  it("submits the worktree option for local and Docker sessions", async () => {
    const workspacePosts: unknown[] = [];
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url.startsWith("/api/workspaces")) {
          return jsonResponse({ path: "/projects", directories: [] });
        }
        if (url === "/api/sessions" && init?.method === "POST") {
          workspacePosts.push(JSON.parse(String(init.body)));
          return jsonResponse({
            snapshot: makeSnapshot({ sessionId: "wt-1", ownerId: "owner" }),
          });
        }
        if (url.startsWith("/api/sessions/wt-1/snapshot")) {
          return jsonResponse(
            makeSnapshot({ sessionId: "wt-1", ownerId: "owner" }),
          );
        }
        return jsonResponse({ sessions: [] });
      },
    });

    act(() => {
      useBridgeStore.setState({ workspaces: ["/projects"] });
      openNewSession();
    });
    await handle.flush();

    const worktreeRow = document.getElementById("worktree-option-row")!;
    const worktreeInput = document.getElementById(
      "new-session-worktree",
    ) as HTMLInputElement;
    expect(worktreeRow.hidden).toBe(false);
    expect(worktreeInput.disabled).toBe(false);
    expect(worktreeInput.checked).toBe(false);

    fireEvent.click(worktreeInput);
    fireEvent.submit(document.getElementById("new-session-form")!);
    await handle.flush();
    expect(workspacePosts[0]).toEqual({
      workspace: "/projects",
      runtime: "local",
      worktree: true,
    });

    act(() => openNewSession());
    await handle.flush();
    expect(worktreeInput.checked).toBe(false);
    fireEvent.click(worktreeInput);

    const dockerBtn = document.querySelector(
      '#runtime-grid [data-runtime="docker"]',
    )!;
    fireEvent.click(dockerBtn);
    expect(worktreeRow.hidden).toBe(false);
    expect(worktreeInput.disabled).toBe(false);
    expect(worktreeInput.checked).toBe(true);

    fireEvent.submit(document.getElementById("new-session-form")!);
    await handle.flush();
    expect(workspacePosts[1]).toEqual({
      workspace: "/projects",
      runtime: "docker",
      worktree: true,
    });
  });

  it("loads patches only from the Worktree actions and clears them on exit", async () => {
    vi.useFakeTimers();
    const root = "/api/sessions/session/worktree/changes";
    const requests: string[] = [];
    const report = {
      sessionId: "session",
      snapshot: "a1b2",
      files: [
        { path: "edited.js", kind: "modified", added: 1, removed: 1 },
        { path: "new.txt", kind: "created", added: 550, removed: 0 },
        { path: "gone.png", kind: "deleted", added: null, removed: null },
      ],
    };
    let delayed: (() => void) | undefined;
    let hold = false;

    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url) => {
        if (url.includes("/snapshot")) return jsonResponse(snap);
        requests.push(url);
        if (url === root) return jsonResponse(report);
        const index = Number(url.split("/").at(-1));
        const patch = [
          "diff --git a/edited.js b/edited.js\n--- a/edited.js\n+++ a/edited.js\n@@ -1 +1 @@\n-old\n+new\n",
          "@@ -0,0 +1,550 @@\n" + "+text\n".repeat(550),
          "Binary files a/gone.png and /dev/null differ\n",
        ][index];
        if (hold) await new Promise<void>((resolve) => (delayed = resolve));
        return jsonResponse({
          sessionId: "session",
          snapshot: report.snapshot,
          index,
          patch,
        });
      },
    });

    const settled = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await act(async () => {
      await selectSession("session");
      setSubpageOpen(true);
      setSubpageOpen(false);
    });

    const button = document.getElementById("btn-docket-changes")!;
    const card = document.getElementById("bento-diff-card")!;
    const stage = (seq: number, name?: string) =>
      MockEventSource.current!.emit("sync", {
        type: "docket",
        ownerId: "owner",
        seq,
        docket: name
          ? { title: "Worktree Flow", stage: name, status: "Active" }
          : null,
      });

    expect(button.hidden).toBe(true);
    expect(card.hidden).toBe(true);
    stage(1, "Setup");
    expect(button.hidden).toBe(true);
    stage(2, "Work");
    expect(button.hidden).toBe(false);
    expect(requests).toEqual([]);

    fireEvent.click(button);
    await settled();
    expect(document.getElementById("subpage-title")?.textContent).toBe(
      "Workspace changes",
    );
    expect(document.getElementById("bento-ctx-card")?.hidden).toBe(true);
    expect(card.hidden).toBe(false);
    expect(requests).toEqual([root, `${root}/a1b2/0`]);

    const list = () => card.querySelector(".file-list")!;
    const select = (index: number) => fireEvent.click(list().children[index]!);
    expect(
      Array.from(list().children).map(
        (row) => row.firstElementChild?.textContent,
      ),
    ).toEqual(["M", "A", "D"]);
    expect(card.querySelector(".add")?.children[1]?.textContent).toBe("new");
    expect(card.querySelector(".del")?.children[1]?.textContent).toBe("old");

    list().scrollTop = 60;
    fireEvent.scroll(list());
    select(1);
    await settled();

    const hunk = card.querySelector(".diff-hunk")!;
    fireEvent.click(hunk.querySelector(".pill-btn")!);
    expect(hunk.children.length).toBe(551);
    expect(list().scrollTop).toBe(60);

    const preview = card.querySelector(".diff-box") as HTMLElement;
    const refresh = document.getElementById("btn-refresh-changes")!;
    const beforeManual = requests.length;
    preview.scrollTop = 730;
    preview.focus();
    fireEvent.click(refresh);
    expect(card.querySelector(".diff-hunk")).toBe(hunk);
    await settled();
    expect(requests.slice(beforeManual)).toEqual([root]);
    expect(document.getElementById("btn-refresh-changes")).toBe(refresh);
    expect(card.querySelector(".diff-hunk")).toBe(hunk);
    expect(hunk.children.length).toBe(551);
    expect(document.activeElement).toBe(preview);
    expect(preview.scrollTop).toBe(730);
    expect(list().scrollTop).toBe(60);

    hold = true;
    select(0);
    hold = false;
    select(2);
    await settled();
    delayed?.();
    await settled();
    expect(card.querySelector(".diff-hunk-head")!.textContent).toMatch(
      /Binary files/,
    );

    const focused = list().children[2] as HTMLElement;
    focused.focus();
    const beforeRefresh = requests.length;
    stage(3, "Exit");
    stage(4, "Exit");
    MockEventSource.current!.emit("sync", {
      type: "run",
      ownerId: "owner",
      seq: 5,
      running: false,
    });
    expect(requests.length).toBe(beforeRefresh);

    // Debounced 150ms timer fires once
    act(() => {
      vi.advanceTimersByTime(150);
    });
    stage(6, "Exit");
    stage(7, "Exit");
    await settled();
    expect(requests.slice(beforeRefresh)).toEqual([root]);

    // Queued follow-up fires after another 150ms
    act(() => {
      vi.advanceTimersByTime(150);
    });
    await settled();
    expect(requests.slice(beforeRefresh)).toEqual([root, root]);
    expect(list().children[2]).toBe(focused);
    expect(document.activeElement).toBe(focused);
    expect(list().scrollTop).toBe(60);
    expect(button.hidden).toBe(false);
    expect(card.querySelector(".diff-file-head-path")?.textContent).toBe(
      "gone.png",
    );

    hold = true;
    select(1);
    stage(8, "Exit");
    stage(9);
    delayed?.();
    await settled();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(button.hidden).toBe(true);
    expect(card.hidden).toBe(true);
    expect(card.children.length).toBe(0);
    expect(document.getElementById("bento-pane")?.hidden).toBe(true);
  });

  function openWorktreeDiff(width = 1024) {
    const pending: Array<{
      url: string;
      signal?: AbortSignal | null;
      reply: (data: object, status?: number) => Promise<void>;
    }> = [];

    handle = bootApp({
      autoBootstrap: false,
      innerWidth: width,
      fetch: (url, init) =>
        new Promise<Response>((resolve) => {
          pending.push({
            url,
            signal: init?.signal,
            async reply(data, status = 200) {
              resolve(
                jsonResponse({ sessionId: url.split("/")[3], ...data }, status),
              );
              await handle!.flush();
            },
          });
        }),
    });

    const showWorktree = (sessionId: string) => {
      act(() => {
        showSessionSnapshot(
          makeSnapshot({
            sessionId,
            ownerId: "owner",
            docket: {
              title: "Worktree",
              stage: "Exit",
              status: "Active",
              presentation: {
                id: "flow",
                revision: 1,
                stage: "exit",
                status: "active",
                summary: "Exit",
                repository: "/repo",
                directory: "/repo",
                customDirectory: false,
                base: "main",
                baseCommit: "abcdef123456",
                primaryAction: { id: "finish", label: "Finish" },
                actions: ["changes"],
              },
            },
          }),
        );
      });
    };

    showWorktree("session");
    act(() => setSubpageOpen(true, true));
    const card = document.getElementById("bento-diff-card")!;

    return {
      card,
      pending,
      showWorktree,
      take(suffix = "", sessionId = "session") {
        const request = pending.shift();
        expect(request).toBeTruthy();
        expect(request!.url).toBe(
          `/api/sessions/${sessionId}/worktree/changes${suffix}`,
        );
        return request!;
      },
      refresh: () =>
        fireEvent.click(document.getElementById("btn-refresh-changes")!),
      list: () => card.querySelector(".file-list")!,
      preview: () => card.querySelector(".diff-box") as HTMLElement,
      report: (snapshot: string, ...paths: string[]) => ({
        snapshot,
        files: paths.map((path) => ({
          path,
          kind: "modified",
          added: 1,
          removed: 0,
        })),
      }),
    };
  }

  it("refresh follows the latest selection and preserves expanded lines across reordered snapshots", async () => {
    const wt = openWorktreeDiff();
    const initial = wt.report("a1", "one", "two");
    await wt.take().reply(initial);
    await wt.take("/a1/0").reply({ snapshot: "a1", index: 0, patch: "+first" });

    wt.refresh();
    const scan = wt.take();
    const row = wt.list().children[1] as HTMLButtonElement;
    fireEvent.click(row);
    const patch = wt.take("/a1/1");
    expect(scan.signal?.aborted).toBe(false);
    await scan.reply(initial);
    expect(patch.signal?.aborted).toBe(false);
    expect(wt.pending.length).toBe(0);
    await patch.reply({
      snapshot: "a1",
      index: 1,
      patch: "@@ lines @@\n" + "+old\n".repeat(700),
    });

    wt.refresh();
    const next = wt.take();
    fireEvent.click(
      wt.card.querySelector(".diff-hunk")!.querySelector(".pill-btn")!,
    );
    wt.list().scrollTop = 42;
    fireEvent.scroll(wt.list());
    wt.preview().scrollTop = 730;
    row.focus();
    await next.reply(wt.report("b2", "two", "one"));

    expect(wt.card.querySelector(".diff-hunk")).toBeNull();
    expect(wt.list().children[0]).toBe(row);
    expect(wt.list().children[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(wt.list().children[0]);
    expect(wt.list().scrollTop).toBe(42);

    const updated = wt.take("/b2/0");
    // Reused button click for the already-selected file must not trigger any fetch
    fireEvent.click(row);
    expect(wt.pending.length).toBe(0);

    wt.preview().focus();
    await updated.reply({
      snapshot: "b2",
      index: 0,
      patch: "@@ lines @@\n" + "+updated\n".repeat(700),
    });
    expect(wt.card.querySelector(".diff-hunk")?.children.length).toBe(701);
    expect(wt.card.querySelector(".add")?.children[1]?.textContent).toBe(
      "updated",
    );
    expect(document.activeElement).toBe(wt.preview());
    expect(wt.preview().scrollTop).toBe(730);
    const jump = wt.preview().querySelector(".diff-jump")!;
    expect(jump.textContent).toBe("Back to top");
    fireEvent.click(jump);
    expect(wt.preview().scrollTop).toBe(0);

    wt.refresh();
    await wt.take().reply(wt.report("c3", "one"));
    await wt.take("/c3/0").reply({
      snapshot: "c3",
      index: 0,
      patch: "@@ lines @@\n" + "+one\n".repeat(700),
    });
    expect(wt.card.querySelector(".diff-file-head-path")?.textContent).toBe(
      "one",
    );
    expect(wt.card.querySelector(".diff-hunk")?.children.length).toBe(501);
    expect(wt.preview().scrollTop).toBe(0);
  });

  it("refresh keeps the last good report on failure and retries only failed or expired patches", async () => {
    const wt = openWorktreeDiff(390);
    const initial = wt.report("a1", "one");
    await wt.take().reply(initial);
    await wt.take("/a1/0").reply({
      snapshot: "a1",
      index: 0,
      patch: "@@ old @@\n+old",
    });

    const hunk = wt.card.querySelector(".diff-hunk")!;
    vi.spyOn(hunk, "getBoundingClientRect").mockReturnValue({
      height: 1234,
    } as DOMRect);
    document.documentElement.scrollTop = 212;

    wt.refresh();
    await wt.take().reply({}, 500);
    expect(wt.card.querySelector(".w-title")!.textContent).toMatch(
      /Refresh to retry/,
    );
    expect(wt.card.querySelector(".diff-hunk")).toBe(hunk);

    wt.refresh();
    await wt.take().reply(initial);
    expect(wt.card.querySelector(".w-title")!.textContent).toMatch(
      /1 file changed/,
    );
    expect(wt.card.querySelector(".diff-hunk")).toBe(hunk);
    expect(document.documentElement.scrollTop).toBe(212);
    expect(wt.pending.length).toBe(0);

    const next = wt.report("b2", "one");
    wt.refresh();
    await wt.take().reply(next);
    expect(wt.card.querySelector(".diff-hunk")).toBeNull();
    expect(
      (wt.preview().children[1] as HTMLElement).style.getPropertyValue(
        "height",
      ),
    ).toBe("1234px");
    expect(wt.preview().querySelector(".w-sub")?.textContent).toBe(
      "Loading diff…",
    );

    await wt.take("/b2/0").reply({}, 409);
    expect(wt.preview().querySelector(".w-empty")!.textContent).toMatch(
      /expired/,
    );

    wt.refresh();
    await wt.take().reply(next);
    await wt.take("/b2/0").reply({ snapshot: "a1", index: 0, patch: "+wrong" });
    expect(wt.preview().querySelector(".w-empty")!.textContent).toMatch(
      /Refresh to retry/,
    );

    wt.refresh();
    await wt.take().reply(next);
    await wt.take("/b2/0").reply({
      snapshot: "b2",
      index: 0,
      patch: "@@ new @@\n+new",
    });
    expect(wt.card.querySelector(".add")?.children[1]?.textContent).toBe("new");

    wt.refresh();
    await wt.take().reply(wt.report("c3", "one"));
    const stale = wt.take("/c3/0");
    wt.refresh();
    await wt.take().reply(wt.report("d4"));
    expect(stale.signal?.aborted).toBe(true);
    await stale.reply({ snapshot: "c3", index: 0, patch: "+late" });
    expect(wt.card.querySelector(".diff-split")).toBeNull();
    expect(wt.card.querySelector(".w-title")!.textContent).toMatch(
      /No changes/,
    );
    expect(wt.pending.length).toBe(0);
  });

  it("ignores superseded requests across snapshots and sessions with matching IDs", async () => {
    const wt = openWorktreeDiff();
    const initial = wt.report("a1", "one", "two");
    await wt.take().reply(initial);
    const old = wt.take("/a1/0");

    wt.refresh();
    const scan = wt.take();
    fireEvent.click(wt.list().children[1]!);
    const switched = wt.take("/a1/1");

    await scan.reply(wt.report("b2", "two", "one"));
    const latest = wt.take("/b2/0");
    expect(switched.signal?.aborted).toBe(true);
    await latest.reply({
      snapshot: "b2",
      index: 0,
      patch: "@@ new @@\n+current",
    });
    await switched.reply({}, 409);
    await old.reply({ snapshot: "a1", index: 0, patch: "+late" });
    expect(wt.card.querySelector(".add")?.children[1]?.textContent).toBe(
      "current",
    );

    wt.refresh();
    const workspace = wt.take();
    wt.showWorktree("another");
    act(() => setSubpageOpen(true, true));
    expect(workspace.signal?.aborted).toBe(true);

    await wt.take("", "another").reply(wt.report("b2", "two", "one"));
    await wt.take("/b2/0", "another").reply({
      snapshot: "b2",
      index: 0,
      patch: "@@ other @@\n+other",
    });
    await workspace.reply(initial);
    expect(wt.card.querySelector(".add")?.children[1]?.textContent).toBe(
      "other",
    );
    expect(wt.pending.length).toBe(0);
  });

  it("groups repository main and worktree sessions in a tree with badges and changed-file excerpts", async () => {
    const wtSnap = makeSnapshot({
      sessionId: "wt-auth",
      ownerId: "owner-wt",
      workspace: "axiom",
      repository: "/projects/axiom",
      worktreeRole: "worktree",
      docket: {
        title: "Worktree Flow",
        stage: "Work",
        status: "Working in isolation",
        presentation: {
          id: "flow-auth",
          revision: 1,
          stage: "work",
          status: "active",
          summary: "Working in isolation",
          repository: "/projects/axiom",
          directory: "/state/flow-data",
          customDirectory: false,
          base: "main",
          baseCommit: "abcdef123456",
          primaryAction: { id: "ready", label: "Send to main" },
          actions: ["status", "changes", "discard"],
        },
      },
    });
    const requests: string[] = [];
    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 1280,
      fetch: async (url) => {
        requests.push(url);
        if (url.includes("/api/sessions/wt-auth/worktree/changes")) {
          return jsonResponse({
            sessionId: "wt-auth",
            snapshot: "s1",
            files: [
              {
                path: "src/auth/login.ts",
                kind: "modified",
                added: 12,
                removed: 3,
              },
              {
                path: "src/auth/token.ts",
                kind: "created",
                added: 40,
                removed: 0,
              },
              {
                path: "assets/logo.png",
                kind: "modified",
                added: null,
                removed: null,
              },
              { path: "src/legacy.ts", kind: "deleted", added: 0, removed: 20 },
              { path: "README.md", kind: "modified", added: 1, removed: 1 },
            ],
          });
        }
        if (url.includes("/api/sessions/wt-billing/worktree/changes")) {
          return jsonResponse({
            sessionId: "wt-billing",
            snapshot: "s2",
            files: [],
          });
        }
        return jsonResponse(structuredClone(wtSnap));
      },
    });

    act(() => {
      useBridgeStore.setState({
        sessionsLoaded: true,
        sessions: [
          makeSessionSummary({
            id: "wt-auth",
            title: "Auth refactor",
            workspace: "checkout",
            repository: "/projects/axiom",
            worktreeRole: "worktree",
            live: true,
            docket: wtSnap.docket,
            coordination: {
              role: "worktree",
              behindMain: 2,
              mergeStatus: "clean",
              pathOverlaps: 0,
              pendingReadyForMain: 0,
              pendingTotal: 0,
              subscribedCount: 1,
              declinedCount: 0,
              subscriptions: ["main"],
              declined: [],
            },
          }),
          makeSessionSummary({
            id: "wt-billing",
            title: "Billing conflict",
            workspace: "checkout",
            repository: "/projects/axiom",
            worktreeRole: "worktree",
            live: true,
            docket: wtSnap.docket,
            coordination: {
              role: "worktree",
              behindMain: 1,
              mergeStatus: "conflict",
              conflictFiles: ["src/pay.ts"],
              pathOverlaps: 1,
              pendingReadyForMain: 0,
              pendingTotal: 0,
              subscribedCount: 0,
              declinedCount: 0,
              subscriptions: [],
              declined: [],
            },
          }),
          makeSessionSummary({
            id: "main-1",
            title: "Main repo",
            workspace: "axiom",
            repository: "/projects/axiom",
            worktreeRole: "main",
            runtime: "docker",
            live: true,
            coordination: {
              role: "main",
              pathOverlaps: 0,
              pendingReadyForMain: 1,
              pendingTotal: 1,
              subscribedCount: 0,
              declinedCount: 0,
              subscriptions: [],
              declined: [],
            },
          }),
        ],
      });
    });

    const list = document.getElementById("session-list")!;
    expect(list.querySelectorAll(".ws-group").length).toBe(1);
    expect(list.querySelector(".ws-name")?.textContent).toBe("axiom");
    expect(list.querySelector(".ws-count")?.textContent).toBe("3");

    // Main session is promoted to the top of its repo tree ahead of indented worktrees
    const rows = Array.from(
      list.querySelectorAll<HTMLElement>(".session-item"),
    );
    expect(rows.map((r) => r.querySelector(".s-name")?.textContent)).toEqual([
      "Main repo",
      "Auth refactor",
      "Billing conflict",
    ]);
    expect(rows[0]!.querySelector(".s-role-tag")?.textContent).toBe("main");
    expect(rows[0]!.querySelector(".s-coord-pill.ready")?.textContent).toBe(
      "1 ready",
    );
    expect(rows[0]!.dataset.state).toBe("attention");

    expect(rows[1]!.dataset.worktreeChild).toBe("true");
    expect(rows[1]!.querySelector(".s-coord-pill.behind")?.textContent).toBe(
      "↓2",
    );
    expect(rows[2]!.dataset.worktreeChild).toBe("true");
    expect(rows[2]!.querySelector(".s-coord-pill.conflict")?.textContent).toBe(
      "conflict (1)",
    );
    expect(rows[2]!.dataset.state).toBe("attention");

    // Attention counter counts main (1 ready) + billing worktree (conflict) = 2
    expect(document.getElementById("filter-attn-count")?.textContent).toBe("2");

    // Each row shows its runtime as an icon in place of a status dot.
    const runtime = (row: HTMLElement) =>
      row.querySelector<HTMLElement>(".s-runtime");
    expect(runtime(rows[0]!)?.dataset.runtime).toBe("docker");
    expect(runtime(rows[0]!)?.title).toBe("Docker session");
    expect(runtime(rows[0]!)?.textContent).toBe("Docker");
    expect(runtime(rows[1]!)?.dataset.runtime).toBe("local");
    expect(runtime(rows[1]!)?.title).toBe("Host session");
    expect(runtime(rows[1]!)?.textContent).toBe("Host");
    expect(rows.every((row) => row.querySelector(".s-runtime svg"))).toBe(true);
    expect(list.querySelector(".s-dot")).toBeNull();

    // Worktree rows list their first changed files instead of a Diff button.
    await act(async () => {
      await handle!.flush();
    });
    expect(list.querySelector(".s-diff-btn")).toBeNull();
    const excerpt = list.querySelector<HTMLButtonElement>(
      'button.s-changes[aria-label="Changes in Auth refactor: 5 files"]',
    )!;
    expect(excerpt).toBeTruthy();
    expect(
      Array.from(excerpt.querySelectorAll<HTMLElement>(".s-change")).map(
        (line) => [
          line.dataset.kind,
          line.querySelector(".s-change-mark")?.textContent,
          line.querySelector(".s-change-name")?.textContent,
          line.querySelector(".s-change-stat")?.textContent,
          line.title,
        ],
      ),
    ).toEqual([
      ["modified", "M", "login.ts", "+12 −3", "src/auth/login.ts"],
      ["created", "A", "token.ts", "+40 −0", "src/auth/token.ts"],
      ["modified", "M", "logo.png", "bin", "assets/logo.png"],
    ]);
    expect(excerpt.querySelector(".s-change-more")?.textContent).toBe(
      "+2 more",
    );
    // A worktree without changes shows no excerpt.
    expect(
      requests.some((u) =>
        u.includes("/api/sessions/wt-billing/worktree/changes"),
      ),
    ).toBe(true);
    expect(list.querySelectorAll("button.s-changes").length).toBe(1);

    // The excerpt switches to the worktree and opens its Changes view.
    await act(async () => {
      fireEvent.click(excerpt);
      await handle!.flush();
    });
    expect(useBridgeStore.getState().activeId).toBe("wt-auth");
    expect(useUiStore.getState().changesOpen).toBe(true);
  });

  it("shows Main workbench strip on main sessions with ready deliveries and dispatches accept/inbox/undo", async () => {
    const commands: string[] = [];
    const mainSnap = makeSnapshot({
      sessionId: "main-sess",
      ownerId: "owner-main",
      repository: "/projects/axiom",
      worktreeRole: "main",
      seq: 0,
      running: false,
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url.endsWith("/commands") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { text: string };
          commands.push(body.text);
          return jsonResponse({ output: `OK: ${body.text}` });
        }
        return jsonResponse(structuredClone(mainSnap));
      },
    });

    await act(async () => {
      await selectSession("main-sess");
      useBridgeStore.getState().setOnline(true);
    });

    const workbench = document.getElementById("main-workbench-strip")!;
    expect(workbench.hidden).toBe(true);

    act(() => {
      MockEventSource.current!.emit("sync", {
        type: "coordination",
        ownerId: "owner-main",
        seq: 1,
        coordination: {
          role: "main",
          pathOverlaps: 0,
          pendingReadyForMain: 2,
          pendingTotal: 2,
          subscribedCount: 0,
          declinedCount: 0,
          subscriptions: [],
          declined: [],
        },
      });
    });

    expect(workbench.hidden).toBe(false);
    expect(document.getElementById("main-workbench-summary")?.textContent).toBe(
      "2 worktrees ready for main",
    );

    fireEvent.click(document.getElementById("btn-main-inbox")!);
    await handle.flush();
    fireEvent.click(document.getElementById("btn-main-accept")!);
    await handle.flush();
    fireEvent.click(document.getElementById("btn-main-undo")!);
    await handle.flush();
    expect(commands).toEqual([
      "/worktree inbox",
      "/worktree accept",
      "/worktree undo",
    ]);
    expect(document.getElementById("command-output")?.textContent).toBe(
      "OK: /worktree undo",
    );
  });
});
