import path from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { terminalColors } from "@axiom/settings";
import type { TokenStream } from "prismjs";
import { toolOutputText, type FocusToolRecord } from "./focus_transcript.ts";
import { terminalText } from "./tool_activity.ts";

const { CYAN, DIM, GREEN, MAGENTA, RESET, YELLOW } = terminalColors;
type Language = "bash" | "python" | "javascript" | "typescript" | "json";
interface Source {
  label: string;
  text: string;
  language?: Language;
  reformat: boolean;
}

export const toolDetailHeadings = {
  request: `${CYAN}Request${RESET}`,
  output: `${CYAN}Output${RESET}`,
} as const;

function fileLanguage(file: string): Language | undefined {
  switch (path.extname(file).toLowerCase()) {
    case ".sh":
    case ".bash":
      return "bash";
    case ".py":
    case ".pyi":
      return "python";
    case ".js":
    case ".mjs":
    case ".cjs":
    case ".jsx":
      return "javascript";
    case ".ts":
    case ".mts":
    case ".cts":
    case ".tsx":
      return "typescript";
    case ".json":
      return "json";
    default:
      return undefined;
  }
}

const tokenColors: Readonly<Record<string, string>> = {
  comment: DIM,
  string: GREEN,
  char: GREEN,
  regex: GREEN,
  heredoc: GREEN,
  keyword: MAGENTA,
  builtin: CYAN,
  function: CYAN,
  property: CYAN,
  number: YELLOW,
  boolean: YELLOW,
  constant: YELLOW,
  variable: YELLOW,
};

const loadHighlighter = async () => {
  const { default: prism } = await import("prismjs");
  const { default: loadLanguages } =
    await import("prismjs/components/index.js");
  loadLanguages(["bash", "python", "typescript", "json"]);
  return prism;
};
let highlighter: ReturnType<typeof loadHighlighter> | undefined;

function colorTokens(tokens: TokenStream, color = ""): string {
  if (typeof tokens === "string") {
    return color
      ? tokens.replace(/[^\n]+/g, (part) => color + part + RESET)
      : tokens;
  }
  if (Array.isArray(tokens))
    return tokens.map((token) => colorTokens(token, color)).join("");
  return colorTokens(
    tokens.content,
    Object.hasOwn(tokenColors, tokens.type) ? tokenColors[tokens.type] : color,
  );
}

async function highlight(text: string, language: Language): Promise<string> {
  try {
    const prism = await (highlighter ??= loadHighlighter());
    return colorTokens(prism.tokenize(text, prism.languages[language]!));
  } catch {
    return text;
  }
}

async function beautify(text: string, language: Language): Promise<string> {
  try {
    let result: string;
    if (language === "bash") {
      const { format } = await import("@wasm-fmt/shfmt");
      result = format(text, "command.bash", { indent: 2 });
    } else if (language === "python") {
      const { format } = await import("@wasm-fmt/ruff_fmt");
      result = format(text, "script.py");
    } else {
      const { format } = await import("prettier");
      result = await format(text, {
        parser: language === "javascript" ? "babel" : language,
      });
    }
    return result.replace(/\n$/, "");
  } catch {
    return text;
  }
}

