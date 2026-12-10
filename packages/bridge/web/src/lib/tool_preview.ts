import type { BridgeToolCallItem } from "../../../src/protocol_types.ts";
import Prism, {
  isPrismLanguageSupported,
  requestPrismLanguage,
} from "./prism.ts";

const fileLanguages = new Map<string, string>(
  Object.entries({
    bash: "sh bash zsh bashrc zshrc",
    python: "py pyi pyw",
    javascript: "js mjs cjs",
    typescript: "ts mts cts",
    jsx: "jsx",
    tsx: "tsx",
    json: "json webmanifest",
    json5: "json5 jsonc",
    yaml: "yaml yml",
    toml: "toml",
    ini: "ini cfg",
    markup: "html htm xml svg vue svelte",
    css: "css",
    scss: "scss",
    markdown: "md markdown",
    sql: "sql",
    diff: "diff patch",
    docker: "dockerfile containerfile",
    makefile: "makefile gnumakefile mk",
    c: "c h",
    cpp: "cpp cc cxx hpp hh hxx",
    csharp: "cs",
    go: "go",
    java: "java",
    kotlin: "kt kts",
    rust: "rs",
    ruby: "rb rakefile gemfile",
    php: "php",
    swift: "swift",
    lua: "lua",
    powershell: "ps1 psm1 psd1",
    graphql: "graphql gql",
  }).flatMap(([language, names]) =>
    names.split(" ").map((name) => [name, language] as const),
  ),
);

export function fileLanguage(filePath?: string): string | undefined {
  const name = filePath?.split(/[/\\]/).at(-1)?.toLowerCase();
  if (!name) return undefined;
  if (/^(?:dockerfile|containerfile)(?:\.|$)/.test(name)) return "docker";
  const ext = name.split(".").at(-1);
  return ext ? fileLanguages.get(ext) : undefined;
}

const tokenColors: Record<string, string> = {
  comment: "muted",
  prolog: "muted",
  doctype: "muted",
  coord: "muted",
  string: "string",
  char: "string",
  regex: "string",
  heredoc: "string",
  "attr-value": "string",
  symbol: "string",
  inserted: "add",
  deleted: "del",
  keyword: "keyword",
  tag: "keyword",
  selector: "keyword",
  important: "keyword",
  builtin: "name",
  function: "name",
  property: "name",
  key: "name",
  "attr-name": "name",
  "class-name": "name",
  variable: "name",
  number: "number",
  boolean: "number",
  constant: "number",
  null: "number",
};

const maxSourceLength = 24_000;

export interface DiffLine {
  kind: "ctx" | "add" | "del";
  lineNumber?: number;
  text: string;
}

export interface ShellPart {
  text: string;
  language?: string;
  inline?: boolean;
}

function visitTokens(
  text: string,
  language: string | undefined,
  append: (part: string, color?: string) => void,
): void {
  const grammar = language ? Prism.languages[language] : undefined;
  if (language && !grammar) requestPrismLanguage(language);
  let tokens: string | Array<string | Prism.Token> = text;
  if (grammar && text.length <= maxSourceLength) {
    try {
      tokens = Prism.tokenize(text, grammar);
    } catch {
      // Keep the original preview visible if a grammar fails on a snippet.
    }
  }
  function visit(
    token: string | Prism.Token | Array<string | Prism.Token>,
    color?: string,
  ): void {
    if (typeof token === "string") append(token, color);
    else if (Array.isArray(token)) {
      for (const part of token) visit(part, color);
    } else {
      const types = [
        token.type,
        ...(Array.isArray(token.alias) ? token.alias : [token.alias]),
      ];
      const ownColor = types.find(
        (type): type is string =>
          typeof type === "string" && Object.hasOwn(tokenColors, type),
      );
      visit(token.content, ownColor ? tokenColors[ownColor] : color);
    }
  }
  visit(tokens);
}

function appendText(node: Node, text: string, color?: string): void {
  if (!text) return;
  if (!color) {
    node.appendChild(document.createTextNode(text));
    return;
  }
  const span = document.createElement("span");
  span.className = `source-token-${color}`;
  span.textContent = text;
  node.appendChild(span);
}

function appendSource(node: Node, text: string, language?: string): void {
  if (!language) appendText(node, text);
  else
    visitTokens(text, language, (part, color) => appendText(node, part, color));
}

