import {
  decodeUriComponentSafe,
  PREVIEWABLE_FILE_KINDS,
  sessionFileKind,
  stripFileLineSuffix,
} from "../../../src/file_link_target.ts";
import type {
  BridgeEntry,
  BridgeReasoningEffort,
  BridgeServiceTier,
  BridgeSessionFile,
  BridgeSnapshot,
  BridgeWorktreeChangedFile,
  BridgeWorktreePresentation,
} from "../../../src/protocol_types.ts";

export const SESSION_QUERY_PARAM = "session";
export const RECENT_TURN_LIMIT = 12;
export const UI_LOCALE = "en-GB";
export const CHAT_EASING = "cubic-bezier(0.2, 0, 0, 1)";
export const MOBILE_MEDIA_QUERY = "(max-width: 920px)";
export const MAX_CUSTOM_ANSWER_CHARS = 10_000;

export const formatNumber = new Intl.NumberFormat(UI_LOCALE, {
  maximumFractionDigits: 20,
}).format;

export function formatCount(count: number, singular: string): string {
  return `${formatNumber(count)} ${singular}${count === 1 ? "" : "s"}`;
}

export function prefersChatMotion(): boolean {
  return Boolean(
    window.matchMedia?.("(prefers-reduced-motion: no-preference)")?.matches,
  );
}

export function isMobileViewport(): boolean {
  // Safari updates a retained MediaQueryList only when it reports the change,
  // after resize and scroll events have already seen the new layout.
  const mq = window.matchMedia?.(MOBILE_MEDIA_QUERY);
  return mq ? mq.matches : window.innerWidth <= 920;
}

export function pageScroller(): HTMLElement {
  return (document.scrollingElement ?? document.documentElement) as HTMLElement;
}

export function transcriptScroller(): HTMLElement | null {
  return isMobileViewport()
    ? pageScroller()
    : (document.getElementById("m-stream") as HTMLElement | null);
}

export function sessionDisplayTitle(session: {
  title?: string;
  runtime?: string;
  workspace: string;
}): string {
  if (session.title) return session.title;
  const runtime = session.runtime === "docker" ? "Docker" : "Local sandbox";
  return `New session · ${runtime} · ${session.workspace}`;
}

export function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString(UI_LOCALE, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "";
  }
}

const formatWeekday = new Intl.DateTimeFormat(UI_LOCALE, {
  weekday: "short",
}).format;
const formatDayMonth = new Intl.DateTimeFormat(UI_LOCALE, {
  day: "numeric",
  month: "short",
}).format;
const formatDayMonthYear = new Intl.DateTimeFormat(UI_LOCALE, {
  day: "numeric",
  month: "short",
  year: "numeric",
}).format;

/** Whole local calendar days between `iso` and `now`; NaN for an invalid date. */
export function calendarDaysAgo(iso: string, now = new Date()): number {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return Number.NaN;
  const startOfDay = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
}

/** Session list time: clock time today, then Yesterday, weekday, and date. */
export function formatSessionTime(iso: string, now = new Date()): string {
  const days = calendarDaysAgo(iso, now);
  if (Number.isNaN(days)) return "";
  const date = new Date(iso);
  if (days <= 0) return formatTime(iso);
  if (days === 1) return "Yesterday";
  if (days < 7) return formatWeekday(date);
  return date.getFullYear() === now.getFullYear()
    ? formatDayMonth(date)
    : formatDayMonthYear(date);
}

const formatMillions = new Intl.NumberFormat(UI_LOCALE, {
  maximumFractionDigits: 1,
}).format;

export function formatTokens(n?: number): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  if (n < 1000) return formatNumber(n);
  const thousands = Math.round(n / 1000);
  return thousands < 1000
    ? `${formatNumber(thousands)}k`
    : `${formatMillions(n / 1_000_000)}M`;
}

