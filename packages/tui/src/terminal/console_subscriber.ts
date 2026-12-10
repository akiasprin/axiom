import type { ModelResponse, PermissionMode } from "@axiom/core";
import { ResponseReasoning, type Agent, type AgentEvent } from "@axiom/harness";
import { terminalColors } from "@axiom/settings";
import type { PreviewKind } from "./live_output.ts";
import {
  conversationSeparator,
  formatConversationHeader,
} from "./session_ui.ts";
import { renderMarkdownText } from "./terminal_markdown.ts";
import {
  formatToolEnd,
  formatToolStart,
  formatToolTarget,
  terminalLabel,
  terminalOutput,
} from "./tool_activity.ts";

const { DIM, YELLOW, RESET } = terminalColors;

export function attachConsoleSubscriber(
  agent: Agent,
  write: (text: string) => void = (text) => process.stdout.write(text),
  conversation = false,
  writeMarkdown: (text: string) => void = write,
  beginConversationEntry: () => void = () => write("\n"),
  preview?: (text: string, kind?: PreviewKind) => void,
  getConnectedDirs?: () => readonly string[],
  permission?: PermissionMode,
): {
  unsubscribe: () => void;
  breakText: () => void;
  replayInFlight: () => void;
} {
  type Block = "assistant" | "reasoning_text" | "reasoning_summary";
  let activeBlock: Block | null = null;
  let bodyAtLineStart = true;
  let streamedText = "";
  let reasoning = new ResponseReasoning();
  let committed = false;
  let writtenText = "";
  const toolTargets = new Map<string, string>();
  const activeToolStarts = new Map<string, string>();
  let turnInProgress = false;
  const writeBody = (text: string, output = writeMarkdown) => {
    let rendered = "";
    for (const char of text) {
      if (bodyAtLineStart && char !== "\n") {
        if (conversation) rendered += "  ";
        bodyAtLineStart = false;
      }
      rendered += char;
      if (char === "\n") bodyAtLineStart = true;
    }
    output(rendered);
  };
  const breakText = () => {
    if (activeBlock && !bodyAtLineStart) write("\n");
    activeBlock = null;
    bodyAtLineStart = true;
  };
  const resetResponseDisplay = () => {
    preview?.("");
    committed = false;
    streamedText = "";
    writtenText = "";
    reasoning = new ResponseReasoning();
  };
  const startText = (kind: Block) => {
    if (activeBlock === kind) return;
    breakText();
    const header =
      kind === "assistant"
        ? conversation
          ? formatConversationHeader("assistant", new Date().toISOString())
          : null
        : formatConversationHeader(
            "reasoning",
            new Date().toISOString(),
            kind === "reasoning_text" ? "text" : "summary",
          );
    if (conversation) beginConversationEntry();
    write(
      header
        ? `${conversation ? `${conversationSeparator}\n` : "\n"}${header}\n`
        : "\n",
    );
    activeBlock = kind;
    bodyAtLineStart = true;
  };
  const finishResponse = (response?: ModelResponse) => {
    if (committed) return;
    committed = true;
    preview?.("");
    const { kind, text } = reasoning.complete(response);
    // Interactive previews can be replaced. A pipe can only append to text already written.
    const writtenReasoning =
      !preview && reasoning.kind === "text" ? reasoning.text : "";
    if (
      text.startsWith(writtenReasoning) &&
      text.length > writtenReasoning.length
    ) {
      startText(kind === "text" ? "reasoning_text" : "reasoning_summary");
      const rest = text.slice(writtenReasoning.length);
      if (kind === "summary" && !preview) {
        writeBody(rest, (part) =>
          write(renderMarkdownText(part, undefined, getConnectedDirs?.())),
        );
      } else writeBody(rest);
    }
    const fullText = response?.text ?? streamedText;
    if (
      fullText.startsWith(writtenText) &&
      fullText.length > writtenText.length
    ) {
      startText("assistant");
      writeBody(fullText.slice(writtenText.length));
    }
    breakText();
  };
  const unsubscribe = agent.subscribe((ev: AgentEvent) => {
    switch (ev.type) {
      case "turn_start":
        turnInProgress = true;
        toolTargets.clear();
        activeToolStarts.clear();
        activeBlock = null;
        bodyAtLineStart = true;
        resetResponseDisplay();
        break;
      case "model_retry":
        if (ev.operation === "response" && ev.afterOutput) {
          finishResponse();
          write(`${YELLOW}[model output interrupted · retrying]${RESET}\n`);
          resetResponseDisplay();
        }
        break;
      case "context_activity":
        if (
          ev.activity.kind === "compaction" &&
          ev.activity.status === "completed"
        ) {
          breakText();
          write(`${DIM}  ↳ Context compacted · ${ev.activity.mode}${RESET}\n`);
        }
        break;
      case "text_delta":
        streamedText += ev.delta;
        if (preview) preview(ev.delta, "assistant");
        else if (!reasoning.text || reasoning.kind === "text") {
          // Wait for the final selection if a summary may still be superseded.
          startText("assistant");
          writeBody(streamedText.slice(writtenText.length));
          writtenText = streamedText;
        }
        break;
      case "reasoning_delta": {
        const delta = reasoning.append(ev);
        if (!delta) break;
        if (preview) preview(delta, ev.kind);
        else if (ev.kind === "text") {
          startText("reasoning_text");
          writeBody(delta);
        }
        break;
      }
      case "model_response":
        // Complete the conversation entry before any tool from that response runs.
        finishResponse(ev.response);
        break;
      case "tool_call_start": {
        breakText();
        const dirs = getConnectedDirs?.();
        const args = ev.args ?? {};
        toolTargets.set(ev.call.id, formatToolTarget(ev.call.name, args, dirs));
        const formattedStart = formatToolStart(
          ev.call.name,
          args,
          dirs,
          permission,
        );
        activeToolStarts.set(ev.call.id, formattedStart);
        write(`${DIM}  ${formattedStart}${RESET}\n`);
        break;
      }
      case "tool_call_end": {
        const target = toolTargets.get(ev.call.id) ?? "";
        toolTargets.delete(ev.call.id);
        activeToolStarts.delete(ev.call.id);
        write(formatToolEnd(ev.call.name, target, ev.summary));
        break;
      }
      case "plan_updated":
        if (!process.stdout.isTTY) {
          const completed = ev.plan.plan.filter(
            (step) => step.status === "completed",
          ).length;
          write(
            `${DIM}  [plan] ${completed}/${ev.plan.plan.length} completed${RESET}\n`,
          );
        }
        break;
      case "doom_loop_detected":
        write(
          `${YELLOW}  [doom-loop] repeated ${ev.count}x: ${terminalLabel(ev.signature, 80)}${RESET}\n`,
        );
        break;
      case "verification_failed":
        write(
          `${YELLOW}  [verification failed] ${terminalOutput(ev.feedback)}${RESET}\n`,
        );
        break;
      case "run_end":
        if (turnInProgress && !committed && (streamedText || reasoning.text)) {
          finishResponse();
          if (ev.summary.stopReason === "provider_error")
            write(`${YELLOW}[model output interrupted]${RESET}\n`);
        }
        turnInProgress = false;
        break;
      case "turn_end": {
        turnInProgress = false;
        activeToolStarts.clear();
        if (ev.recoveredResponse) break;
        finishResponse(ev.response);
        if (conversation) break;
        const u = ev.summary.usage;
        const cachePct =
          u.rawPromptTokens > 0
            ? Math.round((u.cachedTokens / u.rawPromptTokens) * 100)
            : 0;
        write(
          `${DIM}  · turn ${ev.summary.turn} | ${ev.summary.latencyMs}ms | billed=${u.effectiveBilledTokens} tok | cache=${cachePct}%${RESET}\n`,
        );
        break;
      }
    }
  });
  const replayInFlight = () => {
    activeBlock = null;
    bodyAtLineStart = true;
    if (!turnInProgress) return;
    // The saved history already includes a committed response, even while tools run.
    if (!committed) {
      if (preview) {
        preview("");
        if (reasoning.text) preview(reasoning.text, reasoning.kind);
        if (streamedText) preview(streamedText, "assistant");
      } else {
        if (reasoning.text) {
          startText(
            reasoning.kind === "text" ? "reasoning_text" : "reasoning_summary",
          );
          writeBody(reasoning.text);
        }
        if (streamedText) {
          startText("assistant");
          writeBody(streamedText);
        }
      }
    }
    if (activeToolStarts.size > 0) {
      breakText();
      for (const formattedStart of activeToolStarts.values()) {
        write(`${DIM}  ${formattedStart}${RESET}\n`);
      }
    }
  };
  return { unsubscribe, breakText, replayInFlight };
}