// Tokenize each snippet as a whole, then put back the line prefixes in the display.
function appendSourceLines(
  lines: readonly string[],
  nodes: readonly HTMLElement[],
  language?: string,
): void {
  let row = 0;
  visitTokens(lines.join("\n"), language, (part, color) => {
    const pieces = part.split("\n");
    for (const [index, piece] of pieces.entries()) {
      if (index) row++;
      const target = nodes[row];
      if (target) appendText(target, piece, color);
    }
  });
}

export interface SourceToken {
  text: string;
  color?: string;
}

export function tokenizeCodeLines(
  lines: readonly string[],
  language?: string,
): SourceToken[][] {
  const result: SourceToken[][] = lines.map(() => []);
  if (!lines.length) return result;
  if (!language) {
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]!;
      if (text) result[i]!.push({ text });
    }
    return result;
  }
  let row = 0;
  visitTokens(lines.join("\n"), language, (part, color) => {
    const pieces = part.split("\n");
    for (const [index, piece] of pieces.entries()) {
      if (index) row++;
      const target = result[row];
      if (target && piece)
        target.push(color ? { text: piece, color } : { text: piece });
    }
  });
  return result;
}

export function renderDiff(
  lines: readonly DiffLine[],
  filePath?: string,
): HTMLSpanElement[] {
  const batch = lines[0]?.kind === "ctx";
  let language = batch ? undefined : fileLanguage(filePath);
  const nodes = lines.map(() => document.createElement("span"));
  for (let start = 0; start < lines.length;) {
    const { kind, text } = lines[start]!;
    if (kind === "ctx") {
      if (batch) language = fileLanguage(text);
      nodes[start++]!.textContent = text;
      continue;
    }
    let end = start + 1;
    while (lines[end]?.kind === kind) end++;
    appendSourceLines(
      lines.slice(start, end).map((line) => line.text),
      nodes.slice(start, end),
      language,
    );
    start = end;
  }
  return nodes;
}

function appendFileOutput(
  node: HTMLElement,
  text: string,
  tool: string,
  language?: string,
): void {
  const lines = text.split("\n");
  const prefix =
    tool === "edit" ? /^([+-] )/ : tool === "grep" ? /^(\d+[:-] )/ : undefined;
  for (let start = 0; start < lines.length;) {
    const line = lines[start]!;
    const rawHeader =
      /^\[file: (.+?) \| lines (\d{1,9})-(\d{1,9}) of \d+ \| revision=[^\]]+ \| format=raw\]$/.exec(
        line,
      );
    if (rawHeader && tool !== "grep") {
      const [, file, first, last] = rawHeader;
      const sourceStart = start + 1;
      const count = Math.max(0, Number(last) - Number(first) + 1);
      const end = Math.min(lines.length, sourceStart + count);
      appendText(
        node,
        line + (sourceStart < lines.length ? "\n" : ""),
        "muted",
      );
      appendSource(
        node,
        lines.slice(sourceStart, end).join("\n"),
        fileLanguage(file),
      );
      if (end < lines.length && sourceStart < end) appendText(node, "\n");
      start = end;
      continue;
    }
    const header =
      /^\[file: (.+?)(?: \| revision=[^\]]+| \| ERROR: .+)?\]$/.exec(line) ??
      /^Edited (.+) \([^()]*\) \| revision=[^:]+:$/.exec(line);
    if (header) language = fileLanguage(header[1]);
    if (!language || !prefix?.test(line)) {
      appendText(
        node,
        line + (++start < lines.length ? "\n" : ""),
        header ? "muted" : undefined,
      );
      continue;
    }
    const source: string[] = [];
    const nodes: HTMLSpanElement[] = [];
    const diffSign = /^[+-]/.exec(line)?.[0];
    while (start < lines.length) {
      const current = lines[start]!;
      const label = prefix.exec(current)?.[0];
      if (!label || /^[+-]/.exec(label)?.[0] !== diffSign) break;
      appendText(
        node,
        label,
        diffSign === "+" ? "add" : diffSign === "-" ? "del" : "muted",
      );
      const content = document.createElement("span");
      node.appendChild(content);
      nodes.push(content);
      source.push(current.slice(label.length));
      if (++start < lines.length) appendText(node, "\n");
    }
    appendSourceLines(source, nodes, language);
  }
}

