import { prefersChatMotion } from "./format.ts";

interface TypingSession {
  slot: HTMLElement;
  pending: Map<Text, number>;
  frame: number;
  lastFrame: number;
  step: number;
}

interface HighlightRegistryLike {
  delete(name: string): boolean;
  set(name: string, highlight: unknown): unknown;
}

interface HighlightLike {
  readonly size: number;
  add(range: AbstractRange): void;
}

type HighlightConstructor = new () => HighlightLike;

function getCssHighlights(): HighlightRegistryLike | undefined {
  return (globalThis as { CSS?: { highlights?: HighlightRegistryLike } }).CSS
    ?.highlights;
}

function getHighlightCtor(): HighlightConstructor | undefined {
  return (globalThis as { Highlight?: HighlightConstructor }).Highlight;
}

const replyGraphemes =
  typeof globalThis.Intl?.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

let replyTyping: TypingSession | null = null;

export function clearReplyTyping(): void {
  if (!replyTyping) return;
  cancelAnimationFrame(replyTyping.frame);
  getCssHighlights()?.delete("reply-untyped");
  replyTyping = null;
}

export function clearReplyTypingForSlot(slot: HTMLElement | null): void {
  if (slot && replyTyping?.slot === slot) clearReplyTyping();
}

function paintUntypedReply(typing: TypingSession): void {
  const HighlightCtor = getHighlightCtor();
  const highlights = getCssHighlights();
  if (!HighlightCtor || !highlights) {
    clearReplyTyping();
    return;
  }
  const unread = new HighlightCtor();
  for (const [text, offset] of typing.pending) {
    if (offset >= text.length || !typing.slot.contains(text)) {
      typing.pending.delete(text);
      continue;
    }
    const range = document.createRange();
    range.setStart(text, offset);
    range.setEnd(text, text.length);
    unread.add(range);
  }
  if (!unread.size) {
    clearReplyTyping();
    return;
  }
  highlights.set("reply-untyped", unread);
  if (!typing.frame) {
    typing.frame = requestAnimationFrame((now) => typeReplyFrame(typing, now));
  }
}

function typeReplyFrame(typing: TypingSession, now: number): void {
  if (replyTyping !== typing) return;
  typing.frame = 0;
  if (!typing.slot.isConnected || !prefersChatMotion() || !replyGraphemes) {
    clearReplyTyping();
    return;
  }
  if (now - typing.lastFrame >= 14) {
    typing.lastFrame = now;
    let remaining = 0;
    for (const [text, offset] of typing.pending) {
      remaining += text.length - offset;
    }
    // Catch up with large chunks in roughly eight frames, even as more arrive.
    typing.step = Math.max(typing.step, Math.ceil(remaining / 8));
    let budget = typing.step;
    for (const [text, offset] of typing.pending) {
      if (budget <= 0) break;
      const end = offset + budget;
      const segment = replyGraphemes.segment(text.data).containing(end - 1);
      const next = segment
        ? segment.index + segment.segment.length
        : text.length;
      typing.pending.set(text, next);
      budget -= next - offset;
    }
  }
  paintUntypedReply(typing);
}

export function updateMarkdownContent(
  slot: HTMLElement,
  rendered: DocumentFragment,
  onAppend?: (target: Node, start?: number) => void,
): void {
  const content = rendered.firstElementChild;
  const existingContent = slot.firstElementChild;
  if (
    content?.classList.contains("bridge-markdown") &&
    content.className === existingContent?.className
  ) {
    updateMarkdownNodes(existingContent, content, onAppend);
  } else {
    const firstPaint = !slot.firstChild;
    slot.replaceChildren(rendered);
    if (firstPaint) onAppend?.(slot);
  }
}

function updateMarkdownNodes(
  slot: Element,
  rendered: Element,
  onAppend?: (target: Node, start?: number) => void,
): void {
  // Keep live nodes for unchanged blocks and patch text within matching markup.
  // Changed buttons keep the event handlers from the latest Markdown render.
  const existingNodes = Array.from(slot.childNodes);
  const nextNodes = Array.from(rendered.childNodes);
  for (const [index, next] of nextNodes.entries()) {
    const existing = existingNodes[index];
    if (!existing) {
      slot.appendChild(next);
      onAppend?.(next);
    } else if (!existing.isEqualNode(next)) {
      if (
        existing.nodeType === Node.TEXT_NODE &&
        next.nodeType === Node.TEXT_NODE
      ) {
        const existingText = existing as Text;
        const nextText = next as Text;
        const previousText = existingText.data;
        existingText.data = nextText.data;
        if (onAppend && nextText.data.startsWith(previousText)) {
          onAppend(existingText, previousText.length);
        }
      } else if (
        existing.nodeType === Node.ELEMENT_NODE &&
        next.nodeType === Node.ELEMENT_NODE &&
        (existing as Element).tagName === (next as Element).tagName &&
        (existing as Element).namespaceURI === (next as Element).namespaceURI &&
        (existing as Element).tagName !== "BUTTON" &&
        (existing as Element).attributes.length ===
          (next as Element).attributes.length &&
        Array.from((existing as Element).attributes).every(
          ({ name, value }) => (next as Element).getAttribute(name) === value,
        )
      ) {
        updateMarkdownNodes(existing as Element, next as Element, onAppend);
      } else {
        (existing as ChildNode).replaceWith(next);
      }
    }
  }
  for (const excess of existingNodes.slice(nextNodes.length)) {
    (excess as ChildNode).remove();
  }
}

export function applyReplyMarkdown(
  slot: HTMLElement,
  rendered: DocumentFragment,
  reveal: boolean,
): void {
  const canType = Boolean(
    reveal &&
    prefersChatMotion() &&
    replyGraphemes &&
    getCssHighlights() &&
    getHighlightCtor(),
  );
  if (replyTyping?.slot === slot && !canType) clearReplyTyping();
  if (!canType) {
    updateMarkdownContent(slot, rendered);
    return;
  }
  // Reveal the rendered text so incomplete Markdown markers never come from the animation.
  const typing: TypingSession =
    replyTyping?.slot === slot
      ? replyTyping
      : {
          slot,
          pending: new Map(),
          frame: 0,
          lastFrame: -Infinity,
          step: 1,
        };
  const queue = (text: Text, offset: number) => {
    if (typing.pending.has(text)) return;
    // A chunk may extend a grapheme whose first part is already visible.
    if (offset > 0 && offset < text.length && replyGraphemes) {
      const segment = replyGraphemes.segment(text.data).containing(offset);
      if (segment && segment.index < offset) {
        offset = segment.index + segment.segment.length;
      }
    }
    const firstVisible = text.data.slice(offset).search(/\S/);
    if (firstVisible >= 0) typing.pending.set(text, offset + firstVisible);
  };
  updateMarkdownContent(slot, rendered, (target, start = 0) => {
    if (target.nodeType === Node.TEXT_NODE) {
      queue(target as Text, start);
    } else {
      const texts = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      for (
        let text = texts.nextNode() as Text | null;
        text;
        text = texts.nextNode() as Text | null
      ) {
        if (!text.parentElement?.closest(".code-head, .katex, button")) {
          queue(text, 0);
        }
      }
    }
  });
  if (typing.pending.size) {
    if (replyTyping !== typing) clearReplyTyping();
    replyTyping = typing;
    paintUntypedReply(typing);
  }
}
