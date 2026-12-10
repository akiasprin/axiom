import {
  decodePrintableKey,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  parseKey,
  stripTerminalSequences,
  type Editor,
  type SelectList,
  type TuiAltScreen,
} from "@earendil-works/pi-tui";
import type {
  InputContent,
  UserInputQuestion,
  UserInputResult,
} from "@axiom/core";
import type { GraphPanel, PanelMode } from "./graph_panel.ts";
import {
  imagePathFromPaste,
  readClipboardImage,
  readImageFile,
} from "./image_input.ts";
import { questionCustomLabel } from "./question_picker.ts";
import { dim, sendNowChordMs, type ApprovalRequest } from "./live_output.ts";

export interface QuestionState {
  questions: readonly UserInputQuestion[];
  index: number;
  selected: number;
  details?: { scroll: number; pageSize: number };
  editingOther: boolean;
  customError: string;
  answers: Array<{ id: string; selected: string[]; customText?: string }>;
  resolve: (result: UserInputResult) => void;
  signal?: AbortSignal;
  onAbort: () => void;
}

export function formatApprovalDecisionLine(
  request: ApprovalRequest,
  approved: boolean,
  accent: (text: string) => string,
): string {
  if (request.kind === "worktree_subscription") {
    const label = stripTerminalSequences(request.targetLabel).replace(
      /[\x00-\x1f\x7f-\x9f]/g,
      " ",
    );
    const target = stripTerminalSequences(request.target).replace(
      /[\x00-\x1f\x7f-\x9f]/g,
      " ",
    );
    const decision = approved
      ? accent(`  ✓ Subscribed to ${label} (following future notices)`)
      : dim(
          `  Not subscribed to ${label} (muted; use /worktree sub ${target} later)`,
        );
    return `${dim(`  ${"─".repeat(30)}`)}\n${decision}\n`;
  }
  const label =
    request.kind === "connect_directory"
      ? "Directory connection"
      : request.kind === "git_change"
        ? `Git change (${request.title})`
        : request.kind === "schedule"
          ? "Schedule"
          : "Host command";
  const suffix = request.kind === "host_command" ? " once" : "";
  const decision = approved
    ? accent(`  ✓ ${label} approved${suffix}`)
    : dim(`  ${label} denied`);
  return `${dim(`  ${"─".repeat(30)}`)}\n${decision}\n`;
}

export function handleRetryKeyInput(
  data: string,
  finishRetryConfirmation: (retry: boolean) => void,
): boolean {
  if (isKeyRelease(data)) return true;
  const key = parseKey(data);
  // Leave non-key input such as terminal replies available to the TUI.
  if (!key && !decodePrintableKey(data) && !/^[^\p{Cc}]+$/u.test(data))
    return false;
  finishRetryConfirmation(
    key === "y" ||
      key === "Y" ||
      key === "shift+y" ||
      key === "enter" ||
      key === "space",
  );
  return true;
}

export function handlePanelJumpKey(
  data: string,
  panel: Pick<GraphPanel, "jumpTo">,
  panelTopPending: boolean,
): { handled: boolean; panelTopPending: boolean } {
  if (matchesKey(data, "g")) {
    let nextPending = panelTopPending;
    if (!isKeyRepeat(data)) {
      if (panelTopPending) panel.jumpTo("start");
      nextPending = !panelTopPending;
    }
    return { handled: true, panelTopPending: nextPending };
  }
  if (data === "gg") {
    panel.jumpTo("start");
    return { handled: true, panelTopPending: false };
  }
  if (matchesKey(data, "shift+g")) {
    panel.jumpTo("end");
    return { handled: true, panelTopPending: false };
  }
  return { handled: false, panelTopPending: false };
}

export function handleGraphPanelKeyInput(
  data: string,
  panel: GraphPanel,
  state: {
    viewingPanel: boolean;
    panelTopPending: boolean;
    hasToolHistory: boolean;
    hasLoadChanges: boolean;
  },
  callbacks: {
    setPanelTopPending: (pending: boolean) => void;
    openPanel: (mode: PanelMode) => void;
    closePanel: () => void;
    syncLayoutAndRender: () => void;
  },
): boolean {
  const childTools = state.viewingPanel && panel.canToggleChildTools;
  const mode: PanelMode | undefined = matchesKey(data, "f3")
    ? "graphs"
    : (childTools || state.hasToolHistory) && matchesKey(data, "f2")
      ? "tools"
      : matchesKey(data, "f5") && state.hasLoadChanges
        ? "changes"
        : undefined;
  if (mode) {
    if (!isKeyRepeat(data)) {
      if (mode === "tools" && childTools) {
        callbacks.setPanelTopPending(false);
        panel.toggleChildTools();
      } else if (state.viewingPanel && panel.mode === mode)
        callbacks.closePanel();
      else callbacks.openPanel(mode);
    }
    return true;
  }
  if (!state.viewingPanel) return false;
  const jump = handlePanelJumpKey(data, panel, state.panelTopPending);
  callbacks.setPanelTopPending(jump.panelTopPending);
  if (!jump.handled) {
    if (matchesKey(data, "escape")) {
      if (!panel.back()) callbacks.closePanel();
    } else panel.handleInput(data);
  }
  callbacks.syncLayoutAndRender();
  return true;
}

