import readline from "node:readline";
import { PassThrough, type Readable, type Writable } from "node:stream";
import {
  taskGraphDefaults,
  terminalDefaults as sharedTerminalDefaults,
} from "@axiom/settings";
import {
  resolvePermissions,
  type InputContent,
  type PermissionMode,
  type ToolApprovalRequest,
  type UserInputQuestion,
  type UserInputResult,
} from "@axiom/core";
import type {
  ScheduleClient,
  ScheduleOperation,
  ScheduleReply,
} from "@axiom/harness/schedules";
import type { GitChangeRequest, GitChangeResult } from "@axiom/harness/tools";
import type { BridgeIpcRequest } from "../../../bridge/src/protocol.ts";
import type { BridgeExternalTransport } from "../app/bridge_host.ts";
import { createDockerModelClient } from "./docker_model.ts";
import { createDockerPortClient } from "./docker_ports.ts";
import {
  WorktreeChangeViews,
  type ChangeViewContent as ViewContent,
} from "../terminal/change_transport.ts";
import type { ImageDraft } from "../terminal/image_input.ts";
import {
  LiveOutput,
  type InteractiveInputOptions,
  type OptionPickerKind,
} from "../terminal/interactive_input.ts";
import {
  FrameChannel,
  interrupted,
  isPermissionRequest,
  promptText,
  scheduleUnavailable,
  send,
  terminalDefaults,
  type EditorRequest,
  type EditorResult,
  type HostRequest,
  type ScheduleResponse,
  type State,
  type Submitted,
  type ToGuest,
  type ToHost,
  type ViewRequest,
} from "./docker_terminal_protocol.ts";

/** The container owns the session and agent. It delegates UI interactions over the Docker pipes. */
export class DockerGuestTerminal {
  private readonly inputStream: Readable;
  private readonly outputStream: Writable;
  private readonly input: readline.Interface;
  private readonly pending = new Map<number, (value: EditorResult) => void>();
  private readonly pendingEditorIds = new Set<number>();
  private readonly pendingSchedules = new Map<
    number,
    (response: ScheduleResponse) => void
  >();
  private readonly scheduleDueListeners = new Set<
    (sessionId: string) => void
  >();
  private scheduleSessionId?: string;
  private nextId = 0;
  private closed = false;
  private headlessUiMode = false;
  private autoApprove = false;
  private uiAttached = true;
  private uiAttachmentHandlers: {
    onAttach: () => void;
    onDetach: () => void;
  } | null = null;
  private pushState?: () => void;
  private options: InteractiveInputOptions = {};
  private stateTimer?: NodeJS.Timeout;
  private lastState = "";
  private readonly changes = new WorktreeChangeViews();
  private worktreeStarting = false;
  private canLoadChanges = false;
  private readonly channel = new FrameChannel("guest-to-host");
  /** Frames written before the host's key arrives; the host sends it first, so this stays short. */
  private early: ToHost[] = [];
  lastSubmissionId: number | undefined;
  readonly plainInput = new PassThrough();
  private readonly model = createDockerModelClient((frame) =>
    this.write(frame),
  );
  readonly modelTransport = this.model.transport;
  readonly closeModelSession = this.model.closeSession;
  private readonly ports = createDockerPortClient((frame) => this.write(frame));
  readonly requestPort = this.ports.request;
  readonly schedules: ScheduleClient = {
    request: (sessionId, operation) =>
      this.requestSchedule(sessionId, operation),
    propose: async (sessionId, spec, requestId, signal) => {
      const result = await this.ask(
        { kind: "schedule", sessionId, spec, requestId },
        signal,
      );
      if (result && typeof result === "object" && "status" in result) {
        if (
          result.status === "created" &&
          typeof result.id === "string" &&
          (result.nextAt === undefined || typeof result.nextAt === "string")
        )
          return result;
        if (
          (result.status === "declined" ||
            result.status === "unavailable" ||
            result.status === "outcome_unknown") &&
          typeof result.reason === "string"
        )
          return { status: result.status, reason: result.reason };
      }
      return scheduleUnavailable("Schedule approval was interrupted.");
    },
    onDue: (listener) => {
      this.scheduleDueListeners.add(listener);
      return () => {
        this.scheduleDueListeners.delete(listener);
      };
    },
  };
  private readonly bridgeReqHandlers = new Set<
    (clientId: string, req: BridgeIpcRequest) => void
  >();
  readonly bridgeTransport: BridgeExternalTransport = {
    register: (payload) => this.write({ type: "bridge_register", payload }),
    send: (message, clientId) =>
      this.write({ type: "bridge_msg", clientId, message }),
    setTuiAttached: (tuiAttached) =>
      this.write({ type: "bridge_tui_attached", tuiAttached }),
    updateSession: (update) =>
      this.write({ type: "bridge_session_update", ...update }),
    onRequest: (handler) => {
      this.bridgeReqHandlers.add(handler);
      return () => {
        this.bridgeReqHandlers.delete(handler);
      };
    },
  };

