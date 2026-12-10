import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BridgeEntry } from "../../../src/protocol_types.ts";
import { selectSession } from "../api/sync.ts";
import { resolveReplyImage, resolveReplyLink } from "../lib/format.ts";
import { useComposerStore } from "../store/composerStore.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import { useUiStore } from "../store/uiStore.ts";
import {
  type BootHandle,
  bootApp,
  jsonResponse,
  makeSnapshot,
  MockEventSource,
} from "./harness.tsx";

describe("Transcript, streaming, reasoning, media, and tools", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
  });

  it("blocks local file and image links on interrupted replies and preserves raw targets", () => {
    const reply: Extract<BridgeEntry, { kind: "agent" }> = {
      id: "reply",
      kind: "agent",
      ts: "2026-01-01T00:00:00.000Z",
      text: "test",
    };
    const interrupted: Extract<BridgeEntry, { kind: "agent" }> = {
      ...reply,
      interrupted: true,
    };
    const base = "/api/sessions/saved/entries/reply";
    expect([
      resolveReplyLink(
        reply,
        "saved",
        "notes & report.txt",
        "notes%20&amp;%20report.txt?download=1",
      ),
      resolveReplyImage(reply, "saved", "a&b.png", "a&amp;b.png"),
      resolveReplyLink(interrupted, "saved", "x", "x"),
      resolveReplyImage(interrupted, "saved", "x", "x"),
    ]).toEqual([
      `${base}/file?src=${encodeURIComponent("notes%20&amp;%20report.txt?download=1")}`,
      `${base}/media?src=${encodeURIComponent("a&amp;b.png")}`,
      null,
      null,
    ]);
  });

  it("routes reply file links through Bridge in native and Docker sessions", () => {
    const standard = [
      "https://example.com/docs",
      "//example.com/docs",
      "mailto:fixture@example.com",
      "#bridge-note-1",
    ];
    for (const sessionId of ["local", "docker"]) {
      const base = `/api/sessions/${sessionId}`;
      const file = (src: string, query = "") =>
        `${base}/entries/reply/file?src=${encodeURIComponent(src)}${query}`;
      // The opened page keeps the link's fragment.
      const routes = [
        file("file:///workspace/report.txt#L2", "#L2"),
        file("report%20&amp;%20notes.txt:2"),
        file("sandbox:/workspace/report.txt"),
        file("chart.svg?download=1"),
        file("docs/report.md:3#L3", "&preview=1#L3"),
        file("sandbox:/workspace/Notes.MARKDOWN", "&preview=1"),
        file("report.md?download=1"),
      ];
      const attachment = `${base}/attachments/att_abc123`;
      const inputs: Array<[string, string]> = [
        ["file:///workspace/report.txt#L2", "file:///workspace/report.txt#L2"],
        ["report & notes.txt:2", "report%20&amp;%20notes.txt:2"],
        ["sandbox:/workspace/report.txt", "sandbox:/workspace/report.txt"],
        ["chart.svg?download=1", "chart.svg?download=1"],
        ["docs/report.md:3#L3", "docs/report.md:3#L3"],
        [
          "sandbox:/workspace/Notes.MARKDOWN",
          "sandbox:/workspace/Notes.MARKDOWN",
        ],
        ["report.md?download=1", "report.md?download=1"],
        ["https://example.com/docs", "https://example.com/docs"],
        ["//example.com/docs", "//example.com/docs"],
        ["mailto:fixture@example.com", "mailto:fixture@example.com"],
        ["#bridge-note-1", "#bridge-note-1"],
        ["attachment:att_abc123", "attachment:att_abc123"],
        ["javascript:1", "javascript:1"],
      ];

      for (const streaming of [false, true]) {
        const entry: Extract<BridgeEntry, { kind: "agent" }> = {
          id: "reply",
          kind: "agent",
          ts: "2026-01-01T00:00:00.000Z",
          text: "fixture",
          streaming,
        };
        const resolved = inputs.map(([src, raw]) =>
          resolveReplyLink(entry, sessionId, src, raw),
        );
        expect(resolved).toEqual([
          ...(streaming ? routes.map(() => null) : routes),
          ...standard,
          attachment,
          null,
        ]);
      }
    }
  });

  it("keeps reasoning before its reply and respects a collapsed block while streaming", async () => {
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      running: true,
      entries: [
        {
          id: "question",
          kind: "user",
          origin: "desktop",
          ts: "2026-01-01T00:00:00.000Z",
          text: "Question",
        },
        {
          id: "reply",
          kind: "agent",
          ts: "2026-01-01T00:00:01.000Z",
          text: "Answer",
          streaming: true,
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      manualRaf: true,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("session");
    });

    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    const stream = document.getElementById("m-stream")!;
    const reply = stream.children[1]!;
    let seq = 0;
    const emit = (data: object) =>
      source.emit("sync", { ownerId: "owner", seq: ++seq, ...data });

    const entry = {
      id: "r",
      kind: "reasoning" as const,
      reasoningKind: "summary" as const,
      ts: "2026-01-01T00:00:00.500Z",
      text: "**Start**\n" + "测".repeat(4500),
      streaming: true,
    };
    emit({ type: "entry", beforeEntryId: "reply", entry });

    // Reasoning fuses into the reply's turn card without remounting the card.
    expect(stream.children[1]).toBe(reply);
    const trigger = reply.querySelector(
      ".turn-trace-trigger",
    ) as HTMLButtonElement;
    const drawer = reply.querySelector(".turn-trace-drawer") as HTMLElement;
    const node = drawer.querySelector(".reasoning-entry") as HTMLElement;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(drawer.hidden).toBe(false);
    expect(node.querySelector(".reasoning-label")?.textContent).toBe(
      "Reasoning summary",
    );
    expect(
      (node.querySelector(".reply-status-dots") as HTMLElement).hidden,
    ).toBe(false);

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(drawer.hidden).toBe(true);

    emit({ type: "text_delta", entryId: "r", delta: "\n**Next**" });
    emit({ type: "text_delta", entryId: "r", delta: "\nLast part" });
    handle.nextFrame();
    expect(node.querySelector(".reasoning-content")?.textContent).toContain(
      "Last part",
    );
    expect(drawer.hidden).toBe(true);

    emit({ type: "text_delta", entryId: "r", delta: "stale" });
    emit({
      type: "entry",
      entry: {
        ...entry,
        reasoningKind: "text",
        text: "Completed text",
        streaming: false,
      },
    });
    handle.nextFrame();

    expect(stream.children[1]).toBe(reply);
    expect(drawer.hidden).toBe(true);
    expect(node.querySelector(".reasoning-label")?.textContent).toBe(
      "Reasoning",
    );
    expect(
      (node.querySelector(".reply-status-dots") as HTMLElement).hidden,
    ).toBe(true);
    expect(node.querySelector(".reasoning-content")?.textContent?.trim()).toBe(
      "Completed text",
    );
    expect(useTranscriptStore.getState().entryOrder).toEqual([
      "question",
      "r",
      "reply",
    ]);
  });

  it("batches streaming updates to the active reply and keeps history mounted", async () => {
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 10,
      entries: [
        {
          id: "older",
          kind: "user",
          origin: "desktop",
          ts: "2026-01-01T00:00:00.000Z",
          text: "Old message",
        },
        {
          id: "reply",
          kind: "agent",
          ts: "2026-01-01T00:00:01.000Z",
          text: "",
          streaming: true,
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      manualRaf: true,
      fetch: async () => jsonResponse(snap),
    });
    const stream = document.getElementById("m-stream")!;
    Object.defineProperty(stream, "scrollHeight", {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(stream, "clientHeight", {
      configurable: true,
      value: 150,
    });
    await act(async () => {
      await selectSession("session");
    });

    const originalHistory = stream.children[0];
    const originalReply = stream.children[1] as HTMLElement;
    stream.scrollTop = 70;
    fireEvent.scroll(stream);

    const source = MockEventSource.current!;
    source.emit("sync", {
      ownerId: "owner",
      seq: 11,
      type: "text_delta",
      entryId: "reply",
      delta: "One",
    });
    source.emit("sync", {
      ownerId: "owner",
      seq: 12,
      type: "text_delta",
      entryId: "reply",
      delta: " two",
    });

    // Not flushed before rAF
    expect(originalReply.querySelector(".reply-content")?.textContent).toBe("");

    handle.nextFrame();
    expect(
      originalReply.querySelector(".reply-content")?.textContent?.trim(),
    ).toBe("One two");
    expect(stream.children[0]).toBe(originalHistory);
    expect(stream.children[1]).toBe(originalReply);

    handle.resize();
    expect(stream.scrollTop).toBe(70);

    const label = originalReply.querySelector(
      ".reply-interrupted",
    ) as HTMLElement;
    expect(label.hidden).toBe(true);

    source.emit("sync", {
      ownerId: "owner",
      seq: 13,
      type: "reply_interrupted",
      entryId: "reply",
    });
    expect(label.hidden).toBe(false);
    expect(stream.children[1]).toBe(originalReply);
    expect(
      (
        useTranscriptStore.getState().entriesById["reply"] as Extract<
          BridgeEntry,
          { kind: "agent" }
        >
      ).streaming,
    ).toBe(false);
  });

  it("swaps live image previews outside collapsed tool details and clears them when the call ends", async () => {
    const createdImages: HTMLImageElement[] = [];
    const origCreateElement = document.createElement.bind(document);
    const spyCreate = (tagName: string, options?: ElementCreationOptions) => {
      const el = origCreateElement(tagName, options);
      if (tagName.toLowerCase() === "img") {
        createdImages.push(el as HTMLImageElement);
      }
      return el;
    };

    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
    });
    handle = bootApp({
      autoBootstrap: false,
      preferences: { axiom_bridge_hide_completed_tools: "1" },
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("session");
    });

    const source = MockEventSource.current!;
    document.createElement = spyCreate as typeof document.createElement;
    try {
      let seq = 0;
      const publish = (index?: number) => {
        const id = `preview_${String(index).padStart(16, "0")}`;
        source.emit("sync", {
          ownerId: "owner",
          seq: ++seq,
          type: "entry",
          entry: {
            id: "tools",
            kind: "tools",
            ts: "2026-01-01T00:00:00.000Z",
            summary: "1 tool call",
            items: [
              {
                callId: "call",
                tool: "generate_image",
                target: "",
                status: index === undefined ? "ok" : "running",
                imagePreview:
                  index === undefined
                    ? undefined
                    : {
                        index,
                        attachment: {
                          id,
                          name: "preview.png",
                          mimeType: "image/png",
                          bytes: 68,
                        },
                      },
              },
            ],
          },
        });
        return `/api/sessions/session/attachments/${id}`;
      };

      const firstUrl = publish(0);
      const stream = document.getElementById("m-stream")!;
      const turnCard = stream.firstElementChild as HTMLElement;
      const trigger = turnCard.querySelector(
        ".turn-trace-trigger",
      ) as HTMLButtonElement;
      const drawer = turnCard.querySelector(
        ".turn-trace-drawer",
      ) as HTMLElement;
      const card = turnCard.querySelector(".tool-image-preview") as HTMLElement;
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(drawer.hidden).toBe(true);
      expect(drawer.querySelector(".tool-image-preview")).toBeNull();
      expect(turnCard.classList.contains("is-completed")).toBe(false);
      expect(createdImages[0]?.getAttribute("src")).toBe(firstUrl);

      act(() => {
        createdImages[0]!.dispatchEvent(new Event("load"));
      });
      expect(card.firstElementChild?.firstElementChild).toBe(createdImages[0]);
      expect(card.querySelector(".msg-img-cap")?.textContent).toBe(
        "Image preview 1",
      );

      publish(1);
      const thirdUrl = publish(2);
      expect(stream.firstElementChild).toBe(turnCard);
      expect(card.firstElementChild?.firstElementChild).toBe(createdImages[0]);
      expect(createdImages[1]?.getAttribute("src")).toBeNull();
      act(() => {
        createdImages[1]!.dispatchEvent(new Event("load"));
      });
      expect(card.firstElementChild?.firstElementChild).toBe(createdImages[0]);
      expect(createdImages[2]?.getAttribute("src")).toBe(thirdUrl);
      act(() => {
        createdImages[2]!.dispatchEvent(new Event("load"));
      });
      expect(card.firstElementChild?.firstElementChild).toBe(createdImages[2]);
      expect(card.querySelector(".msg-img-cap")?.textContent).toBe(
        "Image preview 3",
      );

      publish(3);
      fireEvent.click(trigger);
      expect(drawer.hidden).toBe(false);
      publish();
      expect(turnCard.classList.contains("is-completed")).toBe(true);
      expect(createdImages[3]?.getAttribute("src")).toBeNull();
      act(() => {
        createdImages[3]!.dispatchEvent(new Event("load"));
      });
      expect(turnCard.querySelector(".tool-image-preview")).toBeNull();
    } finally {
      document.createElement = origCreateElement;
    }
  });

  it("previews and downloads generated image batches in a single multi-image grid", async () => {
    const metas = [
      {
        id: "img_0123456789abcdef01234567",
        name: "illustration-1.png",
        mimeType: "image/png",
        bytes: 68,
      },
      {
        id: "img_0123456789abcdef01234568",
        name: "illustration-2.png",
        mimeType: "image/png",
        bytes: 72,
      },
      {
        id: "img_0123456789abcdef01234569",
        name: "illustration-3.png",
        mimeType: "image/png",
        bytes: 76,
      },
    ];
    const entry: Extract<BridgeEntry, { kind: "agent" }> = {
      id: metas[0]!.id,
      kind: "agent",
      text: "",
      ts: "2026-01-01T12:00:01.000Z",
      attachments: metas,
    };

    for (const live of [true, false]) {
      handle?.teardown();
      const snap = makeSnapshot({
        sessionId: "session",
        ownerId: live ? "owner" : "history",
        seq: live ? 0 : 1,
        entries: live ? [] : [entry],
      });
      handle = bootApp({
        autoBootstrap: false,
        fetch: async () => jsonResponse(snap),
      });
      await act(async () => {
        await selectSession("session");
      });
      if (live) {
        MockEventSource.current!.emit("sync", {
          ownerId: "owner",
          seq: 1,
          type: "entry",
          entry,
        });
      }

      const stream = document.getElementById("m-stream")!;
      expect(stream.children.length).toBe(1);
      const reply = stream.querySelector(".agent") as HTMLElement;
      const content = reply.querySelector(".reply-content") as HTMLElement;
      expect(content.hidden).toBe(true);
      expect(content.children.length).toBe(0);
      expect((reply.querySelector(".msg-act") as HTMLElement).hidden).toBe(
        true,
      );
      const attachments = reply.querySelector(
        ".reply-attachments",
      ) as HTMLElement;
      expect(attachments.hidden).toBe(false);
      const grid = attachments.querySelector(".msg-images") as HTMLElement;
      expect(grid.className).toBe("msg-images multi");
      expect(grid.children.length).toBe(3);

      Array.from(grid.children).forEach((card, index) => {
        const meta = metas[index]!;
        const url = `/api/sessions/session/attachments/${meta.id}`;
        expect(card.className).toBe("msg-img-card");
        expect(card.firstElementChild?.getAttribute("src")).toBe(url);
        expect(card.firstElementChild?.getAttribute("alt")).toBe(meta.name);
        fireEvent.click(card);
        expect(document.getElementById("img-scrim")?.hidden).toBe(false);
        const download = document.getElementById(
          "btn-img-download",
        ) as HTMLAnchorElement;
        expect(download.getAttribute("href")).toBe(url);
        expect(download.download).toBe(meta.name);
      });
    }
  });

  it("retains unchanged messages and expanded tools when resyncing the transcript", async () => {
    const snapshot = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 10,
      entries: [
        {
          id: "old",
          kind: "user",
          origin: "desktop",
          ts: "2026-01-01T00:00:00.000Z",
          text: "Dropped from recent history",
        },
        {
          id: "prompt",
          kind: "user",
          origin: "desktop",
          ts: "2026-01-01T00:00:01.000Z",
          text: "Retained prompt",
        },
        {
          id: "tools",
          kind: "tools",
          ts: "2026-01-01T00:00:02.000Z",
          summary: "1 tool call",
          items: [{ callId: "c1", tool: "read", target: "", status: "ok" }],
        },
        {
          id: "reply",
          kind: "agent",
          ts: "2026-01-01T00:00:03.000Z",
          text: "Retained reply",
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async () => jsonResponse(structuredClone(snapshot)),
    });
    const stream = document.getElementById("m-stream")!;
    Object.defineProperty(stream, "scrollHeight", {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(stream, "clientHeight", {
      configurable: true,
      value: 150,
    });
    await act(async () => {
      await selectSession("session");
    });

    const [oldNode, promptNode, turnNode] = Array.from(stream.children);
    const trigger = turnNode!.querySelector(
      ".turn-trace-trigger",
    ) as HTMLButtonElement;
    const drawer = turnNode!.querySelector(".turn-trace-drawer") as HTMLElement;
    fireEvent.click(trigger);
    expect(drawer.hidden).toBe(false);
    stream.scrollTop = 70;
    fireEvent.scroll(stream);

    snapshot.seq++;
    snapshot.entries.shift();
    snapshot.entries.push({
      id: "new",
      kind: "agent",
      ts: "2026-01-01T00:00:04.000Z",
      text: "New reply",
    });

    MockEventSource.current!.emit("resync", {});
    await handle.flush();

    expect(oldNode!.isConnected).toBe(false);
    expect(stream.children[0]).toBe(promptNode);
    expect(stream.children[1]).toBe(turnNode);
    expect(drawer.hidden).toBe(false);
    expect(
      stream.children[2]?.querySelector(".reply-content")?.textContent?.trim(),
    ).toBe("New reply");
    handle.resize();
    expect(stream.scrollTop).toBe(70);
  });

  it("shows only the tool call count until an individual call is opened", async () => {
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 1,
      entries: [
        {
          id: "t_1",
          kind: "tools",
          ts: "2026-12-06T00:00:00Z",
          summary: "已完成 2 次工具调用（1 项失败）",
          items: [
            {
              callId: "c1",
              tool: "read",
              target: "src/a.ts",
              status: "ok",
              meta: "120 chars · 0.1s",
              durationMs: 100,
              preview: {
                kind: "read",
                hunk: "src/a.ts",
                input: "src/a.ts\noffset=1, limit=600",
                output:
                  "[file: src/a.ts | lines 1-1 of 1 | revision=abcd | format=raw]\n  export const a = 1;",
              },
            },
            {
              callId: "c2",
              tool: "exec_command",
              target: "npm test",
              status: "error",
              meta: "exit 1",
              durationMs: 500,
              preview: {
                kind: "exec",
                hunk: ".",
                input: "npm test",
                output: "FAIL: expected 1 to equal 2",
              },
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

    const stream = document.getElementById("m-stream")!;
    const turnCard = stream.firstElementChild as HTMLElement;
    const trigger = turnCard.querySelector(
      ".turn-trace-trigger",
    ) as HTMLButtonElement;
    const drawer = turnCard.querySelector(".turn-trace-drawer") as HTMLElement;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(drawer.hidden).toBe(true);
    const chips = Array.from(
      turnCard.querySelectorAll(".turn-verb-chip"),
      (el) => el.textContent,
    );
    expect(chips).toEqual(["READ", "EXEC"]);
    expect(drawer.querySelector(".tool-summary-title")?.textContent).toBe(
      "2 tool calls",
    );

    fireEvent.click(trigger);
    expect(drawer.hidden).toBe(false);

    const rowButtons =
      drawer.querySelectorAll<HTMLButtonElement>(".tool-row-btn");
    fireEvent.click(rowButtons[0]!);
    const inBody = document.getElementById("diff-body")!;
    const outBody = document.getElementById("diff-out-body")!;
    expect(inBody.textContent).toMatch(/offset=1, limit=600/);
    expect(outBody.textContent).toMatch(/format=raw\]\n  export const a = 1;/);

    fireEvent.click(rowButtons[1]!);
    expect(document.getElementById("diff-verb")?.textContent).toBe("EXEC");
    expect(document.getElementById("diff-out-label")?.textContent).toBe(
      "Output",
    );
    expect(outBody.textContent).toMatch(/FAIL: expected 1 to equal 2/);

    expect(turnCard.classList.contains("is-completed")).toBe(true);
    const toolToggle = document.getElementById("btn-toggle-completed-tools")!;
    expect(document.getElementById("tool-vis-text")?.textContent).toBe(
      "Hide completed tool calls",
    );
    fireEvent.click(toolToggle);
    expect(toolToggle.getAttribute("aria-pressed")).toBe("true");
    expect(stream.classList.contains("hide-completed-tools")).toBe(true);

    fireEvent.click(toolToggle);
    expect(toolToggle.getAttribute("aria-pressed")).toBe("false");
    expect(stream.classList.contains("hide-completed-tools")).toBe(false);
  });

  it("replaces temporary send feedback with a streamed reply or the queue", async () => {
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 1,
    });
    handle = bootApp({
      autoBootstrap: false,
      manualRaf: true,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("session");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    act(() => {
      useComposerStore.getState().setSending("session", true);
      useComposerStore
        .getState()
        .setSendFeedback("session", { id: "first-send", timer: null });
    });

    const stream = document.getElementById("m-stream")!;
    const indicator = () =>
      stream.querySelector(".reply-status-label")?.textContent;
    const summary = () =>
      stream.querySelector<HTMLElement>(".reply-status-summary");
    const dots = () => stream.querySelector<HTMLElement>(".reply-status-dots");

    expect(indicator()).toBe("Sending…");
    expect(summary()?.hidden).toBe(true);
    expect(dots()?.hidden).toBe(true);

    const ts = "2026-12-06T00:00:00Z";
    source.emit("sync", {
      type: "entry",
      seq: 2,
      ownerId: "owner",
      entry: {
        id: "u1",
        clientMsgId: "first-send",
        kind: "user",
        origin: "mobile",
        text: "Question",
        ts,
      },
    });
    expect(indicator()).toBe("Waiting for response");
    const waitingDots = dots()!;
    expect(waitingDots.textContent).toBe("...");
    expect(waitingDots.hidden).toBe(false);
    expect(waitingDots.getAttribute("aria-hidden")).toBe("true");
    const statusIcon = stream.querySelector(".reply-status")?.firstElementChild;
    expect(statusIcon?.getAttribute("src")).toBe("/axiom-icon.svg");

    source.emit("sync", {
      type: "run",
      seq: 3,
      ownerId: "owner",
      running: true,
    });
    expect(indicator()).toBe("Waiting for response");

    const initialSummary = "    command\n\n**Checking the inputs.**";
    source.emit("sync", {
      type: "telemetry",
      seq: 4,
      ownerId: "owner",
      telemetry: { reasoningSummary: "    command" },
    });
    source.emit("sync", {
      type: "telemetry",
      seq: 5,
      ownerId: "owner",
      telemetry: { reasoningSummary: initialSummary },
    });
    expect(summary()?.hidden).toBe(true);

    handle.nextFrame();
    const summaryPanel = summary()!;
    expect(summaryPanel.hidden).toBe(false);
    expect(indicator()).toBe("Thinking");
    expect(summaryPanel.children.length).toBe(1);
    expect(summaryPanel.children[0]?.textContent).toContain(
      "Checking the inputs.",
    );
    expect(dots()?.hidden).toBe(true);

    // A new summary keeps the previous one above it instead of replacing it.
    const firstThought = summaryPanel.children[0];
    source.emit("sync", {
      type: "telemetry",
      seq: 6,
      ownerId: "owner",
      telemetry: { reasoningSummary: "**Comparing options.**" },
    });
    handle.nextFrame();
    expect(summary()).toBe(summaryPanel);
    expect(summaryPanel.children.length).toBe(2);
    expect(summaryPanel.children[0]).toBe(firstThought);
    expect(summaryPanel.children[1]?.textContent).toContain(
      "Comparing options.",
    );

    const content = summaryPanel.children[1]!.firstElementChild;
    source.emit("sync", {
      type: "telemetry",
      seq: 7,
      ownerId: "owner",
      telemetry: { outputRate: 14 },
    });
    handle.nextFrame();
    expect(summaryPanel.children[1]!.firstElementChild).toBe(content);

    // Clearing the summary transitions to Working while preserving thoughts.
    source.emit("sync", {
      type: "telemetry",
      seq: 8,
      ownerId: "owner",
      telemetry: { reasoningSummary: "" },
    });
    handle.nextFrame();
    expect(indicator()).toBe("Working");
    expect(summaryPanel.hidden).toBe(false);
    expect(summaryPanel.children.length).toBe(2);
    expect(dots()?.hidden).toBe(false);

    source.emit("sync", {
      type: "telemetry",
      seq: 9,
      ownerId: "owner",
      telemetry: { reasoningSummary: "Verifying the result." },
    });
    handle.nextFrame();
    expect(indicator()).toBe("Thinking");
    expect(summaryPanel.children.length).toBe(3);

    source.emit("sync", {
      type: "entry",
      seq: 10,
      ownerId: "owner",
      entry: {
        id: "a1",
        kind: "agent",
        streaming: true,
        text: "Here is the answer",
        ts,
      },
    });
    expect(indicator()).toBeUndefined();
    expect(summary()).toBeNull();
    expect(stream.querySelector(".reply-content")).toBeTruthy();
    expect(stream.querySelector(".agent-mini-icon")).toBeNull();

    act(() => {
      useComposerStore
        .getState()
        .setSendFeedback("session", { id: "next-send", timer: null });
    });
    expect(indicator()).toBe("Sending…");

    source.emit("sync", {
      type: "mailbox",
      seq: 11,
      ownerId: "owner",
      queued: [
        {
          id: "q1",
          clientMsgId: "next-send",
          text: "Question",
          origin: "mobile",
          ts,
        },
      ],
    });
    expect(indicator()).toBeUndefined();
    expect(document.getElementById("mailbox-bar")?.hidden).toBe(false);
  });

  it("keeps a run's thoughts across tool calls and remembers the expanded view", async () => {
    const ts = "2026-12-06T00:00:00Z";
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 1,
      running: true,
      entries: [
        { id: "u1", kind: "user", origin: "desktop", text: "Fix it", ts },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      manualRaf: true,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("session");
    });

    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    const stream = document.getElementById("m-stream")!;
    let seq = 1;
    const sync = (event: object) =>
      source.emit("sync", { ownerId: "owner", seq: ++seq, ...event });
    const think = (reasoningSummary: string) => {
      sync({ type: "telemetry", telemetry: { reasoningSummary } });
      handle!.nextFrame();
    };
    const label = () =>
      stream.querySelector(".reply-status-label")?.textContent;
    const toggle = () =>
      stream.querySelector<HTMLButtonElement>(".reply-status-toggle")!;
    const thoughts = () =>
      Array.from(
        stream.querySelector(".reply-status-summary")?.children ?? [],
      ).map((block) => block.textContent?.trim());

    expect(label()).toBe("Waiting for response");

    think("**Reading the tests.**");
    expect(label()).toBe("Thinking");

    think("");
    sync({
      type: "entry",
      entry: {
        id: "t1",
        kind: "tools",
        ts,
        summary: "1 tool call",
        items: [
          { callId: "c1", tool: "exec_command", target: "", status: "running" },
        ],
      },
    });
    expect(label()).toBe("Working");
    expect(thoughts()).toEqual(["Reading the tests."]);
    const pending = stream.querySelector(".turn-trace-only")!;
    expect(pending.querySelector(".reply-status-label")?.textContent).toBe(
      "Working",
    );
    expect(stream.querySelectorAll(".reply-status")).toHaveLength(1);
    expect(pending.querySelector(".turn-status-dot.is-running")).toBeTruthy();
    expect(pending.classList.contains("is-bar-only")).toBe(false);
    const trace = pending.querySelector<HTMLButtonElement>(
      ".turn-trace-trigger",
    )!;
    fireEvent.click(trace);
    expect(trace.getAttribute("aria-expanded")).toBe("true");
    expect(
      pending.querySelector(".turn-trace-drawer .reply-status"),
    ).toBeNull();
    think("**Checking the result.**");
    expect(pending.querySelector(".reply-status-label")?.textContent).toBe(
      "Thinking",
    );
    think("");
    expect(pending.querySelector(".reply-status-label")?.textContent).toBe(
      "Working",
    );

    const reply = { id: "a1", kind: "agent" as const, text: "Found it.", ts };
    sync({ type: "entry", entry: { ...reply, streaming: true } });
    expect(stream.querySelector(".turn-card.agent")).toBe(pending);
    expect(pending.querySelector(".turn-trace-trigger")).toBe(trace);
    expect(trace.getAttribute("aria-expanded")).toBe("true");
    expect(label()).toBeUndefined();
    sync({ type: "entry", entry: { ...reply, streaming: false } });
    expect(label()).toBeUndefined();

    // Collapsed, only thoughts since the latest reply text show.
    think("**Planning the fix.**");
    expect(label()).toBe("Thinking");
    expect(thoughts()).toEqual(["Planning the fix."]);
    expect(toggle().hidden).toBe(false);
    expect(toggle().textContent).toBe("Show all");

    fireEvent.click(toggle());
    expect(thoughts()).toEqual([
      "Reading the tests.",
      "Checking the result.",
      "Planning the fix.",
    ]);
    expect(toggle().textContent).toBe("Show less");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem("axiom_bridge_reasoning_expanded")).toBe("1");

    // A new run starts with no earlier thoughts.
    sync({ type: "run", running: false });
    expect(label()).toBeUndefined();
    sync({ type: "run", running: true });
    think("**Starting over.**");
    expect(thoughts()).toEqual(["Starting over."]);

    fireEvent.click(toggle());
    expect(localStorage.getItem("axiom_bridge_reasoning_expanded")).toBe("0");
    // Ensure ui store didn't leak errors
    expect(useUiStore.getState().toastVisible).toBe(false);
  });

  it("joins Working to the trailing activity only, including after its tools finish", async () => {
    const ts = "2026-12-06T00:00:00Z";
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      running: true,
      entries: [
        { id: "previous", kind: "agent", text: "Checking now.", ts },
        {
          id: "r1",
          kind: "reasoning",
          reasoningKind: "summary",
          text: "Inspecting files.",
          ts,
        },
        {
          id: "t1",
          kind: "tools",
          summary: "1 tool call",
          ts,
          items: [{ callId: "c1", tool: "read", target: "a.ts", status: "ok" }],
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 390,
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("session");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });
    const stream = document.getElementById("m-stream")!;
    const status = () => stream.querySelector(".reply-status");
    const pending = stream.querySelector(".turn-trace-only")!;
    expect(status()?.parentElement).toBe(pending);
    expect(status()?.getAttribute("data-state")).toBe("working");
    expect(stream.children).toHaveLength(2);
    expect(stream.querySelector(".agent .reply-status")).toBeNull();
    expect(pending.querySelector(".turn-status-dot.is-running")).toBeTruthy();
    const interaction = {
      kind: "approval",
      callId: "c1",
      afterEntryId: "t1",
      ts,
      request: {
        kind: "host_command",
        command: "pwd",
        cwd: "/projects",
        justification: "Check path",
        timeoutMs: 5000,
      },
    };
    const prior = pending.querySelector(".reply-status");
    fireEvent.click(document.getElementById("btn-open-drawer")!);
    source.emit("sync", {
      type: "interaction",
      seq: 1,
      ownerId: "owner",
      interaction: { ...interaction, status: "pending" },
    });
    expect(status()).toBe(prior);
    fireEvent.click(document.getElementById("drawer-scrim")!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(status()).toBeNull();
    source.emit("sync", {
      type: "interaction",
      seq: 2,
      ownerId: "owner",
      interaction: { ...interaction, status: "approved" },
    });
    expect(status()?.parentElement).toBe(stream);
    expect(pending.querySelector(".reply-status")).toBeNull();
    source.emit("sync", {
      type: "entry",
      seq: 3,
      ownerId: "owner",
      entry: {
        id: "u2",
        kind: "user",
        origin: "mobile",
        ts,
        text: "New question",
      },
    });
    expect(status()?.getAttribute("data-state")).toBe("waiting");
    expect(status()?.parentElement).toBe(stream);
    source.emit("sync", {
      type: "run",
      seq: 4,
      ownerId: "owner",
      running: false,
    });
    expect(status()).toBeNull();
  });

  it("keeps one visible Working indicator when completed tools are hidden", async () => {
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      running: true,
      entries: [
        {
          id: "t",
          kind: "tools",
          ts: "2026-12-06T00:00:00Z",
          summary: "1 tool call",
          items: [{ callId: "c", tool: "read", target: "a.ts", status: "ok" }],
        },
      ],
    });
    handle = bootApp({
      autoBootstrap: false,
      preferences: { axiom_bridge_hide_completed_tools: "1" },
      fetch: async () => jsonResponse(snap),
    });
    await act(async () => {
      await selectSession("session");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });
    const stream = document.getElementById("m-stream")!;
    expect(stream.querySelectorAll(".reply-status")).toHaveLength(1);
    expect(stream.querySelector(".reply-status")?.parentElement).toBe(stream);
    act(() => useUiStore.getState().toggleHideCompletedTools());
    expect(stream.querySelector(".turn-card.is-completed")).toBeNull();
    expect(
      stream
        .querySelector(".turn-card > .reply-status")
        ?.getAttribute("data-state"),
    ).toBe("working");
    expect(stream.querySelectorAll(".reply-status")).toHaveLength(1);
    source.emit("sync", {
      type: "run",
      ownerId: "owner",
      seq: 1,
      running: false,
    });
    expect(stream.querySelector(".reply-status")).toBeNull();
    expect(
      stream.querySelector(".turn-card.is-completed.is-bar-only"),
    ).toBeTruthy();
  });

  it("fuses reasoning and tool verb chips into the reply card header and wraps markdown tables", async () => {
    const ts = "2026-12-06T00:00:00Z";
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 1,
      entries: [
        { id: "u1", kind: "user", origin: "desktop", text: "Verify", ts },
        {
          id: "r1",
          kind: "reasoning",
          reasoningKind: "summary",
          text: "Checked files before editing.",
          ts,
        },
        {
          id: "t1",
          kind: "tools",
          summary: "4 tool calls",
          ts,
          items: [
            { callId: "c1", tool: "read", target: "a.ts", status: "ok" },
            { callId: "c2", tool: "read", target: "b.ts", status: "ok" },
            { callId: "c3", tool: "edit", target: "a.ts", status: "ok" },
            {
              callId: "c4",
              tool: "exec_command",
              target: "npm test",
              status: "ok",
            },
          ],
        },
        {
          id: "a1",
          kind: "agent",
          ts,
          text: "| Check | Result |\n| --- | --- |\n| Web | 102 passed |",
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

    const stream = document.getElementById("m-stream")!;
    expect(stream.children.length).toBe(2);
    const card = stream.children[1] as HTMLElement;
    expect(card.classList.contains("turn-card")).toBe(true);
    expect(card.querySelector(".model-tag")).toBeNull();

    const chips = Array.from(
      card.querySelectorAll(".turn-verb-chip"),
      (el) => el.textContent,
    );
    expect(chips).toEqual(["THINK", "READ×2", "EDIT", "EXEC"]);

    const drawer = card.querySelector(".turn-trace-drawer") as HTMLElement;
    expect(drawer.hidden).toBe(true);
    fireEvent.click(card.querySelector(".turn-trace-trigger")!);
    expect(drawer.hidden).toBe(false);
    expect(drawer.textContent).toContain("Checked files before editing.");
    expect(drawer.querySelectorAll(".tool-row-btn").length).toBe(4);

    // Markdown table is wrapped in .table-wrap inside the solid reply card.
    const tableWrap = card.querySelector(".bridge-markdown .table-wrap");
    expect(tableWrap?.querySelector("table")).toBeTruthy();
  });
});