export function handleApprovalKeyInput(
  data: string,
  ctrlC: boolean,
  scroll: number,
  callbacks: {
    finishApproval: (approved: boolean) => void;
    onCtrlC: () => void;
    requestRender: () => void;
  },
): { scroll: number } {
  let nextScroll = scroll;
  if (matchesKey(data, "y")) callbacks.finishApproval(true);
  else if (ctrlC) {
    callbacks.finishApproval(false);
    callbacks.onCtrlC();
  } else if (
    matchesKey(data, "n") ||
    matchesKey(data, "enter") ||
    matchesKey(data, "escape")
  )
    callbacks.finishApproval(false);
  else if (matchesKey(data, "up")) nextScroll = Math.max(0, scroll - 1);
  else if (matchesKey(data, "down")) nextScroll = scroll + 1;
  callbacks.requestRender();
  return { scroll: nextScroll };
}

export function handleQuestionKeyInput(
  data: string,
  ctrlC: boolean,
  state: QuestionState,
  questionEditor: Editor,
  tui: TuiAltScreen,
  callbacks: {
    finishQuestion: (result: UserInputResult) => void;
    acceptQuestionAnswer: (answer: {
      id: string;
      selected: string[];
      customText?: string;
    }) => void;
    onCtrlC: () => void;
  },
): { consume: true } | undefined {
  const current = state.questions[state.index]!;
  const toggleDetails =
    !state.editingOther &&
    current.presentation?.details &&
    (matchesKey(data, "d") || matchesKey(data, "shift+d"));
  if (ctrlC) {
    callbacks.finishQuestion({
      status: "cancelled",
      reason: "Run interrupted.",
    });
    callbacks.onCtrlC();
  } else if (toggleDetails) {
    if (!isKeyRepeat(data))
      state.details = state.details ? undefined : { scroll: 0, pageSize: 1 };
  } else if (state.details) {
    if (matchesKey(data, "escape")) state.details = undefined;
    else if (matchesKey(data, "up"))
      state.details.scroll = Math.max(0, state.details.scroll - 1);
    else if (matchesKey(data, "down")) state.details.scroll++;
    else if (matchesKey(data, "pageUp"))
      state.details.scroll = Math.max(
        0,
        state.details.scroll - state.details.pageSize,
      );
    else if (matchesKey(data, "pageDown"))
      state.details.scroll += state.details.pageSize;
  } else if (matchesKey(data, "escape")) {
    callbacks.finishQuestion({
      status: "cancelled",
      reason: "User cancelled the question.",
    });
  } else if (state.editingOther) {
    return;
  } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
    const count =
      current.options.length + Number(Boolean(questionCustomLabel(current)));
    const up = matchesKey(data, "up");
    state.selected =
      state.selected < 0
        ? up
          ? count - 1
          : 0
        : (state.selected + (up ? count - 1 : 1)) % count;
  } else if (matchesKey(data, "enter")) {
    if (
      state.selected < 0 ||
      (current.presentation?.requireSelection && isKeyRepeat(data))
    )
      return { consume: true };
    if (state.selected === current.options.length) {
      state.editingOther = true;
      questionEditor.setText("");
      tui.setFocus(questionEditor);
    } else {
      callbacks.acceptQuestionAnswer({
        id: current.id,
        selected: [current.options[state.selected]!.id],
      });
    }
  }
  tui.requestRender();
  return { consume: true };
}

export function handleSlashMenuKeyInput(
  data: string,
  list: SelectList,
  callbacks: {
    requestRender: () => void;
    submit: (command: string) => void;
    setEditorText: (text: string) => void;
  },
): { consume: true } | undefined {
  if (matchesKey(data, "up") || matchesKey(data, "down")) {
    list.handleInput(data);
    callbacks.requestRender();
    return { consume: true };
  }
  if (matchesKey(data, "tab") || matchesKey(data, "enter")) {
    const selected = list.getSelectedItem();
    if (!selected) return;
    const command = `/${selected.value}`;
    if (matchesKey(data, "enter")) callbacks.submit(command);
    else
      callbacks.setEditorText(
        `${command}${selected.value === "rewind" || selected.value === "effort" || selected.value === "permission" || selected.value === "extension" || selected.value === "skills" ? " " : ""}`,
      );
    return { consume: true };
  }
}

