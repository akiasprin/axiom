import {
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  parseFileLineTarget,
  PREVIEWABLE_FILE_KINDS,
} from "../../../../src/file_link_target.ts";
import type { BridgeSessionFile, BridgeSessionFileKind } from "../../types.ts";
import { loadEarlierMessages, setSubpageOpen } from "../../api/sync.ts";
import { assignHeadingSlugs, documentPath } from "../../lib/document_links.ts";
import {
  copyReplyText,
  formatBytes,
  formatNumber,
  formatSessionTime,
  isMobileViewport,
  sessionFileUrl,
} from "../../lib/format.ts";
import { renderBridgeMarkdown } from "../../lib/markdown.ts";
import { onPrismLanguageLoaded } from "../../lib/prism.ts";
import { fileLanguage, tokenizeCodeLines } from "../../lib/tool_preview.ts";
import { useBridgeStore } from "../../store/bridgeStore.ts";
import {
  type FileReferenceFocus,
  selectSessionFilesRevision,
  useSessionFilesStore,
} from "../../store/sessionFilesStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";
import { scrollToTranscriptEntry } from "../transcript/SessionSearchBar.tsx";
import styles from "./FilesCard.module.css";

/** Larger text files open in a new tab instead of the panel. */
const PREVIEW_BYTES = 2 * 1024 * 1024;
const PREVIEW_LINES = 5_000;

type FilterId = "all" | "docs" | "code" | "images" | "other";
const FILTERS: ReadonlyArray<
  [Exclude<FilterId, "all">, string, ReadonlySet<BridgeSessionFileKind>]
> = [
  ["docs", "Docs", new Set(["markdown", "text", "html", "pdf"])],
  ["code", "Code", new Set(["code"])],
  ["images", "Images", new Set(["image"])],
  ["other", "Other", new Set(["media", "other"])],
];

const STATUS_TEXT: Record<
  Exclude<BridgeSessionFile["status"], "available">,
  string
> = {
  missing: "Deleted or moved",
  too_large: "Too large to open",
  unavailable: "Original location can't be verified",
};

interface NormalizedReference {
  entryId: string;
  src: string;
  ts: string;
  line?: number;
  endLine?: number;
  fragment?: string;
}

function canPreview(file: BridgeSessionFile): boolean {
  return file.status === "available" && PREVIEWABLE_FILE_KINDS.has(file.kind);
}

function normalizeReference(
  entryId: string,
  src: string,
  ts: string,
  via: BridgeSessionFile["via"],
  provided?: { line?: number; endLine?: number; fragment?: string },
): NormalizedReference {
  const parsed = via === "file" ? parseFileLineTarget(src) : {};
  const line = provided?.line ?? parsed.line;
  const endLine =
    line !== undefined
      ? Math.max(line, provided?.endLine ?? parsed.endLine ?? line)
      : undefined;
  const fragment = provided?.fragment ?? parsed.fragment;
  return {
    entryId,
    src,
    ts,
    ...(line === undefined ? {} : { line, endLine }),
    ...(fragment === undefined ? {} : { fragment }),
  };
}

function sessionFileReferences(file: BridgeSessionFile): NormalizedReference[] {
  const raw = file.references;
  if (!raw?.length) {
    return [normalizeReference(file.entryId, file.src, file.ts, file.via)];
  }
  return raw.map((ref) =>
    normalizeReference(ref.entryId, ref.src, ref.ts, file.via, ref),
  );
}

function referenceLabel(ref: NormalizedReference): string {
  if (ref.line !== undefined) {
    return ref.endLine && ref.endLine > ref.line
      ? `L${ref.line}–${ref.endLine}`
      : `L${ref.line}`;
  }
  if (ref.fragment) return `#${ref.fragment}`;
  return "Whole file";
}

/** The section a link such as `guide.md#setup` points to. */
function linkedFragment(src: string): string | undefined {
  return parseFileLineTarget(src).fragment;
}

/** A heading by its slug, or a footnote by its id, inside a rendered file. */
function findAnchor(
  root: HTMLElement | null,
  anchor: string,
): HTMLElement | undefined {
  return Array.from(
    root?.querySelectorAll<HTMLElement>("[id], [data-slug]") ?? [],
  ).find((node) => node.id === anchor || node.dataset.slug === anchor);
}

function whereText(file: BridgeSessionFile): string {
  return [file.folder && `${file.folder}/`, file.location]
    .filter(Boolean)
    .join(" · ");
}

let activeJumpHitTimer: ReturnType<typeof setTimeout> | null = null;
let activeJumpHitEl: HTMLElement | null = null;

