import {
  Editor,
  getKeybindings,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type SelectItem,
} from "@earendil-works/pi-tui";
import type { ToolApprovalRequest } from "@axiom/core";
import type { ScheduleReview } from "@axiom/harness/schedules";
import type { SketchGraph } from "@axiom/harness";
import { terminalDefaults } from "@axiom/settings";
import type { GitChangeApproval } from "../docker/git_change_host.ts";
import type { GraphPanelOptions } from "./graph_panel.ts";
import type { ImagePreview } from "./image_preview.ts";
import {
  conversationBody,
  conversationSeparator,
  formatConversationHeader,
} from "./session_ui.ts";
import {
  renderMarkdownLine,
  renderMarkdownLines,
  type MarkdownState,
} from "./terminal_markdown.ts";
import { terminalOutput } from "./tool_activity.ts";

export const commands: SelectItem[] = [
  {
    value: "status",
    label: "/status",
    description: "Session, usage, and model performance",
  },
  {
    value: "models",
    label: "/models",
    description: "Choose a model from the gateway",
  },
  {
    value: "tasks",
    label: "/tasks",
    description: "Execution checklist, task graphs and active tools",
  },
  {
    value: "sketch",
    label: "/sketch",
    description: "Turn an idea into an actionable plan",
  },
  {
    value: "graphs",
    label: "/graphs",
    description: "Task graphs and subagent concurrency",
  },
  {
    value: "schedule",
    label: "/schedule",
    description: "Schedule future prompts for this session",
  },
  {
    value: "connect",
    label: "/connect",
    description: "List or connect directories",
  },
  {
    value: "worktree",
    label: "/worktree",
    description:
      "Worktree (status, changes, sync, ready, sub, inbox, accept, undo, discard)",
  },
  {
    value: "bridge",
    label: "/bridge",
    description:
      "Hot-start Bridge LAN WebUI & display QR code for mobile takeover",
  },
  { value: "effort", label: "/effort", description: "Choose reasoning effort" },
  {
    value: "permission",
    label: "/permission",
    description: "Show or change the session permission",
  },
  { value: "fast", label: "/fast", description: "Toggle Fast mode" },
  { value: "extension", label: "/extension", description: "Tool extensions" },
  {
    value: "instructions",
    label: "/instructions",
    description: "Custom model instructions",
  },
  { value: "skills", label: "/skills", description: "List and use skills" },
  { value: "sessions", label: "/sessions", description: "Recent sessions" },
  { value: "rename", label: "/rename", description: "Rename this session" },
  {
    value: "retry",
    label: "/retry",
    description: "Retry the interrupted model turn",
  },
  {
    value: "rewind",
    label: "/rewind",
    description: "Choose a conversation point",
  },
  { value: "new", label: "/new", description: "Start a new session" },
  { value: "help", label: "/help", description: "Show commands" },
  { value: "exit", label: "/exit", description: "Exit Axiom" },
];

export const pickerTitles = {
  models: "Choose a model",
  effort: "Choose reasoning effort",
  permission: "Choose a permission",
};
export type OptionPickerKind = keyof typeof pickerTitles;

export const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;
export const blue = (text: string) => `\x1b[38;5;33m${text}\x1b[0m`;
export const inverse = (text: string) => `\x1b[7m${text}\x1b[0m`;
export const red = (text: string) => `\x1b[31m${text}\x1b[0m`;
export const yellow = (text: string) => `\x1b[33m${text}\x1b[0m`;

const rightLabelFrameWidth = 6 + visibleWidth("「」"); // Separator, spaces, trailing rule, and quotes.
const minRightLabelColumns = rightLabelFrameWidth + 3;

export function labeledRule(
  label: string,
  width: number,
  labelColor: (text: string) => string,
  rightLabel = "",
  color = labelColor,
): string {
  const remaining = width - visibleWidth(`── ${label} `);
  if (remaining < 2) return color("─".repeat(width));
  const right =
    rightLabel && remaining >= minRightLabelColumns
      ? `「${truncateToWidth(rightLabel, remaining - rightLabelFrameWidth, "…")}」`
      : "";
  const gap = remaining - (right ? visibleWidth(` ${right} ──`) : 0);
  const suffix = right ? ` ${dim(right)}${color(" ──")}` : "";
  return `${color("── ")}${labelColor(label)}${color(` ${"─".repeat(gap)}`)}${suffix}`;
}

export class MessageEditor extends Editor {
  readonly recentPrompts: string[] = [];
  queuedMessageCount?: () => number;
  sessionTitle?: () => string | undefined;
  mode?: () => "Sketch" | "Worktree" | undefined;

