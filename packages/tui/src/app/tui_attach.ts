import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import {
  dockerDefaults,
  taskGraphDefaults,
  terminalDefaults as sharedTerminalDefaults,
} from "@axiom/settings";
import type {
  InputContent,
  ToolApprovalRequest,
  UserInputQuestion,
  UserInputResult,
} from "@axiom/core";
import { readBridgeFrames } from "../../../bridge/src/protocol.ts";
import { WorktreeChangeViews } from "../terminal/change_transport.ts";
import type { ImageDraft } from "../terminal/image_input.ts";
import type {
  InteractiveInputOptions,
  LiveOutputEvent,
  OptionPickerKind,
} from "../terminal/interactive_input.ts";
import {
  promptText,
  writeFrame,
  type AttachEditorRequest,
  type AttachEditorResult,
  type AttachState,
  type AttachSubmitted,
  type AttachTerminalHostOptions,
  type AttachToClient,
  type AttachToHost,
  type AttachViewContent,
  type AttachViewRequest,
} from "./tui_attach_protocol.ts";

export {
  AttachError,
  encodeAttachFrame,
  type AttachAction,
  type AttachChangeViewRequest,
  type AttachChildToolScope,
  type AttachDisconnectResult,
  type AttachEditorRequest,
  type AttachEditorResult,
  type AttachErrorCode,
  type AttachState,
  type AttachSubmitted,
  type AttachTerminalHostOptions,
  type AttachToClient,
  type AttachToHost,
  type AttachToolDetailRequest,
  type AttachViewContent,
  type AttachViewRequest,
  type ConnectAttachedTerminalOptions,
} from "./tui_attach_protocol.ts";
export { connectAttachedTerminal } from "./tui_attach_client.ts";

const terminalDefaults = dockerDefaults.terminal;
const interrupted: UserInputResult = {
  status: "cancelled",
  reason: "Run interrupted.",
};

/**
 * Host-side single-client Unix socket server for hot-attaching a TUI to a headless local session.
 * Exposes the same terminal interface as `DockerGuestTerminal` / `InteractiveTerminal`.
 */
export class AttachTerminalHost {
  readonly socketPath: string;
  private readonly server: Server;
  private readonly runtime: "local" | "docker";
  private readonly workspaceLabel?: string;
  private readonly options: InteractiveInputOptions;
  private readonly directories: () => readonly string[];
  private readonly onAttach?: () => void;
  private readonly onDetach?: () => void;
  private sessionId: string;
  private client: Socket | null = null;
  private stateTimer?: NodeJS.Timeout;
  private lastState = "";
  private nextId = 0;
  private readonly pending = new Map<
    number,
    (value: AttachEditorResult) => void
  >();
  private readonly changes = new WorktreeChangeViews();
  private worktreeStarting = false;
  private canLoadChanges = false;
  private closed = false;
  lastSubmissionId: number | undefined;

  private constructor(opts: AttachTerminalHostOptions) {
    this.socketPath = opts.socketPath;
    this.sessionId = opts.sessionId;
    this.runtime = opts.runtime;
    this.workspaceLabel = opts.workspaceLabel;
    this.options = opts.options;
    this.directories = opts.directories;
    this.onAttach = opts.onAttach;
    this.onDetach = opts.onDetach;
    this.server = createServer((socket) => this.handleConnection(socket));
  }

  static async open(
    opts: AttachTerminalHostOptions,
  ): Promise<AttachTerminalHost> {
    const host = new AttachTerminalHost(opts);
    try {
      rmSync(opts.socketPath, { force: true });
      await new Promise<void>((resolve, reject) => {
        host.server.once("error", reject);
        host.server.listen(opts.socketPath, () => {
          host.server.off("error", reject);
          resolve();
        });
      });
      chmodSync(opts.socketPath, 0o600);
      return host;
    } catch (error) {
      host.close();
      throw error;
    }
  }

  get isAttached(): boolean {
    return this.client !== null && !this.client.destroyed && !this.closed;
  }

  updateSessionId(sessionId: string): void {
    if (this.sessionId === sessionId) return;
    this.sessionId = sessionId;
    this.changes.reset();
    this.pushState(false);
  }

  private handleConnection(socket: Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    if (this.client && !this.client.destroyed) {
      writeFrame(socket, {
        type: "attach_busy",
        message: "Another terminal is already attached to this session.",
      });
      socket.end();
      return;
    }
    this.client = socket;
    this.lastState = "";
    this.changes.reset();
    writeFrame(socket, {
      type: "attach_ok",
      sessionId: this.sessionId,
      runtime: this.runtime,
      ...(this.workspaceLabel ? { workspaceLabel: this.workspaceLabel } : {}),
    });
    this.pushState(true);
    this.stateTimer = setInterval(
      () => this.pushState(false),
      terminalDefaults.stateUpdateIntervalMs,
    );
    this.stateTimer.unref();

    readBridgeFrames(socket, (line) => this.handleClientLine(socket, line));
    socket.on("close", () => this.detachClient(socket));
    socket.on("error", () => this.detachClient(socket));
    this.onAttach?.();
  }

