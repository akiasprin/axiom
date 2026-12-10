import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BridgeEntry,
  BridgeSessionFile,
} from "../../../src/protocol_types.ts";
import { setSubpageOpen, showSessionSnapshot } from "../api/sync.ts";
import { useBridgeStore } from "../store/bridgeStore.ts";
import { useSessionFilesStore } from "../store/sessionFilesStore.ts";
import { useUiStore } from "../store/uiStore.ts";
import {
  type BootHandle,
  bootApp,
  jsonResponse,
  makeSnapshot,
} from "./harness.tsx";

const sid = "sess-files";
const base = `/api/sessions/${sid}`;

function sessionFile(
  name: string,
  overrides: Partial<BridgeSessionFile> = {},
): BridgeSessionFile {
  return {
    id: `id-${name}`,
    name,
    folder: "",
    location: "repo",
    kind: "other",
    status: "available",
    bytes: 120,
    entryId: "reply-1",
    src: name,
    via: "file",
    ts: "2026-01-01T00:00:00.000Z",
    mentions: 1,
    ...overrides,
  };
}

const sessionFiles = [
  sessionFile("report.md", {
    kind: "markdown",
    folder: "docs",
    src: "docs/report.md#intro",
  }),
  sessionFile("main.ts", { kind: "code", folder: "src", src: "src/main.ts:2" }),
  sessionFile("plot.png", { kind: "image", via: "media" }),
  sessionFile("gone.md", { kind: "markdown", status: "missing" }),
  sessionFile("bundle.zip", { entryId: "old-reply" }),
];

const reply = (
  id: string,
  text: string,
): Extract<BridgeEntry, { kind: "agent" }> => ({
  id,
  kind: "agent",
  ts: "2026-01-01T00:00:00.000Z",
  text,
});
const question: BridgeEntry = {
  id: "question",
  kind: "user",
  origin: "desktop",
  ts: "2026-01-01T00:00:00.000Z",
  text: "Write the report",
};