function clearJumpLinkHighlight(): void {
  if (activeJumpHitTimer !== null) {
    clearTimeout(activeJumpHitTimer);
    activeJumpHitTimer = null;
  }
  if (activeJumpHitEl) {
    delete activeJumpHitEl.dataset.fileJumpHit;
    activeJumpHitEl = null;
  }
}

function escapeSelectorAttr(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

function findReplyFileLink(
  entryEl: HTMLElement,
  src: string,
): HTMLAnchorElement | null {
  const links = Array.from(
    entryEl.querySelectorAll<HTMLAnchorElement>("a[data-file-src]"),
  );
  const exact = links.find((link) => link.dataset.fileSrc === src);
  if (exact) return exact;
  const normalized = src.replaceAll("&amp;", "&");
  return (
    links.find(
      (link) =>
        (link.dataset.fileSrc ?? "").replaceAll("&amp;", "&") === normalized,
    ) ?? null
  );
}

function highlightLinkedAnchorInEntry(
  entryId: string,
  src: string,
  attemptsLeft = 6,
): void {
  const entryEl = document.querySelector<HTMLElement>(
    `#m-stream [data-entry-id="${escapeSelectorAttr(entryId)}"]`,
  );
  if (!entryEl) {
    if (attemptsLeft > 0 && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() =>
        highlightLinkedAnchorInEntry(entryId, src, attemptsLeft - 1),
      );
    }
    return;
  }
  const link = findReplyFileLink(entryEl, src);
  if (!link) return;
  clearJumpLinkHighlight();
  link.dataset.fileJumpHit = "true";
  activeJumpHitEl = link;
  link.scrollIntoView?.({ block: "center", behavior: "smooth" });
  activeJumpHitTimer = setTimeout(clearJumpLinkHighlight, 2600);
}

/** Scroll the transcript to the reply (and exact link) that declared a file, loading earlier turns if needed. */
export async function showFileInConversation(
  entryId: string,
  src?: string,
): Promise<void> {
  const loaded = () =>
    Boolean(useTranscriptStore.getState().entriesById[entryId]);
  if (!loaded() && useTranscriptStore.getState().meta?.hasEarlierEntries)
    await loadEarlierMessages();
  if (!loaded()) {
    useUiStore
      .getState()
      .showToast("That reply is no longer in this conversation.");
    return;
  }
  // On a phone the panel covers the conversation.
  if (isMobileViewport()) setSubpageOpen(false);
  const reveal = () => {
    scrollToTranscriptEntry(entryId);
    if (src) highlightLinkedAnchorInEntry(entryId, src);
    setTimeout(() => {
      const ui = useUiStore.getState();
      if (ui.highlightedEntryId === entryId && !ui.sessionSearchOpen)
        ui.setHighlightedEntryId(null);
    }, 2400);
  };
  if (typeof requestAnimationFrame === "function")
    requestAnimationFrame(reveal);
  else reveal();
}

const ICON_PATHS: Record<BridgeSessionFileKind, readonly string[]> = {
  markdown: ["M9 13h6", "M9 17h4"],
  text: ["M9 13h6", "M9 17h6"],
  code: ["m10 13-2 2 2 2", "m14 13 2 2-2 2"],
  pdf: ["M9 15h6"],
  media: ["m10 12.5 4.5 2.5-4.5 2.5Z"],
  other: [],
  image: [],
  html: [],
};

function FileIcon({ kind }: { kind: BridgeSessionFileKind }) {
  const body =
    kind === "image" ? (
      <>
        <rect x="4" y="4.5" width="16" height="15" rx="2" />
        <circle cx="9" cy="9.5" r="1.5" />
        <path d="m4.5 17 4.5-4.5 3.5 3.5 2.5-2.5 4.5 4.5" />
      </>
    ) : kind === "html" ? (
      <>
        <circle cx="12" cy="12" r="8.5" />
        <path d="M3.5 12h17M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5s1.1-6.1 3.4-8.5Z" />
      </>
    ) : (
      <>
        <path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8Z" />
        <path d="M14 3.5V8h4.5" />
        {ICON_PATHS[kind].map((d) => (
          <path key={d} d={d} />
        ))}
      </>
    );
  return (
    <span className={styles.icon} data-kind={kind} aria-hidden="true">
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {body}
      </svg>
    </span>
  );
}