async function renderSource(text: string, language: Language): Promise<string> {
  const pretty = await beautify(text, language);
  if (language !== "bash") return highlight(pretty, language);

  // A single-quoted interpreter argument can be displayed as its own code block.
  const inline =
    /^([ \t]*(python(?:3(?:\.\d+)?)?|node)[ \t]+(?:-c|-e|--eval)[ \t]+)'([^']*)'$/.exec(
      pretty,
    );
  if (inline) {
    const [, command, interpreter, body] = inline;
    const embedded = interpreter === "node" ? "javascript" : "python";
    return `${await highlight(command!, "bash")}${DIM}'${RESET}\n${await renderSource(body!, embedded)}\n${DIM}'${RESET}`;
  }

  // Quoted heredocs pass the body literally to the interpreter.
  const heredoc =
    /^([ \t]*(python(?:3(?:\.\d+)?)?|node)[ \t]+(?:-[ \t]+)?<<[ \t]*(['"])(\w+)\3[ \t]*\n)([\s\S]*?)^(\4)(?=\n|$)/gm;
  let cursor = 0;
  const sections: string[] = [];
  for (const match of pretty.matchAll(heredoc)) {
    const [, opening, interpreter, , , body, closing] = match;
    sections.push(
      await highlight(pretty.slice(cursor, match.index) + opening!, "bash"),
    );
    const embedded = interpreter === "node" ? "javascript" : "python";
    sections.push(
      await renderSource(body!, embedded),
      "\n",
      `${DIM}${closing}${RESET}`,
    );
    cursor = match.index + match[0].length;
  }
  sections.push(await highlight(pretty.slice(cursor), "bash"));
  return sections.join("");
}

function extractSources(
  tool: string,
  value: unknown,
  sources: Source[],
  label = "",
  file?: Language,
): unknown {
  if (Array.isArray(value))
    return value.map((item, index) =>
      extractSources(tool, item, sources, `${label}[${index}]`, file),
    );
  if (!value || typeof value !== "object") return value;
  const fields = value as Record<string, unknown>;
  const language =
    typeof fields.path === "string" ? fileLanguage(fields.path) : file;
  return Object.fromEntries(
    Object.entries(fields).map(([key, entry]) => {
      const field = label ? `${label}.${key}` : key;
      const shell =
        field === "command" && (tool === "exec_command" || tool === "bash");
      const browserScript = tool === "browser_run_code" && field === "code";
      const hook = tool === "request_git_change" && field === "content";
      const fileContent =
        (tool === "write" && field === "content") ||
        (tool === "edit" && (key === "old_text" || key === "new_text"));
      if (
        typeof entry === "string" &&
        (shell || browserScript || hook || fileContent || /[\r\n]/.test(entry))
      ) {
        sources.push({
          label: field,
          text: terminalText(entry, true),
          language: shell ? "bash" : browserScript ? "javascript" : language,
          reformat: shell || browserScript,
        });
        return [key, `[${field} below]`];
      }
      return [key, extractSources(tool, entry, sources, field, language)];
    }),
  );
}

async function renderJsonPayload(tool: string, text: string): Promise<string> {
  try {
    const parsed: unknown = JSON.parse(text);
    const sources: Source[] = [];
    const fields = extractSources(tool, parsed, sources);
    // Preserve the original JSON for calls whose values are all displayed inline.
    const json = sources.length
      ? terminalText(JSON.stringify(fields, null, 2), true)
      : text;
    const sections = [await renderSource(json, "json")];
    for (const { label, text: source, language, reformat } of sources) {
      const languageLabel = language ? ` ${DIM}(${language})${RESET}` : "";
      let body = source || "(empty)";
      if (source && language) {
        body = reformat
          ? await renderSource(source, language)
          : await highlight(source, language);
      }
      sections.push(
        `${CYAN}${terminalText(label)}${RESET}${languageLabel}\n${body}`,
      );
    }
    return sections.join("\n\n");
  } catch {
    return text;
  }
}

async function renderFileSourceOutput(text: string): Promise<string> {
  const lines = text.split("\n");
  for (let row = 0; row < lines.length; row++) {
    const header =
      /^\[file: (.+?) \| lines (\d{1,9})-(\d{1,9}) of \d+ \| revision=[^\]]+ \| format=raw\]$/.exec(
        lines[row]!,
      );
    if (!header) continue;
    const [, file, first, last] = header;
    const sourceStart = row + 1;
    const count = Math.max(0, Number(last) - Number(first) + 1);
    const end = Math.min(lines.length, sourceStart + count);
    const language = fileLanguage(file!);
    if (language && sourceStart < end) {
      const source = lines.slice(sourceStart, end).join("\n");
      const colored = (await highlight(source, language)).split("\n");
      for (const [index, line] of colored.entries())
        lines[sourceStart + index] = line;
    }
    row = end - 1;
  }
  return lines.join("\n");
}

export async function formatToolDetail(
  tool: FocusToolRecord,
  formatted: boolean,
): Promise<string[]> {
  const request =
    tool.arguments === undefined && tool.name === "web_search"
      ? undefined
      : terminalText(tool.arguments ?? "(unavailable)", true) || "(empty)";
  const output =
    tool.output === undefined
      ? "(pending)"
      : toolOutputText(tool.output, true) || "(empty)";
  const renderedRequest =
    formatted && request !== undefined
      ? await renderJsonPayload(tool.name, request)
      : request;
  let renderedOutput = output;
  if (formatted && (tool.name === "read" || tool.name === "edit"))
    renderedOutput = await renderFileSourceOutput(output);
  else if (formatted) {
    const commandHeader =
      tool.name === "exec_command"
        ? (/^\[exec_command(?: \(host\))? \| [^\n]*\]\n/.exec(output)?.[0] ??
          "")
        : "";
    const body = output.slice(commandHeader.length);
    if (/^\s*(?:\{|\[)/.test(body))
      renderedOutput = commandHeader + (await renderJsonPayload("", body));
  }
  return [
    ...(renderedRequest === undefined
      ? []
      : [toolDetailHeadings.request, renderedRequest, ""]),
    toolDetailHeadings.output,
    ...(tool.truncated
      ? [
          `${DIM}[Output was limited by the tool. Showing the saved response.]${RESET}`,
        ]
      : []),
    renderedOutput,
  ]
    .join("\n")
    .split("\n");
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const colorCode = /^\x1b\[[0-9;:]*m$/;

/** Wrap source at terminal columns while preserving indentation and spaces in strings. */
export function wrapToolDetailLine(line: string, width: number): string[] {
  line = line.replaceAll("\t", "    ");
  if (visibleWidth(line) <= width) return [line];
  const lines: string[] = [];
  let row = "";
  let columns = 0;
  let colors = "";
  for (const part of line.split(/(\x1b\[[0-9;:]*m)/)) {
    if (colorCode.test(part)) {
      row += part;
      colors = part === RESET ? "" : colors + part;
      continue;
    }
    for (const { segment } of graphemes.segment(part)) {
      const size = visibleWidth(segment);
      if (columns && columns + size > width) {
        lines.push(row + (colors ? RESET : ""));
        row = colors;
        columns = 0;
      }
      row += size > width ? "�" : segment;
      columns += Math.min(size, width);
    }
  }
  lines.push(row + (colors ? RESET : ""));
  return lines;
}
