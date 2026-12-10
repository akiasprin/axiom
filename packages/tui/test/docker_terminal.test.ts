import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from "node:timers/promises";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  dockerDefaults,
  dockerWorkspaceAlias,
  sessionDefaults,
  tempDefaults,
} from "@axiom/settings";
import {
  BRIDGE_PROTOCOL_VERSION,
  ensureBridgeDirectories,
  rememberDockerWorkspace,
  type BridgeSessionRecord,
} from "../../bridge/src/protocol.ts";
import {
  formatResumableSessionBadge,
  listResumableSessions,
  resolveColdDockerResume,
  resolveDockerHostWorkspace,
  tryAttachResume,
} from "../src/app/attach_resume.ts";
import {
  AttachError,
  AttachTerminalHost,
  connectAttachedTerminal,
} from "../src/app/tui_attach.ts";
import {
  DockerBridgeProxy,
  type DockerBridgeRegisterPayload,
} from "../src/docker/docker_bridge_proxy.ts";
import {
  connectDockerAttachHost,
  connectDockerPipe,
  connectDockerTerminal,
  DockerGuestTerminal,
  FrameChannel,
} from "../src/docker/docker_terminal.ts";
import type { WorktreeDiffView } from "../src/terminal/change_display.ts";
import { preflightRemoteResume } from "../src/docker/docker_launcher_helpers.ts";
import { WorktreeChangeViews } from "../src/terminal/change_transport.ts";
import { attachConsoleSubscriber } from "../src/terminal/console_subscriber.ts";
import { ImageDraft } from "../src/terminal/image_input.ts";
import { FakeTerminal } from "./helpers.ts";

function pair() {
  const key = randomBytes(32);
  const host = new FrameChannel("host-to-guest", key);
  const guest = new FrameChannel("guest-to-host");
  assert.equal(guest.acceptKey(`\x1ekey.${key.toString("base64url")}\n`), true);
  return { host, guest };
}

test("frames carry a key-based signature that the other side verifies in order", () => {
  const { host, guest } = pair();
  const first = guest.encode({ type: "notice", text: "one" });
  const second = guest.encode({ type: "notice", text: "two" });
  assert.deepEqual(host.decode(first.trimEnd()), {
    type: "notice",
    text: "one",
  });
  assert.deepEqual(host.decode(second.trimEnd()), {
    type: "notice",
    text: "two",
  });
  assert.equal(
    host.decode(first.trimEnd()),
    undefined,
    "a replayed frame is rejected",
  );
  assert.deepEqual(
    guest.decode(host.encode({ type: "action", action: "onEscape" }).trimEnd()),
    { type: "action", action: "onEscape" },
  );
});

test("unsigned, altered, reflected or foreign-key frames are not accepted", () => {
  const { host, guest } = pair();
  const valid = guest.encode({ type: "close" }).trimEnd();
  assert.equal(
    host.decode(`\x1e${JSON.stringify({ type: "close" })}`),
    undefined,
    "the old unsigned format",
  );
  assert.equal(
    host.decode(valid.replace('"close"', '"graphs"')),
    undefined,
    "an altered body",
  );
  assert.equal(
    guest.decode(valid),
    undefined,
    "a guest frame sent back to the guest",
  );
  const other = new FrameChannel("guest-to-host");
  other.acceptKey(`\x1ekey.${randomBytes(32).toString("base64url")}`);
  assert.equal(
    host.decode(other.encode({ type: "close" }).trimEnd()),
    undefined,
    "a frame signed with another key",
  );
  // A frame skipped in transit does not stop later frames.
  guest.encode({ type: "graphs" });
  assert.deepEqual(host.decode(guest.encode({ type: "close" }).trimEnd()), {
    type: "close",
  });
});

test("the guest takes only the first key line", () => {
  const guest = new FrameChannel("guest-to-host");
  assert.equal(guest.ready, false);
  assert.throws(() => guest.encode({ type: "close" }), /no key/);
  assert.equal(guest.acceptKey("\x1ekey.short"), false);
  assert.equal(
    guest.acceptKey(`\x1ekey.${randomBytes(32).toString("base64url")}`),
    true,
  );
  assert.equal(
    guest.acceptKey(`\x1ekey.${randomBytes(32).toString("base64url")}`),
    false,
  );
});

test("Docker pipe waits for /new completion and relays a mount reset failure", async (t) => {
  const output = new PassThrough();
  const input = new PassThrough();
  const guest = new FrameChannel("guest-to-host");
  const frames: unknown[] = [];
  input.setEncoding("utf8").on("data", (line: string) => {
    if (!guest.acceptKey(line)) frames.push(guest.decode(line.trimEnd()));
  });
  const reset = t.mock.fn(async () => {
    throw new Error("mount is busy");
  });
  const pipe = connectDockerPipe(
    output,
    input,
    { handle: async () => {}, close: () => {} },
    () => true,
    { directory: "workspace", permission: "read-write" },
    undefined,
    reset,
  );
  t.after(() => {
    pipe.close();
    output.end();
    input.end();
  });

  let complete = false;
  const switched = pipe
    .writeLine("/new", new AbortController().signal)
    .then(() => {
      complete = true;
    });
  assert.deepEqual(frames, [{ type: "input_line", line: "/new" }]);
  assert.equal(reset.mock.callCount(), 0);
  output.write(guest.encode({ type: "reset_mounts", id: 1 }));
  await nextTurn();
  assert.equal(reset.mock.callCount(), 1);
  assert.deepEqual(frames.at(-1), {
    type: "answer",
    id: 1,
    result: "mount is busy",
  });
  assert.equal(complete, false);
  output.write(guest.encode({ type: "new_session_done" }));
  await switched;
  assert.equal(complete, true);
});

for (const mode of ["pipe", "terminal"]) {
  test(`Docker ${mode} closes superseded and late Bridge proxies`, async (t) => {
    const output = new PassThrough();
    const input = new PassThrough();
    const errors = new PassThrough();
    const guest = new FrameChannel("guest-to-host");
    input
      .setEncoding("utf8")
      .on("data", (line: string) => guest.acceptKey(line));
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const first = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    const closeFirst = t.mock.fn();
    const closeSecond = t.mock.fn();
    const open = t.mock.method(
      DockerBridgeProxy,
      "open",
      async ({ sessionId }: DockerBridgeRegisterPayload) => {
        if (sessionId === "first") {
          await first;
          return { close: closeFirst };
        }
        await second;
        return { close: closeSecond };
      },
    );
    const closeModel = t.mock.fn();
    const model = { handle: async () => {}, close: closeModel };
    const close =
      mode === "pipe"
        ? connectDockerPipe(output, input, model, () => true).close
        : connectDockerTerminal(
            output,
            errors,
            input,
            "workspace",
            async (line) => line,
            model,
            undefined,
            new FakeTerminal(),
          );
    const register = (sessionId: string) =>
      output.write(
        guest.encode({
          type: "bridge_register",
          payload: {
            ownerId: "same-owner",
            sessionId,
            title: sessionId,
            model: "test",
            permission: "read-write",
            headless: mode === "pipe",
            tuiAttached: mode === "terminal",
          },
        }),
      );
    try {
      register("first");
      await nextTurn();
      assert.equal(open.mock.callCount(), 1);
      register("second");
      await nextTurn();
      assert.equal(
        open.mock.callCount(),
        1,
        "the socket is still owned by the first registration",
      );
      finishFirst();
      await nextTurn();
      assert.equal(closeFirst.mock.callCount(), 1);
      assert.equal(open.mock.callCount(), 2);

      output.write(guest.encode({ type: "close" }));
      finishSecond();
      await nextTurn();
      assert.equal(closeSecond.mock.callCount(), 1);
      close();
      assert.equal(closeModel.mock.callCount(), 1);
    } finally {
      close();
      input.end();
      output.end();
      errors.end();
    }
  });
}

