import path from "node:path";

const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);

/** Scripts come only from Bridge's own static assets; the file text is data. */
export const MARKDOWN_PREVIEW_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

/** Where the previewed file came from, so its relative paths can be opened. */
export interface MarkdownPreviewLink {
  /** `/api/sessions/<id>/entries/<id>` */
  base: string;
  /** The reply's link to the outermost Markdown file. */
  src: string;
  /** This file's path relative to that file's directory. */
  ref?: string;
}

export function isMarkdownFile(name: string): boolean {
  return MARKDOWN_EXTENSIONS.has(path.extname(name).toLowerCase());
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** A standalone page that renders a linked Markdown file with the WebUI renderer. */
export function markdownPreviewPage(
  name: string,
  buffer: Buffer,
  link: MarkdownPreviewLink,
  stylesheets: readonly string[] = ["/markdown_view.css"],
): string {
  const text = new TextDecoder().decode(buffer);
  // Browsers never execute a JSON data block. Escaping "<" keeps the file
  // from closing the element or opening a comment.
  const data = JSON.stringify({ name, text, link }).replaceAll("<", "\\u003c");
  const styleLinks = stylesheets
    .map((href) => `    <link rel="stylesheet" href="${escapeHtml(href)}" />`)
    .join("\n");
  return `<!doctype html>
<html lang="en" class="md-preview-root">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="color-scheme" content="dark" />
    <meta name="theme-color" content="#19191b" />
    <title>${escapeHtml(name)}</title>
    <script src="/theme_init.js"></script>
    <link rel="icon" type="image/png" href="/apple-touch-icon.png" />
${styleLinks}
  </head>
  <body>
    <header class="md-preview-bar">
      <img class="axiom-mark" src="/axiom-icon.svg" width="20" height="20" alt="" />
      <div class="md-preview-heading">
        <span class="md-preview-name" id="md-preview-name"></span>
        <span class="md-preview-path" id="md-preview-path" hidden></span>
      </div>
      <div class="md-preview-modes" id="md-preview-modes" role="group" aria-label="View">
        <button type="button" class="md-preview-mode" id="md-preview-mode-preview" aria-pressed="true">Preview</button>
        <button type="button" class="md-preview-mode" id="md-preview-mode-source" aria-pressed="false">Source</button>
      </div>
      <button type="button" class="float-pill icon-only" id="md-preview-theme" aria-label="Switch to light mode" title="Switch to light mode">
        <svg id="theme-sun" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4" />
        </svg>
        <svg id="theme-moon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true">
          <path d="M20.5 13.6A8.7 8.7 0 0 1 10.4 3.5a8.7 8.7 0 1 0 10.1 10.1Z" />
        </svg>
      </button>
    </header>
    <div class="md-preview-layout" id="md-preview-layout">
      <main class="md-preview-main">
        <article class="md-preview-content" id="md-preview-content"></article>
        <pre class="md-preview-source" id="md-preview-source" hidden></pre>
      </main>
      <nav class="md-preview-outline" id="md-preview-outline" aria-label="On this page" hidden>
        <p class="md-preview-outline-title">On this page</p>
        <ol id="md-preview-outline-list"></ol>
      </nav>
    </div>
    <div class="md-preview-status" id="md-preview-status" role="status" hidden></div>
    <script type="application/json" id="md-preview-data">${data}</script>
    <script type="module" src="/markdown_view.js"></script>
  </body>
</html>
`;
}
