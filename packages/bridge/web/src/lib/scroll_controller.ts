import {
  activeWorktreeQuestion,
  isMobileViewport,
  pageScroller,
  transcriptScroller,
} from "./format.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import { useUiStore } from "../store/uiStore.ts";

interface TranscriptAnchor {
  node: Element;
  offset: number;
}

const transcriptView: {
  pinned: boolean;
  anchor: TranscriptAnchor | null;
  scroller: HTMLElement | null;
  top: number;
} = {
  pinned: true,
  anchor: null,
  scroller: null,
  top: 0,
};

let mobileComposerFloating = false;
let pendingPrependScroll: { scrollTop: number; scrollHeight: number } | null =
  null;

function isSubpageReplacingTranscript(): boolean {
  return isMobileViewport() && useUiStore.getState().subpageOpen;
}

function isDrawerCardActive(): boolean {
  return isMobileViewport() && useUiStore.getState().mobileDrawerActive;
}

export function capturePrependScrollAnchor(): void {
  const scroll = transcriptScroller();
  if (!scroll || isSubpageReplacingTranscript()) {
    pendingPrependScroll = null;
    return;
  }
  pendingPrependScroll = {
    scrollTop: scroll.scrollTop,
    scrollHeight: scroll.scrollHeight,
  };
}

export function restorePrependScrollAnchor(): void {
  const captured = pendingPrependScroll;
  pendingPrependScroll = null;
  if (!captured || isSubpageReplacingTranscript()) return;
  const scroll = transcriptScroller();
  if (!scroll) return;
  scroll.scrollTop =
    captured.scrollTop + (scroll.scrollHeight - captured.scrollHeight);
}

/** Content below the visible area. Safari's page can show more than clientHeight. */
function transcriptEndDistance(scroll: HTMLElement): number {
  const visible =
    scroll === pageScroller()
      ? Math.max(scroll.clientHeight, window.innerHeight || 0)
      : scroll.clientHeight;
  return scroll.scrollHeight - visible - scroll.scrollTop;
}

function isAtTranscriptEnd(scroll: HTMLElement): boolean {
  // Touch scrolling rarely settles exactly on the end of the page.
  return transcriptEndDistance(scroll) <= (scroll === pageScroller() ? 24 : 2);
}

function scrollTranscriptToEnd(scroll: HTMLElement): void {
  const page = pageScroller();
  if (scroll !== page) {
    scroll.scrollTop = scroll.scrollHeight;
    return;
  }
  const top = Math.max(page.scrollHeight, document.body?.scrollHeight ?? 0);
  page.scrollTop = top;
  window.scrollTo?.(
    0,
    Math.max(0, top - (window.innerHeight || page.clientHeight || 0)),
  );
}

function transcriptViewportTop(scroll: HTMLElement): number {
  if (scroll === pageScroller()) {
    const header = document.querySelector(".m-header");
    return header ? header.getBoundingClientRect().bottom : 0;
  }
  return scroll.getBoundingClientRect().top;
}

function transcriptAnchor(scroll: HTMLElement): TranscriptAnchor | null {
  const stream = document.getElementById("m-stream");
  if (!stream) return null;
  const top = transcriptViewportTop(scroll);
  for (const node of Array.from(stream.children)) {
    const rect = node.getBoundingClientRect();
    if (rect.height && rect.bottom > top) {
      return { node, offset: rect.top - top };
    }
  }
  return null;
}

function setPinnedState(pinned: boolean): void {
  transcriptView.pinned = pinned;
  useUiStore.getState().setTranscriptPinned(pinned);
}

export function resetTranscriptScrollForSession(): void {
  setPinnedState(true);
  transcriptView.anchor = null;
}

