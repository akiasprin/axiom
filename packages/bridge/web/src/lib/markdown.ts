import katex from "katex";
import { Marked, Tokenizer, type Token, type Tokens } from "marked";
import footnotes from "marked-footnote";

const displayStart = /^( {0,3})(\$\$(?!\$)|\\\[)/;
const inlineStart = /^(\$\$(?!\$)|\$(?![\s$]|$)|\\[([])/;
const closerFor: Record<string, string> = {
  $: "$",
  $$: "$$",
  "\\(": "\\)",
  "\\[": "\\]",
};
const entities =
  /&(?:#[0-9]{1,7}|#[xX][\da-fA-F]{1,6}|[a-zA-Z][a-zA-Z\d]{1,31});/g;
const dunderIdentifier = /^__[_\p{ID_Start}]\p{ID_Continue}*__/u;
let renderId = 0;

interface MathToken {
  type: "bridgeMathBlock" | "bridgeMathInline";
  raw: string;
  text?: string;
  display?: boolean;
}

type PendingMarker =
  | { type: "copy" }
  | { type: "link"; href: string; title?: string | null }
  | { type: "image"; href: string; title?: string | null; alt: string }
  | MathToken;

interface FootnoteRefToken {
  type: "footnoteRef";
  label: string;
  index?: number;
}

interface FootnoteItem {
  label: string;
  refs: FootnoteRefToken[];
}

interface FootnotesToken {
  type: "footnotes";
  raw: string;
  items: FootnoteItem[];
}

export interface RenderMarkdownOptions {
  idPrefix?: string;
  reasoning?: boolean;
  reasoningPreview?: boolean | "all";
  resolveImage?: (source: string, rawSource: string) => string | null;
  resolveLink?: (source: string, rawSource: string) => string | null;
  decorateLink?: (
    anchor: HTMLAnchorElement,
    source: string,
    rawSource: string,
    href: string,
  ) => void;
  onOpenImage?: (url: string, alt: string) => void;
  onCopyCode?: (text: string) => void;
}

function escapeText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function findMathClose(
  source: string,
  from: number,
  limit: number,
  closer: string,
): number {
  // Like KaTeX auto-render, skip escaped characters and delimiters inside braces.
  let depth = 0;
  for (let i = from; i < limit; i++) {
    if (depth === 0 && source.startsWith(closer, i)) {
      if (
        closer === "$" &&
        (/\s/.test(source[i - 1] ?? "") || /[\d$]/.test(source[i + 1] ?? ""))
      )
        break;
      return i;
    }
    if (source[i] === "\\") i++;
    else if (source[i] === "{") depth++;
    else if (source[i] === "}") depth = Math.max(0, depth - 1);
  }
  return -1;
}

function tokenizeBlockMath(source: string): MathToken | undefined {
  const opening = displayStart.exec(source);
  if (!opening) return;
  const from = opening[0].length;
  const closer = closerFor[opening[2]!]!;
  const fence = source.search(/\n {0,3}(?:`{3,}|~{3,})/);
  const end = findMathClose(
    source,
    from,
    fence < 0 ? source.length : fence,
    closer,
  );
  if (end >= 0) {
    const after = end + closer.length;
    const lineEnd = source.indexOf("\n", after);
    const rawEnd = lineEnd < 0 ? source.length : lineEnd;
    if (source.slice(after, rawEnd).trim()) return;
    return {
      type: "bridgeMathBlock",
      raw: source.slice(0, rawEnd),
      text: source.slice(from, end),
      display: true,
    };
  }

  // Preserve unfinished TeX up to the next Markdown block boundary.
  const boundary = source.search(
    /\n(?:[ \t]*\n| {0,3}(?:#{1,6}(?:[ \t]|$)|>|(?:[-+*]|\d{1,9}[.)])[ \t]|`{3,}|~{3,}))/m,
  );
  return {
    type: "bridgeMathBlock",
    raw: source.slice(0, boundary < 0 ? source.length : boundary),
  };
}

function tokenizeInlineMath(source: string): MathToken | undefined {
  const opening = inlineStart.exec(source)?.[0];
  if (!opening) return;
  const closer = closerFor[opening]!;
  const boundary = source.search(/[\n`]/);
  const limit = boundary < 0 ? source.length : boundary;
  const end = findMathClose(source, opening.length, limit, closer);
  if (end >= 0) {
    return {
      type: "bridgeMathInline",
      raw: source.slice(0, end + closer.length),
      text: source.slice(opening.length, end),
      display: opening !== "$" && opening !== "\\(",
    };
  }
  // Ordinary currency can still be followed by Markdown formatting.
  if (opening === "$" && /^\$\d+(?:[.,]\d+)*(?=[\s.,;:!?)]|$)/.test(source))
    return;
  const nextDelimiter = source.slice(opening.length, limit).search(/\$|\\[([]/);
  const rawEnd = nextDelimiter < 0 ? limit : opening.length + nextDelimiter;
  return { type: "bridgeMathInline", raw: source.slice(0, rawEnd) };
}

function maskMath(source: string, masked: string): string {
  // Marked aligns its delimiter mask with the remaining unconsumed input.
  // Hide TeX punctuation from emphasis the same way it hides code spans.
  const offset = masked.length - source.length;
  const candidates = /\\.|\$/g;
  let result = "";
  let copiedThrough = 0;
  for (const match of source.matchAll(candidates)) {
    const start = offset + match.index;
    if (
      start < copiedThrough ||
      masked[start] !== (match[0] === "$" ? "$" : "+")
    )
      continue;
    const token = tokenizeInlineMath(source.slice(match.index));
    if (token?.text === undefined) continue;
    result +=
      masked.slice(copiedThrough, start) +
      "[" +
      "a".repeat(Math.max(0, token.raw.length - 2)) +
      "]";
    copiedThrough = start + token.raw.length;
  }
  return result + masked.slice(copiedThrough);
}

function safeUrl(
  value: string | null | undefined,
  image: boolean,
): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const base =
      typeof globalThis.location?.href === "string"
        ? globalThis.location.href
        : "http://localhost/";
    const origin =
      typeof globalThis.location?.origin === "string"
        ? globalThis.location.origin
        : "http://localhost";
    const url = new URL(value, base);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return !image || url.origin === origin ? value : null;
    }
    if (!image && url.protocol === "mailto:") return value;
  } catch {
    return null;
  }
  return null;
}

// `all` keeps every step; otherwise only the latest titled step is shown.
function selectReasoningPreview(
  tokens: Token[],
  parser: Marked,
  all: boolean,
): Token[] {
  const blocks = tokens.filter(({ type }) => type !== "footnotes");
  const lastBlock = blocks.findLast(
    ({ type }) => type !== "space" && type !== "footnote" && type !== "def",
  );
  if (lastBlock?.type === "list" && lastBlock.raw.trim() === "*")
    blocks.splice(blocks.indexOf(lastBlock), 1);
  let latestHeading: number | undefined;
  let latestParagraph: number | undefined;
  for (const [index, block] of blocks.entries()) {
    if (block.type === "heading" && (block as Tokens.Heading).text.trim())
      latestHeading = index;
    if (block.type !== "paragraph") continue;

    const paragraph = block as Tokens.Paragraph;
    const inline = paragraph.tokens;
    let title = -1;
    let atTitleBoundary = true;
    for (const [position, token] of inline.entries()) {
      if (atTitleBoundary && token.type === "strong") {
        title = position;
        continue;
      }
      if (block === lastBlock && token.type === "text") {
        // Keep the current step visible while the next bold title is incomplete.
        const prefix = atTitleBoundary ? "\n" : "";
        const raw = prefix + token.raw;
        const openers = raw.matchAll(
          /(?<=\n)[ \t]*(?:\*{2,}(?=[^\s*])|_{2,}(?=[^\s_]))/g,
        );
        const pending =
          Array.from(openers).find(
            ({ index: matchIdx }) =>
              !dunderIdentifier.test(raw.slice(matchIdx).trimStart()),
          ) ??
          (position === inline.length - 1
            ? /(?<=\n)[ \t]*(?:\*{1,2}|__)[ \t]*$/.exec(raw)
            : null);
        if (pending && pending.index !== undefined) {
          const text = token.raw
            .slice(0, pending.index - prefix.length)
            .trimEnd();
          inline.length = position;
          if (text) inline.push({ ...token, raw: text, text });
          break;
        }
      }
      // A title can follow a line break or another title with no prose between them.
      const lineBreak = token.raw.lastIndexOf("\n");
      atTitleBoundary =
        (atTitleBoundary || lineBreak >= 0) &&
        /^[ \t]*$/.test(token.raw.slice(lineBreak + 1));
    }
    if (title >= 0) {
      latestHeading = index;
      if (!all) paragraph.tokens = inline.slice(title);
    }
    if (paragraph.tokens.length) latestParagraph = index;
  }
  // A preview with no heading keeps the latest prose block and its trailing Markdown.
  const visible = blocks
    .slice(all ? 0 : (latestHeading ?? latestParagraph ?? 0))
    .filter(
      (block) =>
        block.type !== "paragraph" || (block as Tokens.Paragraph).tokens.length,
    );
  const notes = tokens.find(({ type }) => type === "footnotes") as
    FootnotesToken | undefined;
  if (notes?.items.length) {
    const references = new Set<FootnoteRefToken>();
    parser.walkTokens(visible, (token) => {
      if (token.type === "footnoteRef")
        references.add(token as unknown as FootnoteRefToken);
    });
    notes.items = notes.items.flatMap((note) => {
      const refs = note.refs.filter((ref) => references.has(ref));
      refs.forEach((ref, index) => (ref.index = index));
      return refs.length ? [{ ...note, refs }] : [];
    });
    if (notes.items.length) visible.push(notes as unknown as Token);
  }
  return visible;
}

/**
 * Render a full message or its current streaming snapshot. Each render retries
 * unfinished math against the current text, leaving its source visible until then.
 */
export function renderBridgeMarkdown(
  text: string | null | undefined,
  {
    idPrefix,
    reasoning,
    reasoningPreview,
    resolveImage,
    resolveLink = (source) => source,
    decorateLink,
    onOpenImage,
    onCopyCode,
  }: RenderMarkdownOptions = {},
): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const source = String(text ?? "");
  if (!source) return fragment;

  const content = document.createElement("div");
  content.className = "bridge-markdown";
  fragment.append(content);
  const template = document.createElement("template");
  const entityText = document.createElement("span");
  const pending: PendingMarker[] = [];
  const marker = (token: PendingMarker) =>
    `data-bridge-markdown="${pending.push(token) - 1}"`;
  const decodeEntities = (raw: string) =>
    raw.replace(entities, (entity) => {
      entityText.innerHTML = entity;
      return entityText.textContent ?? "";
    });

  function imageAlt(tokens: readonly Token[]): string {
    return tokens
      .map((token) => {
        if ("tokens" in token && Array.isArray(token.tokens))
          return imageAlt(token.tokens);
        if (token.type === "br") return "\n";
        if (token.type === "text" && !(token as Tokens.Text).escaped)
          return decodeEntities((token as Tokens.Text).text);
        return (
          "text" in token && typeof token.text === "string"
            ? token.text
            : token.raw
        ) as string;
      })
      .join("");
  }

  const namespace =
    typeof idPrefix === "string" && /^[a-zA-Z0-9_-]+$/.test(idPrefix)
      ? `entry-${idPrefix}.`
      : `${++renderId}-`;
  const footnoteExtension = footnotes({
    prefixId: `bridge-note-${namespace}`,
    // The extension interpolates the label into this attribute without escaping.
    backRefLabel: "Back to reference",
  });
  const firstFootnoteExt = footnoteExtension.extensions?.[0] as
    { start?: (src: string) => number | undefined } | undefined;
  if (firstFootnoteExt) {
    firstFootnoteExt.start = (src: string) => {
      const index = src.search(/\n\[\^[^\]\n]+\]:/);
      return index < 0 ? undefined : index + 1;
    };
  }

  const parser: Marked = new Marked(
    {
      gfm: true,
      breaks: Boolean(reasoning),
      hooks: reasoningPreview
        ? {
            processAllTokens: (tokens: Token[]): Token[] =>
              selectReasoningPreview(
                tokens,
                parser,
                reasoningPreview === "all",
              ),
          }
        : undefined,
      extensions: [
        {
          name: "bridgeMathBlock",
          level: "block",
          start(src) {
            const index = src.search(/\n {0,3}(?:\$\$(?!\$)|\\\[)/);
            return index < 0 ? undefined : index + 1;
          },
          tokenizer: tokenizeBlockMath,
          renderer(token) {
            return `<div ${marker(token as unknown as MathToken)}></div>\n`;
          },
        },
        {
          name: "bridgeMathInline",
          level: "inline",
          start: (src) => src.search(/\$|\\[([]/),
          tokenizer: tokenizeInlineMath,
          renderer(token) {
            return `<span ${marker(token as unknown as MathToken)}></span>`;
          },
        },
      ],
      tokenizer: {
        emStrong(src, masked, previous) {
          if (src[0] !== "*" && src[0] !== "_")
            return false as unknown as undefined;
          const token = Tokenizer.prototype.emStrong.call(
            this,
            src,
            maskMath(src, masked),
            previous,
          );
          // Keep Python-style identifiers literal in reasoning blocks.
          if (
            (reasoning || reasoningPreview) &&
            token?.type === "strong" &&
            dunderIdentifier.exec(token.raw)?.[0] === token.raw
          )
            return {
              type: "text",
              raw: token.raw,
              text: token.raw,
            } as unknown as Tokens.Strong;
          return token;
        },
        del(src, masked, previous) {
          if (src[0] !== "~") return false as unknown as undefined;
          return Tokenizer.prototype.del.call(
            this,
            src,
            maskMath(src, masked),
            previous,
          );
        },
      },
      walkTokens(token) {
        if (token.type !== "footnotes") return;
        const notes = token as unknown as FootnotesToken;
        // Numeric labels keep user-defined names out of IDs and avoid collisions
        // with the extension's reference and heading suffixes.
        notes.items.forEach((note, i) => {
          note.label = String(i + 1);
          for (const ref of note.refs) ref.label = note.label;
        });
      },
      renderer: {
        html: ({ text: htmlText }) => escapeText(htmlText),
        code({ lang, text: codeText }) {
          const label = lang?.trim().split(/\s+/, 1)[0] || "text";
          const lineCount = codeText.split("\n").length;
          const header = `${escapeText(label)} · ${lineCount} ${lineCount === 1 ? "line" : "lines"}`;
          const copy = onCopyCode
            ? `<button type="button" class="code-btn" ${marker({ type: "copy" })}>Copy</button>`
            : "";
          return `<div class="code-block"><div class="code-head"><span>${header}</span>${copy}</div><pre><code>${escapeText(codeText)}</code></pre></div>\n`;
        },
        text(token) {
          // Marked leaves text inside raw HTML blocks unescaped by default.
          return "escaped" in token && token.escaped
            ? escapeText(token.text)
            : false;
        },
        link({ href, title, tokens }) {
          return `<a ${marker({ type: "link", href, title })}>${this.parser.parseInline(tokens)}</a>`;
        },
        image({ href, title, tokens, text: altText }) {
          return `<span ${marker({ type: "image", href, title, alt: tokens ? imageAlt(tokens) : decodeEntities(altText) })}></span>`;
        },
      },
    },
    footnoteExtension,
  );

  // Only the parser's escaped output and local markup enter the template.
  // User-controlled URLs are attached in the DOM after resolver and protocol checks.
  try {
    template.innerHTML = parser.parse(source) as string;
  } catch {
    content.classList.add("bridge-markdown-literal");
    content.textContent = source;
    return fragment;
  }
  content.append(template.content);
  for (const table of content.querySelectorAll("table")) {
    if (table.parentElement?.classList.contains("table-wrap")) continue;
    const wrap = document.createElement("div");
    wrap.className = "table-wrap";
    table.replaceWith(wrap);
    wrap.append(table);
  }
  for (const node of content.querySelectorAll<HTMLElement>(
    "[data-bridge-markdown]",
  )) {
    const idx = Number(node.dataset.bridgeMarkdown);
    const token = pending[idx];
    node.removeAttribute("data-bridge-markdown");
    if (!token) continue;
    if (token.type === "copy") {
      node.addEventListener("click", () => {
        const code = node.closest(".code-block")?.querySelector("code");
        if (code) onCopyCode?.(code.textContent ?? "");
      });
    } else if (token.type === "image") {
      const src = safeUrl(
        resolveImage?.(decodeEntities(token.href), token.href),
        true,
      );
      if (!src) {
        node.replaceWith(document.createTextNode(token.alt));
        continue;
      }
      const image = document.createElement("img");
      image.alt = token.alt;
      image.loading = "lazy";
      if (token.title) image.title = decodeEntities(token.title);
      let preview: HTMLElement = image;
      if (onOpenImage && !node.closest("a")) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "bridge-image-preview";
        button.setAttribute(
          "aria-label",
          token.alt ? `View image (${token.alt})` : "View image",
        );
        button.addEventListener("click", () => onOpenImage(src, token.alt));
        button.append(image);
        preview = button;
      }
      image.addEventListener(
        "error",
        () => {
          preview.replaceWith(
            document.createTextNode(
              token.alt
                ? `Could not load image (${token.alt})`
                : "Could not load image",
            ),
          );
        },
        { once: true },
      );
      image.src = src;
      node.replaceWith(preview);
    } else if (token.type === "link") {
      const anchor = node as HTMLAnchorElement;
      const decodedSource = decodeEntities(token.href);
      const href = safeUrl(resolveLink(decodedSource, token.href), false);
      if (!href) {
        anchor.replaceWith(...anchor.childNodes);
        continue;
      }
      anchor.setAttribute("href", href);
      if (!href.startsWith("#") && /^https?:$/.test(anchor.protocol))
        anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      if (token.title) anchor.title = decodeEntities(token.title);
      decorateLink?.(anchor, decodedSource, token.href, href);
    } else {
      if (token.text?.trim()) {
        try {
          // The DOM API sets individual layout properties, which Bridge's CSP permits.
          katex.render(token.text, node, {
            displayMode: Boolean(token.display),
            trust: false,
            maxSize: 20,
          });
          continue;
        } catch (error) {
          if (!(error instanceof katex.ParseError)) throw error;
        }
      }
      node.className = "bridge-markdown-literal";
      node.textContent = token.raw;
    }
  }
  return fragment;
}