export function attachmentUrl(sessionId: string, attachmentId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export function mediaUrl(
  sessionId: string,
  entryId: string,
  source: string,
): string | null {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
  if (/^attachment:att_[a-f0-9]+$/i.test(source)) {
    return `${base}/attachments/${source.slice("attachment:".length)}`;
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(source) && !source.startsWith("sandbox:"))
    return null;
  if (
    !source ||
    source.startsWith("#") ||
    source.startsWith("//") ||
    source.includes("\\")
  )
    return null;
  return `${base}/entries/${encodeURIComponent(entryId)}/media?src=${encodeURIComponent(source)}`;
}

export function resolveReplyImage(
  entry: Extract<BridgeEntry, { kind: "agent" }>,
  sessionId: string,
  source: string,
  rawSource = source,
): string | null {
  // Guest paths are authorized against the completed reply text.
  if (
    (!entry.streaming && !entry.interrupted) ||
    source.startsWith("attachment:")
  ) {
    return mediaUrl(
      sessionId,
      entry.id,
      source.startsWith("attachment:") ? source : rawSource,
    );
  }
  return null;
}

export function isPreviewableReplyFileLink(source: string): boolean {
  const trimmed = source.trim();
  if (
    !trimmed ||
    trimmed.includes("\\") ||
    /^(?:#|\/\/|https?:|mailto:|attachment:|javascript:|vbscript:|data:|blob:)/i.test(
      trimmed,
    )
  ) {
    return false;
  }
  const [destination = ""] = trimmed.split("#", 1);
  if (destination.endsWith("?download=1")) return false;
  const stripped = stripFileLineSuffix(destination)
    .replace(/^file:\/\/(?:localhost)?/i, "")
    .replace(/^sandbox:/i, "");
  const decoded = stripFileLineSuffix(decodeUriComponentSafe(stripped));
  if (
    !decoded ||
    decoded.endsWith("/") ||
    /(?:^|\/)\.{0,2}$/.test(decoded) ||
    /^[a-z][a-z\d+.-]*:/i.test(decoded)
  ) {
    return false;
  }
  return PREVIEWABLE_FILE_KINDS.has(sessionFileKind(decoded));
}

export function resolveReplyLink(
  entry: Extract<BridgeEntry, { kind: "agent" }>,
  sessionId: string,
  source: string,
  rawSource: string,
): string | null {
  const trimmed = source.trim();
  if (!trimmed || trimmed.includes("\\")) return null;
  if (trimmed.startsWith("attachment:"))
    return mediaUrl(sessionId, entry.id, trimmed);
  if (/^(?:#|\/\/|https?:|mailto:)/i.test(trimmed)) return trimmed;
  const path = stripFileLineSuffix(
    decodeUriComponentSafe(stripFileLineSuffix(trimmed.split("#", 1)[0]!)),
  );
  if (
    entry.streaming ||
    entry.interrupted ||
    /^(?:javascript|vbscript|data|blob):/i.test(trimmed) ||
    (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^(?:file|sandbox):/i.test(path))
  ) {
    return null;
  }
  return entryFileUrl(sessionId, entry.id, rawSource, true);
}

/**
 * A reply's link to a local file. Opened as a page, Markdown renders and the
 * link's `#fragment` scrolls the opened page. Bridge reads only the link as the
 * reply wrote it, so `src` keeps its fragment and query.
 */
function entryFileUrl(
  sessionId: string,
  entryId: string,
  rawSource: string,
  page: boolean,
): string {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}`;
  const url = `${base}/file?src=${encodeURIComponent(rawSource)}`;
  if (!page) return url;
  const hash = rawSource.indexOf("#");
  const path = stripFileLineSuffix(
    hash < 0 ? rawSource : rawSource.slice(0, hash),
  );
  const preview = /\.(?:md|markdown)$/i.test(path) ? "&preview=1" : "";
  return `${url}${preview}${hash < 0 ? "" : rawSource.slice(hash)}`;
}

/**
 * Where a Files panel entry opens: `page` for a new tab (rendered Markdown and
 * the link's fragment), otherwise the file's own bytes.
 */
export function sessionFileUrl(
  sessionId: string,
  file: Pick<BridgeSessionFile, "entryId" | "src" | "via">,
  page = false,
): string {
  if (file.via === "attachment") return attachmentUrl(sessionId, file.src);
  if (file.via === "media")
    return `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(file.entryId)}/media?src=${encodeURIComponent(file.src)}`;
  return entryFileUrl(sessionId, file.entryId, file.src, page);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${formatNumber(bytes)} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${formatMillions(value)} ${units[unit]}`;
}

export function resolveReasoningLink(source: string): string | null {
  return /^(?:#|\/\/|https?:|mailto:)/i.test(source) ? source : null;
}

export function sameTranscriptData(
  previous: unknown,
  incoming: unknown,
): boolean {
  return (
    previous === incoming ||
    JSON.stringify(previous) === JSON.stringify(incoming)
  );
}

export async function copyReplyText(
  text: string,
  success: string,
  showToast: (msg: string) => void,
): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const control = document.createElement("textarea");
      control.className = "copy-buffer";
      control.readOnly = true;
      control.setAttribute("aria-label", "Copy text");
      control.value = text;
      const focused = document.activeElement as HTMLElement | null;
      document.body.appendChild(control);
      try {
        control.select();
        if (!document.execCommand("copy")) throw new Error("Copy unavailable");
      } finally {
        control.remove();
        focused?.focus?.({ preventScroll: true });
      }
    }
    showToast(success);
    return true;
  } catch {
    showToast("Copy failed. Select the text to copy it manually.");
    return false;
  }
}