  readonly output = new LiveOutput(undefined, (event) => {
    if (this.headlessUiMode && !this.uiAttached) return;
    if (event.type !== "refresh") this.write({ type: "output", event });
    else if (
      this.worktreeStarting !== (this.options.worktreeStarting?.() === true) ||
      this.canLoadChanges !== Boolean(this.options.graphPanel?.loadChanges)
    )
      this.pushState?.();
  });

  constructor(
    inputStream: Readable = process.stdin,
    outputStream: Writable = process.stdout,
  ) {
    this.inputStream = inputStream;
    this.outputStream = outputStream;
    this.input = readline.createInterface({
      input: inputStream,
      terminal: false,
      crlfDelay: Infinity,
    });
    this.input.on("close", () => this.close());
    this.input.on("line", (line) => {
      if (this.channel.acceptKey(line)) {
        for (const message of this.early.splice(0)) {
          if (
            message.type === "schedule_request" &&
            !this.pendingSchedules.has(message.id)
          )
            continue;
          send(this.outputStream, this.channel, message);
        }
        return;
      }
      const message = this.channel.decode<ToGuest>(line);
      if (!message) return;
      switch (message.type) {
        case "model_head":
        case "model_chunk":
        case "model_websocket_event":
        case "model_end":
        case "model_error":
          this.model.receive(message);
          break;
        case "port_reply":
          this.ports.receive(message);
          break;
        case "schedule_reply":
          this.pendingSchedules.get(message.id)?.(message);
          break;
        case "schedule_due":
          if (
            this.scheduleSessionId &&
            message.sessionId === this.scheduleSessionId
          )
            for (const listener of this.scheduleDueListeners)
              listener(message.sessionId);
          break;
        case "input_line":
          if (!this.plainInput.writableEnded)
            this.plainInput.write(`${message.line}\n`);
          break;
        case "input_eof":
          this.plainInput.end();
          break;
        case "answer":
          this.pending.get(message.id)?.(message.result);
          break;
        case "view":
          void this.view(message.id, message.request)
            .catch(() => ({ lines: [] }))
            .then((view) => {
              if (!this.closed)
                this.write({ type: "view", id: message.id, ...view });
            });
          break;
        case "graph_concurrency": {
          const { slots } = message;
          const { minSlots, maxSlots } = taskGraphDefaults;
          if (
            Number.isSafeInteger(slots) &&
            slots >= minSlots &&
            slots <= maxSlots
          )
            this.options.graphPanel?.setSlotLimit?.(slots);
          break;
        }
        case "action": {
          const handler = this.options[message.action];
          if (message.action === "onExit" && !handler) this.close();
          const notice = handler?.();
          if (notice)
            this.write({
              type: "notice",
              text: notice,
              interrupted: message.action === "onEscape",
            });
          break;
        }
        case "ui_attach":
          this.uiAttached = true;
          this.lastState = "";
          this.pushState?.();
          this.uiAttachmentHandlers?.onAttach();
          break;
        case "ui_detach":
          this.uiAttached = false;
          this.changes.reset();
          this.lastState = "";
          for (const editorId of [...this.pendingEditorIds]) {
            this.pendingEditorIds.delete(editorId);
            this.pending.get(editorId)?.(null);
          }
          this.uiAttachmentHandlers?.onDetach();
          break;
        case "bridge_req":
          for (const handler of this.bridgeReqHandlers)
            handler(message.clientId, message.req);
          break;
      }
    });
  }