export function syncTranscriptScroll(): void {
  // On mobile the inspector replaces the transcript; settle it again once it returns.
  if (isSubpageReplacingTranscript() || isDrawerCardActive()) {
    // A frozen inspector or drawer card must not follow new transcript content.
    transcriptView.scroller = null;
    return;
  }
  const scroll = transcriptScroller();
  if (!scroll) return;
  const switched = scroll !== transcriptView.scroller;
  const { pinned, anchor } = transcriptView;
  transcriptView.scroller = scroll;
  if (pinned) {
    // Follow every line of growth, even within the reader's end tolerance.
    if (transcriptEndDistance(scroll) > 1) scrollTranscriptToEnd(scroll);
  } else if (switched && anchor?.node.isConnected) {
    scroll.scrollTop +=
      anchor.node.getBoundingClientRect().top -
      transcriptViewportTop(scroll) -
      anchor.offset;
  }
  transcriptView.top = scroll.scrollTop;
}

export function pinTranscript(): void {
  setPinnedState(true);
  transcriptView.anchor = null;
  syncTranscriptScroll();
}

export function recordTranscriptScroll(scroll: HTMLElement | null): void {
  if (
    !scroll ||
    isSubpageReplacingTranscript() ||
    isDrawerCardActive() ||
    scroll !== transcriptScroller()
  ) {
    return;
  }
  if (scroll !== transcriptView.scroller) {
    syncTranscriptScroll();
    return;
  }
  const top = scroll.scrollTop;
  // Growth below the reader never moves scrollTop back, so only the reader unpins.
  if (isAtTranscriptEnd(scroll)) setPinnedState(true);
  else if (top < transcriptView.top - 1) setPinnedState(false);
  transcriptView.top = top;
  transcriptView.anchor = transcriptView.pinned
    ? null
    : transcriptAnchor(scroll);
}

export function updateMobileComposerDock(): void {
  const dock = document.getElementById("composer-dock");
  if (!dock) return;
  const ui = useUiStore.getState();
  if (ui.mobileDrawerActive && isMobileViewport()) return;
  if (!isMobileViewport() || ui.subpageOpen || ui.mobileKeyboardOpen) {
    mobileComposerFloating = false;
    dock.toggleAttribute("data-floating", false);
    return;
  }
  const scroll = transcriptScroller();
  if (!scroll) return;
  const distanceFromEnd =
    scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
  if (mobileComposerFloating) {
    if (distanceFromEnd <= 16) mobileComposerFloating = false;
  } else if (distanceFromEnd > 36) {
    mobileComposerFloating = true;
  }
  dock.toggleAttribute("data-floating", mobileComposerFloating);
}

export function updateMobileHeaderTitle(): void {
  updateMobileComposerDock();
  if (!isMobileViewport() || useUiStore.getState().mobileDrawerActive) return;
  const title = document.getElementById("m-title");
  const scroll = transcriptScroller();
  if (title && scroll) {
    title.toggleAttribute("data-scrolled", scroll.scrollTop > 0);
  }
}

export function revealWorktreeQuestion(): void {
  if (isSubpageReplacingTranscript()) return;
  const transcript = useTranscriptStore.getState();
  const interactions = transcript.interactionOrder
    .map((id) => transcript.interactionsById[id])
    .filter((item): item is NonNullable<typeof item> => Boolean(item));
  const question = activeWorktreeQuestion(
    transcript.meta?.docket?.presentation,
    interactions,
  );
  if (!question) return;
  const node = document.querySelector<HTMLElement>(
    `#m-stream [data-interaction-call-id="${CSS.escape ? CSS.escape(question.callId) : question.callId}"]`,
  );
  if (!node) return;
  const header = document.querySelector(".m-header")?.getBoundingClientRect();
  const rect = node.getBoundingClientRect();
  const dock = document
    .getElementById("composer-dock")
    ?.getBoundingClientRect();
  if (!header || !dock || rect.top < header.bottom || rect.bottom > dock.top) {
    node.scrollIntoView?.({ block: "start" });
  }
}

export function unpinTranscript(): void {
  transcriptView.pinned = false;
  useUiStore.getState().setTranscriptPinned(false);
}

export function resetScrollControllerForTests(): void {
  transcriptView.pinned = true;
  transcriptView.anchor = null;
  transcriptView.scroller = null;
  transcriptView.top = 0;
  mobileComposerFloating = false;
}