describe("Files panel", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
  });

  function boot(listings: BridgeSessionFile[][] = [sessionFiles]) {
    let listing = 0;
    handle = bootApp({
      autoBootstrap: false,
      manualRaf: true,
      fetch: async (url) => {
        if (url === `${base}/files`)
          return jsonResponse({
            files: listings[Math.min(listing++, listings.length - 1)],
          });
        if (url === `${base}/entries/reply-1/file?src=docs%2Freport.md%23intro`)
          return new Response(
            "# Report\n\n## Usage\n\nSee [the guide](guide.md), [usage](#usage) and ![chart](img/chart.png).\n",
          );
        if (url === `${base}/entries/reply-1/file?src=src%2Fmain.ts%3A2`)
          return new Response("const answer = 42;\nexport default answer;\n");
        if (url === `${base}/snapshot`)
          return jsonResponse(
            makeSnapshot({
              sessionId: sid,
              ownerId: "owner",
              entries: [
                reply("old-reply", "[Bundle](bundle.zip)"),
                question,
                reply("reply-1", "[Report](docs/report.md#intro)"),
              ],
            }),
          );
        return jsonResponse({}, 404);
      },
    });
    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: sid,
          ownerId: "owner",
          hasEarlierEntries: true,
          entries: [
            question,
            reply("reply-1", "[Report](docs/report.md#intro)"),
          ],
        }),
      );
      setSubpageOpen(true);
    });
    return handle;
  }

  const rows = () =>
    Array.from(
      document.querySelectorAll<HTMLElement>("#bento-pane [data-file-id]"),
    );
  const names = () =>
    rows().map((row) => row.querySelector("span span")?.textContent);
  const button = (label: string) =>
    Array.from(
      document.querySelectorAll<HTMLButtonElement>("#bento-pane button"),
    ).find(
      (node) =>
        node.textContent === label || node.getAttribute("aria-label") === label,
    )!;

  it("lists the conversation's files, filters them and previews Markdown and code in the panel", async () => {
    const app = boot();
    await app.flush();
    expect(app.requests.some(({ url }) => url === `${base}/files`)).toBe(false);

    fireEvent.click(document.getElementById("btn-inspector-files")!);
    await app.flush();
    expect(document.getElementById("subpage-title")?.textContent).toBe("Files");
    expect(document.getElementById("btn-inspector-files")?.textContent).toBe(
      "Files5",
    );
    expect(names()).toEqual([
      "report.md",
      "main.ts",
      "plot.png",
      "gone.md",
      "bundle.zip",
    ]);

    // A file that is gone says so and does not open.
    const gone = rows()[3]!;
    expect(gone.dataset.status).toBe("missing");
    expect(gone.textContent).toContain("Deleted or moved");
    expect(gone.querySelector(":scope > a, :scope > button")).toBeNull();
    // Files the panel cannot show open as a page in a new tab.
    expect(rows()[4]!.querySelector("a")?.getAttribute("href")).toBe(
      `${base}/entries/old-reply/file?src=bundle.zip`,
    );
    expect(
      rows()[0]!
        .querySelector('a[title="Open in new tab"]')
        ?.getAttribute("href"),
    ).toBe(
      `${base}/entries/reply-1/file?src=docs%2Freport.md%23intro&preview=1#intro`,
    );

    fireEvent.click(button("Code (1)"));
    expect(names()).toEqual(["main.ts"]);
    fireEvent.click(button("All"));
    fireEvent.change(
      document.querySelector<HTMLInputElement>(
        '#bento-pane input[type="search"]',
      )!,
      { target: { value: "docs/" } },
    );
    expect(names()).toEqual(["report.md"]);

    // Markdown renders in the panel; its relative paths go through the
    // reply's link to the file.
    fireEvent.click(rows()[0]!.querySelector("button")!);
    await app.flush();
    const pane = document.getElementById("bento-pane")!;
    expect(pane.dataset.wide).toBe("files");
    const doc = pane.querySelector(".bridge-markdown")!;
    expect(doc.querySelector("h2")?.dataset.slug).toBe("usage");
    expect(doc.querySelector("h2")?.id).toBe("");
    const guide = Array.from(doc.querySelectorAll("a")).find(
      (a) => a.textContent === "the guide",
    )!;
    expect(guide.getAttribute("href")).toBe(
      `${base}/entries/reply-1/file?src=docs%2Freport.md%23intro&ref=guide.md&preview=1`,
    );
    expect(doc.querySelector("img")?.getAttribute("src")).toBe(
      `${base}/entries/reply-1/media?src=docs%2Freport.md%23intro&ref=img%2Fchart.png`,
    );
    const usage = Array.from(doc.querySelectorAll("a")).find(
      (a) => a.textContent === "usage",
    )!;
    const before = window.location.href;
    fireEvent.click(usage);
    expect(window.location.href).toBe(before);

    fireEvent.click(button("Source"));
    expect(pane.querySelector("pre code")?.textContent).toContain("## Usage");

    fireEvent.click(button("Back to all files"));
    expect(pane.dataset.wide).toBeUndefined();
    expect(document.activeElement).toBe(rows()[0]!.querySelector("button"));

    // Code shows with line numbers and highlighting.
    fireEvent.change(
      document.querySelector<HTMLInputElement>(
        '#bento-pane input[type="search"]',
      )!,
      { target: { value: "" } },
    );
    fireEvent.click(rows()[1]!.querySelector("button")!);
    await app.flush();
    const code = pane.querySelector("pre code")!;
    expect(code.querySelector(".source-token-keyword")?.textContent).toBe(
      "const",
    );
    expect(
      Array.from(code.querySelectorAll('[aria-hidden="true"]')).map(
        (n) => n.textContent,
      ),
    ).toEqual(["1", "2"]);
    // The reply linked `src/main.ts:2`.
    expect(code.querySelector("[data-current]")?.textContent).toBe(
      "2export default answer;",
    );
  });

  it("jumps to the reply that linked a file, loading earlier messages first", async () => {
    const app = boot();
    fireEvent.click(document.getElementById("btn-inspector-files")!);
    await app.flush();

    fireEvent.click(button("Show the reply that links bundle.zip"));
    await app.flush();
    expect(app.requests.some(({ url }) => url === `${base}/snapshot`)).toBe(
      true,
    );
    app.nextFrame();
    expect(useUiStore.getState().highlightedEntryId).toBe("old-reply");
    expect(
      document.querySelector('[data-entry-id="old-reply"]'),
    ).not.toBeNull();
  });

  it("reads the list again when a reply completes", async () => {
    const app = boot([sessionFiles.slice(0, 1), sessionFiles.slice(0, 2)]);
    fireEvent.click(document.getElementById("btn-inspector-files")!);
    await app.flush();
    expect(names()).toEqual(["report.md"]);

    // A reply still streaming does not change the list.
    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: sid,
          ownerId: "owner",
          entries: [
            question,
            reply("reply-1", "[Report](docs/report.md#intro)"),
            { ...reply("reply-2", "[Main](src/main.ts:2)"), streaming: true },
          ],
        }),
      );
    });
    await app.flush();
    const listings = () =>
      app.requests.filter(({ url }) => url === `${base}/files`).length;
    expect(listings()).toBe(1);

    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: sid,
          ownerId: "owner",
          entries: [
            question,
            reply("reply-1", "[Report](docs/report.md#intro)"),
            reply("reply-2", "[Main](src/main.ts:2)"),
          ],
        }),
      );
    });
    await app.flush();
    expect(listings()).toBe(2);
    expect(names()).toEqual(["report.md", "main.ts"]);
    expect(useSessionFilesStore.getState().listing?.items).toHaveLength(2);
  });

  it("shows structured loading, empty, and error retry states without orphan toolbar controls", async () => {
    let resolvePending: ((res: Response) => void) | null = null;
    let attempt = 0;
    handle = bootApp({
      autoBootstrap: false,
      manualRaf: true,
      fetch: async (url) => {
        if (url === `${base}/files`) {
          attempt += 1;
          if (attempt === 1) {
            return await new Promise<Response>((resolve) => {
              resolvePending = resolve;
            });
          }
          if (attempt === 2) return jsonResponse({}, 500);
          return jsonResponse({ files: [] });
        }
        return jsonResponse({}, 404);
      },
    });
    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: sid,
          ownerId: "owner",
          entries: [question],
        }),
      );
      setSubpageOpen(true);
    });

    fireEvent.click(document.getElementById("btn-inspector-files")!);
    const pane = document.getElementById("bento-pane")!;
    // While loading: no empty search input, refresh shows loading state, status message visible.
    expect(pane.querySelector('input[type="search"]')).toBeNull();
    expect(
      pane
        .querySelector('button[aria-label="Refresh files"]')
        ?.getAttribute("data-loading"),
    ).toBe("true");
    expect(pane.querySelector('[role="status"]')?.textContent).toContain(
      "Loading files…",
    );

    // Resolve first request as empty list -> clean empty state.
    await act(async () => {
      resolvePending!(jsonResponse({ files: [] }));
      await Promise.resolve();
    });
    await handle.flush();
    expect(pane.textContent).toContain("No files yet");
    expect(pane.querySelector('input[type="search"]')).toBeNull();

    // Refresh triggers error -> shows alert banner with Retry button that recovers.
    fireEvent.click(button("Refresh files"));
    await handle.flush();
    expect(pane.querySelector('[role="alert"]')?.textContent).toContain(
      "Couldn't load files",
    );
    fireEvent.click(button("Retry"));
    await handle.flush();
    expect(pane.querySelector('[role="alert"]')).toBeNull();
    expect(pane.textContent).toContain("No files yet");
  });

  it("supports bidirectional chat-to-Files jumping, exact line ranges, and mention cycling", async () => {
    const mainFile = sessionFile("main.ts", {
      kind: "code",
      folder: "src",
      entryId: "reply-2",
      src: "src/main.ts#L1",
      mentions: 2,
      references: [
        {
          entryId: "reply-2",
          src: "src/main.ts#L1",
          ts: "2026-01-01T00:02:00.000Z",
          line: 1,
        },
        {
          entryId: "reply-1",
          src: "src/main.ts:6",
          ts: "2026-01-01T00:01:00.000Z",
          line: 6,
        },
        {
          entryId: "reply-1",
          src: "src/main.ts:2-4",
          ts: "2026-01-01T00:01:00.000Z",
          line: 2,
          endLine: 4,
        },
      ],
    });
    const reportFile = sessionFile("report.md", {
      kind: "markdown",
      folder: "docs",
      entryId: "reply-2",
      src: "docs/report.md:2",
      references: [
        {
          entryId: "reply-2",
          src: "docs/report.md:2",
          ts: "2026-01-01T00:02:00.000Z",
          line: 2,
        },
      ],
    });
    const staleFile = sessionFile("short.ts", {
      kind: "code",
      folder: "src",
      entryId: "reply-2",
      src: "src/short.ts:99",
      references: [
        {
          entryId: "reply-2",
          src: "src/short.ts:99",
          ts: "2026-01-01T00:02:00.000Z",
          line: 99,
        },
      ],
    });
    const bundleFile = sessionFile("bundle.zip", { entryId: "reply-2" });

    handle = bootApp({
      autoBootstrap: false,
      manualRaf: true,
      fetch: async (url) => {
        if (url === `${base}/files`)
          return jsonResponse({
            files: [mainFile, reportFile, staleFile, bundleFile],
          });
        if (url === `${base}/entries/reply-2/file?src=src%2Fmain.ts%23L1`)
          return new Response(
            [
              "const one = 1;",
              "const two = 2;",
              "const three = 3;",
              "const four = 4;",
              "const five = 5;",
              "export default five;",
            ].join("\n") + "\n",
          );
        if (url === `${base}/entries/reply-2/file?src=docs%2Freport.md%3A2`)
          return new Response("# Title\nSecond line\nThird line\n");
        if (url === `${base}/entries/reply-2/file?src=src%2Fshort.ts%3A99`)
          return new Response("export const x = 1;\n");
        return jsonResponse({}, 404);
      },
    });

    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: sid,
          ownerId: "owner",
          entries: [
            question,
            reply(
              "reply-1",
              "See [Main range](src/main.ts:2-4) and [Main tail](src/main.ts:6).",
            ),
            reply(
              "reply-2",
              "Check [Main top](src/main.ts#L1), [Report line](docs/report.md:2), [Short](src/short.ts:99), [Download](src/main.ts?download=1), and [Bundle](bundle.zip).",
            ),
          ],
        }),
      );
    });
    await handle.flush();

    const linkBySrc = (entryId: string, src: string) =>
      document.querySelector<HTMLAnchorElement>(
        `#m-stream [data-entry-id="${entryId}"] a[data-file-src="${src}"]`,
      )!;

    // Non-previewable and explicit download links are not hijacked into the panel.
    expect(
      linkBySrc("reply-2", "bundle.zip").dataset.filePreviewable,
    ).toBeUndefined();
    expect(
      linkBySrc("reply-2", "src/main.ts?download=1").dataset.filePreviewable,
    ).toBeUndefined();

    // Modified click (Cmd/Ctrl) preserves native new-tab navigation.
    const rangeLink = linkBySrc("reply-1", "src/main.ts:2-4");
    const ctrlClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
    });
    rangeLink.dispatchEvent(ctrlClick);
    expect(ctrlClick.defaultPrevented).toBe(false);
    expect(useUiStore.getState().subpageOpen).toBe(false);

    // Plain click opens Files panel directly at exact lines 2-4.
    fireEvent.click(rangeLink);
    await handle.flush();
    const pane = document.getElementById("bento-pane")!;
    expect(useUiStore.getState().subpageOpen).toBe(true);
    expect(pane.dataset.wide).toBe("files");
    const currentLines = () =>
      Array.from(
        pane.querySelectorAll<HTMLElement>("pre code [data-current]"),
      ).map((el) => Number(el.dataset.line));
    const mentionedLines = () =>
      Array.from(
        pane.querySelectorAll<HTMLElement>("pre code [data-mentioned]"),
      ).map((el) => Number(el.dataset.line));
    expect(currentLines()).toEqual([2, 3, 4]);
    expect(mentionedLines()).toEqual([1, 6]);
    expect(pane.textContent).toContain("L2–4");
    expect(pane.textContent).toContain("3 / 3");

    // Clicking another mentioned line (line 6) activates it and jumps back to its exact link in chat.
    const line6 = pane.querySelector<HTMLElement>('pre code [data-line="6"]')!;
    fireEvent.click(line6);
    handle.nextFrame();
    expect(currentLines()).toEqual([6]);
    expect(useUiStore.getState().highlightedEntryId).toBe("reply-1");
    expect(linkBySrc("reply-1", "src/main.ts:6").dataset.fileJumpHit).toBe(
      "true",
    );

    // Cycling mentions updates the active line and jump target.
    fireEvent.click(button("Previous mention"));
    expect(currentLines()).toEqual([1]);
    expect(pane.textContent).toContain("L1");
    expect(pane.textContent).toContain("1 / 3");
    fireEvent.click(button("Jump to reply"));
    handle.nextFrame();
    expect(useUiStore.getState().highlightedEntryId).toBe("reply-2");
    expect(linkBySrc("reply-2", "src/main.ts#L1").dataset.fileJumpHit).toBe(
      "true",
    );

    // Line-targeted Markdown link opens directly in Source view with line 2 highlighted.
    fireEvent.click(linkBySrc("reply-2", "docs/report.md:2"));
    await handle.flush();
    expect(currentLines()).toEqual([2]);
    expect(button("Source").getAttribute("aria-pressed")).toBe("true");

    // Out-of-range line target reports warning and highlights no bogus line.
    fireEvent.click(linkBySrc("reply-2", "src/short.ts:99"));
    await handle.flush();
    expect(currentLines()).toEqual([]);
    expect(pane.textContent).toContain("L99");
    expect(pane.textContent).toContain("out of range");
  });

  it("refreshes files and viewer bytes on reconnect, run completion, and live-to-history entry remapping", async () => {
    let listingCall = 0;
    let fileVersion = 1;
    const liveFile = sessionFile("main.ts", {
      kind: "code",
      folder: "src",
      entryId: "a_live",
      src: "src/main.ts:2",
      references: [
        {
          entryId: "a_live",
          src: "src/main.ts:2",
          ts: "2026-01-01T00:00:00.000Z",
          line: 2,
        },
      ],
    });
    const historyFile = sessionFile("main.ts", {
      kind: "code",
      folder: "src",
      entryId: "hist_req_0",
      src: "src/main.ts:2",
      references: [
        {
          entryId: "hist_req_0",
          src: "src/main.ts:2",
          ts: "2026-01-01T00:00:00.000Z",
          line: 2,
        },
      ],
    });
    const missingFile = sessionFile("gone.ts", {
      kind: "code",
      folder: "src",
      status: "missing",
      entryId: "hist_req_0",
      src: "src/gone.ts:1",
    });

    handle = bootApp({
      autoBootstrap: false,
      manualRaf: true,
      fetch: async (url) => {
        if (url === `${base}/files`) {
          listingCall += 1;
          if (listingCall === 1) return jsonResponse({ files: [] });
          if (listingCall === 2) return jsonResponse({ files: [liveFile] });
          return jsonResponse({ files: [historyFile, missingFile] });
        }
        if (
          url === `${base}/entries/a_live/file?src=src%2Fmain.ts%3A2` ||
          url === `${base}/entries/hist_req_0/file?src=src%2Fmain.ts%3A2`
        ) {
          return new Response(`const v = ${fileVersion};\nexport default v;\n`);
        }
        return jsonResponse({}, 404);
      },
    });

    act(() => {
      useBridgeStore.getState().setOnline(true);
      showSessionSnapshot(
        makeSnapshot({
          sessionId: sid,
          ownerId: "owner-1",
          running: true,
          entries: [question, reply("a_live", "[Main](src/main.ts:2)")],
        }),
      );
      setSubpageOpen(true);
    });
    fireEvent.click(document.getElementById("btn-inspector-files")!);
    await handle.flush();
    expect(document.getElementById("bento-pane")!.textContent).toContain(
      "No files yet",
    );

    // Reconnecting after Bridge restarts forces a fresh list load even with identical owner/revision.
    act(() => {
      useBridgeStore.getState().setOnline(false);
    });
    act(() => {
      useBridgeStore.getState().setOnline(true);
    });
    await handle.flush();
    expect(names()).toEqual(["main.ts"]);

    // Open main.ts from list, then transition to history with updated file content and new entryId.
    fireEvent.click(rows()[0]!.querySelector("button")!);
    await handle.flush();
    expect(document.getElementById("bento-pane")!.textContent).toContain(
      "const v = 1;",
    );
    fileVersion = 2;
    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: sid,
          ownerId: "history",
          running: false,
          entries: [
            question,
            reply(
              "hist_req_0",
              "[Main](src/main.ts:2) and [Gone](src/gone.ts:1)",
            ),
          ],
        }),
      );
    });
    await handle.flush();
    expect(document.getElementById("bento-pane")!.textContent).toContain(
      "const v = 2;",
    );
    // Jump to reply remaps the stale `a_live` reference to `hist_req_0`.
    fireEvent.click(button("Jump to reply"));
    handle.nextFrame();
    expect(useUiStore.getState().highlightedEntryId).toBe("hist_req_0");

    // Clicking a missing file link in chat reveals the Files list with a status toast.
    const goneLink = document.querySelector<HTMLAnchorElement>(
      '#m-stream [data-entry-id="hist_req_0"] a[data-file-src="src/gone.ts:1"]',
    )!;
    fireEvent.click(goneLink);
    await handle.flush();
    expect(useUiStore.getState().toastMessage).toContain("Deleted or moved");

    // Switching sessions immediately clears the previous session's badge and selection.
    act(() => {
      showSessionSnapshot(
        makeSnapshot({
          sessionId: "sess-other",
          ownerId: "history",
          entries: [question],
        }),
      );
    });
    expect(useSessionFilesStore.getState().selectedId).toBeNull();
    expect(useSessionFilesStore.getState().listing).toBeNull();
  });
});
