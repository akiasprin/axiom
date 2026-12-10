import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  selectSession,
  setSessionDirectory,
  setSubpageOpen,
  showSessionSnapshot,
} from "../api/sync.ts";
import { useBridgeStore } from "../store/bridgeStore.ts";
import { useUiStore } from "../store/uiStore.ts";
import {
  type BootHandle,
  bootApp,
  jsonResponse,
  makeSessionSummary,
  makeSnapshot,
} from "./harness.tsx";

describe("Phase 2 enhancements: Worktree Diff, Task DAG, Command Palette, In-Session Search", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
    vi.restoreAllMocks();
  });

  it("highlights Worktree diffs with Prism, filters files, toggles collapsible tree, and switches to Split mode", async () => {
    const patchTs =
      "diff --git a/src/app/index.ts b/src/app/index.ts\n" +
      "--- a/src/app/index.ts\n" +
      "+++ b/src/app/index.ts\n" +
      "@@ -1,2 +1,2 @@\n" +
      "-const oldVal = 1;\n" +
      "+const newVal = 2;\n" +
      " export default newVal;\n";

    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 1280,
      fetch: async (url) => {
        if (url.endsWith("/worktree/changes")) {
          return jsonResponse({
            sessionId: "sess-wt",
            snapshot: "a1b2",
            files: [
              {
                path: "src/app/index.ts",
                kind: "modified",
                added: 1,
                removed: 1,
              },
              {
                path: "src/utils/math.ts",
                kind: "created",
                added: 5,
                removed: 0,
              },
              { path: "README.md", kind: "modified", added: 2, removed: 0 },
            ],
          });
        }
        if (url.includes("/worktree/changes/a1b2/")) {
          return jsonResponse({
            sessionId: "sess-wt",
            snapshot: "a1b2",
            index: 0,
            patch: patchTs,
          });
        }
        return jsonResponse({});
      },
    });

    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: "sess-wt",
          ownerId: "owner",
          docket: { title: "Worktree", stage: "Work", status: "Active" },
        }),
      );
      setSubpageOpen(true, true);
    });
    await handle.flush();

    const card = document.getElementById("bento-diff-card")!;
    // Prism syntax highlighting spans inside diff lines
    expect(
      card.querySelector(".diff-line.add .source-token-keyword")?.textContent,
    ).toBe("const");
    expect(
      card.querySelector(".diff-line.del .source-token-number")?.textContent,
    ).toBe("1");
    expect(card.querySelector(".diff-line.add")?.children[1]?.textContent).toBe(
      "const newVal = 2;",
    );

    // Filter files
    const filterInput = document.getElementById(
      "worktree-file-filter",
    ) as HTMLInputElement;
    fireEvent.change(filterInput, { target: { value: "math" } });
    expect(card.querySelectorAll(".file-list .file-row").length).toBe(1);
    expect(
      card
        .querySelector(".file-list .file-row")
        ?.getAttribute("data-file-path"),
    ).toBe("src/utils/math.ts");

    fireEvent.change(filterInput, { target: { value: "" } });
    expect(card.querySelectorAll(".file-list .file-row").length).toBe(3);

    // Switch to collapsible Tree view
    fireEvent.click(document.getElementById("btn-worktree-view-tree")!);
    const srcFolder = card.querySelector<HTMLButtonElement>(
      '[data-folder-path="src"]',
    );
    expect(srcFolder).toBeTruthy();
    expect(srcFolder?.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(srcFolder!);
    expect(srcFolder?.getAttribute("aria-expanded")).toBe("false");
    // Only root README.md remains visible when src/ is collapsed
    expect(card.querySelectorAll(".file-list .file-row").length).toBe(1);

    // Switch to desktop Split diff mode
    fireEvent.click(document.getElementById("btn-worktree-diff-split")!);
    const hunk = card.querySelector(".diff-hunk")!;
    expect(hunk.getAttribute("data-diff-mode")).toBe("split");
    expect(hunk.textContent).toContain("oldVal");
    expect(hunk.textContent).toContain("newVal");
    expect(useUiStore.getState().worktreeDiffMode).toBe("split");
  });

  it("surfaces Task DAG attention pills, dependency chips, and list keyboard navigation", async () => {
    const snap = makeSnapshot({
      sessionId: "sess-dag",
      ownerId: "owner",
      seq: 1,
      graphs: [
        {
          id: "g1",
          status: "running",
          nodes: [
            { id: "a", label: "Root task", status: "completed", dependsOn: [] },
            {
              id: "b",
              label: "Running task",
              status: "running",
              dependsOn: ["a"],
            },
            {
              id: "c",
              label: "Blocked task",
              status: "blocked",
              dependsOn: ["b"],
            },
            {
              id: "d",
              label: "Unrelated failed",
              status: "failed",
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
      await selectSession("sess-dag");
    });

    const dagCard = document.getElementById("bento-dag-card")!;
    const title = () =>
      dagCard.querySelector(".dag-inspector-pane h3")?.textContent;
    const selectedRow = () =>
      dagCard.querySelector<HTMLElement>('[aria-current="true"]')?.dataset
        .nodeId;
    expect(title()).toBe("d");

    // The running pill cycles to the running task, which shows both directions.
    fireEvent.click(dagCard.querySelector('[data-dag-jump="run"]')!);
    expect(title()).toBe("b");
    const facts = dagCard.querySelector(".dag-inspector-pane .ctx-facts")!;
    expect(facts.textContent).toContain("Depends on");
    expect(facts.textContent).toContain("Unblocks");
    expect(
      Array.from(facts.querySelectorAll(".dag-dep-chip")).map(
        (chip) => chip.textContent,
      ),
    ).toEqual(["a", "c"]);

    // Arrow keys move the selection through the list.
    const row = dagCard.querySelector<HTMLElement>('[data-node-id="b"]')!;
    fireEvent.keyDown(row, { key: "ArrowDown" });
    expect(selectedRow()).toBe("c");
    expect(title()).toBe("c");
    fireEvent.keyDown(row, { key: "ArrowUp" });
    fireEvent.keyDown(row, { key: "ArrowUp" });
    expect(selectedRow()).toBe("a");

    // The failed pill jumps back to the failure.
    fireEvent.click(dagCard.querySelector('[data-dag-jump="fail"]')!);
    expect(title()).toBe("d");
  });

  it("opens ⌘K Command Palette, fuzzy-searches sessions and actions, and executes via keyboard", async () => {
    const snapA = makeSnapshot({
      sessionId: "s-alpha",
      title: "Alpha Build",
      ownerId: "o1",
    });
    const snapB = makeSnapshot({
      sessionId: "s-beta",
      title: "Beta Deploy",
      ownerId: "o2",
    });

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url) => {
        if (url.includes("s-beta")) return jsonResponse(snapB);
        return jsonResponse(snapA);
      },
    });
    act(() => {
      setSessionDirectory([
        makeSessionSummary({
          id: "s-alpha",
          title: "Alpha Build",
          ownerId: "o1",
        }),
        makeSessionSummary({
          id: "s-beta",
          title: "Beta Deploy",
          ownerId: "o2",
        }),
      ]);
      showSessionSnapshot(snapA);
    });

    // Open with Cmd+K
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    await handle.flush();
    const palette = document.getElementById("command-palette")!;
    expect(palette).toBeTruthy();

    const input = document.getElementById(
      "command-palette-input",
    ) as HTMLInputElement;
    // Fuzzy match "Beta Deploy" and press Enter
    fireEvent.change(input, { target: { value: "bdep" } });
    const options = palette.querySelectorAll('[role="option"]');
    expect(options.length).toBeGreaterThanOrEqual(1);
    expect(options[0]?.getAttribute("data-palette-id")).toBe("session:s-beta");

    fireEvent.keyDown(input, { key: "Enter" });
    await handle.flush();
    expect(document.getElementById("command-palette")).toBeNull();
    expect(useBridgeStore.getState().activeId).toBe("s-beta");

    // Re-open with Ctrl+K and run theme toggle action via keyboard
    const initialTheme = useUiStore.getState().theme;
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    await handle.flush();
    const input2 = document.getElementById(
      "command-palette-input",
    ) as HTMLInputElement;
    fireEvent.change(input2, { target: { value: "light mode" } });
    fireEvent.keyDown(input2, { key: "Enter" });
    expect(useUiStore.getState().theme).not.toBe(initialTheme);
  });

  it("opens ⌘⇧F In-Session Search, steps through matches, and navigates via Turn Navigator", async () => {
    const snap = makeSnapshot({
      sessionId: "sess-search",
      ownerId: "owner",
      seq: 1,
      entries: [
        {
          id: "u1",
          kind: "user",
          origin: "desktop",
          ts: "2026-01-01T00:00:00.000Z",
          text: "Inspect the webpack config",
        },
        {
          id: "a1",
          kind: "agent",
          ts: "2026-01-01T00:00:05.000Z",
          text: "Switched from webpack to Vite config.",
        },
        {
          id: "u2",
          kind: "user",
          origin: "desktop",
          ts: "2026-01-01T00:01:00.000Z",
          text: "Now verify Vite tests",
        },
      ],
    });

    handle = bootApp({
      autoBootstrap: false,
      fetch: async () => jsonResponse(snap),
    });
    act(() => {
      showSessionSnapshot(snap);
    });

    fireEvent.keyDown(document, { key: "f", metaKey: true, shiftKey: true });
    const bar = document.getElementById("session-search-bar")!;
    expect(bar).toBeTruthy();

    const searchInput = document.getElementById(
      "session-search-input",
    ) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "vite" } });
    expect(document.getElementById("session-search-count")?.textContent).toBe(
      "1/2",
    );
    expect(
      document
        .querySelector('#m-stream [data-entry-id="a1"]')
        ?.getAttribute("data-search-hit"),
    ).toBe("true");

    // Next match advances to u2
    fireEvent.click(document.getElementById("btn-session-search-next")!);
    expect(document.getElementById("session-search-count")?.textContent).toBe(
      "2/2",
    );
    expect(
      document
        .querySelector('#m-stream [data-entry-id="u2"]')
        ?.getAttribute("data-search-hit"),
    ).toBe("true");

    // Switch to Turns tab and jump back to first user turn u1
    fireEvent.click(document.getElementById("btn-session-turns-tab")!);
    const turnButtons = document.querySelectorAll(
      "#session-turns-list [data-turn-entry-id]",
    );
    expect(turnButtons.length).toBe(2);
    fireEvent.click(turnButtons[0]!);
    expect(
      document
        .querySelector('#m-stream [data-entry-id="u1"]')
        ?.getAttribute("data-search-hit"),
    ).toBe("true");

    // Escape closes bar and clears highlight
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.getElementById("session-search-bar")).toBeNull();
    expect(document.querySelector('[data-search-hit="true"]')).toBeNull();
  });
});