  private detachClient(socket: Socket): void {
    if (this.client !== socket) return;
    this.client = null;
    if (this.stateTimer) {
      clearInterval(this.stateTimer);
      this.stateTimer = undefined;
    }
    this.lastState = "";
    this.changes.reset();
    for (const finish of this.pending.values()) finish(null);
    this.pending.clear();
    this.onDetach?.();
  }

  private handleClientLine(socket: Socket, line: string): void {
    if (this.closed || this.client !== socket) return;
    let message: AttachToHost;
    try {
      message = JSON.parse(line) as AttachToHost;
    } catch {
      return;
    }
    switch (message.type) {
      case "detach":
        this.detachClient(socket);
        socket.end();
        break;
      case "answer":
        this.pending.get(message.id)?.(message.result);
        break;
      case "view":
        void this.view(message.id, message.request)
          .catch(() => ({ lines: [] }))
          .then((view) => {
            if (this.client === socket && !this.closed)
              this.send({ type: "view", id: message.id, ...view });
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
        const notice = handler?.();
        if (notice)
          this.send({
            type: "notice",
            text: notice,
            interrupted: message.action === "onEscape",
          });
        break;
      }
    }
  }

  private pushState(force: boolean): void {
    if (!this.isAttached) return;
    this.worktreeStarting = this.options.worktreeStarting?.() === true;
    this.canLoadChanges = Boolean(this.options.graphPanel?.loadChanges);
    if (!this.canLoadChanges) this.changes.reset();
    const state: AttachState = {
      header: this.options.header?.() ?? "",
      sessionTitle: this.options.sessionTitle?.(),
      planningMode: this.options.planningMode?.(),
      status: this.options.status?.() ?? "",
      queuedMessageCount: this.options.queuedMessageCount?.() ?? 0,
      directories: this.directories(),
      graphs: this.options.graphPanel?.graphs() ?? [],
      sketchGraph: this.options.sketchGraph?.(),
      slots: this.options.graphPanel?.slotLimit,
      canSetGraphConcurrency: Boolean(this.options.graphPanel?.setSlotLimit),
      worktreeStarting: this.worktreeStarting,
      canLoadChanges: this.canLoadChanges,
    };
    const serialized = JSON.stringify(state);
    if (force || serialized !== this.lastState) {
      this.lastState = serialized;
      this.send({ type: "state", state });
    }
  }

  private send(message: AttachToClient): void {
    if (!this.client || this.client.destroyed || this.closed) return;
    writeFrame(this.client, message);
  }

  sendOutput(event: LiveOutputEvent): void {
    if (event.type !== "refresh") this.send({ type: "output", event });
    else if (
      this.worktreeStarting !== (this.options.worktreeStarting?.() === true) ||
      this.canLoadChanges !== Boolean(this.options.graphPanel?.loadChanges)
    )
      this.pushState(false);
  }

  private async view(
    id: number,
    request: AttachViewRequest,
  ): Promise<AttachViewContent> {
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
    request: Extract<AttachViewRequest, { width: number }>,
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

  private ask(
    request: AttachEditorRequest,
    signal?: AbortSignal,
  ): Promise<AttachEditorResult> {
    if (!this.isAttached || signal?.aborted) return Promise.resolve(null);
    const id = ++this.nextId;
    return new Promise((resolve) => {
      const abort = () => {
        this.send({ type: "cancel", id });
        finish(null);
      };
      const finish = (value: AttachEditorResult) => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", abort);
        resolve(value);
      };
      this.pending.set(id, finish);
      signal?.addEventListener("abort", abort, { once: true });
      this.send({ type: "editor", id, request });
    });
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
    })) as AttachSubmitted | null;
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
    this.send({ type: "draft", submissionId, restore });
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

  rememberPrompt(content: InputContent): void {
    this.send({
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
    this.pushState(false);
    this.send({
      type: "history",
      reset: true,
      prompts: prompts
        .slice(-sharedTerminalDefaults.maxRecentPrompts)
        .map(promptText),
      keepWithdrawnDrafts,
    });
  }

  openGraphs(): void {
    this.send({ type: "graphs" });
  }

  openChanges(): void {
    this.pushState(false);
    if (this.canLoadChanges) this.send({ type: "worktree_changes" });
  }

  openSketchGraph(): void {
    this.send({ type: "sketch_graph" });
  }

  suspend(): void {}

  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.changes.reset();
    if (this.stateTimer) {
      clearInterval(this.stateTimer);
      this.stateTimer = undefined;
    }
    const client = this.client;
    this.client = null;
    if (client && !client.destroyed) {
      writeFrame(client, { type: "close", reason });
      client.end();
    }
    for (const finish of this.pending.values()) finish(null);
    this.pending.clear();
    try {
      rmSync(this.socketPath, { force: true });
    } finally {
      this.server.close();
    }
  }
}