export function animateChatArrival(node: Element | null | undefined): void {
  if (!prefersChatMotion() || !node) return;
  (node as HTMLElement).animate?.(
    [
      { opacity: 0.7, transform: "translateY(3px)" },
      { opacity: 1, transform: "none" },
    ],
    { duration: 160, easing: CHAT_EASING },
  );
}

export type SpeedKey = "normal" | "fast" | "ultrafast";

export const SPEED_MODES: Record<
  SpeedKey,
  { label: string; command: string; nextLabel: string }
> = {
  normal: { label: "Standard", command: "on", nextLabel: "Fast" },
  fast: { label: "Fast", command: "ultra", nextLabel: "Ultrafast" },
  ultrafast: { label: "Ultrafast", command: "off", nextLabel: "Standard" },
};

export function composerSpeed(tier?: BridgeServiceTier): SpeedKey {
  if (tier === "ultrafast") return "ultrafast";
  if (tier === "fast" || tier === "priority") return "fast";
  return "normal";
}

export const MODEL_EFFORT_OPTIONS: ReadonlyArray<
  readonly [BridgeReasoningEffort, string, string]
> = [
  ["none", "NONE", "None"],
  ["low", "LOW", "Low"],
  ["medium", "MED", "Medium"],
  ["high", "HIGH", "High"],
  ["xhigh", "XHI", "Extra high"],
  ["max", "MAX", "Max"],
];

export const MODEL_EFFORT_LABELS = new Map<string, string>(
  MODEL_EFFORT_OPTIONS.map(([effort, label]) => [effort, label]),
);

export const MODEL_EFFORT_FULL_LABELS = new Map<string, string>(
  MODEL_EFFORT_OPTIONS.map(([effort, , fullLabel]) => [effort, fullLabel]),
);

const TOOL_VERBS: Record<string, { label: string; tone: string }> = {
  read: { label: "READ", tone: "read" },
  grep: { label: "GREP", tone: "grep" },
  list_dir: { label: "LIST", tone: "read" },
  edit: { label: "EDIT", tone: "edit" },
  write: { label: "WRITE", tone: "edit" },
  exec_command: { label: "EXEC", tone: "exec" },
  view_image: { label: "IMAGE", tone: "grep" },
  web_fetch: { label: "WEB", tone: "exec" },
};

export function toolVerb(tool?: string): { label: string; tone: string } {
  if (tool && Object.hasOwn(TOOL_VERBS, tool)) {
    return TOOL_VERBS[tool]!;
  }
  return {
    label: String(tool || "TOOL").toUpperCase(),
    tone: "exec",
  };
}

export function hasWorktreeChangesView(
  snapshot: Pick<BridgeSnapshot, "docket" | "ownerId"> | null | undefined,
): boolean {
  const docket = snapshot?.docket;
  if (!docket || snapshot?.ownerId === "history") return false;
  return docket.presentation
    ? docket.presentation.actions.includes("changes")
    : docket.stage === "Work" || docket.stage === "Exit";
}

export function activeWorktreeQuestion(
  view: BridgeWorktreePresentation | undefined,
  interactions: BridgeSnapshot["interactions"] | undefined,
) {
  if (!view?.question || !interactions) return undefined;
  const prefix = `flow_${view.id}_${view.revision}_`;
  return interactions.find(
    (item) =>
      item.kind === "question" &&
      item.status === "pending" &&
      item.callId.startsWith(prefix) &&
      item.questions?.[0]?.id === view.question,
  );
}

export function worktreeFileStats(
  file: Pick<BridgeWorktreeChangedFile, "added" | "removed">,
): string {
  return file.added === null || file.removed === null
    ? "Binary"
    : `+${formatNumber(file.added)} −${formatNumber(file.removed)}`;
}
