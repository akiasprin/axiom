import type { ModelResponse, ResponseItem, StreamEvent } from "@axiom/core";
import { responseReasoningText } from "./session_helpers.ts";

export interface ReadableReasoning {
  kind: "text" | "summary";
  text: string;
}

/** Prefer completed text, then streamed text, then a summary from either source. */
export function readableReasoning(
  output: readonly ResponseItem[],
  streamed?: ReadableReasoning,
): ReadableReasoning {
  const text = responseReasoningText(output, "text");
  if (text) return { kind: "text", text };
  if (streamed?.kind === "text" && streamed.text) return streamed;
  const summary = responseReasoningText(output, "summary");
  if (summary) return { kind: "summary", text: summary };
  return streamed ?? { kind: "summary", text: "" };
}

/** The one readable reasoning block for a model attempt, shared by TUI and Bridge. */
export class ResponseReasoning {
  kind: "text" | "summary" = "summary";
  text = "";
  private part?: string;

  append(event: Extract<StreamEvent, { type: "reasoning_delta" }>): string {
    if (!event.delta || (this.kind === "text" && event.kind === "summary"))
      return "";
    if (this.kind !== event.kind) {
      this.kind = event.kind;
      this.text = "";
      this.part = undefined;
    }
    const part =
      event.outputIndex === undefined && event.partIndex === undefined
        ? this.part
        : `${event.outputIndex ?? 0}:${event.partIndex ?? 0}`;
    const separate =
      this.part !== undefined &&
      this.part !== part &&
      !this.text.endsWith("\n");
    this.part = part;
    const delta = separate ? `\n${event.delta}` : event.delta;
    this.text += delta;
    return delta;
  }

  complete(response?: ModelResponse): ReadableReasoning {
    return readableReasoning(response?.output ?? [], this);
  }

  /** Only journal a fallback when the original output cannot reproduce the display. */
  fallback(response: ModelResponse): ReadableReasoning | undefined {
    if (!this.text) return;
    const saved = readableReasoning(response.output);
    if (!saved.text || (saved.kind === "summary" && this.kind === "text"))
      return { kind: this.kind, text: this.text };
  }
}
