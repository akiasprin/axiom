import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BridgeEntry,
  type BridgeInteraction,
  type BridgeSketchGraph,
  bridgeSlashCommands,
} from "../../../src/protocol_types.ts";
import { selectSession } from "../api/sync.ts";
import { useBridgeStore } from "../store/bridgeStore.ts";
import { useComposerStore } from "../store/composerStore.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import {
  type BootHandle,
  bootApp,
  jsonResponse,
  makeSnapshot,
  MockEventSource,
} from "./harness.tsx";

const sketchGraph: BridgeSketchGraph = {
  revision: 1,
  summary: "Choose how to deliver exports.",
  nodes: [
    {
      id: "choice",
      kind: "decision",
      status: "tentative",
      title: "Export locally",
      detail: "Generate exports on-device.",
      sources: [{ kind: "choice", item: 8, text: "Prefer local exports." }],
    },
    {
      id: "outcome",
      kind: "outcome",
      status: "confirmed",
      title: "Keep exports private",
      priority: 1,
      detail: "Exports contain <private-data>.",
      sources: [{ kind: "message", item: 4, text: "Keep <exports> private." }],
    },
  ],
  links: [
    {
      from: "choice",
      to: "outcome",
      kind: "supports",
      reason: "Local exports stay on the device.",
    },
  ],
  changes: { addedNodes: [], updatedNodes: [], linksChanged: 0 },
};

