import { connect } from "node:net";
import { dockerDefaults } from "@axiom/settings";
import { emptySketchGraph } from "@axiom/harness";
import { readBridgeFrames } from "../../../bridge/src/protocol.ts";
import { loadRemoteChanges } from "../terminal/change_transport.ts";
import {
  ImageDraft,
  type DraftAttachment,
  type DraftSubmission,
} from "../terminal/image_input.ts";
import {
  InteractiveTerminal,
  LiveOutput,
} from "../terminal/interactive_input.ts";
import {
  AttachError,
  displayLabel,
  displayText,
  sanitizeAttachState,
  writeFrame,
  type AttachAction,
  type AttachChangeViewRequest,
  type AttachChildToolScope,
  type AttachDisconnectResult,
  type AttachEditorRequest,
  type AttachEditorResult,
  type AttachState,
  type AttachToClient,
  type AttachToHost,
  type AttachViewContent,
  type AttachViewRequest,
  type ConnectAttachedTerminalOptions,
} from "./tui_attach_protocol.ts";

const terminalDefaults = dockerDefaults.terminal;

/**
 * Connects a local TUI process to a running headless session's attach socket.
 * Exiting the TUI (`/exit`, `/quit`, `Ctrl+C` x2, or closing the terminal) detaches cleanly
 * without terminating the background host.
 */