export function sanitizePromptForHistory(content: InputContent): string {
  const text =
    typeof content === "string"
      ? content
      : content
          .filter((part) => part.kind === "text")
          .map((part) => part.text)
          .join("");
  const editable = stripTerminalSequences(text)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  // Store the escaped form of a literal slash prompt so that Enter sends it as a message.
  return editable.replace(/^(\s*)\//, "$1//");
}

export function handleConversationShortcutKey(
  data: string,
  state: {
    sendChordAt: number;
    notice: string;
    platform: NodeJS.Platform;
    imagesEnabled: boolean;
    menuVisible: boolean;
  },
  callbacks: {
    setSendChordAt: (at: number) => void;
    setNotice: (notice: string) => void;
    onSendQueuedNow?: () => string | undefined;
    openHistorySearch: () => void;
    loadWithdrawnDraft: () => boolean;
    pasteImage: (
      load: () => ReturnType<typeof readClipboardImage>,
      failureFallback?: string,
    ) => void;
    closeMenu: () => void;
    onEscape?: () => string | void;
    interrupt: (status: string) => void;
    requestRender: () => void;
  },
): { consume: true } | undefined {
  // ⌘X then ⌘S. Reported only by terminals that forward ⌘ through the Kitty keyboard protocol.
  const chordPrompt = "⌘X. Press ⌘S to send queued messages now.";
  if (matchesKey(data, "super+x")) {
    if (!isKeyRepeat(data)) {
      callbacks.setSendChordAt(Date.now());
      callbacks.setNotice(chordPrompt);
      callbacks.requestRender();
    }
    return { consume: true };
  }
  const chordPending =
    state.sendChordAt > 0 && Date.now() - state.sendChordAt <= sendNowChordMs;
  callbacks.setSendChordAt(0);
  if (chordPending && matchesKey(data, "super+s")) {
    if (!isKeyRepeat(data))
      callbacks.setNotice(callbacks.onSendQueuedNow?.() ?? "");
    callbacks.requestRender();
    return { consume: true };
  }
  if (state.notice === chordPrompt) callbacks.setNotice("");
  if (matchesKey(data, "ctrl+r")) {
    callbacks.openHistorySearch();
    return { consume: true };
  }
  if (matchesKey(data, "up") && callbacks.loadWithdrawnDraft())
    return { consume: true };
  if (matchesKey(data, "ctrl+v")) {
    callbacks.pasteImage(readClipboardImage);
    return { consume: true };
  }
  // macOS terminals can turn an image paste into a file path. Other platforms keep paths as text.
  if (
    state.platform === "darwin" &&
    state.imagesEnabled &&
    data.startsWith("\x1b[200~") &&
    data.endsWith("\x1b[201~")
  ) {
    const pastedText = data.slice(6, -6);
    const filePath = imagePathFromPaste(pastedText);
    if (filePath) {
      callbacks.pasteImage(() => readImageFile(filePath), pastedText);
      return { consume: true };
    }
  }
  if (matchesKey(data, "escape")) {
    if (state.menuVisible) callbacks.closeMenu();
    else {
      const status = callbacks.onEscape?.();
      if (status) {
        callbacks.interrupt(status);
        return { consume: true };
      }
      callbacks.setNotice("");
    }
    callbacks.requestRender();
    return { consume: true };
  }
}

export function isMeaningfulKeyEvent(data: string): boolean {
  return Boolean(
    parseKey(data) ||
    decodePrintableKey(data) ||
    data.startsWith("\x1b[200~") ||
    /^[^\p{Cc}]+$/u.test(data),
  );
}

export function handleExitPendingInput(
  data: string,
  ctrlC: boolean,
  exitPending: boolean,
  callbacks: {
    setExitPending: (pending: boolean) => void;
    requestRender: () => void;
    triggerExit: () => void;
  },
): { consume: true } | undefined {
  if (ctrlC) {
    if (isKeyRepeat(data)) return { consume: true };
    const next = !exitPending;
    callbacks.setExitPending(next);
    callbacks.requestRender();
    if (!next) {
      callbacks.triggerExit();
      return { consume: true };
    }
  } else if (exitPending && isMeaningfulKeyEvent(data)) {
    callbacks.setExitPending(false);
    callbacks.requestRender();
  }
}
