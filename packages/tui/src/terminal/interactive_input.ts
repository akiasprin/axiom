import {
  Editor,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  ProcessTerminal,
  SelectList,
  TuiAltScreen,
  type Component,
  type SelectItem,
  type Terminal,
  type VStack,
} from "@earendil-works/pi-tui";
import type {
  InputContent,
  UserInputQuestion,
  UserInputResult,
} from "@axiom/core";
import { formatUserInputInteraction } from "@axiom/harness/tools";
import { SketchPanel } from "./sketch_panel.ts";
import { terminalDefaults, userInputLimits } from "@axiom/settings";
import { GraphPanel, type PanelMode } from "./graph_panel.ts";
import {
  ImageDraft,
  type DraftSubmission,
  type readClipboardImage,
} from "./image_input.ts";
import { appendConversationEntry } from "./session_ui.ts";
import {
  blue,
  commands,
  LiveOutput,
  MessageEditor,
  pickerTitles,
  TerminalTheme,
  type ApprovalRequest,
  type InteractiveInputOptions,
  type OptionPickerKind,
} from "./live_output.ts";
import { buildConversationLayout } from "./interactive_input_render.ts";
import {
  formatApprovalDecisionLine,
  handleApprovalKeyInput,
  handleConversationShortcutKey,
  handleExitPendingInput,
  handleGraphPanelKeyInput,
  handlePanelJumpKey,
  handleQuestionKeyInput,
  handleRetryKeyInput,
  handleSlashMenuKeyInput,
  sanitizePromptForHistory,
  type QuestionState,
} from "./interactive_input_keys.ts";

export {
  LiveOutput,
  sendNowChordMs,
  type ApprovalRequest,
  type InteractiveInputOptions,
  type LiveOutputEvent,
  type OptionPickerKind,
} from "./live_output.ts";

// A background worktree exit can invalidate the selected layout between frames.
class InteractiveScreen extends TuiAltScreen {
  private readonly beforeRender: () => void;

  constructor(terminal: Terminal, beforeRender: () => void) {
    super(terminal);
    this.beforeRender = beforeRender;
  }

  protected override doRender(): void {
    this.beforeRender();
    super.doRender();
  }
}

/** Fullscreen conversation viewport with an editor anchored at the bottom. */
export class InteractiveTerminal {
  private readonly output: LiveOutput;
  private readonly options: InteractiveInputOptions;
  private readonly terminal: Terminal;
  private readonly platform: NodeJS.Platform;
  private readonly tui: TuiAltScreen;
  private readonly theme = new TerminalTheme();
  private readonly list = new SelectList(commands, 7, this.theme.list);
  private editor: MessageEditor;
  private readonly historySearchEditor: Editor;
  private historyMatch: number | null = null;
  private readonly questionEditor: Editor;
  private readonly conversationLayout: VStack;
  private readonly graphPanel?: GraphPanel;
  private readonly sketchPanel?: SketchPanel;
  private viewingSketch = false;
  private viewingPanel = false;
  private panelTopPending = false;
  private menuVisible = false;
  private notice = "";
  private exitPending = false;
  /** When ⌘X started a send-now chord; 0 when none is pending. */
  private sendChordAt = 0;
  private draft = new ImageDraft();
  private withdrawnDrafts: DraftSubmission[] = [];
  private imagesEnabled = true;
  private pending: ((value: string | null) => void) | null = null;
  private retryConfirmation: ((retry: boolean) => void) | null = null;
  private optionPicker: {
    title: string;
    list: SelectList;
    finish: (id: string | null) => void;
  } | null = null;
  private approval: {
    request: ApprovalRequest;
    resolve: (approved: boolean) => void;
    signal?: AbortSignal;
    onAbort: () => void;
    timer?: NodeJS.Timeout;
  } | null = null;
  private approvalScroll = 0;
  private question: QuestionState | null = null;
  private queued: Array<string | null> = [];
  private started = false;
  private detachOutput: (() => void) | undefined;
  private statusTimer: NodeJS.Timeout | undefined;

