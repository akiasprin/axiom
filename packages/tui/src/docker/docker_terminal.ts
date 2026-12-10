import { once } from "node:events";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Terminal } from "@earendil-works/pi-tui";
import { emptySketchGraph, type TaskGraphSnapshot } from "@axiom/harness";
import type { ScheduleHost } from "../app/schedule_host.ts";
import { sshDisplayText } from "../ssh/protocol.ts";
import type { PreparedGitChange } from "./git_change_host.ts";
import type { DockerModelHost } from "./docker_model.ts";
import type { DockerPortHost } from "./docker_ports.ts";
import {
  loadRemoteChanges,
  type ChangeViewContent as ViewContent,
  type ChangeViewRequest,
} from "../terminal/change_transport.ts";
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
  createDockerHostServices,
  displayLabel,
  displayText,
  framePrefix,
  hostChannel,
  maxFrameChars,
  runApprovedGitChange,
  scheduleUnavailable,
  send,
  terminalDefaults,
  type Action,
  type ChildToolScope,
  type DockerHostWorkspace,
  type EditorRequest,
  type EditorResult,
  type FrameChannel,
  type State,
  type ToHost,
  type ViewRequest,
} from "./docker_terminal_protocol.ts";

export {
  FrameChannel,
  hostChannel,
  send,
  type ToGuest,
  type ToHost,
} from "./docker_terminal_protocol.ts";
export { DockerGuestTerminal } from "./docker_guest_terminal.ts";
export { connectDockerAttachHost } from "./docker_attach_host.ts";

/** Split authenticated terminal messages from plain output, including unterminated prompts. */
export function watchDockerOutput(
  output: Readable,
  channel: FrameChannel,
  handle: (message: ToHost) => boolean,
  display: (text: string) => void,
  stop: () => void,
): () => void {
  let frame = "";
  const onData = (chunk: string) => {
    let cursor = 0;
    while (cursor < chunk.length) {
      if (!frame) {
        const start = chunk.indexOf(framePrefix, cursor);
        if (start === -1) {
          display(chunk.slice(cursor));
          return;
        }
        if (start > cursor) display(chunk.slice(cursor, start));
        frame = framePrefix;
        cursor = start + 1;
      }
      const newline = chunk.indexOf("\n", cursor);
      const nextMarker = chunk.indexOf(framePrefix, cursor);
      if (nextMarker !== -1 && (newline === -1 || nextMarker < newline)) {
        display(displayText(frame + chunk.slice(cursor, nextMarker)));
        frame = "";
        cursor = nextMarker;
        continue;
      }
      const last = newline === -1 ? chunk.length : newline;
      frame += chunk.slice(cursor, last);
      if (newline === -1 && frame.length <= maxFrameChars) return;
      const message = channel.decode<ToHost>(frame);
      if (!message || !handle(message))
        display(displayText(frame) + (newline === -1 ? "" : "\n"));
      frame = "";
      cursor = last + 1;
    }
  };
  const onEnd = () => {
    if (frame) display(displayText(frame));
    frame = "";
    stop();
  };
  output.setEncoding("utf8").on("data", onData).once("end", onEnd);
  return () => {
    output.off("data", onData).off("end", onEnd);
    onEnd();
  };
}

/** Plain CLI output can end at a partial line, such as the prompt before a submitted command. */
export function connectDockerPipe(
  output: Readable,
  input: Writable,
  model: DockerModelHost,
  display = (text: string) => process.stdout.write(text),
  hostWorkspace?: DockerHostWorkspace,
  ports?: DockerPortHost,
  resetMounts?: () => Promise<void>,
  remote = false,
  onBridgeError: (error: unknown) => void = (error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `Bridge registration failed: ${displayText(message)}\n`,
    );
  },
) {
  const channel = hostChannel(input);
  let ended = false;
  let resolveNewSession: (() => void) | undefined;
  const newSessionDone = () => {
    resolveNewSession?.();
    resolveNewSession = undefined;
  };
  const services = createDockerHostServices(
    input,
    channel,
    model,
    hostWorkspace,
    ports,
    resetMounts,
    newSessionDone,
    undefined,
    !remote,
    onBridgeError,
  );
  const stop = () => {
    ended = true;
    newSessionDone();
    services.close();
  };
  const close = watchDockerOutput(
    output,
    channel,
    (message) => {
      if (message.type !== "close") return services.handle(message);
      stop();
      return true;
    },
    display,
    stop,
  );
  return {
    async writeLine(line: string, signal: AbortSignal) {
      if (ended || signal.aborted) return;
      // The next piped /connect must belong to the new conversation's mount scope.
      const switched =
        line.trim() === "/new"
          ? new Promise<void>((resolve) => {
              resolveNewSession = resolve;
            })
          : undefined;
      if (!send(input, channel, { type: "input_line", line })) {
        await once(input, "drain", { signal }).catch((error) => {
          if (
            !signal.aborted &&
            (error as NodeJS.ErrnoException).code !== "EPIPE"
          )
            throw error;
        });
      }
      await switched;
    },
    finishInput: () => {
      send(input, channel, { type: "input_eof" });
    },
    close,
  };
}

