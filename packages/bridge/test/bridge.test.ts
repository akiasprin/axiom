import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { imagePartFromBytes } from "@axiom/core";
import {
  generatedImageToolName,
  SessionStore,
  type Agent,
  type AgentEvent,
} from "@axiom/harness";
import { bridgeDefaults, dockerDefaults, tempDefaults } from "@axiom/settings";
import { BRIDGE_PAIRING_CODE, BridgeAuth } from "../src/auth.ts";
import { startupDiagnostic } from "../src/hub.ts";
import {
  compareSessionSummaries,
  parseSessionRecord,
} from "../src/hub_helpers.ts";
import {
  BRIDGE_PROTOCOL_VERSION,
  bridgeSlashCommands,
  ensureBridgeDirectories,
  isAllowedLanBind,
  rememberDockerWorkspace,
  type BridgeDocketSnapshot,
  type BridgeIpcMessage,
  type BridgeIpcRequest,
  type BridgeSessionSummary,
  type BridgeSnapshot,
  type SyncEnvelope,
} from "../src/protocol.ts";
import { BridgeServer } from "../src/server.ts";
import { BridgeHost } from "../../tui/src/app/bridge_host.ts";
import {
  DockerBridgeProxy,
  type DockerBridgeRegisterPayload,
} from "../../tui/src/docker/docker_bridge_proxy.ts";
import { FrameChannel } from "../../tui/src/docker/docker_terminal.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

test("Bridge only indexes records with a known permission", (t) => {
  const workspace = makeTempDir("axiom-bridge-permission-");
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const file = path.join(workspace, "session.json");
  const record = {
    version: BRIDGE_PROTOCOL_VERSION,
    ownerId: randomBytes(16).toString("hex"),
    sessionId: "test",
    socketPath: path.join(workspace, "bridge.sock"),
    workspace,
    runtime: "local",
  };
  for (const permission of ["read-only", "read-write", "bypass-permissions"]) {
    writeFileSync(file, JSON.stringify({ ...record, permission }));
    assert.equal(parseSessionRecord(file)?.permission, permission);
  }
  for (const permission of [undefined, "unknown", "__proto__"]) {
    writeFileSync(file, JSON.stringify({ ...record, permission }));
    assert.equal(parseSessionRecord(file), null);
  }
});