  setHeadlessUiMode(headless: boolean): void {
    this.headlessUiMode = headless;
    this.uiAttached = !headless;
  }

  /** Check the host saw this user command before changing the session journal or tools. */
  async checkBypassCommand(bridgeRequestId?: string): Promise<() => void> {
    const id = ++this.nextId;
    const result = await this.requestHost(
      { type: "check_bypass_command", bridgeRequestId },
      AbortSignal.timeout(terminalDefaults.permissionCheckTimeoutMs),
      id,
    );
    if (result !== true)
      throw new Error(
        "The Docker host could not verify /permission bypass-permissions. Submit it in the TUI or WebUI.",
      );
    let released = false;
    return () => {
      if (released || this.closed) return;
      released = true;
      this.write({ type: "cancel", id });
    };
  }

  /** Report the committed session permission, including any return to manual approval. */
  setPermission(permission: PermissionMode): void {
    this.autoApprove = resolvePermissions(permission).autoApprove;
    this.write({ type: "permission", permission });
  }

  setUiAttachmentHandlers(
    handlers: { onAttach: () => void; onDetach: () => void } | null,
  ): void {
    this.uiAttachmentHandlers = handlers;
  }

  configure(
    options: InteractiveInputOptions,
    directories: () => readonly string[],
  ): void {
    this.options = options;
    const update = () => {
      if (this.headlessUiMode && !this.uiAttached) return;
      this.worktreeStarting = options.worktreeStarting?.() === true;
      this.canLoadChanges = Boolean(options.graphPanel?.loadChanges);
      if (!this.canLoadChanges) this.changes.reset();
      const state: State = {
        header: options.header?.() ?? "",
        sessionTitle: options.sessionTitle?.(),
        planningMode: options.planningMode?.(),
        status: options.status?.() ?? "",
        queuedMessageCount: options.queuedMessageCount?.() ?? 0,
        directories: directories(),
        graphs: options.graphPanel?.graphs() ?? [],
        sketchGraph: options.sketchGraph?.(),
        slots: options.graphPanel?.slotLimit,
        canSetGraphConcurrency: Boolean(options.graphPanel?.setSlotLimit),
        worktreeStarting: this.worktreeStarting,
        canLoadChanges: this.canLoadChanges,
      };
      const serialized = JSON.stringify(state);
      if (serialized !== this.lastState) {
        this.lastState = serialized;
        this.write({ type: "state", state });
      }
    };
    this.pushState = update;
    update();
    this.stateTimer = setInterval(
      update,
      terminalDefaults.stateUpdateIntervalMs,
    );
    this.stateTimer.unref();
  }

  private async view(id: number, request: ViewRequest): Promise<ViewContent> {
    if (
      request.kind === "worktree_changes" ||
      request.kind === "worktree_change_file"
    )
      return this.changes.query(this.options.graphPanel, id, request);
    if (request.kind === "tool_list" || request.kind === "tool_detail") {
      const panel = this.options.graphPanel;
      const scope = request.scope;
      const graph =
        scope && panel?.graphs().find((item) => item.id === scope.graph);
      const task = graph?.tasks.find((item) => item.id === scope?.task);
      const tools = scope
        ? graph && task && panel?.childToolHistory?.(graph, task, scope.retryId)
        : panel?.toolHistory;
      if (request.kind === "tool_list") return { lines: tools?.list() ?? [] };
      const lines =
        Number.isSafeInteger(request.index) &&
        request.index >= 0 &&
        typeof request.formatted === "boolean"
          ? await tools?.detail(request.index, request.formatted)
          : undefined;
      return { lines: lines ?? [] };
    }
    return { lines: this.inspectorLines(request) };
  }

