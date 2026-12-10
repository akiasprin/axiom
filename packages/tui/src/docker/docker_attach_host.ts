import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
  ensureBridgeDirectories,
  readBridgeFrames,
} from "../../../bridge/src/protocol.ts";
import type { ScheduleHost } from "../app/schedule_host.ts";
import {
  encodeAttachFrame,
  type AttachEditorRequest,
  type AttachEditorResult,
  type AttachSubmitted,
  type AttachToClient,
  type AttachToHost,
} from "../app/tui_attach.ts";
import type { DockerBridgeRegisterPayload } from "./docker_bridge_proxy.ts";
import type { PreparedGitChange } from "./git_change_host.ts";
import type { DockerModelHost } from "./docker_model.ts";
import type { DockerPortHost } from "./docker_ports.ts";
import {
  createDockerHostServices,
  displayText,
  hostChannel,
  runApprovedGitChange,
  scheduleUnavailable,
  send,
  type DockerHostWorkspace,
  type EditorRequest,
  type EditorResult,
  type ToHost,
} from "./docker_terminal_protocol.ts";

function writeAttachFrame(socket: Socket, message: AttachToClient): void {
  if (socket.destroyed || socket.writableEnded) return;
  const frame = encodeAttachFrame(message);
  if (frame) socket.write(frame);
}

/**
 * Headless Docker host-side runtime with live TUI hot-attach/detach support.
 * Keeps `DockerModelHost`, `DockerPortHost`, `ScheduleHost`, `DockerBridgeProxy`,
 * `/connect` host-path translation, and Git change approval inside the original
 * `docker_launcher` process while allowing a local TUI to attach and detach cleanly
 * over a private `0600` Unix socket without restarting the container.
 */