  constructor(
    output: LiveOutput,
    options: InteractiveInputOptions = {},
    terminal: Terminal = new ProcessTerminal(),
    platform: NodeJS.Platform = process.platform,
  ) {
    this.output = output;
    this.options = options;
    this.terminal = terminal;
    this.platform = platform;
    let canLoadChanges = false;
    // The resume prompt takes precedence over viewport shortcuts such as search.
    this.tui = new InteractiveScreen(
      new Proxy(terminal, {
        get: (target, property) => {
          if (property === "start") {
            const start: Terminal["start"] = (onInput, onResize) =>
              target.start((data) => {
                if (!this.handleRetryInput(data)) onInput(data);
              }, onResize);
            return start;
          }
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
      () => {
        // Sample the checkout once per frame, including for Docker and attached terminals.
        canLoadChanges = Boolean(options.graphPanel?.loadChanges);
        this.theme.worktree =
          canLoadChanges || options.worktreeStarting?.() === true;
        this.closeUnavailableChanges(canLoadChanges);
      },
    );
    if (options.graphPanel)
      this.graphPanel = new GraphPanel(
        options.graphPanel,
        this.theme.accent,
        () => {
          if (this.viewingPanel)
            this.tui.setLayoutRoot(this.graphPanel?.layout);
          this.tui.requestRender();
        },
      );
    if (options.sketchGraph)
      this.sketchPanel = new SketchPanel(options.sketchGraph, this.theme);
    this.editor = this.createMessageEditor();
    this.historySearchEditor = new Editor(
      this.tui,
      { borderColor: this.theme.accent, selectList: this.theme.list },
      { paddingX: 1 },
    );
    this.historySearchEditor.onChange = () => this.searchHistory();
    this.questionEditor = new Editor(
      this.tui,
      { borderColor: this.theme.accent, selectList: this.theme.list },
      { paddingX: 1 },
    );
    this.questionEditor.onChange = () => {
      if (this.question?.editingOther) this.question.customError = "";
    };
    this.questionEditor.onSubmit = (value) => {
      if (!this.question?.editingOther) return;
      const answer = value.trim();
      const { maxCustomAnswerChars, controlCharacterPattern } = userInputLimits;
      if (
        !answer ||
        answer.length > maxCustomAnswerChars ||
        controlCharacterPattern.test(answer)
      ) {
        this.question.customError = `Use 1–${maxCustomAnswerChars} characters on one line.`;
        this.tui.requestRender();
        return;
      }
      this.acceptQuestionAnswer({
        id: this.question.questions[this.question.index]!.id,
        selected: [],
        customText: answer,
      });
    };
    this.conversationLayout = buildConversationLayout({
      output,
      options: this.options,
      theme: this.theme,
      list: this.list,
      hasSketchPanel: Boolean(this.sketchPanel),
      canLoadChanges: () => canLoadChanges,
      getRows: () => this.terminal.rows,
      isStarted: () => this.started,
      isExitPending: () => this.exitPending,
      getNotice: () => this.notice,
      isMenuVisible: () => this.menuVisible,
      getHistoryMatch: () => this.historyMatch,
      getApprovalRequest: () => this.approval?.request,
      getApprovalScroll: () => this.approvalScroll,
      setApprovalScroll: (scroll) => {
        this.approvalScroll = scroll;
      },
      hasRetryConfirmation: () => Boolean(this.retryConfirmation),
      getQuestion: () => this.question,
      getOptionPicker: () => this.optionPicker,
      getEditor: () => this.editor,
      historySearchEditor: this.historySearchEditor,
      questionEditor: this.questionEditor,
    });
    this.tui.setLayoutRoot(this.conversationLayout);
    this.tui.setFocus(this.editor);
    this.tui.addInputListener((data) => this.handleInput(data));
  }

  private createMessageEditor(): MessageEditor {
    const { planningMode } = this.options;
    const editor = new MessageEditor(
      this.tui,
      {
        borderColor: (text) =>
          (planningMode?.() ? blue : this.theme.accent)(text),
        selectList: this.theme.list,
      },
      { paddingX: 1 },
    );
    editor.queuedMessageCount = this.options.queuedMessageCount;
    editor.sessionTitle = this.options.sessionTitle;
    editor.mode = () =>
      planningMode?.()
        ? "Sketch"
        : this.theme.worktree
          ? "Worktree"
          : undefined;
    editor.onChange = (text) => {
      const slash = /^\/([a-z-]*)$/.exec(text);
      this.menuVisible = slash !== null;
      if (slash) this.list.setFilter(slash[1]!);
      this.tui.requestRender();
    };
    editor.onSubmit = (value) => this.submit(value);
    return editor;
  }

  rememberPrompt(content: InputContent): void {
    this.editor.addToHistory(sanitizePromptForHistory(content));
    this.searchHistory();
  }

  resetPromptHistory(
    prompts: readonly InputContent[],
    keepWithdrawnDrafts = false,
  ): void {
    if (this.viewingPanel && this.graphPanel?.mode === "changes")
      this.closePanel();
    if (!keepWithdrawnDrafts) this.withdrawnDrafts = [];
    this.finishHistorySearch();
    const draft = this.editor.getExpandedText();
    const focused = this.tui.getFocusedComponent() === this.editor;
    this.editor = this.createMessageEditor();
    for (const prompt of prompts) this.rememberPrompt(prompt);
    this.editor.setText(draft);
    if (focused) this.tui.setFocus(this.editor);
    this.tui.requestRender();
  }

  private searchHistory(start = 0): void {
    if (this.historyMatch === null) return;
    const query = this.historySearchEditor.getExpandedText().toLowerCase();
    const match = this.editor.recentPrompts.findIndex(
      (prompt, index) => index >= start && prompt.toLowerCase().includes(query),
    );
    if (match >= 0 || start === 0) this.historyMatch = match;
    this.tui.requestRender();
  }

  private finishHistorySearch(accept = false): void {
    if (this.historyMatch === null) return;
    const prompt = this.editor.recentPrompts[this.historyMatch];
    if (accept && prompt === undefined) return;
    this.historyMatch = null;
    if (accept && prompt !== undefined) this.editor.setText(prompt);
    this.tui.setFocus(this.editor);
    this.tui.requestRender();
  }

  restoreDraft(submission: DraftSubmission): void {
    this.withdrawnDrafts.push(submission);
    if (this.pending && this.loadWithdrawnDraft()) return;
    this.showNotice(
      "Prompt withdrawn. Press ↑ from an empty input to restore it.",
    );
  }

  private loadWithdrawnDraft(): boolean {
    if (
      this.editor.getText() ||
      this.historyMatch !== null ||
      this.viewingPanel ||
      this.viewingSketch ||
      this.question ||
      this.approval ||
      this.retryConfirmation ||
      this.optionPicker
    )
      return false;
    const submission = this.withdrawnDrafts.pop();
    if (!submission) return false;
    this.draft.restore(submission.attachments);
    this.editor.setText(submission.line);
    this.showNotice("Prompt restored to the input box.");
    return true;
  }

  openGraphs(): void {
    this.openPanel("graphs");
  }
  openChanges(): void {
    if (this.options.graphPanel?.loadChanges) this.openPanel("changes");
  }
  private enterOverlayLayout(layout: Component): void {
    this.finishHistorySearch();
    this.menuVisible = false;
    this.panelTopPending = false;
    this.tui.resetTextSelection();
    this.tui.setFocus(null);
    this.tui.setLayoutRoot(layout);
    this.tui.requestRender();
  }

  openSketchGraph(): void {
    if (
      !this.sketchPanel ||
      this.approval ||
      this.optionPicker ||
      this.retryConfirmation
    )
      return;
    this.closePanel();
    this.viewingSketch = true;
    this.sketchPanel.open();
    this.enterOverlayLayout(this.sketchPanel.layout);
  }

  showNotice(notice: string): void {
    this.notice = notice;
    this.tui.requestRender();
  }

  interrupt(notice: string): void {
    this.optionPicker?.finish(null);
    this.finishApproval(false);
    this.finishQuestion({ status: "cancelled", reason: "Run interrupted." });
    this.closePanel();
    this.menuVisible = false;
    this.showNotice(notice);
  }

  private openPanel(mode: PanelMode): void {
    if (
      !this.graphPanel ||
      this.approval ||
      this.optionPicker ||
      this.retryConfirmation ||
      (this.question && mode !== "changes")
    )
      return;
    this.viewingSketch = false;
    this.viewingPanel = true;
    this.graphPanel.open(mode);
    this.enterOverlayLayout(this.graphPanel.layout);
  }

  private closeUnavailableChanges(worktree?: boolean): boolean {
    if (
      !this.viewingPanel ||
      this.graphPanel?.mode !== "changes" ||
      (worktree ?? this.options.graphPanel?.loadChanges)
    )
      return false;
    this.closePanel();
    return true;
  }

  private closePanel(): void {
    if (!this.viewingPanel && !this.viewingSketch) return;
    this.viewingPanel = false;
    this.viewingSketch = false;
    this.panelTopPending = false;
    this.graphPanel?.close();
    this.tui.resetTextSelection();
    this.tui.setLayoutRoot(this.conversationLayout);
    this.tui.setFocus(
      this.question?.editingOther ? this.questionEditor : this.editor,
    );
    this.tui.requestRender();
  }

  private submit(value: string | null): void {
    this.notice = "";
    this.editor.setText("");
    this.tui.requestRender();
    if (this.pending) {
      const resolve = this.pending;
      this.pending = null;
      resolve(value);
    } else this.queued.push(value);
  }

  private pasteImage(
    load: () => ReturnType<typeof readClipboardImage>,
    failureFallback?: string,
  ): void {
    if (!this.imagesEnabled) {
      this.notice = "Images are disabled for this model.";
      this.tui.requestRender();
      return;
    }
    this.notice = "";
    const draft = this.draft;
    this.editor.insertTextAtCursor(
      draft.paste(
        load,
        (error) => {
          this.notice = `Image paste failed: ${error.message}`;
          if (this.started && this.draft === draft) {
            this.editor.setText(
              draft.removeFailedMarkers(this.editor.getExpandedText()),
            );
            this.tui.requestRender();
          }
        },
        failureFallback,
      ),
    );
  }

  private handleRetryInput(data: string): boolean {
    if (!this.retryConfirmation) return false;
    return handleRetryKeyInput(data, (retry) =>
      this.finishRetryConfirmation(retry),
    );
  }

  private handlePanelJump(
    data: string,
    panel: Pick<GraphPanel, "jumpTo">,
  ): boolean {
    const result = handlePanelJumpKey(data, panel, this.panelTopPending);
    this.panelTopPending = result.panelTopPending;
    return result.handled;
  }

  private handleGraphPanelInput(data: string): boolean {
    const panel = this.graphPanel;
    if (!panel) return false;
    return handleGraphPanelKeyInput(
      data,
      panel,
      {
        viewingPanel: this.viewingPanel,
        panelTopPending: this.panelTopPending,
        hasToolHistory: Boolean(this.options.graphPanel?.toolHistory),
        hasLoadChanges: Boolean(this.options.graphPanel?.loadChanges),
      },
      {
        setPanelTopPending: (pending) => {
          this.panelTopPending = pending;
        },
        openPanel: (mode) => this.openPanel(mode),
        closePanel: () => this.closePanel(),
        syncLayoutAndRender: () => {
          if (this.viewingPanel) this.tui.setLayoutRoot(panel.layout);
          this.tui.requestRender();
        },
      },
    );
  }

  private handleInput(data: string): { consume: true } | undefined {
    if (isKeyRelease(data)) return { consume: true };
    const ctrlC = matchesKey(data, "ctrl+c");
    // A key sent to a disappearing diff must not answer the review beneath it.
    if (this.closeUnavailableChanges() && !ctrlC) return { consume: true };
    const exitHandled = handleExitPendingInput(data, ctrlC, this.exitPending, {
      setExitPending: (pending) => {
        this.exitPending = pending;
      },
      requestRender: () => this.tui.requestRender(),
      triggerExit: () => {
        if (this.options.onExit) this.options.onExit();
        else this.submit(null);
      },
    });
    if (exitHandled) return exitHandled;
    if (this.historyMatch !== null && !ctrlC) {
      if (matchesKey(data, "ctrl+r")) this.searchHistory(this.historyMatch + 1);
      else if (matchesKey(data, "enter")) this.finishHistorySearch(true);
      else if (matchesKey(data, "escape")) this.finishHistorySearch();
      else return;
      return { consume: true };
    }
    // Esc closes the innermost open thing first: an approval or question prompt, the task
    // panel, or the command menu. Only an Esc with nothing open stops the run and graphs.
    if (matchesKey(data, "escape") && isKeyRepeat(data))
      return { consume: true };
    if (this.approval) {
      this.approvalScroll = handleApprovalKeyInput(
        data,
        ctrlC,
        this.approvalScroll,
        {
          finishApproval: (approved) => this.finishApproval(approved),
          onCtrlC: () => {
            this.notice = this.options.onCtrlC?.() ?? "Stopped the active run.";
          },
          requestRender: () => this.tui.requestRender(),
        },
      ).scroll;
      return { consume: true };
    }
    if (this.sketchPanel && matchesKey(data, "f4")) {
      if (!isKeyRepeat(data)) {
        if (this.viewingSketch) this.closePanel();
        else this.openSketchGraph();
      }
      return { consume: true };
    }
    if (this.viewingSketch && this.sketchPanel && !ctrlC) {
      if (!this.handlePanelJump(data, this.sketchPanel)) {
        if (matchesKey(data, "escape")) {
          if (!this.sketchPanel.back()) this.closePanel();
        } else this.sketchPanel.handleInput(data);
      }
      this.tui.requestRender();
      return { consume: true };
    }
    if (!ctrlC && !this.optionPicker && this.handleGraphPanelInput(data))
      return { consume: true };
    if (this.question) {
      return handleQuestionKeyInput(
        data,
        ctrlC,
        this.question,
        this.questionEditor,
        this.tui,
        {
          finishQuestion: (result) => this.finishQuestion(result),
          acceptQuestionAnswer: (answer) => this.acceptQuestionAnswer(answer),
          onCtrlC: () => {
            this.notice = this.options.onCtrlC?.() ?? "Stopped the active run.";
          },
        },
      );
    }
    if (this.optionPicker) {
      if (ctrlC) this.optionPicker.finish(null);
      else this.optionPicker.list.handleInput(data);
      this.tui.requestRender();
      return { consume: true };
    }
    if (ctrlC) {
      if (this.tui.getFocusedComponent() === this.editor) {
        this.editor.setText("");
        return { consume: true };
      }
      this.finishHistorySearch();
      this.closePanel();
      this.notice = this.options.onCtrlC?.() ?? "";
      this.tui.requestRender();
      return { consume: true };
    }
    const shortcut = handleConversationShortcutKey(
      data,
      {
        sendChordAt: this.sendChordAt,
        notice: this.notice,
        platform: this.platform,
        imagesEnabled: this.imagesEnabled,
        menuVisible: this.menuVisible,
      },
      {
        setSendChordAt: (at) => {
          this.sendChordAt = at;
        },
        setNotice: (notice) => {
          this.notice = notice;
        },
        onSendQueuedNow: this.options.onSendQueuedNow,
        openHistorySearch: () => {
          this.historyMatch = -1;
          this.historySearchEditor.setText("");
          this.tui.setFocus(this.historySearchEditor);
          this.tui.requestRender();
        },
        loadWithdrawnDraft: () => this.loadWithdrawnDraft(),
        pasteImage: (load, fallback) => this.pasteImage(load, fallback),
        closeMenu: () => {
          this.menuVisible = false;
        },
        onEscape: this.options.onEscape,
        interrupt: (status) => this.interrupt(status),
        requestRender: () => this.tui.requestRender(),
      },
    );
    if (shortcut) return shortcut;
    if (!this.menuVisible) return;
    return handleSlashMenuKeyInput(data, this.list, {
      requestRender: () => this.tui.requestRender(),
      submit: (command) => this.submit(command),
      setEditorText: (text) => this.editor.setText(text),
    });
  }

  selectOption(
    kind: OptionPickerKind,
    ids: readonly string[],
    currentId: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!ids.length || this.optionPicker || signal?.aborted)
      return Promise.resolve(null);
    this.finishHistorySearch();
    this.closePanel();
    this.menuVisible = false;
    this.start();
    const items = ids.map((id): SelectItem => ({
      value: id,
      label: id === currentId ? `${id} (current)` : id,
    }));
    const list = new SelectList(
      items,
      Math.max(1, Math.min(9, this.terminal.rows - 4)),
      this.theme.list,
    );
    const selectedIndex = ids.indexOf(currentId);
    if (selectedIndex >= 0) list.setSelectedIndex(selectedIndex);
    return new Promise((resolve) => {
      const cancel = () => finish(null);
      const finish = (id: string | null) => {
        this.optionPicker = null;
        signal?.removeEventListener("abort", cancel);
        if (!this.question?.editingOther) this.tui.setFocus(this.editor);
        this.tui.requestRender();
        resolve(id);
      };
      list.onCancel = cancel;
      list.onSelect = (item) => finish(item.value);
      this.optionPicker = { title: pickerTitles[kind], list, finish };
      signal?.addEventListener("abort", cancel, { once: true });
      if (!this.question?.editingOther) this.tui.setFocus(null);
      this.tui.requestRender();
    });
  }

  confirmRetry(): Promise<boolean> {
    if (this.retryConfirmation) return Promise.resolve(false);
    this.finishHistorySearch();
    this.start();
    return new Promise((resolve) => {
      this.retryConfirmation = resolve;
      this.tui.setFocus(null);
      this.tui.requestRender();
    });
  }

  private finishRetryConfirmation(retry: boolean): void {
    const resolve = this.retryConfirmation;
    if (!resolve) return;
    this.retryConfirmation = null;
    this.tui.setFocus(this.editor);
    this.tui.requestRender();
    resolve(retry);
  }

  private finishApproval(approved: boolean): void {
    const pending = this.approval;
    if (!pending) return;
    this.approval = null;
    this.approvalScroll = 0;
    if (pending.timer) clearTimeout(pending.timer);
    pending.signal?.removeEventListener("abort", pending.onAbort);
    this.output.beginConversationEntry();
    this.output.write(
      formatApprovalDecisionLine(pending.request, approved, this.theme.accent),
    );
    this.tui.requestRender();
    pending.resolve(approved);
  }

  private acceptQuestionAnswer(answer: {
    id: string;
    selected: string[];
    customText?: string;
  }): void {
    const state = this.question;
    if (!state) return;
    state.answers.push(answer);
    state.index++;
    state.selected = state.questions[state.index]?.presentation
      ?.requireSelection
      ? -1
      : 0;
    state.details = undefined;
    state.editingOther = false;
    state.customError = "";
    this.tui.setFocus(this.editor);
    if (state.index === state.questions.length)
      this.finishQuestion({ status: "answered", answers: state.answers });
    else this.tui.requestRender();
  }

  private finishQuestion(result: UserInputResult): void {
    const state = this.question;
    if (!state) return;
    state.signal?.removeEventListener("abort", state.onAbort);
    this.question = null;
    this.closePanel();
    this.tui.setFocus(this.editor);
    this.output.beginConversationEntry();
    appendConversationEntry(this.output, {
      role: "interaction",
      text: formatUserInputInteraction(state.questions, result),
      ts: new Date().toISOString(),
    });
    this.output.write("\n");
    this.tui.requestRender();
    state.resolve(result);
  }

  requestUserInput(
    questions: readonly UserInputQuestion[],
    signal?: AbortSignal,
  ): Promise<UserInputResult> {
    if (!this.started) this.start();
    if (this.question || this.approval || signal?.aborted) {
      return Promise.resolve({
        status: "unavailable",
        reason: "Interactive input is unavailable.",
      });
    }
    this.finishHistorySearch();
    this.closePanel();
    return new Promise((resolve) => {
      const onAbort = () =>
        this.finishQuestion({
          status: "cancelled",
          reason: "Run interrupted.",
        });
      this.question = {
        questions,
        index: 0,
        selected: questions[0]?.presentation?.requireSelection ? -1 : 0,
        editingOther: false,
        customError: "",
        answers: [],
        resolve,
        signal,
        onAbort,
      };
      this.menuVisible = false;
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      this.tui.requestRender();
    });
  }

  /** True when an active prompt or unstarted terminal prevents showing an async approval. */
  isPromptBusy(): boolean {
    return !this.started || Boolean(this.approval || this.question);
  }

  /** Review an approval request while preserving the user's current input draft. */
  requestApproval(
    request: ApprovalRequest,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (
      !this.started ||
      this.approval ||
      signal?.aborted ||
      ((request.kind === "schedule" ||
        request.kind === "worktree_subscription") &&
        this.question)
    )
      return Promise.resolve(false);
    this.finishHistorySearch();
    this.closePanel();
    return new Promise((resolve) => {
      const onAbort = () => this.finishApproval(false);
      let timer: NodeJS.Timeout | undefined;
      if (request.kind === "worktree_subscription") {
        const remainingMs = Math.max(0, request.deadlineAt - Date.now());
        timer = setTimeout(() => this.finishApproval(false), remainingMs);
        timer.unref();
      }
      this.approval = { request, resolve, signal, onAbort, timer };
      this.approvalScroll = 0;
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      this.tui.requestRender();
    });
  }

  private start(): void {
    if (this.started) return;
    this.detachOutput = this.output.attach(() => {
      this.closeUnavailableChanges();
      this.tui.requestRender();
    });
    try {
      this.tui.start();
      this.started = true;
      this.statusTimer = setInterval(
        () => this.tui.requestRender(),
        terminalDefaults.statusRefreshMs,
      );
      this.statusTimer.unref();
    } catch (error) {
      try {
        this.tui.stop({ preserveScreen: true });
      } catch {
        /* Preserve startup error. */
      }
      this.detachOutput();
      this.detachOutput = undefined;
      throw error;
    }
  }

  read(
    draft: ImageDraft,
    prefill: string,
    imagesEnabled: boolean,
  ): Promise<string | null> {
    this.draft = draft;
    this.imagesEnabled = imagesEnabled;
    if (prefill) this.editor.setText(prefill);
    this.start();
    const queued = this.queued.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    this.loadWithdrawnDraft();
    return new Promise((resolve) => {
      this.pending = resolve;
    });
  }

  private stopUi(preserveScreen: boolean): void {
    this.exitPending = false;
    if (!preserveScreen) this.closePanel();
    this.finishHistorySearch();
    this.finishRetryConfirmation(false);
    this.optionPicker?.finish(null);
    this.finishQuestion({ status: "cancelled", reason: "Input closed." });
    this.finishApproval(false);
    if (!preserveScreen && this.pending) {
      this.pending(null);
      this.pending = null;
    }
    if (!this.started) return;
    this.started = false;
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = undefined;
    this.tui.stop(preserveScreen ? { preserveScreen: true } : undefined);
    this.detachOutput?.();
    this.detachOutput = undefined;
  }

  suspend(): void {
    this.stopUi(true);
  }

  close(): void {
    this.stopUi(false);
  }
}