  private inspectorLines(
    request: Extract<ViewRequest, { width: number }>,
  ): string[] {
    const options = this.options;
    const { width } = request;
    if (
      !Number.isSafeInteger(width) ||
      width < 1 ||
      width > terminalDefaults.maxViewWidth
    )
      return [];
    if (request.kind === "tasks") return options.tasks?.(width) ?? [];
    if (request.kind === "graphs") return options.graphStatus?.(width) ?? [];
    if (
      request.kind !== "task" ||
      (request.view !== "prompt" && request.view !== "conversation") ||
      (request.messageId !== undefined &&
        (request.view !== "conversation" ||
          typeof request.messageId !== "string"))
    )
      return [];
    const graph = options.graphPanel
      ?.graphs()
      .find((item) => item.id === request.graph);
    const task = graph?.tasks.find((item) => item.id === request.task);
    return graph && task
      ? options.graphPanel!.childLines(
          graph,
          task,
          width,
          request.view,
          request.messageId,
        )
      : [];
  }

  private write(message: ToHost): void {
    if (this.channel.ready) send(this.outputStream, this.channel, message);
    else if (this.early.length < terminalDefaults.maxEarlyFrames)
      this.early.push(message);
  }

  private requestSchedule(
    sessionId: string,
    operation: ScheduleOperation,
  ): Promise<ScheduleReply> {
    if (this.closed)
      return Promise.reject(
        new Error("The Docker terminal connection closed."),
      );
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          finish({
            error: "The Docker host did not answer the schedule request.",
          }),
        terminalDefaults.scheduleRequestTimeoutMs,
      );
      timer.unref();
      const finish = (response: ScheduleResponse) => {
        clearTimeout(timer);
        this.pendingSchedules.delete(id);
        if ("error" in response) reject(new Error(response.error));
        else if (
          !response.result ||
          typeof response.result !== "object" ||
          Array.isArray(response.result)
        )
          reject(new Error("Invalid Docker schedule reply."));
        else {
          if (operation.kind === "scope") this.scheduleSessionId = sessionId;
          resolve(response.result);
        }
      };
      this.pendingSchedules.set(id, finish);
      this.write({ type: "schedule_request", id, sessionId, operation });
    });
  }

  private requestHost(
    request: HostRequest,
    signal?: AbortSignal,
    explicitId?: number,
  ): Promise<EditorResult> {
    if (this.closed || signal?.aborted) return Promise.resolve(null);
    // These requests are handled by the host even when no UI is attached.
    const needsUi =
      request.type === "editor" &&
      !(this.autoApprove && isPermissionRequest(request.request));
    if (needsUi && this.headlessUiMode && !this.uiAttached)
      return Promise.resolve(null);
    const id = explicitId ?? ++this.nextId;
    return new Promise((resolve) => {
      const abort = () => {
        this.write({ type: "cancel", id });
        finish(null);
      };
      const finish = (value: EditorResult) => {
        this.pending.delete(id);
        this.pendingEditorIds.delete(id);
        signal?.removeEventListener("abort", abort);
        resolve(value);
      };
      this.pending.set(id, finish);
      if (needsUi) this.pendingEditorIds.add(id);
      signal?.addEventListener("abort", abort, { once: true });
      this.write({ ...request, id });
    });
  }

  private ask(
    request: EditorRequest,
    signal?: AbortSignal,
  ): Promise<EditorResult> {
    return this.requestHost({ type: "editor", request }, signal);
  }

  async resetHostMounts(): Promise<void> {
    const result = await this.requestHost({ type: "reset_mounts" });
    if (result !== true) {
      throw new Error(
        typeof result === "string"
          ? result
          : "Docker mount reset was interrupted.",
      );
    }
  }

  finishNewSession(): void {
    this.write({ type: "new_session_done" });
  }

  async read(
    draft: ImageDraft,
    prefill: string,
    images: boolean,
  ): Promise<string | null> {
    const result = (await this.ask({
      kind: "read",
      prefill,
      images,
    })) as Submitted | null;
    this.lastSubmissionId = result?.submissionId;
    if (!result) return null;
    draft.restore(result.attachments);
    return result.line;
  }

  async prepareDraft(submissionId: number): Promise<boolean> {
    const signal = AbortSignal.timeout(terminalDefaults.prepareDraftTimeoutMs);
    return (
      (await this.ask({ kind: "prepare_draft", submissionId }, signal)) === true
    );
  }

  finishDraft(submissionId: number, restore: boolean): void {
    this.write({ type: "draft", submissionId, restore });
  }

  async choose(prompt: string): Promise<string> {
    return (
      ((await this.ask({ kind: "choice", prompt })) as string | null) ?? ""
    );
  }
  async selectOption(
    kind: OptionPickerKind,
    ids: readonly string[],
    currentId: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const result = await this.ask({ kind, ids, currentId }, signal);
    return typeof result === "string" ? result : null;
  }
  async confirmRetry(): Promise<boolean> {
    return (await this.ask({ kind: "retry" })) === true;
  }
  async requestApproval(
    request: ToolApprovalRequest,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return (await this.ask({ kind: "approval", request }, signal)) === true;
  }
  async requestUserInput(
    questions: readonly UserInputQuestion[],
    signal?: AbortSignal,
  ): Promise<UserInputResult> {
    return (
      ((await this.ask(
        { kind: "question", questions },
        signal,
      )) as UserInputResult | null) ?? interrupted
    );
  }

  /** The host decides and applies; the container only learns the outcome. */
  async requestGitChange(
    change: GitChangeRequest,
    signal?: AbortSignal,
  ): Promise<GitChangeResult> {
    const result = await this.ask({ kind: "git_change", change }, signal);
    if (
      result &&
      typeof result === "object" &&
      "applied" in result &&
      typeof result.applied === "boolean" &&
      typeof result.message === "string"
    ) {
      return {
        applied: result.applied,
        message: result.message.slice(
          0,
          terminalDefaults.maxGitChangeMessageChars,
        ),
      };
    }
    return {
      applied: false,
      message: "The request was cancelled before the host answered.",
    };
  }

  rememberPrompt(content: InputContent): void {
    this.write({
      type: "history",
      reset: false,
      prompts: [promptText(content)],
    });
  }
  resetPromptHistory(
    prompts: readonly InputContent[],
    keepWithdrawnDrafts = false,
  ): void {
    this.changes.reset();
    this.pushState?.();
    this.write({
      type: "history",
      reset: true,
      prompts: prompts
        .slice(-sharedTerminalDefaults.maxRecentPrompts)
        .map(promptText),
      keepWithdrawnDrafts,
    });
  }
  openGraphs(): void {
    this.write({ type: "graphs" });
  }
  openChanges(): void {
    this.pushState?.();
    if (this.canLoadChanges) this.write({ type: "worktree_changes" });
  }
  openSketchGraph(): void {
    this.write({ type: "sketch_graph" });
  }
  suspend(): void {} // The rewind menu uses the host editor for its answers.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.changes.reset();
    clearInterval(this.stateTimer);
    this.input.close();
    this.inputStream.pause();
    this.plainInput.end();
    this.model.close();
    this.ports.close();
    this.write({ type: "close" });
    for (const finish of this.pending.values()) finish(null);
    for (const finish of this.pendingSchedules.values())
      finish({ error: "The Docker terminal connection closed." });
    this.scheduleDueListeners.clear();
    this.early.length = 0;
  }
}