export function connectDockerAttachHost(
  output: Readable,
  errors: Readable,
  input: Writable,
  workspaceLabel: string,
  translate: (line: string) => Promise<string>,
  model: DockerModelHost,
  prepareGitChange?: (change: unknown) => PreparedGitChange,
  hostWorkspace?: DockerHostWorkspace,
  ports?: DockerPortHost,
  resetMounts?: () => Promise<void>,
  createSchedules?: (onDue: (sessionId: string) => void) => ScheduleHost,
  bridgeDir?: string,
): () => void {
  const channel = hostChannel(input);
  let closed = false;
  const schedules = createSchedules?.((sessionId) => {
    if (!closed) send(input, channel, { type: "schedule_due", sessionId });
  });

  let attachServer: Server | undefined;
  let attachSocketPath: string | undefined;
  let attachClient: Socket | null = null;
  let currentSessionId = "";
  let nextClientReqId = 0;
  let nextHostViewId = 0;
  const dialogs = new Map<number, AbortController>();
  const clientPending = new Map<number, (value: AttachEditorResult) => void>();
  const pendingViews = new Map<number, { socket: Socket; clientId: number }>();

  const sendToClient = (message: AttachToClient) => {
    if (!attachClient || attachClient.destroyed || closed) return;
    writeAttachFrame(attachClient, message);
  };

  const askClient = (
    request: AttachEditorRequest,
    signal?: AbortSignal,
  ): Promise<AttachEditorResult> => {
    if (!attachClient || attachClient.destroyed || closed || signal?.aborted)
      return Promise.resolve(null);
    const id = ++nextClientReqId;
    return new Promise((resolve) => {
      const abort = () => {
        sendToClient({ type: "cancel", id });
        finish(null);
      };
      const finish = (value: AttachEditorResult) => {
        clientPending.delete(id);
        signal?.removeEventListener("abort", abort);
        resolve(value);
      };
      clientPending.set(id, finish);
      signal?.addEventListener("abort", abort, { once: true });
      sendToClient({ type: "editor", id, request });
    });
  };

  const detachClient = (socket: Socket) => {
    if (attachClient !== socket) return;
    attachClient = null;
    for (const dialog of dialogs.values()) dialog.abort();
    dialogs.clear();
    for (const finish of clientPending.values()) finish(null);
    clientPending.clear();
    for (const [viewId, entry] of pendingViews) {
      if (entry.socket === socket) pendingViews.delete(viewId);
    }
    if (!closed) send(input, channel, { type: "ui_detach" });
  };

  const handleClientLine = (socket: Socket, line: string) => {
    if (closed || attachClient !== socket) return;
    let message: AttachToHost;
    try {
      message = JSON.parse(line) as AttachToHost;
    } catch {
      return;
    }
    switch (message.type) {
      case "detach":
        detachClient(socket);
        socket.end();
        break;
      case "answer":
        clientPending.get(message.id)?.(message.result);
        break;
      case "view": {
        const hostViewId = ++nextHostViewId;
        pendingViews.set(hostViewId, { socket, clientId: message.id });
        send(input, channel, {
          type: "view",
          id: hostViewId,
          request: message.request,
        });
        break;
      }
      case "graph_concurrency":
        send(input, channel, {
          type: "graph_concurrency",
          slots: message.slots,
        });
        break;
      case "action":
        send(input, channel, { type: "action", action: message.action });
        break;
    }
  };

  const closeAttachServer = () => {
    const client = attachClient;
    attachClient = null;
    if (client && !client.destroyed) {
      writeAttachFrame(client, { type: "close" });
      client.end();
    }
    for (const dialog of dialogs.values()) dialog.abort();
    dialogs.clear();
    for (const finish of clientPending.values()) finish(null);
    clientPending.clear();
    pendingViews.clear();
    const sockPath = attachSocketPath;
    attachSocketPath = undefined;
    const server = attachServer;
    attachServer = undefined;
    if (sockPath) rmSync(sockPath, { force: true });
    server?.close();
  };

  const openAttachServer = async (
    payload: DockerBridgeRegisterPayload,
  ): Promise<string | undefined> => {
    if (closed) return undefined;
    const dirs = ensureBridgeDirectories(bridgeDir);
    const socketPath = path.join(
      dirs.socketsDir,
      `${payload.ownerId}.attach.sock`,
    );
    currentSessionId = payload.sessionId;
    if (attachServer && attachSocketPath === socketPath) return socketPath;
    closeAttachServer();
    const server = createServer((socket) => {
      if (closed) {
        socket.destroy();
        return;
      }
      if (attachClient && !attachClient.destroyed) {
        writeAttachFrame(socket, {
          type: "attach_busy",
          message: "Another terminal is already attached to this session.",
        });
        socket.end();
        return;
      }
      attachClient = socket;
      writeAttachFrame(socket, {
        type: "attach_ok",
        sessionId: currentSessionId,
        runtime: "docker",
        workspaceLabel,
      });
      readBridgeFrames(socket, (line) => handleClientLine(socket, line));
      socket.on("close", () => detachClient(socket));
      socket.on("error", () => detachClient(socket));
      send(input, channel, { type: "ui_attach" });
    });
    try {
      rmSync(socketPath, { force: true });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });
      chmodSync(socketPath, 0o600);
      if (closed) {
        rmSync(socketPath, { force: true });
        server.close();
        return undefined;
      }
      attachServer = server;
      attachSocketPath = socketPath;
      return socketPath;
    } catch (error) {
      rmSync(socketPath, { force: true });
      server.close();
      throw error;
    }
  };

  const services = createDockerHostServices(
    input,
    channel,
    model,
    hostWorkspace && { ...hostWorkspace, prepareGitChange },
    ports,
    resetMounts,
    undefined,
    schedules,
    true,
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `Bridge registration failed: ${displayText(message)}\n`,
      );
    },
    openAttachServer,
    bridgeDir,
    (update) => {
      currentSessionId = update.sessionId;
    },
  );

  const readFromClient = async (
    request: Extract<EditorRequest, { kind: "read" }>,
    signal: AbortSignal,
  ): Promise<EditorResult> => {
    let prefill = request.prefill;
    while (
      !closed &&
      !signal.aborted &&
      attachClient &&
      !attachClient.destroyed
    ) {
      const submitted = (await askClient(
        { kind: "read", prefill, images: request.images },
        signal,
      )) as AttachSubmitted | null;
      if (closed || signal.aborted || !submitted) return null;
      let line: string;
      try {
        line = await translate(submitted.line);
      } catch (error) {
        if (closed || signal.aborted) return null;
        const failure = error as Error & { stderr?: string };
        sendToClient({
          type: "output",
          event: {
            type: "write",
            text: `Docker connection failed: ${displayText(failure.stderr?.trim() || failure.message)}\n`,
          },
        });
        prefill = "";
        continue;
      }
      if (line !== submitted.line) {
        return { line, attachments: [] };
      }
      return submitted;
    }
    return null;
  };

  const answer = async (
    request: EditorRequest,
    signal: AbortSignal,
  ): Promise<EditorResult> => {
    switch (request.kind) {
      case "read":
        return readFromClient(request, signal);
      case "choice":
      case "prepare_draft":
      case "models":
      case "effort":
      case "permission":
      case "retry":
      case "approval":
      case "question":
        return askClient(request, signal);
      case "git_change":
        return runApprovedGitChange(
          request.change,
          signal,
          prepareGitChange,
          async (approval, approvalSignal) =>
            (await askClient(
              { kind: "approval", request: approval },
              approvalSignal,
            )) === true,
        );
      case "schedule":
        return (
          schedules?.propose(
            request.sessionId,
            request.spec,
            request.requestId,
            async (review, approvalSignal) =>
              (await askClient(
                { kind: "approval", request: review },
                approvalSignal,
              )) === true,
            signal,
          ) ?? scheduleUnavailable()
        );
    }
  };

  const stop = () => {
    if (closed) return;
    closed = true;
    closeAttachServer();
    services.close();
  };

  const guestOutput = readline.createInterface({
    input: output,
    terminal: false,
    crlfDelay: Infinity,
  });
  guestOutput.once("close", () => {
    input.end();
    stop();
  });
  guestOutput.on("line", (line) => {
    if (closed) return;
    try {
      const message = channel.decode<ToHost>(line);
      if (!message) {
        if (attachClient) {
          sendToClient({
            type: "output",
            event: { type: "write", text: displayText(line) + "\n" },
          });
        }
        return;
      }
      if (services.handle(message)) return;
      switch (message.type) {
        case "state":
          sendToClient({ type: "state", state: message.state });
          break;
        case "view": {
          const pending = pendingViews.get(message.id);
          pendingViews.delete(message.id);
          if (pending && pending.socket === attachClient) {
            sendToClient({
              type: "view",
              id: pending.clientId,
              lines: message.lines.map(displayText),
              files: message.files,
              snapshot: message.snapshot,
            });
          }
          break;
        }
        case "output":
          sendToClient({ type: "output", event: message.event });
          break;
        case "editor": {
          if (dialogs.has(message.id)) break;
          const controller = new AbortController();
          dialogs.set(message.id, controller);
          void answer(message.request, controller.signal)
            .then(
              (result) =>
                services.answerEditor(message.id, message.request, result),
              () =>
                send(input, channel, {
                  type: "answer",
                  id: message.id,
                  result: null,
                }),
            )
            .finally(() => dialogs.delete(message.id));
          break;
        }
        case "cancel":
          dialogs.get(message.id)?.abort();
          break;
        case "notice":
          sendToClient({
            type: "notice",
            text: displayText(message.text),
            interrupted: message.interrupted,
          });
          break;
        case "history":
          sendToClient({
            type: "history",
            reset: message.reset,
            prompts: message.prompts,
            keepWithdrawnDrafts: message.keepWithdrawnDrafts,
          });
          break;
        case "draft":
          sendToClient({
            type: "draft",
            submissionId: message.submissionId,
            restore: message.restore,
          });
          break;
        case "graphs":
          sendToClient({ type: "graphs" });
          break;
        case "sketch_graph":
          sendToClient({ type: "sketch_graph" });
          break;
        case "worktree_changes":
          sendToClient({ type: "worktree_changes" });
          break;
        case "close":
          input.end();
          stop();
          break;
      }
    } catch {
      /* Ignore malformed display messages from guest processes. */
    }
  });

  const guestErrors = readline.createInterface({
    input: errors,
    terminal: false,
    crlfDelay: Infinity,
  });
  guestErrors.on("line", (line) => {
    const text = displayText(line);
    if (attachClient) {
      sendToClient({
        type: "output",
        event: { type: "write", text: text + "\n" },
      });
    } else {
      process.stderr.write(text + "\n");
    }
  });

  return () => {
    stop();
    guestOutput.close();
    guestErrors.close();
  };
}