/** Return only genuine host editor submissions to the launcher's path translator. */
export function connectDockerTerminal(
  output: Readable,
  errors: Readable,
  input: Writable,
  workspaceLabel: string,
  translate: (line: string) => Promise<string>,
  model: DockerModelHost,
  /** Validates a container request against the host's mounts; undefined disables Git changes. */
  prepareGitChange?: (change: unknown) => PreparedGitChange,
  terminalDevice?: Terminal,
  hostWorkspace?: DockerHostWorkspace,
  ports?: DockerPortHost,
  resetMounts?: () => Promise<void>,
  createSchedules?: (onDue: (sessionId: string) => void) => ScheduleHost,
  remote = false,
): () => void {
  const safeText = remote ? sshDisplayText : displayText;
  const safeLabel = remote
    ? (text: string) => displayLabel(sshDisplayText(text))
    : displayLabel;
  const channel = hostChannel(input);
  let closed = false;
  const schedules = createSchedules?.((sessionId) => {
    if (!closed) send(input, channel, { type: "schedule_due", sessionId });
  });
  let state: State = {
    header: "",
    status: "",
    queuedMessageCount: 0,
    directories: [],
    graphs: [],
  };
  let sessionConfigured = false;
  const live = new LiveOutput(() => state.directories);
  const viewCache = new Map<
    string,
    { lines?: string[]; time: number; pending?: number; pendingSince?: number }
  >();
  let pendingToolDetail:
    | {
        id: number;
        resolve: (lines: readonly string[]) => void;
        timer: NodeJS.Timeout;
      }
    | undefined;
  let pendingChanges:
    | {
        id: number;
        resolve: (view: ViewContent) => void;
        timer: NodeJS.Timeout;
      }
    | undefined;
  const settlePendingChanges = (value: ViewContent) => {
    const current = pendingChanges;
    if (!current) return;
    clearTimeout(current.timer);
    pendingChanges = undefined;
    current.resolve(value);
  };
  const settlePendingToolDetail = (value: readonly string[]) => {
    const current = pendingToolDetail;
    if (!current) return;
    clearTimeout(current.timer);
    pendingToolDetail = undefined;
    current.resolve(value);
  };
  const dialogs = new Map<number, AbortController>();
  const diagnostics: string[] = [];
  let id = 0;
  let usingEditor = false;
  const reportDiagnostic = (text: string) => {
    if (closed || !usingEditor) {
      process.stderr.write(text + "\n");
      return;
    }
    live.write(text + "\n");
    diagnostics.push(text);
    if (diagnostics.length > terminalDefaults.maxDiagnosticLines)
      diagnostics.shift();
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
    !remote,
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      reportDiagnostic(`Bridge registration failed: ${safeText(message)}`);
    },
  );
  let reading = false;
  let draft = new ImageDraft();
  let previousLine = "";
  let nextSubmissionId = 0;
  let draftRecallRequested = false;
  const submittedDrafts = new Map<number, DraftSubmission>();
  let preparedDraft: { id: number; submission: DraftSubmission } | undefined;
  const query = (request: ViewRequest): string[] | undefined => {
    if (closed) return [];
    const key = JSON.stringify(request);
    let entry = viewCache.get(key);
    if (!entry) {
      if (viewCache.size >= terminalDefaults.maxCachedViews)
        viewCache.delete(viewCache.keys().next().value!);
      entry = { time: 0 };
      viewCache.set(key, entry);
    }
    const now = Date.now();
    if (
      entry.pending !== undefined &&
      entry.pendingSince !== undefined &&
      now - entry.pendingSince >= terminalDefaults.viewTimeoutMs
    ) {
      entry.pending = undefined;
      entry.pendingSince = undefined;
    }
    if (
      entry.pending === undefined &&
      now - entry.time >= terminalDefaults.viewRefreshIntervalMs
    ) {
      entry.pending = ++id;
      entry.pendingSince = now;
      send(input, channel, { type: "view", id, request });
    }
    return entry.lines;
  };
  const queryChanges = (request: ChangeViewRequest) =>
    new Promise<ViewContent>((resolve) => {
      if (closed || !state.canLoadChanges) {
        resolve({ lines: [] });
        return;
      }
      const requestId = ++id;
      settlePendingChanges({ lines: [] });
      const timer = setTimeout(() => {
        if (pendingChanges?.id === requestId)
          settlePendingChanges({ lines: [] });
      }, terminalDefaults.viewTimeoutMs);
      timer.unref?.();
      pendingChanges = { id: requestId, resolve, timer };
      send(input, channel, { type: "view", id: requestId, request });
    });
  const loadChanges = () => loadRemoteChanges(queryChanges);
  const queryToolDetail = (
    index: number,
    formatted: boolean,
    scope?: ChildToolScope,
  ) =>
    new Promise<readonly string[]>((resolve) => {
      if (closed) {
        resolve([]);
        return;
      }
      const requestId = ++id;
      settlePendingToolDetail([]);
      const timer = setTimeout(() => {
        if (pendingToolDetail?.id === requestId) settlePendingToolDetail([]);
      }, terminalDefaults.viewTimeoutMs);
      timer.unref?.();
      pendingToolDetail = { id: requestId, resolve, timer };
      send(input, channel, {
        type: "view",
        id: requestId,
        request: { kind: "tool_detail", index, formatted, scope },
      });
    });
  const action = (action: Action) =>
    send(input, channel, { type: "action", action });
  const setGraphConcurrency = (slots: number) =>
    send(input, channel, { type: "graph_concurrency", slots });
  const terminal = new InteractiveTerminal(
    live,
    {
      header: () =>
        state.header
          ? safeLabel(
              workspaceLabel + state.header.slice(state.header.indexOf(" · ")),
            )
          : remote
            ? workspaceLabel
            : "Starting Docker…",
      sessionTitle: () => state.sessionTitle,
      planningMode: () => state.planningMode === true,
      worktreeStarting: () => state.worktreeStarting === true,
      sketchGraph: () => state.sketchGraph ?? emptySketchGraph,
      status: () => safeText(state.status),
      queuedMessageCount: () => state.queuedMessageCount,
      tasks: (width) => query({ kind: "tasks", width }) ?? [],
      graphStatus: (width) => query({ kind: "graphs", width }) ?? [],
      graphPanel: {
        graphs: () => state.graphs,
        get slotLimit() {
          return state.slots;
        },
        get setSlotLimit() {
          return state.canSetGraphConcurrency ? setGraphConcurrency : undefined;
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
        action("onEscape");
      },
      onCtrlC: () => {
        action("onCtrlC");
        return "";
      },
      onExit: () => {
        action("onExit");
        if (!remote) input.end();
        stop();
      },
      exitSavesSession: () => sessionConfigured,
      onSendQueuedNow: () => {
        action("onSendQueuedNow");
        return "";
      },
    },
    terminalDevice,
  );

  const read = async (
    request: Extract<EditorRequest, { kind: "read" | "choice" }>,
  ): Promise<EditorResult> => {
    if (reading) return null;
    reading = true;
    try {
      if (request.kind === "choice") {
        live.write(safeText(request.prompt) + "\n");
        return await terminal.read(new ImageDraft(), "", false);
      }
      // Only restore text the host has actually submitted. Guest output cannot prefill a host mount command.
      let prefill = request.prefill === previousLine ? previousLine : "";
      if (!prefill) draft = new ImageDraft();
      while (!closed) {
        const submitted = await terminal.read(
          draft,
          prefill,
          request.images && !remote,
        );
        if (closed || submitted === null) return null;
        let line: string;
        try {
          line = await translate(submitted);
        } catch (error) {
          if (closed) return null;
          const failure = error as Error & { stderr?: string };
          live.write(
            `Docker connection failed: ${safeText(failure.stderr?.trim() || failure.message)}\n`,
          );
          prefill = "";
          continue;
        }
        let attachments: DraftAttachment[];
        try {
          attachments =
            line === submitted && !remote ? await draft.attachments(line) : [];
        } catch (error) {
          terminal.showNotice(safeText((error as Error).message));
          prefill = draft.removeFailedMarkers(submitted);
          continue;
        }
        previousLine = line === submitted ? submitted : "";
        if (
          !previousLine.trim() ||
          /^\/[A-Za-z][\w-]*(?:\s|$)/.test(previousLine.trim())
        )
          return { line, attachments };
        // The host retains only genuine prompt submissions, including those still queued in the guest.
        const submissionId = ++nextSubmissionId;
        submittedDrafts.set(submissionId, { line, attachments });
        if (submittedDrafts.size > terminalDefaults.maxSubmittedDrafts)
          submittedDrafts.delete(submittedDrafts.keys().next().value!);
        return { line, attachments, submissionId };
      }
      return null;
    } finally {
      reading = false;
    }
  };

  const answer = async (
    request: EditorRequest,
    signal: AbortSignal,
  ): Promise<EditorResult> => {
    usingEditor = true;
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
      case "git_change":
        return runApprovedGitChange(
          request.change,
          signal,
          prepareGitChange,
          (approval, approvalSignal) =>
            terminal.requestApproval(approval, approvalSignal),
        );
      case "schedule":
        return (
          schedules?.propose(
            request.sessionId,
            request.spec,
            request.requestId,
            (review, approvalSignal) =>
              terminal.requestApproval(review, approvalSignal),
            signal,
          ) ?? scheduleUnavailable()
        );
    }
  };
  const stop = () => {
    if (closed) return;
    closed = true;
    services.close();
    for (const dialog of dialogs.values()) dialog.abort();
    settlePendingChanges({ lines: [] });
    settlePendingToolDetail([]);
    terminal.close();
    if (diagnostics.length)
      process.stderr.write(diagnostics.splice(0).join("\n") + "\n");
  };
  const guestOutput = readline.createInterface({
    input: output,
    terminal: false,
    crlfDelay: Infinity,
  });
  guestOutput.once("close", () => {
    if (!remote) input.end();
    stop();
  });
  guestOutput.on("line", (line) => {
    if (closed) return;
    try {
      const message = channel.decode<ToHost>(line);
      if (!message) {
        // Plain output, or a frame without a valid signature, which stays visible as text.
        live.write(safeText(line) + "\n");
        return;
      }
      if (services.handle(message)) return;
      switch (message.type) {
        case "state": {
          const {
            header,
            sessionTitle,
            planningMode,
            status,
            queuedMessageCount,
            directories,
            graphs,
            sketchGraph,
            slots,
            canSetGraphConcurrency,
          } = message.state;
          state = {
            header: safeLabel(header),
            status: safeText(status),
            planningMode: planningMode === true,
            directories: directories.map(safeLabel),
            sessionTitle:
              typeof sessionTitle === "string"
                ? safeLabel(sessionTitle)
                : undefined,
            queuedMessageCount:
              Number.isSafeInteger(queuedMessageCount) && queuedMessageCount > 0
                ? queuedMessageCount
                : 0,
            slots: Number.isSafeInteger(slots) ? slots : undefined,
            canSetGraphConcurrency: canSetGraphConcurrency === true,
            worktreeStarting: message.state.worktreeStarting === true,
            canLoadChanges: message.state.canLoadChanges === true,
            sketchGraph,
            graphs: graphs.map((graph) => ({
              ...graph,
              id: safeLabel(graph.id),
              status: safeLabel(graph.status) as TaskGraphSnapshot["status"],
              tasks: graph.tasks.map((task) => ({
                ...task,
                id: safeLabel(task.id),
                goal: safeLabel(task.goal),
                dependsOn: task.dependsOn.map(safeLabel),
              })),
            })),
          };
          sessionConfigured = true;
          if (!state.canLoadChanges) settlePendingChanges({ lines: [] });
          live.requestRender();
          break;
        }
        case "view": {
          if (pendingToolDetail?.id === message.id) {
            settlePendingToolDetail(message.lines.map(safeText));
            break;
          }
          if (pendingChanges?.id === message.id) {
            const lines = message.lines.map((line) =>
              safeText(line).replace(/\n/g, " "),
            );
            const files = message.files?.map(({ label, kind }) => ({
              label: safeLabel(label),
              kind,
            }));
            settlePendingChanges({ lines, files, snapshot: message.snapshot });
            break;
          }
          const entry = [...viewCache.values()].find(
            (item) => item.pending === message.id,
          );
          if (entry) {
            entry.lines = message.lines.map(safeText);
            entry.time = Date.now();
            entry.pending = undefined;
            entry.pendingSince = undefined;
            live.requestRender();
          }
          break;
        }
        case "output": {
          const { event } = message;
          switch (event.type) {
            case "write":
              live.write(safeText(event.text));
              break;
            case "markdown":
              live.writeMarkdown(safeText(event.text));
              break;
            case "preview_delta":
              live.updateResponsePreview(safeText(event.text), event.kind);
              break;
            case "summary":
              live.updateResponsePreview(safeText(event.text));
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
          if (message.interrupted) terminal.interrupt(safeText(message.text));
          else if (message.text) terminal.showNotice(safeText(message.text));
          break;
        case "history":
          if (message.reset) {
            settlePendingChanges({ lines: [] });
            if (!message.keepWithdrawnDrafts) {
              submittedDrafts.clear();
              preparedDraft = undefined;
              draftRecallRequested = false;
            }
            terminal.resetPromptHistory(
              message.prompts,
              message.keepWithdrawnDrafts,
            );
          } else
            for (const prompt of message.prompts)
              terminal.rememberPrompt(prompt);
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
          if (!remote) input.end();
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
    reportDiagnostic(safeText(line));
  });
  return () => {
    stop();
    guestOutput.close();
    guestErrors.close();
  };
}
