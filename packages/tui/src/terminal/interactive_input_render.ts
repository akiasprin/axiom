import {
  ScrollView,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  VStack,
  wrapTextWithAnsi,
  type Component,
  type Editor,
  type SelectList,
} from "@earendil-works/pi-tui";
import type { UserInputQuestion } from "@axiom/core";
import { renderQuestionPicker } from "./question_picker.ts";
import {
  dim,
  labeledRule,
  red,
  wrapConversationText,
  yellow,
  type ApprovalRequest,
  type InteractiveInputOptions,
  type LiveOutput,
  type MessageEditor,
  type TerminalTheme,
} from "./live_output.ts";

/** Strip ANSI/terminal escape sequences and control characters for single-line UI slots. */
export function sanitizeSingleLine(value: string): string {
  return stripTerminalSequences(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

/** Remaining whole seconds until an approval deadline (clamped at 0). */
export function approvalCountdownSeconds(
  deadlineAt: number,
  now = Date.now(),
): number {
  return Math.max(0, Math.ceil((deadlineAt - now) / 1000));
}

export function renderApprovalPromptLine(
  request: ApprovalRequest,
  width: number,
): string[] {
  if (request.kind === "worktree_subscription") {
    const remaining = approvalCountdownSeconds(request.deadlineAt);
    return wrapTextWithAnsi(
      yellow(
        `  y subscribe (${remaining}s) · n/Enter/Esc don't subscribe (auto-decline on timeout) · ↑/↓ review`,
      ),
      width,
    );
  }
  return wrapTextWithAnsi(
    yellow(
      request.kind === "connect_directory"
        ? "  y connect for this session · n/Enter/Esc deny · Ctrl+C stops work · ↑/↓ review"
        : request.kind === "git_change"
          ? "  y apply this change · n/Enter/Esc deny · Ctrl+C stops work · ↑/↓ review"
          : request.kind === "schedule"
            ? "  ↑/↓ review prompt · y approve · n/Enter/Esc deny · Ctrl+C stop"
            : "  y allow once · n/Enter/Esc deny · Ctrl+C stops work · ↑/↓ review command",
    ),
    width,
  );
}

export function renderApprovalDetailsBox(
  request: ApprovalRequest,
  width: number,
  rows: number,
  scroll: number,
): { lines: string[]; scroll: number } {
  // A raw "\r" returns the cursor to column 0, so harmless text could overwrite what is being
  // approved. Keep line breaks only in multiline fields.
  const safe = sanitizeSingleLine;
  const reviewLines = (value: string) =>
    stripTerminalSequences(value)
      .split(/\r?\n/)
      .map((line) =>
        line.replace(/\t/g, "  ").replace(/[\x00-\x1f\x7f-\x9f]/g, "\u2420"),
      );
  const rail = `  ${dim("│")}`;
  const rule = dim(`  ${"─".repeat(Math.max(1, Math.min(40, width - 2)))}`);
  const gitField = (label: string, value: string) =>
    `${rail} ${safe(label).padEnd(10)} ${safe(value)}`;
  const script =
    request.kind === "git_change" && request.content !== undefined
      ? reviewLines(request.content.replace(/\r?\n$/, ""))
      : [];
  const fields =
    request.kind === "git_change"
      ? [
          yellow("  Git change approval"),
          gitField("Change", request.title),
          ...request.fields.map(([label, value]) => gitField(label, value)),
          gitField("Reason", request.justification),
          // The warning and reason stay above the script so they are visible without scrolling.
          ...(request.warning ? [red(`  ! ${safe(request.warning)}`)] : []),
          ...(request.content !== undefined
            ? [
                gitField(
                  "Script",
                  `${script.length} line${script.length === 1 ? "" : "s"}${script.length > 4 ? ", ↑/↓ to read all" : ""}`,
                ),
                ...script.map((line) => `${rail}   ${line}`),
              ]
            : []),
        ]
      : request.kind === "connect_directory"
        ? [
            yellow("  Directory connection approval"),
            `${rail} Directory ${safe(request.directory)}`,
            `${rail} Access    ${request.permission}`,
            `${rail} Duration  current session until exit`,
            `${rail} Reason    ${safe(request.justification)}`,
          ]
        : request.kind === "schedule"
          ? [
              yellow("  Schedule approval"),
              `${rail} Session   ${safe(request.sessionId)}`,
              `${rail} Rule      ${safe(request.rule)}`,
              `${rail} Next run  ${safe(request.nextAt)}${request.firstRunEstimated ? " (estimated)" : ""}`,
              `${rail} Prompt`,
              ...reviewLines(request.prompt).map((line) => `${rail}   ${line}`),
            ]
          : request.kind === "worktree_subscription"
            ? [
                yellow(
                  `  Worktree subscription approval (${approvalCountdownSeconds(request.deadlineAt)}s)`,
                ),
                `${rail} Target    ${safe(request.targetLabel)}`,
                `${rail} Notice    ${safe(request.justification)}`,
                `${rail} Behavior  y follows future notices; timeout/deny stays muted`,
                `${rail} Later     /worktree sub ${safe(request.target)}`,
              ]
            : [
                yellow("  Host command approval"),
                `${rail} Reason    ${safe(request.justification)}`,
                `${rail} Directory ${safe(request.cwd)}`,
                `${rail} Timeout   ${request.timeoutMs} ms`,
                `${rail} Command`,
                ...reviewLines(request.command).map(
                  (line) => `${rail}   ${line}`,
                ),
                `${rail} Access    host files, network, and environment`,
              ];
  const details = [rule, ...fields, rule].flatMap((line) =>
    wrapConversationText(line, Math.max(1, width)),
  );
  const height =
    request.kind === "schedule"
      ? Math.max(
          1,
          Math.min(
            12,
            rows - renderApprovalPromptLine(request, width).length - 1,
          ),
        )
      : Math.max(3, Math.min(12, rows - 5));
  const clampedScroll = Math.min(scroll, Math.max(0, details.length - height));
  return {
    lines: details.slice(clampedScroll, clampedScroll + height),
    scroll: clampedScroll,
  };
}

export function renderHeaderBar(
  options: InteractiveInputOptions,
  theme: TerminalTheme,
  hasSketch: boolean,
  hasChanges: boolean,
  rows: number,
  width: number,
): string[] {
  const label = options.header?.();
  if (!label || rows < 7 || width < 1) return [];
  const safe = sanitizeSingleLine(label);
  const brand = theme.accent("❯ Axiom");
  const title = `${brand} ${dim(safe)}`;
  if (width < 34 && (!hasSketch || width < 2))
    return [truncateToWidth(title, width)];
  const fullKeys = `F2 Tools · F3 Graphs${hasSketch ? " · F4 Sketch" : ""}${hasChanges ? " · F5 Changes" : ""}`;
  const fullShortcutWidth = fullKeys.length + (hasChanges ? 33 : 28);
  let keys: string;
  if (width < 34) keys = width >= 18 ? "F4 Sketch" : "F4";
  else if (width < fullShortcutWidth)
    keys = `F2 · F3${hasSketch ? " · F4" : ""}${hasChanges ? " · F5" : ""}`;
  else keys = fullKeys;
  const left = truncateToWidth(
    width < 34 ? brand : title,
    Math.max(0, width - keys.length - 2),
  );
  const gap = Math.max(0, width - visibleWidth(left) - keys.length);
  return [truncateToWidth(`${left}${" ".repeat(gap)}${dim(keys)}`, width)];
}

export function renderSessionStatusPanel(
  options: InteractiveInputOptions,
  started: boolean,
  rows: number,
  width: number,
): string[] {
  if (width < 1) return [];
  const rail = width >= 20 ? `${dim("│")} ` : "";
  const contentWidth = Math.max(1, width - visibleWidth(rail));
  const plan = options.tasks?.(contentWidth) ?? [];
  const graphs = options.graphStatus?.(contentWidth) ?? [];
  const available = Math.max(1, Math.floor(rows / 3) - graphs.length);
  const planRows = plan.slice(0, available);
  if (plan.length > available)
    planRows[0] += ` · /tasks +${plan.length - available}`;
  const out = [...planRows, ...graphs].map((line) => {
    const fitted = truncateToWidth(line, contentWidth);
    return line.includes("\x1b[") ? fitted : dim(fitted);
  });
  const status = options.status?.(started);
  if (status) {
    const safeStatus = sanitizeSingleLine(status);
    out.push(...wrapTextWithAnsi(safeStatus, contentWidth).map(dim));
  }
  return out.map((row) => truncateToWidth(`${rail}${row}`, width));
}

export function renderSessionStatusDivider(
  theme: TerminalTheme,
  panelHeight: number,
  rows: number,
  width: number,
): string[] {
  // Leave room for the conversation and input on short terminals.
  return panelHeight > 0 && rows - panelHeight >= 7
    ? [labeledRule("Session status", width, theme.accent, "", dim)]
    : [];
}

export interface MessageInputRenderState {
  theme: TerminalTheme;
  approvalRequest?: ApprovalRequest;
  hasRetryConfirmation: boolean;
  question: {
    questions: readonly UserInputQuestion[];
    index: number;
    selected: number;
    details?: { scroll: number; pageSize: number };
    editingOther: boolean;
    customError: string;
  } | null;
  optionPicker: { title: string; list: SelectList } | null;
  historyMatch: number | null;
  editor: MessageEditor;
  historySearchEditor: Editor;
  questionEditor: Editor;
  rows: number;
}

export function renderMessageInputArea(
  state: MessageInputRenderState,
  width: number,
): string[] {
  if (state.approvalRequest?.kind === "schedule") return [];
  if (state.hasRetryConfirmation)
    return wrapTextWithAnsi(
      yellow(
        "  Retry the interrupted model turn now? · Y/Enter/Space retry · Esc/other keys later",
      ),
      width,
    );
  const { question } = state;
  if (question) {
    // Reserve space for the session header and recent conversation above the picker.
    const height = Math.max(
      1,
      state.rows -
        (state.rows >= 7 ? Math.max(2, Math.floor(state.rows / 5)) : 0),
    );
    return renderQuestionPicker(width, height, {
      theme: state.theme,
      question: question.questions[question.index]!,
      index: question.index,
      total: question.questions.length,
      selected: question.selected,
      details: question.details,
      custom: question.editingOther
        ? {
            render: (w) => state.questionEditor.render(w),
            error: question.customError,
          }
        : undefined,
    });
  }
  if (state.optionPicker && !state.approvalRequest)
    return [
      truncateToWidth(
        yellow(`  ${sanitizeSingleLine(state.optionPicker.title)}`),
        width,
      ),
      ...state.optionPicker.list
        .render(width)
        .map((line) => truncateToWidth(line, width)),
      truncateToWidth(dim("  ↑/↓ navigate · Enter select · Esc cancel"), width),
    ];
  if (state.historyMatch === null) return state.editor.render(width);
  const prompt = state.editor.recentPrompts[state.historyMatch];
  const preview =
    prompt === undefined
      ? dim("  No matching messages")
      : `  ${state.theme.accent("❯")} ${sanitizeSingleLine(prompt.replace(/\s*\n\s*/g, " ↵ "))}`;
  return [
    ...wrapTextWithAnsi(
      dim("  History search · Ctrl+R older · Enter load · Esc cancel"),
      width,
    ),
    ...state.historySearchEditor.render(width),
    truncateToWidth(preview, width),
  ];
}

export interface ConversationLayoutCallbacks {
  output: LiveOutput;
  options: InteractiveInputOptions;
  theme: TerminalTheme;
  list: SelectList;
  hasSketchPanel: boolean;
  canLoadChanges: () => boolean;
  getRows: () => number;
  isStarted: () => boolean;
  isExitPending: () => boolean;
  getNotice: () => string;
  isMenuVisible: () => boolean;
  getHistoryMatch: () => number | null;
  getApprovalRequest: () => ApprovalRequest | undefined;
  getApprovalScroll: () => number;
  setApprovalScroll: (scroll: number) => void;
  hasRetryConfirmation: () => boolean;
  getQuestion: () => MessageInputRenderState["question"];
  getOptionPicker: () => MessageInputRenderState["optionPicker"];
  getEditor: () => MessageEditor;
  historySearchEditor: Editor;
  questionEditor: Editor;
}

export function buildConversationLayout(
  callbacks: ConversationLayoutCallbacks,
): VStack {
  const { output, options, theme, list } = callbacks;
  const outputLine: Component = {
    render: (width) => output.render(width),
    invalidate: () => {},
  };
  const noticeLine: Component = {
    render: (width) => {
      const exitAction =
        options.exitActionLabel?.() ??
        (options.exitSavesSession?.() === false ? "exit" : "save and exit");
      const notice = callbacks.isExitPending()
        ? `Ctrl+C again to ${exitAction}`
        : callbacks.getNotice();
      return notice &&
        !callbacks.getApprovalRequest() &&
        !callbacks.getQuestion() &&
        width > 0
        ? [red(truncateToWidth(sanitizeSingleLine(notice), width))]
        : [];
    },
    invalidate: () => {},
  };
  const approvalLine: Component = {
    render: (width) => {
      const request = callbacks.getApprovalRequest();
      return request ? renderApprovalPromptLine(request, width) : [];
    },
    invalidate: () => {},
  };
  const approvalDetails: Component = {
    render: (width) => {
      const request = callbacks.getApprovalRequest();
      if (!request) return [];
      const rendered = renderApprovalDetailsBox(
        request,
        width,
        callbacks.getRows(),
        callbacks.getApprovalScroll(),
      );
      callbacks.setApprovalScroll(rendered.scroll);
      return rendered.lines;
    },
    invalidate: () => {},
  };
  const menu: Component = {
    render: (width) =>
      callbacks.isMenuVisible() &&
      !callbacks.getApprovalRequest() &&
      !callbacks.getQuestion() &&
      callbacks.getHistoryMatch() === null
        ? list.render(width)
        : [],
    invalidate: () => list.invalidate(),
  };
  const header: Component = {
    render: (width) =>
      renderHeaderBar(
        options,
        theme,
        callbacks.hasSketchPanel,
        callbacks.canLoadChanges(),
        callbacks.getRows(),
        width,
      ),
    invalidate: () => {},
  };
  const showSessionPanel = () =>
    !callbacks.getApprovalRequest() &&
    !callbacks.getQuestion() &&
    !callbacks.hasRetryConfirmation() &&
    !callbacks.getOptionPicker() &&
    callbacks.getHistoryMatch() === null;
  const sessionPanel: Component = {
    render: (width) =>
      showSessionPanel()
        ? renderSessionStatusPanel(
            options,
            callbacks.isStarted(),
            callbacks.getRows(),
            width,
          )
        : [],
    invalidate: () => {},
  };
  const sessionDivider: Component = {
    render: (width) =>
      showSessionPanel()
        ? renderSessionStatusDivider(
            theme,
            sessionPanel.render(width).length,
            callbacks.getRows(),
            width,
          )
        : [],
    invalidate: () => {},
  };
  const scroll = new ScrollView(outputLine, {
    follow: "end",
    primary: true,
    scrollbar: "auto",
  });
  const messageInput: Component = {
    render: (width) =>
      renderMessageInputArea(
        {
          theme,
          approvalRequest: callbacks.getApprovalRequest(),
          hasRetryConfirmation: callbacks.hasRetryConfirmation(),
          question: callbacks.getQuestion(),
          optionPicker: callbacks.getOptionPicker(),
          historyMatch: callbacks.getHistoryMatch(),
          editor: callbacks.getEditor(),
          historySearchEditor: callbacks.historySearchEditor,
          questionEditor: callbacks.questionEditor,
          rows: callbacks.getRows(),
        },
        width,
      ),
    invalidate: () => {
      callbacks.getEditor().invalidate();
      callbacks.historySearchEditor.invalidate();
      callbacks.questionEditor.invalidate();
    },
  };
  const footer = new VStack([
    noticeLine,
    approvalDetails,
    approvalLine,
    menu,
    messageInput,
  ]);
  const imagePreview: Component = {
    render: (width) => {
      // stop() can render the conversation to the normal screen.
      const preview = callbacks.isStarted() && options.imagePreview?.();
      if (!preview || !showSessionPanel()) return [];
      const rows = callbacks.getRows();
      const occupiedRows =
        header.render(width).length +
        sessionDivider.render(width).length +
        sessionPanel.render(width).length +
        footer.render(width).length;
      // Reserve two conversation rows and bound the preview on tall terminals.
      const maxRows = Math.min(
        10,
        Math.floor(rows / 3),
        rows - occupiedRows - 2,
      );
      return preview.render(width, maxRows);
    },
    invalidate: () => options.imagePreview?.()?.invalidate(),
  };
  return new VStack([
    { component: header, shrink: 0 },
    { component: scroll, basis: 0, grow: 1 },
    { component: sessionDivider, shrink: 1 },
    { component: sessionPanel, shrink: 0 },
    { component: imagePreview, shrink: 0 },
    { component: footer, basis: "auto", shrink: 0 },
  ]);
}
