import {
  Input,
  isKeyRepeat,
  matchesKey,
  ScrollView,
  stripTerminalSequences,
  truncateToWidth,
  VStack,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { TaskGraphSnapshot, TaskNode } from "@axiom/harness";
import { taskGraphDefaults, terminalColors } from "@axiom/settings";
import type { WorktreeDiffView } from "./change_display.ts";
import {
  graphDetailLines,
  graphTaskLayers,
  taskBlockerLine,
  taskMessageLines,
  taskStatus,
  taskTitle,
} from "./graph_display.ts";
import { terminalLabel } from "./tool_activity.ts";
import { toolDetailHeadings, wrapToolDetailLine } from "./tool_detail.ts";

export type PanelMode = "graphs" | "tools" | "changes";
export type ChildView = "prompt" | "conversation";

interface ToolHistory {
  list(): readonly string[] | undefined;
  detail(index: number, formatted: boolean): Promise<readonly string[]>;
}

export interface GraphPanelOptions {
  graphs(): readonly TaskGraphSnapshot[];
  slotLimit?: number;
  setSlotLimit?(slots: number): void;
  childLines(
    graph: TaskGraphSnapshot,
    task: TaskNode,
    width: number,
    view: ChildView,
    messageId?: string,
  ): string[];
  toolHistory?: ToolHistory;
  childToolHistory?(
    graph: TaskGraphSnapshot,
    task: TaskNode,
    retryId?: string,
  ): ToolHistory;
  loadChanges?(): Promise<WorktreeDiffView>;
}

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;
const { GREEN, RED, RESET, YELLOW } = terminalColors;
const { minSlots, maxSlots } = taskGraphDefaults;
const fileMarks = {
  created: `${GREEN}A${RESET}`,
  modified: `${YELLOW}M${RESET}`,
  deleted: `${RED}D${RESET}`,
};

type DetailPreview = {
  lines: readonly string[];
  wrapped?: { width: number; lines: string[] };
};
type ToolDetail = DetailPreview & { title: string; formatted: boolean };

/** Panels for graphs, tool history, and worktree changes. */
export class GraphPanel {
  private readonly options: GraphPanelOptions;
  private readonly accent: (text: string) => string;
  private readonly requestRender: () => void;
  private graphId?: string;
  private followLatest = true;
  private taskId?: string;
  private childView?: ChildView | "messages";
  private messageId?: string;
  private panelMode: PanelMode = "graphs";
  private selectedTool = 0;
  private toolDetail?: ToolDetail;
  private childTools?: ToolHistory;
  private changeView?: WorktreeDiffView;
  private changeSummary?: readonly string[];
  private changeRequest?: Promise<WorktreeDiffView | undefined>;
  private selectedFile = 0;
  private fileDiff?: DetailPreview;
  private slotEditor?: Input;
  private slotError = false;
  private width = 1;
  private readonly viewport = new ScrollView(
    { render: (width) => this.render(width), invalidate() {} },
    {
      primary: true,
      scrollbar: "auto",
    },
  );
  private readonly conversationViewport = new ScrollView(
    { render: (width) => this.render(width), invalidate() {} },
    { follow: "end", primary: true, scrollbar: "auto" },
  );
  private readonly listViewport = new ScrollView(
    {
      render: (width) =>
        this.viewingTools
          ? this.renderToolList(width)
          : this.renderFileList(width),
      invalidate() {},
    },
    {
      primary: true,
      scrollbar: "auto",
    },
  );
  private readonly detailLayout = this.makeLayout(this.viewport);
  private readonly conversationLayout = this.makeLayout(
    this.conversationViewport,
  );
  private readonly listLayout = this.makeLayout(this.listViewport);

  private makeLayout(viewport: ScrollView): VStack {
    return new VStack([
      {
        component: {
          render: (width) => this.heading(width),
          invalidate() {},
        },
        shrink: 0,
      },
      { component: viewport, grow: 1, minSize: 0 },
      {
        component: {
          render: (width) =>
            wrapTextWithAnsi(dim(this.navigationHint()), width).slice(0, 2),
          invalidate() {},
        },
        shrink: 0,
      },
    ]);
  }

  constructor(
    options: GraphPanelOptions,
    accent: (text: string) => string,
    requestRender: () => void,
  ) {
    this.options = options;
    this.accent = accent;
    this.requestRender = requestRender;
  }

  get mode(): PanelMode {
    return this.panelMode;
  }
  get layout(): VStack {
    if (this.viewingTools)
      return this.toolDetail ? this.detailLayout : this.listLayout;
    if (this.childView === "conversation") return this.conversationLayout;
    return this.mode === "changes" && !this.fileDiff
      ? this.listLayout
      : this.detailLayout;
  }
  private get viewingTools(): boolean {
    return this.mode === "tools" || this.childTools !== undefined;
  }
  private get toolHistory(): ToolHistory | undefined {
    return this.childTools ?? this.options.toolHistory;
  }
  get canToggleChildTools(): boolean {
    return this.childView === "conversation" && !!this.options.childToolHistory;
  }

  private heading(width: number): string[] {
    const title = this.title();
    if (this.slotEditor) {
      return [
        truncateToWidth(
          this.accent(
            `${title} / Concurrency (current: ${this.options.slotLimit})`,
          ),
          width,
        ),
        ...this.slotEditor.render(width),
        ...(this.slotError
          ? [
              truncateToWidth(
                `${YELLOW}Enter an integer from ${minSlots} to ${maxSlots}.${RESET}`,
                width,
              ),
            ]
          : []),
      ];
    }
    if (this.childView === "conversation" && !this.viewingTools) {
      const { graph, task } = this.selection();
      const message = task?.messages?.find(
        (entry) => entry.id === this.messageId,
      );
      const retryId = message ? message.retryId : task?.retryId;
      const queued =
        task?.messages?.filter(
          (entry) => entry.retryId === retryId && entry.status === "queued",
        ).length ?? 0;
      const attempt =
        message && retryId !== task?.retryId ? " · Previous attempt" : "";
      const blocker =
        graph && task && taskBlockerLine(task, graph.status, retryId);
      return [
        truncateToWidth(this.accent(title + attempt), width),
        ...(blocker ? [truncateToWidth(blocker, width)] : []),
        ...(queued
          ? [
              truncateToWidth(
                `${YELLOW}Parent messages · ${queued} queued${RESET}`,
                width,
              ),
            ]
          : []),
      ];
    }
    return [truncateToWidth(this.accent(title), width)];
  }

  private title(): string {
    if (this.mode === "changes") {
      const file = this.fileDiff && this.changeView?.files[this.selectedFile];
      return `❯ Axiom / Worktree changes${file ? ` / ${file.label}` : ""}`;
    }
    if (this.viewingTools) {
      const title = this.childTools ? "Subagent tool history" : "Tool history";
      return `❯ Axiom / ${title}${this.toolDetail ? ` / ${this.toolDetail.title}` : ""}`;
    }
    if (this.childView === "prompt") return "❯ Axiom / Subagent task prompt";
    if (this.childView === "conversation")
      return "❯ Axiom / Subagent conversation";
    if (this.childView === "messages") return "❯ Axiom / Parent messages";
    return "❯ Axiom / Task graphs";
  }

  private navigationHint(): string {
    const hint = this.hint();
    return this.slotEditor ? hint : `gg Top · G Bottom · ${hint}`;
  }

  private hint(): string {
    if (this.slotEditor) return "Enter Apply · Esc Cancel";
    if (this.mode === "changes") {
      return this.fileDiff
        ? "↑↓ Scroll · Space / Esc Collapse · PgUp/PgDn Page · F5 Close"
        : "↑↓ Select file · Space Expand diff · F5 / Esc Close";
    }
    if (this.viewingTools)
      return this.toolDetail
        ? `r Request · o Output · f ${this.toolDetail.formatted ? "Raw" : "Format"} · ↑↓ Scroll · Esc Back`
        : `↑↓ Select tool · Enter / Space Expand · Esc ${this.childTools ? "Back" : "Close"}`;
    if (this.childView === "messages")
      return "↑↓ Select · Enter Open attempt · Tab Next agent · Esc Back";
    if (this.childView) {
      const next =
        this.childView === "prompt"
          ? "Conversation"
          : this.messageId
            ? "Parent messages"
            : "Task prompt";
      const messages =
        this.selection().task?.messages?.length && !this.messageId
          ? " · m Messages"
          : "";
      const tools = this.canToggleChildTools ? "F2 Tools · " : "";
      return `${tools}↑↓ Scroll · Space ${next}${messages} · Tab Next agent · Esc Back`;
    }
    const concurrency =
      this.options.setSlotLimit && this.options.slotLimit !== undefined
        ? "c Concurrency · "
        : "";
    return `${concurrency}↑↓ Select · Enter Task prompt · Tab Next graph · Esc Back`;
  }

  open(mode: PanelMode): void {
    this.panelMode = mode;
    // Reserve the last column in tool history so the scrollbar cannot cover tool text.
    this.viewport.setScrollbar(mode === "tools" ? "always" : "auto");
    this.listViewport.setScrollbar(mode === "tools" ? "always" : "auto");
    if (mode === "graphs") this.followLatest = true;
    this.childView = undefined;
    this.messageId = undefined;
    this.viewport.scrollToStart();
    this.listViewport.scrollToStart();
    this.selectedTool = 0;
    this.close();
    if (mode === "changes") void this.loadChanges();
  }

  close(): void {
    this.slotEditor = undefined;
    this.toolDetail = undefined;
    this.childTools = undefined;
    this.changeView = undefined;
    this.changeRequest = undefined;
    this.changeSummary = undefined;
    this.selectedFile = 0;
    this.fileDiff = undefined;
  }

  toggleChildTools(): void {
    if (this.childTools) this.closeChildTools();
    else {
      const { graph, task } = this.selection();
      if (!graph || !task || !this.options.childToolHistory) return;
      const message = task.messages?.find(
        (entry) => entry.id === this.messageId,
      );
      const retryId = message ? message.retryId : task.retryId;
      this.childTools = this.options.childToolHistory(graph, task, retryId);
      this.selectedTool = 0;
      this.listViewport.scrollToStart();
      this.listViewport.setScrollbar("always");
      this.viewport.setScrollbar("always");
    }
    this.requestRender();
  }

  private closeChildTools(): void {
    this.childTools = undefined;
    this.toolDetail = undefined;
    this.viewport.setScrollbar("auto");
    this.listViewport.setScrollbar("auto");
  }

  private async loadChanges(): Promise<void> {
    this.changeSummary = ["Loading worktree changes…"];
    const request = Promise.resolve().then(() => this.options.loadChanges?.());
    this.changeRequest = request;
    try {
      const view = await request;
      if (this.changeRequest !== request) return;
      this.changeView = view;
      this.changeSummary = view?.summary ?? ["No active worktree."];
    } catch (error) {
      if (this.changeRequest !== request) return;
      this.changeSummary = [
        `Could not load worktree changes: ${terminalLabel(error instanceof Error ? error.message : String(error), 240)}`,
      ];
    }
    this.changeRequest = undefined;
    if (this.mode === "changes") this.requestRender();
  }

  private async expandFile(): Promise<void> {
    const view = this.changeView;
    if (!view?.files.length) return;
    const preview: DetailPreview = { lines: ["Loading diff…"] };
    this.fileDiff = preview;
    this.viewport.scrollToStart();
    let lines: readonly string[];
    try {
      lines = await view.fileDiff(this.selectedFile);
    } catch (error) {
      lines = [
        `Could not load diff: ${terminalLabel(error instanceof Error ? error.message : String(error), 240)}`,
      ];
    }
    if (this.fileDiff !== preview) return;
    preview.lines = lines.length ? lines : ["No diff available for this file."];
    preview.wrapped = undefined;
    this.requestRender();
  }

  private handleFileInput(data: string): boolean {
    if (matchesKey(data, "space")) {
      if (!isKeyRepeat(data)) {
        if (this.fileDiff) this.fileDiff = undefined;
        else void this.expandFile();
      }
      return true;
    }
    if (this.fileDiff) return false;
    const count = this.changeView?.files.length ?? 0;
    const next = this.moveListSelection(data, this.selectedFile, count);
    if (next === undefined) return false;
    this.selectedFile = next;
    if (count)
      this.revealRow(
        (this.changeSummary?.length ?? 0) + next,
        this.listViewport,
      );
    return true;
  }

  private moveListSelection(
    data: string,
    current: number,
    count: number,
  ): number | undefined {
    const page = Math.max(1, this.listViewport.viewportHeight - 1);
    let next = current;
    if (matchesKey(data, "up")) next--;
    else if (matchesKey(data, "down")) next++;
    else if (matchesKey(data, "pageUp")) next -= page;
    else if (matchesKey(data, "pageDown")) next += page;
    else if (matchesKey(data, "home")) next = 0;
    else if (matchesKey(data, "end")) next = count - 1;
    else return undefined;
    return Math.max(0, Math.min(count - 1, next));
  }

  private async openToolDetail(
    title: string,
    formatted: boolean,
  ): Promise<void> {
    const detail: ToolDetail = {
      title,
      formatted,
      lines: ["Loading tool details…"],
    };
    this.toolDetail = detail;
    this.viewport.scrollToStart();
    let lines: readonly string[];
    try {
      lines = await this.toolHistory!.detail(this.selectedTool, formatted);
    } catch {
      lines = ["Could not load tool details."];
    }
    if (this.toolDetail !== detail) return;
    detail.lines = lines;
    detail.wrapped = undefined;
    this.requestRender();
  }

  private handleToolInput(data: string): boolean {
    if (matchesKey(data, "enter") || matchesKey(data, "space")) {
      if (isKeyRepeat(data)) return true;
      if (this.toolDetail) this.toolDetail = undefined;
      else {
        const title = this.toolHistory?.list()?.[this.selectedTool];
        if (title !== undefined) void this.openToolDetail(title, true);
      }
      return true;
    }
    if (this.toolDetail) {
      if (matchesKey(data, "r")) {
        this.viewport.scrollToStart();
        return true;
      }
      if (matchesKey(data, "o")) {
        const row =
          this.toolDetail.wrapped?.lines.indexOf(toolDetailHeadings.output) ??
          -1;
        if (row >= 0) this.viewport.scrollTo(row);
        return true;
      }
      if (!matchesKey(data, "f")) return false;
      if (!isKeyRepeat(data))
        void this.openToolDetail(
          this.toolDetail.title,
          !this.toolDetail.formatted,
        );
      return true;
    }
    const next = this.moveListSelection(
      data,
      this.selectedTool,
      this.toolHistory?.list()?.length ?? 0,
    );
    if (next === undefined) return false;
    this.selectedTool = next;
    this.revealRow(next, this.listViewport);
    return true;
  }

  back(): boolean {
    if (this.slotEditor) {
      this.slotEditor = undefined;
      return true;
    }
    if (this.viewingTools && this.toolDetail) {
      this.toolDetail = undefined;
      return true;
    }
    if (this.childTools) {
      this.closeChildTools();
      return true;
    }
    if (this.mode === "changes" && this.fileDiff) {
      this.fileDiff = undefined;
      return true;
    }
    if (!this.childView) return false;
    if (this.childView === "conversation" && this.messageId) {
      this.childView = "messages";
      return true;
    }
    if (this.childView === "messages") {
      this.childView = "prompt";
      this.messageId = undefined;
      this.viewport.scrollToStart();
      return true;
    }
    this.childView = undefined;
    this.viewport.scrollToStart();
    this.revealSelection();
    return true;
  }

  private selection() {
    const graphs = [...this.options.graphs()].reverse();
    const graph = this.followLatest
      ? graphs[0]
      : (graphs.find((item) => item.id === this.graphId) ?? graphs[0]);
    if (graph?.id !== this.graphId) {
      this.taskId = undefined;
      this.viewport.scrollToStart();
    }
    this.graphId = graph?.id;
    const tasks = graph ? graphTaskLayers(graph).flat() : [];
    const task = tasks.find((item) => item.id === this.taskId) ?? tasks[0];
    this.taskId = task?.id;
    return { graphs, graph, tasks, task };
  }

  private renderFileList(width: number): string[] {
    return [
      ...(this.changeSummary ?? []).map((line) => truncateToWidth(line, width)),
      ...(this.changeView?.files.map(({ label, kind }, index) => {
        const cursor = index === this.selectedFile ? this.accent("› ") : "  ";
        return truncateToWidth(`  ${cursor}${fileMarks[kind]} ${label}`, width);
      }) ?? []),
    ];
  }

  private renderToolList(width: number): string[] {
    const entries = this.toolHistory?.list();
    if (!entries) return [truncateToWidth("Loading tool history…", width)];
    if (!entries.length)
      return [
        truncateToWidth("No saved tool calls in this conversation.", width),
      ];
    this.selectedTool = Math.min(this.selectedTool, entries.length - 1);
    return entries.map((entry, index) =>
      truncateToWidth(
        index === this.selectedTool ? this.accent(`› ${entry}`) : `  ${entry}`,
        width,
      ),
    );
  }

  private render(width: number): string[] {
    this.width = width;
    if (this.mode === "changes" || this.viewingTools) {
      if (this.toolDetail?.title.includes(" (pending)")) {
        const title = this.toolHistory?.list()?.[this.selectedTool];
        if (title !== undefined && title !== this.toolDetail.title)
          void this.openToolDetail(title, this.toolDetail.formatted);
      }
      const preview = this.viewingTools ? this.toolDetail : this.fileDiff;
      if (!preview) return [];
      if (preview.wrapped?.width !== width) {
        preview.wrapped = {
          width,
          lines: preview.lines.flatMap((line) => {
            if (this.viewingTools) return wrapToolDetailLine(line, width);
            return width > 1
              ? wrapTextWithAnsi(line, width)
              : [truncateToWidth(line, width)];
          }),
        };
      }
      return preview.wrapped.lines;
    }
    const { graphs, graph, task } = this.selection();
    const running = graphs.reduce(
      (count, entry) =>
        count + entry.tasks.filter((item) => item.status === "running").length,
      0,
    );
    const capacity =
      this.options.slotLimit === undefined
        ? `${running} agents running`
        : `Agent slots ${running}/${this.options.slotLimit}`;
    if (!graph)
      return [
        "No task graphs in this session.",
        ...(this.options.slotLimit === undefined ? [] : [capacity]),
      ].map((line) => truncateToWidth(line, width));
    const view = this.childView;
    let lines: string[];
    if (!view || !task) {
      lines = [
        `Graph ${graphs.indexOf(graph) + 1}/${graphs.length} · ${capacity}`,
        ...graphDetailLines(graph, width, task?.id),
      ];
    } else if (view === "messages") {
      lines = taskMessageLines(task, this.messageId);
    } else {
      const message = task.messages?.find(
        (entry) => entry.id === this.messageId,
      );
      const status =
        message && message.retryId !== task.retryId
          ? ""
          : ` · ${taskStatus(task)}`;
      const blocker =
        view === "prompt"
          ? taskBlockerLine(task, graph.status, task.retryId)
          : undefined;
      lines = [
        `${taskTitle(task, Math.max(8, width))}${status} · read-only`,
        "",
        ...(blocker ? [blocker, ""] : []),
        ...(view === "prompt" ? taskMessageLines(task) : []),
        ...this.options.childLines(graph, task, width, view, this.messageId),
      ];
    }
    return lines.flatMap((line) =>
      width > 1
        ? wrapTextWithAnsi(line, width)
        : [truncateToWidth(line, width)],
    );
  }

  private revealSelection(): void {
    this.revealRow(
      this.render(this.width).findIndex((line) =>
        stripTerminalSequences(line).startsWith("  › "),
      ),
    );
  }

  private revealRow(row: number, viewport = this.viewport): void {
    const top = viewport.scrollTop;
    const height = viewport.viewportHeight;
    if (row < 0 || height < 1) return;
    if (row < top) viewport.scrollTo(row);
    else if (row >= top + height) viewport.scrollTo(row - height + 1);
  }

  jumpTo(edge: "start" | "end"): void {
    if (this.slotEditor) return;
    const start = edge === "start";
    let viewport = this.viewport;
    let revealGraphRow = false;
    if (this.viewingTools && !this.toolDetail) {
      const count = this.toolHistory?.list()?.length ?? 0;
      this.selectedTool = start ? 0 : Math.max(0, count - 1);
      viewport = this.listViewport;
    } else if (this.mode === "changes" && !this.fileDiff) {
      const count = this.changeView?.files.length ?? 0;
      this.selectedFile = start ? 0 : Math.max(0, count - 1);
      viewport = this.listViewport;
    } else if (this.mode === "graphs" && !this.viewingTools) {
      if (this.childView === "conversation")
        viewport = this.conversationViewport;
      else if (!this.childView || this.childView === "messages") {
        const { tasks, task } = this.selection();
        if (this.childView === "messages") {
          const messages = task?.messages;
          this.messageId = (start ? messages?.at(-1) : messages?.[0])?.id;
        } else this.taskId = (start ? tasks[0] : tasks.at(-1))?.id;
        revealGraphRow = true;
      }
    }
    if (start) viewport.scrollToStart();
    else viewport.scrollToEnd();
    if (revealGraphRow) this.revealSelection();
  }

  handleInput(data: string): void {
    if (this.slotEditor) {
      this.slotError = false;
      this.slotEditor.handleInput(data);
      return;
    }
    if (
      this.mode === "graphs" &&
      !this.childView &&
      this.options.setSlotLimit &&
      this.options.slotLimit !== undefined &&
      matchesKey(data, "c") &&
      !isKeyRepeat(data)
    ) {
      const input = new Input({ prompt: `Slots (${minSlots}–${maxSlots}): ` });
      input.focused = true;
      input.onSubmit = (value) => {
        const text = value.trim();
        const slots = Number(text);
        if (!/^\d+$/.test(text) || slots < minSlots || slots > maxSlots) {
          this.slotError = true;
          return;
        }
        this.options.setSlotLimit?.(slots);
        this.slotEditor = undefined;
      };
      this.slotError = false;
      this.slotEditor = input;
      return;
    }
    if (this.viewingTools) {
      if (!this.handleToolInput(data)) this.scroll(data, this.viewport);
      return;
    }
    if (this.mode === "changes" && this.handleFileInput(data)) return;
    const viewport =
      this.childView === "conversation"
        ? this.conversationViewport
        : this.viewport;
    const selection = this.mode === "graphs" ? this.selection() : undefined;
    const graph = selection?.graph;
    const task = selection?.task;
    const graphs = selection?.graphs ?? [];
    const tasks = selection?.tasks ?? [];
    if (
      this.mode === "graphs" &&
      (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) &&
      !isKeyRepeat(data)
    ) {
      const step = matchesKey(data, "shift+tab") ? -1 : 1;
      if (this.childView && task) {
        if (tasks.length < 2) return;
        this.taskId =
          tasks[(tasks.indexOf(task) + tasks.length + step) % tasks.length]?.id;
        this.childView = "prompt";
        this.messageId = undefined;
      } else if (graph) {
        this.graphId =
          graphs[(graphs.indexOf(graph) + graphs.length + step) % graphs.length]
            ?.id;
        this.followLatest = this.graphId === graphs[0]?.id;
        this.taskId = undefined;
      }
      this.viewport.scrollToStart();
    } else if (
      this.mode === "graphs" &&
      matchesKey(data, "enter") &&
      !this.childView &&
      task &&
      !isKeyRepeat(data)
    ) {
      this.followLatest = false;
      this.childView = "prompt";
      this.viewport.scrollToStart();
    } else if (
      task?.messages?.length &&
      this.childView &&
      this.childView !== "messages" &&
      matchesKey(data, "m") &&
      !isKeyRepeat(data)
    ) {
      this.childView = "messages";
      this.messageId ??= task.messages.at(-1)?.id;
      this.viewport.scrollToStart();
      this.revealSelection();
    } else if (
      this.childView === "messages" &&
      this.messageId &&
      matchesKey(data, "enter") &&
      !isKeyRepeat(data)
    ) {
      this.childView = "conversation";
      this.conversationViewport.scrollToEnd();
    } else if (
      this.childView &&
      this.childView !== "messages" &&
      matchesKey(data, "space") &&
      !isKeyRepeat(data)
    ) {
      if (this.childView === "prompt") {
        this.childView = "conversation";
        this.conversationViewport.scrollToEnd();
      } else if (this.messageId) {
        this.childView = "messages";
      } else {
        this.childView = "prompt";
        this.viewport.scrollToStart();
      }
    } else if (
      task &&
      (!this.childView || this.childView === "messages") &&
      (matchesKey(data, "up") || matchesKey(data, "down"))
    ) {
      const step = matchesKey(data, "up") ? -1 : 1;
      if (this.childView === "messages" && task.messages?.length) {
        const messages = task.messages.toReversed();
        const index = messages.findIndex(
          (message) => message.id === this.messageId,
        );
        this.messageId =
          messages[Math.max(0, Math.min(messages.length - 1, index + step))]
            ?.id;
        this.revealSelection();
      } else if (!this.childView) {
        const index = Math.max(
          0,
          Math.min(tasks.length - 1, tasks.indexOf(task) + step),
        );
        this.taskId = tasks[index]?.id;
        this.revealSelection();
      }
    } else this.scroll(data, viewport);
  }

  private scroll(data: string, viewport: ScrollView): void {
    if (matchesKey(data, "up") || matchesKey(data, "down"))
      viewport.scrollBy(matchesKey(data, "up") ? -1 : 1);
    else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
      viewport.scrollBy(
        Math.max(1, viewport.viewportHeight - 1) *
          (matchesKey(data, "pageUp") ? -1 : 1),
      );
    } else if (matchesKey(data, "home")) viewport.scrollToStart();
    else if (matchesKey(data, "end")) viewport.scrollToEnd();
  }
}
