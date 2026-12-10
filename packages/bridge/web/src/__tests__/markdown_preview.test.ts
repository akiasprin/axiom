import { describe, expect, it } from "vitest";
import {
  renderBridgeMarkdown,
  type RenderMarkdownOptions,
} from "../lib/markdown.ts";
import { initMarkdownView } from "../markdown_view_entry.ts";

function setupPreviewDom(
  text: string,
  link?: { base: string; src: string; ref?: string },
) {
  localStorage.clear();
  document.documentElement.dataset.theme = "dark";
  document.head.innerHTML =
    '<meta name="color-scheme" content="dark" /><meta name="theme-color" content="#19191b" />';
  document.body.innerHTML = `
    <header class="md-preview-bar">
      <span id="md-preview-name"></span>
      <span id="md-preview-path" hidden></span>
      <div id="md-preview-modes">
        <button type="button" id="md-preview-mode-preview" aria-pressed="true">Preview</button>
        <button type="button" id="md-preview-mode-source" aria-pressed="false">Source</button>
      </div>
      <button type="button" id="md-preview-theme"></button>
    </header>
    <article id="md-preview-content"></article>
    <pre id="md-preview-source" hidden></pre>
    <nav id="md-preview-outline" hidden><ol id="md-preview-outline-list"></ol></nav>
    <div id="md-preview-status" hidden></div>
    <script type="application/json" id="md-preview-data"></script>
  `;
  const payload = link
    ? { name: "notes.md", text, link }
    : { name: "notes.md", text };
  document.getElementById("md-preview-data")!.textContent =
    JSON.stringify(payload);
}

