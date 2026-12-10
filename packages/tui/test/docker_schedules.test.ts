import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import type { ScheduleOperation, ScheduleSpec } from "@axiom/harness/schedules";
import { dockerDefaults, sessionDefaults } from "@axiom/settings";
import type { Terminal } from "@earendil-works/pi-tui";
import {
  encodeBridgeFrame,
  ensureBridgeDirectories,
} from "../../bridge/src/protocol.ts";
import { ScheduleHost } from "../src/app/schedule_host.ts";
import { validateDockerScheduleScope } from "../src/docker/docker_launcher.ts";
import {
  connectDockerAttachHost,
  connectDockerPipe,
  connectDockerTerminal,
  DockerGuestTerminal,
  FrameChannel,
  hostChannel,
  type ToHost,
} from "../src/docker/docker_terminal.ts";
import { createDockerHostServices } from "../src/docker/docker_terminal_protocol.ts";
import { ImageDraft } from "../src/terminal/image_input.ts";
import {
  type ApprovalRequest,
  InteractiveTerminal,
} from "../src/terminal/interactive_input.ts";

const first = "20261209_100000_000001";
const second = "20261209_100000_000002";
const spec: ScheduleSpec = {
  prompt: "Summarize the release notes",
  trigger: { kind: "interval", everyMs: 60_000 },
};
const model = { handle: async () => {}, close: () => {} };
const terminal: Terminal = {
  columns: 80,
  rows: 24,
  kittyProtocolActive: false,
  start() {},
  stop() {},
  async drainInput() {},
  write() {},
  moveBy() {},
  hideCursor() {},
  showCursor() {},
  clearLine() {},
  clearFromCursor() {},
  clearScreen() {},
  setTitle() {},
  setProgress() {},
  setProgramStatus() {},
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function scope(sessionId: string): ScheduleOperation {
  return {
    kind: "scope",
    filePath: `${dockerDefaults.guestStateDir}/${sessionId}.jsonl`,
  };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-docker-schedules-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = path.join(root, "sessions");
  mkdirSync(storage);
  for (const id of [first, second]) {
    const header = {
      type: "session_header",
      version: sessionDefaults.version,
      id,
    };
    writeFileSync(
      path.join(storage, `${id}.jsonl`),
      `${JSON.stringify(header)}\n`,
    );
  }
  return { storage, directory: path.join(root, "host-schedules") };
}

test("Docker schedule scope verifies the first record of a regular transcript in session storage", (t) => {
  const { storage } = fixture(t);
  const guest = dockerDefaults.guestStateDir;
  const transcript = path.join(storage, `${first}.jsonl`);
  const header = readFileSync(transcript, "utf8");
  writeFileSync(transcript, `${header}a damaged trailing record`);
  validateDockerScheduleScope(storage, first, `${guest}/${first}.jsonl`);
  assert.throws(
    () =>
      validateDockerScheduleScope(storage, second, `${guest}/${first}.jsonl`),
    /match a Docker session transcript/,
  );
  assert.throws(
    () => validateDockerScheduleScope(storage, first, transcript),
    /match a Docker session transcript/,
  );
  assert.throws(
    () =>
      validateDockerScheduleScope(
        storage,
        first,
        `${guest}/.scratch/../${first}.jsonl`,
      ),
    /match a Docker session transcript/,
  );
  symlinkSync(transcript, path.join(storage, "linked.jsonl"));
  assert.throws(
    () => validateDockerScheduleScope(storage, first, `${guest}/linked.jsonl`),
    /match a Docker session transcript/,
  );
  linkSync(transcript, path.join(storage, "hard-linked.jsonl"));
  assert.throws(
    () =>
      validateDockerScheduleScope(storage, first, `${guest}/hard-linked.jsonl`),
    /match a Docker session transcript/,
  );
  writeFileSync(path.join(storage, "later-header.jsonl"), `{}\n${header}`);
  assert.throws(
    () =>
      validateDockerScheduleScope(
        storage,
        first,
        `${guest}/later-header.jsonl`,
      ),
    /match a Docker session transcript/,
  );
});

test("host approval requires a fresh preview if the reviewed occurrence passes", async (t) => {
  const { directory } = fixture(t);
  const now = Date.parse("2026-12-09T10:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const host = new ScheduleHost({ directory, onDue: () => {} });
  t.after(() => host.close());
  host.request(first, scope(first));
  const nextAt = "2026-12-09T10:01:00.000Z";
  const choices = deferred<boolean>();
  const proposals = [
    host.propose(
      first,
      { ...spec, trigger: { kind: "once", at: nextAt } },
      "once",
      async (review) => {
        assert.equal(review.nextAt, nextAt);
        return choices.promise;
      },
    ),
    host.propose(
      first,
      {
        ...spec,
        trigger: {
          kind: "calendar",
          time: "10:01",
          timeZone: "UTC",
          on: { kind: "daily" },
        },
      },
      "calendar",
      async (review) => {
        assert.equal(review.nextAt, nextAt);
        return choices.promise;
      },
    ),
  ];
  t.mock.timers.setTime(now + 120_000);
  choices.resolve(true);
  for (const result of await Promise.all(proposals)) {
    assert.equal(result.status, "unavailable");
    assert.match(result.reason, /propose the schedule again/i);
  }
  assert.deepEqual(host.request(first, { kind: "list" }), { schedules: [] });
});

for (const detached of [false, true]) {
  test(`Docker bypass approves schedules with ${detached ? "no attached UI" : "an interactive terminal"} and preserves scope checks`, async (t) => {
    const { directory, storage } = fixture(t);
    const toHost = new PassThrough();
    const toGuest = new PassThrough();
    const errors = new PassThrough();
    const guest = new DockerGuestTerminal(toGuest, toHost);
    if (detached) guest.setHeadlessUiMode(true);
    guest.setPermission("bypass-permissions");
    const approve = t.mock.method(
      InteractiveTerminal.prototype,
      "requestApproval",
      async () => false,
    );
    const workspace = {
      directory: storage,
      permission: "bypass-permissions",
    } as const;
    const host = (onDue: (id: string) => void) =>
      new ScheduleHost({
        directory,
        onDue,
        validateScope: (id, file) =>
          validateDockerScheduleScope(storage, id, file),
      });
    const args = [
      toHost,
      errors,
      toGuest,
      "workspace",
      async (line: string) => line,
      model,
      undefined,
    ] as const;
    const dispose = detached
      ? connectDockerAttachHost(...args, workspace, undefined, undefined, host)
      : connectDockerTerminal(
          ...args,
          terminal,
          workspace,
          undefined,
          undefined,
          host,
        );
    t.after(() => {
      guest.close();
      dispose();
      toHost.end();
      toGuest.end();
      errors.end();
    });
    await guest.schedules.request(first, scope(first));
    assert.equal(
      (await guest.schedules.propose(second, spec, "other")).status,
      "unavailable",
    );
    assert.equal(
      (await guest.schedules.propose(first, { ...spec, prompt: "" }, "invalid"))
        .status,
      "unavailable",
    );
    const proposal = await guest.schedules.propose(first, spec, "call-1");
    assert.equal(proposal.status, "created");
    assert.deepEqual(
      await guest.schedules.propose(first, spec, "call-1"),
      proposal,
    );
    const saved = await guest.schedules.request(first, { kind: "list" });
    assert.equal(saved.schedules?.length, 1);
    assert.equal(
      await guest.requestApproval({
        kind: "connect_directory",
        permission: "read-write",
        directory: storage,
        justification: "Verify host authorization",
      }),
      true,
    );
    assert.equal(approve.mock.callCount(), 0);
    if (detached) assert.equal(await guest.confirmRetry(), false);
  });
}

test("Docker host requires a fresh user /permission command to enable bypass above read-write", async (t) => {
  const toHost = new PassThrough();
  const toGuest = new PassThrough();
  const errors = new PassThrough();
  const guest = new DockerGuestTerminal(toGuest, toHost);
  const approve = t.mock.method(
    InteractiveTerminal.prototype,
    "requestApproval",
    async () => false,
  );
  const dispose = connectDockerTerminal(
    toHost,
    errors,
    toGuest,
    "workspace",
    async (line) => line,
    model,
    undefined,
    terminal,
    { directory: process.cwd(), permission: "read-write" },
  );
  t.after(() => {
    guest.close();
    dispose();
    toHost.end();
    toGuest.end();
    errors.end();
  });
  const ask = () =>
    guest.requestApproval({
      kind: "connect_directory",
      permission: "bypass-permissions",
      directory: process.cwd(),
      justification: "Validate host permission",
    });
  // Neither the report nor the tool request can grant permission.
  guest.setPermission("bypass-permissions");
  assert.equal(await ask(), false);
  assert.equal(approve.mock.callCount(), 1);
  guest.setPermission("read-write");
  const inputs = [
    "//permission bypass-permissions",
    "/permission",
    "/permission bypass-permissions",
  ];
  t.mock.method(InteractiveTerminal.prototype, "read", async () =>
    inputs.shift()!,
  );
  t.mock.method(
    InteractiveTerminal.prototype,
    "selectOption",
    async () => null,
  );
  const read = () => guest.read(new ImageDraft(), "", false);
  await read();
  await assert.rejects(guest.checkBypassCommand(), /could not verify/);
  await read();
  assert.equal(
    await guest.selectOption(
      "permission",
      ["read-write", "bypass-permissions"],
      "read-write",
    ),
    null,
  );
  await assert.rejects(guest.checkBypassCommand(), /could not verify/);
  await read();
  await assert.rejects(guest.checkBypassCommand("unknown"), /could not verify/);
  await guest.checkBypassCommand();
  assert.equal(
    await ask(),
    false,
    "the session has not committed the change yet",
  );
  guest.setPermission("bypass-permissions");
  assert.equal(await ask(), true);
  guest.setPermission("read-write");
  await assert.rejects(guest.checkBypassCommand(), /could not verify/);
  guest.setPermission("bypass-permissions");
  assert.equal(await ask(), false);
  assert.equal(approve.mock.callCount(), 3);
});

test("Docker host clears verified bypass on cancel and drops bridge commands on client disconnect", async (t) => {
  // 1. TUI path: releasing a verified bypass check prevents stale verified state.
  {
    const toHost = new PassThrough();
    const toGuest = new PassThrough();
    const errors = new PassThrough();
    const guest = new DockerGuestTerminal(toGuest, toHost);
    const approve = t.mock.method(
      InteractiveTerminal.prototype,
      "requestApproval",
      async () => false,
    );
    const dispose = connectDockerTerminal(
      toHost,
      errors,
      toGuest,
      "workspace",
      async (line) => line,
      model,
      undefined,
      terminal,
      { directory: process.cwd(), permission: "read-write" },
    );
    t.after(() => {
      guest.close();
      dispose();
      toHost.end();
      toGuest.end();
      errors.end();
    });
    t.mock.method(
      InteractiveTerminal.prototype,
      "read",
      async () => "/permission bypass-permissions",
    );
    await guest.read(new ImageDraft(), "", false);
    const release = await guest.checkBypassCommand();
    release();
    guest.setPermission("bypass-permissions");
    assert.equal(
      await guest.requestApproval({
        kind: "connect_directory",
        permission: "bypass-permissions",
        directory: process.cwd(),
        justification: "Verify cancelled bypass check",
      }),
      false,
    );
    assert.equal(approve.mock.callCount(), 1);
  }

  // 2. Bridge path: disconnecting before reply drops pending and verified commands.
  {
    const bridgeDir = mkdtempSync(path.join(os.tmpdir(), "axiom-bridge-drop-"));
    t.after(() => rmSync(bridgeDir, { recursive: true, force: true }));
    const toHost = new PassThrough();
    const toGuest = new PassThrough();
    const channel = hostChannel(toGuest);
    const guest = new DockerGuestTerminal(toGuest, toHost);
    let unhandledApproval = false;
    const services = createDockerHostServices(
      toGuest,
      channel,
      model,
      { directory: process.cwd(), permission: "read-write" },
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      bridgeDir,
    );
    const rl = readline.createInterface({ input: toHost, terminal: false });
    rl.on("line", (line) => {
      const message = channel.decode<ToHost>(line);
      if (!message) return;
      if (!services.handle(message) && message.type === "editor") {
        unhandledApproval = true;
        services.answerEditor(message.id, message.request, false);
      }
    });
    t.after(() => {
      rl.close();
      services.close();
      guest.close();
      toHost.end();
      toGuest.end();
    });
    const ownerId = "owner-drop-test";
    guest.bridgeTransport.register({
      ownerId,
      sessionId: first,
      title: "Drop test",
      model: "gpt-5",
      permission: "read-write",
      tuiAttached: false,
      headless: true,
    });
    const socketPath = path.join(
      ensureBridgeDirectories(bridgeDir).socketsDir,
      `${ownerId}.sock`,
    );
    for (let i = 0; i < 100 && !existsSync(socketPath); i++)
      await new Promise((r) => setTimeout(r, 10));
    assert.ok(existsSync(socketPath));

    const sendAndWait = async (reqId: string) => {
      const seen = deferred<void>();
      const off = guest.bridgeTransport.onRequest((_cid, req) => {
        if (req.id === reqId) seen.resolve();
      });
      const sock = createConnection(socketPath);
      await once(sock, "connect");
      sock.write(
        encodeBridgeFrame({
          type: "command",
          id: reqId,
          sessionId: first,
          command: { op: "slash", text: "/permission bypass-permissions" },
        })!,
      );
      await seen.promise;
      off();
      return sock;
    };

    const client1 = await sendAndWait("req-drop-pending");
    client1.destroy();
    await once(client1, "close");
    await new Promise((r) => setTimeout(r, 50));
    await assert.rejects(
      guest.checkBypassCommand("req-drop-pending"),
      /could not verify/,
    );

    const client2 = await sendAndWait("req-drop-verified");
    await guest.checkBypassCommand("req-drop-verified");
    client2.destroy();
    await once(client2, "close");
    await new Promise((r) => setTimeout(r, 50));
    guest.setPermission("bypass-permissions");
    assert.equal(
      await guest.requestApproval({
        kind: "connect_directory",
        permission: "bypass-permissions",
        directory: process.cwd(),
        justification: "Verify disconnected bridge client",
      }),
      false,
    );
    assert.equal(unhandledApproval, true);
  }
});

test("a guest can lower the host's automatic approval and Git changes but never raise them", async (t) => {
  const toHost = new PassThrough();
  const toGuest = new PassThrough();
  const errors = new PassThrough();
  const guest = new DockerGuestTerminal(toGuest, toHost);
  const approve = t.mock.method(
    InteractiveTerminal.prototype,
    "requestApproval",
    async () => false,
  );
  const dispose = connectDockerTerminal(
    toHost,
    errors,
    toGuest,
    "workspace",
    async (line) => line,
    model,
    undefined,
    terminal,
    { directory: process.cwd(), permission: "bypass-permissions" },
  );
  t.after(() => {
    guest.close();
    dispose();
    toHost.end();
    toGuest.end();
    errors.end();
  });
  const ask = () =>
    guest.requestApproval({
      kind: "connect_directory",
      permission: "read-write",
      directory: process.cwd(),
      justification: "Check the host permission",
    });
  guest.setPermission("bypass-permissions");
  assert.equal(await ask(), true);
  assert.equal(approve.mock.callCount(), 0);
  guest.setPermission("read-write");
  assert.equal(await ask(), false);
  assert.equal(approve.mock.callCount(), 1);
  guest.setPermission("read-only");
  const change = await guest.requestGitChange({
    repository: process.cwd(),
    action: "set_config",
    key: "user.name",
    value: "Fixture",
    justification: "Check the host permission",
  });
  assert.equal(change.applied, false);
  assert.match(change.message, /permission is read-only/);
  // Returning to the launch permission restores automatic approval.
  guest.setPermission("bypass-permissions");
  assert.equal(await ask(), true);
  assert.equal(approve.mock.callCount(), 1);
});

test("Docker scheduling uses host approval, timers, and the active conversation scope", async (t) => {
  const { directory, storage } = fixture(t);
  const toHost = new PassThrough();
  const toGuest = new PassThrough();
  const errors = new PassThrough();
  const guest = new DockerGuestTerminal(toGuest, toHost);
  const schedules = guest.schedules;
  const allowed = deferred<boolean>();
  const pendingApproval = deferred<AbortSignal | undefined>();
  const approve = t.mock.method(
    InteractiveTerminal.prototype,
    "requestApproval",
    async (review: ApprovalRequest, signal?: AbortSignal) => {
      assert.equal(review.kind, "schedule");
      assert.equal(review.sessionId, first);
      if (review.prompt === "Hold this proposal") {
        pendingApproval.resolve(signal);
        return allowed.promise;
      }
      assert.equal(review.prompt, spec.prompt);
      assert.equal(review.rule, "Every 1 minute");
      assert.ok(Date.parse(review.nextAt) > Date.now());
      return true;
    },
  );
  const dispose = connectDockerTerminal(
    toHost,
    errors,
    toGuest,
    "workspace",
    async (line) => line,
    model,
    undefined,
    terminal,
    undefined,
    undefined,
    undefined,
    (onDue) =>
      new ScheduleHost({
        directory,
        onDue,
        validateScope: (id, file) =>
          validateDockerScheduleScope(storage, id, file),
      }),
  );
  t.after(() => {
    guest.close();
    dispose();
    toHost.end();
    toGuest.end();
    errors.end();
  });

  await assert.rejects(
    schedules.request(first, { kind: "list" }),
    /this conversation/,
  );
  await schedules.request(first, scope(first));
  await assert.rejects(
    schedules.request(second, scope(first)),
    /match a Docker session transcript/,
  );
  await assert.rejects(
    schedules.request(first, {
      kind: "invalid",
    } as unknown as ScheduleOperation),
    /schedule operation/i,
  );
  await assert.rejects(
    schedules.request(first, {
      kind: "finish",
      runId: "fake",
      status: "succeeded",
    }),
    /invalid/i,
  );
  assert.deepEqual(await schedules.request(first, { kind: "list" }), {
    schedules: [],
  });
  const proposed = await schedules.propose(first, spec, "call-1");
  assert.equal(proposed.status, "created");
  assert.deepEqual(await schedules.propose(first, spec, "call-1"), proposed);
  assert.equal(
    (
      await schedules.propose(
        first,
        { ...spec, prompt: "Different text" },
        "call-1",
      )
    ).status,
    "unavailable",
  );
  assert.equal(approve.mock.callCount(), 1);
  assert.equal(
    (await schedules.request(first, { kind: "pause", id: proposed.id }))
      .schedule?.state,
    "paused",
  );
  assert.equal(
    (await schedules.request(first, { kind: "resume", id: proposed.id }))
      .schedule?.state,
    "enabled",
  );

  const due = deferred<string>();
  const unsubscribe = schedules.onDue(due.resolve);
  const deadline = setTimeout(
    () => due.reject(new Error("The host timer did not wake the guest")),
    3_000,
  );
  t.after(() => clearTimeout(deadline));
  const once = await schedules.request(first, {
    kind: "add",
    spec: {
      prompt: "Check the release",
      trigger: { kind: "once", at: new Date(Date.now() + 150).toISOString() },
    },
  });
  assert.equal(await due.promise, first);
  unsubscribe();
  clearTimeout(deadline);
  const { run } = await schedules.request(first, { kind: "claim" });
  assert.ok(run);
  assert.equal(run.scheduleId, once.schedule?.id);
  assert.equal(run.prompt, "Check the release");
  assert.equal(
    (
      await schedules.request(first, {
        kind: "finish",
        runId: run.id,
        status: "succeeded",
      })
    ).schedule?.recentRuns[0]?.status,
    "succeeded",
  );

  const pending = schedules.propose(
    first,
    { ...spec, prompt: "Hold this proposal" },
    "call-2",
  );
  const approvalSignal = await pendingApproval.promise;
  await schedules.request(second, scope(second));
  assert.equal(approvalSignal?.aborted, true);
  allowed.resolve(true);
  assert.equal((await pending).status, "unavailable");
  await assert.rejects(
    schedules.request(first, { kind: "claim" }),
    /this conversation/,
  );
  assert.deepEqual(await schedules.request(second, { kind: "list" }), {
    schedules: [],
  });
  assert.doesNotMatch(
    readFileSync(path.join(directory, `${first}.json`), "utf8"),
    /Hold this proposal/,
  );
});

test("Docker guest ignores late wakeups and rejects outstanding requests when the channel closes", async () => {
  const toHost = new PassThrough();
  const toGuest = new PassThrough();
  const guest = new DockerGuestTerminal(toGuest, toHost);
  const key = randomBytes(32);
  const host = new FrameChannel("host-to-guest", key);
  const sessions: string[] = [];
  const stop = guest.schedules.onDue((sessionId) => sessions.push(sessionId));
  toGuest.write(`\x1ekey.${key.toString("base64url")}\n`);
  const reply = (id: number) =>
    toGuest.write(host.encode({ type: "schedule_reply", id, result: {} }));
  const due = (sessionId: string) =>
    toGuest.write(host.encode({ type: "schedule_due", sessionId }));
  try {
    const initial = guest.schedules.request(first, scope(first));
    reply(1);
    await initial;
    due(first);
    const switched = guest.schedules.request(second, scope(second));
    reply(2);
    due(first);
    due(second);
    await switched;
    assert.deepEqual(sessions, [first, second]);
    stop();
    due(second);
    assert.deepEqual(sessions, [first, second]);
    const outstanding = guest.schedules.request(second, { kind: "list" });
    toGuest.end();
    await assert.rejects(outstanding, /connection closed/);
  } finally {
    guest.close();
    toHost.end();
    toGuest.end();
  }
});

test("Docker pipe rejects authenticated scheduling and approval requests", async () => {
  const toHost = new PassThrough();
  const toGuest = new PassThrough();
  const guest = new DockerGuestTerminal(toGuest, toHost);
  const pipe = connectDockerPipe(toHost, toGuest, model, () => true);
  try {
    await assert.rejects(
      guest.schedules.request(first, scope(first)),
      /interactive Docker terminal/,
    );
    assert.deepEqual(await guest.schedules.propose(first, spec, "call-1"), {
      status: "unavailable",
      reason: "Scheduling requires an interactive Docker terminal.",
    });
  } finally {
    guest.close();
    pipe.close();
    toHost.end();
    toGuest.end();
  }
});
