import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BridgeEntry,
  type BridgeInteraction,
  bridgeSlashCommands,
} from "../../../src/protocol_types.ts";
import {
  loadEarlierMessages,
  selectSession,
  setSessionDirectory,
} from "../api/sync.ts";
import { getActionSessionId, useBridgeStore } from "../store/bridgeStore.ts";
import { useComposerStore } from "../store/composerStore.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import {
  type BootHandle,
  bootApp,
  jsonResponse,
  makeSessionSummary,
  makeSnapshot,
  MockEventSource,
} from "./harness.tsx";

describe("Composer, slash commands, model picker, caching, and mailbox", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
  });

  it("switches composer drafts and keeps unchanged controls mounted", async () => {
    let finishSelection: (() => void) | null = null;
    const baseSnapshot = makeSnapshot({
      ownerId: "owner",
      seq: 0,
      model: "test-model",
      plan: {
        revision: 1,
        updatedAt: "2026-01-01T00:00:00Z",
        steps: [{ step: "Check the draft", status: "pending" }],
      },
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url) => {
        if (url.includes("/first/")) {
          return jsonResponse({
            ...structuredClone(baseSnapshot),
            sessionId: "first",
            queued: [
              {
                id: "q1",
                text: "Queued in first",
                origin: "desktop",
                ts: "2026-01-01T00:00:00Z",
              },
            ],
          });
        }
        return new Promise<Response>((resolve) => {
          finishSelection = () =>
            resolve(
              jsonResponse({
                ...structuredClone(baseSnapshot),
                sessionId: "second",
                queued: [],
              }),
            );
        });
      },
    });

    act(() => {
      useBridgeStore.setState({ commands: bridgeSlashCommands });
      for (const id of ["first", "second"]) {
        useComposerStore.getState().setDraft(id, "/fa");
        useComposerStore.getState().addPendingImage(id, {
          id: "photo",
          name: id,
          mimeType: "image/png",
          bytes: 10,
          url: `/${id}`,
        });
      }
    });

    await act(async () => {
      await selectSession("first");
    });
    MockEventSource.current!.emit("sessions", { sessions: [] });

    const mailbox = document.getElementById("mailbox-bar")!;
    const input = document.getElementById("m-input") as HTMLTextAreaElement;
    const menu = document.getElementById("command-menu")!;
    const option = menu.firstElementChild as HTMLButtonElement;
    const images = document.getElementById("draft-images-bar")!;
    const firstPhoto = images.firstElementChild!;
    const summary = document.getElementById("plan-summary")!.firstElementChild!;
    const speed = document.getElementById("btn-speed") as HTMLButtonElement;
    const model = document.getElementById("btn-model") as HTMLButtonElement;
    const send = document.getElementById("m-send-btn") as HTMLButtonElement;

    input.focus();
    let switchingPromise!: Promise<boolean>;
    act(() => {
      switchingPromise = selectSession("second");
    });

    expect(mailbox.hidden).toBe(false);
    expect(input.value).toBe("/fa");
    expect(document.activeElement).toBe(input);
    expect(images.firstElementChild).toBe(firstPhoto);
    expect(menu.firstElementChild).toBe(option);
    for (const button of [option, speed, model, send]) {
      expect(button.disabled).toBe(false);
    }

    fireEvent.click(option);
    expect(useComposerStore.getState().drafts["first"]).toBe("/fa");
    expect(document.getElementById("plan-summary")!.firstElementChild).toBe(
      summary,
    );

    let switchedResult = false;
    await act(async () => {
      finishSelection?.();
      switchedResult = await switchingPromise;
    });
    expect(switchedResult).toBe(true);

    expect(mailbox.hidden).toBe(true);
    expect(input.value).toBe("/fa");
    expect(document.activeElement).toBe(input);
    expect(menu.firstElementChild).toBe(option);
    for (const button of [option, speed, model, send]) {
      expect(button.disabled).toBe(false);
    }
    expect(document.getElementById("plan-summary")!.firstElementChild).toBe(
      summary,
    );
    const secondPhoto = images.firstElementChild!;
    expect(secondPhoto).not.toBe(firstPhoto);
    expect(secondPhoto.firstElementChild?.getAttribute("src")).toBe("/second");

    MockEventSource.current!.emit("sessions", { sessions: [] });
    expect(images.firstElementChild).toBe(secondPhoto);
    fireEvent.click(option);
    expect(useComposerStore.getState().drafts["first"]).toBe("/fa");
    expect(useComposerStore.getState().drafts["second"]).toBe("/fast ");
  });

  it("renders Proposal C model badge, Plan strip above composer, and live Bento cards", async () => {
    const snap = makeSnapshot({
      sessionId: "session",
      title: "Proposal C",
      workspace: "axiom",
      model: "gpt-5.4",
      ownerId: "owner",
      permission: "read-write",
      tuiAttached: true,
      running: false,
      seq: 1,
      plan: {
        revision: 1,
        updatedAt: "2026-12-06T00:00:00Z",
        steps: [
          { step: "分析协议", status: "completed" },
          { step: "落地 WebUI", status: "in_progress" },
          { step: "运行单测", status: "pending" },
        ],
      },
      telemetry: { inputTokens: 64000, contextWindow: 200000, outputRate: 120 },
      graphs: [
        {
          id: "g1",
          status: "running",
          nodes: [
            { id: "n1", label: "排查 SSE", status: "completed", dependsOn: [] },
            {
              id: "n2",
              label: "修复 Hub",
              status: "running",
              dependsOn: ["n1"],
              summary: "编辑 hub.ts",
            },
          ],
        },
      ],
      entries: [
        {
          id: "a_1",
          kind: "agent",
          ts: "2026-12-06T00:00:00Z",
          text: "已完成修改",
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
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    const stream = document.getElementById("m-stream")!;
    const agentRow = stream.firstElementChild as HTMLElement;
    expect(agentRow.getAttribute("tabindex")).toBe("0");
    expect(agentRow.querySelector(".bubble")).toBeTruthy();
    expect(agentRow.querySelector(".agent-mini-icon")).toBeNull();
    const metadata = agentRow.querySelector(".turn-bar .reply-meta")!;
    expect(metadata.querySelector(".model-tag")).toBeNull();
    expect(metadata.querySelector("time")?.getAttribute("datetime")).toBe(
      "2026-12-06T00:00:00Z",
    );
    expect(metadata.querySelector(".msg-act")?.textContent).toBe("Copy");

    const planStrip = document.getElementById(
      "plan-strip",
    ) as HTMLDetailsElement;
    const planSummary = document.getElementById("plan-summary")!;
    const planSteps = document.getElementById("plan-steps")!;
    expect(planStrip.hidden).toBe(false);
    expect(planStrip.open).toBe(false);
    expect(planSummary.querySelector(".plan-label")?.textContent).toBe(
      "Plan 1/3",
    );
    expect(planSummary.querySelector(".plan-step-text")?.textContent).toBe(
      "落地 WebUI",
    );
    expect(
      Array.from(planSteps.children).map((item) => [
        item.querySelector(".plan-step-name")?.textContent,
        item.querySelector(".plan-step-status")?.textContent,
      ]),
    ).toEqual([
      ["分析协议", "Completed"],
      ["落地 WebUI", "In progress"],
      ["运行单测", "Pending"],
    ]);
    expect(planSteps.children[1]?.getAttribute("aria-current")).toBe("step");

    const dagCard = document.getElementById("bento-dag-card")!;
    expect(dagCard.querySelector('[data-dag-node-list="true"]')).toBeTruthy();
    const ctxCard = document.getElementById("bento-ctx-card")!;
    expect(ctxCard.querySelector(".ctx-track")).toBeTruthy();

    planStrip.open = true;
    source.emit("sync", {
      ownerId: "owner",
      seq: 2,
      type: "plan",
      plan: {
        revision: 2,
        updatedAt: "2026-12-06T00:00:01Z",
        steps: ["分析协议", "落地 WebUI", "运行单测"].map((step) => ({
          step,
          status: "completed",
        })),
      },
    });
    expect(planStrip.hidden).toBe(true);
    expect(planStrip.open).toBe(false);
    expect(planSummary.children.length).toBe(0);
    expect(planSteps.children.length).toBe(0);

    source.emit("sync", {
      ownerId: "owner",
      seq: 3,
      type: "plan",
      plan: {
        revision: 3,
        updatedAt: "2026-12-06T00:00:02Z",
        steps: [{ step: "检查结果", status: "pending" }],
      },
    });
    expect(planStrip.hidden).toBe(false);
    expect(planStrip.open).toBe(false);
    expect(planSummary.querySelector(".plan-label")?.textContent).toBe(
      "Plan 0/1",
    );

    source.emit("sync", { ownerId: "owner", seq: 4, type: "plan", plan: null });
    expect(planStrip.hidden).toBe(true);
    expect(planSteps.children.length).toBe(0);

    source.emit("sync", {
      ownerId: "owner",
      seq: 5,
      type: "telemetry",
      telemetry: {
        inputTokens: 100000,
        contextWindow: 200000,
        outputRate: 135,
      },
    });
    expect(ctxCard.querySelector(".ctx-val")?.textContent).toBe(
      "100k / 200k tokens",
    );
    expect(ctxCard.querySelector(".ctx-usage-aside")?.textContent).toBe("50%");
    expect(
      ctxCard.querySelector(".ctx-track")?.getAttribute("aria-valuenow"),
    ).toBe("50");
    expect(ctxCard.querySelector('[data-fact="model"]')?.textContent).toBe(
      "gpt-5.4",
    );
    expect(
      ctxCard.querySelector('[data-fact="model"]')?.previousElementSibling
        ?.textContent,
    ).toBe("Model");

    source.emit("sync", {
      ownerId: "owner",
      seq: 6,
      type: "telemetry",
      telemetry: { inputTokens: 912_000, contextWindow: 1_000_000 },
    });
    expect(ctxCard.querySelector(".ctx-val")?.textContent).toBe(
      "912k / 1M tokens",
    );
    expect(
      ctxCard.querySelector(".ctx-usage")?.getAttribute("data-level"),
    ).toBe("danger");
  });

  it("routes slash drafts, speed changes, and the model menu to the session command API", async () => {
    const calls: Array<[string, string]> = [];
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      model: "org/old",
    });
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url.includes("/snapshot")) return jsonResponse(snap);
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
        calls.push([url, body.text]);
        return jsonResponse(
          body.text === "/models"
            ? { models: ["org/old", "org/new"] }
            : { output: "Command completed" },
        );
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
      useComposerStore.getState().setDraft("session", "/fa");
    });

    const menu = document.getElementById("command-menu")!;
    expect(menu.hidden).toBe(false);
    expect(menu.firstElementChild?.firstElementChild?.textContent).toBe(
      "/fast [on|off|ultra|status]",
    );
    expect(document.getElementById("btn-model-name")?.textContent).toBe(
      "org/old",
    );
    expect(document.getElementById("btn-model-effort")?.hidden).toBe(true);
    expect(document.getElementById("model-effort-current")?.textContent).toBe(
      "DEF",
    );
    expect(document.getElementById("model-effort-current")?.dataset.state).toBe(
      "default",
    );
    const speed = document.getElementById("btn-speed")!;
    expect(speed.dataset.speed).toBe("normal");

    const syncedTiers = [
      {
        serviceTier: "fast",
        speedMode: "fast",
        label: "Fast speed. Switch to Ultrafast",
      },
      {
        serviceTier: "ultrafast",
        speedMode: "ultrafast",
        label: "Ultrafast speed. Switch to Standard",
      },
      {
        serviceTier: "none",
        speedMode: "normal",
        label: "Standard speed. Switch to Fast",
      },
    ];
    for (const [
      index,
      { serviceTier, speedMode, label },
    ] of syncedTiers.entries()) {
      fireEvent.click(speed);
      source.emit("sync", {
        type: "session_settings",
        ownerId: "owner",
        seq: index + 1,
        settings: { title: "", model: "org/old", serviceTier },
      });
      await handle.flush();
      expect(speed.dataset.speed).toBe(speedMode);
      expect(speed.getAttribute("aria-label")).toBe(label);
    }
    expect(
      (document.getElementById("m-input") as HTMLTextAreaElement).value,
    ).toBe("/fa");

    act(() => useComposerStore.getState().setDraft("session", "/model"));
    expect(
      Array.from(menu.children).map(
        (option) => option.firstElementChild?.textContent,
      ),
    ).toEqual(["/models [full-model-id]"]);

    act(() => useComposerStore.getState().setDraft("session", "/models"));
    fireEvent.submit(document.getElementById("m-form")!);
    await handle.flush();

    const modelMenu = document.getElementById("model-picker")!;
    const modelOptions = document.getElementById("model-picker-options")!;
    expect(modelMenu.hidden).toBe(false);
    expect(
      document.getElementById("btn-model")?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      Array.from(modelOptions.children).map(
        (option) => (option as HTMLElement).dataset.model,
      ),
    ).toEqual(["org/old", "org/new"]);
    expect(modelOptions.children[0]?.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(modelOptions.children[1]!);
    await handle.flush();
    source.emit("sync", {
      type: "session_settings",
      ownerId: "owner",
      seq: 4,
      settings: { title: "", model: "org/new", serviceTier: "none" },
    });
    expect(document.getElementById("btn-model-name")?.textContent).toBe(
      "org/new",
    );
    expect(modelMenu.hidden).toBe(true);
    expect(
      document.getElementById("btn-model")?.getAttribute("aria-expanded"),
    ).toBe("false");

    act(() => useComposerStore.getState().setDraft("session", "/fast status"));
    fireEvent.submit(document.getElementById("m-form")!);
    await handle.flush();
    expect(document.getElementById("command-output")?.textContent).toBe(
      "Command completed",
    );

    act(() => useComposerStore.getState().setDraft("session", "//status"));
    fireEvent.submit(document.getElementById("m-form")!);
    await handle.flush();

    expect(calls).toEqual([
      ...[
        "/fast on",
        "/fast ultra",
        "/fast off",
        "/models",
        "/models org/new",
        "/fast status",
      ].map((text) => ["/api/sessions/session/commands", text]),
      ["/api/sessions/session/messages", "/status"],
    ]);
  });

  it("/permission follows the TUI selection and sends the chosen mode as a command", async () => {
    const calls: string[] = [];
    const permissions = ["read-only", "read-write", "bypass-permissions"];
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      model: "test",
      permission: "read-write",
    });

    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 390,
      fetch: async (url, init) => {
        if (url.includes("/snapshot")) return jsonResponse(snap);
        const { text } = JSON.parse(String(init?.body ?? "{}")) as {
          text: string;
        };
        calls.push(`${url} ${text}`);
        return jsonResponse(
          text === "/permission"
            ? { output: "Permission: read-write", permissions }
            : { output: "Permission: bypass-permissions" },
        );
      },
    });

    await act(async () => {
      await selectSession("session");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    act(() => useComposerStore.getState().setDraft("session", "/permission"));
    fireEvent.submit(document.getElementById("m-form")!);
    await handle.flush();

    const options = document.getElementById("permission-options")!;
    expect(options.hidden).toBe(false);
    expect(Array.from(options.children).map((b) => b.textContent)).toEqual(
      permissions,
    );
    expect((options.children[1] as HTMLButtonElement).disabled).toBe(true);

    source.emit("sync", {
      type: "session_settings",
      ownerId: "owner",
      seq: 1,
      settings: { title: "", model: "test", permission: "read-only" },
    });
    expect(options.children[0]?.getAttribute("aria-pressed")).toBe("true");
    expect((options.children[1] as HTMLButtonElement).disabled).toBe(false);

    act(() =>
      useComposerStore.getState().setDraft("session", "keep this draft"),
    );
    fireEvent.click(options.children[2]!);
    await handle.flush();

    expect(calls).toEqual([
      "/api/sessions/session/commands /permission",
      "/api/sessions/session/commands /permission bypass-permissions",
    ]);
    expect(
      (document.getElementById("m-input") as HTMLTextAreaElement).value,
    ).toBe("keep this draft");
    expect(options.hidden).toBe(true);
    expect(document.getElementById("command-output")?.textContent).toBe(
      "Permission: bypass-permissions",
    );
  });

  it("selects reasoning effort and follows live session settings in the model picker", async () => {
    const commands: string[] = [];
    const snap = makeSnapshot({
      sessionId: "session",
      ownerId: "owner",
      seq: 0,
      model: "org/current",
      reasoningEffort: "medium",
    });

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url.includes("/snapshot")) return jsonResponse(snap);
        const { text } = JSON.parse(String(init?.body ?? "{}")) as {
          text: string;
        };
        commands.push(text);
        return jsonResponse(
          text === "/models" ? { models: ["org/current"] } : {},
        );
      },
    });

    await act(async () => {
      await selectSession("session");
    });
    const source = MockEventSource.current!;
    source.emit("sessions", { sessions: [] });

    const trigger = document.getElementById("btn-model")!;
    const effortBadge = document.getElementById("btn-model-effort")!;
    const effortCurrent = document.getElementById("model-effort-current")!;
    const efforts = document.getElementById("model-effort-options")!;

    expect(document.getElementById("btn-model-name")?.textContent).toBe(
      "org/current",
    );
    expect(effortBadge.hidden).toBe(false);
    expect(effortBadge.textContent).toBe("MED");
    expect(effortCurrent.hidden).toBe(false);
    expect(effortCurrent.textContent).toBe("MED");
    expect(effortCurrent.dataset.state).toBe("active");

    fireEvent.click(trigger);
    await handle.flush();

    expect(
      Array.from(efforts.children).map(
        (option) => (option as HTMLElement).dataset.effort,
      ),
    ).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(
      Array.from(efforts.children).map((option) => option.textContent),
    ).toEqual(["NONE", "LOW", "MED", "HIGH", "XHI", "MAX"]);
    expect(efforts.children[2]?.getAttribute("aria-checked")).toBe("true");

    source.emit("sync", {
      type: "session_settings",
      ownerId: "owner",
      seq: 1,
      settings: { title: "", model: "org/current", reasoningEffort: "high" },
    });
    expect(effortBadge.textContent).toBe("HIGH");
    expect(effortCurrent.textContent).toBe("HIGH");
    expect(effortCurrent.dataset.state).toBe("active");
    expect(efforts.children[2]?.getAttribute("aria-checked")).toBe("false");
    expect(efforts.children[3]?.getAttribute("aria-checked")).toBe("true");

    (efforts.children[3] as HTMLButtonElement).focus();
    const rightEvent = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      efforts.dispatchEvent(rightEvent);
    });
    expect(rightEvent.defaultPrevented).toBe(true);
    expect((document.activeElement as HTMLElement)?.dataset.effort).toBe(
      "xhigh",
    );

    fireEvent.click(efforts.children[4]!);
    await handle.flush();
    expect(commands).toEqual(["/models", "/effort xhigh"]);
    expect(document.getElementById("model-picker")?.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  it("warms all listed conversations in bounded batches and shows a cached conversation before replay", async () => {
    const loads: string[] = [];
    const pending = new Map<string, () => void>();
    const directory = ["a", "b", "c", "d"].map((id) =>
      makeSessionSummary({ id, title: id, ownerId: `${id}-owner`, live: true }),
    );

    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 390,
      fetch: (url) =>
        new Promise<Response>((resolve) => {
          loads.push(url);
          const id = url.split("/")[3]!;
          pending.set(id, () =>
            resolve(
              jsonResponse(
                makeSnapshot({
                  sessionId: id,
                  title: id,
                  ownerId: `${id}-owner`,
                  seq: 1,
                  entries: [
                    {
                      id: `entry-${id}`,
                      kind: "user",
                      origin: "desktop",
                      ts: "2026-01-01T00:00:00Z",
                      text: `Cached ${id}`,
                    },
                  ],
                }),
              ),
            ),
          );
        }),
    });

    act(() => {
      useBridgeStore.setState({ device: { id: "d1", name: "paired" } });
      setSessionDirectory(directory);
    });

    const pathFor = (id: string) => `/api/sessions/${id}/snapshot?turns=12`;
    let first!: Promise<boolean>;
    act(() => {
      first = selectSession("a");
    });
    expect(loads).toEqual([pathFor("a")]);

    let firstOk = false;
    await act(async () => {
      pending.get("a")?.();
      firstOk = await first;
    });
    expect(firstOk).toBe(true);
    expect(loads).toEqual(["a", "b", "c"].map(pathFor));

    const oldStream = MockEventSource.current!;
    act(() => pending.get("b")?.());
    await handle.flush();
    expect(loads).toEqual(["a", "b", "c", "d"].map(pathFor));

    act(() => {
      pending.get("c")?.();
      pending.get("d")?.();
    });
    await handle.flush();

    let selected!: Promise<boolean>;
    act(() => {
      selected = selectSession("b");
    });
    const stream = document.getElementById("m-stream")!;
    const row = stream.firstElementChild!;
    expect(row.querySelector(".bubble")?.firstElementChild?.textContent).toBe(
      "Cached b",
    );
    expect(getActionSessionId(useBridgeStore.getState())).toBeNull();
    let selectedOk = false;
    await act(async () => {
      selectedOk = await selected;
    });
    expect(selectedOk).toBe(true);
    expect(loads.length).toBe(4);

    oldStream.emit("sync", {
      ownerId: "a-owner",
      seq: 2,
      type: "entry",
      entry: {
        id: "stale",
        kind: "user",
        origin: "desktop",
        ts: "2026-01-01T00:00:01Z",
        text: "Stale",
      },
    });
    const live = MockEventSource.current!;
    live.emit("sync", {
      ownerId: "b-owner",
      seq: 2,
      type: "entry",
      entry: {
        id: "new",
        kind: "user",
        origin: "desktop",
        ts: "2026-01-01T00:00:02Z",
        text: "Replayed",
      },
    });
    live.emit("sessions", { sessions: directory });

    expect(getActionSessionId(useBridgeStore.getState())).toBe("b");
    expect(stream.firstElementChild).toBe(row);
    expect(stream.children.length).toBe(2);
    expect(
      stream.children[1]?.querySelector(".bubble")?.firstElementChild
        ?.textContent,
    ).toBe("Replayed");
  });

  it("trims loaded history on switching and keeps approvals relevant to the cached window", async () => {
    const loads: string[] = [];
    const entries: BridgeEntry[] = Array.from({ length: 15 }, (_, index) => ({
      id: `entry-${index}`,
      kind: "user",
      origin: "desktop",
      text: `Message ${index}`,
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    }));
    const toolEntry: BridgeEntry = {
      id: "tools",
      kind: "tools",
      ts: entries[entries.length - 1]!.ts,
      summary: "1 tool call",
      items: [
        { callId: "retained-tool", tool: "read", target: "", status: "ok" },
      ],
    };
    const makeApproval = (
      callId: string,
      resolvedAt: string,
      afterEntryId?: string,
    ): BridgeInteraction => ({
      kind: "approval",
      callId,
      status: "approved",
      ts: entries[0]!.ts,
      resolvedAt,
      afterEntryId,
      request: {
        kind: "connect_directory",
        callId,
        directory: "/workspace",
        permission: "read-only",
        justification: "",
      },
    });
    const expired = makeApproval("expired", entries[1]!.ts);
    const retained = [
      makeApproval("resolved-in-window", entries[3]!.ts),
      makeApproval("retained-tool", entries[1]!.ts, entries[1]!.id),
    ];

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url) => {
        loads.push(url);
        const sessionId = url.split("/")[3]!;
        const recent = url.endsWith("?turns=12");
        return jsonResponse(
          makeSnapshot({
            sessionId,
            ownerId: "owner",
            seq: 5,
            entries:
              sessionId === "a"
                ? [...(recent ? entries.slice(-12) : entries), toolEntry]
                : [],
            interactions:
              sessionId === "a"
                ? recent
                  ? retained
                  : [expired, ...retained]
                : [],
            hasEarlierEntries: sessionId === "a" && recent ? true : undefined,
          }),
        );
      },
    });

    await act(async () => {
      await selectSession("a");
    });

    const stream = document.getElementById("m-stream")!;
    expect(stream.children.length).toBe(16);
    expect(stream.firstElementChild?.className).toBe("earlier-messages");
    const approvalId = (index: number) =>
      stream.children[index]?.querySelector(".card-kicker")?.children[1]
        ?.textContent;
    expect(approvalId(1)).toBe("resolved-in-window");
    expect(approvalId(2)).toBe("retained-tool");
    const firstRecent = stream.children[3];

    await act(async () => {
      await loadEarlierMessages();
    });
    expect(stream.children.length).toBe(19);
    expect(useTranscriptStore.getState().interactionOrder.length).toBe(3);
    expect(
      stream.firstElementChild?.querySelector(".bubble")?.firstElementChild
        ?.textContent,
    ).toBe("Message 0");
    expect(approvalId(1)).toBe("expired");
    expect(approvalId(2)).toBe("resolved-in-window");
    expect(approvalId(4)).toBe("retained-tool");
    expect(stream.children[6]).toBe(firstRecent);

    await act(async () => {
      await selectSession("b");
    });
    await act(async () => {
      await selectSession("a");
    });
    expect(useTranscriptStore.getState().interactionOrder).toEqual([
      "resolved-in-window",
      "retained-tool",
    ]);
    expect(stream.children.length).toBe(16);
    expect(useTranscriptStore.getState().meta?.seq).toBe(5);
    expect(loads).toEqual([
      "/api/sessions/a/snapshot?turns=12",
      "/api/sessions/a/snapshot",
      "/api/sessions/b/snapshot?turns=12",
    ]);
  });

  it("mailbox buttons respect sync/in-flight state, restore drafts, resync on 404, handle deliver_now 409, and withdraw per-item", async () => {
    let nextResponse: { ok: boolean; status: number; data: unknown } = {
      ok: true,
      status: 200,
      data: { ok: true },
    };
    let releaseDeliver: (() => void) | null = null;
    let shouldHoldDeliver = false;
    const requests: Array<[string, string]> = [];

    const initialSnap = makeSnapshot({
      sessionId: "session",
      title: "Test",
      workspace: "Test",
      model: "test",
      ownerId: "owner",
      seq: 10,
      queued: [
        {
          id: "q1",
          text: "First queued message",
          ts: "2026-01-01T00:00:00Z",
          origin: "desktop",
        },
        {
          id: "q2",
          text: "Second queued message",
          ts: "2026-01-01T00:00:01Z",
          origin: "desktop",
        },
      ],
    });
    let snapshotCount = 0;

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        const method = init?.method ?? "GET";
        requests.push([method, url]);
        if (url.startsWith("/api/sessions/session/snapshot")) {
          snapshotCount++;
          return jsonResponse(
            snapshotCount === 1
              ? initialSnap
              : makeSnapshot({
                  sessionId: "session",
                  ownerId: "owner",
                  seq: 12,
                  queued: [],
                }),
          );
        }
        if (
          url === "/api/sessions/session/mailbox/deliver" &&
          shouldHoldDeliver
        ) {
          await new Promise<void>((resolve) => {
            releaseDeliver = resolve;
          });
        }
        return jsonResponse(nextResponse.data, nextResponse.status);
      },
    });

    await act(async () => {
      await selectSession("session");
    });

    const deliverBtn = document.getElementById(
      "btn-deliver-now",
    ) as HTMLButtonElement;
    const withdrawBtn = document.getElementById(
      "btn-clear-mailbox",
    ) as HTMLButtonElement;
    const toggleBtn = document.getElementById(
      "btn-toggle-mailbox",
    ) as HTMLButtonElement;
    const list = document.getElementById("mailbox-list")!;
    const input = document.getElementById("m-input") as HTMLTextAreaElement;
    const toast = document.getElementById("m-toast")!;

    // Offline initially before SSE sessions handshake
    expect(deliverBtn.disabled).toBe(true);
    expect(withdrawBtn.disabled).toBe(true);

    // Online with 2 queued items
    MockEventSource.current!.emit("sessions", { sessions: [] });
    expect(deliverBtn.disabled).toBe(false);
    expect(withdrawBtn.disabled).toBe(false);
    expect(toggleBtn.hidden).toBe(false);
    expect(toggleBtn.textContent).toBe("View all");
    expect(list.hidden).toBe(true);

    fireEvent.click(toggleBtn);
    expect(toggleBtn.textContent).toBe("Hide");
    expect(list.hidden).toBe(false);
    expect(list.children.length).toBe(2);

    // Per-item withdraw of q1 succeeds and restores draft when empty.
    nextResponse = { ok: true, status: 200, data: { ok: true } };
    const firstRow = list.children[0]!;
    const firstWithdrawBtn = firstRow.querySelector(
      ".mailbox-item-withdraw",
    ) as HTMLButtonElement;
    fireEvent.click(firstWithdrawBtn);
    expect(deliverBtn.disabled).toBe(true);
    expect(withdrawBtn.disabled).toBe(true);
    expect(list.children[0]).toBe(firstRow);
    expect(firstWithdrawBtn.disabled).toBe(true);
    await handle.flush();

    expect(requests.at(-1)).toEqual([
      "DELETE",
      "/api/sessions/session/mailbox/q1",
    ]);
    expect(input.value).toBe("First queued message");
    expect(deliverBtn.disabled).toBe(false);
    expect(list.children[0]).toBe(firstRow);
    expect(firstWithdrawBtn.disabled).toBe(false);

    // Withdrawing q2 when draft is non-empty does NOT overwrite draft.
    fireEvent.click(withdrawBtn);
    await handle.flush();
    expect(requests.at(-1)).toEqual([
      "DELETE",
      "/api/sessions/session/mailbox/q2",
    ]);
    expect(input.value).toBe("First queued message");

    // deliver_now in-flight lock + 409 refusal without resync.
    requests.length = 0;
    shouldHoldDeliver = true;
    nextResponse = {
      ok: false,
      status: 409,
      data: { error: "Queued messages will send after the current run." },
    };
    fireEvent.click(deliverBtn);
    expect(deliverBtn.disabled).toBe(true);
    expect(withdrawBtn.disabled).toBe(true);
    fireEvent.click(deliverBtn);
    shouldHoldDeliver = false;
    act(() => releaseDeliver?.());
    await handle.flush();

    expect(requests).toEqual([
      ["POST", "/api/sessions/session/mailbox/deliver"],
    ]);
    expect(toast.textContent).toMatch(
      /Queued messages will send after the current run\./,
    );
    expect(deliverBtn.disabled).toBe(false);

    // Withdraw 404 removes stale item locally, shows toast, and triggers resync.
    requests.length = 0;
    nextResponse = {
      ok: false,
      status: 404,
      data: { error: "Queued message not found." },
    };
    fireEvent.click(withdrawBtn);
    await handle.flush();

    expect(requests).toEqual([
      ["DELETE", "/api/sessions/session/mailbox/q2"],
      ["GET", "/api/sessions/session/snapshot?turns=12"],
    ]);
    expect(toast.textContent).toMatch(/already sent or withdrawn/i);
  });

  it("CommandFeedback close button dismisses feedback for the displayed session while switching sessions", async () => {
    let finishSecond: (() => void) | null = null;
    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url) => {
        if (url.includes("/first/")) {
          return jsonResponse(
            makeSnapshot({ sessionId: "first", ownerId: "owner", seq: 0 }),
          );
        }
        return new Promise<Response>((resolve) => {
          finishSecond = () =>
            resolve(
              jsonResponse(
                makeSnapshot({ sessionId: "second", ownerId: "owner", seq: 0 }),
              ),
            );
        });
      },
    });

    await act(async () => {
      await selectSession("first");
    });

    act(() => {
      useComposerStore
        .getState()
        .setCommandFeedback("first", { output: "First output" });
      useComposerStore
        .getState()
        .setCommandFeedback("second", { output: "Second output" });
    });

    let switchPromise!: Promise<boolean>;
    act(() => {
      switchPromise = selectSession("second");
    });

    const feedbackBox = document.getElementById("command-feedback")!;
    expect(feedbackBox.hidden).toBe(false);
    expect(document.getElementById("command-output")?.textContent).toBe(
      "First output",
    );

    fireEvent.click(document.getElementById("btn-close-command-output")!);
    expect(feedbackBox.hidden).toBe(true);
    expect(
      useComposerStore.getState().commandFeedback["first"],
    ).toBeUndefined();
    expect(useComposerStore.getState().commandFeedback["second"]).toEqual({
      output: "Second output",
    });

    await act(async () => {
      finishSecond?.();
      await switchPromise;
    });
    expect(feedbackBox.hidden).toBe(false);
    expect(document.getElementById("command-output")?.textContent).toBe(
      "Second output",
    );
  });
});