describe("Markdown preview", () => {
  it("without its reply link keeps only in-page and web links and toggles its source", () => {
    const text =
      "---\ntitle: Notes\n---\n# Usage\n\n[Next](#usage-1) [Other](./other.md)\n";
    setupPreviewDom(text);
    let rendered = "";
    let capturedOpts: RenderMarkdownOptions = {};
    initMarkdownView(document, (markdown, opts = {}) => {
      rendered = markdown ?? "";
      capturedOpts = opts;
      const frag = document.createDocumentFragment();
      const h1 = document.createElement("h1");
      h1.textContent = "Usage";
      const h2 = document.createElement("h1");
      h2.textContent = "Usage";
      const h3 = document.createElement("h4");
      h3.textContent = "说明 文档（草稿）";
      const footnotesWrap = document.createElement("section");
      footnotesWrap.className = "footnotes";
      const h4 = document.createElement("h2");
      h4.id = "bridge-note-label";
      h4.textContent = "Footnotes";
      footnotesWrap.append(h4);
      frag.append(h1, h2, h3, footnotesWrap);
      return frag;
    });

    expect(document.getElementById("md-preview-name")!.textContent).toBe(
      "notes.md",
    );
    expect(document.getElementById("md-preview-source")!.textContent).toBe(
      text,
    );
    const content = document.getElementById("md-preview-content")!;
    const meta = content.querySelector("dl.md-preview-meta")!;
    expect(meta).toBeTruthy();
    expect(
      Array.from(meta.children).map((n) => [n.tagName, n.textContent]),
    ).toEqual([
      ["DT", "title"],
      ["DD", "Notes"],
    ]);
    expect(rendered).toBe("# Usage\n\n[Next](#usage-1) [Other](./other.md)\n");
    expect(
      [
        "#usage",
        "https://example.com/a",
        "mailto:fixture@example.com",
        "./other.md",
        "sandbox:/workspace/a.md",
        "/api/sessions/s/entries/e/file?src=a.md",
        "javascript:alert(1)",
      ].map((href) => capturedOpts.resolveLink!(href, href)),
    ).toEqual([
      "#usage",
      "https://example.com/a",
      "mailto:fixture@example.com",
      null,
      null,
      null,
      null,
    ]);
    expect(capturedOpts.resolveImage!("plot.png", "plot.png")).toBeNull();
    expect(
      Array.from(content.querySelectorAll("h1,h2,h4")).map((h) => h.id),
    ).toEqual(["usage", "usage-1", "说明-文档草稿", "bridge-note-label"]);

    const previewBtn = document.getElementById("md-preview-mode-preview")!;
    const sourceBtn = document.getElementById("md-preview-mode-source")!;
    const sourceEl = document.getElementById("md-preview-source")!;
    const outlineEl = document.getElementById("md-preview-outline")!;
    expect(sourceEl.hidden).toBe(true);
    expect(outlineEl.hidden).toBe(true);
    expect([
      previewBtn.getAttribute("aria-pressed"),
      sourceBtn.getAttribute("aria-pressed"),
    ]).toEqual(["true", "false"]);

    sourceBtn.click();
    expect(sourceEl.hidden).toBe(false);
    expect(content.hidden).toBe(true);
    expect([
      previewBtn.getAttribute("aria-pressed"),
      sourceBtn.getAttribute("aria-pressed"),
    ]).toEqual(["false", "true"]);

    previewBtn.click();
    expect(sourceEl.hidden).toBe(true);
    expect([
      previewBtn.getAttribute("aria-pressed"),
      sourceBtn.getAttribute("aria-pressed"),
    ]).toEqual(["true", "false"]);

    const themeBtn = document.getElementById("md-preview-theme")!;
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(themeBtn.getAttribute("aria-label")).toBe("Switch to light mode");
    themeBtn.click();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(
      document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute("content"),
    ).toBe("#fcfcfd");
    expect(localStorage.getItem("axiom_bridge_theme")).toBe("light");
    expect(themeBtn.getAttribute("aria-label")).toBe("Switch to dark mode");
  });

  it("keeps nested front matter as YAML and outlines the top two section levels", () => {
    const md =
      "---\ntags:\n  - a\n---\n# Guide\n\n## Setup\n\n### Install\n\n#### Options\n\n## Usage\n\nNote[^1]\n\n[^1]: Footnote detail\n";
    setupPreviewDom(md);
    let rendered = "";
    initMarkdownView(document, (markdown, opts) => {
      rendered = markdown ?? "";
      return renderBridgeMarkdown(markdown, opts);
    });

    expect(rendered).toMatch(/^```yaml\ntags:\n  - a\n```\n\n# Guide\n/);
    const content = document.getElementById("md-preview-content")!;
    expect(content.querySelector("dl.md-preview-meta")).toBeNull();
    const outline = document.getElementById("md-preview-outline")!;
    expect(outline.hidden).toBe(false);
    const items = Array.from(
      document.getElementById("md-preview-outline-list")!.children,
    );
    expect(
      items.map((item) => {
        const a = item.querySelector("a")!;
        return [item.className, a.getAttribute("href"), a.textContent];
      }),
    ).toEqual([
      ["", "#setup", "Setup"],
      ["is-nested", "#install", "Install"],
      ["", "#usage", "Usage"],
    ]);

    document.getElementById("md-preview-mode-source")!.click();
    expect(outline.hidden).toBe(true);
    document.getElementById("md-preview-mode-preview")!.click();
    expect(outline.hidden).toBe(false);
  });

  it("resolves relative links and images against the file's directory", () => {
    let capturedOpts: RenderMarkdownOptions = {};
    const capture: typeof renderBridgeMarkdown = (_markdown, opts = {}) => {
      capturedOpts = opts;
      return document.createDocumentFragment();
    };
    const base = "/api/sessions/s%2F1/entries/e";
    setupPreviewDom("# Next", {
      base,
      src: "docs/guide.md",
      ref: "sub/next.md",
    });
    initMarkdownView(document, capture);

    const pathEl = document.getElementById("md-preview-path")!;
    expect(pathEl.textContent).toBe("docs/sub");
    expect(pathEl.hidden).toBe(false);

    const file = (ref: string, query = "") =>
      `${base}/file?src=docs%2Fguide.md&ref=${encodeURIComponent(ref)}${query}`;
    expect(
      [
        "data.csv?raw=1",
        "../intro.md#setup",
        "./说明%20书.MARKDOWN",
        "../../outside.txt",
        "#usage",
        "https://example.com/a",
        "/etc/hosts",
        "sandbox:/workspace/a.md",
        "file:///workspace/a.md",
        "javascript%3Aalert(1)",
        "a\\b.txt",
        "%00.txt",
        "./",
      ].map((href) => capturedOpts.resolveLink!(href, href)),
    ).toEqual([
      file("sub/data.csv"),
      file("intro.md", "&preview=1#setup"),
      file("sub/说明 书.MARKDOWN", "&preview=1"),
      file("../outside.txt"),
      "#usage",
      "https://example.com/a",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(capturedOpts.resolveImage!("img/plot.png#x", "img/plot.png#x")).toBe(
      `${base}/media?src=docs%2Fguide.md&ref=sub%2Fimg%2Fplot.png`,
    );

    const long = "/axiom-state/20261213_162048_b004b6.docs/reports/2026";
    setupPreviewDom("# Notes", { base, src: `sandbox:${long}/notes.md` });
    initMarkdownView(document, capture);
    const longPathEl = document.getElementById("md-preview-path")!;
    expect(longPathEl.textContent).toBe(
      "…/20261213_162048_b004b6.docs/reports/2026",
    );
    expect(longPathEl.title).toBe(long);

    setupPreviewDom("# Guide", { base, src: "docs/guide.md" });
    initMarkdownView(document, capture);
    expect(capturedOpts.resolveLink!("../README.md", "../README.md")).toBe(
      `${base}/file?src=docs%2Fguide.md&ref=..%2FREADME.md&preview=1`,
    );
  });

  it("falls back to the source when rendering fails", () => {
    setupPreviewDom("# Notes");
    initMarkdownView(document, () => {
      throw new Error("renderer unavailable");
    });
    expect(document.getElementById("md-preview-source")!.hidden).toBe(false);
    expect(document.getElementById("md-preview-content")!.hidden).toBe(true);
    expect(document.getElementById("md-preview-modes")!.hidden).toBe(true);
  });
});
