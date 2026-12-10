import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { selectSession, setSessionDirectory } from "../api/sync.ts";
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

describe("Task DAG visualizer, sidebar rows, and ephemeral run failures", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
  });

  it("lists tasks by id with goals and live state, switches graphs, moves selection with arrow keys, and follows live sync", async () => {
    const longCjkLabel = "分析任务依赖图拓扑结构排序算法实现";
    const snap = makeSnapshot({
      sessionId: "session",
      title: "DAG Test",
      workspace: "axiom",
      model: "gpt-5.4",
      ownerId: "owner",
      seq: 1,
      graphs: [
        {
          id: "g1",
          status: "running",
          nodes: [
            {
              id: "a",
              label: longCjkLabel,
              status: "completed",
              dependsOn: ["missing_dep"],
              summary: "## Done\n\n- Layered the graph",
            },
            {
              id: "b",
              label: "Node B",
              status: "running",
              dependsOn: ["a"],
            },
            {
              id: "c",
              label: "Node C",
              status: "blocked",
              dependsOn: ["a", "b"],
            },
            {
              id: "d",
              label: "Node D",
              status: "failed",
              dependsOn: [],
              error: "Timeout",
              summary: "Partial output",
            },
          ],
        },
        {
          id: "g2",
          status: "completed",
          nodes: [
            {
              id: "x",
              label: "Second graph task",
              status: "completed",
              dependsOn: [],
              summary: "All done",
            },
          ],
        },
      ],
    });

    handle = bootApp({
      autoBootstrap: false,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("session");
    });

    const dagCard = document.getElementById("bento-dag-card")!;
    const tabs = dagCard.querySelectorAll(".dag-graph-tab");
    expect(tabs.length).toBe(2);
    expect(tabs[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(tabs[0]?.textContent).toBe("#1 Running");
    expect(tabs[1]?.textContent).toBe("#2 Done");

    const list = dagCard.querySelector<HTMLElement>(
      '[data-dag-node-list="true"]',
    )!;
    const row = (id: string) =>
      list.querySelector<HTMLButtonElement>(`[data-node-id="${id}"]`)!;
    expect(
      Array.from(list.querySelectorAll("[data-node-id]")).map(
        (el) => (el as HTMLElement).dataset.kind,
      ),
    ).toEqual(["done", "run", "wait", "fail"]);
    expect(row("a").textContent).toContain(longCjkLabel);
    expect(row("a").textContent).toContain("Done");
    expect(row("c").textContent).toContain("Waiting on b");
    expect(row("d").textContent).toContain("Task failed · Timeout");

    // The failed task is selected first; its detail shows the error and output.
    const detail = () => dagCard.querySelector(".dag-inspector-pane")!;
    expect(row("d").getAttribute("aria-current")).toBe("true");
    expect(detail().querySelector("h3")?.textContent).toBe("d");
    expect(detail().textContent).toContain("Timeout");
    expect(detail().textContent).toContain("Partial output");

    // Arrow keys move through the list.
    fireEvent.keyDown(row("d"), { key: "ArrowUp" });
    expect(row("c").getAttribute("aria-current")).toBe("true");
    expect(detail().querySelector("h3")?.textContent).toBe("c");
    expect(detail().textContent).toContain("Starts after 1 task finishes.");
    expect(
      Array.from(detail().querySelectorAll(".dag-dep-chip")).map(
        (chip) => chip.textContent,
      ),
    ).toEqual(["a", "b"]);
    fireEvent.click(detail().querySelector(".dag-dep-chip")!);
    expect(detail().querySelector("h3")?.textContent).toBe("a");
    expect(detail().querySelector("li")?.textContent).toBe("Layered the graph");

    fireEvent.click(tabs[1]!);
    expect(
      dagCard
        .querySelectorAll(".dag-graph-tab")[1]
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(list.querySelectorAll("[data-node-id]").length).toBe(1);
    expect(detail().querySelector("h3")?.textContent).toBe("x");

    MockEventSource.current!.emit("sync", {
      ownerId: "owner",
      seq: 2,
      type: "graphs",
      graphs: [
        {
          id: "g2",
          status: "completed",
          nodes: [
            {
              id: "x",
              label: "Second graph task",
              status: "completed",
              dependsOn: [],
              summary: "Updated live",
            },
          ],
        },
      ],
    });
    expect(detail().textContent).toContain("Updated live");
    expect(row("x").textContent).toContain("Updated live");
  });

  it("renders single-row tree items with a status dot and a worktree or branch ref", () => {
    handle = bootApp({ autoBootstrap: false });
    act(() => {
      setSessionDirectory([
        makeSessionSummary({
          id: "20261212-wt-work",
          title: "Worktree session",
          workspace: "axiom",
          running: true,
          live: true,
          tuiAttached: true,
          pendingCount: 0,
          docket: { title: "Worktree Flow", stage: "Work", status: "Active" },
        }),
        makeSessionSummary({
          id: "20261212-branch",
          title: "Branch session",
          workspace: "axiom",
          branch: "feat/rewind",
          running: false,
          live: true,
          tuiAttached: false,
          pendingCount: 0,
        }),
        makeSessionSummary({
          id: "20261212-plain",
          title: "Plain session",
          workspace: "axiom",
          running: false,
          live: false,
          tuiAttached: false,
          pendingCount: 0,
        }),
      ]);
    });

    const list = document.getElementById("session-list")!;
    expect(list.querySelector(".ws-name")?.textContent).toBe("axiom");
    const rows = list.querySelectorAll<HTMLElement>(".session-item");
    expect(rows.length).toBe(3);

    const [workRow, branchRow, plainRow] = Array.from(rows);
    expect(workRow!.querySelector(".s-name")?.textContent).toBe(
      "Worktree session",
    );
    expect(workRow!.dataset.state).toBe("running");
    expect(workRow!.querySelector(".s-branch")?.className).toBe(
      "s-branch worktree",
    );
    // No ref from this host: the worktree shows as an icon with a tooltip.
    expect(workRow!.querySelector(".s-branch-name")).toBeNull();
    expect(workRow!.querySelector(".s-branch")?.getAttribute("title")).toBe(
      "Worktree Flow · Work · Active",
    );
    expect(workRow!.querySelector(".s-badge")?.textContent).toBe("Running");

    expect(branchRow!.querySelector(".s-branch")?.className).toBe("s-branch");
    expect(branchRow!.querySelector(".s-branch-name")?.textContent).toBe(
      "feat/rewind",
    );
    expect(branchRow!.dataset.state).toBe("live");

    expect(plainRow!.querySelector(".s-name")?.textContent).toBe(
      "Plain session",
    );
    expect(plainRow!.querySelector(".s-branch")).toBeNull();
    expect(plainRow!.querySelector(".s-time")).toBeTruthy();
    expect(plainRow!.dataset.state).toBe("idle");
  });

  it("renders ephemeral run failures inline in the stream with dismiss and auto-clear", async () => {
    const detail =
      "HTTP 429 from https://api.openai.com/v1/responses: rate_limit_exceeded";
    const snap = makeSnapshot({
      sessionId: "20261212-fail",
      ownerId: "owner",
      seq: 2,
      running: false,
      failure: { reason: "provider_error", message: detail },
      entries: [
        {
          id: "u_1",
          kind: "user",
          origin: "desktop",
          ts: "2026-12-12T00:00:00.000Z",
          text: "hello",
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("20261212-fail");
    });

    expect(document.getElementById("m-banners")!.children.length).toBe(0);
    const stream = document.getElementById("m-stream")!;
    const callout = stream.querySelector(".run-failure")!;
    expect(stream.lastElementChild).toBe(callout);
    expect(callout.className).toBe("run-failure");
    expect(callout.getAttribute("role")).toBe("alert");
    expect(callout.querySelector(".run-failure-title")?.textContent).toBe(
      "Run failed",
    );
    expect(callout.querySelector(".run-failure-badge")?.textContent).toBe(
      "Provider error",
    );
    expect(callout.querySelector(".run-failure-detail")?.textContent).toBe(
      detail,
    );

    // Dismiss stays dismissed across re-renders.
    fireEvent.click(callout.querySelector(".run-failure-dismiss")!);
    expect(stream.querySelector(".run-failure")).toBeNull();

    // Dismissal applies only to previous run, even if same error repeats.
    const source = MockEventSource.current!;
    source.emit("sync", {
      type: "run",
      ownerId: "owner",
      seq: 3,
      running: true,
    });
    source.emit("sync", {
      type: "run",
      ownerId: "owner",
      seq: 4,
      running: false,
      failure: { reason: "provider_error", message: detail },
    });
    expect(stream.querySelector(".run-failure")).toBeTruthy();

    // Starting a new run clears failure; empty_response renders neutral status.
    source.emit("sync", {
      type: "run",
      ownerId: "owner",
      seq: 5,
      running: true,
    });
    expect(stream.querySelector(".run-failure")).toBeNull();
    source.emit("sync", {
      type: "run",
      ownerId: "owner",
      seq: 6,
      running: false,
      failure: {
        reason: "empty_response",
        message: "Model returned an empty response.",
      },
    });
    const neutral = stream.querySelector(".run-failure")!;
    expect(neutral.className).toBe("run-failure neutral");
    expect(neutral.getAttribute("role")).toBe("status");
    expect(neutral.querySelector(".run-failure-title")?.textContent).toBe(
      "Empty response",
    );
    expect(neutral.querySelector(".run-failure-badge")).toBeNull();
    expect(neutral.querySelector(".run-failure-detail")?.textContent).toBe(
      "Model returned an empty response.",
    );
  });

  it("DAG card renders rich task metadata, blockers, dependencies, messages, and specs", async () => {
    const snap = makeSnapshot({
      sessionId: "20261213-dag",
      ownerId: "owner",
      seq: 1,
      running: true,
      graphs: [
        {
          id: "graph_9",
          status: "running",
          persistenceError: "journal write failed",
          nodes: [
            {
              id: "t1",
              label: "Inspect protocol",
              status: "completed",
              dependsOn: [],
              deliverable: "Protocol summary",
              summary: "Checked all task fields",
              evidence: {
                artifacts: [
                  {
                    path: "packages/bridge/src/protocol.ts",
                    revision: "1234567890ab",
                  },
                ],
                checks: [
                  {
                    command: "npm run typecheck",
                    cwd: "packages/bridge",
                    exitCode: 0,
                  },
                ],
              },
            },
            {
              id: "t2",
              label: "Upgrade WebUI DAG card…",
              goal: "Upgrade WebUI DAG card with full TUI parity",
              status: "running",
              dependsOn: ["t1"],
              deliverable: "Structured DAG inspector",
              inputs: ["packages/bridge/web/app.js"],
              writeScope: [
                "packages/bridge/web/app.js",
                "packages/bridge/web/app.css",
              ],
              acceptance: ["Shows blocker and dependencies"],
              retryId: "r2",
              previousError: "Timed out on attempt 1",
              blocker: {
                id: "b1",
                question: "Confirm default collapsed state?",
                status: "needs_reply",
              },
              messages: [
                { id: "m2", status: "queued", preview: "Keep layout compact" },
                {
                  id: "m1",
                  status: "delivered",
                  preview: "Earlier guidance",
                  replyTo: { id: "b0", question: "Which layout?" },
                  previousAttempt: true,
                },
              ],
              summary: "Rendering structured inspector sections",
            },
            {
              id: "t3",
              label: "Verify build",
              status: "blocked",
              dependsOn: ["t1", "t2"],
            },
          ],
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("20261213-dag");
    });

    const card = document.getElementById("bento-dag-card")!;
    expect(card.querySelector(".dag-id-pill")?.textContent).toBe("graph_9");
    expect(
      card
        .querySelector('[role="img"][aria-label$="tasks done"]')
        ?.getAttribute("aria-label"),
    ).toBe("1 of 3 tasks done");
    const pills = Array.from(card.querySelectorAll("[data-dag-jump]")).map(
      (pill) => pill.textContent,
    );
    expect(pills).toEqual(["1 waiting for parent", "1 running · 1 queued"]);
    expect(card.querySelector(".dag-callout.danger")?.textContent).toContain(
      "journal write failed",
    );

    // The task waiting for its parent is selected first.
    const inspector = card.querySelector(".dag-inspector-pane")!;
    expect(inspector.querySelector("h3")?.textContent).toBe("t2");
    const inspectorText = inspector.textContent ?? "";
    expect(inspectorText).toContain("Waiting for parent");
    expect(inspectorText).toContain(
      "Upgrade WebUI DAG card with full TUI parity",
    );
    expect(inspectorText).toContain("Retried");
    expect(inspectorText).toContain("Structured DAG inspector");
    expect(
      inspector.querySelector(".question-card .card-title")?.textContent,
    ).toBe("Confirm default collapsed state?");
    expect(inspectorText).toContain("Keep layout compact");
    expect(inspectorText).toContain("Which layout?");
    expect(inspectorText).toContain("Delivered · previous attempt");
    const foldLabels = Array.from(
      inspector.querySelectorAll(".inspector-action-label"),
    ).map((el) => el.textContent);
    expect(foldLabels).toEqual([
      "Acceptance",
      "Write scope",
      "Inputs",
      "Previous attempt",
    ]);
    expect(inspectorText).toContain("Task failed · Timed out on attempt 1");
    const scopeRow = Array.from(
      inspector.querySelectorAll<HTMLButtonElement>(".inspector-action-btn"),
    ).find((btn) => btn.textContent?.includes("Write scope"))!;
    expect(scopeRow.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(scopeRow);
    expect(scopeRow.getAttribute("aria-expanded")).toBe("true");

    // The question pill jumps to the waiting task; the dependency chip opens its parent.
    fireEvent.click(inspector.querySelector(".dag-dep-chip")!);
    const upstream = card.querySelector(".dag-inspector-pane")!;
    expect(upstream.querySelector("h3")?.textContent).toBe("t1");
    expect(upstream.textContent).toContain("Acceptance evidence");
    expect(upstream.textContent).toContain("1 check passed · 1 file");
    expect(upstream.textContent).toContain("npm run typecheck");
    expect(upstream.textContent).toContain("packages/bridge/src/protocol.ts");
    fireEvent.click(card.querySelector('[data-dag-jump="reply"]')!);
    expect(card.querySelector(".dag-inspector-pane h3")?.textContent).toBe(
      "t2",
    );
  });

  it("shows parent messages in the DAG detail and switches sessions when clicking sidebar rows", async () => {
    const snapshots: Record<string, ReturnType<typeof makeSnapshot>> = {
      a: makeSnapshot({
        ownerId: "owner-a",
        sessionId: "a",
        seq: 1,
        title: "Session A",
        workspace: "axiom",
        entries: [
          {
            id: "e-a",
            kind: "user",
            origin: "desktop",
            ts: "2026-01-01T00:00:00Z",
            text: "From session A",
          },
        ],
        graphs: [
          {
            id: "graph_msg",
            status: "running",
            nodes: [
              {
                id: "t1",
                label: "Worker with messages",
                status: "running",
                dependsOn: [],
                messages: [
                  { id: "m1", status: "delivered", preview: "First note" },
                  { id: "m2", status: "queued", preview: "Second note" },
                ],
              },
            ],
          },
        ],
      }),
      b: makeSnapshot({
        ownerId: "owner-b",
        sessionId: "b",
        seq: 1,
        title: "Session B",
        workspace: "axiom",
        entries: [
          {
            id: "e-b",
            kind: "user",
            origin: "desktop",
            ts: "2026-01-01T00:00:00Z",
            text: "From session B",
          },
        ],
        graphs: [],
      }),
    };

    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 1280,
      fetch: async (url) => {
        const m = /\/api\/sessions\/([^/]+)\/snapshot/.exec(url);
        const id = m && decodeURIComponent(m[1]!);
        return id && snapshots[id]
          ? jsonResponse(snapshots[id])
          : jsonResponse({ error: "Not found" }, 404);
      },
    });

    act(() => {
      setSessionDirectory([
        makeSessionSummary({ id: "a", title: "Session A", workspace: "axiom" }),
        makeSessionSummary({ id: "b", title: "Session B", workspace: "axiom" }),
      ]);
    });
    await act(async () => {
      await selectSession("a", "replace");
    });

    expect(document.getElementById("bento-dag-card")?.textContent).toContain(
      "Second note",
    );
    expect(document.getElementById("m-stream")?.textContent).toContain(
      "From session A",
    );

    const rows = document
      .getElementById("session-list")!
      .querySelectorAll(".session-item");
    expect(rows.length).toBe(2);
    fireEvent.click(rows[1]!);
    await handle.flush();

    expect(useBridgeStore.getState().activeId).toBe("b");
    expect(useTranscriptStore.getState().meta?.sessionId).toBe("b");
    expect(document.getElementById("m-stream")?.textContent).toContain(
      "From session B",
    );
  });

  it("keeps the wide Tasks tab, attention badge, failure lines, and the mobile detail sheet Escape behavior", async () => {
    const snap = makeSnapshot({
      sessionId: "split-session",
      title: "Split DAG",
      workspace: "axiom",
      model: "gpt-5.4",
      ownerId: "owner",
      seq: 1,
      telemetry: { inputTokens: 84_000, contextWindow: 200_000 },
      graphs: [
        {
          id: "f530b8c1c6d93b24",
          status: "failed",
          nodes: [
            {
              id: "t1",
              label: "修复文件写入竞争和非原子替换",
              status: "completed",
              dependsOn: [],
              summary: "Done",
            },
            {
              id: "t2",
              label: "修复长回答续写状态丢失",
              status: "failed",
              dependsOn: [],
              error: "lastSeq undefined",
            },
            {
              id: "t3",
              label: "优化多端离线增量同步",
              status: "completed",
              dependsOn: [],
            },
            {
              id: "t4",
              label: "验证双端并发写入一致性",
              status: "completed",
              dependsOn: [],
            },
            {
              id: "t5",
              label: "运行端到端集成回归测试",
              status: "failed",
              dependsOn: [],
            },
          ],
        },
      ],
    });

    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 1280,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("split-session");
    });

    fireEvent.click(document.getElementById("btn-toggle-bento")!);
    const pane = document.getElementById("bento-pane")!;
    expect(pane.hidden).toBe(false);
    expect(pane.dataset.wide).toBe("dag");

    // Tasks tab shows attention badge (2 failed) and Session tab shows 42% context
    const tasksTab = document.getElementById("btn-inspector-tasks")!;
    const sessionTab = document.getElementById("btn-inspector-session")!;
    expect(tasksTab.textContent).toContain("2");
    expect(sessionTab.textContent).toContain("42%");

    // Switching to Session collapses wide mode and reveals ContextCard
    fireEvent.click(sessionTab);
    expect(pane.dataset.wide).toBeUndefined();
    expect(document.getElementById("bento-ctx-card")?.hidden).toBe(false);
    expect(document.getElementById("bento-dag-card")?.hidden).toBe(true);

    // Switching back to Tasks restores wide split mode
    fireEvent.click(tasksTab);
    expect(pane.dataset.wide).toBe("dag");
    const dagCard = document.getElementById("bento-dag-card")!;
    expect(dagCard.hidden).toBe(false);

    // A flat graph is a plain list in submission order with failures spelled out.
    const rows = Array.from(
      dagCard.querySelectorAll<HTMLElement>("[data-node-id]"),
    );
    expect(rows.map((row) => row.dataset.nodeId)).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
    ]);
    expect(rows[1]?.textContent).toContain("Task failed · lastSeq undefined");
    expect(rows[4]?.textContent).toContain("Failed");
    expect(dagCard.querySelector('[data-dag-jump="fail"]')?.textContent).toBe(
      "2 failed",
    );
    expect(dagCard.textContent).toContain("Graph failed");

    // The bottom sheet closes on Escape before the pane does.
    act(() => {
      useUiStore.getState().setDagDetailSheetOpen(true);
    });
    const inspectorPane = dagCard.querySelector<HTMLElement>(
      ".dag-inspector-pane",
    )!;
    expect(inspectorPane.dataset.sheetOpen).toBe("true");
    expect(document.getElementById("btn-close-dag-sheet")).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(inspectorPane.dataset.sheetOpen).toBeUndefined();
    expect(pane.hidden).toBe(false);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(pane.hidden).toBe(true);
  });

  it("opens the detail as a bottom sheet when a task is tapped on a phone", async () => {
    const snap = makeSnapshot({
      sessionId: "dag-mobile",
      ownerId: "owner-mobile",
      graphs: [
        {
          id: "g-mobile",
          status: "running",
          nodes: [
            {
              id: "phone_task",
              label: "Check the sheet",
              status: "running",
              dependsOn: [],
            },
          ],
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 390,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("dag-mobile");
    });

    const dagCard = document.getElementById("bento-dag-card")!;
    const inspectorPane = dagCard.querySelector<HTMLElement>(
      ".dag-inspector-pane",
    )!;
    expect(inspectorPane.dataset.sheetOpen).toBeUndefined();
    fireEvent.click(dagCard.querySelector('[data-node-id="phone_task"]')!);
    expect(inspectorPane.dataset.sheetOpen).toBe("true");
    fireEvent.click(document.getElementById("btn-close-dag-sheet")!);
    expect(inspectorPane.dataset.sheetOpen).toBeUndefined();
  });

  it("renders the result as Markdown above the deliverable", async () => {
    const longDeliverable =
      "Implement issue 1 of UX audit in packages/harness/src/tools/files/ including tests. " +
      "write.ts + atomic_file.ts: new file must be published atomically without overwrite if external save races between missing check and publish. " +
      "Exercise with regression tests including deterministic new-file race.";
    const snap = makeSnapshot({
      sessionId: "dag-markdown",
      ownerId: "owner-md",
      graphs: [
        {
          id: "g-md",
          status: "completed",
          nodes: [
            {
              id: "safe_files",
              label: "修复文件写入竞争和非 UTF-8 文件的读取、写入、搜索保护",
              status: "completed",
              dependsOn: [],
              deliverable: longDeliverable,
              resultTruncated: true,
              transcript: "f530b8c1c6d93b24-safe_files.jsonl",
              summary:
                "已完成第 1 项修复。\n\n- `atomic_file.ts` 使用硬链接原子创建新文件。\n- `read.ts` 标记无效 UTF-8。",
            },
          ],
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("dag-markdown");
    });

    const inspector = document.querySelector(
      "#bento-dag-card .dag-inspector-pane",
    )!;
    const result = Array.from(inspector.querySelectorAll("section")).find(
      (section) => section.querySelector(".w-title")?.textContent === "Result",
    )!;
    expect(result.querySelector(".w-sub")?.textContent).toContain(
      "· truncated",
    );
    expect(result.textContent).toContain("f530b8c1c6d93b24-safe_files.jsonl");

    // The result renders parsed Markdown (list + inline code) instead of raw backticks.
    expect(result.querySelectorAll("li").length).toBe(2);
    expect(
      Array.from(result.querySelectorAll("code")).map((c) => c.textContent),
    ).toEqual(["atomic_file.ts", "read.ts"]);

    const deliverable = Array.from(inspector.querySelectorAll("section")).find(
      (section) => section.textContent?.startsWith("Deliverable"),
    )!;
    expect(deliverable.textContent).toContain(longDeliverable);
    expect(
      result.compareDocumentPosition(deliverable) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows real timing, live activity, readable provider errors, and worker slots", async () => {
    const now = Date.now();
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
    const snap = makeSnapshot({
      sessionId: "dag-live",
      ownerId: "owner-live",
      graphs: [
        {
          id: "0b54eb55bc717c5f",
          status: "running",
          createdAt: iso(-1_000_000),
          slots: 2,
          nodes: [
            {
              id: "provider_errors",
              label: "Find latent defects in provider error handling",
              status: "completed",
              dependsOn: [],
              startedAt: "2026-12-15T11:54:21.000Z",
              finishedAt: "2026-12-15T12:06:17.000Z",
              summary: "I found six latent defects and reproduced all six.",
            },
            {
              id: "interrupt_processes",
              label: "Find latent defects in interruption and cancellation",
              status: "failed",
              dependsOn: [],
              startedAt: "2026-12-15T11:54:21.000Z",
              finishedAt: "2026-12-15T12:12:06.000Z",
              error:
                'Child interrupt_processes ended with provider_error: Responses stream error: {"code":"insufficient_quota","message":"Claude Code: You\'ve hit your 5-hour limit · resets 12:30am (Asia/Taipei)","type":"usage_limit_reached"}. Transcript: 0b54eb55bc717c5f-interrupt_processes.jsonl',
            },
            {
              id: "env_compat",
              label: "Find latent defects in environment compatibility",
              status: "running",
              dependsOn: [],
              startedAt: iso(-125_000),
              model: "claude-opus-5-5",
              modelRequests: 13,
              turns: 12,
              outputTokens: 2210,
              toolCalls: 40,
              activity: [
                {
                  at: iso(-30_000),
                  kind: "read",
                  text: "Read 3 files · grep.ts, rg.ts, fs_utils.ts",
                },
                {
                  at: iso(-4_000),
                  kind: "exec",
                  text: "Check whether bwrap runs in this container",
                },
              ],
            },
            {
              id: "complete_results",
              label: "Fix long answer continuation",
              status: "running",
              dependsOn: [],
              startedAt: iso(-200_000),
              blocker: {
                id: "6b9ef879fe0fb7d7",
                question: "Should the parent update agent_continuity.test.ts?",
                status: "needs_reply",
                askedAt: iso(-45_000),
              },
            },
            {
              id: "file_tools",
              label: "Find latent defects in file tools",
              status: "ready",
              dependsOn: [],
            },
          ],
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("dag-live");
    });

    const dagCard = document.getElementById("bento-dag-card")!;
    const row = (id: string) =>
      dagCard.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
    expect(row("provider_errors").textContent).toContain("11m 56s");
    expect(row("provider_errors").textContent).toContain(
      "I found six latent defects",
    );
    expect(row("interrupt_processes").textContent).toContain(
      "Usage limit reached · Claude Code: You've hit your 5-hour limit",
    );
    expect(row("env_compat").textContent).toMatch(/2:0[5-7]/);
    expect(row("env_compat").textContent).toContain(
      "Check whether bwrap runs in this container",
    );
    expect(row("file_tools").textContent).toContain(
      "Waiting for a free worker · 2 of 2 busy",
    );
    expect(dagCard.textContent).toContain("2 of 2 workers busy · 1 queued");
    expect(
      Array.from(dagCard.querySelectorAll("[data-dag-jump]")).map(
        (pill) => pill.textContent,
      ),
    ).toEqual([
      "1 waiting for parent",
      "1 failed · usage limit reached",
      "2 running · 1 queued",
    ]);

    // The question timer starts from when the host saw it.
    const detail = () => dagCard.querySelector(".dag-inspector-pane")!;
    expect(detail().querySelector("h3")?.textContent).toBe("complete_results");
    expect(detail().querySelector(".question-status")?.textContent).toMatch(
      /^Waiting for parent · 0:4[5-7]$/,
    );

    fireEvent.click(row("env_compat"));
    expect(detail().textContent).toContain(
      "claude-opus-5-5 · 12 turns · 40 tool calls · 2,210 output tokens",
    );
    expect(
      Array.from(detail().querySelectorAll("ol li")).map(
        (li) => li.querySelector("span:nth-child(2)")?.textContent,
      ),
    ).toEqual([
      "Check whether bwrap runs in this container",
      "Read 3 files · grep.ts, rg.ts, fs_utils.ts",
    ]);

    fireEvent.click(row("interrupt_processes"));
    const error = detail().querySelector('[role="alert"]')!;
    expect(error.textContent).toContain("Usage limit reached");
    expect(error.textContent).toContain("after 17m 45s");
    expect(error.querySelector(".cmd-block")).toBeNull();
    fireEvent.click(
      Array.from(error.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Show raw error",
      )!,
    );
    expect(error.querySelector(".cmd-block")?.textContent).toContain(
      '"code":"insufficient_quota"',
    );
  });
});