function Glyph({ d }: { d: string }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

const OPEN_PATH =
  "M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4";
const REPLY_PATH = "M4 5h16v11H9l-5 4Z";
const BACK_PATH = "m15 6-6 6 6 6";
const NEXT_PATH = "m9 6 6 6-6 6";
const REFRESH_PATH = "M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6";

function ShowInConversation({
  file,
  entryId = file.entryId,
  src = file.src,
}: {
  file: BridgeSessionFile;
  entryId?: string;
  src?: string;
}) {
  return (
    <button
      type="button"
      className={styles.iconBtn}
      title="Show in conversation"
      aria-label={`Show the reply that links ${file.name}`}
      onClick={() => void showFileInConversation(entryId, src)}
    >
      <Glyph d={REPLY_PATH} />
    </button>
  );
}

function OpenInTab({
  sessionId,
  file,
}: {
  sessionId: string;
  file: BridgeSessionFile;
}) {
  return (
    <a
      className={styles.iconBtn}
      href={sessionFileUrl(sessionId, file, true)}
      target="_blank"
      rel="noopener noreferrer"
      title="Open in new tab"
      aria-label={`Open ${file.name} in a new tab`}
    >
      <Glyph d={OPEN_PATH} />
    </a>
  );
}

function FileRow({
  sessionId,
  file,
  focused,
  onOpen,
}: {
  sessionId: string;
  file: BridgeSessionFile;
  focused: boolean;
  onOpen: (id: string) => void;
}) {
  const where = whereText(file);
  const meta = [
    where,
    file.bytes === undefined || file.status === "missing"
      ? ""
      : formatBytes(file.bytes),
    formatSessionTime(file.ts),
  ]
    .filter(Boolean)
    .join(" · ");
  const content = (
    <>
      <FileIcon kind={file.kind} />
      <span className={styles.text}>
        <span className={styles.name}>{file.name}</span>
        {meta ? <span className={styles.meta}>{meta}</span> : null}
        {file.status !== "available" ? (
          <span className={styles.status}>{STATUS_TEXT[file.status]}</span>
        ) : null}
      </span>
    </>
  );
  return (
    <li
      className={styles.row}
      data-file-id={file.id}
      data-status={file.status}
      data-focused={focused ? "true" : undefined}
    >
      {canPreview(file) ? (
        <button
          type="button"
          className={styles.main}
          onClick={() => onOpen(file.id)}
        >
          {content}
        </button>
      ) : file.status === "available" ? (
        <a
          className={styles.main}
          href={sessionFileUrl(sessionId, file, true)}
          target="_blank"
          rel="noopener noreferrer"
        >
          {content}
        </a>
      ) : (
        <div className={styles.main} aria-disabled="true">
          {content}
        </div>
      )}
      <span className={styles.rowActions}>
        {canPreview(file) ? (
          <OpenInTab sessionId={sessionId} file={file} />
        ) : null}
        <ShowInConversation file={file} />
      </span>
    </li>
  );
}

function MarkdownDocument({
  sessionId,
  file,
  text,
  fragment,
  focusSeq,
}: {
  sessionId: string;
  file: BridgeSessionFile;
  text: string;
  fragment?: string;
  focusSeq: number;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const { id, entryId, src, via, name } = file;

  useLayoutEffect(() => {
    const slot = ref.current;
    if (!slot) return;
    const { showToast, openImageLightbox } = useUiStore.getState();
    // Paths in the file resolve against its folder through the reply's link,
    // exactly as in the standalone preview.
    const base = `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}`;
    const refUrl = (kind: "file" | "media", target: string) =>
      `${base}/${kind}?src=${encodeURIComponent(src)}&ref=${encodeURIComponent(target)}`;
    const target = (href: string) =>
      via === "file" ? documentPath(href, "") : undefined;
    const rendered = renderBridgeMarkdown(text, {
      idPrefix: `file-${id}`,
      resolveLink: (href) => {
        href = href.trim();
        if (/^(?:#|https?:|mailto:)/i.test(href)) return href;
        const path = target(href);
        if (!path) return null;
        if (!/\.(?:md|markdown)$/i.test(path)) return refUrl("file", path);
        const hash = href.indexOf("#");
        return `${refUrl("file", path)}&preview=1${hash < 0 ? "" : href.slice(hash)}`;
      },
      resolveImage: (source) => {
        const path = target(source);
        return path ? refUrl("media", path) : null;
      },
      onCopyCode: (code) => void copyReplyText(code, "Code copied", showToast),
      onOpenImage: (url, alt) => openImageLightbox(url, alt || name, ""),
    });
    slot.replaceChildren(rendered);
    // Slugs stay out of the page's ids, which the app itself uses.
    assignHeadingSlugs(slot, (heading, slug) => {
      heading.dataset.slug = slug;
    });
  }, [sessionId, id, entryId, src, via, name, text]);

  useLayoutEffect(() => {
    if (!fragment) return;
    findAnchor(ref.current, fragment)?.scrollIntoView?.({ block: "start" });
  }, [text, fragment, focusSeq]);

  // In-document links scroll the panel rather than changing the app's URL.
  const onClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const href = (event.target as Element | null)
      ?.closest?.("a")
      ?.getAttribute("href");
    if (!href?.startsWith("#")) return;
    event.preventDefault();
    const anchor = linkedFragment(href);
    if (anchor)
      findAnchor(ref.current, anchor)?.scrollIntoView?.({
        block: "start",
        behavior: "smooth",
      });
  };

  return <div ref={ref} className={styles.markdown} onClick={onClick} />;
}

function SourceView({
  name,
  text,
  activeRef,
  references,
  focusSeq,
  onJumpToRef,
}: {
  name: string;
  text: string;
  activeRef?: NormalizedReference;
  references: readonly NormalizedReference[];
  focusSeq: number;
  onJumpToRef: (ref: NormalizedReference) => void;
}) {
  const language = fileLanguage(name);
  const currentRef = useRef<HTMLSpanElement | null>(null);
  // Highlight again once a lazily loaded grammar arrives.
  const [grammar, grammarLoaded] = useReducer((n: number) => n + 1, 0);
  useEffect(
    () =>
      language
        ? onPrismLanguageLoaded((loaded) => {
            if (loaded === language) grammarLoaded();
          })
        : undefined,
    [language],
  );
  const { rows, truncated } = useMemo(() => {
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    const shown = lines.slice(0, PREVIEW_LINES);
    return {
      rows: tokenizeCodeLines(shown, language),
      truncated: lines.length > shown.length,
    };
    // `grammar` changes when a lazily loaded grammar can now highlight.
  }, [text, language, grammar]);

  const activeStart =
    activeRef?.line !== undefined && activeRef.line <= rows.length
      ? activeRef.line
      : undefined;
  const activeEnd =
    activeStart !== undefined
      ? Math.min(
          rows.length,
          Math.max(activeStart, activeRef?.endLine ?? activeStart),
        )
      : undefined;

  const mentionedByLine = useMemo(() => {
    const map = new Map<number, NormalizedReference>();
    for (const ref of references) {
      if (ref.line === undefined || ref.line > rows.length) continue;
      const start = ref.line;
      const end = Math.min(rows.length, Math.max(start, ref.endLine ?? start));
      for (let n = start; n <= end; n++) {
        if (!map.has(n)) map.set(n, ref);
      }
    }
    return map;
  }, [references, rows.length]);

  useLayoutEffect(() => {
    currentRef.current?.scrollIntoView?.({
      block: "center",
      inline: "nearest",
    });
  }, [text, activeStart, activeEnd, focusSeq]);

  const handleLineClick = (ref: NormalizedReference) => {
    const selection = window.getSelection?.()?.toString() ?? "";
    if (selection) return;
    onJumpToRef(ref);
  };

  return (
    <>
      <pre className={styles.source} tabIndex={0} aria-label={name}>
        <code>
          {rows.map((tokens, index) => {
            const lineNo = index + 1;
            const isCurrent =
              activeStart !== undefined &&
              activeEnd !== undefined &&
              lineNo >= activeStart &&
              lineNo <= activeEnd;
            const lineRef = isCurrent ? activeRef : mentionedByLine.get(lineNo);
            const isMentioned = !isCurrent && Boolean(lineRef);
            return (
              <span
                key={index}
                ref={lineNo === activeStart ? currentRef : undefined}
                className={styles.sourceLine}
                data-line={lineNo}
                data-current={isCurrent ? "" : undefined}
                data-mentioned={isMentioned ? "" : undefined}
                title={
                  lineRef
                    ? "Click to jump to mention in conversation"
                    : undefined
                }
                onClick={lineRef ? () => handleLineClick(lineRef) : undefined}
              >
                <span className={styles.lineNo} aria-hidden="true">
                  {lineNo}
                </span>
                {tokens.map((token, part) =>
                  token.color ? (
                    <span key={part} className={`source-token-${token.color}`}>
                      {token.text}
                    </span>
                  ) : (
                    token.text
                  ),
                )}
              </span>
            );
          })}
        </code>
      </pre>
      {truncated ? (
        <p className={styles.note}>
          {`Showing the first ${formatNumber(PREVIEW_LINES)} lines. Open the file in a new tab to see all of it.`}
        </p>
      ) : null}
    </>
  );
}

type Loaded =
  | { url: string; text: string; error?: undefined }
  | { url: string; error: string; text?: undefined };

function FileViewer({
  sessionId,
  file,
  selectedRef,
  contentVersion,
  loading,
  onSelectRef,
  onRefresh,
  onBack,
}: {
  sessionId: string;
  file: BridgeSessionFile;
  selectedRef: FileReferenceFocus | null;
  contentVersion: number;
  loading: boolean;
  onSelectRef: (entryId: string, src: string) => void;
  onRefresh: () => void;
  onBack: () => void;
}) {
  const url = sessionFileUrl(sessionId, file);
  const pageUrl = sessionFileUrl(sessionId, file, true);
  const textual = file.kind !== "image";
  const tooLarge = (file.bytes ?? 0) > PREVIEW_BYTES;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [source, setSource] = useState(false);
  const [recenterSeq, setRecenterSeq] = useState(0);
  const backRef = useRef<HTMLButtonElement | null>(null);

  const references = useMemo(() => sessionFileReferences(file), [file]);
  const selectedEntryPresent = useTranscriptStore((s) =>
    selectedRef ? Boolean(s.entriesById[selectedRef.entryId]) : false,
  );
  const exactRefIndex = selectedRef
    ? references.findIndex(
        (ref) =>
          ref.entryId === selectedRef.entryId && ref.src === selectedRef.src,
      )
    : 0;
  // Across live <-> history transitions (e.g., Bridge restart), reply entry IDs
  // change (`a_*` <-> `hist_*`), so remap a stale entryId by matching `src`.
  const srcFallbackIndex =
    selectedRef && exactRefIndex < 0 && !selectedEntryPresent
      ? references.findIndex((ref) => ref.src === selectedRef.src)
      : -1;
  const matchedRefIndex = exactRefIndex >= 0 ? exactRefIndex : srcFallbackIndex;
  const activeIndex = matchedRefIndex >= 0 ? matchedRefIndex : 0;
  const activeRef =
    selectedRef && matchedRefIndex < 0 && selectedEntryPresent
      ? normalizeReference(
          selectedRef.entryId,
          selectedRef.src,
          file.ts,
          file.via,
        )
      : references[activeIndex]!;
  const effectiveFocusSeq = (selectedRef?.seq ?? 0) + recenterSeq;

  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
  }, [file.id]);

  useEffect(() => {
    if (file.kind !== "markdown") {
      setSource(false);
      return;
    }
    // Line-targeted links into Markdown open in Source so the exact line highlights.
    setSource(Boolean(activeRef.line !== undefined && !activeRef.fragment));
  }, [
    file.id,
    file.kind,
    activeRef.line,
    activeRef.fragment,
    selectedRef?.seq,
  ]);

  useEffect(() => {
    if (!textual || tooLarge) return;
    const controller = new AbortController();
    fetch(url, { credentials: "same-origin", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const text = await res.text();
        if (!controller.signal.aborted) setLoaded({ url, text });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setLoaded({
            url,
            error:
              "This file can't be opened now. It may have been changed, moved or deleted.",
          });
      });
    return () => controller.abort();
  }, [url, textual, tooLarge, contentVersion]);

  const current = loaded?.url === url ? loaded : null;
  const where = whereText(file);
  const openImage = () =>
    useUiStore.getState().openImageLightbox(url, file.name, where);

  const totalTextLines = useMemo(() => {
    if (!current || current.text === undefined) return undefined;
    const lines = current.text.replace(/\r\n?/g, "\n").split("\n");
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    return lines.length;
  }, [current]);
  const lineOutOfRange =
    activeRef.line !== undefined &&
    totalTextLines !== undefined &&
    activeRef.line > totalTextLines;

  const jumpToRef = (ref: NormalizedReference) => {
    onSelectRef(ref.entryId, ref.src);
    void showFileInConversation(ref.entryId, ref.src);
  };

  const stepRef = (delta: number) => {
    if (references.length <= 1) return;
    const nextIndex =
      (activeIndex + delta + references.length) % references.length;
    const next = references[nextIndex]!;
    onSelectRef(next.entryId, next.src);
  };

  const showRefBar =
    textual &&
    (references.length > 1 ||
      activeRef.line !== undefined ||
      Boolean(activeRef.fragment));

  let body;
  if (!textual) {
    body = (
      <button
        type="button"
        className={styles.imageButton}
        aria-label={`View ${file.name} full screen`}
        onClick={openImage}
      >
        <img src={url} alt={file.name} />
      </button>
    );
  } else if (tooLarge) {
    body = (
      <p className={styles.message}>
        This file is too large to show here.{" "}
        <a href={pageUrl} target="_blank" rel="noopener noreferrer">
          Open it in a new tab
        </a>
        .
      </p>
    );
  } else if (!current) {
    body = <p className={styles.message}>Loading…</p>;
  } else if (current.error !== undefined) {
    body = (
      <p className={styles.message} role="alert">
        {current.error}
      </p>
    );
  } else if (file.kind === "markdown" && !source) {
    body = (
      <MarkdownDocument
        sessionId={sessionId}
        file={file}
        text={current.text}
        fragment={activeRef.fragment}
        focusSeq={effectiveFocusSeq}
      />
    );
  } else {
    body = (
      <SourceView
        name={file.name}
        text={current.text}
        activeRef={activeRef}
        references={references}
        focusSeq={effectiveFocusSeq}
        onJumpToRef={jumpToRef}
      />
    );
  }

  return (
    <section className={styles.viewer} aria-label={file.name}>
      <div className={styles.viewerSticky}>
        <div className={styles.viewerHead}>
          <button
            ref={backRef}
            type="button"
            className={styles.iconBtn}
            title="All files"
            aria-label="Back to all files"
            onClick={onBack}
          >
            <Glyph d={BACK_PATH} />
          </button>
          <div className={styles.text}>
            <span className={styles.name}>{file.name}</span>
            {where ? <span className={styles.meta}>{where}</span> : null}
          </div>
          {file.kind === "markdown" && current?.text !== undefined ? (
            <div className={styles.segmented} role="group" aria-label="View">
              <button
                type="button"
                className={styles.segBtn}
                aria-pressed={!source}
                onClick={() => setSource(false)}
              >
                Preview
              </button>
              <button
                type="button"
                className={styles.segBtn}
                aria-pressed={source}
                onClick={() => setSource(true)}
              >
                Source
              </button>
            </div>
          ) : null}
          <span className={styles.rowActions}>
            <button
              type="button"
              className={styles.refreshBtn}
              data-loading={loading ? "true" : undefined}
              title="Refresh file"
              aria-label={`Refresh ${file.name}`}
              disabled={loading}
              onClick={onRefresh}
            >
              <Glyph d={REFRESH_PATH} />
            </button>
            <OpenInTab sessionId={sessionId} file={file} />
            <ShowInConversation
              file={file}
              entryId={activeRef.entryId}
              src={activeRef.src}
            />
          </span>
        </div>

        {showRefBar ? (
          <div className={styles.refBar} role="region" aria-label="Mentions">
            <button
              type="button"
              className={styles.refTarget}
              title="Scroll to highlighted mention"
              onClick={() => {
                if (
                  file.kind === "markdown" &&
                  activeRef.line !== undefined &&
                  !activeRef.fragment
                ) {
                  setSource(true);
                }
                setRecenterSeq((n) => n + 1);
              }}
            >
              <span>{referenceLabel(activeRef)}</span>
              {lineOutOfRange ? (
                <span className={styles.refWarn}>out of range</span>
              ) : null}
            </button>
            <div className={styles.refControls}>
              {references.length > 1 ? (
                <div className={styles.refPager}>
                  <button
                    type="button"
                    className={styles.refNavBtn}
                    title="Previous mention"
                    aria-label="Previous mention"
                    onClick={() => stepRef(-1)}
                  >
                    <Glyph d={BACK_PATH} />
                  </button>
                  <span className={styles.refCount}>
                    {`${activeIndex + 1} / ${references.length}`}
                  </span>
                  <button
                    type="button"
                    className={styles.refNavBtn}
                    title="Next mention"
                    aria-label="Next mention"
                    onClick={() => stepRef(1)}
                  >
                    <Glyph d={NEXT_PATH} />
                  </button>
                </div>
              ) : null}
              <button
                type="button"
                className={styles.refJumpBtn}
                onClick={() =>
                  void showFileInConversation(activeRef.entryId, activeRef.src)
                }
              >
                Jump to reply
              </button>
            </div>
          </div>
        ) : null}
      </div>
      <div className={styles.viewerBody}>{body}</div>
    </section>
  );
}

export function FilesCard({ hidden }: { hidden: boolean }) {
  const sessionId = useTranscriptStore((s) => s.meta?.sessionId ?? null);
  const ownerId = useTranscriptStore((s) => s.meta?.ownerId ?? "");
  const revision = useTranscriptStore(selectSessionFilesRevision);
  const online = useBridgeStore((s) => s.online);
  const listing = useSessionFilesStore((s) => s.listing);
  const loading = useSessionFilesStore((s) => s.loading);
  const error = useSessionFilesStore((s) => s.error);
  const selectedId = useSessionFilesStore((s) => s.selectedId);
  const selectedRef = useSessionFilesStore((s) => s.selectedRef);
  const pendingRef = useSessionFilesStore((s) => s.pendingRef);
  const focusedFile = useSessionFilesStore((s) => s.focusedFile);
  const contentVersion = useSessionFilesStore((s) => s.contentVersion);
  const staleSeq = useSessionFilesStore((s) => s.staleSeq);
  const ensure = useSessionFilesStore((s) => s.ensure);
  const select = useSessionFilesStore((s) => s.select);
  const selectReference = useSessionFilesStore((s) => s.selectReference);
  const clearFocusedFile = useSessionFilesStore((s) => s.clearFocusedFile);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<FilterId>("all");
  const returnFocusRef = useRef<string | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const handledStaleSeqRef = useRef(staleSeq);
  const sawOfflineRef = useRef(false);
  const prevOnlineRef = useRef(online);

  const hasPendingForSession = Boolean(
    pendingRef && sessionId && pendingRef.sessionId === sessionId,
  );

  useEffect(() => {
    if (!online && prevOnlineRef.current) sawOfflineRef.current = true;
    const recovered = online && sawOfflineRef.current;
    prevOnlineRef.current = online;
    const invalidated = staleSeq !== handledStaleSeqRef.current;
    if (!hidden && sessionId) {
      if (recovered) sawOfflineRef.current = false;
      if (invalidated) handledStaleSeqRef.current = staleSeq;
      void ensure(
        sessionId,
        ownerId,
        revision,
        hasPendingForSession || recovered || invalidated,
      );
    }
  }, [
    hidden,
    sessionId,
    ownerId,
    revision,
    online,
    staleSeq,
    hasPendingForSession,
    ensure,
  ]);

  useEffect(() => {
    setQuery("");
    setFilter("all");
  }, [sessionId]);

  const items = useMemo(
    () =>
      listing && listing.sessionId === sessionId ? listing.items : undefined,
    [listing, sessionId],
  );
  const selected = selectedId
    ? items?.find((item) => item.id === selectedId)
    : undefined;

  const focusedForSession =
    focusedFile && sessionId && focusedFile.sessionId === sessionId
      ? focusedFile
      : null;

  useEffect(() => {
    if (!focusedForSession || !items) return;
    const matched = items.find((item) => item.id === focusedForSession.fileId);
    if (!matched) {
      clearFocusedFile();
      return;
    }
    const row = Array.from(listRef.current?.children ?? []).find(
      (node) => (node as HTMLElement).dataset.fileId === matched.id,
    ) as HTMLElement | undefined;
    row?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    const reason =
      matched.status !== "available"
        ? `${matched.name}: ${STATUS_TEXT[matched.status]}`
        : `${matched.name}: Open in a new tab to view`;
    useUiStore.getState().showToast(reason);
    const timer = setTimeout(() => {
      if (
        useSessionFilesStore.getState().focusedFile?.seq ===
        focusedForSession.seq
      ) {
        clearFocusedFile();
      }
    }, 2400);
    return () => clearTimeout(timer);
  }, [focusedForSession, items, clearFocusedFile]);

  const groups = useMemo(
    () =>
      FILTERS.map(
        ([id, label, kinds]) =>
          [
            id,
            label,
            kinds,
            items?.filter((item) => kinds.has(item.kind)).length ?? 0,
          ] as const,
      ),
    [items],
  );
  const shownGroups = groups.filter(([, , , count]) => count > 0);
  const activeFilter = shownGroups.some(([id]) => id === filter)
    ? filter
    : "all";

  const shown = useMemo(() => {
    const kinds = FILTERS.find(([id]) => id === activeFilter)?.[2];
    const needle = query.trim().toLowerCase();
    return (items ?? []).filter(
      (item) =>
        (!kinds || kinds.has(item.kind)) &&
        (!needle ||
          `${item.folder}/${item.name}\n${item.location}`
            .toLowerCase()
            .includes(needle)),
    );
  }, [items, activeFilter, query]);

  // Return focus to the file that was open.
  useEffect(() => {
    if (selected || !returnFocusRef.current) return;
    const id = returnFocusRef.current;
    returnFocusRef.current = null;
    const row = Array.from(listRef.current?.children ?? []).find(
      (node) => (node as HTMLElement).dataset.fileId === id,
    );
    (row?.firstElementChild as HTMLElement | null)?.focus({
      preventScroll: true,
    });
  }, [selected]);

  if (!sessionId) return null;

  if (selected && !hidden) {
    return (
      <FileViewer
        sessionId={sessionId}
        file={selected}
        selectedRef={selectedRef}
        contentVersion={contentVersion}
        loading={loading}
        onSelectRef={selectReference}
        onRefresh={() => void ensure(sessionId, ownerId, revision, true)}
        onBack={() => {
          returnFocusRef.current = selected.id;
          select(null);
        }}
      />
    );
  }

  const count = items?.length ?? 0;
  const summaryText =
    !items && loading
      ? "Loading…"
      : !items
        ? ""
        : count === 0
          ? "Empty"
          : shown.length !== count
            ? `${formatNumber(shown.length)} of ${formatNumber(count)}`
            : `${formatNumber(count)} ${count === 1 ? "file" : "files"}`;

  return (
    <section className={styles.card} hidden={hidden} aria-label="Files">
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <span className={styles.title}>Files</span>
          {summaryText ? (
            <span className={styles.summary}>{summaryText}</span>
          ) : null}
        </div>
        <button
          type="button"
          className={styles.refreshBtn}
          data-loading={loading ? "true" : undefined}
          title="Refresh"
          aria-label="Refresh files"
          disabled={loading}
          onClick={() => void ensure(sessionId, ownerId, revision, true)}
        >
          <Glyph d={REFRESH_PATH} />
        </button>
      </div>

      {count > 0 ? (
        <div className={styles.toolbar}>
          <div className={styles.searchWrap}>
            <svg
              className={styles.searchIcon}
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input
              type="search"
              className={styles.search}
              placeholder="Filter files…"
              aria-label="Filter files"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          {shownGroups.length > 1 ? (
            <div className={styles.segmented} role="group" aria-label="Kind">
              <button
                type="button"
                className={styles.segBtn}
                aria-pressed={activeFilter === "all"}
                onClick={() => setFilter("all")}
              >
                All
              </button>
              {shownGroups.map(([id, label, , groupCount]) => (
                <button
                  key={id}
                  type="button"
                  className={styles.segBtn}
                  aria-pressed={activeFilter === id}
                  aria-label={`${label} (${groupCount})`}
                  onClick={() => setFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <div className={styles.errorBanner} role="alert">
          <span className={styles.errorText}>{error}</span>
          <button
            type="button"
            className={styles.retryBtn}
            disabled={loading}
            onClick={() => void ensure(sessionId, ownerId, revision, true)}
          >
            Retry
          </button>
        </div>
      ) : null}

      {!items ? (
        loading ? (
          <div className={styles.loadingState} role="status">
            <div className={styles.skeletonList} aria-hidden="true">
              <div className={styles.skeletonRow}>
                <span className={styles.skeletonIcon} />
                <span className={styles.skeletonLines}>
                  <span
                    className={styles.skeletonBar}
                    style={{ width: "56%" }}
                  />
                  <span
                    className={styles.skeletonBarSub}
                    style={{ width: "38%" }}
                  />
                </span>
              </div>
              <div className={styles.skeletonRow}>
                <span className={styles.skeletonIcon} />
                <span className={styles.skeletonLines}>
                  <span
                    className={styles.skeletonBar}
                    style={{ width: "68%" }}
                  />
                  <span
                    className={styles.skeletonBarSub}
                    style={{ width: "44%" }}
                  />
                </span>
              </div>
              <div className={styles.skeletonRow}>
                <span className={styles.skeletonIcon} />
                <span className={styles.skeletonLines}>
                  <span
                    className={styles.skeletonBar}
                    style={{ width: "48%" }}
                  />
                  <span
                    className={styles.skeletonBarSub}
                    style={{ width: "32%" }}
                  />
                </span>
              </div>
            </div>
            <p className={styles.loadingCaption}>Loading files…</p>
          </div>
        ) : null
      ) : count === 0 ? (
        <div className={styles.emptyState}>
          <span className={styles.emptyIcon} aria-hidden="true">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8Z" />
              <path d="M14 3.5V8h4.5" />
              <path d="M9 13h6M9 17h4" />
            </svg>
          </span>
          <span className={styles.emptyCopy}>
            <span className={styles.emptyTitle}>No files yet</span>
            <span className={styles.emptyHint}>
              Files that replies link to or show appear here.
            </span>
          </span>
        </div>
      ) : shown.length === 0 ? (
        <div className={styles.emptyFilter}>
          <p className={styles.message}>No files match this filter.</p>
          {query || activeFilter !== "all" ? (
            <button
              type="button"
              className={styles.clearBtn}
              onClick={() => {
                setQuery("");
                setFilter("all");
              }}
            >
              Clear filter
            </button>
          ) : null}
        </div>
      ) : (
        <ul ref={listRef} className={styles.list} aria-busy={loading}>
          {shown.map((file) => (
            <FileRow
              key={file.id}
              sessionId={sessionId}
              file={file}
              focused={focusedForSession?.fileId === file.id}
              onOpen={select}
            />
          ))}
        </ul>
      )}

      {listing?.truncated && items ? (
        <p className={styles.note}>
          {`Showing the ${formatNumber(count)} most recently linked files.`}
        </p>
      ) : null}
    </section>
  );
}