test("Bridge shows a permission change in snapshots, the session list and the command list", async (t) => {
  const root = realpathSync(makeTempDir("axiom-bridge-switch-"));
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const bridgeDir = path.join(root, "bridge");
  const session = SessionStore.create({
    connectedDirs: [workspace],
    modelId: "fixture",
    permission: "bypass-permissions",
    sessionsDir: path.join(root, "sessions"),
  });
  const server = new BridgeServer({
    bridgeDir,
    port: 0,
    allowedDirs: [workspace],
  });
  const host = await BridgeHost.open({
    bridgeDir,
    session,
    agent: makeFakeAgent(),
    modelId: "fixture",
    tuiAttached: false,
    headless: false,
    callbacks: { onRemotePrompt() {}, onStopRun: () => true },
  });
  t.after(async () => {
    host.close();
    await server.close();
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  await server.start();
  const id = session.header.id;
  assert.equal(
    (await server.hub.getSnapshot(id))?.permission,
    "bypass-permissions",
  );
  session.setPermission("read-only");
  host.publishSessionSettings();
  assert.equal((await server.hub.getSnapshot(id))?.permission, "read-only");
  assert.equal(
    server.hub.listSessions().find((summary) => summary.id === id)?.permission,
    "read-only",
  );
  const record = readdirSync(path.join(bridgeDir, "sessions"))
    .map((name) => parseSessionRecord(path.join(bridgeDir, "sessions", name)))
    .find((entry) => entry?.sessionId === id);
  assert.equal(record?.permission, "read-only");
  assert.ok(bridgeSlashCommands.some(({ name }) => name === "permission"));
});

function makeFakeSession(id: string, workspace: string): SessionStore {
  return {
    header: {
      id,
      connectedDirs: [workspace],
      tempDir: workspace,
      permission: "read-write",
    },
    connectedDirs: [workspace],
    title: "Bridge Test Session",
    getConversationHistory: () => [],
    retainOnClose: () => {},
  } as unknown as SessionStore;
}

function makeFakeAgent(): Agent {
  return {
    subscribe: () => () => {},
  } as unknown as Agent;
}

test("Bridge keeps sessions active in the same minute in place in the session list", () => {
  const summary = (
    id: string,
    updatedAt: string,
    extra: Partial<BridgeSessionSummary> = {},
  ) =>
    ({
      id,
      updatedAt,
      live: true,
      pendingCount: 0,
      ...extra,
    }) as BridgeSessionSummary;
  const order = (...items: BridgeSessionSummary[]) =>
    items.sort(compareSessionSummaries).map(({ id }) => id);
  const older = "20261217_090000_aaaaaa";
  const newer = "20261217_091500_bbbbbb";

  // Replies seconds apart within one minute do not swap the rows.
  assert.deepEqual(
    order(
      summary(older, "2026-12-17T09:54:59.000Z"),
      summary(newer, "2026-12-17T09:54:05.000Z"),
    ),
    [newer, older],
  );
  assert.deepEqual(
    order(
      summary(older, "2026-12-17T09:54:05.000Z"),
      summary(newer, "2026-12-17T09:54:59.000Z"),
    ),
    [newer, older],
  );
  // A later minute moves a session up.
  assert.deepEqual(
    order(
      summary(newer, "2026-12-17T09:54:59.000Z"),
      summary(older, "2026-12-17T09:55:00.000Z"),
    ),
    [older, newer],
  );
  // Sessions waiting for an answer, then live sessions, still come first.
  assert.deepEqual(
    order(
      summary(newer, "2026-12-17T09:59:00.000Z", { live: false }),
      summary(older, "2026-12-17T09:00:00.000Z"),
    ),
    [older, newer],
  );
  assert.deepEqual(
    order(
      summary(newer, "2026-12-17T09:59:00.000Z"),
      summary(older, "2026-12-17T09:00:00.000Z", { pendingCount: 1 }),
    ),
    [older, newer],
  );
});

test("Bridge serves a session claimed by two hosts from its bound host and hands it over", async (t) => {
  const root = realpathSync(makeTempDir("axiom-bridge-shared-"));
  const bridgeDir = path.join(root, "bridge");
  const server = new BridgeServer({ bridgeDir, port: 0, allowedDirs: [root] });
  const open = (id: string) =>
    BridgeHost.open({
      bridgeDir,
      session: makeFakeSession(id, root),
      agent: makeFakeAgent(),
      modelId: "test",
      tuiAttached: false,
      headless: false,
      callbacks: { onRemotePrompt() {}, onStopRun: () => true },
    });
  const hosts: BridgeHost[] = [];
  t.after(async () => {
    for (const host of hosts) host.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const until = async (
    label: string,
    check: () => boolean | Promise<boolean>,
  ) => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await delay(10);
    }
    assert.fail(`Timed out waiting for ${label}`);
  };
  const listed = () =>
    server.hub
      .listSessions()
      .filter(({ id }) => id === "session-a")
      .map(({ ownerId, live }) => ({ ownerId, live }));
  // A host that just closed can fail one last RPC before the hub sees it go.
  const snapshotOwner = async () =>
    (await server.hub.getSnapshot("session-a").catch(() => null))?.ownerId;

  // The host that resumes session-a later connects first, so it comes first
  // in the hub's host map.
  const resumed = await open("session-x");
  hosts.push(resumed);
  await server.start();
  const holder = await open("session-a");
  hosts.push(holder);
  server.hub.scanSessions();
  await server.hub.whenPendingHostsSettled(2000);
  await until(
    "session-a to go live",
    () => listed()[0]?.ownerId === holder.ownerId,
  );

  // Like /resume in a second terminal: both hosts now claim session-a.
  resumed.rebindSession(
    makeFakeSession("session-a", root),
    makeFakeAgent(),
    "test",
  );
  await until(
    "the rebind",
    async () => (await snapshotOwner()) === resumed.ownerId,
  );
  // The list names the host that serves snapshots; a mismatch makes the
  // WebUI reload the session.
  assert.deepEqual(listed(), [{ ownerId: resumed.ownerId, live: true }]);

  // Only the bound host's events reach the session's viewers.
  const owners: string[] = [];
  const unsubscribe = server.hub.subscribe("session-a", (item) => {
    if (item.kind === "envelope") owners.push(item.envelope.ownerId);
  });
  holder.recordUserMessage("From the other terminal", "tui");
  await delay(50);
  resumed.recordUserMessage("From the bound terminal", "tui");
  await until("the bound host's event", () => owners.includes(resumed.ownerId));
  assert.deepEqual([...new Set(owners)], [resumed.ownerId]);
  unsubscribe();

  // When the bound host leaves, the other host keeps the session live.
  resumed.close();
  await until(
    "the handover",
    async () => (await snapshotOwner()) === holder.ownerId,
  );
  assert.deepEqual(listed(), [{ ownerId: holder.ownerId, live: true }]);
});

test("isAllowedLanBind allows loopback and private RFC1918 IPv4 only", () => {
  assert.equal(isAllowedLanBind("127.0.0.1"), true);
  assert.equal(isAllowedLanBind("localhost"), true);
  assert.equal(isAllowedLanBind("192.168.1.23"), true);
  assert.equal(isAllowedLanBind("10.0.0.8"), true);
  assert.equal(isAllowedLanBind("172.16.5.2"), true);
  assert.equal(isAllowedLanBind("0.0.0.0"), false);
  assert.equal(isAllowedLanBind("8.8.8.8"), false);
  assert.equal(isAllowedLanBind("172.32.0.1"), false);
});

test("BridgeAuth accepts the fixed password repeatedly without expiry and preserves lockout and revocation", (t) => {
  const dir = makeTempDir("axiom-bridge-auth-");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  try {
    const auth = new BridgeAuth(path.join(dir, "devices.json"));

    for (let i = 0; i < 4; i++) {
      const bad = auth.exchangePairingCode("000000", "Bad", "192.168.1.50");
      assert.equal(bad.ok, false);
      if (!bad.ok) assert.equal(bad.status, 401);
    }
    const locked = auth.exchangePairingCode("000000", "Bad", "192.168.1.50");
    assert.equal(locked.ok, false);
    if (!locked.ok) assert.equal(locked.status, 429);

    const blocked = auth.exchangePairingCode(
      "123456",
      "Blocked",
      "192.168.1.50",
    );
    assert.ok(!blocked.ok && blocked.status === 429);

    const ok = auth.exchangePairingCode("123456", "iPhone 16", "192.168.1.60");
    assert.ok(ok.ok);
    const reuse = auth.exchangePairingCode("123 456", "iPad", "192.168.1.60");
    assert.ok(reuse.ok);
    assert.notEqual(ok.token, reuse.token);

    now += 24 * 60 * 60 * 1000;
    const later = auth.exchangePairingCode("123456", "Laptop", "192.168.1.61");
    assert.ok(later.ok);

    // Cookie authenticates and can be revoked
    const cookieHeader = ok.cookie.split(";")[0]!;
    const authed = auth.authenticateCookie(cookieHeader);
    assert.equal(authed?.id, ok.device.id);
    assert.equal(auth.revokeDevice(ok.device.id), true);
    assert.equal(auth.authenticateCookie(cookieHeader), null);
    assert.equal(
      auth.authenticateCookie(reuse.cookie.split(";")[0]!)?.id,
      reuse.device.id,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BridgeHost publishes final-only replies and finalizes streamed and interrupted replies", () => {
  const entries: Array<{ id: string; text: string; streaming?: boolean }> = [];
  const interrupted: string[] = [];
  const events: SyncEnvelope[] = [];
  let publish: ((event: AgentEvent) => void) | undefined;
  const agent = {
    subscribe: (listener: (event: AgentEvent) => void) => {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
  } as unknown as Agent;
  const host = BridgeHost.openOverTransport(
    {
      session: makeFakeSession("sess_replies", process.cwd()),
      agent,
      modelId: "gpt-test",
      tuiAttached: false,
      headless: true,
      callbacks: { onRemotePrompt: () => {}, onStopRun: () => true },
    },
    {
      register: () => {},
      send: (message) => {
        if (message.type !== "event") return;
        const event = message.envelope;
        if (event.type === "entry" && event.entry.kind === "agent")
          entries.push(event.entry);
        if (event.type === "reply_interrupted") interrupted.push(event.entryId);
        events.push(event);
      },
      onRequest: () => () => {},
    },
  );
  const usage = {
    rawPromptTokens: 0,
    netPromptTokens: 0,
    cachedTokens: 0,
    uncachedPromptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    effectiveBilledTokens: 0,
  };
  try {
    assert.ok(publish);
    const finalOnly = {
      text: "Final only",
      usage,
      latencyMs: 0,
      output: [],
      toolCalls: [],
    };
    publish({ type: "turn_start", turn: 1 });
    const reasoning = () =>
      host.getSnapshot().entries.filter((entry) => entry.kind === "reasoning");
    const start = "**First section**\n\n" + "测试🧪".repeat(1500);
    publish({
      type: "reasoning_delta",
      turn: 1,
      kind: "summary",
      delta: start,
      outputIndex: 0,
      partIndex: 0,
    });
    publish({
      type: "reasoning_delta",
      turn: 1,
      kind: "summary",
      delta: "Checking the result.",
      outputIndex: 0,
      partIndex: 1,
    });
    assert.equal(reasoning()[0]?.text, `${start}\nChecking the result.`);
    assert.equal(reasoning()[0]?.streaming, true);
    assert.deepEqual(
      events.map((event) => event.type),
      ["entry", "text_delta"],
    );
    const first = events[0];
    assert.ok(first?.type === "entry" && first.entry.kind === "reasoning");
    assert.equal(first.entry.text, start);
    publish({
      type: "model_response",
      turn: 1,
      response: {
        ...finalOnly,
        output: [
          {
            type: "reasoning",
            summary: [
              { type: "summary_text", text: start },
              { type: "summary_text", text: "Checking the result. Done." },
            ],
            encrypted_content: "OPAQUE",
          },
        ],
      },
    });
    assert.equal(reasoning()[0]?.id, first.entry.id);
    assert.equal(reasoning()[0]?.text, `${start}\nChecking the result. Done.`);
    assert.equal(reasoning()[0]?.streaming, false);
    assert.equal(reasoning()[0]?.reasoningKind, "summary");
    assert.doesNotMatch(JSON.stringify(events), /OPAQUE/);
    publish({
      type: "turn_end",
      summary: { turn: 1, usage, latencyMs: 0, toolCalls: [] },
      response: finalOnly,
    });
    const call = { id: "call_read", name: "read", argumentsJson: "{}" };
    publish({ type: "turn_start", turn: 2 });
    publish({ type: "text_delta", turn: 2, delta: "Reading" });
    publish({ type: "text_delta", turn: 2, delta: " file" });
    const streamed = {
      text: "Reading file",
      usage,
      latencyMs: 0,
      output: [],
      toolCalls: [call],
    };
    publish({
      type: "model_response",
      turn: 2,
      response: {
        ...streamed,
        output: [
          {
            type: "reasoning",
            content: [{ type: "reasoning_text", text: "Late text" }],
          },
        ],
      },
    });
    const late = events.at(-1);
    assert.ok(late?.type === "entry" && late.entry.kind === "reasoning");
    assert.equal(late.beforeEntryId, entries[1]?.id);
    assert.deepEqual(
      host.getSnapshot().entries.map((e) => e.kind),
      ["reasoning", "agent", "reasoning", "agent"],
    );
    publish({ type: "tool_call_start", turn: 2, call, args: {} });
    publish({
      type: "turn_end",
      summary: { turn: 2, usage, latencyMs: 0, toolCalls: [] },
      response: streamed,
    });
    publish({ type: "turn_start", turn: 3 });
    publish({
      type: "reasoning_delta",
      turn: 3,
      kind: "summary",
      delta: "Provisional",
    });
    const provisional = reasoning().at(-1)?.id;
    publish({
      type: "reasoning_delta",
      turn: 3,
      kind: "text",
      delta: "Started",
    });
    publish({
      type: "reasoning_delta",
      turn: 3,
      kind: "text",
      delta: " checking",
    });
    publish({
      type: "reasoning_delta",
      turn: 3,
      kind: "summary",
      delta: "Hidden fallback",
    });
    assert.equal(reasoning().at(-1)?.id, provisional);
    publish({ type: "text_delta", turn: 3, delta: "Partial attempt" });
    publish({
      type: "model_retry",
      turn: 3,
      operation: "response",
      phase: "stream",
      reason: "Stream ended early",
      attempt: 1,
      maxRetries: 10,
      delayMs: 500,
      retryAt: 500,
      afterOutput: true,
    });
    publish({
      type: "reasoning_delta",
      turn: 3,
      kind: "summary",
      delta: "Retry",
    });
    publish({
      type: "model_response",
      turn: 3,
      response: {
        ...finalOnly,
        text: "Final retry",
      },
    });
    publish({ type: "turn_start", turn: 4 });
    publish({
      type: "turn_end",
      summary: { turn: 4, usage, latencyMs: 0, toolCalls: [] },
      response: streamed,
      recoveredResponse: true,
    });
    assert.deepEqual(
      entries.map(({ text, streaming }) => [text, streaming]),
      [
        ["Final only", false],
        ["Reading", true],
        ["Reading file", false],
        ["Partial attempt", true],
        ["Final retry", false],
      ],
    );
    assert.equal(entries[1]!.id, entries[2]!.id);
    assert.deepEqual(interrupted, [entries[3]!.id]);
    assert.notEqual(entries[3]!.id, entries[4]!.id);
    const replies = host
      .getSnapshot()
      .entries.filter((entry) => entry.kind === "agent");
    assert.deepEqual(
      replies.map((entry) => entry.text),
      ["Final only", "Reading file", "Partial attempt", "Final retry"],
    );
    assert.equal(replies[2]!.interrupted, true);
    assert.equal(replies[2]!.streaming, false);
    assert.deepEqual(
      reasoning()
        .slice(1)
        .map((e) => [e.reasoningKind, e.text, e.streaming, !!e.interrupted]),
      [
        ["text", "Late text", false, false],
        ["text", "Started checking", false, true],
        ["summary", "Retry", false, false],
      ],
    );
  } finally {
    host.close();
  }
});

test("Docker Bridge transports tool images, Markdown images, and reply file links", async () => {
  const root = makeTempDir("axiom-bridge-media-");
  const workspace = path.join(root, "ws");
  const guestWorkspace = path.join(root, "guest-workspace-alias");
  const bridgeDir = path.join(root, "b");
  const sessionId = "sess_media";
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const filePath = path.join(guestWorkspace, "plot.png");
  const imageSrc = `sandbox:${filePath}`;
  mkdirSync(workspace);
  mkdirSync(guestWorkspace);
  writeFileSync(filePath, png);
  writeFileSync(path.join(guestWorkspace, "private.png"), png);
  const linkedFile = "notes%20&amp;%20more.txt";
  const linkedSource = `sandbox:${guestWorkspace}/${linkedFile}:2`;
  writeFileSync(
    path.join(guestWorkspace, "notes & more.txt"),
    "First\nGuest file\n",
  );
  writeFileSync(path.join(workspace, "notes & more.txt"), "Wrong host file\n");
  const server = new BridgeServer({
    bridgeDir,
    port: 0,
    allowedDirs: [workspace],
  });
  const key = randomBytes(32);
  const hostChannel = new FrameChannel("host-to-guest", key);
  const guestChannel = new FrameChannel("guest-to-host", key);
  let registration: DockerBridgeRegisterPayload | undefined;
  let receiveRequest:
    ((clientId: string, req: BridgeIpcRequest) => void) | undefined;
  let publish: ((event: AgentEvent) => void) | undefined;
  let proxy: DockerBridgeProxy | undefined;
  let host: BridgeHost | undefined;
  const agent = {
    subscribe(listener: (event: AgentEvent) => void) {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
  } as unknown as Agent;

  try {
    host = BridgeHost.openOverTransport(
      {
        session: makeFakeSession(sessionId, guestWorkspace),
        agent,
        modelId: "fixture",
        tuiAttached: true,
        headless: false,
        callbacks: { onRemotePrompt: () => {}, onStopRun: () => true },
      },
      {
        register(payload) {
          registration = payload;
        },
        send(message, clientId) {
          const wire = guestChannel
            .encode({ type: "bridge_msg", message, clientId })
            .trimEnd();
          const frame = hostChannel.decode<{
            message: BridgeIpcMessage;
            clientId?: string;
          }>(wire);
          assert.ok(frame);
          proxy?.deliverFromGuest(frame.message, frame.clientId);
        },
        onRequest(handler) {
          receiveRequest = handler;
          return () => {
            receiveRequest = undefined;
          };
        },
      },
    );
    assert.ok(registration);
    proxy = await DockerBridgeProxy.open(
      registration,
      workspace,
      (clientId, req) => {
        const wire = hostChannel
          .encode({ type: "bridge_req", clientId, req })
          .trimEnd();
        const frame = guestChannel.decode<{
          clientId: string;
          req: BridgeIpcRequest;
        }>(wire);
        assert.ok(frame && receiveRequest);
        receiveRequest(frame.clientId, frame.req);
      },
      bridgeDir,
    );

    const { url } = await server.start();
    const paired = server.auth.exchangePairingCode(
      BRIDGE_PAIRING_CODE,
      "Image viewer",
      "127.0.0.1",
    );
    assert.ok(paired.ok);
    const headers = { Cookie: paired.cookie.split(";")[0]! };
    assert.ok(publish);
    publish({ type: "turn_start", turn: 1 });
    const call = {
      id: "view_plot",
      name: "view_image",
      argumentsJson: JSON.stringify({ path: filePath }),
    };
    publish({
      type: "tool_call_start",
      turn: 1,
      call,
      args: { path: filePath },
    });
    publish({
      type: "tool_call_end",
      turn: 1,
      call,
      images: [imagePartFromBytes(png)],
      summary: {
        isError: false,
        truncated: false,
        textChars: 0,
        imageCount: 1,
        imageBytes: png.length,
        mimeTypes: ["image/png"],
      },
    });
    publish({
      type: "model_response",
      turn: 1,
      response: {
        text: `![Plot](${imageSrc})\n\n[Notes](${linkedSource})`,
        output: [],
        latencyMs: 0,
        toolCalls: [],
        usage: {
          rawPromptTokens: 0,
          netPromptTokens: 0,
          cachedTokens: 0,
          uncachedPromptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          effectiveBilledTokens: 0,
        },
      },
    });
    const snapshot = await server.hub.getSnapshot(sessionId);
    assert.ok(snapshot);
    assert.equal(snapshot.runtime, "docker");
    assert.equal(snapshot.workspace, "ws");
    assert.equal(snapshot.title, "Bridge Test Session");
    assert.equal(
      server.hub.listSessions().find(({ id }) => id === sessionId)?.runtime,
      "docker",
    );
    assert.equal(
      JSON.stringify(snapshot).includes(png.toString("base64")),
      false,
    );
    const attachment = snapshot.entries.find((entry) => entry.kind === "tools")
      ?.items[0]?.attachments?.[0];
    const answer = snapshot.entries.find((entry) => entry.kind === "agent");
    assert.ok(attachment && answer);
    const base = `${url}/api/sessions/${sessionId}`;
    const mediaUrl = (source: string) =>
      `${base}/entries/${answer.id}/media?src=${encodeURIComponent(source)}`;
    assert.equal((await fetch(mediaUrl(imageSrc))).status, 401);
    assert.equal(
      (
        await fetch(mediaUrl(path.join(guestWorkspace, "private.png")), {
          headers,
        })
      ).status,
      404,
    );
    for (const imageUrl of [
      `${base}/attachments/${attachment.id}`,
      mediaUrl(imageSrc),
    ]) {
      const image = await fetch(imageUrl, { headers });
      assert.equal(image.status, 200, imageUrl);
      assert.equal(image.headers.get("content-type"), "image/png");
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
    }
    const fileUrl = `${base}/entries/${answer.id}/file?src=${encodeURIComponent(linkedSource)}`;
    const file = await fetch(fileUrl, { headers });
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(file.headers.get("content-disposition"), null);
    assert.equal(await file.text(), "First\nGuest file\n");
    const download = await fetch(`${fileUrl}&download=1`, { headers });
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition")!, /^attachment;/);
    assert.equal(await download.text(), "First\nGuest file\n");
  } finally {
    host?.close();
    proxy?.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Native Bridge serves declared files inline and requires an explicit download", async (t) => {
  // Bridge reads only canonical roots; macOS tmpdir() is a /private symlink.
  const root = realpathSync(makeTempDir("axiom-bridge-file-"));
  const bridgeDir = path.join(root, "b");
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const html = "<h1>Report</h1>\n<script>dangerous()</script>\n";
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg"><text y="20">Chart</text></svg>';
  const binary = Buffer.from([0, 1, 255]);
  const notes =
    "# Notes\n\n</SCRIPT><script>dangerous()</script> <!-- comment -->\n";
  writeFileSync(path.join(workspace, "report.html"), html);
  writeFileSync(path.join(workspace, "chart.SVG"), svg);
  writeFileSync(path.join(workspace, "data.bin"), binary);
  const notesFile = Buffer.from(`\uFEFF${notes}`);
  writeFileSync(path.join(workspace, "notes.md"), notesFile);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  mkdirSync(path.join(workspace, "sub"));
  writeFileSync(path.join(workspace, "sub", "guide.md"), "# Guide\n");
  writeFileSync(path.join(workspace, "sub", "plot.png"), png);
  writeFileSync(
    path.join(workspace, "unlinked.txt"),
    "inside scope but unlinked",
  );
  writeFileSync(path.join(root, "outside.txt"), "outside scope");
  symlinkSync(
    path.join(root, "outside.txt"),
    path.join(workspace, "alias.txt"),
  );
  const session = makeFakeSession("sess_file", workspace);
  session.getConversationHistory = () => [
    {
      role: "assistant",
      text: "[Report][ref] and a note[^details].\n\n[ref]: report.html:2\n\n[Download](report.html?download=1) [Chart](chart.SVG) [Data](data.bin) [Notes](notes.md)\n\n[Outside](../outside.txt) [Alias](alias.txt) ![Only image](unlinked.txt)\n\n`[Fake](unlinked.txt)`\n\n[^details]: [Report again](report.html#L2)\n\n[^unused]: [Hidden](unlinked.txt)",
    },
  ];
  const server = new BridgeServer({
    bridgeDir,
    port: 0,
    allowedDirs: [workspace],
  });
  const host = await BridgeHost.open({
    bridgeDir,
    session,
    agent: makeFakeAgent(),
    modelId: "fixture",
    tuiAttached: true,
    headless: false,
    callbacks: { onRemotePrompt() {}, onStopRun: () => true },
  });
  t.after(async () => {
    host.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { url } = await server.start();
  const paired = server.auth.exchangePairingCode(
    BRIDGE_PAIRING_CODE,
    "File viewer",
    "127.0.0.1",
  );
  assert.ok(paired.ok);
  const headers = { Cookie: paired.cookie.split(";")[0]! };
  const snapshot = await server.hub.getSnapshot(session.header.id);
  assert.equal(snapshot?.runtime, "local");
  const entry = snapshot?.entries[0];
  assert.ok(entry);
  const fileUrl = (src: string) =>
    `${url}/api/sessions/${session.header.id}/entries/${entry.id}/file?src=${encodeURIComponent(src)}`;
  assert.equal((await fetch(fileUrl("report.html:2"))).status, 401);
  for (const [source, mime, content] of [
    ["report.html:2", "text/html; charset=utf-8", html],
    ["chart.SVG", "image/svg+xml", svg],
  ] as const) {
    const response = await fetch(`${fileUrl(source)}&download=0`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), mime);
    assert.equal(response.headers.get("content-disposition"), null);
    const previewCsp = response.headers.get("content-security-policy")!;
    assert.match(previewCsp, /^sandbox allow-scripts; default-src 'none';/);
    assert.match(previewCsp, /script-src 'unsafe-inline' blob:/);
    assert.match(previewCsp, /connect-src 'none'/);
    assert.match(previewCsp, /base-uri 'none'/);
    assert.doesNotMatch(
      previewCsp,
      /allow-same-origin|allow-top-navigation|allow-popups|unsafe-eval|https?:/,
    );
    // Without external scripts, the original bytes are served unchanged.
    assert.equal(await response.text(), content);
  }
  // An unknown type that is not text downloads; as text it would be noise.
  for (const query of ["", "&preview=1"]) {
    const raw = await fetch(`${fileUrl("data.bin")}${query}`, { headers });
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get("content-type"), "application/octet-stream");
    assert.equal(
      raw.headers.get("content-disposition"),
      "attachment; filename*=UTF-8''data.bin",
    );
    assert.deepEqual(Buffer.from(await raw.arrayBuffer()), binary);
  }
  const markdown = await fetch(fileUrl("notes.md"), { headers });
  assert.equal(
    markdown.headers.get("content-type"),
    "text/plain; charset=utf-8",
  );
  assert.deepEqual(Buffer.from(await markdown.arrayBuffer()), notesFile);
  const preview = await fetch(`${fileUrl("notes.md")}&preview=1`, {
    headers,
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(preview.headers.get("content-disposition"), null);
  assert.match(
    preview.headers.get("content-security-policy")!,
    /^default-src 'none'; script-src 'self'; style-src 'self';.* form-action 'none'$/,
  );
  const page = await preview.text();
  // The file stays inside the JSON data block; only Bridge's own scripts load.
  assert.deepEqual(
    Array.from(page.matchAll(/<script\b[^>]*>/gi), ([tag]) => tag),
    [
      '<script src="/theme_init.js">',
      '<script type="application/json" id="md-preview-data">',
      '<script type="module" src="/markdown_view.js">',
    ],
  );
  const pageData = (html: string) => {
    const data =
      /<script type="application\/json" id="md-preview-data">([^<]*)<\/script>/.exec(
        html,
      );
    assert.ok(data);
    return JSON.parse(data[1]!);
  };
  const base = `/api/sessions/${session.header.id}/entries/${entry.id}`;
  assert.deepEqual(pageData(page), {
    name: "notes.md",
    text: notes,
    link: { base, src: "notes.md" },
  });

  // Relative paths in a linked Markdown file open from that file's directory
  // under the same rules as the reply's own links.
  const refUrl = (src: string, ref: string, kind = "file") =>
    `${url}${base}/${kind}?src=${encodeURIComponent(src)}&ref=${encodeURIComponent(ref)}`;
  const nested = await fetch(
    `${refUrl("notes.md", "sub/guide.md")}&preview=1`,
    {
      headers,
    },
  );
  assert.equal(nested.headers.get("content-type"), "text/html; charset=utf-8");
  assert.deepEqual(pageData(await nested.text()), {
    name: "guide.md",
    text: "# Guide\n",
    link: { base, src: "notes.md", ref: "sub/guide.md" },
  });
  const image = await fetch(refUrl("notes.md", "sub/plot.png", "media"), {
    headers,
  });
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  assert.equal(
    await (await fetch(refUrl("notes.md", "unlinked.txt"), { headers })).text(),
    "inside scope but unlinked",
  );
  const refDownload = await fetch(
    `${refUrl("notes.md", "sub/guide.md")}&preview=1&download=1`,
    { headers },
  );
  assert.equal(
    refDownload.headers.get("content-disposition"),
    "attachment; filename*=UTF-8''guide.md",
  );
  for (const [src, ref, kind] of [
    ["notes.md", "../outside.txt"],
    ["notes.md", "alias.txt"],
    ["notes.md", `${workspace}/unlinked.txt`],
    ["notes.md", `sandbox:${workspace}/unlinked.txt`],
    ["notes.md", "sub"],
    ["notes.md", "unlinked.txt", "media"],
    // Only a Markdown file that the reply links to can resolve paths.
    ["report.html:2", "unlinked.txt"],
    ["sub/guide.md", "plot.png"],
  ]) {
    assert.equal(
      (await fetch(refUrl(src!, ref!, kind), { headers })).status,
      404,
      `${src} -> ${ref}`,
    );
  }
  const previewDownload = await fetch(
    `${fileUrl("notes.md")}&preview=1&download=1`,
    { headers },
  );
  assert.match(
    previewDownload.headers.get("content-disposition")!,
    /^attachment;/,
  );
  for (const asset of ["/markdown_view.js", "/markdown_view.css"]) {
    const response = await fetch(`${url}${asset}`);
    assert.equal(response.status, 200, asset);
  }
  for (const url of [
    `${fileUrl("report.html:2")}&download=1`,
    fileUrl("report.html?download=1"),
  ]) {
    const download = await fetch(url, { headers });
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition")!, /^attachment;/);
    assert.equal(await download.text(), html);
  }
  assert.equal(
    (await fetch(fileUrl("report.html#L2"), { headers })).status,
    200,
  );
  for (const source of [
    "unlinked.txt",
    "report.html:1",
    "../outside.txt",
    "alias.txt",
  ]) {
    assert.equal(
      (await fetch(fileUrl(source), { headers })).status,
      404,
      source,
    );
  }
});

test("Bridge lists workspace directories within the allowed roots after cookie authentication", async (t) => {
  const root = realpathSync(makeTempDir("axiom-bridge-workspaces-"));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "workspace-outside");
  const nested = path.join(workspace, "alpha + files");
  const child = path.join(nested, "child");
  const sibling = path.join(workspace, "zeta");
  const restricted = path.join(sibling, "restricted");
  const file = path.join(workspace, "notes.txt");
  const insideAlias = path.join(workspace, "inside-alias");
  const outsideAlias = path.join(workspace, "outside-alias");
  mkdirSync(restricted, { recursive: true });
  mkdirSync(child, { recursive: true });
  mkdirSync(path.join(workspace, ".git"));
  mkdirSync(path.join(workspace, "node_modules"));
  mkdirSync(path.join(outside, "private"), { recursive: true });
  writeFileSync(file, "notes");
  symlinkSync(nested, insideAlias, "dir");
  symlinkSync(outside, outsideAlias, "dir");

  const server = new BridgeServer({
    bridgeDir: path.join(root, "b"),
    port: 0,
    allowedDirs: [workspace],
  });
  t.after(async () => {
    await server.close();
    chmodSync(restricted, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  const { url } = await server.start();
  const endpoint = `${url}/api/workspaces`;
  const workspaceUrl = (dir: string) =>
    `${endpoint}?path=${encodeURIComponent(dir)}`;
  assert.equal((await fetch(workspaceUrl(workspace))).status, 401);

  const paired = server.auth.exchangePairingCode(
    BRIDGE_PAIRING_CODE,
    "Workspace picker",
    "127.0.0.1",
  );
  assert.ok(paired.ok);
  const headers = { Cookie: paired.cookie.split(";")[0]! };

  const listing = await fetch(workspaceUrl(workspace), { headers });
  assert.equal(listing.status, 200);
  assert.deepEqual(await listing.json(), {
    path: workspace,
    directories: [
      { name: "alpha + files", path: nested },
      { name: "zeta", path: sibling },
    ],
  });
  for (const dir of [nested, insideAlias]) {
    const response = await fetch(workspaceUrl(dir), { headers });
    assert.equal(response.status, 200, dir);
    assert.deepEqual(await response.json(), {
      path: nested,
      directories: [{ name: "child", path: child }],
    });
  }

  for (const url of [
    endpoint,
    workspaceUrl(""),
    workspaceUrl("relative"),
    workspaceUrl(`${workspace}\0`),
  ]) {
    assert.equal((await fetch(url, { headers })).status, 400, url);
  }
  const unavailable = [
    outside,
    outsideAlias,
    file,
    path.join(workspace, "missing"),
  ];
  if (process.getuid?.()) {
    chmodSync(restricted, 0o000);
    unavailable.push(restricted);
  }
  for (const dir of unavailable) {
    const response = await fetch(workspaceUrl(dir), { headers });
    assert.equal(response.status, 404, dir);
    assert.deepEqual(await response.json(), {
      error: "Workspace directory unavailable.",
    });
  }
});

test("BridgeServer + BridgeHost end-to-end sync, image attachment, and CAS approval arbitration", async () => {
  const bridgeDir = makeTempDir("axiom-bridge-e2e-");
  const workspace = makeTempDir("axiom-bridge-ws-");
  const receivedPrompts: unknown[] = [];

  const server = new BridgeServer({
    bind: "127.0.0.1",
    port: 0,
    bridgeDir,
    allowedDirs: [workspace],
  });
  const host = await BridgeHost.open({
    bridgeDir,
    session: makeFakeSession("sess_test_1", workspace),
    agent: makeFakeAgent(),
    modelId: "gpt-test",
    tuiAttached: true,
    headless: false,
    callbacks: {
      onRemotePrompt: (content) => {
        receivedPrompts.push(content);
      },
      onStopRun: () => true,
    },
  });

  try {
    const { url } = await server.start();

    // Unauthenticated API request must return 401
    const unauth = await fetch(`${url}/api/sessions`);
    assert.equal(unauth.status, 401);

    // Pair directly with the fixed password.
    const pairRes = await fetch(`${url}/api/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "123456", deviceName: "Test iPhone" }),
    });
    assert.equal(pairRes.status, 200);
    const setCookie = pairRes.headers.get("set-cookie");
    assert.ok(setCookie);
    const cookie = setCookie.split(";")[0]!;
    const passwordRes = await fetch(`${url}/api/pair/code`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    assert.equal(passwordRes.status, 200);
    assert.deepEqual(await passwordRes.json(), {
      code: "123456",
      formatted: "123456",
    });

    // Wait briefly for Unix socket discovery
    let sessions: Array<{ id: string; live: boolean }> = [];
    for (let i = 0; i < 20; i++) {
      const listRes = await fetch(`${url}/api/sessions`, {
        headers: { Cookie: cookie },
      });
      const body = (await listRes.json()) as {
        sessions: Array<{ id: string; live: boolean }>;
      };
      sessions = body.sessions;
      if (sessions.some((s) => s.id === "sess_test_1" && s.live)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(sessions.some((s) => s.id === "sess_test_1" && s.live));

    // Upload an image attachment and fetch it back
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
    ]);
    const upRes = await fetch(`${url}/api/sessions/sess_test_1/attachments`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "image/png",
        "X-File-Name": "shot.png",
      },
      body: pngBytes,
    });
    assert.equal(upRes.status, 201);
    const upBody = (await upRes.json()) as {
      attachment: { id: string; name: string };
    };
    assert.equal(upBody.attachment.name, "shot.png");

    const dlRes = await fetch(
      `${url}/api/sessions/sess_test_1/attachments/${upBody.attachment.id}`,
      {
        headers: { Cookie: cookie },
      },
    );
    assert.equal(dlRes.status, 200);
    assert.equal(Buffer.from(await dlRes.arrayBuffer()).equals(pngBytes), true);

    const missingId = await fetch(`${url}/api/sessions/sess_test_1/messages`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Message without an id" }),
    });
    assert.equal(missingId.status, 400);
    assert.equal(receivedPrompts.length, 0);

    // Send message with attachment + client_msg_id idempotency check
    const msgPayload = JSON.stringify({
      text: "Check this screenshot",
      attachments: [upBody.attachment.id],
      client_msg_id: "msg_idem_1",
      origin: "mobile",
    });
    const m1 = await fetch(`${url}/api/sessions/sess_test_1/messages`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: msgPayload,
    });
    assert.equal(m1.status, 201);
    const m2 = await fetch(`${url}/api/sessions/sess_test_1/messages`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: msgPayload,
    });
    assert.equal(m2.status, 200);
    assert.equal(receivedPrompts.length, 1);
    assert.ok(Array.isArray(receivedPrompts[0]));

    // Dual-device CAS approval arbitration (first wins 200, second loses 409)
    const approvalPromise = host.arbitrateApproval(
      {
        kind: "host_command",
        callId: "call_cas_1",
        command: "npm test",
        cwd: workspace,
        justification: "Run tests",
        timeoutMs: 5000,
      },
      undefined,
    );
    const [r1, r2] = await Promise.all([
      fetch(`${url}/api/sessions/sess_test_1/interactions/call_cas_1`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "allow" }),
      }),
      fetch(`${url}/api/sessions/sess_test_1/interactions/call_cas_1`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "deny" }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(await approvalPromise, true);
  } finally {
    host.close();
    await server.close();
    rmSync(bridgeDir, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("Bridge serves generated image batches from the live host and authorized saved journal", async (t) => {
  const root = makeTempDir("axiom-bridge-images-");
  const workspace = path.join(root, "workspace");
  const privateWorkspace = path.join(root, "private");
  const bridgeDir = path.join(root, "b");
  const sessionsDir = path.join(root, "sessions");
  mkdirSync(workspace);
  mkdirSync(privateWorkspace);
  const server = new BridgeServer({
    bridgeDir,
    sessionsDir,
    allowedDirs: [workspace],
    port: 0,
  });
  const createSession = (dir: string) =>
    SessionStore.create({
      sessionsDir,
      connectedDirs: [dir],
      filePath:
        dir === workspace ? undefined : path.join(sessionsDir, "private.jsonl"),
      modelId: "gpt-test",
      permission: "read-write",
    });
  const session = createSession(workspace);
  const other = createSession(workspace);
  const privateSession = createSession(privateWorkspace);
  let host: BridgeHost | undefined;
  t.after(async () => {
    host?.close();
    for (const store of [session, other, privateSession]) {
      store.close();
      rmSync(store.header.tempDir, { recursive: true, force: true });
    }
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const prompt = "Generate an illustration";
  const fixture = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const png = Buffer.alloc(6 * 1024 * 1024);
  fixture.copy(png, 0, 0, fixture.length - 12);
  fixture.copy(png, png.length - 12, fixture.length - 12);
  const image = {
    kind: "image",
    mimeType: "image/png",
    payload: {
      kind: "inline",
      encoding: "base64",
      data: png.toString("base64"),
    },
  } as const;
  const call = {
    id: "generate_bridge_fixture",
    name: generatedImageToolName,
    argumentsJson: JSON.stringify({ prompt }),
  };
  const id = "img_123456789abcdef123456789";
  const secondId = "img_123456789abcdef123456780";
  const name = `${id}.png`;
  const resultText = "Generated two images";
  const usage = {
    rawPromptTokens: 0,
    netPromptTokens: 0,
    cachedTokens: 0,
    uncachedPromptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    effectiveBilledTokens: 0,
  };
  const tinyImage = {
    ...image,
    payload: { ...image.payload, data: fixture.toString("base64") },
  };
  const metas = [
    { id, name, mimeType: "image/png" as const, bytes: png.length },
    {
      id: secondId,
      name: `${secondId}.png`,
      mimeType: "image/png" as const,
      bytes: fixture.length,
    },
  ];
  const commitImage = (store: SessionStore) => {
    const imagesDir = `${store.filePath}.images`;
    mkdirSync(imagesDir);
    writeFileSync(path.join(imagesDir, name), png);
    writeFileSync(path.join(imagesDir, `${secondId}.png`), fixture);
    const { id: requestId } = store.beginModelTurn(
      { id: "gpt-test", baseUrl: "https://example.test/v1" },
      1,
    ).request;
    store.saveModelResponse(requestId, {
      text: "",
      output: [
        {
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: call.argumentsJson,
        },
      ],
      toolCalls: [call],
      latencyMs: 0,
      usage,
    });
    store.startToolCall(requestId, call.id);
    store.saveToolResult(requestId, call.id, {
      content: resultText,
      attachments: [image, tinyImage],
      generatedImages: metas.map(({ id, mimeType, bytes }) => ({
        id,
        mimeType,
        bytes,
      })),
    });
    store.projectToolResult(requestId, call.id);
    store.closeModelTurn(requestId);
  };
  session.appendItems([{ role: "user", content: prompt }]);
  other.appendItems([{ role: "user", content: "Unrelated session" }]);
  privateSession.appendItems([{ role: "user", content: prompt }]);
  commitImage(privateSession);
  assert.ok(privateSession.getGeneratedImage(id));
  privateSession.close();

  let publish: ((event: AgentEvent) => void) | undefined;
  const agent = {
    subscribe(listener: (event: AgentEvent) => void) {
      publish = listener;
      return () => {};
    },
  } as unknown as Agent;
  host = await BridgeHost.open({
    bridgeDir,
    session,
    agent,
    modelId: "gpt-test",
    tuiAttached: true,
    headless: false,
    callbacks: { onRemotePrompt: () => {}, onStopRun: () => true },
  });
  const { url } = await server.start();
  const paired = server.auth.exchangePairingCode(
    BRIDGE_PAIRING_CODE,
    "Generated image viewer",
    "127.0.0.1",
  );
  assert.ok(paired.ok && publish);
  const emit = publish;
  const headers = { Cookie: paired.cookie.split(";")[0]! };
  const base = `${url}/api/sessions/${session.header.id}`;
  const attachmentUrl = (store: SessionStore, imageId = id) =>
    `${url}/api/sessions/${store.header.id}/attachments/${imageId}`;
  const linkedPath = path.join(`${session.filePath}.images`, `${secondId}.png`);
  const dockerLinkedPath = path.posix.join(
    dockerDefaults.guestStateDir,
    `${path.basename(session.filePath)}.images`,
    `${secondId}.png`,
  );
  const undeclaredPath = path.join(`${session.filePath}.images`, name);
  const unrelatedPath = path.join(
    `${other.filePath}.images`,
    `${secondId}.png`,
  );
  const replyText = `[Image](${linkedPath}) [Docker image](${dockerLinkedPath}) [Unrelated path](${unrelatedPath})`;
  const fileUrl = (entryId: string, source: string) =>
    `${base}/entries/${entryId}/file?src=${encodeURIComponent(source)}`;
  const assertLinkedImage = async (entryId: string, source: string) => {
    const response = await fetch(fileUrl(entryId, source), { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fixture);
  };
  const snapshot = async () => {
    const response = await fetch(`${base}/snapshot`, { headers });
    assert.equal(response.status, 200);
    return (await response.json()) as BridgeSnapshot;
  };
  const assertImages = async () => {
    for (const [imageId, expected] of [
      [id, png],
      [secondId, fixture],
    ] as const) {
      const response = await fetch(attachmentUrl(session, imageId), {
        headers,
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/png");
      assert.equal(
        response.headers.get("cache-control"),
        "private, max-age=31536000, immutable",
      );
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
    }
  };
  const before = await snapshot();
  assert.equal(before.ownerId, host.ownerId);
  const previewItem = (snapshot: BridgeSnapshot, callId = call.id) =>
    snapshot.entries
      .findLast((entry) => entry.kind === "tools")
      ?.items.find((item) => item.callId === callId)?.imagePreview;
  const emitPreview = (index: number, buffer: Buffer, toolCall = call) =>
    emit({
      type: "tool_image_preview",
      turn: 1,
      call: toolCall,
      preview: {
        index,
        image: {
          ...tinyImage,
          payload: { ...tinyImage.payload, data: buffer.toString("base64") },
        },
      },
    });
  publish({ type: "tool_call_start", turn: 1, call, args: { prompt } });
  emitPreview(0, fixture);
  const firstSnapshot = await snapshot();
  const firstPreview = previewItem(firstSnapshot);
  assert.ok(firstPreview);
  assert.match(firstPreview.attachment.id, /^preview_[a-f0-9]{16}$/);
  assert.equal(firstPreview.index, 0);
  assert.equal(firstPreview.attachment.bytes, fixture.length);
  const firstPreviewUrl = attachmentUrl(session, firstPreview.attachment.id);
  assert.equal((await fetch(firstPreviewUrl)).status, 401);
  assert.equal(
    (await fetch(attachmentUrl(other, firstPreview.attachment.id), { headers }))
      .status,
    404,
  );
  const firstRead = await fetch(firstPreviewUrl, { headers });
  assert.equal(firstRead.status, 200);
  assert.equal(firstRead.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(Buffer.from(await firstRead.arrayBuffer()), fixture);

  const secondFrame = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGP4z8DA8J8BAAf/Af8Bf4mnAAAAAElFTkSuQmCC",
    "base64",
  );
  emitPreview(1, secondFrame);
  const secondSnapshot = await snapshot();
  const secondPreview = previewItem(secondSnapshot);
  assert.ok(secondPreview);
  assert.equal(secondPreview.index, 1);
  const secondPreviewUrl = attachmentUrl(session, secondPreview.attachment.id);
  assert.notEqual(secondPreviewUrl, firstPreviewUrl);
  assert.equal((await fetch(firstPreviewUrl, { headers })).status, 404);
  const secondRead = await fetch(secondPreviewUrl, { headers });
  assert.equal(secondRead.status, 200);
  assert.equal(secondRead.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await secondRead.arrayBuffer()), secondFrame);

  commitImage(session);
  publish({
    type: "tool_call_end",
    turn: 1,
    call,
    images: [image, tinyImage],
    summary: {
      isError: false,
      truncated: false,
      textChars: resultText.length,
      imageCount: 2,
      imageBytes: png.length + fixture.length,
      mimeTypes: ["image/png", "image/png"],
    },
  });
  const { envelopes } = await server.hub.replayEvents(
    session.header.id,
    `${before.ownerId}:${before.seq}`,
  );
  const live = await snapshot();
  const toolEntries = envelopes.flatMap((event) =>
    event.type === "entry" && event.entry.kind === "tools" ? [event.entry] : [],
  );
  assert.deepEqual(
    toolEntries.map((entry) => entry.items[0]?.imagePreview),
    [undefined, firstPreview, secondPreview, undefined],
  );
  for (const data of [firstSnapshot, secondSnapshot, envelopes]) {
    const serialized = JSON.stringify(data);
    assert.equal(serialized.includes(fixture.toString("base64")), false);
    assert.equal(serialized.includes(secondFrame.toString("base64")), false);
  }
  assert.equal(previewItem(live), undefined);
  emitPreview(2, secondFrame);
  assert.equal(previewItem(host.getSnapshot()), undefined);
  assert.equal((await fetch(secondPreviewUrl, { headers })).status, 404);
  const journal = readFileSync(session.filePath, "utf8");
  assert.equal(journal.includes(firstPreview.attachment.id), false);
  assert.equal(journal.includes(secondPreview.attachment.id), false);
  assert.equal(journal.includes(secondFrame.toString("base64")), false);
  const imageEvents = envelopes.filter(
    (item) => item.type === "entry" && item.entry.kind === "agent",
  );
  assert.equal(imageEvents.length, 1);
  const [event] = imageEvents;
  assert.ok(event?.type === "entry" && event.entry.kind === "agent");
  assert.equal(event.entry.id, id);
  assert.deepEqual(event.entry.attachments, metas);
  assert.equal(JSON.stringify(event).includes(png.toString("base64")), false);
  assert.deepEqual(
    live.entries.filter((entry) => entry.kind === "agent"),
    [event.entry],
  );
  const liveLookup = t.mock.method(session, "getGeneratedImage");
  await assertImages();
  assert.deepEqual(
    liveLookup.mock.calls.map(({ arguments: args }) => args),
    [[id], [secondId]],
  );
  assert.equal((await fetch(attachmentUrl(other), { headers })).status, 404);

  for (const [label, stop] of [
    [
      "cancelled",
      () =>
        emit({
          type: "run_end",
          summary: {
            stopReason: "cancelled",
            turns: 1,
            wallTimeMs: 0,
            hitMaxTurns: false,
          },
        }),
    ],
    ["stopped", () => host!.setRunning(false)],
    ["rebound", () => host!.rebindSession(session, agent, "gpt-test")],
  ] as const) {
    const nextCall = { ...call, id: `generate_${label}` };
    host.setRunning(true);
    publish({
      type: "tool_call_start",
      turn: 1,
      call: nextCall,
      args: { prompt },
    });
    emitPreview(0, fixture, nextCall);
    const preview = previewItem(host.getSnapshot(), nextCall.id);
    assert.ok(preview, label);
    const url = attachmentUrl(session, preview.attachment.id);
    assert.equal((await fetch(url, { headers })).status, 200, label);
    stop();
    emitPreview(1, secondFrame, nextCall);
    assert.equal(
      previewItem(host.getSnapshot(), nextCall.id),
      undefined,
      label,
    );
    assert.equal((await fetch(url, { headers })).status, 404, label);
  }

  publish({
    type: "model_response",
    turn: 1,
    response: {
      text: replyText,
      output: [],
      toolCalls: [],
      latencyMs: 0,
      usage,
    },
  });
  const liveReply = (await snapshot()).entries.find(
    (entry) => entry.kind === "agent" && entry.text === replyText,
  );
  assert.ok(liveReply);
  await assertLinkedImage(liveReply.id, linkedPath);
  assert.equal((await fetch(fileUrl(liveReply.id, linkedPath))).status, 401);
  for (const rejectedPath of [
    undeclaredPath,
    unrelatedPath,
    dockerLinkedPath,
  ]) {
    assert.equal(
      (await fetch(fileUrl(liveReply.id, rejectedPath), { headers })).status,
      404,
    );
  }
  session.appendItems([
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: replyText }],
    },
  ]);
  host.close();
  session.close();
  server.hub.scanSessions();
  const saved = await snapshot();
  assert.equal(saved.ownerId, "history");
  assert.deepEqual(
    saved.entries.map(({ id }) => id),
    ["hist_0", id, "hist_1"],
  );
  const savedImage = saved.entries.find((entry) => entry.id === id);
  assert.ok(savedImage?.kind === "agent");
  assert.deepEqual(savedImage.attachments, metas);
  const listings = t.mock.method(SessionStore, "list");
  const asyncOpens = t.mock.method(SessionStore, "openReadOnlyAsync");
  const concurrent = await Promise.all([
    fetch(attachmentUrl(session, id), { headers }),
    fetch(attachmentUrl(session, secondId), { headers }),
  ]);
  assert.equal(concurrent[0].status, 200);
  assert.equal(concurrent[1].status, 200);
  assert.deepEqual(Buffer.from(await concurrent[0].arrayBuffer()), png);
  assert.deepEqual(Buffer.from(await concurrent[1].arrayBuffer()), fixture);
  assert.equal(asyncOpens.mock.callCount(), 1);
  await assertImages();
  assert.equal(asyncOpens.mock.callCount(), 1);
  assert.equal(listings.mock.callCount(), 0);
  assert.equal((await fetch(attachmentUrl(other), { headers })).status, 404);
  assert.equal(
    (await fetch(attachmentUrl(privateSession), { headers })).status,
    404,
  );
  const sidecar = path.join(`${session.filePath}.images`, name);
  rmSync(sidecar);
  symlinkSync(path.join(`${privateSession.filePath}.images`, name), sidecar);
  assert.equal((await fetch(attachmentUrl(session), { headers })).status, 404);

  await assertLinkedImage("hist_1", linkedPath);
  for (const rejectedPath of [
    undeclaredPath,
    unrelatedPath,
    dockerLinkedPath,
  ]) {
    assert.equal(
      (await fetch(fileUrl("hist_1", rejectedPath), { headers })).status,
      404,
    );
  }
  const lines = readFileSync(session.filePath, "utf8").split("\n");
  const alias = createHash("sha256")
    .update(realpathSync(workspace))
    .digest("hex")
    .slice(0, 24);
  lines[0] = JSON.stringify({
    ...session.header,
    connectedDirs: [path.posix.join(dockerDefaults.guestWorkspaceRoot, alias)],
    tempDir: path.posix.join(
      dockerDefaults.guestStateDir,
      ".scratch",
      `${tempDefaults.prefix}Abc123`,
    ),
  });
  writeFileSync(session.filePath, lines.join("\n"));
  assert.equal((await snapshot()).runtime, "docker");
  await assertLinkedImage("hist_1", dockerLinkedPath);
});

test("Bridge recent snapshot includes 12 live turns and preserves the full snapshot and replay cursor", async (t) => {
  const root = makeTempDir("axiom-bridge-recent-");
  const bridgeDir = path.join(root, "b");
  const sessionId = "sess_recent";
  const server = new BridgeServer({ bridgeDir, allowedDirs: [root], port: 0 });
  let publish: ((event: AgentEvent) => void) | undefined;
  const agent = {
    subscribe: (listener: (event: AgentEvent) => void) => {
      publish = listener;
      return () => {};
    },
  } as unknown as Agent;
  const pending = new AbortController();
  const host = await BridgeHost.open({
    bridgeDir,
    session: makeFakeSession(sessionId, root),
    agent,
    modelId: "gpt-test",
    tuiAttached: true,
    headless: false,
    callbacks: { onRemotePrompt: () => {}, onStopRun: () => true },
  });
  t.after(async () => {
    pending.abort();
    host.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const { url } = await server.start();
  const base = `${url}/api/sessions/${sessionId}`;
  assert.equal((await fetch(`${base}/snapshot?turns=12`)).status, 401);
  const paired = server.auth.exchangePairingCode(
    BRIDGE_PAIRING_CODE,
    "Recent viewer",
    "127.0.0.1",
  );
  assert.ok(paired.ok);
  const headers = { Cookie: paired.cookie.split(";")[0]! };
  assert.ok(
    server.hub.listSessions().some((s) => s.id === sessionId && s.live),
  );
  assert.ok(publish);

  const askApproval = (callId: string, signal: AbortSignal) =>
    host.arbitrateApproval(
      {
        kind: "connect_directory",
        callId,
        directory: root,
        permission: "read-only",
        justification: "Read test files",
      },
      signal,
    );
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const old = new AbortController();
  host.recordUserMessage("Prompt 1", "tui");
  const oldApproval = askApproval("old-resolved", old.signal);
  old.abort();
  assert.equal(await oldApproval, false);
  const pendingApproval = askApproval("old-pending", pending.signal);
  publish({ type: "turn_start", turn: 1 });
  publish({ type: "text_delta", turn: 1, delta: "Reply 1" });
  t.mock.timers.tick(1);
  for (let turn = 2; turn <= 13; turn++) {
    host.recordUserMessage(`Prompt ${turn}`, "tui");
    publish({ type: "turn_start", turn });
    if (turn === 2) {
      const call = { id: "recent-resolved", name: "read", argumentsJson: "{}" };
      publish({ type: "tool_call_start", turn, call, args: {} });
      const recentApproval = new AbortController();
      recentApproval.abort();
      assert.equal(await askApproval(call.id, recentApproval.signal), false);
    }
    publish({ type: "text_delta", turn, delta: `Reply ${turn}` });
  }
  const updatedAt = new Date().toISOString();
  publish({
    type: "plan_updated",
    turn: 13,
    plan: {
      revision: 1,
      plan: [{ step: "Read files", status: "in_progress" }],
      updatedAt,
      promptNumber: 13,
    },
  });
  host.setQueuedMessages([
    {
      id: "queued-message",
      text: "Queued prompt",
      origin: "tui",
      ts: updatedAt,
    },
  ]);
  t.mock.timers.reset();

  const recentRes = await fetch(`${base}/snapshot?turns=12`, { headers });
  assert.equal(recentRes.status, 200);
  const recent = (await recentRes.json()) as BridgeSnapshot;
  const fullRes = await fetch(`${base}/snapshot`, { headers });
  assert.equal(fullRes.status, 200);
  const full = (await fullRes.json()) as BridgeSnapshot;
  assert.equal(full.entries.filter((e) => e.kind === "user").length, 13);
  assert.equal(full.entries[0]?.kind, "user");
  assert.ok(full.plan);
  assert.equal(full.queued.length, 1);
  assert.deepEqual(
    full.interactions.map(({ callId, status, afterEntryId }) => [
      callId,
      status,
      afterEntryId,
    ]),
    [
      ["old-resolved", "denied", full.entries[0]?.id],
      ["old-pending", "pending", full.entries[0]?.id],
      ["recent-resolved", "denied", full.entries[3]?.id],
    ],
  );
  assert.equal("hasEarlierEntries" in full, false);
  assert.deepEqual(recent, {
    ...full,
    entries: full.entries.slice(2),
    interactions: full.interactions.slice(1),
    hasEarlierEntries: true,
  });
  assert.deepEqual(
    recent.entries.slice(0, 3).map(({ kind }) => kind),
    ["user", "tools", "agent"],
  );
  assert.equal(recent.entries.filter((e) => e.kind === "user").length, 12);
  assert.equal(recent.entries.at(-1)?.kind, "agent");
  assert.equal(recent.ownerId, host.ownerId);
  assert.equal(recent.seq, host.getSnapshot().seq);

  pending.abort();
  assert.equal(await pendingApproval, false);
  const replay = await server.hub.replayEvents(
    sessionId,
    `${recent.ownerId}:${recent.seq}`,
  );
  assert.equal(replay.resync, false);
  assert.equal(replay.envelopes.length, 1);
  const [next] = replay.envelopes;
  assert.equal(next?.seq, recent.seq + 1);
  assert.equal(next?.type, "interaction");
  assert.equal(next.interaction.callId, "old-pending");
  assert.equal(next.interaction.status, "denied");
});

test("Bridge restored history preserves offline entry IDs, Plan, task graphs, and file links", async (t) => {
  const root = makeTempDir("axiom-bridge-restored-history-");
  const bridgeDir = path.join(root, "b");
  const sessionsDir = path.join(root, "sessions");
  const server = new BridgeServer({
    bridgeDir,
    sessionsDir,
    allowedDirs: [root],
    port: 0,
  });
  const session = SessionStore.create({
    sessionsDir,
    connectedDirs: [root],
    modelId: "gpt-test",
    permission: "read-write",
  });
  let host: BridgeHost | undefined;
  t.after(async () => {
    host?.close();
    session.close();
    await server.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const sessionId = session.header.id;
  const source = "report.txt#L2";
  const reply = `[Report](${source})`;
  const report = "First line\nSaved report\n";
  writeFileSync(path.join(root, "report.txt"), report);
  session.appendItems([
    { role: "user", content: "Open the report" },
    {
      type: "reasoning",
      summary: [{ type: "summary_text", text: "Found the report." }],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: reply }],
    },
  ]);
  assert.deepEqual(
    session.getConversationHistory().map(({ role }) => role),
    ["user", "reasoning", "assistant"],
  );
  const steps = [{ step: "Find the report", status: "completed" }] as const;
  const plan = session.appendPlanUpdate(
    "update-report-plan",
    steps,
    "Report found",
  );
  const { taskLabelChars } = bridgeDefaults.previews;
  const longGoal = "a".repeat(taskLabelChars + 1);
  const fullResult = "b".repeat(5_000);
  const task = {
    inputs: [],
    deliverable: "Report",
    writeScope: [],
    acceptance: [],
    verification: [],
  };
  const graphId = "0123456789abcdef";
  session.appendTaskGraph({
    id: graphId,
    callId: "create-report-graph",
    revision: 1,
    definitionRevision: 1,
    promptNumber: 1,
    createdAt: session.header.createdAt,
    status: "failed",
    tasks: [
      {
        ...task,
        id: "find",
        goal: longGoal,
        dependsOn: [],
        status: "completed",
        result: fullResult,
      },
      {
        ...task,
        id: "check",
        goal: "Check the report",
        dependsOn: ["find"],
        status: "failed",
        error: "Check failed",
      },
    ],
  });
  session.close();

  const { url } = await server.start();
  const paired = server.auth.exchangePairingCode(
    BRIDGE_PAIRING_CODE,
    "History viewer",
    "127.0.0.1",
  );
  assert.ok(paired.ok);
  const headers = { Cookie: paired.cookie.split(";")[0]! };
  const base = `${url}/api/sessions/${sessionId}`;
  const snapshot = async (): Promise<BridgeSnapshot> => {
    const response = await fetch(`${base}/snapshot`, { headers });
    assert.equal(response.status, 200);
    return (await response.json()) as BridgeSnapshot;
  };
  const offline = await snapshot();
  assert.equal(offline.ownerId, "history");
  assert.equal(offline.seq, 3);
  assert.deepEqual(
    offline.entries.map(({ id, kind }) => [id, kind]),
    [
      ["hist_0", "user"],
      ["reasoning_0", "reasoning"],
      ["hist_1", "agent"],
    ],
  );
  const reasoning = offline.entries[1];
  assert.ok(reasoning?.kind === "reasoning");
  assert.equal(reasoning.reasoningKind, "summary");
  assert.equal(reasoning.text, "Found the report.");
  assert.deepEqual(offline.plan, {
    revision: 1,
    steps,
    explanation: "Report found",
    updatedAt: plan.updatedAt,
  });
  assert.deepEqual(offline.graphs, [
    {
      id: graphId,
      status: "failed",
      createdAt: session.header.createdAt,
      revision: 1,
      nodes: [
        {
          id: "find",
          label: `${"a".repeat(taskLabelChars - 1)}…`,
          goal: longGoal,
          status: "completed",
          dependsOn: [],
          deliverable: "Report",
          summary: fullResult,
        },
        {
          id: "check",
          label: "Check the report",
          status: "failed",
          dependsOn: ["find"],
          deliverable: "Report",
          error: "Check failed",
        },
      ],
    },
  ]);
  const fileUrl = `${base}/entries/${offline.entries[2]!.id}/file?src=${encodeURIComponent(source)}`;
  const checkFile = async () => {
    const response = await fetch(fileUrl, { headers });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), report);
  };
  await checkFile();

  const restored = SessionStore.open(session.filePath, {
    sessionsDir,
    restoreTemp: false,
  });
  t.after(() => restored.close());
  host = await BridgeHost.open({
    bridgeDir,
    session: restored,
    agent: makeFakeAgent(),
    modelId: "gpt-test",
    tuiAttached: true,
    headless: false,
    callbacks: { onRemotePrompt() {}, onStopRun: () => true },
  });
  server.hub.scanSessions();
  const live = await snapshot();
  assert.equal(live.ownerId, host.ownerId);
  assert.equal(live.version, offline.version);
  assert.equal(live.seq, 0);
  assert.deepEqual(live.entries, offline.entries);
  assert.deepEqual(live.plan, offline.plan);
  assert.deepEqual(live.graphs, offline.graphs);
  await checkFile();

  host.close();
  server.hub.scanSessions();
  assert.equal((await snapshot()).ownerId, "history");
  await checkFile();
});

test("Bridge serves workspace worktree changes and expires snapshots on docket updates", async (t) => {
  const root = makeTempDir("axiom-changes-");
  const bridgeDir = path.join(root, "b");
  const server = new BridgeServer({
    bridgeDir,
    sessionsDir: path.join(root, "sessions"),
    port: 0,
    allowedDirs: [root],
  });
  const sessionId = "review";
  const docket = { title: "Worktree Flow", stage: "Work", status: "Active" };
  let expirePatch = false;
  const host = await BridgeHost.open({
    bridgeDir,
    session: makeFakeSession(sessionId, root),
    agent: makeFakeAgent(),
    modelId: "test",
    tuiAttached: true,
    headless: false,
    callbacks: {
      onRemotePrompt() {},
      onStopRun: () => true,
      getDocket: () => docket,
      getWorktreeChanges: async () => ({
        id: "abc",
        files: [
          { path: "checkout.txt", kind: "created", added: 1, removed: 0 },
        ],
        patch: async () => {
          if (expirePatch) host.publishDocket();
          return { patch: "+checkout.txt", truncated: false };
        },
      }),
    },
  });
  t.after(async () => {
    host.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { url } = await server.start();
  const paired = server.auth.exchangePairingCode(
    BRIDGE_PAIRING_CODE,
    "Reviewer",
    "127.0.0.1",
  );
  assert.ok(paired.ok);
  const headers = { Cookie: paired.cookie.split(";")[0]! };
  const get = (suffix = "") =>
    fetch(`${url}/api/sessions/${sessionId}/worktree/changes${suffix}`, {
      headers,
    });
  const workspace = {
    sessionId,
    snapshot: "abc",
    files: [{ path: "checkout.txt", kind: "created", added: 1, removed: 0 }],
  };
  assert.deepEqual(await (await get()).json(), workspace);
  assert.deepEqual(await (await get("/abc/0")).json(), {
    sessionId,
    snapshot: "abc",
    index: 0,
    patch: "+checkout.txt",
    truncated: false,
  });
  assert.equal((await get("/de1/0")).status, 409);

  expirePatch = true;
  assert.equal((await get("/abc/0")).status, 409);
  expirePatch = false;
  assert.equal((await get("/abc/0")).status, 409);
});

test("Bridge rebinds the live route without applying a command to the next session", async (t) => {
  const root = makeTempDir("axiom-bridge-rebind-");
  const bridgeDir = path.join(root, "b");
  const sessionsDir = path.join(root, "sessions");
  const server = new BridgeServer({
    bridgeDir,
    sessionsDir,
    port: 0,
    allowedDirs: [root],
  });
  const agent = makeFakeAgent();
  let docket: BridgeDocketSnapshot | undefined;
  const patches: number[] = [];
  let delayList: (() => Promise<void>) | undefined;
  let delayPatch: (() => Promise<void>) | undefined;
  const commands: string[] = [];
  const host = await BridgeHost.open({
    bridgeDir,
    session: makeFakeSession("session-a", root),
    agent,
    modelId: "test",
    tuiAttached: true,
    headless: false,
    callbacks: {
      onRemotePrompt: () => {},
      onStopRun: () => true,
      onSlashCommand: async (text) => {
        commands.push(text);
        return { output: text };
      },
      getDocket: () => docket,
      getWorktreeChanges: async () => {
        await delayList?.();
        return {
          id: "abc123",
          files: [{ path: "large.txt", kind: "created", added: 1, removed: 0 }],
          patch: async (index, maxChars) => {
            patches.push(index);
            await delayPatch?.();
            return { patch: "+" + "a".repeat(maxChars - 1), truncated: true };
          },
        };
      },
    },
  });
  t.after(async () => {
    host.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { url } = await server.start();
  const paired = server.auth.exchangePairingCode(
    BRIDGE_PAIRING_CODE,
    "Worktree reviewer",
    "127.0.0.1",
  );
  assert.ok(paired.ok);
  const headers = { Cookie: paired.cookie.split(";")[0]! };
  const changes = (id: string, suffix = "") =>
    fetch(`${url}/api/sessions/${id}/worktree/changes${suffix}`, { headers });
  assert.equal(
    (await server.hub.getSnapshot("session-a"))?.sessionId,
    "session-a",
  );

  assert.equal((await changes("session-a")).status, 404);
  docket = {
    title: "Worktree Flow",
    stage: "Setup",
    status: "Choose workspace",
  };
  assert.equal((await changes("session-a")).status, 404);
  docket.stage = "Work";
  assert.equal((await changes("session-a")).status, 200);
  const staleCommand = server.hub.sendCommand("session-a", {
    op: "slash",
    text: "/rename wrong",
  });
  host.rebindSession(makeFakeSession("session-b", root), agent, "test");
  assert.equal((await staleCommand).status, 409);
  assert.deepEqual(commands, []);

  assert.equal(await server.hub.getSnapshot("session-a"), null);
  assert.equal(
    (await server.hub.getSnapshot("session-b"))?.sessionId,
    "session-b",
  );
  assert.deepEqual(
    server.hub
      .listSessions()
      .filter(({ live }) => live)
      .map(({ id }) => id),
    ["session-b"],
  );
  assert.equal((await changes("session-b", "/abc123/0")).status, 409);
  const report = await (await changes("session-b")).json();
  assert.deepEqual(report, {
    sessionId: "session-b",
    snapshot: "abc123",
    files: [{ path: "large.txt", kind: "created", added: 1, removed: 0 }],
  });
  assert.equal((await changes("session-b", "/abc123/14")).status, 404);
  assert.equal((await changes("session-b", "/bad/0")).status, 409);
  assert.deepEqual(patches, []);
  const patch = (await (await changes("session-b", "/abc123/0")).json()) as {
    patch: string;
    truncated: boolean;
  };
  assert.equal(patch.patch.length, bridgeDefaults.previews.worktreePatchChars);
  assert.equal(patch.truncated, true);
  assert.deepEqual(patches, [0]);
  let releaseList!: () => void;
  let releasePatch!: () => void;
  const listing = new Promise<void>((started) => {
    delayList = () =>
      new Promise((resolve) => {
        releaseList = resolve;
        started();
      });
  });
  const patching = new Promise<void>((started) => {
    delayPatch = () =>
      new Promise((resolve) => {
        releasePatch = resolve;
        started();
      });
  });
  const lateList = changes("session-b");
  const lateFile = changes("session-b", "/abc123/0");
  await Promise.all([listing, patching]);
  docket = undefined;
  host.publishDocket();
  releaseList();
  releasePatch();
  assert.equal((await lateList).status, 409);
  assert.equal((await lateFile).status, 409);
  assert.equal((await changes("session-b", "/abc123/0")).status, 404);
  const reply = await server.hub.sendCommand("session-b", {
    op: "slash",
    text: "/status",
  });
  assert.equal(reply.status, 200);
  assert.deepEqual(commands, ["/status"]);
});

function useSessionScratch(t: TestContext, root: string): void {
  const previous = process.env.AXIOM_TEMP_PARENT_DIR;
  process.env.AXIOM_TEMP_PARENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.AXIOM_TEMP_PARENT_DIR;
    else process.env.AXIOM_TEMP_PARENT_DIR = previous;
  });
}

async function waitForHeadlessExit(server: BridgeServer, sessionId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    server.hub.scanSessions();
    const saved = server.hub.listSessions().find(({ id }) => id === sessionId);
    if (saved?.live === false) return saved;
    await delay(25);
  }
  assert.fail(`Headless session ${sessionId} did not become offline.`);
}

test(
  "Bridge configures a headless session and runs Sketch with live choices and a saved decision graph",
  { timeout: 20_000 },
  async () => {
    const root = makeTempDir("axiom-bridge-slash-");
    const bridgeDir = path.join(root, "b");
    const sessionsDir = path.join(root, "sessions");
    const server = new BridgeServer({
      bind: "127.0.0.1",
      port: 0,
      bridgeDir,
      sessionsDir,
      allowedDirs: [root],
    });
    const cli = new URL("../../tui/src/app/main.ts", import.meta.url).href;
    const args = [
      "--bridge-headless",
      "--sessions-dir",
      sessionsDir,
      "--connect",
      root,
      "--model",
      "org/old",
      "--api-key",
      "fixture",
      "--base-url",
      "https://gateway.test/v1",
      "--model-transport=http",
      "--service-tier=default",
      "--effort=low",
    ];
    const script = `
    import { main } from ${JSON.stringify(cli)};
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "org/old" }, { id: "org/new" }] });
      if (init?.method !== "POST") return Response.json({});
      const request = JSON.parse(init.body);
      const text = request.model + " " + request.service_tier;
      const result = (id) => request.input.find((item) => item.type === "function_call_output" && item.call_id === id)?.output;
      const call = (call_id, name, args) => ({ type: "function_call", call_id, name, arguments: JSON.stringify(args) });
      const reply = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
      const outcome = { id: "audit", kind: "outcome", title: "Auditability", status: "confirmed", detail: "Record who made a decision.", priority: 1 };
      const owner = { id: "owner", kind: "decision", title: "Approval owner", status: "confirmed", detail: "The owner approves requests." };
      let output;
      if (!request.tools.some(({ name }) => name === "update_sketch")) output = [reply(text)];
      else if (!result("sketch-intake")) output = [call("sketch-intake", "update_sketch", { summary: "Auditability comes first.", nodes: [outcome] })];
      else if (!result("sketch-choice")) output = [call("sketch-choice", "request_user_input", { questions: [{
        id: "approver", header: "Approval", question: "Who approves?", options: [
          { id: "owner", label: "Owner", description: "An attributable approval." },
          { id: "delegate", label: "Delegate", description: "Availability over direct ownership." },
        ],
      }] })];
      else if (!result("sketch-review")) {
        if (JSON.parse(result("sketch-choice")).answers[0].selected[0] !== "owner") throw Error("Missing remote choice");
        output = [call("sketch-review", "update_sketch", { summary: "The owner approves.", nodes: [owner], links: [{ from: "owner", to: "audit", kind: "supports", reason: "Owners leave an attributable approval." }] })];
      } else output = [reply("Reviewed the Sketch choice.")];
      const event = { type: "response.completed", response: { status: "completed", output,
        usage: { input_tokens: 10, output_tokens: 2 } } };
      return new Response("data: " + JSON.stringify(event) + "\\n\\n");
    };
    await main(${JSON.stringify(args)});
  `;
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: {
          ...process.env,
          AXIOM_BRIDGE_DIR: bridgeDir,
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    const exited = once(child, "exit");
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      errors += chunk;
    });
    try {
      const { url } = await server.start();
      const pair = await fetch(`${url}/api/pair/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: BRIDGE_PAIRING_CODE,
          deviceName: "Test browser",
        }),
      });
      assert.equal(pair.status, 200);
      const headers = {
        Cookie: pair.headers.get("set-cookie")!.split(";")[0]!,
        "Content-Type": "application/json",
      };
      let sid: string | undefined;
      for (let attempt = 0; attempt < 80 && !sid; attempt++) {
        const list = await (
          await fetch(`${url}/api/sessions`, { headers })
        ).json();
        sid = list.sessions.find(
          (session: { id: string; live: boolean }) => session.live,
        )?.id;
        if (!sid) await delay(50);
      }
      assert.ok(sid, errors);
      const base = `${url}/api/sessions/${sid}`;
      const post = (resource: string, body: Record<string, unknown>) =>
        fetch(`${base}/${resource}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
      const snapshot = async (): Promise<BridgeSnapshot> =>
        (await fetch(`${base}/snapshot`, { headers })).json();
      assert.equal(
        (await post("commands", { text: "/fake-command" })).status,
        400,
      );
      assert.deepEqual(
        (await (await post("commands", { text: "/models" })).json()).models,
        ["org/new", "org/old"],
      );
      assert.equal(
        (await post("commands", { text: "/model org/new" })).status,
        400,
      );
      assert.equal(
        (await post("commands", { text: "/models org/new" })).status,
        200,
      );
      assert.equal(
        (await post("commands", { text: "/fast ultra" })).status,
        200,
      );
      const beforeEffort = await snapshot();
      assert.equal(beforeEffort.reasoningEffort, "low");
      const effortUpdates: BridgeSnapshot["reasoningEffort"][] = [];
      const unsubscribe = server.hub.subscribe(sid, (event) => {
        if (
          event.kind === "envelope" &&
          event.envelope.type === "session_settings"
        )
          effortUpdates.push(event.envelope.settings.reasoningEffort);
      });
      const effortChange = await post("commands", { text: "/effort xhigh" });
      unsubscribe();
      assert.equal(effortChange.status, 200);
      assert.deepEqual(effortUpdates, ["xhigh"]);
      const effortStatus = await post("commands", { text: "/effort" });
      assert.equal(effortStatus.status, 200);
      assert.match(
        (await effortStatus.json()).output,
        /^Reasoning effort: xhigh\./,
      );
      const configured = await snapshot();
      assert.equal(configured.model, "org/new");
      assert.equal(configured.serviceTier, "ultrafast");
      assert.equal(configured.reasoningEffort, "xhigh");
      assert.deepEqual(configured.entries, []);
      assert.equal(
        (await post("messages", { text: "hello", client_msg_id: "hello-1" }))
          .status,
        201,
      );
      let reply: string | undefined;
      for (let attempt = 0; attempt < 60 && !reply; attempt++) {
        const current = await snapshot();
        if (!current.running)
          reply = current.entries.find((entry) => entry.kind === "agent")?.text;
        if (!reply) await delay(50);
      }
      assert.equal(reply, "org/new ultrafast", errors);

      const me = await (await fetch(`${url}/api/auth/me`, { headers })).json();
      assert.ok(
        me.commands.some(({ name }: { name: string }) => name === "sketch"),
      );
      const beforeSketch = await snapshot();
      assert.equal(beforeSketch.sketch?.active, false);
      const entered = await post("commands", { text: "/sketch" });
      assert.equal(entered.status, 200);
      assert.equal((await entered.json()).sketch.active, true);
      assert.equal((await snapshot()).sketch?.active, true);
      assert.equal(
        (await post("commands", { text: "/sketch unexpected" })).status,
        400,
      );
      assert.equal(
        (
          await post("messages", {
            text: "Audit every approval",
            client_msg_id: "sketch-1",
          })
        ).status,
        201,
      );
      let choosing: BridgeSnapshot | undefined;
      for (let attempt = 0; attempt < 60; attempt++) {
        const current = await snapshot();
        if (current.interactions.some(({ status }) => status === "pending")) {
          choosing = current;
          break;
        }
        await delay(50);
      }
      assert.ok(choosing, errors);
      assert.equal(choosing.sketch?.graph.revision, 1);
      assert.equal(
        (await post("commands", { text: "/sketch off" })).status,
        400,
      );
      const question = choosing.interactions.find(
        ({ status }) => status === "pending",
      );
      assert.ok(question?.kind === "question");
      assert.equal(
        (
          await post(`interactions/${question.callId}`, {
            result: {
              status: "answered",
              answers: [{ id: "approver", selected: ["owner"] }],
            },
          })
        ).status,
        200,
      );
      let completed: BridgeSnapshot | undefined;
      for (let attempt = 0; attempt < 60; attempt++) {
        const current = await snapshot();
        if (!current.running && current.sketch?.graph.revision === 2) {
          completed = current;
          break;
        }
        await delay(50);
      }
      assert.ok(completed?.sketch, errors);
      const graph = completed.sketch.graph;
      assert.deepEqual(
        graph.links.map(({ from, to, kind }) => [from, to, kind]),
        [["owner", "audit", "supports"]],
      );
      assert.match(
        graph.nodes.find(({ id }) => id === "owner")?.sources[0]?.text ?? "",
        /Who approves\? → Owner/,
      );
      assert.equal(
        (await post("commands", { text: "/sketch off" })).status,
        200,
      );
      const replay = await server.hub.replayEvents(
        sid,
        `${beforeSketch.ownerId}:${beforeSketch.seq}`,
      );
      assert.equal(replay.resync, false);
      assert.deepEqual(
        replay.envelopes.flatMap((event) =>
          event.type === "sketch"
            ? [[event.sketch.active, event.sketch.graph.revision]]
            : [],
        ),
        [
          [true, 0],
          [true, 1],
          [true, 2],
          [false, 2],
        ],
      );
      const off = await snapshot();
      assert.deepEqual(off.sketch, { active: false, graph });
      const liveGraph = await post("commands", { text: "/sketch graph" });
      assert.equal(liveGraph.status, 200);
      assert.deepEqual((await liveGraph.json()).sketch, off.sketch);
      child.kill("SIGTERM");
      await exited;
      let history = await snapshot();
      for (
        let attempt = 0;
        attempt < 40 && history.ownerId !== "history";
        attempt++
      ) {
        await delay(25);
        history = await snapshot();
      }
      assert.equal(history.ownerId, "history");
      assert.equal(history.reasoningEffort, "xhigh");
      assert.deepEqual(history.sketch, off.sketch);
      const savedGraph = await post("commands", { text: "/sketch graph" });
      assert.equal(savedGraph.status, 200);
      assert.deepEqual((await savedGraph.json()).sketch, off.sketch);
      assert.equal((await snapshot()).ownerId, "history");
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGTERM");
      await exited;
      await server.close();
      for (const { filePath } of SessionStore.list(sessionsDir)) {
        const store = SessionStore.open(filePath, {
          sessionsDir,
          repair: false,
          restoreTemp: false,
        });
        const scratch = store.header.tempDir;
        store.close();
        rmSync(scratch, { recursive: true, force: true });
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("Bridge resumes a nested Docker workspace after both Bridge and session host restart", async (t) => {
  const root = realpathSync(makeTempDir("axiom-bridge-docker-nested-"));
  useSessionScratch(t, root);
  const workspace = path.join(root, "workspace");
  const selected = path.join(workspace, "project");
  const bridgeDir = path.join(root, "b");
  const sessionsDir = path.join(root, "sessions");
  const cliEntryPath = path.join(root, "cli.mjs");
  mkdirSync(selected, { recursive: true });
  const storeEntry = new URL(
    "../../harness/src/session/session.ts",
    import.meta.url,
  ).href;
  const hostEntry = new URL("../../tui/src/app/bridge_host.ts", import.meta.url)
    .href;
  // The fixture uses the same journal and guest mount name as the Docker launcher.
  writeFileSync(
    cliEntryPath,
    `
    import assert from "node:assert/strict";
    import { createHash } from "node:crypto";
    import { readFileSync, writeFileSync } from "node:fs";
    import { BridgeHost } from ${JSON.stringify(hostEntry)};
    import { SessionStore } from ${JSON.stringify(storeEntry)};
    const args = process.argv.slice(2);
    const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    const workspace = flag("--connect");
    const sessionsDir = ${JSON.stringify(sessionsDir)};
    const resume = flag("--resume");
    const guest = "/workspace/" + createHash("sha256").update(workspace).digest("hex").slice(0, 24);
    assert.ok(args.includes("--docker"));
    assert.equal(args.includes("--worktree"), !resume);
    let session;
    if (resume) {
      session = SessionStore.open(resume, { sessionsDir });
      assert.deepEqual(session.header.connectedDirs, [guest]);
      assert.equal(flag("--permission"), session.header.permission);
    } else {
      session = SessionStore.create({ connectedDirs: [workspace], modelId: "fixture", permission: "bypass-permissions", sessionsDir });
      session.appendItems([{ role: "user", content: "Keep this prompt" }]);
      const journal = readFileSync(session.filePath, "utf8").split("\\n");
      journal[0] = JSON.stringify({ ...session.header, connectedDirs: [guest] });
      writeFileSync(session.filePath, journal.join("\\n"));
    }
    const host = await BridgeHost.open({
      session, modelId: "fixture", tuiAttached: false, headless: true,
      idleMs: 450, agent: { subscribe: () => () => {} },
      callbacks: { onRemotePrompt: () => {}, onStopRun: () => true,
        onIdleExit: () => { host.close(); session.close(); },
        onSlashCommand: async () => ({ output: workspace }),
      },
    });
  `,
  );
  const options = {
    allowedDirs: [workspace],
    bridgeDir,
    sessionsDir,
    cliEntryPath,
    port: 0,
  };
  let server = new BridgeServer(options);
  t.after(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { url } = await server.start();
  const pair = await fetch(`${url}/api/pair/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: BRIDGE_PAIRING_CODE }),
  });
  assert.equal(pair.status, 200);
  const cookie = pair.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const created = await fetch(`${url}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      workspace: selected,
      runtime: "docker",
      worktree: true,
    }),
  });
  assert.equal(created.status, 201);
  const { snapshot } = (await created.json()) as { snapshot: BridgeSnapshot };
  assert.equal(snapshot.permission, "bypass-permissions");
  const { sessionId } = snapshot;
  await waitForHeadlessExit(server, sessionId);
  await server.close();

  server = new BridgeServer(options);
  await server.start();
  const summary = server.hub.listSessions().find(({ id }) => id === sessionId);
  assert.equal(summary?.runtime, "docker");
  assert.equal(summary?.permission, snapshot.permission);
  assert.equal(summary?.workspace, "project");
  assert.equal(
    (await server.hub.getSnapshot(sessionId))?.entries[0]?.kind,
    "user",
  );
  const reply = await server.hub.sendCommand(sessionId, {
    op: "slash",
    text: "/status",
  });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.data, { output: selected });
  assert.equal(
    (await server.hub.getSnapshot(sessionId))?.permission,
    snapshot.permission,
  );
  await waitForHeadlessExit(server, sessionId);

  const outside = path.join(root, "outside");
  renameSync(selected, outside);
  symlinkSync(outside, selected, "dir");
  assert.equal(await server.hub.getSnapshot(sessionId), null);
});

test("Bridge resumes a multi-directory Docker session with all allowed host directories", async (t) => {
  const root = realpathSync(makeTempDir("axiom-bridge-docker-multidir-"));
  useSessionScratch(t, root);
  const workspace = path.join(root, "workspace");
  const primary = path.join(workspace, "primary");
  const secondary = path.join(workspace, "secondary");
  const bridgeDir = path.join(root, "b");
  const sessionsDir = path.join(root, "sessions");
  const cliEntryPath = path.join(root, "cli.mjs");
  mkdirSync(primary, { recursive: true });
  mkdirSync(secondary, { recursive: true });
  const storeEntry = new URL(
    "../../harness/src/session/session.ts",
    import.meta.url,
  ).href;
  const hostEntry = new URL("../../tui/src/app/bridge_host.ts", import.meta.url)
    .href;
  writeFileSync(
    cliEntryPath,
    `
    import assert from "node:assert/strict";
    import { BridgeHost } from ${JSON.stringify(hostEntry)};
    import { SessionStore } from ${JSON.stringify(storeEntry)};
    const args = process.argv.slice(2);
    const connects = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--connect" && args[i + 1]) connects.push(args[++i]);
    }
    const resume = args[args.indexOf("--resume") + 1];
    assert.ok(args.includes("--docker"));
    const session = SessionStore.open(resume, { sessionsDir: ${JSON.stringify(sessionsDir)}, writer: false, repair: false, restoreTemp: false, includeDockerHistory: true });
    const host = await BridgeHost.open({
      session, modelId: "fixture", tuiAttached: false, headless: true,
      idleMs: 450, agent: { subscribe: () => () => {} },
      callbacks: { onRemotePrompt: () => {}, onStopRun: () => true,
        onIdleExit: () => { host.close(); session.close(); },
        onSlashCommand: async () => ({ output: JSON.stringify(connects) }),
      },
    });
  `,
  );
  const saved = SessionStore.create({
    sessionsDir,
    connectedDirs: [primary],
    modelId: "fixture",
    permission: "read-write",
  });
  saved.appendItems([{ role: "user", content: "Multi-dir Docker session" }]);
  saved.close();
  const aliasOf = (dir: string) =>
    createHash("sha256").update(dir).digest("hex").slice(0, 24);
  const bridgeDirs = ensureBridgeDirectories(bridgeDir);
  for (const dir of [primary, secondary]) {
    rememberDockerWorkspace(bridgeDirs, dir);
  }
  const lines = readFileSync(saved.filePath, "utf8").split("\n");
  lines[0] = JSON.stringify({
    ...saved.header,
    connectedDirs: [
      `${dockerDefaults.guestWorkspaceRoot}/${aliasOf(primary)}`,
      `${dockerDefaults.guestWorkspaceRoot}/${aliasOf(secondary)}`,
    ],
    tempDir: path.posix.join(
      dockerDefaults.guestStateDir,
      ".scratch",
      `${tempDefaults.prefix}Multi1`,
    ),
  });
  writeFileSync(saved.filePath, lines.join("\n"));

  const server = new BridgeServer({
    allowedDirs: [workspace],
    bridgeDir,
    sessionsDir,
    cliEntryPath,
    port: 0,
  });
  t.after(async () => {
    await server.close();
    rmSync(saved.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  await server.start();
  const reply = await server.hub.sendCommand(saved.header.id, {
    op: "slash",
    text: "/status",
  });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.data, {
    output: JSON.stringify([primary, secondary]),
  });
  await waitForHeadlessExit(server, saved.header.id);
});

test("Bridge lists and opens saved Docker conversations after their host disconnects", async (t) => {
  const workspace = realpathSync(makeTempDir("axiom-bridge-docker-history-"));
  // Give the host and guest distinct scratch roots even inside a Docker session.
  const hostScratch = path.join(workspace, "scratch");
  mkdirSync(hostScratch);
  const previousScratch = process.env.AXIOM_TEMP_PARENT_DIR;
  process.env.AXIOM_TEMP_PARENT_DIR = hostScratch;
  t.after(() => {
    if (previousScratch === undefined) delete process.env.AXIOM_TEMP_PARENT_DIR;
    else process.env.AXIOM_TEMP_PARENT_DIR = previousScratch;
  });
  const sessionsDir = path.join(workspace, "sessions");
  const server = new BridgeServer({
    bridgeDir: path.join(workspace, "bridge"),
    allowedDirs: [workspace],
    sessionsDir,
    port: 0,
  });
  t.after(async () => {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
  });

  const session = SessionStore.create({
    sessionsDir,
    connectedDirs: [workspace],
    modelId: "gpt-test",
    permission: "read-write",
  });
  t.after(() =>
    rmSync(session.header.tempDir, { recursive: true, force: true }),
  );
  const alias = createHash("sha256")
    .update(workspace)
    .digest("hex")
    .slice(0, 24);
  const guestRoot = path.posix.join(dockerDefaults.guestWorkspaceRoot, alias);
  const fileSource = `file://${guestRoot}/saved.txt#L2`;
  writeFileSync(path.join(workspace, "saved.txt"), "first\nMounted content\n");
  session.appendItems([{ role: "user", content: "Saved Docker prompt" }]);
  session.appendItems([
    {
      type: "message",
      role: "assistant",
      content: [
        {
          type: "output_text",
          text: `[Report](${fileSource}) [Relative](saved.txt:2)`,
        },
      ],
    },
  ]);
  session.close();
  const lines = readFileSync(session.filePath, "utf8").split("\n");
  lines[0] = JSON.stringify({
    ...session.header,
    connectedDirs: [guestRoot],
    tempDir: path.posix.join(
      dockerDefaults.guestStateDir,
      ".scratch",
      `${tempDefaults.prefix}Abc123`,
    ),
  });
  const journal = lines.join("\n");
  writeFileSync(session.filePath, journal);

  await server.start();
  const listed = server.hub
    .listSessions()
    .find(({ id }) => id === session.header.id);
  assert.equal(listed?.live, false);
  assert.equal(listed.runtime, "docker");
  assert.match(listed.preview, /Saved Docker session/);
  const snapshot = await server.hub.getSnapshot(session.header.id);
  assert.ok(snapshot);
  assert.equal(snapshot.ownerId, "history");
  assert.equal(snapshot.sessionId, session.header.id);
  assert.equal(snapshot.runtime, "docker");
  assert.equal(snapshot.workspace, path.basename(workspace));
  const [entry, reply] = snapshot.entries;
  assert.ok(entry?.kind === "user");
  assert.equal(entry.text, "Saved Docker prompt");
  assert.ok(reply?.kind === "agent");
  for (const source of [fileSource, "saved.txt:2"]) {
    const file = await server.hub.readEntryFile(
      session.header.id,
      reply.id,
      source,
    );
    assert.ok(file);
    assert.equal(file.buffer.toString(), "first\nMounted content\n");
  }
  assert.equal(readFileSync(session.filePath, "utf8"), journal);
  assert.throws(
    () =>
      SessionStore.open(session.filePath, {
        sessionsDir,
        repair: false,
        restoreTemp: false,
      }),
    /unsupported session format/,
  );
  assert.throws(
    () =>
      SessionStore.open(session.filePath, {
        sessionsDir,
        includeDockerHistory: true,
        writer: true,
      }),
    /requires a read-only session/,
  );
});

test(
  "Bridge discovers new live and saved conversations on the session directory stream",
  { timeout: 8000 },
  async (t) => {
    const root = makeTempDir("axiom-bridge-directory-");
    const bridgeDir = path.join(root, "bridge");
    const workspace = path.join(root, "allowed");
    const outsideWorkspace = path.join(root, "other-project");
    const sessionsDir = path.join(root, "sessions");
    mkdirSync(workspace);
    mkdirSync(outsideWorkspace);
    const server = new BridgeServer({
      bridgeDir,
      sessionsDir,
      allowedDirs: [workspace],
      port: 0,
    });
    t.after(async () => {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    });
    const { url } = await server.start();
    const endpoint = `${url}/api/sessions/events`;
    assert.equal((await fetch(endpoint)).status, 401);
    const pair = server.auth.exchangePairingCode(
      BRIDGE_PAIRING_CODE,
      "Directory browser",
      "test",
    );
    assert.ok(pair.ok);
    const response = await fetch(endpoint, {
      headers: { Cookie: pair.cookie.split(";")[0]! },
      signal: AbortSignal.timeout(7000),
    });
    assert.equal(response.status, 200);
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    let buffered = "";
    const readDirectory = async () => {
      while (true) {
        const end = buffered.indexOf("\n\n");
        if (end !== -1) {
          const frame = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          if (frame.startsWith("event: sessions\ndata: "))
            return JSON.parse(frame.slice("event: sessions\ndata: ".length))
              .sessions as ReturnType<typeof server.hub.listSessions>;
          continue;
        }
        const { done, value } = await reader.read();
        assert.equal(done, false);
        buffered += value;
      }
    };
    let host: BridgeHost | undefined;
    try {
      assert.deepEqual(await readDirectory(), []);
      const id = "live_other_project";
      host = await BridgeHost.open({
        bridgeDir,
        session: makeFakeSession(id, outsideWorkspace),
        agent: makeFakeAgent(),
        modelId: "test",
        tuiAttached: true,
        headless: false,
        callbacks: { onRemotePrompt: () => {}, onStopRun: () => true },
      });
      let directory = await readDirectory();
      while (!directory.some((s) => s.id === id && s.live))
        directory = await readDirectory();

      const create = (dir: string) =>
        SessionStore.create({
          sessionsDir,
          connectedDirs: [dir],
          modelId: "test",
          permission: "read-write",
        });
      const privateJournal = create(outsideWorkspace);
      const saved = create(workspace);
      try {
        saved.appendItems([
          { role: "user", content: "discover this saved conversation" },
        ]);
        while (!directory.some((s) => s.id === saved.header.id))
          directory = await readDirectory();
        assert.equal(
          directory.find((s) => s.id === saved.header.id)?.live,
          false,
        );
        assert.equal(
          directory.some((s) => s.id === privateJournal.header.id),
          false,
        );
      } finally {
        saved.close();
        privateJournal.close();
      }
    } finally {
      await reader.cancel();
      host?.close();
    }
  },
);

test(
  "Bridge SSE delivers events emitted during replay in order without duplicates",
  { timeout: 5000 },
  async () => {
    const bridgeDir = makeTempDir("axiom-bridge-replay-");
    const sessionId = "sess_replay";
    const server = new BridgeServer({ bridgeDir, port: 0 });
    const host = await BridgeHost.open({
      bridgeDir,
      session: makeFakeSession(sessionId, process.cwd()),
      agent: makeFakeAgent(),
      modelId: "gpt-test",
      tuiAttached: true,
      headless: false,
      callbacks: { onRemotePrompt: () => {}, onStopRun: () => true },
    });
    try {
      const { url } = await server.start();
      const pair = server.auth.exchangePairingCode(
        BRIDGE_PAIRING_CODE,
        "Replay browser",
        "test",
      );
      assert.ok(pair.ok);
      const cookie = pair.cookie.split(";")[0]!;

      async function publish(text: string) {
        let unsubscribe = () => {};
        try {
          await new Promise<void>((resolve) => {
            unsubscribe = server.hub.subscribe(sessionId, (item) => {
              if (
                item.kind === "envelope" &&
                item.envelope.type === "entry" &&
                item.envelope.entry.kind === "user" &&
                item.envelope.entry.text === text
              )
                resolve();
            });
            host.recordUserMessage(text, "tui");
          });
        } finally {
          unsubscribe();
        }
      }

      assert.ok(await server.hub.getSnapshot(sessionId));
      await publish("already included in the snapshot");
      const snapshot = await server.hub.getSnapshot(sessionId);
      assert.ok(snapshot);
      const { ownerId, seq: afterSeq } = snapshot;
      await publish("present only in replay");

      const replayEvents = server.hub.replayEvents.bind(server.hub);
      server.hub.replayEvents = async (id, cursor) => {
        await publish("present in replay and live events");
        const replay = await replayEvents(id, cursor);
        await publish("present only in live events");
        return replay;
      };

      const response = await fetch(`${url}/api/sessions/${sessionId}/events`, {
        headers: {
          Cookie: cookie,
          "Last-Event-ID": `${ownerId}:${afterSeq}`,
        },
        signal: AbortSignal.timeout(4000),
      });
      assert.equal(response.status, 200);
      assert.ok(response.body);
      const reader = response.body
        .pipeThrough(new TextDecoderStream())
        .getReader();
      let received = "";
      try {
        while (!received.includes("event: sessions\n")) {
          const { value, done } = await reader.read();
          assert.equal(done, false);
          received += value;
        }
      } finally {
        await reader.cancel();
      }
      const envelopes = [
        ...received.matchAll(/event: sync\ndata: (.+)\n/g),
      ].map((match) => JSON.parse(match[1]!) as SyncEnvelope);
      assert.deepEqual(
        envelopes.map((env) => env.seq),
        [afterSeq + 1, afterSeq + 2, afterSeq + 3],
      );
      assert.deepEqual(
        envelopes.map(
          (env) =>
            env.type === "entry" && env.entry.kind === "user" && env.entry.text,
        ),
        [
          "present only in replay",
          "present in replay and live events",
          "present only in live events",
        ],
      );
    } finally {
      host.close();
      await server.close();
      rmSync(bridgeDir, { recursive: true, force: true });
    }
  },
);

test("BridgeHost reports withdraw 200/404 and deliver_now 200/409/501 accurately", () => {
  const agent = {
    subscribe: () => () => {},
  } as unknown as Agent;
  type RequestHandler = Parameters<
    Parameters<typeof BridgeHost.openOverTransport>[1]["onRequest"]
  >[0];
  type SentMessage = Parameters<
    Parameters<typeof BridgeHost.openOverTransport>[1]["send"]
  >[0];
  let onReq: RequestHandler | undefined;
  const replies: Array<Extract<SentMessage, { type: "reply" }>> = [];
  const queuedIds = new Set(["q_1", "q_2"]);
  let deliverResponse: { delivered: boolean; reason?: string } = {
    delivered: true,
  };

  const host = BridgeHost.openOverTransport(
    {
      session: makeFakeSession("sess_mailbox_ops", process.cwd()),
      agent,
      modelId: "gpt-test",
      tuiAttached: false,
      headless: true,
      callbacks: {
        onRemotePrompt: () => {},
        onStopRun: () => true,
        onWithdrawQueued: (msgId) => queuedIds.delete(msgId),
        onDeliverQueuedNow: () => deliverResponse,
      },
    },
    {
      register: () => {},
      send: (msg) => {
        if (msg.type === "reply") replies.push(msg);
      },
      onRequest: (handler) => {
        onReq = handler;
        return () => {
          onReq = undefined;
        };
      },
    },
  );

  try {
    assert.ok(onReq);
    onReq("c1", {
      type: "command",
      id: "r1",
      sessionId: "sess_mailbox_ops",
      command: { op: "withdraw", msgId: "q_1" },
    });
    assert.deepEqual(replies.at(-1), {
      type: "reply",
      id: "r1",
      ok: true,
      status: 200,
      error: undefined,
    });

    // Withdrawing an already-removed or missing message returns 404.
    onReq("c1", {
      type: "command",
      id: "r2",
      sessionId: "sess_mailbox_ops",
      command: { op: "withdraw", msgId: "q_1" },
    });
    assert.equal(replies.at(-1)?.ok, false);
    assert.equal(replies.at(-1)?.status, 404);
    assert.equal(replies.at(-1)?.error, "Queued message not found.");

    // deliver_now returns 200 when accepted.
    onReq("c1", {
      type: "command",
      id: "r3",
      sessionId: "sess_mailbox_ops",
      command: { op: "deliver_now" },
    });
    assert.equal(replies.at(-1)?.ok, true);
    assert.equal(replies.at(-1)?.status, 200);
    assert.deepEqual(replies.at(-1)?.data, { delivered: true });

    // deliver_now returns 409 with the refusal reason when the host declines.
    deliverResponse = {
      delivered: false,
      reason: "Queued messages will send after the current run.",
    };
    onReq("c1", {
      type: "command",
      id: "r4",
      sessionId: "sess_mailbox_ops",
      command: { op: "deliver_now" },
    });
    assert.equal(replies.at(-1)?.ok, false);
    assert.equal(replies.at(-1)?.status, 409);
    assert.equal(
      replies.at(-1)?.error,
      "Queued messages will send after the current run.",
    );
  } finally {
    host.close();
  }

  // Host without onDeliverQueuedNow returns 501.
  let onReqNoDeliver: RequestHandler | undefined;
  const repliesNoDeliver: Array<Extract<SentMessage, { type: "reply" }>> = [];
  const hostNoDeliver = BridgeHost.openOverTransport(
    {
      session: makeFakeSession("sess_mailbox_nodeliver", process.cwd()),
      agent,
      modelId: "gpt-test",
      tuiAttached: false,
      headless: true,
      callbacks: {
        onRemotePrompt: () => {},
        onStopRun: () => true,
      },
    },
    {
      register: () => {},
      send: (msg) => {
        if (msg.type === "reply") repliesNoDeliver.push(msg);
      },
      onRequest: (handler) => {
        onReqNoDeliver = handler;
        return () => {
          onReqNoDeliver = undefined;
        };
      },
    },
  );
  try {
    assert.ok(onReqNoDeliver);
    onReqNoDeliver("c1", {
      type: "command",
      id: "r5",
      sessionId: "sess_mailbox_nodeliver",
      command: { op: "deliver_now" },
    });
    assert.equal(repliesNoDeliver.at(-1)?.ok, false);
    assert.equal(repliesNoDeliver.at(-1)?.status, 501);
  } finally {
    hostNoDeliver.close();
  }
});

test("BridgeHost publishes deduplicated live task graph updates", () => {
  const graphEvents: Array<
    Extract<SyncEnvelope, { type: "graphs" }>["graphs"]
  > = [];
  const host = BridgeHost.openOverTransport(
    {
      session: makeFakeSession("sess_live_graphs", process.cwd()),
      agent: makeFakeAgent(),
      modelId: "gpt-test",
      tuiAttached: false,
      headless: true,
      callbacks: { onRemotePrompt: () => {}, onStopRun: () => true },
    },
    {
      register: () => {},
      send: (msg) => {
        if (msg.type === "event" && msg.envelope.type === "graphs") {
          graphEvents.push(msg.envelope.graphs);
        }
      },
      onRequest: () => () => {},
    },
  );

  const { taskLabelChars } = bridgeDefaults.previews;
  const longGoal = "x".repeat(taskLabelChars + 10);
  const fullResult = "y".repeat(5_000);
  const baseTask = {
    inputs: [],
    deliverable: "Result",
    writeScope: [],
    acceptance: [],
    verification: [],
  };
  const makeGraph = (secondStatus: "running" | "completed") => ({
    id: "graph_live_1",
    callId: "call_graph_1",
    revision: secondStatus === "running" ? 1 : 2,
    definitionRevision: 1,
    promptNumber: 1,
    createdAt: "2026-12-10T00:00:00.000Z",
    status: secondStatus,
    tasks: [
      {
        ...baseTask,
        id: "t1",
        goal: longGoal,
        dependsOn: [],
        status: "completed" as const,
        result: fullResult,
      },
      {
        ...baseTask,
        id: "t2",
        goal: "Verify live sync",
        dependsOn: ["t1"],
        status: secondStatus,
        error: secondStatus === "running" ? undefined : undefined,
      },
    ],
  });

  try {
    assert.equal(host.getSnapshot().graphs, undefined);

    host.setGraphs([makeGraph("running")]);
    assert.equal(graphEvents.length, 1);
    assert.deepEqual(host.getSnapshot().graphs, [
      {
        id: "graph_live_1",
        status: "running",
        createdAt: "2026-12-10T00:00:00.000Z",
        revision: 1,
        nodes: [
          {
            id: "t1",
            label: `${"x".repeat(taskLabelChars - 1)}…`,
            goal: longGoal,
            status: "completed",
            dependsOn: [],
            deliverable: "Result",
            summary: fullResult,
          },
          {
            id: "t2",
            label: "Verify live sync",
            status: "running",
            dependsOn: ["t1"],
            deliverable: "Result",
          },
        ],
      },
    ]);
    assert.deepEqual(graphEvents[0], host.getSnapshot().graphs);

    // Identical graph state must not emit a duplicate sync event.
    host.setGraphs([makeGraph("running")]);
    assert.equal(graphEvents.length, 1);

    // Status change emits an updated graphs event.
    host.setGraphs([makeGraph("completed")]);
    assert.equal(graphEvents.length, 2);
    assert.equal(host.getSnapshot().graphs?.[0]?.status, "completed");
    assert.equal(host.getSnapshot().graphs?.[0]?.nodes[1]?.status, "completed");

    // Clearing graphs removes snapshot.graphs and emits an empty list.
    host.setGraphs([]);
    assert.equal(graphEvents.length, 3);
    assert.deepEqual(graphEvents[2], []);
    assert.equal(host.getSnapshot().graphs, undefined);
  } finally {
    host.close();
  }
});

test("BridgeHost stamps only questions asked after startup and forwards live task info", () => {
  const graphEvents: Array<
    Extract<SyncEnvelope, { type: "graphs" }>["graphs"]
  > = [];
  const host = BridgeHost.openOverTransport(
    {
      session: makeFakeSession("sess_graph_asked_at", process.cwd()),
      agent: makeFakeAgent(),
      modelId: "gpt-test",
      tuiAttached: false,
      headless: true,
      callbacks: { onRemotePrompt: () => {}, onStopRun: () => true },
    },
    {
      register: () => {},
      send: (msg) => {
        if (msg.type === "event" && msg.envelope.type === "graphs") {
          graphEvents.push(msg.envelope.graphs);
        }
      },
      onRequest: () => () => {},
    },
  );
  const runningTask = (id: string, blockerId?: string) => ({
    id,
    goal: `Work ${id}`,
    dependsOn: [],
    inputs: [],
    deliverable: "Result",
    writeScope: [],
    acceptance: [],
    verification: [],
    status: "running" as const,
    startedAt: "2026-12-16T10:00:00.000Z",
    ...(blockerId
      ? { blocker: { id: blockerId, question: `Question for ${id}?` } }
      : {}),
  });
  const graph = (blockers: { a?: string; b?: string }) => ({
    id: "graph_asked_1",
    callId: "call_graph_asked",
    revision: 1,
    definitionRevision: 1,
    promptNumber: 1,
    createdAt: "2026-12-16T09:59:00.000Z",
    status: "running" as const,
    tasks: [runningTask("a", blockers.a), runningTask("b", blockers.b)],
  });
  const blockers = () =>
    host
      .getSnapshot()
      .graphs![0]!.nodes.map((node) => node.blocker && { ...node.blocker });

  try {
    // Questions that are open when the host starts have no known ask time.
    host.setGraphs([graph({ a: "0123456789abcdef" })]);
    assert.equal(graphEvents.length, 1);
    assert.deepEqual(blockers(), [
      {
        id: "0123456789abcdef",
        question: "Question for a?",
        status: "needs_reply",
      },
      undefined,
    ]);

    const before = Date.now();
    host.setGraphs([graph({ a: "0123456789abcdef", b: "fedcba9876543210" })]);
    assert.equal(graphEvents.length, 2);
    const [first, second] = blockers();
    assert.equal(first?.askedAt, undefined);
    assert.match(second!.askedAt!, /^\d{4}-\d{2}-\d{2}T.*Z$/);
    assert.ok(Date.parse(second!.askedAt!) >= before - 1);

    // The ask time stays fixed, so identical state still deduplicates.
    host.setGraphs([graph({ a: "0123456789abcdef", b: "fedcba9876543210" })]);
    assert.equal(graphEvents.length, 2);
    assert.equal(blockers()[1]?.askedAt, second!.askedAt);

    // Live data changes the output and is forwarded with the slot limit.
    const live = {
      slots: 3,
      task: (graphId: string, taskId: string) =>
        graphId === "graph_asked_1" && taskId === "b"
          ? {
              activity: [
                {
                  at: Date.parse("2026-12-16T10:00:05.000Z"),
                  kind: "exec" as const,
                  text: "Run tests",
                },
              ],
              toolCalls: 4,
              model: "child-model",
              modelRequests: 2,
            }
          : undefined,
    };
    host.setGraphs(
      [graph({ a: "0123456789abcdef", b: "fedcba9876543210" })],
      live,
    );
    assert.equal(graphEvents.length, 3);
    const snapshot = host.getSnapshot().graphs![0]!;
    assert.equal(snapshot.slots, 3);
    assert.equal(snapshot.nodes[0]!.activity, undefined);
    assert.equal(snapshot.nodes[0]!.startedAt, "2026-12-16T10:00:00.000Z");
    assert.deepEqual(snapshot.nodes[1]!.activity, [
      { at: "2026-12-16T10:00:05.000Z", kind: "exec", text: "Run tests" },
    ]);
    assert.equal(snapshot.nodes[1]!.toolCalls, 4);
    assert.equal(snapshot.nodes[1]!.modelRequests, 2);
    assert.equal(snapshot.nodes[1]!.model, "child-model");
    host.setGraphs(
      [graph({ a: "0123456789abcdef", b: "fedcba9876543210" })],
      live,
    );
    assert.equal(graphEvents.length, 3);
  } finally {
    host.close();
  }
});

test("Bridge hides hosts until startup handshake completes and awaits pending bootstrap", async (t) => {
  const root = realpathSync(makeTempDir("axiom-bridge-pending-host-"));
  const workspace = path.join(root, "workspace");
  const bridgeDir = path.join(root, "b");
  const sessionsDir = path.join(root, "sessions");
  const sessionId = "sess_pending_bootstrap";
  mkdirSync(workspace, { recursive: true });

  const server = new BridgeServer({
    bridgeDir,
    sessionsDir,
    allowedDirs: [workspace],
    port: 0,
  });
  let registration: DockerBridgeRegisterPayload | undefined;
  let receiveRequest:
    ((clientId: string, req: BridgeIpcRequest) => void) | undefined;
  let proxy: DockerBridgeProxy | undefined;
  let host: BridgeHost | undefined;

  t.after(async () => {
    host?.close();
    proxy?.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  await server.start();

  host = BridgeHost.openOverTransport(
    {
      session: makeFakeSession(sessionId, workspace),
      agent: makeFakeAgent(),
      modelId: "gpt-test",
      tuiAttached: true,
      headless: false,
      callbacks: { onRemotePrompt: () => {}, onStopRun: () => true },
    },
    {
      register(payload) {
        registration = payload;
      },
      send(message, clientId) {
        proxy?.deliverFromGuest(message, clientId);
      },
      onRequest(handler) {
        receiveRequest = handler;
        return () => {
          receiveRequest = undefined;
        };
      },
    },
  );
  assert.ok(registration);

  let releaseSnapshot!: () => void;
  const snapshotGate = new Promise<void>((resolve) => {
    releaseSnapshot = resolve;
  });
  let markSnapshotArrived!: () => void;
  const snapshotArrived = new Promise<void>((resolve) => {
    markSnapshotArrived = resolve;
  });
  let snapshotReleased = false;

  proxy = await DockerBridgeProxy.open(
    registration,
    workspace,
    (clientId, req) => {
      if (req.type === "snapshot" && !snapshotReleased) {
        markSnapshotArrived();
        void snapshotGate.then(() => receiveRequest?.(clientId, req));
        return;
      }
      receiveRequest?.(clientId, req);
    },
    bridgeDir,
  );

  server.hub.scanSessions();
  await snapshotArrived;

  // Before bootstrap finishes, the host must not appear as a live half-baked session.
  assert.equal(
    server.hub.listSessions().some(({ id, live }) => id === sessionId && live),
    false,
  );

  const snapshotPromise = server.hub.getSnapshot(sessionId);
  snapshotReleased = true;
  releaseSnapshot();

  const snapshot = await snapshotPromise;
  assert.ok(snapshot);
  assert.equal(snapshot.sessionId, sessionId);
  assert.equal(snapshot.ownerId, registration.ownerId);
  assert.equal(snapshot.runtime, "docker");
  assert.equal(
    server.hub.listSessions().some(({ id, live }) => id === sessionId && live),
    true,
  );
});

test("Bridge adopts a live host registering during headless resume and recovers from SESSION_LOCKED", async (t) => {
  const root = realpathSync(makeTempDir("axiom-bridge-startup-race-"));
  useSessionScratch(t, root);
  const workspace = path.join(root, "workspace");
  const bridgeDir = path.join(root, "b");
  const sessionsDir = path.join(root, "sessions");
  const cliEntryPath = path.join(root, "cli.mjs");
  mkdirSync(workspace, { recursive: true });

  const saved = SessionStore.create({
    sessionsDir,
    connectedDirs: [workspace],
    modelId: "gpt-test",
    permission: "read-write",
  });
  const sessionId = saved.header.id;
  saved.appendItems([{ role: "user", content: "Saved before startup race" }]);
  saved.close();

  // Simulate a slow headless container that has not registered yet.
  writeFileSync(cliEntryPath, "setTimeout(() => {}, 5000);\n");

  const server = new BridgeServer({
    bridgeDir,
    sessionsDir,
    allowedDirs: [workspace],
    cliEntryPath,
    port: 0,
  });
  let host1: BridgeHost | undefined;
  let host2: BridgeHost | undefined;
  t.after(async () => {
    host1?.close();
    host2?.close();
    await server.close();
    rmSync(saved.header.tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  await server.start();

  // Part 1: A live TUI host registers while headless resume is still starting.
  const adoptReplyPromise = server.hub.sendCommand(sessionId, {
    op: "slash",
    text: "/status",
  });
  await delay(50);
  host1 = await BridgeHost.open({
    bridgeDir,
    session: makeFakeSession(sessionId, workspace),
    agent: makeFakeAgent(),
    modelId: "gpt-test",
    tuiAttached: true,
    headless: false,
    callbacks: {
      onRemotePrompt: () => {},
      onStopRun: () => true,
      onSlashCommand: async () => ({ output: "adopted-live-tui" }),
    },
  });
  server.hub.scanSessions();
  const adoptReply = await adoptReplyPromise;
  assert.equal(adoptReply.ok, true);
  assert.deepEqual(adoptReply.data, { output: "adopted-live-tui" });

  // Disconnect host1 and wait for Bridge to observe the offline state.
  host1.close();
  host1 = undefined;
  await waitForHeadlessExit(server, sessionId);

  // Part 2: Headless child hits SESSION_LOCKED because a live TUI acquired the lock first.
  writeFileSync(
    cliEntryPath,
    'setTimeout(() => { process.stderr.write("SESSION_LOCKED: Session is already open for writing\\n"); process.exit(1); }, 100);\n',
  );
  const lockRecoveryPromise = server.hub.sendCommand(sessionId, {
    op: "slash",
    text: "/status",
  });
  await delay(20);
  host2 = await BridgeHost.open({
    bridgeDir,
    session: makeFakeSession(sessionId, workspace),
    agent: makeFakeAgent(),
    modelId: "gpt-test",
    tuiAttached: true,
    headless: false,
    callbacks: {
      onRemotePrompt: () => {},
      onStopRun: () => true,
      onSlashCommand: async () => ({ output: "recovered-after-lock" }),
    },
  });
  const lockRecoveryReply = await lockRecoveryPromise;
  assert.equal(lockRecoveryReply.ok, true);
  assert.deepEqual(lockRecoveryReply.data, { output: "recovered-after-lock" });
});

test("BridgeHost tracks TUI hot-attach/detach, pauses idle timer while attached, and replays pending approvals", async (t) => {
  const root = realpathSync(makeTempDir("axiom-bridge-hot-attach-"));
  const workspace = path.join(root, "workspace");
  const bridgeDir = path.join(root, "b");
  const sessionId = "sess_hot_attach";
  mkdirSync(workspace, { recursive: true });

  const server = new BridgeServer({
    bridgeDir,
    allowedDirs: [workspace],
    port: 0,
  });
  let idleExitCount = 0;
  const host = await BridgeHost.open({
    bridgeDir,
    session: makeFakeSession(sessionId, workspace),
    agent: makeFakeAgent(),
    modelId: "gpt-test",
    tuiAttached: false,
    headless: true,
    idleMs: 180,
    callbacks: {
      onRemotePrompt: () => {},
      onStopRun: () => true,
      onIdleExit: () => {
        idleExitCount++;
      },
    },
  });
  t.after(async () => {
    host.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  await server.start();
  server.hub.scanSessions();

  const waitForTuiState = async (expected: boolean) => {
    for (let i = 0; i < 60; i++) {
      const found = server.hub
        .listSessions()
        .find((s) => s.id === sessionId && s.live);
      if (found && found.tuiAttached === expected) return found;
      await delay(15);
    }
    assert.fail(`Expected tuiAttached=${expected} in BridgeHub`);
  };

  assert.equal((await waitForTuiState(false)).tuiAttached, false);

  const attachSocketPath = path.join(
    bridgeDir,
    "sockets",
    `${host.ownerId}.attach.sock`,
  );
  host.setAttachSocketPath(attachSocketPath);
  const recordPath = path.join(bridgeDir, "sessions", `${host.ownerId}.json`);
  const recordAfterPath = JSON.parse(readFileSync(recordPath, "utf8")) as {
    attachSocketPath?: string;
    tuiAttached: boolean;
  };
  assert.equal(recordAfterPath.attachSocketPath, attachSocketPath);
  assert.equal(recordAfterPath.tuiAttached, false);

  // Attach TUI: idle timer should pause while attached.
  const envelopes: SyncEnvelope[] = [];
  const unsubscribe = server.hub.subscribe(sessionId, (item) => {
    if (item.kind === "envelope") envelopes.push(item.envelope);
  });
  t.after(() => unsubscribe());

  host.setTuiAttached(true);
  assert.equal(host.isTuiAttached(), true);
  assert.equal((await waitForTuiState(true)).tuiAttached, true);
  const recordAttached = JSON.parse(readFileSync(recordPath, "utf8")) as {
    tuiAttached: boolean;
  };
  assert.equal(recordAttached.tuiAttached, true);

  // Wait longer than idleMs while attached -> must NOT fire onIdleExit.
  await delay(260);
  assert.equal(idleExitCount, 0);

  // Start a pending approval while TUI #1 is attached.
  let firstDialogAborted = false;
  let secondDialogCallIds: string[] = [];
  host.setLocalInteractionHandlers({
    requestApproval: (_req, signal) =>
      new Promise<boolean>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            firstDialogAborted = true;
            resolve(false);
          },
          { once: true },
        );
      }),
    requestUserInput: async () => ({ status: "cancelled", reason: "test" }),
  });

  const runController = new AbortController();
  const approvalPromise = host.arbitrateApproval(
    {
      kind: "host_command",
      callId: "call_attach_replay",
      command: "echo ok",
      cwd: workspace,
      justification: "Test replay",
      timeoutMs: 5000,
    },
    runController.signal,
  );

  await delay(20);
  // Detach TUI #1: local dialog aborts, but approval stays pending!
  host.setLocalInteractionHandlers(null);
  host.setTuiAttached(false);
  assert.equal(firstDialogAborted, true);
  assert.equal((await waitForTuiState(false)).tuiAttached, false);
  assert.equal(
    host
      .getSnapshot()
      .interactions.some(
        (i) => i.callId === "call_attach_replay" && i.status === "pending",
      ),
    true,
  );

  // Re-attach TUI #2: pending approval is replayed to the new TUI handler and resolved.
  host.setTuiAttached(true);
  host.setLocalInteractionHandlers({
    requestApproval: async (req) => {
      if (req.callId) secondDialogCallIds.push(req.callId);
      return true;
    },
    requestUserInput: async () => ({ status: "cancelled", reason: "test" }),
  });
  assert.equal(await approvalPromise, true);
  assert.deepEqual(secondDialogCallIds, ["call_attach_replay"]);

  // Detach again: idle timer resumes and fires onIdleExit.
  host.setLocalInteractionHandlers(null);
  host.setTuiAttached(false);
  await waitForTuiState(false);
  for (let i = 0; i < 40 && idleExitCount === 0; i++) {
    await delay(25);
  }
  assert.equal(idleExitCount, 1);

  assert.deepEqual(
    envelopes
      .filter((e) => e.type === "tui_attached")
      .map((e) => (e.type === "tui_attached" ? e.tuiAttached : null)),
    [true, false, true, false],
  );
});

test("startupDiagnostic surfaces known Docker and CLI startup errors while redacting unknown stderr", () => {
  assert.equal(
    startupDiagnostic("Error: Missing API key."),
    "Missing API key.",
  );
  assert.equal(
    startupDiagnostic("SESSION_LOCKED: /tmp/secret.jsonl"),
    "The session is already open for writing.",
  );
  assert.equal(
    startupDiagnostic("Start Docker mode from a non-root host user."),
    "Docker mode requires a non-root account.",
  );
  assert.equal(
    startupDiagnostic("Error: spawn docker ENOENT"),
    "Docker CLI was not found in PATH.",
  );
  assert.equal(
    startupDiagnostic(
      "Docker live mounts require a local Unix-socket Docker context.",
    ),
    "Docker live mounts require a local Unix-socket Docker context.",
  );
  assert.equal(
    startupDiagnostic("The Docker context must point to a Unix socket."),
    "The Docker context must point to a Unix socket.",
  );
  assert.equal(
    startupDiagnostic(
      "Cannot connect to the Docker daemon at unix:///Users/me/.docker/run/docker.sock. Is the docker daemon running?\nDocker image axiom-cli:latest is unavailable.",
    ),
    "Could not connect to the Docker daemon. Make sure Docker is running.",
  );
  assert.equal(
    startupDiagnostic(
      "Error: ENOENT: no such file or directory, stat '/Users/me/.colima/default/docker.sock'",
    ),
    "Could not connect to the Docker daemon. Make sure Docker is running.",
  );
  assert.equal(
    startupDiagnostic(
      "Error: The Docker image uses an older terminal protocol. Rebuild with `npm run docker:build`.",
    ),
    "The Docker image uses an older terminal protocol. Run npm run docker:build.",
  );
  assert.equal(
    startupDiagnostic("The Docker image predates Git hook protection."),
    "The Docker image predates Git hook protection. Run npm run docker:build.",
  );
  assert.equal(
    startupDiagnostic("The Docker image uses an older session lock."),
    "The Docker image uses an older session lock. Run npm run docker:build.",
  );
  assert.equal(
    startupDiagnostic("The Docker image does not support passwordless sudo."),
    "The Docker image does not support passwordless sudo. Run npm run docker:build.",
  );
  assert.equal(
    startupDiagnostic("The Docker image does not support port forwarding."),
    "The Docker image does not support port forwarding. Run npm run docker:build.",
  );
  assert.equal(
    startupDiagnostic("Error: Docker image axiom-cli:latest is unavailable."),
    "The Axiom Docker image is unavailable. Run npm run docker:build.",
  );
  assert.equal(
    startupDiagnostic("The Axiom Docker container is not running."),
    "The Axiom Docker container failed to start.",
  );
  assert.equal(
    startupDiagnostic(
      "The Docker launcher gateway differs from the saved session.",
    ),
    "The Docker launcher gateway differs from the saved session.",
  );
  assert.equal(
    startupDiagnostic(
      "The directory overlaps Docker control or Axiom session storage.",
    ),
    "The directory overlaps Docker control or Axiom session storage.",
  );
  assert.equal(
    startupDiagnostic("The directory overlaps host schedule storage."),
    "The directory overlaps host schedule storage.",
  );
  assert.equal(
    startupDiagnostic("Bearer sk-secret-token /Users/me/private/key.pem"),
    "",
  );
});

test("Bridge serves built React WebUI dist assets with strict CSP and blocks Vite metadata", async (t) => {
  const dir = makeTempDir("axiom-bridge-dist-");
  const server = new BridgeServer({ bridgeDir: dir, port: 0 });
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { url } = await server.start();

  const indexRes = await fetch(`${url}/`);
  assert.equal(indexRes.status, 200);
  assert.equal(
    indexRes.headers.get("content-type"),
    "text/html; charset=utf-8",
  );
  assert.equal(indexRes.headers.get("cache-control"), "no-store");
  const spaCsp = indexRes.headers.get("content-security-policy") ?? "";
  assert.match(spaCsp, /script-src 'self'/);
  assert.doesNotMatch(spaCsp, /unsafe-inline|unsafe-eval|wasm-unsafe-eval/);
  const html = await indexRes.text();
  assert.match(html, /<div id="root"><\/div>/);
  assert.match(html, /<script src="\/theme_init\.js"><\/script>/);
  const mainAssetMatch =
    /<script type="module"[^>]+src="(\/assets\/[^"]+\.js)"/.exec(html);
  assert.ok(mainAssetMatch, "expected Vite hashed module script in index.html");

  const mainAssetRes = await fetch(`${url}${mainAssetMatch[1]}`);
  assert.equal(mainAssetRes.status, 200);
  assert.equal(
    mainAssetRes.headers.get("content-type"),
    "application/javascript; charset=utf-8",
  );
  assert.match(mainAssetRes.headers.get("cache-control") ?? "", /immutable/);

  const workerRes = await fetch(`${url}/tool_formatter_worker.js`);
  assert.equal(workerRes.status, 200);
  assert.equal(
    workerRes.headers.get("content-security-policy"),
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'",
  );
  const workerJs = await workerRes.text();
  assert.doesNotMatch(workerJs, /preload-helper|\bdocument\b/);

  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest"/);
  const manifestRes = await fetch(`${url}/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200);
  assert.equal(
    manifestRes.headers.get("content-type"),
    "application/manifest+json; charset=utf-8",
  );
  assert.equal(manifestRes.headers.get("cache-control"), "no-store");
  const manifestJson = (await manifestRes.json()) as {
    name?: string;
    display?: string;
  };
  assert.equal(manifestJson.name, "Axiom Bridge");
  assert.equal(manifestJson.display, "standalone");

  const swRes = await fetch(`${url}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.equal(
    swRes.headers.get("content-type"),
    "application/javascript; charset=utf-8",
  );
  assert.equal(swRes.headers.get("cache-control"), "no-store");
  const swJs = await swRes.text();
  assert.match(swJs, /\/assets\//);

  for (const blocked of [
    "/.vite/manifest.json",
    "/../package.json",
    "/vendor/marked.js",
  ]) {
    assert.equal((await fetch(`${url}${blocked}`)).status, 404, blocked);
  }
});