const jsonStart = /^\s*[[{]/;
const previewLimit =
  /\n… \[(?:truncated \d+ chars|preview truncated: \d+ more chars)\]$/;

function previewLanguage(item: Pick<BridgeToolCallItem, "preview" | "target">) {
  return fileLanguage(item.preview?.hunk) ?? fileLanguage(item.target);
}

function appendFileContent(
  node: HTMLElement,
  text: string,
  language?: string,
): void {
  const footer = previewLimit.exec(text);
  if (footer) {
    appendSource(node, text.slice(0, footer.index), language);
    appendText(node, footer[0], "muted");
  } else appendFormattedSource(node, text, language);
}

function parseJson(text: string): Record<string, unknown> | undefined {
  if (!jsonStart.test(text)) return undefined;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function scriptLanguage(interpreter: string): string {
  return interpreter === "node" ? "javascript" : "python";
}

function shellParts(command: string): ShellPart[] {
  const inline =
    /^([ \t]*(python(?:3(?:\.\d+)?)?|node)[ \t]+(?:--[\w-]+(?:=[\w.-]+)?[ \t]+)*(-c|-e|--eval)[ \t]+)'([^']*)'([ \t]*(?:\r?\n[ \t]*)*)$/.exec(
      command,
    );
  if (inline) {
    const [, opening, interpreter, flag, script, tail] = inline;
    if (interpreter === "node" ? flag !== "-c" : flag === "-c") {
      return [
        { text: opening!, language: "bash" },
        { text: "'" },
        { text: script!, language: scriptLanguage(interpreter!), inline: true },
        { text: "'" + tail! },
      ];
    }
  }
  // Quoted heredocs pass a literal script to the interpreter.
  const scripts =
    /^([ \t]*(python(?:3(?:\.\d+)?)?|node)[ \t]+(?:-[ \t]+)?<<[ \t]*(['"])(\w+)\3[ \t]*\r?\n)([\s\S]*?)^(\4)(?=\r?$)/gm;
  const parts: ShellPart[] = [];
  let cursor = 0;
  for (const match of command.matchAll(scripts)) {
    const [chunk, opening, interpreter, , , script, closing] = match;
    parts.push(
      {
        text: command.slice(cursor, match.index) + opening!,
        language: "bash",
      },
      { text: script!, language: scriptLanguage(interpreter!) },
      { text: closing! },
    );
    cursor = match.index + chunk.length;
  }
  parts.push({ text: command.slice(cursor), language: "bash" });
  return parts;
}

export function renderCommand(
  node: HTMLElement,
  command: string,
  parts: readonly ShellPart[] = shellParts(command),
): void {
  for (const { text, language } of parts) {
    if (language) appendSource(node, text, language);
    else appendText(node, text, "muted");
  }
}

const prettierParsers = new Map<string, string>(
  Object.entries({
    javascript: "babel",
    jsx: "babel",
    typescript: "babel-ts",
    tsx: "babel-ts",
    json: "json",
    json5: "json5",
    css: "css",
    scss: "scss",
    yaml: "yaml",
    markup: "html",
    graphql: "graphql",
  }),
);

type PrettierPluginLoader = () => Promise<Array<{ default: unknown }>>;

const loadBabel: PrettierPluginLoader = () =>
  Promise.all([
    import("prettier/plugins/babel"),
    import("prettier/plugins/estree"),
  ]);
const loadPostcss: PrettierPluginLoader = () =>
  Promise.all([import("prettier/plugins/postcss")]);
const prettierPlugins: Record<string, PrettierPluginLoader> = {
  css: loadPostcss,
  scss: loadPostcss,
  yaml: () => Promise.all([import("prettier/plugins/yaml")]),
  html: () => Promise.all([import("prettier/plugins/html")]),
  graphql: () => Promise.all([import("prettier/plugins/graphql")]),
};
const pluginCache = new Map<
  PrettierPluginLoader,
  Promise<Array<{ default: unknown }>>
>();
let prettierPromise: Promise<typeof import("prettier/standalone")> | undefined;
let worker: Worker | undefined;
let workerRequest = 0;
const pendingFormats = new Map<number, (formatted?: string) => void>();

function formatInWorker(
  text: string,
  language: string,
): Promise<string | undefined> | undefined {
  if (typeof Worker === "undefined") return undefined;
  if (!worker) {
    worker = new Worker(
      new URL("../tool_formatter_worker.ts", import.meta.url),
      { type: "module" },
    );
    worker.onmessage = ({
      data: { id, formatted },
    }: MessageEvent<{ id: number; formatted?: string }>) => {
      pendingFormats.get(id)?.(formatted);
      pendingFormats.delete(id);
    };
    worker.onerror = () => {
      worker?.terminate();
      worker = undefined;
      for (const resolve of pendingFormats.values()) resolve(undefined);
      pendingFormats.clear();
    };
  }
  const id = ++workerRequest;
  return new Promise((resolve) => {
    worker!.postMessage({ id, language, text });
    pendingFormats.set(id, resolve);
  });
}

function canFormat(text: string, language?: string): language is string {
  return Boolean(
    language &&
    text.length <= maxSourceLength &&
    !previewLimit.test(text) &&
    text.trim() &&
    (language === "bash" ||
      language === "python" ||
      prettierParsers.has(language)),
  );
}

async function formatSource(
  text: string,
  language?: string,
): Promise<string | undefined> {
  if (!canFormat(text, language)) return undefined;
  try {
    const parser = prettierParsers.get(language);
    let result: string | undefined;
    if (!parser) result = await formatInWorker(text, language);
    else {
      const loadPlugins = prettierPlugins[parser] ?? loadBabel;
      if (!pluginCache.has(loadPlugins))
        pluginCache.set(loadPlugins, loadPlugins());
      const [{ format }, plugins] = await Promise.all([
        (prettierPromise ??= import("prettier/standalone")),
        pluginCache.get(loadPlugins)!,
      ]);
      result = await format(text, {
        parser,
        plugins: plugins.map((plugin) => plugin.default as never),
        printWidth: 72,
      });
    }
    if (typeof result !== "string") return undefined;
    return text.endsWith("\n") ? result : result.replace(/\n$/, "");
  } catch {
    // Keep snippets and previews readable when a formatter cannot process them.
    return undefined;
  }
}

function appendFormattedSource(
  node: HTMLElement,
  text: string,
  language?: string,
): void {
  if (!canFormat(text, language)) {
    appendSource(node, text, language);
    return;
  }
  const source = document.createElement("span");
  appendSource(source, text, language);
  node.appendChild(source);
  void formatSource(text, language).then((formatted) => {
    if (
      formatted === undefined ||
      formatted === text ||
      source.isConnected === false
    )
      return;
    source.replaceChildren();
    appendSource(source, formatted, language);
  });
}

export async function formatCommand(
  command: string,
  parts: readonly ShellPart[] = shellParts(command),
): Promise<ShellPart[] | undefined> {
  if (command.length > maxSourceLength || previewLimit.test(command))
    return undefined;
  const formatted = await Promise.all(
    parts.map(async (part) => {
      // Shell fragments around an embedded script are incomplete syntax.
      if (part.language === "bash" && parts.length > 1) return part;
      const text = await formatSource(part.text, part.language);
      if (text === undefined) return part;
      return {
        ...part,
        text: part.inline ? `\n${text.replace(/\n$/, "")}\n` : text,
      };
    }),
  );
  if (formatted.some((part, index) => part.text !== parts[index]?.text))
    return formatted;
  return undefined;
}

function appendFormattedCommand(node: HTMLElement, command: string): void {
  const source = document.createElement("span");
  const parts = shellParts(command);
  renderCommand(source, command, parts);
  node.appendChild(source);
  void formatCommand(command, parts).then((formatted) => {
    if (!formatted || source.isConnected === false) return;
    source.replaceChildren();
    renderCommand(source, command, formatted);
  });
}

export function renderInput(
  node: HTMLElement,
  text: string,
  item: Pick<BridgeToolCallItem, "tool" | "target" | "preview">,
): void {
  if (item.tool === "exec_command" || item.tool === "bash") {
    const args = parseJson(text);
    if (typeof args?.command === "string") {
      const { command, ...metadata } = args;
      if (Object.keys(metadata).length) {
        appendSource(node, JSON.stringify(metadata, null, 2), "json");
        appendText(node, "\n\ncommand\n", "muted");
      }
      appendFormattedCommand(node, command);
      return;
    }
    const cwd = `cwd: ${item.preview?.hunk}\n`;
    const rest = text.startsWith(cwd) ? text.slice(cwd.length) : text;
    const purpose = /^purpose: [^\n]*\n/.exec(rest)?.[0] ?? "";
    const start = text.length - rest.length + purpose.length;
    appendText(node, text.slice(0, start), "muted");
    appendFormattedCommand(node, text.slice(start));
    return;
  }
  if (item.tool === "write") {
    const language = previewLanguage(item);
    if (text.startsWith("path: ")) {
      const separator = text.indexOf("\n\n");
      if (separator === -1) appendText(node, text, "muted");
      else {
        appendText(node, text.slice(0, separator + 2), "muted");
        appendFileContent(
          node,
          text.slice(separator + 2),
          fileLanguage(text.slice(6, separator)) ?? language,
        );
      }
    } else {
      const args = parseJson(text);
      if (typeof args?.path === "string" && typeof args?.content === "string") {
        appendText(node, `path: ${args.path}\n\n`, "muted");
        appendFileContent(
          node,
          args.content,
          fileLanguage(args.path) ?? language,
        );
      } else if (text !== item.target) appendFileContent(node, text, language);
      else appendText(node, text, "muted");
    }
    return;
  }
  const args = parseJson(text);
  if (item.tool === "browser_run_code" && typeof args?.code === "string") {
    const { code, ...options } = args;
    if (Object.keys(options).length) {
      appendSource(node, JSON.stringify(options, null, 2), "json");
      appendText(node, "\n\ncode\n", "muted");
    }
    appendFormattedSource(node, code, "javascript");
  } else if (
    item.tool === "request_git_change" &&
    typeof args?.content === "string"
  ) {
    const { content, ...options } = args;
    appendSource(node, JSON.stringify(options, null, 2), "json");
    appendText(node, "\n\ncontent\n", "muted");
    appendFileContent(
      node,
      content,
      fileLanguage(typeof args.path === "string" ? args.path : undefined) ??
        "bash",
    );
  } else if (
    args !== undefined ||
    (item.preview?.kind === "tool" &&
      jsonStart.test(text) &&
      previewLimit.test(text))
  ) {
    appendFormattedSource(node, text, "json");
  } else {
    node.textContent = text;
  }
}

function appendSearchResults(node: HTMLElement, text: string): void {
  const locations = /^\[\d+\] (.+):[\d?]+-[\d?]+\r?\n/gm;
  let cursor = 0;
  let language: string | undefined;
  for (const match of text.matchAll(locations)) {
    appendSource(node, text.slice(cursor, match.index), language);
    appendText(node, match[0], "muted");
    cursor = match.index + match[0].length;
    language = fileLanguage(match[1]);
  }
  const remainder = text.slice(cursor);
  const footer = /\n\n\.\.\. \(results truncated; [^\n]*\)$/.exec(remainder);
  appendSource(node, remainder.slice(0, footer?.index), language);
  if (footer) appendText(node, footer[0], "muted");
}

export function renderOutput(
  node: HTMLElement,
  text: string,
  item: Pick<BridgeToolCallItem, "tool" | "target" | "preview">,
): void {
  if (item.tool === "semble_search" || item.tool === "semble_find_related") {
    appendSearchResults(node, text);
    return;
  }
  if (
    item.tool === "read" ||
    ((item.tool === "grep" || item.tool === "edit") &&
      /^(?:\[file: |Edited |\d+[:-] )/m.test(text))
  ) {
    appendFileOutput(node, text, item.tool, previewLanguage(item));
    return;
  }
  const header =
    /^\[(?:exec_command(?: \(host\))?|exec_(?:status|wait)) \| [^\n]*\]\r?\n/.exec(
      text,
    )?.[0] ?? "";
  const body = text.slice(header.length);
  const language =
    parseJson(body) !== undefined ||
    (jsonStart.test(body) &&
      previewLimit.test(body) &&
      /^\s*(?:\{\s*"|\[\s*[[{"])/.test(body))
      ? "json"
      : /^(?:diff --git |--- [^\n]+\n\+\+\+ |@@ )/.test(body)
        ? "diff"
        : undefined;
  if (language) {
    appendText(node, header, "muted");
    appendFileContent(node, body, language);
    return;
  }

  // Some tools return text with explicitly labeled Markdown code fences.
  const fences =
    /^ {0,3}(`{3,}|~{3,})([\w-]+)[^\n]*\n([\s\S]*?)^ {0,3}\1[ \t]*(?=\r?$)/gm;
  let cursor = 0;
  for (const match of text.matchAll(fences)) {
    const [block, , label, code] = match;
    const name = label!.toLowerCase();
    const grammars = Prism.languages ?? {};
    const grammar = fileLanguages.get(name) ?? name;
    if (isPrismLanguageSupported(grammar)) {
      if (!Object.hasOwn(grammars, grammar)) requestPrismLanguage(grammar);
      const start = match.index + block.indexOf("\n") + 1;
      appendText(node, text.slice(cursor, match.index));
      appendText(node, text.slice(match.index, start), "muted");
      appendFormattedSource(node, code!, grammar);
      cursor = match.index + block.length;
      appendText(node, text.slice(start + code!.length, cursor), "muted");
    }
  }
  appendText(node, text.slice(cursor));
}