test("Docker F3 shows message updates and requests the selected child transcript", async () => {
  const output = new PassThrough();
  const errors = new PassThrough();
  const input = new PassThrough();
  const guest = new FrameChannel("guest-to-host");
  const frames = createInterface({ input });
  const views: Array<{ view?: string; messageId?: string }> = [];
  frames.on("line", (line) => {
    if (guest.acceptKey(line)) return;
    const message = guest.decode<{
      type: string;
      id: number;
      request?: { kind: string; view?: string; messageId?: string };
    }>(line);
    if (message?.type !== "view" || message.request?.kind !== "task") return;
    const { view, messageId } = message.request;
    views.push({ view, messageId });
    output.write(
      guest.encode({
        type: "view",
        id: message.id,
        lines:
          view === "prompt"
            ? ["Saved task prompt"]
            : messageId === "original"
              ? ["Original attempt transcript"]
              : ["  <╴ read [ok, 4 chars]"],
      }),
    );
  });
  const terminal = new FakeTerminal();
  const dispose = connectDockerTerminal(
    output,
    errors,
    input,
    "workspace",
    async (line) => line,
    { handle: async () => {}, close: () => {} },
    undefined,
    terminal,
  );
  const showGraph = (messageStatus: "queued" | "delivered") =>
    output.write(
      guest.encode({
        type: "state",
        state: {
          header: "workspace · model · test",
          status: "",
          queuedMessageCount: 0,
          directories: [],
          graphs: [
            {
              id: "0123456789abcdef",
              callId: "call",
              revision: 1,
              definitionRevision: 1,
              promptNumber: 1,
              status: "running",
              createdAt: "",
              tasks: [
                {
                  id: "inspect",
                  goal: "Inspect the files",
                  status: "running",
                  retryId: "abcdef0123456789",
                  dependsOn: [],
                  inputs: ["Assignment context"],
                  deliverable: "A report",
                  writeScope: [],
                  acceptance: [],
                  verification: [],
                  blocker: {
                    id: "fedcba9876543210",
                    retryId: "abcdef0123456789",
                    question: "May I use the offline fixture?",
                    ...(messageStatus === "delivered"
                      ? { replyMessageId: "message" }
                      : {}),
                  },
                  messages: [
                    {
                      id: "original",
                      callId: "original-call",
                      status: "delivered",
                      preview: "Read the original fixture",
                    },
                    {
                      id: "message",
                      callId: "message-call",
                      retryId: "abcdef0123456789",
                      status: messageStatus,
                      preview: "Read the updated fixture",
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );
  const waitFor = async (expected: RegExp) => {
    for (
      let attempt = 0;
      attempt < 100 && !expected.test(stripTerminalSequences(terminal.output));
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(stripTerminalSequences(terminal.output), expected);
  };
  try {
    assert.ok(guest.ready);
    showGraph("queued");
    output.write(
      guest.encode({
        type: "editor",
        id: 1,
        request: { kind: "read", prefill: "", images: true },
      }),
    );
    await waitFor(/Message/);
    terminal.send("\x1b[13~");
    await waitFor(/Parent messages · 1 queued/);
    await waitFor(/Needs reply · May I use the offline fixture\?/);
    terminal.send("\r");
    await waitFor(/Saved task prompt/);
    await waitFor(/Queued · Read the updated fixture/);
    terminal.output = "";
    terminal.send(" ");
    await waitFor(/Parent messages · 1 queued/);
    await waitFor(/Needs reply · May I use the offline fixture\?/);
    await waitFor(/<╴ read \[ok, 4 chars\]/);
    showGraph("delivered");
    await waitFor(/Answered · May I use the offline fixture\?/);
    terminal.send("m");
    await waitFor(/Delivered · Read the updated fixture/);
    terminal.send("\x1b[B");
    await waitFor(/› Delivered · Previous attempt · Read the original fixture/);
    terminal.send("\r");
    await waitFor(/Original attempt transcript/);
    assert.deepEqual(views[0], { view: "prompt", messageId: undefined });
    assert.ok(
      views.some(
        ({ view, messageId }) =>
          view === "conversation" && messageId === undefined,
      ),
    );
    assert.ok(
      views.some(
        ({ view, messageId }) =>
          view === "conversation" && messageId === "original",
      ),
    );
  } finally {
    dispose();
    frames.close();
    input.end();
    output.end();
    errors.end();
  }
});

test("Docker F5 follows worktree availability and fetches the selected patch", async () => {
  const output = new PassThrough();
  const errors = new PassThrough();
  const input = new PassThrough();
  const guest = new FrameChannel("guest-to-host");
  const frames = createInterface({ input });
  const snapshots: number[] = [];
  const requestedFiles: Array<{ snapshot: number; index: number }> = [];
  frames.on("line", (line) => {
    if (guest.acceptKey(line)) return;
    const message = guest.decode<{
      type: string;
      id: number;
      request?: { kind: string; snapshot: number; index: number };
    }>(line);
    if (message?.type !== "view") return;
    if (message.request?.kind === "worktree_changes") {
      const snapshot = message.id + 100;
      snapshots.push(snapshot);
      output.write(
        guest.encode({
          type: "view",
          id: message.id,
          snapshot,
          lines: ["2 files"],
          files: [
            { label: "changed.ts", kind: "modified" },
            { label: "gone.ts", kind: "deleted" },
          ],
        }),
      );
    } else if (message.request?.kind === "worktree_change_file") {
      const { snapshot, index } = message.request;
      requestedFiles.push({ snapshot, index });
      output.write(
        guest.encode({
          type: "view",
          id: message.id,
          lines: [
            `\x1b[31m-old ${index}\x1b[0m`,
            `\x1b[32m+new ${index}\x1b[0m`,
          ],
        }),
      );
    }
  });
  const terminal = new FakeTerminal();
  const dispose = connectDockerTerminal(
    output,
    errors,
    input,
    "workspace",
    async (line) => line,
    { handle: async () => {}, close: () => {} },
    undefined,
    terminal,
  );
  try {
    assert.ok(guest.ready);
    const baseState = {
      header: "workspace · model · test",
      status: "",
      queuedMessageCount: 0,
      directories: [],
      graphs: [],
    };
    output.write(guest.encode({ type: "state", state: baseState }));
    output.write(
      guest.encode({
        type: "editor",
        id: 1,
        request: { kind: "read", prefill: "", images: true },
      }),
    );
    await terminal.waitFor(/F4 Sketch/);
    assert.doesNotMatch(terminal.output, /F5/);
    terminal.send("\x1b[15~");
    output.write(guest.encode({ type: "worktree_changes" }));
    await nextTurn();
    assert.deepEqual(snapshots, []);

    const active = { ...baseState, canLoadChanges: true };
    output.write(guest.encode({ type: "state", state: active }));
    await terminal.waitFor(/F5 Changes/);
    terminal.send("\x1b[15~");
    await terminal.waitFor(/Worktree changes[\s\S]*changed\.ts[\s\S]*gone\.ts/);
    assert.deepEqual(requestedFiles, []);
    terminal.send("\x1b[B");
    terminal.send(" ");
    await terminal.waitFor(/\x1b\[31m-old 1[\s\S]*\x1b\[32m\+new 1/);
    assert.equal(snapshots.length, 1);
    assert.deepEqual(requestedFiles, [{ snapshot: snapshots[0], index: 1 }]);

    terminal.output = "";
    output.write(
      guest.encode({
        type: "state",
        state: { ...baseState, canLoadChanges: false },
      }),
    );
    await terminal.waitFor(/F4 Sketch/);
    terminal.send("\x1b[15~");
    await nextTurn();
    assert.doesNotMatch(terminal.output, /F5|gone\.ts|Worktree changes/);
    assert.equal(snapshots.length, 1);
    output.write(guest.encode({ type: "state", state: active }));
    output.write(guest.encode({ type: "worktree_changes" }));
    await terminal.waitFor(/changed\.ts/);
    assert.equal(snapshots.length, 2);
  } finally {
    dispose();
    frames.close();
    input.end();
    output.end();
    errors.end();
  }
});

test("Docker F2 fetches the selected tool and format from the open conversation", async () => {
  const output = new PassThrough();
  const errors = new PassThrough();
  const input = new PassThrough();
  const guest = new FrameChannel("guest-to-host");
  const frames = createInterface({ input });
  const scope = {
    graph: "0123456789abcdef",
    task: "inspect",
    retryId: "abcdef0123456789",
  };
  const details: Array<{
    kind: string;
    index: number;
    formatted: boolean;
    scope?: typeof scope;
  }> = [];
  frames.on("line", (line) => {
    if (guest.acceptKey(line)) return;
    const message = guest.decode<{
      type: string;
      id: number;
      request: (typeof details)[number];
    }>(line);
    if (message?.type !== "view") return;
    if (message.request.kind === "tool_list") {
      output.write(
        guest.encode({
          type: "view",
          id: message.id,
          lines: message.request.scope
            ? ["read child"]
            : [
                "read first",
                "exec_command \x1b[31m[err, 512 chars]\x1b[0m second",
              ],
        }),
      );
    } else if (message.request.kind === "tool_detail") {
      details.push(message.request);
      const text = message.request.scope
        ? "Child tool result"
        : message.request.formatted
          ? "\x1b[35mFormatted second\x1b[0m"
          : "Raw second";
      output.write(
        guest.encode({ type: "view", id: message.id, lines: [text] }),
      );
    } else if (message.request.kind === "task") {
      output.write(
        guest.encode({
          type: "view",
          id: message.id,
          lines: ["Child transcript"],
        }),
      );
    }
  });
  const terminal = new FakeTerminal();
  const dispose = connectDockerTerminal(
    output,
    errors,
    input,
    "workspace",
    async (line) => line,
    { handle: async () => {}, close: () => {} },
    undefined,
    terminal,
  );
  const waitFor = async (expected: RegExp) => {
    for (
      let attempt = 0;
      attempt < 100 && !expected.test(terminal.output);
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.match(terminal.output, expected);
  };
  try {
    output.write(
      guest.encode({
        type: "state",
        state: {
          header: "workspace · model · test",
          status: "",
          queuedMessageCount: 0,
          directories: [],
          graphs: [
            {
              id: scope.graph,
              callId: "submit",
              revision: 1,
              definitionRevision: 1,
              promptNumber: 1,
              status: "completed",
              createdAt: "",
              tasks: [
                {
                  id: scope.task,
                  retryId: scope.retryId,
                  status: "completed",
                  goal: "Inspect",
                  dependsOn: [],
                  inputs: [],
                  deliverable: "Report",
                  writeScope: [],
                  acceptance: [],
                  verification: [],
                },
              ],
            },
          ],
        },
      }),
    );
    output.write(
      guest.encode({
        type: "editor",
        id: 1,
        request: { kind: "read", prefill: "", images: true },
      }),
    );
    await waitFor(/F2 Tools/);
    terminal.send("\x1b[12~");
    await waitFor(/read first[\s\S]*exec_command \x1b\[31m\[err, 512 chars\]/);
    assert.deepEqual(details, []);
    terminal.send("\x1b[B");
    await waitFor(/› exec_command \x1b\[31m\[err, 512 chars\]/);
    terminal.send("\r");
    await waitFor(/\x1b\[35mFormatted second/);
    terminal.send("f");
    await waitFor(/Raw second/);
    assert.deepEqual(details, [
      { kind: "tool_detail", index: 1, formatted: true },
      { kind: "tool_detail", index: 1, formatted: false },
    ]);

    terminal.send("\x1b[13~");
    await waitFor(/Task graphs/);
    terminal.send("\r");
    await waitFor(/Subagent task prompt/);
    terminal.send(" ");
    await waitFor(/Subagent conversation/);
    terminal.send("\x1b[12~");
    await waitFor(/› read child/);
    assert.equal(details.length, 2);
    terminal.send("\r");
    await waitFor(/Child tool result/);
    assert.deepEqual(details.at(-1), {
      kind: "tool_detail",
      index: 0,
      formatted: true,
      scope,
    });
  } finally {
    dispose();
    frames.close();
    input.end();
    output.end();
    errors.end();
  }
});

test("two Ctrl+C presses close the host Docker TUI without waiting for a guest close frame", async () => {
  const output = new PassThrough();
  const errors = new PassThrough();
  const input = new PassThrough();
  const guest = new FrameChannel("guest-to-host");
  const hostMessages: unknown[] = [];
  let inputEnded = false;
  let modelClosed = 0;
  let buffer = "";
  input.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (guest.acceptKey(line)) continue;
      const decoded = guest.decode(line);
      if (decoded) hostMessages.push(decoded);
    }
  });
  input.on("end", () => {
    inputEnded = true;
  });
  const terminal = new FakeTerminal();
  const dispose = connectDockerTerminal(
    output,
    errors,
    input,
    "workspace",
    async (line) => line,
    {
      handle: async () => {},
      close: () => {
        modelClosed++;
      },
    },
    undefined,
    terminal,
  );
  try {
    // Wait for the host key line to arrive on guest stdin, then ask the host to open the editor.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(guest.ready, true);
    output.write(
      guest.encode({
        type: "editor",
        id: 1,
        request: { kind: "read", prefill: "", images: true },
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));

    terminal.send("\x03");
    assert.equal(terminal.stopped, 0);
    assert.equal(inputEnded, false);

    terminal.send("\x03");
    assert.equal(terminal.stopped, 1);
    assert.equal(modelClosed, 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(inputEnded, true);
    assert.ok(
      hostMessages.some(
        (msg) =>
          JSON.stringify(msg) ===
          JSON.stringify({ type: "action", action: "onExit" }),
      ),
    );
  } finally {
    dispose();
    output.end();
    errors.end();
  }
});

for (const mode of ["pipe", "terminal"] as const) {
  test(`Docker ${mode} reports Bridge registration failures and accepts later registrations`, async (t) => {
    const output = new PassThrough();
    const input = new PassThrough();
    const errors = new PassThrough();
    const guest = new FrameChannel("guest-to-host");
    input
      .setEncoding("utf8")
      .on("data", (line: string) => guest.acceptKey(line));
    const stderrChunks: string[] = [];
    t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    const closeRecovered = t.mock.fn();
    const open = t.mock.method(
      DockerBridgeProxy,
      "open",
      async ({ sessionId }: DockerBridgeRegisterPayload) => {
        if (sessionId === "broken")
          throw new Error("EACCES: permission denied");
        return { close: closeRecovered };
      },
    );
    const model = { handle: async () => {}, close: () => {} };
    const terminal = new FakeTerminal();
    const close =
      mode === "pipe"
        ? connectDockerPipe(output, input, model, () => true).close
        : connectDockerTerminal(
            output,
            errors,
            input,
            "workspace",
            async (line) => line,
            model,
            undefined,
            terminal,
          );
    const register = (
      sessionId: string,
      permission: DockerBridgeRegisterPayload["permission"] = "read-write",
    ) =>
      output.write(
        guest.encode({
          type: "bridge_register",
          payload: {
            ownerId: "same-owner",
            sessionId,
            title: sessionId,
            model: "test",
            permission,
            headless: mode === "pipe",
            tuiAttached: mode === "terminal",
          },
        }),
      );
    try {
      if (mode === "terminal") {
        output.write(
          guest.encode({
            type: "editor",
            id: 1,
            request: { kind: "read", prefill: "", images: true },
          }),
        );
        await nextTurn();
      }
      register("broken");
      if (mode === "pipe") {
        await nextTurn();
        await nextTurn();
        assert.equal(open.mock.callCount(), 1);
        assert.match(
          stderrChunks.join(""),
          /Bridge registration failed: EACCES: permission denied/,
        );
      } else {
        for (
          let attempt = 0;
          attempt < 50 &&
          !/Bridge registration failed: EACCES: permission denied/.test(
            stripTerminalSequences(terminal.output),
          );
          attempt++
        ) {
          await delay(5);
        }
        assert.equal(open.mock.callCount(), 1);
        assert.match(
          stripTerminalSequences(terminal.output),
          /Bridge registration failed: EACCES: permission denied/,
        );
      }

      register("recovered");
      await nextTurn();
      await nextTurn();
      assert.equal(open.mock.callCount(), 2);
      // A malformed frame must not displace the live proxy.
      register(
        "invalid",
        "unknown" as DockerBridgeRegisterPayload["permission"],
      );
      register("conflict", "bypass-permissions");
      await nextTurn();
      assert.equal(open.mock.callCount(), 2);
      assert.equal(closeRecovered.mock.callCount(), 0);
      close();
      assert.equal(closeRecovered.mock.callCount(), 1);
    } finally {
      close();
      input.end();
      output.end();
      errors.end();
    }
  });
}

function submitLine(term: FakeTerminal, text: string): void {
  term.send(text);
  term.send("\r");
}

const loadWorktreeChanges = async (): Promise<WorktreeDiffView> => ({
  summary: ["1 file"],
  files: [{ label: "removed.ts", kind: "deleted" }],
  fileDiff: () => ["-removed content"],
});

test("remote worktree changes reject stale snapshots and late file replies", async () => {
  const views = new WorktreeChangeViews();
  const panel = {
    graphs: () => [],
    childLines: () => [],
    loadChanges: loadWorktreeChanges,
  };
  const list = await views.query(panel, 1, { kind: "worktree_changes" });
  assert.equal(list.snapshot, 1);
  const file = { kind: "worktree_change_file", snapshot: 1, index: 0 } as const;
  const reply = views.query(panel, 2, file);
  views.reset();
  assert.deepEqual((await reply).lines, []);
  assert.match(
    (await views.query(panel, 3, file)).lines.join(""),
    /Reopen Changes/,
  );
  await views.query(panel, 4, { kind: "worktree_changes" });
  const unavailable = await views.query(undefined, 5, { ...file, snapshot: 4 });
  assert.deepEqual(unavailable.lines, ["No active worktree."]);
  assert.match(
    (await views.query(panel, 6, { ...file, snapshot: 4 })).lines.join(""),
    /Reopen Changes/,
  );
});

function createAttachFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "axiom-tui-attach-"));
  const { sessionsDir, socketsDir } = ensureBridgeDirectories(root);
  // Long bridge roots use a shared, per-user socket directory.
  const ownerId = randomBytes(16).toString("hex");
  const socketPath = path.join(socketsDir, `${ownerId}.attach.sock`);
  return { root, sessionsDir, socketsDir, ownerId, socketPath };
}

test("attached F5 follows worktree entry and exits an open file on checkout removal", async (t) => {
  const { root, socketPath } = createAttachFixture();
  let active = false;
  const host = await AttachTerminalHost.open({
    socketPath,
    sessionId: "local",
    runtime: "local",
    options: {
      header: () => "workspace · model · local",
      graphPanel: {
        graphs: () => [],
        childLines: () => [],
        get loadChanges() {
          return active ? loadWorktreeChanges : undefined;
        },
      },
    },
    directories: () => [root],
  });
  t.after(() => {
    host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const terminal = new FakeTerminal();
  const done = connectAttachedTerminal(socketPath, {
    terminalDevice: terminal,
  });
  for (let i = 0; i < 100 && !host.isAttached; i++) await delay(10);
  assert.ok(host.isAttached);
  const read = host.read(new ImageDraft(), "", false);
  await terminal.waitFor(/F4 Sketch/);
  terminal.send("draft");
  terminal.send("\x1b[15~");
  host.openChanges();
  assert.doesNotMatch(terminal.output, /F5|Worktree changes/);
  active = true;
  host.sendOutput({ type: "refresh" });
  await terminal.waitFor(/F5 Changes/);
  terminal.send("\x1b[15~");
  await terminal.waitFor(/Worktree changes[\s\S]*removed\.ts/);
  terminal.send(" ");
  await terminal.waitFor(/-removed content/);
  terminal.output = "";
  active = false;
  host.sendOutput({ type: "refresh" });
  await terminal.waitFor(/F4 Sketch/);
  assert.doesNotMatch(terminal.output, /F5|removed/);
  terminal.send("\r");
  assert.equal(await read, "draft");
  host.close();
  assert.equal((await done).reason, "host_closed");
});

test("AttachTerminalHost + connectAttachedTerminal supports 0600 socket, single-client lock, /exit & Ctrl+C x2 detach, and re-attach", async (t) => {
  const { root, socketPath } = createAttachFixture();
  let attachCount = 0;
  let detachCount = 0;
  const host = await AttachTerminalHost.open({
    socketPath,
    sessionId: "sess_local_attach",
    runtime: "local",
    workspaceLabel: "my-workspace",
    options: {
      header: () => "my-workspace · gpt-test · read-write",
      status: () => "",
      queuedMessageCount: () => 0,
    },
    directories: () => [root],
    onAttach: () => {
      attachCount++;
    },
    onDetach: () => {
      detachCount++;
    },
  });
  t.after(() => {
    host.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Socket must be private 0600.
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);

  // First client attaches.
  const term1 = new FakeTerminal();
  const client1Done = connectAttachedTerminal(socketPath, {
    terminalDevice: term1,
  });
  for (let i = 0; i < 40 && attachCount === 0; i++) await delay(10);
  assert.equal(attachCount, 1);
  assert.equal(host.isAttached, true);

  // Second concurrent client is rejected with ALREADY_ATTACHED before starting its terminal.
  const term2 = new FakeTerminal();
  await assert.rejects(
    () => connectAttachedTerminal(socketPath, { terminalDevice: term2 }),
    (err: unknown) =>
      err instanceof AttachError && err.code === "ALREADY_ATTACHED",
  );
  assert.equal(term2.stopped, 0);

  // Round-trip a prompt from client 1.
  const draft1 = new ImageDraft();
  const read1 = host.read(draft1, "", false);
  await delay(20);
  submitLine(term1, "hello world");
  assert.equal(await read1, "hello world");

  // /exit detaches cleanly without closing the host.
  const read2 = host.read(new ImageDraft(), "", false);
  await delay(20);
  submitLine(term1, "/exit");
  const res1 = await client1Done;
  assert.equal(res1.reason, "detached");
  assert.equal(await read2, null);
  for (let i = 0; i < 40 && detachCount === 0; i++) await delay(10);
  assert.equal(detachCount, 1);
  assert.equal(host.isAttached, false);

  // Re-attach with client 2 and detach via Ctrl+C twice (verifying "exit TUI" label).
  const term3 = new FakeTerminal();
  const client3Done = connectAttachedTerminal(socketPath, {
    terminalDevice: term3,
  });
  for (let i = 0; i < 40 && attachCount < 2; i++) await delay(10);
  assert.equal(attachCount, 2);

  const read3 = host.read(new ImageDraft(), "", false);
  await delay(20);
  term3.send("\x03");
  await delay(20);
  assert.match(
    stripTerminalSequences(term3.output),
    /Ctrl\+C again to exit TUI/,
  );
  term3.send("\x03");
  const res3 = await client3Done;
  assert.equal(res3.reason, "detached");
  assert.equal(await read3, null);
  for (let i = 0; i < 40 && detachCount < 2; i++) await delay(10);
  assert.equal(detachCount, 2);

  // Re-attach client 4 and verify host.close() delivers host_closed.
  const term4 = new FakeTerminal();
  const client4Done = connectAttachedTerminal(socketPath, {
    terminalDevice: term4,
  });
  for (let i = 0; i < 40 && attachCount < 3; i++) await delay(10);
  host.close("idle timeout");
  const res4 = await client4Done;
  assert.equal(res4.reason, "host_closed");
  assert.equal(res4.message, "idle timeout");
});

test("hot attach rejects conflicting permissions before connecting to the TUI", async (t) => {
  const { root, sessionsDir, ownerId, socketPath } = createAttachFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = "20261210_000003_cccccc";
  writeFileSync(socketPath, "");
  writeFileSync(
    path.join(sessionsDir, `${ownerId}.json`),
    JSON.stringify({
      ownerId,
      sessionId,
      pid: process.pid,
      attachSocketPath: socketPath,
      workspace: root,
      runtime: "local",
      permission: "bypass-permissions",
      startedAt: new Date().toISOString(),
    }),
  );
  await assert.rejects(
    tryAttachResume({
      resumeArg: sessionId,
      bridgeDir: root,
      sessionsDir: root,
      permission: "read-only",
    }),
    /permission bypass-permissions \(requested read-only\)/,
  );
});

test("tryAttachResume cleans up stale PID records and hot-attaches live sessions with warnings", async (t) => {
  const { root, sessionsDir, socketsDir, ownerId, socketPath } =
    createAttachFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Stale PID record should be cleaned up and fall back to cold resume.
  const staleOwner = randomBytes(16).toString("hex");
  const staleRecordPath = path.join(sessionsDir, `${staleOwner}.json`);
  const staleSockPath = path.join(socketsDir, `${staleOwner}.attach.sock`);
  writeFileSync(staleSockPath, "");
  writeFileSync(
    staleRecordPath,
    JSON.stringify({
      ownerId: staleOwner,
      sessionId: "20261210_000001_aaaaaa",
      pid: 99999999,
      socketPath: path.join(socketsDir, `${staleOwner}.sock`),
      attachSocketPath: staleSockPath,
      workspace: root,
      runtime: "local",
      title: "Stale",
      model: "gpt-test",
      permission: "read-write",
      tuiAttached: false,
      headless: true,
      startedAt: new Date().toISOString(),
    }),
  );
  const staleRes = await tryAttachResume({
    resumeArg: "20261210_000001_aaaaaa",
    bridgeDir: root,
  });
  assert.equal(staleRes.attached, false);
  assert.throws(() => statSync(staleRecordPath), { code: "ENOENT" });
  assert.throws(() => statSync(staleSockPath), { code: "ENOENT" });

  // 2. Live session record should hot-attach, warn about ignored flags, and print detach notice.
  const liveSessionId = "20261210_000002_bbbbbb";
  const host = await AttachTerminalHost.open({
    socketPath,
    sessionId: liveSessionId,
    runtime: "local",
    options: {
      header: () => "ws · gpt-test",
      status: () => "",
      queuedMessageCount: () => 0,
    },
    directories: () => [root],
  });
  t.after(() => host.close());

  writeFileSync(
    path.join(sessionsDir, `${ownerId}.json`),
    JSON.stringify({
      ownerId,
      sessionId: liveSessionId,
      pid: process.pid,
      socketPath: path.join(socketsDir, `${ownerId}.sock`),
      attachSocketPath: socketPath,
      workspace: root,
      runtime: "local",
      title: "Live",
      model: "gpt-test",
      permission: "bypass-permissions",
      tuiAttached: false,
      headless: true,
      startedAt: new Date().toISOString(),
    }),
  );

  const notices: string[] = [];
  const term = new FakeTerminal();
  const attachPromise = tryAttachResume({
    resumeArg: liveSessionId,
    bridgeDir: root,
    permission: "bypass-permissions",
    ignoredFlags: ["--model"],
    terminalOptions: { terminalDevice: term },
    writeNotice: (text) => notices.push(text),
  });
  for (let i = 0; i < 40 && !host.isAttached; i++) await delay(10);
  assert.equal(host.isAttached, true);
  const readPending = host.read(new ImageDraft(), "", false);
  await delay(20);
  submitLine(term, "/exit");
  const attachedRes = await attachPromise;
  assert.equal(await readPending, null);
  assert.equal(attachedRes.attached, true);
  if (attachedRes.attached) {
    assert.equal(attachedRes.record.permission, "bypass-permissions");
    assert.equal(attachedRes.result.reason, "detached");
  }
  const combined = stripTerminalSequences(notices.join(""));
  assert.match(combined, /startup options \(--model\) are ignored/);
  assert.match(combined, /Detached from TUI\. Background session/);
});

test("connectDockerAttachHost + DockerGuestTerminal supports hot-attach, /connect translation, detach, and F5 after re-attach without closing host services", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "axiom-docker-attach-"));
  const bridgeDir = path.join(root, "b");
  const workspace = path.join(root, "ws");
  mkdirSync(workspace, { recursive: true });

  const hostToGuest = new PassThrough();
  const guestToHost = new PassThrough();
  const guestErrors = new PassThrough();
  let modelClosed = 0;
  const translatedLines: string[] = [];

  const disposeHost = connectDockerAttachHost(
    guestToHost,
    guestErrors,
    hostToGuest,
    "ws",
    async (line) => {
      translatedLines.push(line);
      return line === "/connect /host/dir"
        ? "/connect /workspace/mapped"
        : line;
    },
    {
      handle: async () => {},
      close: () => {
        modelClosed++;
      },
    },
    undefined,
    { directory: workspace, permission: "read-write" },
    undefined,
    undefined,
    undefined,
    bridgeDir,
  );
  const guest = new DockerGuestTerminal(hostToGuest, guestToHost);
  guest.setHeadlessUiMode(true);
  let guestAttachEvents = 0;
  let guestDetachEvents = 0;
  guest.setUiAttachmentHandlers({
    onAttach: () => {
      guestAttachEvents++;
      guest.bridgeTransport.setTuiAttached?.(true);
    },
    onDetach: () => {
      guestDetachEvents++;
      guest.bridgeTransport.setTuiAttached?.(false);
    },
  });
  let active = false;
  guest.configure(
    {
      header: () => "ws · gpt-test · read-write",
      graphPanel: {
        graphs: () => [],
        childLines: () => [],
        get loadChanges() {
          return active ? loadWorktreeChanges : undefined;
        },
      },
      status: () => "",
      queuedMessageCount: () => 0,
    },
    () => ["/workspace/ws"],
  );
  t.after(() => {
    guest.close();
    disposeHost();
    hostToGuest.end();
    guestToHost.end();
    guestErrors.end();
    rmSync(root, { recursive: true, force: true });
  });

  const ownerId = randomBytes(16).toString("hex");
  const sessionId = "20261210_000003_cccccc";
  guest.bridgeTransport.register({
    ownerId,
    sessionId,
    title: "Docker Headless",
    model: "gpt-test",
    permission: "read-write",
    tuiAttached: false,
    headless: true,
  });

  const recordPath = path.join(bridgeDir, "sessions", `${ownerId}.json`);
  let record: { attachSocketPath?: string; tuiAttached?: boolean } | undefined;
  for (let i = 0; i < 60; i++) {
    try {
      record = JSON.parse(readFileSync(recordPath, "utf8"));
      if (record?.attachSocketPath) break;
    } catch {
      /* Wait for async registration. */
    }
    await delay(15);
  }
  assert.ok(record?.attachSocketPath);
  assert.equal(record.tuiAttached, false);
  assert.equal(statSync(record.attachSocketPath).mode & 0o777, 0o600);

  // Attach TUI #1 to Docker headless host.
  const term1 = new FakeTerminal();
  const client1Done = connectAttachedTerminal(record.attachSocketPath, {
    terminalDevice: term1,
  });
  for (let i = 0; i < 60 && guestAttachEvents === 0; i++) await delay(15);
  assert.equal(guestAttachEvents, 1);

  // Session record reflects tuiAttached: true.
  for (let i = 0; i < 40; i++) {
    const cur = JSON.parse(readFileSync(recordPath, "utf8")) as {
      tuiAttached: boolean;
    };
    if (cur.tuiAttached) break;
    await delay(15);
  }
  assert.equal(
    (JSON.parse(readFileSync(recordPath, "utf8")) as { tuiAttached: boolean })
      .tuiAttached,
    true,
  );

  // Verify /connect host-side translation runs inside original docker host process.
  const readConnect = guest.read(new ImageDraft(), "", false);
  await delay(25);
  submitLine(term1, "/connect /host/dir");
  assert.equal(await readConnect, "/connect /workspace/mapped");
  assert.deepEqual(translatedLines, ["/connect /host/dir"]);

  // Detach via /exit: host services (model) remain alive, guest receives ui_detach.
  const readExit = guest.read(new ImageDraft(), "", false);
  await delay(25);
  submitLine(term1, "/exit");
  const res1 = await client1Done;
  assert.equal(res1.reason, "detached");
  assert.equal(await readExit, null);
  for (let i = 0; i < 60 && guestDetachEvents === 0; i++) await delay(15);
  assert.equal(guestDetachEvents, 1);
  assert.equal(modelClosed, 0);

  for (let i = 0; i < 40; i++) {
    const cur = JSON.parse(readFileSync(recordPath, "utf8")) as {
      tuiAttached: boolean;
    };
    if (!cur.tuiAttached) break;
    await delay(15);
  }
  assert.equal(
    (JSON.parse(readFileSync(recordPath, "utf8")) as { tuiAttached: boolean })
      .tuiAttached,
    false,
  );

  // Re-attach TUI #2 to the exact same running Docker container.
  const term2 = new FakeTerminal();
  const client2Done = connectAttachedTerminal(record.attachSocketPath, {
    terminalDevice: term2,
  });
  for (let i = 0; i < 60 && guestAttachEvents < 2; i++) await delay(15);
  assert.equal(guestAttachEvents, 2);

  const readSecond = guest.read(new ImageDraft(), "", false);
  await term2.waitFor(/F4 Sketch/);
  assert.doesNotMatch(term2.output, /F5/);
  active = true;
  guest.output.requestRender();
  await term2.waitFor(/F5 Changes/);
  guest.openChanges();
  await term2.waitFor(/Worktree changes[\s\S]*removed\.ts/);
  term2.send(" ");
  await term2.waitFor(/-removed content/);
  term2.output = "";
  active = false;
  guest.output.requestRender();
  await term2.waitFor(/F4 Sketch/);
  assert.doesNotMatch(term2.output, /F5|removed/);
  submitLine(term2, "second attach prompt");
  assert.equal(await readSecond, "second attach prompt");

  const readExit2 = guest.read(new ImageDraft(), "", false);
  await delay(25);
  submitLine(term2, "/exit");
  assert.equal((await client2Done).reason, "detached");
  assert.equal(await readExit2, null);
  assert.equal(modelClosed, 0);
});

test("connectDockerAttachHost updates sessionId on bridge_session_update and isolates view IDs across re-attach", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "axiom-docker-rebind-"));
  const bridgeDir = path.join(root, "b");
  const workspace = path.join(root, "ws");
  mkdirSync(workspace, { recursive: true });

  const hostToGuest = new PassThrough();
  const guestToHost = new PassThrough();
  const guestErrors = new PassThrough();
  const guestChannel = new FrameChannel("guest-to-host");
  const receivedViews: Array<{ id: number; width?: number }> = [];
  const guestLines = createInterface({ input: hostToGuest });
  guestLines.on("line", (line) => {
    if (guestChannel.acceptKey(line)) return;
    const msg = guestChannel.decode<{
      type: string;
      id?: number;
      request?: { kind: string; width?: number };
    }>(line);
    if (msg?.type === "view" && typeof msg.id === "number") {
      receivedViews.push({ id: msg.id, width: msg.request?.width });
    }
  });

  const disposeHost = connectDockerAttachHost(
    guestToHost,
    guestErrors,
    hostToGuest,
    "ws",
    async (line) => line,
    { handle: async () => {}, close: () => {} },
    undefined,
    { directory: workspace, permission: "read-write" },
    undefined,
    undefined,
    undefined,
    bridgeDir,
  );
  t.after(() => {
    guestLines.close();
    disposeHost();
    hostToGuest.end();
    guestToHost.end();
    guestErrors.end();
    rmSync(root, { recursive: true, force: true });
  });

  for (let i = 0; i < 40 && !guestChannel.ready; i++) await delay(10);
  assert.equal(guestChannel.ready, true);

  const ownerId = randomBytes(16).toString("hex");
  guestToHost.write(
    guestChannel.encode({
      type: "bridge_register",
      payload: {
        ownerId,
        sessionId: "sess_before_new",
        title: "Before",
        model: "gpt-1",
        permission: "read-write",
        tuiAttached: false,
        headless: true,
      },
    }),
  );

  const recordPath = path.join(bridgeDir, "sessions", `${ownerId}.json`);
  let record:
    | {
        attachSocketPath?: string;
        sessionId?: string;
        title?: string;
        model?: string;
      }
    | undefined;
  for (let i = 0; i < 60; i++) {
    try {
      record = JSON.parse(readFileSync(recordPath, "utf8"));
      if (record?.attachSocketPath) break;
    } catch {
      /* wait */
    }
    await delay(15);
  }
  assert.ok(record?.attachSocketPath);
  assert.equal(record.sessionId, "sess_before_new");

  // Connect raw client #1, send view id=1, then detach before guest replies.
  const client1 = connect(record.attachSocketPath);
  const client1Frames: unknown[] = [];
  createInterface({ input: client1 }).on("line", (line) => {
    client1Frames.push(JSON.parse(line));
  });
  for (let i = 0; i < 40 && client1Frames.length === 0; i++) await delay(10);
  assert.equal(
    (client1Frames[0] as { sessionId?: string }).sessionId,
    "sess_before_new",
  );
  client1.write(
    `${JSON.stringify({ type: "view", id: 1, request: { kind: "tasks", width: 80 } })}\n`,
  );
  for (let i = 0; i < 40 && receivedViews.length < 1; i++) await delay(10);
  const staleHostViewId = receivedViews[0]!.id;

  // Send bridge_session_update while client #1 is still attached — must not kick client #1.
  guestToHost.write(
    guestChannel.encode({
      type: "bridge_session_update",
      sessionId: "sess_after_new",
      title: "After",
      model: "gpt-2",
    }),
  );
  for (let i = 0; i < 40; i++) {
    const cur = JSON.parse(readFileSync(recordPath, "utf8")) as {
      sessionId: string;
      title: string;
      model: string;
    };
    if (cur.sessionId === "sess_after_new") break;
    await delay(15);
  }
  const updatedRecord = JSON.parse(readFileSync(recordPath, "utf8")) as {
    sessionId: string;
    title: string;
    model: string;
  };
  assert.equal(updatedRecord.sessionId, "sess_after_new");
  assert.equal(updatedRecord.title, "After");
  assert.equal(updatedRecord.model, "gpt-2");
  assert.equal(client1.destroyed, false);

  client1.write(`${JSON.stringify({ type: "detach" })}\n`);
  await delay(30);

  // Connect client #2: handshake must report new sessionId, and stale view reply for client #1 must be dropped.
  const client2 = connect(record.attachSocketPath);
  const client2Frames: Array<{
    type: string;
    id?: number;
    sessionId?: string;
    lines?: string[];
  }> = [];
  createInterface({ input: client2 }).on("line", (line) => {
    client2Frames.push(JSON.parse(line));
  });
  for (let i = 0; i < 40 && client2Frames.length === 0; i++) await delay(10);
  assert.equal(client2Frames[0]!.type, "attach_ok");
  assert.equal(client2Frames[0]!.sessionId, "sess_after_new");

  client2.write(
    `${JSON.stringify({ type: "view", id: 1, request: { kind: "tasks", width: 90 } })}\n`,
  );
  for (let i = 0; i < 40 && receivedViews.length < 2; i++) await delay(10);
  const freshHostViewId = receivedViews[1]!.id;
  assert.notEqual(freshHostViewId, staleHostViewId);

  // Guest replies to stale view first, then fresh view.
  guestToHost.write(
    guestChannel.encode({
      type: "view",
      id: staleHostViewId,
      lines: ["STALE"],
    }),
  );
  guestToHost.write(
    guestChannel.encode({
      type: "view",
      id: freshHostViewId,
      lines: ["FRESH"],
    }),
  );
  for (let i = 0; i < 40 && !client2Frames.some((f) => f.type === "view"); i++)
    await delay(10);
  const viewReplies = client2Frames.filter((f) => f.type === "view");
  assert.equal(viewReplies.length, 1);
  assert.equal(viewReplies[0]!.id, 1);
  assert.deepEqual(viewReplies[0]!.lines, ["FRESH"]);

  client2.end();
});

test("attachConsoleSubscriber.replayInFlight restores mid-turn streaming text and running tools", () => {
  const listeners = new Set<(ev: unknown) => void>();
  const fakeAgent = {
    subscribe: (fn: (ev: unknown) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  } as unknown as Parameters<typeof attachConsoleSubscriber>[0];
  let buffer = "";
  const sub = attachConsoleSubscriber(
    fakeAgent,
    (text) => {
      buffer += text;
    },
    true,
    (text) => {
      buffer += text;
    },
    () => {
      buffer += "\n";
    },
  );
  const emit = (ev: unknown) => {
    for (const fn of listeners) fn(ev);
  };
  emit({ type: "turn_start", turn: 1 });
  emit({ type: "text_delta", delta: "Working on " });
  emit({
    type: "tool_call_start",
    turn: 1,
    call: { id: "c1", name: "read" },
    args: { path: "src/app.ts" },
  });
  // Simulate a new TUI attaching mid-turn (screen cleared before replay).
  buffer = "";
  sub.replayInFlight();
  assert.match(stripTerminalSequences(buffer), /Working on /);
  assert.match(stripTerminalSequences(buffer), /read/);
  sub.unsubscribe();
});

const writeSavedSessionFixture = (
  dir: string,
  id: string,
  options: {
    title?: string;
    createdAt: string;
    connectedDirs: string[];
    permission?: BridgeSessionRecord["permission"];
    modelId?: string;
    itemCount?: number;
    docker?: boolean;
  },
) => {
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${id}${sessionDefaults.fileExt}`);
  const scratchName = `${tempDefaults.prefix}${randomBytes(3).toString("hex")}`;
  const tempDir = options.docker
    ? path.posix.join(dockerDefaults.guestStateDir, ".scratch", scratchName)
    : path.join(tempDefaults.parentDir, scratchName);
  const lines: string[] = [
    JSON.stringify({
      type: "session_header",
      version: sessionDefaults.version,
      id,
      createdAt: options.createdAt,
      connectedDirs: options.connectedDirs,
      tempDir,
      modelId: options.modelId ?? "gpt-5.4",
      permission: options.permission ?? "read-write",
    }),
  ];
  const count = options.itemCount ?? 1;
  for (let i = 0; i < count; i++) {
    lines.push(
      JSON.stringify({
        type: "item",
        timestamp: options.createdAt,
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: options.title ?? `msg-${i}` }],
        },
      }),
    );
  }
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  const ts = new Date(options.createdAt);
  utimesSync(filePath, ts, ts);
  return filePath;
};

test("listResumableSessions merges local, docker, and live WebUI sessions with badges", () => {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "axiom-resumable-")),
  );
  try {
    const localDir = path.join(root, "local-sessions");
    const dockerDir = path.join(root, "docker-sessions");
    const bridgeRoot = path.join(root, "bridge");
    const bridgeDirs = ensureBridgeDirectories(bridgeRoot);
    const hostWorkspace = path.join(root, "repo");
    mkdirSync(hostWorkspace, { recursive: true });
    rememberDockerWorkspace(bridgeDirs, hostWorkspace);
    const guestWorkspace = `${dockerDefaults.guestWorkspaceRoot}/${dockerWorkspaceAlias(hostWorkspace)}`;

    writeSavedSessionFixture(localDir, "local-old", {
      title: "Local saved",
      createdAt: "2026-01-01T00:00:00.000Z",
      connectedDirs: [hostWorkspace],
    });
    writeSavedSessionFixture(dockerDir, "docker-offline", {
      title: "Docker offline",
      createdAt: "2026-01-02T00:00:00.000Z",
      connectedDirs: [guestWorkspace],
      itemCount: 0,
      docker: true,
    });
    writeSavedSessionFixture(dockerDir, "docker-live", {
      title: "Docker live",
      createdAt: "2026-01-03T00:00:00.000Z",
      connectedDirs: [guestWorkspace],
      docker: true,
    });
    const writeLiveRecord = (record: BridgeSessionRecord) => {
      writeFileSync(
        path.join(bridgeDirs.sessionsDir, `${record.sessionId}.json`),
        JSON.stringify(record),
        "utf8",
      );
    };
    writeLiveRecord({
      version: BRIDGE_PROTOCOL_VERSION,
      ownerId: "0123456789abcdef",
      sessionId: "docker-live",
      title: "Docker live",
      workspace: hostWorkspace,
      runtime: "docker",
      permission: "bypass-permissions",
      model: "gpt-5.4",
      pid: process.pid,
      startedAt: "2026-01-03T00:00:00.000Z",
      headless: true,
      tuiAttached: true,
      socketPath: path.join(bridgeDirs.socketsDir, "docker-live.sock"),
      attachSocketPath: path.join(
        bridgeDirs.socketsDir,
        "docker-live.attach.sock",
      ),
    });
    writeLiveRecord({
      version: BRIDGE_PROTOCOL_VERSION,
      ownerId: "0123456789abcdef",
      sessionId: "webui-live-only",
      title: "Fresh WebUI chat",
      workspace: hostWorkspace,
      runtime: "local",
      permission: "read-only",
      model: "gpt-5.4",
      pid: process.pid,
      startedAt: "2026-01-04T00:00:00.000Z",
      headless: true,
      tuiAttached: false,
      socketPath: path.join(bridgeDirs.socketsDir, "webui-live-only.sock"),
      attachSocketPath: path.join(
        bridgeDirs.socketsDir,
        "webui-live-only.attach.sock",
      ),
    });

    const items = listResumableSessions({
      sessionsDir: localDir,
      dockerSessionsDir: dockerDir,
      bridgeDir: bridgeRoot,
    });
    assert.deepEqual(
      items.map((item) => item.id),
      ["webui-live-only", "docker-live", "docker-offline", "local-old"],
    );
    assert.equal(items[1]!.permission, "bypass-permissions");
    assert.deepEqual(
      listResumableSessions({
        sessionsDir: localDir,
        dockerSessionsDir: dockerDir,
        bridgeDir: bridgeRoot,
        permission: "bypass-permissions",
      }).map((item) => item.id),
      ["docker-live"],
    );
    assert.equal(formatResumableSessionBadge(items[0]!), "[live]");
    assert.equal(
      formatResumableSessionBadge(items[1]!),
      "[live · attached · docker · bypass-permissions]",
    );
    assert.equal(formatResumableSessionBadge(items[2]!), "[docker]");
    assert.equal(formatResumableSessionBadge(items[3]!), "");
    assert.equal(items[2]!.hostWorkspace, hostWorkspace);
    // An explicit Docker picker must not offer a native session in custom storage.
    assert.deepEqual(
      listResumableSessions({
        sessionsDir: localDir,
        runtimeFilter: "docker",
        bridgeDir: bridgeRoot,
      }).map((item) => item.id),
      ["docker-live"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveColdDockerResume resolves offline docker sessions without --docker", () => {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "axiom-cold-docker-")),
  );
  try {
    const localDir = path.join(root, "local-sessions");
    const dockerDir = path.join(root, "docker-sessions");
    const bridgeRoot = path.join(root, "bridge");
    const bridgeDirs = ensureBridgeDirectories(bridgeRoot);
    const hostWorkspace = path.join(root, "project");
    mkdirSync(hostWorkspace, { recursive: true });
    rememberDockerWorkspace(bridgeDirs, hostWorkspace);
    const guestWorkspace = `${dockerDefaults.guestWorkspaceRoot}/${dockerWorkspaceAlias(hostWorkspace)}`;

    assert.equal(
      resolveDockerHostWorkspace(guestWorkspace, { bridgeDir: bridgeRoot }),
      hostWorkspace,
    );

    writeSavedSessionFixture(localDir, "local-older", {
      createdAt: "2026-01-01T00:00:00.000Z",
      connectedDirs: [hostWorkspace],
    });
    const dockerJournal = writeSavedSessionFixture(dockerDir, "docker-saved", {
      createdAt: "2026-01-05T00:00:00.000Z",
      connectedDirs: [guestWorkspace],
      permission: "read-only",
      docker: true,
    });

    const bypassJournal = writeSavedSessionFixture(dockerDir, "docker-direct", {
      createdAt: "2026-01-05T00:00:00.000Z",
      connectedDirs: [guestWorkspace],
      permission: "bypass-permissions",
      docker: true,
    });
    const bypass = resolveColdDockerResume({
      resumeArg: "docker-direct",
      sessionsDir: localDir,
      dockerSessionsDir: dockerDir,
      bridgeDir: bridgeRoot,
    });
    assert.equal(bypass?.summary.permission, "bypass-permissions");
    assert.deepEqual(
      preflightRemoteResume(
        ["--resume=docker-direct"],
        dockerDir,
        [guestWorkspace],
        "bypass-permissions",
      ),
      [`--resume=${path.basename(bypassJournal)}`],
    );
    assert.throws(
      () =>
        preflightRemoteResume(
          ["--resume=docker-direct"],
          dockerDir,
          [guestWorkspace],
          "read-write",
        ),
      /No saved Docker session matches/,
    );

    const byPath = resolveColdDockerResume({
      resumeArg: dockerJournal,
      sessionsDir: localDir,
      dockerSessionsDir: dockerDir,
      bridgeDir: bridgeRoot,
    });
    assert.ok(byPath);
    assert.equal(byPath.summary.id, "docker-saved");
    assert.deepEqual(byPath.hostDirectories, [hostWorkspace]);

    const byPrefix = resolveColdDockerResume({
      resumeArg: "docker-sav",
      sessionsDir: localDir,
      dockerSessionsDir: dockerDir,
      bridgeDir: bridgeRoot,
    });
    assert.ok(byPrefix);
    assert.equal(byPrefix.summary.id, "docker-saved");
    assert.equal(
      resolveColdDockerResume({
        resumeArg: "local-older",
        sessionsDir: localDir,
        dockerSessionsDir: dockerDir,
        bridgeDir: bridgeRoot,
      }),
      null,
    );

    // Missing workspace mapping throws unless --connect is explicitly provided.
    const unmappedGuest = `${dockerDefaults.guestWorkspaceRoot}/deadbeefdeadbeefdeadbeef`;
    writeSavedSessionFixture(dockerDir, "docker-unmapped", {
      createdAt: "2026-01-07T00:00:00.000Z",
      connectedDirs: [unmappedGuest],
      docker: true,
    });
    assert.throws(
      () =>
        resolveColdDockerResume({
          resumeArg: "docker-unmapped",
          sessionsDir: localDir,
          dockerSessionsDir: dockerDir,
          bridgeDir: bridgeRoot,
        }),
      /--connect/,
    );
    const withExplicitConnect = resolveColdDockerResume({
      resumeArg: "docker-unmapped",
      sessionsDir: localDir,
      dockerSessionsDir: dockerDir,
      bridgeDir: bridgeRoot,
      explicitConnect: [hostWorkspace],
    });
    assert.ok(withExplicitConnect);
    assert.deepEqual(withExplicitConnect.hostDirectories, [hostWorkspace]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
