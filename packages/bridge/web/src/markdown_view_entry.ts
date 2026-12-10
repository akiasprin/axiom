// Standalone Markdown preview runtime entry (bundled by Vite to dist/markdown_view.{js,css}).
import "./styles/markdown_tokens.css";
import "katex/dist/katex.min.css";
import "./styles/markdown.css";
import "./styles/markdown_view.css";
import { stripFileLineSuffix } from "../../src/file_link_target.ts";
import {
  assignHeadingSlugs,
  dirname,
  documentPath as relativeDocumentPath,
  normalizePath as normalize,
} from "./lib/document_links.ts";
import { renderBridgeMarkdown } from "./lib/markdown.ts";

interface PreviewLink {
  base: string;
  src: string;
  ref?: string;
}

interface PreviewData {
  name?: unknown;
  text?: unknown;
  link?: PreviewLink;
}

export function initMarkdownView(
  doc: Document = document,
  renderer: typeof renderBridgeMarkdown = renderBridgeMarkdown,
): void {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
    doc.getElementById(id) as T | null;
  const content = $("md-preview-content");
  const source = $("md-preview-source");
  const modes = $("md-preview-modes");
  const previewMode = $("md-preview-mode-preview");
  const sourceMode = $("md-preview-mode-source");
  const outline = $("md-preview-outline");
  const outlineList = $("md-preview-outline-list");
  const themeButton = $("md-preview-theme");
  const status = $("md-preview-status");
  const dataEl = $("md-preview-data");
  if (
    !content ||
    !source ||
    !modes ||
    !previewMode ||
    !sourceMode ||
    !outline ||
    !outlineList ||
    !themeButton ||
    !status ||
    !dataEl
  )
    return;

  let data: PreviewData = {};
  try {
    data = JSON.parse(dataEl.textContent ?? "") as PreviewData;
  } catch {
    data = {};
  }
  const name = typeof data.name === "string" ? data.name : "Markdown";
  const text = typeof data.text === "string" ? data.text : "";
  const link =
    typeof data.link?.base === "string" && typeof data.link.src === "string"
      ? data.link
      : undefined;
  const ref = typeof link?.ref === "string" ? link.ref : "";
  const directory = dirname(ref);
  const nameEl = $("md-preview-name");
  if (nameEl) nameEl.textContent = name;
  source.textContent = text;

  // A path relative to the reply's Markdown file. Absolute paths and other
  // schemes stay as text.
  function documentPath(target: string): string | undefined {
    return relativeDocumentPath(target, directory);
  }

  function refUrl(kind: "file" | "media", target: string): string {
    return `${link!.base}/${kind}?src=${encodeURIComponent(link!.src)}&ref=${encodeURIComponent(target)}`;
  }

  function resolveLink(href: string): string | null {
    href = href.trim();
    if (/^(?:#|https?:|mailto:)/i.test(href)) return href;
    const target = link && documentPath(href);
    if (!target) return null;
    if (!/\.(?:md|markdown)$/i.test(target)) return refUrl("file", target);
    const hash = href.indexOf("#");
    return `${refUrl("file", target)}&preview=1${hash < 0 ? "" : href.slice(hash)}`;
  }

  function resolveImage(src: string): string | null {
    const target = link && documentPath(src);
    return target ? refUrl("media", target) : null;
  }

  // The folder shown under the file name, as the reply wrote it.
  function shownFolder(): string {
    if (!link) return "";
    let file = stripFileLineSuffix(
      link.src.split("#", 1)[0]!.replace(/\?download=1$/, ""),
    )
      .replace(/^file:\/\/(?:localhost)?/i, "")
      .replace(/^sandbox:/i, "");
    try {
      file = decodeURIComponent(file);
    } catch {
      // Show the link as written.
    }
    const folder = dirname(file);
    if (ref) file = normalize(folder ? `${folder}/${ref}` : ref);
    return dirname(normalize(file));
  }

  // Keep the end of a long folder, which is the part that tells files apart.
  function shorten(folder: string, max = 48): string {
    if (folder.length <= max) return folder;
    const parts = folder.split("/");
    let tail = parts.pop()!;
    while (parts.length && tail.length + parts.at(-1)!.length + 1 <= max - 2)
      tail = `${parts.pop()}/${tail}`;
    return `…/${tail}`;
  }

  const folder = shownFolder();
  if (folder && folder !== ".") {
    const pathEl = $("md-preview-path");
    if (pathEl) {
      pathEl.textContent = shorten(folder);
      pathEl.title = folder;
      pathEl.hidden = false;
    }
  }

  function unquote(value: string): string {
    return value.length > 1 && /^(["']).*\1$/.test(value)
      ? value.slice(1, -1)
      : value;
  }

  // Flat `key: value` front matter becomes a property list. Anything else stays
  // visible as a YAML block instead of a rule and a heading.
  function splitFrontMatter(markdown: string): {
    body: string;
    fields: Array<[string, string]>;
  } {
    const match =
      /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(
        markdown,
      );
    if (!match) return { body: markdown, fields: [] };
    const body = markdown.slice(match[0].length);
    const fields: Array<[string, string]> = [];
    for (const line of match[1]!.split(/\r?\n/)) {
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const field = /^([A-Za-z_][\w .-]*?):[ \t]+([^\s|>].*?)\s*$/.exec(line);
      if (!field) {
        const longest = Math.max(
          0,
          ...Array.from(match[1]!.matchAll(/`+/g), ([run]) => run.length),
        );
        const fence = "`".repeat(Math.max(3, longest + 1));
        return {
          body: `${fence}yaml\n${match[1]}\n${fence}\n\n${body}`,
          fields: [],
        };
      }
      fields.push([field[1]!, unquote(field[2]!)]);
    }
    return { body, fields };
  }

  function properties(
    fields: ReadonlyArray<[string, string]>,
  ): HTMLDListElement {
    const list = doc.createElement("dl");
    list.className = "md-preview-meta";
    for (const [key, value] of fields) {
      const term = doc.createElement("dt");
      term.textContent = key;
      const detail = doc.createElement("dd");
      detail.textContent = value;
      list.append(term, detail);
    }
    return list;
  }

  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  function announce(message: string): void {
    status!.textContent = message;
    status!.hidden = false;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      status!.hidden = true;
    }, 1800);
  }

  async function copyCode(code: string): Promise<void> {
    try {
      if (navigator.clipboard?.writeText)
        await navigator.clipboard.writeText(code);
      else {
        const buffer = doc.createElement("textarea");
        buffer.className = "copy-buffer";
        buffer.readOnly = true;
        buffer.value = code;
        doc.body.append(buffer);
        try {
          buffer.select();
          if (!doc.execCommand("copy")) throw new Error("Copy unavailable");
        } finally {
          buffer.remove();
        }
      }
      announce("Code copied");
    } catch {
      announce("Copy failed. Select the text to copy it manually.");
    }
  }

  // Shares the WebUI's stored choice, so both follow the same theme.
  const themeKey = "axiom_bridge_theme";
  function applyTheme(light: boolean): void {
    doc.documentElement.dataset.theme = light ? "light" : "dark";
    for (const [meta, value] of [
      ["color-scheme", light ? "light" : "dark"],
      ["theme-color", light ? "#fcfcfd" : "#19191b"],
    ] as const)
      doc.querySelector(`meta[name="${meta}"]`)?.setAttribute("content", value);
    const label = light ? "Switch to dark mode" : "Switch to light mode";
    themeButton!.setAttribute("aria-label", label);
    themeButton!.title = label;
  }
  applyTheme(doc.documentElement.dataset.theme === "light");
  themeButton.addEventListener("click", () => {
    const light = doc.documentElement.dataset.theme !== "light";
    try {
      localStorage.setItem(themeKey, light ? "light" : "dark");
    } catch {
      // The choice still applies to this page.
    }
    applyTheme(light);
  });
  globalThis.addEventListener?.("storage", (event: StorageEvent) => {
    if (event.key === themeKey) applyTheme(event.newValue === "light");
  });

  const tracked: Array<[HTMLElement, HTMLAnchorElement]> = [];
  function showSource(visible: boolean): void {
    source!.hidden = !visible;
    content!.hidden = visible;
    outline!.hidden = visible || !tracked.length;
    previewMode!.setAttribute("aria-pressed", String(!visible));
    sourceMode!.setAttribute("aria-pressed", String(visible));
  }

  previewMode.addEventListener("click", () => showSource(false));
  sourceMode.addEventListener("click", () => showSource(true));

  try {
    const { body, fields } = splitFrontMatter(text);
    const rendered = renderer(body, {
      idPrefix: "preview",
      resolveLink,
      resolveImage,
      onCopyCode: (code) => void copyCode(code),
    });
    if (fields.length) content.append(properties(fields));
    content.append(rendered);
  } catch {
    showSource(true);
    modes.hidden = true;
    return;
  }

  assignHeadingSlugs(content, (heading, slug) => {
    heading.id = slug;
  });

  // List the top two section levels. A single h1 is the document title.
  const sections = Array.from(
    content.querySelectorAll<HTMLElement>("h1, h2, h3"),
    (heading) =>
      [heading, Number(/^H([1-3])$/.exec(heading.tagName)?.[1])] as const,
  ).filter(
    ([heading, level]) => level && heading.id && !heading.closest(".footnotes"),
  );
  const titles = sections.filter(([, level]) => level === 1).length;
  const listed = titles === 1 ? sections.filter(([, l]) => l > 1) : sections;
  const top = Math.min(...listed.map(([, level]) => level));
  const entries = listed.filter(([, level]) => level <= top + 1);
  if (entries.length >= 3) {
    for (const [heading, level] of entries) {
      const item = doc.createElement("li");
      if (level > top) item.className = "is-nested";
      const anchor = doc.createElement("a");
      anchor.href = `#${heading.id}`;
      anchor.textContent = heading.textContent;
      item.append(anchor);
      outlineList.append(item);
      tracked.push([heading, anchor]);
    }
  }
  showSource(false);

  // Mark the section being read, and draw the header rule once content
  // scrolls under it.
  let frame = 0;
  function update(): void {
    frame = 0;
    const root = doc.documentElement;
    root.classList.toggle("is-scrolled", window.scrollY > 2);
    let current: HTMLAnchorElement | undefined;
    if (
      tracked.length &&
      window.innerHeight + window.scrollY >= root.scrollHeight - 2
    )
      current = tracked.at(-1)![1];
    else
      for (const [heading, anchor] of tracked) {
        if (heading.getBoundingClientRect().top > 96) break;
        current = anchor;
      }
    for (const [, anchor] of tracked) {
      if (anchor === current) anchor.setAttribute("aria-current", "location");
      else anchor.removeAttribute("aria-current");
    }
  }
  if (typeof requestAnimationFrame === "function") {
    window.addEventListener(
      "scroll",
      () => {
        frame ||= requestAnimationFrame(update);
      },
      { passive: true },
    );
    update();
  }

  if (window.location.hash.length > 1) {
    try {
      $(decodeURIComponent(window.location.hash.slice(1)))?.scrollIntoView();
    } catch {
      // Ignore a malformed fragment.
    }
  }
}

if (
  typeof document !== "undefined" &&
  document.getElementById("md-preview-data")
) {
  initMarkdownView(document);
}