  override addToHistory(text: string): void {
    const prompt = text.trim();
    if (!prompt) return;
    super.addToHistory(prompt);
    const existing = this.recentPrompts.indexOf(prompt);
    if (existing >= 0) this.recentPrompts.splice(existing, 1);
    this.recentPrompts.unshift(prompt);
    // Match the editor's arrow-key history limit and ordering.
    if (this.recentPrompts.length > terminalDefaults.maxRecentPrompts)
      this.recentPrompts.pop();
  }

  override handleInput(data: string): void {
    const submit = this.onSubmit;
    if (!submit || !getKeybindings().matches(data, "tui.input.submit"))
      return super.handleInput(data);
    // The editor trims its submit callback value. Capture the expanded text before that callback.
    const text = this.getExpandedText();
    this.onSubmit = (value) => submit(value === text.trim() ? text : value);
    try {
      super.handleInput(data);
    } finally {
      this.onSubmit = submit;
    }
  }

  protected override renderTopBorder(
    width: number,
    hiddenLineCount: number,
  ): string {
    const title = terminalOutput(this.sessionTitle?.() ?? "")
      .replace(/\s+/gu, " ")
      .trim();
    const mode = this.mode?.();
    const fullLabel = mode ? `Message(${mode})` : "Message";
    const modeLabel =
      mode && visibleWidth(`── ${fullLabel} ──`) > width ? mode : fullLabel;
    const queued = this.queuedMessageCount?.() ?? 0;
    const scrollHint = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more` : "";
    if (queued > 0) {
      const full = `${modeLabel} [queued for next turn: ${queued}]${scrollHint}`;
      const compact = `${modeLabel} [${queued}]${scrollHint}`;
      const reserve = title ? minRightLabelColumns : 2;
      if (visibleWidth(`── ${full} `) + reserve <= width)
        return labeledRule(full, width, this.borderColor, title);
      if (visibleWidth(`── ${compact} ──`) <= width)
        return labeledRule(compact, width, this.borderColor, title);
    }
    const label = `${modeLabel}${scrollHint}`;
    if (mode)
      return labeledRule(
        visibleWidth(`── ${label} ──`) <= width ? label : modeLabel,
        width,
        this.borderColor,
        title,
      );
    if (
      hiddenLineCount > 0 &&
      (!title || visibleWidth(`── ${label} ──`) > width)
    )
      return super.renderTopBorder(width, hiddenLineCount);
    return labeledRule(label, width, this.borderColor, title);
  }
}

export function wrapConversationText(text: string, width: number): string[] {
  return text.split("\n").flatMap((line) => {
    if (visibleWidth(line) <= width) return [line];
    const rail = /^(\s*\x1b\[2m│\x1b\[0m )(.*)$/.exec(line);
    const list = /^(\s*\x1b\[33m(?:•|\d+\.)\x1b\[0m )(.*)$/.exec(line);
    const indent = /^(\s+)(.*)$/.exec(line);
    const prefix = rail?.[1] ?? list?.[1] ?? indent?.[1];
    const content = rail?.[2] ?? list?.[2] ?? indent?.[2];
    if (!prefix || content === undefined || visibleWidth(prefix) >= width)
      return wrapTextWithAnsi(line, width);
    const hanging = list ? " ".repeat(visibleWidth(prefix)) : prefix;
    return wrapTextWithAnsi(content, width - visibleWidth(prefix)).map(
      (part, index) => `${index === 0 ? prefix : hanging}${part}`,
    );
  });
}

export class TerminalTheme {
  worktree = false;

  get accentCode(): string {
    return this.worktree ? "38;5;79" : "38;5;183";
  }

  get focusedAccentCode(): string {
    return this.worktree ? "38;5;122" : "38;5;189";
  }

  readonly accent = (text: string) => `\x1b[${this.accentCode}m${text}\x1b[0m`;
  readonly boldAccent = (text: string) =>
    `\x1b[1;${this.accentCode}m${text}\x1b[0m`;
  readonly list = {
    selectedPrefix: this.accent,
    selectedText: inverse,
    description: dim,
    scrollInfo: dim,
    noMatch: dim,
  };
}

function safeArchiveCut(text: string, wanted: number): number {
  let cut = Math.min(wanted, text.length);
  if (
    cut > 0 &&
    cut < text.length &&
    /[\uD800-\uDBFF]/.test(text[cut - 1]!) &&
    /[\uDC00-\uDFFF]/.test(text[cut]!)
  )
    cut++;
  const escape = text.lastIndexOf("\x1b[", cut);
  if (escape >= 0) {
    const end = /[\x40-\x7e]/.exec(text.slice(escape + 2));
    if (end && escape + 2 + end.index >= cut) cut = escape + 3 + end.index;
  }
  return cut;
}

/** Keeps streaming output above the active editor while a run continues. */
export type PreviewKind = "summary" | "text" | "assistant";

export type LiveOutputEvent =
  | { type: "write" | "markdown" | "summary"; text: string }
  | { type: "preview_delta"; kind: PreviewKind; text: string }
  | { type: "entry" | "clear" | "refresh" };

export class LiveOutput {
  private archived = "";
  private archivedWidth = 0;
  private archivedLines: string[] = [];
  private archivedMarkdownState: MarkdownState = { fenced: false };
  private lines: Array<{ text: string; markdown: boolean }> = [
    { text: "", markdown: false },
  ];
  private hasOutput = false;
  private trailingLineBreaks = 0;
  private preview = { text: "", summary: "", assistant: "" };
  private refresh: (() => void) | null = null;
  private readonly getConnectedDirs?: () => readonly string[];
  private relay?: (event: LiveOutputEvent) => void;
  private silent = false;

  constructor(
    getConnectedDirs?: () => readonly string[],
    relay?: (event: LiveOutputEvent) => void,
  ) {
    this.getConnectedDirs = getConnectedDirs;
    this.relay = relay;
  }

  setRelay(relay?: (event: LiveOutputEvent) => void): void {
    this.relay = relay;
  }

  setSilent(silent: boolean): void {
    this.silent = silent;
  }

  /** Deltas stay separate from other output so the final response can replace them atomically.
   * An untagged summary from an older host (or an empty reset) replaces the preview. */
  updateResponsePreview(text: string, kind?: PreviewKind): void {
    const safe = terminalOutput(text);
    if (this.relay)
      return this.relay(
        kind
          ? { type: "preview_delta", kind, text: safe }
          : { type: "summary", text: safe },
      );
    if (kind) this.preview[kind] += safe;
    else this.preview = { text: "", summary: safe, assistant: "" };
    this.refresh?.();
  }

  private archive(line: { text: string; markdown: boolean }): void {
    if (!line.markdown) this.archivedMarkdownState.fenced = false;
    this.archivedMarkdownState.connectedDirs = this.getConnectedDirs?.();
    const text = `${line.markdown ? renderMarkdownLine(line.text, this.archivedMarkdownState) : line.text}\n`;
    this.archived += text;
    const { maxArchivedChars, archiveRetentionRatio } =
      terminalDefaults.liveOutput;
    if (this.archived.length > maxArchivedChars) {
      // Keep space below the cap to avoid stripping and wrapping the archive on every line.
      const keep = Math.floor(maxArchivedChars * archiveRetentionRatio);
      this.archived = `[earlier output omitted]\n${stripTerminalSequences(this.archived).slice(-keep)}`;
      this.archivedWidth = 0;
    } else if (this.archivedWidth) {
      // Lines wrap independently, so the cached rows extend without re-wrapping the whole archive.
      this.archivedLines.push(
        ...wrapConversationText(text, this.archivedWidth).slice(0, -1),
      );
    }
  }

  private append(raw: string, markdown: boolean): void {
    // Every line shown to the user passes here. Markdown chunks are model text and keep no escape
    // sequences; plain chunks keep only the colors Axiom added around untrusted parts.
    const chunk = terminalOutput(raw, !markdown);
    if (this.relay)
      return this.relay({ type: markdown ? "markdown" : "write", text: chunk });
    for (const [index, part] of chunk.split("\n").entries()) {
      if (index > 0) this.lines.push({ text: "", markdown });
      let last = this.lines[this.lines.length - 1]!;
      if (part && last.text && last.markdown !== markdown) {
        last = { text: "", markdown };
        this.lines.push(last);
      }
      if (!last.text) last.markdown = markdown;
      last.text += part;
    }
    if (chunk) {
      this.hasOutput = true;
      const trailing = /\n+$/.exec(chunk)?.[0].length ?? 0;
      this.trailingLineBreaks =
        trailing === chunk.length
          ? this.trailingLineBreaks + trailing
          : trailing;
    }
    const { maxBufferedChars } = terminalDefaults.liveOutput;
    let size = this.lines.reduce((total, line) => total + line.text.length, 0);
    while (size > maxBufferedChars) {
      if (this.lines.length > 1) {
        const first = this.lines.shift()!;
        this.archive(first);
        size -= first.text.length;
      } else {
        const cut = safeArchiveCut(
          this.lines[0]!.text,
          size - maxBufferedChars,
        );
        const first = this.lines[0]!;
        this.archive({
          text: first.text.slice(0, cut),
          markdown: first.markdown,
        });
        first.text = first.text.slice(cut);
        size = first.text.length;
      }
    }
    if (this.refresh) this.refresh();
    else if (!this.silent) process.stdout.write(chunk);
  }

  write(chunk: string): void {
    this.append(chunk, false);
  }

  /** Render model text as a small Markdown subset without changing the saved text. */
  writeMarkdown(chunk: string): void {
    this.append(chunk, true);
  }

  /** Put the separator on the line immediately after the previous content. */
  beginConversationEntry(): void {
    if (this.relay) return this.relay({ type: "entry" });
    if (this.hasOutput && this.trailingLineBreaks === 0) {
      this.write("\n");
    } else if (this.refresh && this.trailingLineBreaks > 1) {
      // Extra rows are still in the TUI buffer; collapse them before rendering.
      while (
        this.trailingLineBreaks > 1 &&
        this.lines.length > 1 &&
        !this.lines.at(-1)!.text
      ) {
        this.lines.pop();
        this.trailingLineBreaks--;
      }
      this.refresh();
    }
  }

  attach(refresh: () => void): () => void {
    this.refresh = refresh;
    return () => {
      this.refresh = null;
    };
  }

  clear(): void {
    if (this.relay) return this.relay({ type: "clear" });
    this.archived = "";
    this.archivedWidth = 0;
    this.archivedLines = [];
    this.archivedMarkdownState = { fenced: false };
    this.lines = [{ text: "", markdown: false }];
    this.hasOutput = false;
    this.trailingLineBreaks = 0;
    this.preview = { text: "", summary: "", assistant: "" };
    this.refresh?.();
  }

  requestRender(): void {
    if (this.relay) this.relay({ type: "refresh" });
    else this.refresh?.();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    if (this.archived && this.archivedWidth !== safeWidth) {
      this.archivedLines = wrapConversationText(this.archived, safeWidth);
      if (this.archived.endsWith("\n")) this.archivedLines.pop();
      this.archivedWidth = safeWidth;
    }
    const state = {
      ...this.archivedMarkdownState,
      connectedDirs: this.getConnectedDirs?.(),
    };
    const buffered = this.lines.filter(
      (line, index) => line.text || index < this.lines.length - 1,
    );
    const rendered: string[] = [];
    for (let index = 0; index < buffered.length;) {
      if (!buffered[index]!.markdown) {
        state.fenced = false;
        rendered.push(buffered[index]!.text);
        index++;
        continue;
      }
      let end = index + 1;
      while (end < buffered.length && buffered[end]!.markdown) end++;
      rendered.push(
        ...renderMarkdownLines(
          buffered.slice(index, end).map((line) => line.text),
          state,
          safeWidth,
        ),
      );
      index = end;
    }
    const reasoningKind = this.preview.text ? "text" : "summary";
    for (const kind of [reasoningKind, "assistant"] as const) {
      const text = this.preview[kind];
      if (!text) continue;
      const role = kind === "assistant" ? "assistant" : "reasoning";
      rendered.push(
        conversationSeparator,
        formatConversationHeader(role, undefined, reasoningKind),
        ...renderMarkdownLines(
          conversationBody({ role, text }).split("\n"),
          { fenced: false, connectedDirs: state.connectedDirs },
          safeWidth,
        ),
      );
    }
    const text = rendered.join("\n");
    return text
      ? [...this.archivedLines, ...wrapConversationText(text, safeWidth)]
      : this.archivedLines;
  }
}

/** The second key of ⌘X ⌘S must follow within this window. */
export const sendNowChordMs = terminalDefaults.sendNowChordMs;

export interface InteractiveInputOptions {
  onEscape?: () => string | void;
  onCtrlC?: () => string | null;
  onExit?: () => void;
  exitSavesSession?: () => boolean;
  exitActionLabel?: () => string;
  /** ⌘X then ⌘S: send queued messages now instead of after the current step. */
  onSendQueuedNow?: () => string;
  header?: () => string;
  sessionTitle?: () => string | undefined;
  planningMode?: () => boolean;
  worktreeStarting?: () => boolean;
  status?: (showImagePreview?: boolean) => string;
  imagePreview?: () => ImagePreview | undefined;
  queuedMessageCount?: () => number;
  tasks?: (width: number) => string[];
  graphStatus?: (width: number) => string[];
  graphPanel?: GraphPanelOptions;
  sketchGraph?: () => SketchGraph;
}

export type ApprovalRequest =
  ToolApprovalRequest | GitChangeApproval | ScheduleReview;