export async function connectAttachedTerminal(
  socketPath: string,
  options: ConnectAttachedTerminalOptions = {},
): Promise<AttachDisconnectResult> {
  const timeoutMs = options.connectTimeoutMs ?? 5_000;
  const socket = connect(socketPath);

  let handshakeDone = false;
  let sessionId: string | undefined;
  let runtime: "local" | "docker" | undefined;
  let workspaceLabel: string | undefined;
  let terminal: InteractiveTerminal | undefined;
  let finished = false;
  let closed = false;

  const earlyLines: string[] = [];
  let onMessage: ((message: AttachToClient) => void) | null = null;

  const handshake = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!handshakeDone) {
        socket.destroy();
        reject(
          new AttachError(
            "HANDSHAKE_TIMEOUT",
            "Timed out waiting for background session to respond.",
          ),
        );
      }
    }, timeoutMs);
    timer.unref();

    const fail = (error: AttachError) => {
      if (handshakeDone) return;
      handshakeDone = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };

    const onAbort = () =>
      fail(new AttachError("CONNECT_FAILED", "Connection aborted."));
    options.signal?.addEventListener("abort", onAbort, { once: true });

    socket.once("error", (error) => {
      options.signal?.removeEventListener("abort", onAbort);
      fail(
        new AttachError(
          "CONNECT_FAILED",
          `Could not connect to background session: ${error.message}`,
          { cause: error },
        ),
      );
    });
    socket.once("close", () => {
      options.signal?.removeEventListener("abort", onAbort);
      fail(
        new AttachError(
          "CONNECT_FAILED",
          "Background session closed before completing attach handshake.",
        ),
      );
    });

    readBridgeFrames(socket, (line) => {
      if (!handshakeDone) {
        let msg: AttachToClient;
        try {
          msg = JSON.parse(line) as AttachToClient;
        } catch {
          fail(
            new AttachError(
              "PROTOCOL_ERROR",
              "Received malformed attach handshake frame.",
            ),
          );
          return;
        }
        if (msg.type === "attach_busy") {
          options.signal?.removeEventListener("abort", onAbort);
          fail(new AttachError("ALREADY_ATTACHED", msg.message));
          return;
        }
        if (msg.type !== "attach_ok") {
          options.signal?.removeEventListener("abort", onAbort);
          fail(
            new AttachError(
              "PROTOCOL_ERROR",
              `Unexpected attach handshake message: ${msg.type}`,
            ),
          );
          return;
        }
        handshakeDone = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        sessionId = msg.sessionId;
        runtime = msg.runtime;
        workspaceLabel = msg.workspaceLabel;
        resolve();
        return;
      }
      if (onMessage) {
        try {
          onMessage(JSON.parse(line) as AttachToClient);
        } catch {
          /* Ignore malformed display frames. */
        }
      } else {
        earlyLines.push(line);
      }
    });
  });

  await handshake;

  return new Promise<AttachDisconnectResult>((resolve) => {
    let state: AttachState = {
      header: "",
      status: "",
      queuedMessageCount: 0,
      directories: [],
      graphs: [],
    };
    const live = new LiveOutput(() => state.directories);
    const viewCache = new Map<
      string,
      { lines?: string[]; time: number; pending?: number }
    >();
    let pendingToolDetail:
      { id: number; resolve: (lines: readonly string[]) => void } | undefined;
    let pendingChanges:
      { id: number; resolve: (view: AttachViewContent) => void } | undefined;
    const dialogs = new Map<number, AbortController>();
    let id = 0;
    let reading = false;
    let draft = new ImageDraft();
    let previousLine = "";
    let nextSubmissionId = 0;
    let draftRecallRequested = false;
    const submittedDrafts = new Map<number, DraftSubmission>();
    let preparedDraft: { id: number; submission: DraftSubmission } | undefined;

    const sendToHost = (message: AttachToHost) => {
      if (!closed) writeFrame(socket, message);
    };

    const finish = (result: AttachDisconnectResult) => {
      if (finished) return;
      finished = true;
      closed = true;
      process.off("SIGTERM", onTerminate);
      process.off("SIGHUP", onTerminate);
      options.signal?.removeEventListener("abort", onExternalAbort);
      for (const dialog of dialogs.values()) dialog.abort();
      dialogs.clear();
      pendingChanges?.resolve({ lines: [] });
      pendingChanges = undefined;
      pendingToolDetail?.resolve([]);
      pendingToolDetail = undefined;
      terminal?.close();
      socket.destroy();
      resolve(result);
    };

    const detach = () => {
      if (finished) return;
      sendToHost({ type: "detach" });
      socket.end();
      finish({ reason: "detached", sessionId, runtime });
    };

    const onTerminate = () => detach();
    const onExternalAbort = () => detach();
    if (!options.terminalDevice) {
      process.on("SIGTERM", onTerminate);
      process.on("SIGHUP", onTerminate);
    }
    if (options.signal?.aborted) {
      detach();
      return;
    }
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const query = (request: AttachViewRequest): string[] | undefined => {
      if (closed) return [];
      const key = JSON.stringify(request);
      let entry = viewCache.get(key);
      if (!entry) {
        if (viewCache.size >= terminalDefaults.maxCachedViews)
          viewCache.delete(viewCache.keys().next().value!);
        entry = { time: 0 };
        viewCache.set(key, entry);
      }
      if (
        entry.pending === undefined &&
        Date.now() - entry.time >= terminalDefaults.viewRefreshIntervalMs
      ) {
        entry.pending = ++id;
        sendToHost({ type: "view", id, request });
      }
      return entry.lines;
    };

    const queryChanges = (request: AttachChangeViewRequest) =>
      new Promise<AttachViewContent>((resolveView) => {
        if (closed || !state.canLoadChanges) {
          resolveView({ lines: [] });
          return;
        }
        const requestId = ++id;
        pendingChanges?.resolve({ lines: [] });
        pendingChanges = { id: requestId, resolve: resolveView };
        sendToHost({ type: "view", id: requestId, request });
      });

    const loadChanges = () => loadRemoteChanges(queryChanges);

    const queryToolDetail = (
      index: number,
      formatted: boolean,
      scope?: AttachChildToolScope,
    ) =>
      new Promise<readonly string[]>((resolveDetail) => {
        if (closed) {
          resolveDetail([]);
          return;
        }
        const requestId = ++id;
        pendingToolDetail?.resolve([]);
        pendingToolDetail = { id: requestId, resolve: resolveDetail };
        sendToHost({
          type: "view",
          id: requestId,
          request: { kind: "tool_detail", index, formatted, scope },
        });
      });

    const sendAction = (action: AttachAction) =>
      sendToHost({ type: "action", action });
    const setGraphConcurrency = (slots: number) =>
      sendToHost({ type: "graph_concurrency", slots });

    terminal = new InteractiveTerminal(
      live,
      {
        header: () => {
          if (!state.header) return workspaceLabel || "Attaching…";
          if (workspaceLabel && state.header.includes(" · ")) {
            return displayLabel(
              workspaceLabel + state.header.slice(state.header.indexOf(" · ")),
            );
          }
          return displayLabel(state.header);
        },
        sessionTitle: () => state.sessionTitle,
        planningMode: () => state.planningMode === true,
        worktreeStarting: () => state.worktreeStarting === true,
        sketchGraph: () => state.sketchGraph ?? emptySketchGraph,
        status: () => displayText(state.status),
        queuedMessageCount: () => state.queuedMessageCount,
        tasks: (width) => query({ kind: "tasks", width }) ?? [],
        graphStatus: (width) => query({ kind: "graphs", width }) ?? [],
        graphPanel: {
          graphs: () => state.graphs,
          get slotLimit() {
            return state.slots;
          },
          get setSlotLimit() {
            return state.canSetGraphConcurrency
              ? setGraphConcurrency
              : undefined;
          },
          childLines: (graph, task, width, view, messageId) =>
            query({
              kind: "task",
              graph: graph.id,
              task: task.id,
              width,
              view,
              messageId,
            }) ?? [],
          toolHistory: {
            list: () => query({ kind: "tool_list" }),
            detail: queryToolDetail,
          },
          childToolHistory: (graph, task, retryId) => {
            const scope = { graph: graph.id, task: task.id, retryId };
            return {
              list: () => query({ kind: "tool_list", scope }),
              detail: (index, formatted) =>
                queryToolDetail(index, formatted, scope),
            };
          },
          get loadChanges() {
            return state.canLoadChanges ? loadChanges : undefined;
          },
        },
        onEscape: () => {
          draftRecallRequested = true;
          sendAction("onEscape");
        },
        onCtrlC: () => {
          sendAction("onCtrlC");
          return "";
        },
        onExit: detach,
        exitActionLabel: () => "exit TUI",
        onSendQueuedNow: () => {
          sendAction("onSendQueuedNow");
          return "";
        },
      },
      options.terminalDevice,
    );

    const read = async (
      request: Extract<AttachEditorRequest, { kind: "read" | "choice" }>,
    ): Promise<AttachEditorResult> => {
      if (reading || !terminal) return null;
      reading = true;
      try {
        if (request.kind === "choice") {
          live.write(displayText(request.prompt) + "\n");
          return await terminal.read(new ImageDraft(), "", false);
        }
        let prefill = request.prefill === previousLine ? previousLine : "";
        if (!prefill) draft = new ImageDraft();
        while (!closed) {
          const submitted = await terminal.read(draft, prefill, request.images);
          if (closed || submitted === null) return null;
          const trimmed = submitted.trim();
          if (trimmed === "/exit" || trimmed === "/quit") {
            detach();
            return null;
          }
          let attachments: DraftAttachment[];
          try {
            attachments = await draft.attachments(submitted);
          } catch (error) {
            terminal.showNotice(displayText((error as Error).message));
            prefill = draft.removeFailedMarkers(submitted);
            continue;
          }
          previousLine = submitted;
          if (!trimmed || /^\/[A-Za-z][\w-]*(?:\s|$)/.test(trimmed))
            return { line: submitted, attachments };
          const submissionId = ++nextSubmissionId;
          submittedDrafts.set(submissionId, { line: submitted, attachments });
          if (submittedDrafts.size > terminalDefaults.maxSubmittedDrafts)
            submittedDrafts.delete(submittedDrafts.keys().next().value!);
          return { line: submitted, attachments, submissionId };
        }
        return null;
      } finally {
        reading = false;
      }
    };

    const answer = async (
      request: AttachEditorRequest,
      signal: AbortSignal,
    ): Promise<AttachEditorResult> => {
      if (!terminal) return null;
      switch (request.kind) {
        case "read":
        case "choice":
          return read(request);
        case "prepare_draft": {
          const submission = submittedDrafts.get(request.submissionId);
          if (!draftRecallRequested || !submission) return false;
          draftRecallRequested = false;
          preparedDraft = { id: request.submissionId, submission };
          return true;
        }
        case "models":
        case "effort":
        case "permission":
          return terminal.selectOption(
            request.kind,
            request.ids,
            request.currentId,
            signal,
          );
        case "retry":
          return terminal.confirmRetry();
        case "approval":
          return terminal.requestApproval(request.request, signal);
        case "question":
          return terminal.requestUserInput(request.questions, signal);
      }
    };

    const handleHostMessage = (message: AttachToClient) => {
      if (closed || !terminal) return;
      switch (message.type) {
        case "state": {
          state = sanitizeAttachState(message.state);
          if (!state.canLoadChanges) {
            pendingChanges?.resolve({ lines: [] });
            pendingChanges = undefined;
          }
          live.requestRender();
          break;
        }
        case "view": {
          if (pendingToolDetail?.id === message.id) {
            const { resolve: resolveDetail } = pendingToolDetail;
            pendingToolDetail = undefined;
            resolveDetail(message.lines.map(displayText));
            break;
          }
          if (pendingChanges?.id === message.id) {
            const lines = message.lines.map((line) =>
              displayText(line).replace(/\n/g, " "),
            );
            const files = message.files?.map(({ label, kind }) => ({
              label: displayLabel(label),
              kind,
            }));
            const { resolve: resolveView } = pendingChanges;
            pendingChanges = undefined;
            resolveView({ lines, files, snapshot: message.snapshot });
            break;
          }
          const entry = [...viewCache.values()].find(
            (item) => item.pending === message.id,
          );
          if (entry) {
            entry.lines = message.lines.map(displayText);
            entry.time = Date.now();
            entry.pending = undefined;
            live.requestRender();
          }
          break;
        }
        case "output": {
          const { event } = message;
          switch (event.type) {
            case "write":
              live.write(displayText(event.text));
              break;
            case "markdown":
              live.writeMarkdown(displayText(event.text));
              break;
            case "preview_delta":
              live.updateResponsePreview(displayText(event.text), event.kind);
              break;
            case "summary":
              live.updateResponsePreview(displayText(event.text));
              break;
            case "entry":
              live.beginConversationEntry();
              break;
            case "clear":
              viewCache.clear();
              live.clear();
              break;
            case "refresh":
              live.requestRender();
              break;
          }
          break;
        }
        case "editor": {
          if (dialogs.has(message.id)) break;
          const controller = new AbortController();
          dialogs.set(message.id, controller);
          void answer(message.request, controller.signal)
            .then(
              (result) =>
                sendToHost({
                  type: "answer",
                  id: message.id,
                  result,
                }),
              () =>
                sendToHost({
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
          if (message.interrupted)
            terminal.interrupt(displayText(message.text));
          else if (message.text) terminal.showNotice(displayText(message.text));
          break;
        case "history":
          if (message.reset) {
            pendingChanges?.resolve({ lines: [] });
            pendingChanges = undefined;
            if (!message.keepWithdrawnDrafts) {
              submittedDrafts.clear();
              preparedDraft = undefined;
              draftRecallRequested = false;
            }
            terminal.resetPromptHistory(
              message.prompts,
              message.keepWithdrawnDrafts,
            );
          } else {
            for (const prompt of message.prompts)
              terminal.rememberPrompt(prompt);
          }
          break;
        case "draft":
          submittedDrafts.delete(message.submissionId);
          if (preparedDraft && preparedDraft.id === message.submissionId) {
            if (message.restore === true)
              terminal.restoreDraft(preparedDraft.submission);
            preparedDraft = undefined;
          }
          break;
        case "graphs":
          terminal.openGraphs();
          break;
        case "sketch_graph":
          terminal.openSketchGraph();
          break;
        case "worktree_changes":
          terminal.openChanges();
          break;
        case "close":
          finish({
            reason: "host_closed",
            sessionId,
            runtime,
            message: message.reason,
          });
          break;
      }
    };

    onMessage = handleHostMessage;
    for (const line of earlyLines.splice(0)) {
      try {
        handleHostMessage(JSON.parse(line) as AttachToClient);
      } catch {
        /* Ignore malformed buffered frames. */
      }
    }

    socket.on("close", () =>
      finish({ reason: "host_closed", sessionId, runtime }),
    );
    socket.on("error", () =>
      finish({ reason: "host_closed", sessionId, runtime }),
    );
  });
}