describe("Interactions, approvals, custom questions, and Sketch graph", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
  });

  it("keeps approvals at their request position during live updates and snapshot renders", async () => {
    const ts = "2026-01-01T12:00:01.000Z";
    const prompt: BridgeEntry = {
      id: "prompt",
      kind: "user",
      origin: "desktop",
      text: "Check workspace",
      ts,
    };
    const tools: BridgeEntry = {
      id: "tools",
      kind: "tools",
      ts,
      summary: "1 tool call",
      items: [
        {
          callId: "connect",
          tool: "connect_directory",
          target: "/workspace",
          status: "running",
        },
      ],
    };
    const approval: BridgeInteraction = {
      callId: "connect",
      kind: "approval",
      ts,
      afterEntryId: tools.id,
      status: "pending",
      request: {
        kind: "connect_directory",
        directory: "/workspace",
        permission: "read-only",
        justification: "",
      },
    };

    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      running: true,
      entries: [prompt],
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async () => jsonResponse(snap),
    });

    await act(async () => {
      await selectSession("session");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    const stream = document.getElementById("m-stream")!;
    let seq = 0;
    const sync = (event: object) =>
      source.emit("sync", { ownerId: "owner", seq: ++seq, ...event });

    sync({ type: "entry", entry: tools });
    sync({ type: "interaction", interaction: approval });

    const [promptNode, toolsNode, pendingCard] = Array.from(stream.children);
    expect(
      pendingCard?.querySelector(".card-kicker")?.firstElementChild
        ?.textContent,
    ).toBe("Approval required");
    expect(stream.children.length).toBe(3);

    // Queued message delivered after approval despite earlier timestamp
    sync({
      type: "entry",
      entry: {
        id: "continue",
        kind: "user",
        origin: "desktop",
        text: "Continue",
        ts: "2026-01-01T12:00:00.000Z",
      },
    });
    const continuation = stream.children[3]!;
    expect(stream.children[2]).toBe(pendingCard);
    expect(
      continuation.querySelector(".bubble")?.firstElementChild?.textContent,
    ).toBe("Continue");

    sync({
      type: "interaction",
      interaction: {
        ...approval,
        status: "approved",
        resolvedAt: "2026-01-01T12:00:02.000Z",
      },
    });
    const resolvedCard = stream.children[2]!;
    expect(
      resolvedCard.querySelector(".card-kicker")?.firstElementChild
        ?.textContent,
    ).toBe("Approved");
    expect(
      stream.children[4]?.querySelector(".reply-status-label")?.textContent,
    ).toBe("Waiting for response");

    for (const legacy of [false, true]) {
      const updatedSnapshot = structuredClone(
        useTranscriptStore.getState().toSnapshot()!,
      );
      if (legacy) {
        delete updatedSnapshot.interactions[0]!.afterEntryId;
      }
      act(() => {
        useTranscriptStore.getState().loadSnapshot(null);
      });
      act(() => {
        useTranscriptStore.getState().loadSnapshot(updatedSnapshot);
      });

      expect(Array.from(stream.children).map((el) => el.className)).toEqual([
        promptNode!.className,
        toolsNode!.className,
        resolvedCard.className,
        continuation.className,
        "reply-status",
      ]);
      expect(
        stream.children[2]?.querySelector(".card-kicker")?.firstElementChild
          ?.textContent,
      ).toBe("Approved");
    }
  });

  it("routes Sketch toggles and slash commands through the active session and browses live graph links", async () => {
    const calls: Array<[string, string, string]> = [];
    let commandError = "";
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      entries: [
        {
          id: "first",
          kind: "user",
          origin: "mobile",
          text: "Earlier message",
          ts: "2026-12-06T00:00:00Z",
        },
      ],
    });

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url.includes("/snapshot")) return jsonResponse(snap);
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
        calls.push([init?.method ?? "POST", url, body.text]);
        return commandError
          ? jsonResponse({ error: commandError }, 400)
          : jsonResponse({});
      },
    });

    act(() => {
      useBridgeStore.setState({ commands: bridgeSlashCommands });
    });
    await act(async () => {
      await selectSession("session");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    act(() => {
      useComposerStore.getState().setDraft("session", "Unsent planning notes");
    });

    const graphButton = document.getElementById("btn-sketch-graph")!;
    const toggle = document.getElementById(
      "btn-sketch-toggle",
    ) as HTMLButtonElement;
    const dialog = document.getElementById("sketch-graph") as HTMLDialogElement;
    const transcriptFirst =
      document.getElementById("m-stream")!.firstElementChild;

    const syncSketch = (seq: number, active: boolean, graph = sketchGraph) =>
      source.emit("sync", {
        ownerId: "owner",
        seq,
        type: "sketch",
        sketch: { active, graph },
      });

    expect(graphButton.hidden).toBe(false);
    expect(graphButton.getAttribute("aria-label")).toBe(
      "Sketch decision graph (off)",
    );

    fireEvent.click(graphButton);
    expect(dialog.open).toBe(true);
    expect(document.getElementById("sketch-empty")?.hidden).toBe(false);

    const status = document.getElementById("sketch-status")!;
    source.emit("sync", {
      ownerId: "owner",
      seq: 1,
      type: "run",
      running: true,
    });
    expect(toggle.disabled).toBe(true);
    expect(status.hidden).toBe(false);
    expect(dialog.open).toBe(true);
    fireEvent.click(toggle);
    expect(calls).toEqual([]);

    source.emit("sync", {
      ownerId: "owner",
      seq: 2,
      type: "run",
      running: false,
    });
    expect(toggle.disabled).toBe(false);
    expect(status.hidden).toBe(true);

    commandError = "Sketch mode change rejected";
    fireEvent.click(toggle);
    await handle.flush();
    expect(status.textContent).toBe("Sketch mode change rejected");
    expect(status.hidden).toBe(false);

    commandError = "";
    fireEvent.click(toggle);
    await handle.flush();
    expect(status.hidden).toBe(true);
    expect(graphButton.dataset.active).toBe("false");

    syncSketch(3, true);
    expect(graphButton.dataset.active).toBe("true");
    expect(toggle.textContent).toBe("Disable Sketch");
    expect(document.getElementById("sketch-empty")?.hidden).toBe(true);
    expect(document.getElementById("sketch-summary")?.textContent).toBe(
      sketchGraph.summary,
    );

    const list = document.getElementById("sketch-nodes")!;
    const detail = document.getElementById("sketch-detail")!;
    const heading = () => detail.querySelector("h4")!;
    expect(list.firstElementChild?.getAttribute("aria-current")).toBe("true");
    expect(heading().textContent).toBe("Keep exports private");
    expect(detail.querySelector(".sketch-node-meta")?.textContent).toBe(
      "Goal · Confirmed · Priority 1",
    );
    expect(detail.querySelector(".sketch-description")?.textContent).toBe(
      "Exports contain <private-data>.",
    );
    expect(detail.querySelector(".sketch-source blockquote")?.textContent).toBe(
      "Keep <exports> private.",
    );
    expect(detail.querySelector(".sketch-reason")?.textContent).toBe(
      "Local exports stay on the device.",
    );

    const incoming = detail.querySelector(".sketch-link")!;
    expect(incoming.firstElementChild?.textContent).toBe("← Supports");
    fireEvent.click(incoming);
    expect(heading().textContent).toBe("Export locally");
    expect(document.activeElement).toBe(heading());
    expect(detail.querySelector(".sketch-source figcaption")?.textContent).toBe(
      "Choice #8",
    );
    expect(
      detail.querySelector(".sketch-link")?.firstElementChild?.textContent,
    ).toBe("→ Supports");

    detail.scrollTop = 17;
    syncSketch(4, true, {
      ...sketchGraph,
      revision: 2,
      nodes: sketchGraph.nodes.map((node) =>
        node.id === "choice" ? { ...node, title: "Export offline" } : node,
      ),
    });
    expect(heading().textContent).toBe("Export offline");
    expect(document.activeElement).toBe(heading());
    expect(detail.scrollTop).toBe(17);

    fireEvent.click(detail.querySelector(".sketch-link")!);
    expect(heading().textContent).toBe("Keep exports private");
    expect(detail.scrollTop).toBe(0);
    expect(
      (document.getElementById("m-input") as HTMLTextAreaElement).value,
    ).toBe("Unsent planning notes");
    expect(document.getElementById("m-stream")?.firstElementChild).toBe(
      transcriptFirst,
    );

    fireEvent.click(toggle);
    await handle.flush();
    syncSketch(5, false);
    expect(graphButton.dataset.active).toBe("false");
    expect(heading().textContent).toBe("Keep exports private");

    const cancel = new Event("cancel", { cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    expect(dialog.open).toBe(false);

    // Reopening after an earlier node navigation must not steal focus to the detail heading.
    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.click(graphButton);
    expect(dialog.open).toBe(true);
    expect(document.activeElement).not.toBe(heading());
    act(() => {
      dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    });
    expect(dialog.open).toBe(false);

    act(() => useComposerStore.getState().setDraft("session", "/ske"));
    expect(
      document.getElementById("command-menu")?.firstElementChild
        ?.firstElementChild?.textContent,
    ).toBe("/sketch [off|graph]");

    for (const command of ["/sketch", "/sketch off"]) {
      act(() => useComposerStore.getState().setDraft("session", command));
      fireEvent.submit(document.getElementById("m-form")!);
      await handle.flush();
    }
    expect(calls).toEqual(
      ["/sketch", "/sketch", "/sketch off", "/sketch", "/sketch off"].map(
        (command) => ["POST", "/api/sessions/session/commands", command],
      ),
    );
  });

  it("mobile WebUI opens a saved Sketch graph locally and scopes its state to the selected session across reconnects", async () => {
    const calls: string[] = [];
    const snapshots = Object.fromEntries(
      ["live", "saved", "older"].map((sid) => [
        sid,
        makeSnapshot({
          sessionId: sid,
          ownerId: sid === "live" ? "owner" : "history",
          seq: 0,
        }),
      ]),
    );
    snapshots.live!.sketch = {
      active: true,
      graph: { ...sketchGraph, summary: "Live graph" },
    };
    snapshots.saved!.sketch = {
      active: false,
      graph: { ...sketchGraph, summary: "Saved graph" },
    };

    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 390,
      fetch: async (url) => {
        calls.push(url);
        const sid = url.split("/")[3]!;
        return jsonResponse(structuredClone(snapshots[sid]!));
      },
    });

    act(() => {
      useBridgeStore.setState({ commands: bridgeSlashCommands });
      useComposerStore.getState().setDraft("live", "Live session draft");
      useComposerStore.getState().setDraft("saved", "/sketch graph");
    });

    await act(async () => {
      await selectSession("live");
    });

    const graphButton = document.getElementById("btn-sketch-graph")!;
    const dialog = document.getElementById("sketch-graph") as HTMLDialogElement;
    const liveSource = MockEventSource.current!;
    fireEvent.click(graphButton);

    const summary = document.getElementById("sketch-summary")!;
    const list = document.getElementById("sketch-nodes")!;
    expect(summary.textContent).toBe("Live graph");
    expect(graphButton.dataset.active).toBe("true");
    fireEvent.click(list.children[1]!);

    const sync = document.getElementById("m-sync-text")!;
    let selectSaved!: Promise<boolean>;
    act(() => {
      selectSaved = selectSession("saved");
    });
    expect(sync.dataset.status).toBe("connecting");
    expect(sync.textContent).toBe("Connecting…");
    await act(async () => {
      await selectSaved;
    });
    expect(sync.dataset.status).toBe("history");
    expect(sync.textContent).toBe("History");
    expect(dialog.open).toBe(false);
    expect(graphButton.dataset.active).toBe("false");

    fireEvent.submit(document.getElementById("m-form")!);
    expect(dialog.open).toBe(true);
    expect(summary.textContent).toBe("Saved graph");
    expect(list.firstElementChild?.getAttribute("aria-current")).toBe("true");
    expect(
      (document.getElementById("m-input") as HTMLTextAreaElement).value,
    ).toBe("/sketch graph");

    liveSource.emit("sync", {
      ownerId: "owner",
      seq: 1,
      type: "sketch",
      sketch: { active: true, graph: sketchGraph },
    });
    expect(summary.textContent).toBe("Saved graph");
    expect(graphButton.dataset.active).toBe("false");

    fireEvent.click(list.children[1]!);
    snapshots.saved!.sketch!.graph.summary = "Reconnected graph";
    MockEventSource.current!.emit("resync", {});
    await handle.flush();
    expect(dialog.open).toBe(true);
    expect(summary.textContent).toBe("Reconnected graph");
    expect(list.children[1]?.getAttribute("aria-current")).toBe("true");

    await act(async () => {
      await selectSession("older");
    });
    fireEvent.click(graphButton);
    expect(dialog.open).toBe(true);
    expect(document.getElementById("sketch-empty")?.hidden).toBe(false);
    expect(list.children.length).toBe(0);

    await act(async () => {
      await selectSession("live");
    });
    expect(dialog.open).toBe(false);
    expect(
      (document.getElementById("m-input") as HTMLTextAreaElement).value,
    ).toBe("Live session draft");
    expect(calls).toEqual(
      ["live", "saved", "saved", "older"].map(
        (sid) => `/api/sessions/${sid}/snapshot?turns=12`,
      ),
    );
  });

  it("preserves a custom single-choice answer through an interaction rerender and submits it", async () => {
    const interaction: BridgeInteraction = {
      kind: "question",
      callId: "decision",
      ts: "2026-01-01T00:00:00Z",
      status: "pending",
      questions: [
        {
          id: "export",
          header: "",
          question: "How should we export?",
          options: [
            { id: "local", label: "Local", description: "Save locally" },
            { id: "shared", label: "Shared", description: "Share the export" },
          ],
        },
      ],
    };
    const calls: Array<[string, unknown]> = [];
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      interactions: [interaction],
      sketch: { active: true, graph: sketchGraph },
    });

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url.includes("/snapshot")) return jsonResponse(snap);
        calls.push([url, JSON.parse(String(init?.body ?? "{}"))]);
        return jsonResponse({});
      },
    });

    await act(async () => {
      await selectSession("session");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    const card = () => document.getElementById("m-stream")!.firstElementChild!;
    const options = () => card().querySelector(".choice-list")!.children;
    const input = () =>
      card().querySelector(".question-custom-input") as HTMLInputElement;
    const submit = () =>
      card().querySelector(".card-actions")!.children[1] as HTMLButtonElement;

    expect(input().hidden).toBe(true);
    expect(submit().disabled).toBe(true);

    fireEvent.click(options()[2]!);
    await handle.flush();
    expect(input().hidden).toBe(false);
    expect(input().getAttribute("maxlength")).toBe("10000");
    expect(document.activeElement).toBe(input());

    for (const invalid of ["   ", "a\u0001b", "x".repeat(10001)]) {
      fireEvent.change(input(), { target: { value: invalid } });
      expect(submit().disabled).toBe(true);
    }

    fireEvent.change(input(), {
      target: { value: " Export to encrypted storage " },
    });
    fireEvent.click(options()[0]!);
    expect(input().hidden).toBe(true);
    expect(options()[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(submit().disabled).toBe(false);

    fireEvent.click(options()[2]!);
    source.emit("sync", {
      ownerId: "owner",
      seq: 1,
      type: "interaction",
      interaction,
    });
    expect(input().value).toBe(" Export to encrypted storage ");
    expect(input().hidden).toBe(false);
    expect(submit().disabled).toBe(false);

    fireEvent.click(submit());
    await handle.flush();
    expect(calls).toEqual([
      [
        "/api/sessions/session/interactions/decision",
        {
          result: {
            status: "answered",
            answers: [
              {
                id: "export",
                selected: [],
                customText: "Export to encrypted storage",
              },
            ],
          },
        },
      ],
    ]);

    source.emit("sync", {
      ownerId: "owner",
      seq: 2,
      type: "interaction",
      interaction: {
        ...interaction,
        status: "answered",
        result: {
          status: "answered",
          answers: [
            {
              id: "export",
              selected: [],
              customText: "Export to encrypted storage",
            },
          ],
        },
      },
    });
    expect(card().querySelector(".question-answer")?.textContent).toBe(
      "Export to encrypted storage",
    );
    expect(card().querySelector(".card-title")?.textContent).toBe(
      "How should we export?",
    );
  });

  it("answers every question in one card and submits the answers in question order", async () => {
    const interaction: BridgeInteraction = {
      kind: "question",
      callId: "multi",
      ts: "2026-01-01T00:00:00Z",
      status: "pending",
      questions: [
        {
          id: "scene",
          header: "Scene type",
          question: "Which animation scene do you want?",
          options: [
            { id: "empty", label: "Empty state", description: "First paint" },
            { id: "status", label: "Status", description: "Live state" },
          ],
        },
        {
          id: "route",
          header: "Route",
          question: "Which implementation route?",
          options: [
            { id: "css", label: "CSS", description: "Keyframes only" },
            { id: "canvas", label: "Canvas", description: "Animated layer" },
          ],
        },
      ],
    };
    const calls: Array<[string, unknown]> = [];
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      interactions: [interaction],
    });

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url.includes("/snapshot")) return jsonResponse(snap);
        calls.push([url, JSON.parse(String(init?.body ?? "{}"))]);
        return jsonResponse({});
      },
    });

    await act(async () => {
      await selectSession("session");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    const card = () => document.getElementById("m-stream")!.firstElementChild!;
    const lists = () => Array.from(card().querySelectorAll(".choice-list"));
    const steps = () =>
      Array.from(card().querySelectorAll(".question-step")).map(
        (step) => step.textContent,
      );
    const submit = () =>
      card().querySelector(".card-actions")!.children[1] as HTMLButtonElement;

    expect(card().querySelector(".question-count")?.textContent).toBe(
      "2 questions",
    );
    expect(lists()).toHaveLength(2);
    // Each question keeps its own prompt next to its options.
    expect(
      Array.from(card().querySelectorAll(".card-title")).map(
        (title) => title.textContent,
      ),
    ).toEqual([
      "Which animation scene do you want?",
      "Which implementation route?",
    ]);
    expect(steps()).toEqual([
      "Question 1 of 2 · Scene type",
      "Question 2 of 2 · Route",
    ]);
    // One card, one action row: every question must be answered first.
    expect(card().querySelectorAll(".card-actions")).toHaveLength(1);
    expect(submit().disabled).toBe(true);

    fireEvent.click(lists()[0]!.children[0]!);
    await handle.flush();
    expect(submit().disabled).toBe(true);

    fireEvent.click(lists()[1]!.children[1]!);
    await handle.flush();
    expect(submit().disabled).toBe(false);

    fireEvent.click(submit());
    await handle.flush();
    expect(calls).toEqual([
      [
        "/api/sessions/session/interactions/multi",
        {
          result: {
            status: "answered",
            answers: [
              { id: "scene", selected: ["empty"] },
              { id: "route", selected: ["canvas"] },
            ],
          },
        },
      ],
    ]);

    source.emit("sync", {
      ownerId: "owner",
      seq: 1,
      type: "interaction",
      interaction: {
        ...interaction,
        status: "answered",
        result: {
          status: "answered",
          answers: [
            { id: "scene", selected: ["empty"] },
            { id: "route", selected: ["canvas"] },
          ],
        },
      },
    });
    expect(
      Array.from(card().querySelectorAll(".question-answer")).map(
        (answer) => answer.textContent,
      ),
    ).toEqual(["Empty state", "Canvas"]);
    expect(
      card().querySelectorAll(".question-summary .question-answer"),
    ).toHaveLength(2);
  });

  it("keeps single-question prompts, details, and answers in place", async () => {
    const options = [
      { id: "keep", label: "Keep", description: "Keep it" },
      { id: "discard", label: "Discard", description: "Remove it" },
    ];
    const interactions: BridgeInteraction[] = [
      {
        kind: "question",
        callId: "pending_single",
        ts: "2026-01-01T00:00:00Z",
        status: "pending",
        questions: [
          { id: "scene", header: "Scene", question: "Which scene?", options },
        ],
      },
      {
        kind: "question",
        callId: "flow_discard",
        ts: "2026-01-01T00:00:01Z",
        status: "pending",
        questions: [
          {
            id: "discard_worktree",
            header: "Discard",
            question: "Discard the worktree?",
            options,
            presentation: { actionButtons: true, details: "3 files changed" },
          },
        ],
      },
      {
        kind: "question",
        callId: "answered_single",
        ts: "2026-01-01T00:00:02Z",
        status: "answered",
        questions: [
          { id: "route", header: "Route", question: "Which route?", options },
        ],
        result: {
          status: "answered",
          answers: [{ id: "route", selected: ["keep"] }],
        },
      },
      {
        kind: "question",
        callId: "flow_answered",
        ts: "2026-01-01T00:00:03Z",
        status: "answered",
        questions: [
          { id: "target", header: "Target", question: "Merge where?", options },
        ],
        result: {
          status: "answered",
          answers: [{ id: "target", selected: ["keep"] }],
        },
      },
    ];
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      interactions,
    });

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url) =>
        url.includes("/snapshot") ? jsonResponse(snap) : jsonResponse({}),
    });

    await act(async () => {
      await selectSession("session");
    });
    MockEventSource.current!.emit("sessions", { sessions: [] });

    const card = (callId: string) =>
      document.querySelector(`[data-interaction-call-id="${callId}"]`)!;
    // Count every match: a missing or duplicated element must fail.
    const texts = (callId: string, selector: string) =>
      Array.from(card(callId).querySelectorAll(selector)).map(
        (el) => el.textContent,
      );

    // A pending question shows its prompt under the header, once.
    expect(texts("pending_single", ".question-label")).toEqual(["Scene"]);
    expect(texts("pending_single", ".card-title")).toEqual(["Which scene?"]);
    expect(texts("pending_single", ".question-step")).toEqual([]);

    // A worktree discard shows what it removes, opened, before confirming.
    expect(texts("flow_discard", ".card-title")).toEqual([
      "Discard the worktree?",
    ]);
    const details =
      card("flow_discard").querySelectorAll<HTMLDetailsElement>(
        ".question-details",
      );
    expect(details).toHaveLength(1);
    expect(details[0]!.open).toBe(true);
    expect(details[0]!.textContent).toContain("3 files changed");

    // An answered question shows its choice once, below the prompt.
    expect(texts("answered_single", ".card-title")).toEqual(["Which route?"]);
    expect(texts("answered_single", ".question-answer")).toEqual(["Keep"]);
    expect(
      texts("answered_single", ".question-heading .question-answer"),
    ).toEqual([]);

    // An answered flow question carries its choice in the header instead.
    expect(texts("flow_answered", ".card-title")).toEqual([]);
    expect(texts("flow_answered", ".question-answer")).toEqual(["Keep"]);
    expect(
      texts("flow_answered", ".question-heading .question-answer"),
    ).toEqual(["Keep"]);
  });

  it("renders worktree subscription approval with countdown and resolves subscribe or muted states", async () => {
    const calls: Array<[string, unknown]> = [];
    const approval: BridgeInteraction = {
      callId: "sub_main_1",
      kind: "approval",
      ts: "2026-01-01T12:00:00.000Z",
      status: "pending",
      request: {
        kind: "worktree_subscription",
        target: "main",
        targetLabel: "main (sess_main)",
        justification: "[main_advanced] Main advanced to abc123",
        timeoutMs: 35_000,
        deadlineAt: Date.now() + 35_000,
      },
    };
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      interactions: [approval],
    });

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url.includes("/snapshot")) return jsonResponse(snap);
        calls.push([url, JSON.parse(String(init?.body ?? "{}"))]);
        return jsonResponse({});
      },
    });

    await act(async () => {
      await selectSession("session");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    const card = () =>
      document.querySelector(
        '#m-stream [data-interaction-call-id="sub_main_1"]',
      )!;
    expect(
      card().querySelector(".card-kicker")?.firstElementChild?.textContent,
    ).toMatch(/^Worktree subscription \(\d+s\)$/);
    expect(card().querySelector(".cmd-block")?.textContent).toBe(
      "Subscribe to main (sess_main)",
    );

    const buttons = card().querySelectorAll<HTMLButtonElement>(
      ".card-actions button",
    );
    expect(buttons[0]?.textContent).toMatch(/^✕ Don't subscribe \(\d+s\)$/);
    expect(buttons[1]?.textContent).toBe("✓ Subscribe");

    fireEvent.click(buttons[1]!);
    await handle.flush();
    expect(calls).toEqual([
      ["/api/sessions/session/interactions/sub_main_1", { decision: "allow" }],
    ]);

    source.emit("sync", {
      ownerId: "owner",
      seq: 1,
      type: "interaction",
      interaction: {
        ...approval,
        status: "approved",
        resolvedBy: "mobile",
        resolvedAt: "2026-01-01T12:00:05.000Z",
      },
    });
    expect(
      card().querySelector(".card-kicker")?.firstElementChild?.textContent,
    ).toBe("Subscribed");
    expect(card().textContent).toContain("Following future notices");

    source.emit("sync", {
      ownerId: "owner",
      seq: 2,
      type: "interaction",
      interaction: {
        ...approval,
        status: "denied",
        resolvedBy: "timeout",
        resolvedAt: "2026-01-01T12:00:35.000Z",
      },
    });
    expect(
      card().querySelector(".card-kicker")?.firstElementChild?.textContent,
    ).toBe("Not subscribed");
    expect(card().textContent).toContain(
      "Muted (use /worktree sub main later)",
    );
  });
});
