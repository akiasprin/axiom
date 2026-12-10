import path from "node:path";
import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { terminalColors } from "@axiom/settings";
import { displayFilePath } from "./display_path.ts";

const { RESET, CYAN, YELLOW, MAGENTA, DIM } = terminalColors;

function safeText(text: string): string {
  // A bare "\r" would move the cursor to column 0 and let later text overwrite the line.
  return stripTerminalSequences(text)
    .replace(/\r\n/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function displayLink(
  label: string,
  target: string,
  connectedDirs: readonly string[] = [],
): string {
  const absolute = path.isAbsolute(target);
  // A relative destination is a workspace file. Show it as its absolute link would be.
  const line = /:L?\d+(?::\d+)?(?:-L?\d+(?::\d+)?)?$/i.exec(target);
  const withoutLine = line ? target.slice(0, line.index) : target;
  if (absolute || !/^(?:#|[a-z][a-z\d+.-]*:)/i.test(withoutLine)) {
    const filePath = withoutLine;
    if (absolute)
      target = `${displayFilePath(filePath, connectedDirs)}${line?.[0] ?? ""}`;
    if (line && path.basename(filePath) === label) {
      const reference =
        connectedDirs.length > 1 ? target : `${label}${line[0]}`;
      return `${CYAN}${reference}${RESET}`;
    }
  } else if (/^https?:\/\//.test(target)) {
    try {
      const host = new URL(target).host;
      return `${CYAN}${label}${RESET} ${DIM}↗ ${host}${RESET}`;
    } catch {
      /* Fall back to a plain target. */
    }
  }
  return `${CYAN}${label}${RESET} ${DIM}(${target})${RESET}`;
}

function markdownLink(
  text: string,
  start: number,
): { label: string; target: string; end: number } | null {
  let depth = 1;
  let cursor = start + 1;
  for (; cursor < text.length; cursor++) {
    if (text[cursor] === "\\") {
      cursor++;
      continue;
    }
    if (text[cursor] === "[") depth++;
    if (text[cursor] === "]" && --depth === 0) break;
  }
  if (depth !== 0 || text[cursor + 1] !== "(") return null;
  const targetStart = cursor + 2;
  if (text[targetStart] === "<") {
    const destination = /^<([^<>]+)>\)/.exec(text.slice(targetStart));
    if (destination)
      return {
        label: text.slice(start + 1, cursor),
        target: destination[1]!,
        end: targetStart + destination[0].length,
      };
  }
  let parens = 1;
  for (cursor = targetStart; cursor < text.length; cursor++) {
    if (text[cursor] === "\\") {
      cursor++;
      continue;
    }
    if (text[cursor] === "(") parens++;
    if (text[cursor] === ")" && --parens === 0) break;
  }
  if (parens !== 0 || cursor === targetStart) return null;
  return {
    label: text.slice(start + 1, targetStart - 2),
    target: text.slice(targetStart, cursor),
    end: cursor + 1,
  };
}

/** A small, deterministic inline subset for terminal readability; never uses bold or italic. */
function inline(text: string, connectedDirs?: readonly string[]): string {
  let result = "";
  for (let index = 0; index < text.length;) {
    if (
      text[index] === "\\" &&
      index + 1 < text.length &&
      /[\\*`\[\]()_|]/.test(text[index + 1]!)
    ) {
      result += text[index + 1];
      index += 2;
      continue;
    }
    if (text[index] === "`") {
      const end = text.indexOf("`", index + 1);
      if (end > index + 1) {
        result += `${CYAN}${text.slice(index + 1, end)}${RESET}`;
        index = end + 1;
        continue;
      }
    }
    if (text.startsWith("**", index)) {
      const end = text.indexOf("**", index + 2);
      if (
        end > index + 2 &&
        !/\s/.test(text[index + 2]!) &&
        !/\s/.test(text[end - 1]!)
      ) {
        result += `${YELLOW}${text.slice(index + 2, end)}${RESET}`;
        index = end + 2;
        continue;
      }
    }
    if (text[index] === "[") {
      const link = markdownLink(text, index);
      if (link) {
        result += displayLink(link.label, link.target, connectedDirs);
        index = link.end;
        continue;
      }
    }
    if (text[index] === "*" && text[index + 1] !== "*") {
      const end = text.indexOf("*", index + 1);
      if (
        end > index + 1 &&
        !/\s/.test(text[index + 1]!) &&
        !/\s/.test(text[end - 1]!)
      ) {
        result += `${YELLOW}${text.slice(index + 1, end)}${RESET}`;
        index = end + 1;
        continue;
      }
    }
    result += text[index];
    index++;
  }
  return result;
}

export interface MarkdownState {
  fenced: boolean;
  fenceIndent?: string;
  connectedDirs?: readonly string[];
}

type Alignment = "left" | "center" | "right";

/** Split Markdown cells only at pipes outside code spans and escape sequences. */
function tableCells(line: string): string[] | null {
  const text = line.trim();
  if (!text.includes("|")) return null;
  const cells: string[] = [];
  let cell = "";
  let ticks = 0;
  let separators = 0;
  for (let index = 0; index < text.length;) {
    const char = text[index]!;
    if (char === "\\" && index + 1 < text.length) {
      cell += text.slice(index, index + 2);
      index += 2;
    } else if (char === "`") {
      let end = index + 1;
      while (text[end] === "`") end++;
      const count = end - index;
      if (!ticks) ticks = count;
      else if (ticks === count) ticks = 0;
      cell += text.slice(index, end);
      index = end;
    } else if (char === "|" && !ticks) {
      cells.push(cell.trim());
      cell = "";
      separators++;
      index++;
    } else {
      cell += char;
      index++;
    }
  }
  cells.push(cell.trim());
  if (!separators) return null;
  if (text.startsWith("|")) cells.shift();
  if (text.endsWith("|") && !text.endsWith("\\|")) cells.pop();
  return cells.length >= 2 ? cells : null;
}

function tableAlignment(line: string, count: number): Alignment[] | null {
  const cells = tableCells(line);
  if (
    cells?.length !== count ||
    !cells.every((cell) => /^:?-{3,}:?$/.test(cell))
  )
    return null;
  return cells.map((cell) =>
    cell.startsWith(":") && cell.endsWith(":")
      ? "center"
      : cell.endsWith(":")
        ? "right"
        : "left",
  );
}

function padded(text: string, width: number, alignment: Alignment): string {
  const padding = " ".repeat(Math.max(0, width - visibleWidth(text)));
  if (alignment === "right") return padding + text;
  if (alignment === "center") {
    const left = Math.floor(padding.length / 2);
    return `${" ".repeat(left)}${text}${padding.slice(left)}`;
  }
  return text + padding;
}

function renderTable(
  header: string[],
  rows: string[][],
  alignment: Alignment[],
  indent: string,
  width: number,
  connectedDirs?: readonly string[],
): string[] {
  const formatCell = (cell: string) => inline(cell, connectedDirs);
  const columns = header.length;
  const overhead = visibleWidth(indent) + 3 * columns + 1;
  const natural = header.map((name, column) =>
    Math.max(
      visibleWidth(formatCell(name)),
      ...rows.map((row) => visibleWidth(formatCell(row[column] ?? ""))),
    ),
  );
  const minimum = header.map((name) =>
    Math.max(3, Math.min(8, visibleWidth(formatCell(name)))),
  );
  let available = width - overhead;

  if (
    width < 48 ||
    available < minimum.reduce((sum, value) => sum + value, 0)
  ) {
    const result: string[] = [];
    const labelWidth = Math.max(
      1,
      Math.min(18, Math.floor((width - visibleWidth(indent) - 4) / 2)),
    );
    for (const [rowIndex, row] of rows.entries()) {
      if (rowIndex)
        result.push(
          `${indent}${DIM}${"─".repeat(Math.max(1, Math.min(12, width - visibleWidth(indent))))}${RESET}`,
        );
      for (const [column, name] of header.entries()) {
        const label = truncateToWidth(formatCell(name), labelWidth);
        const prefix = `${indent}${CYAN}${label}${RESET}: `;
        const contentWidth = Math.max(1, width - visibleWidth(prefix));
        const parts = wrapTextWithAnsi(
          formatCell(row[column] ?? ""),
          contentWidth,
        );
        result.push(`${prefix}${parts[0]}`);
        for (const part of parts.slice(1))
          result.push(`${" ".repeat(visibleWidth(prefix))}${part}`);
      }
    }
    return result.length
      ? result
      : header.map((name) => `${indent}${CYAN}${name}${RESET}`);
  }

  const preferred = Math.max(
    8,
    Math.min(24, Math.floor((available / columns) * 0.75)),
  );
  const suggested = minimum.map((size, index) =>
    Math.max(size, Math.min(natural[index]!, preferred)),
  );
  const widths =
    suggested.reduce((sum, value) => sum + value, 0) <= available
      ? suggested
      : [...minimum];
  available -= widths.reduce((sum, value) => sum + value, 0);
  while (available > 0) {
    const candidates = widths
      .map((value, index) => ({
        index,
        demand: (natural[index]! - value) / (value + 1),
      }))
      .filter(({ demand }) => demand > 0);
    if (!candidates.length) break;
    const next = candidates.reduce((best, candidate) =>
      candidate.demand > best.demand ? candidate : best,
    );
    widths[next.index]!++;
    available--;
  }

  const border = (left: string, middle: string, right: string) =>
    `${indent}${DIM}${left}${widths.map((size) => "─".repeat(size + 2)).join(middle)}${right}${RESET}`;
  const renderRow = (cells: string[], heading = false): string[] => {
    const wrapped = cells.map((cell, index) =>
      wrapTextWithAnsi(formatCell(cell), widths[index]!),
    );
    const height = Math.max(...wrapped.map((parts) => parts.length));
    return Array.from(
      { length: height },
      (_, line) =>
        `${indent}${DIM}│${RESET}` +
        wrapped
          .map((parts, column) => {
            const value = padded(
              parts[line] ?? "",
              widths[column]!,
              heading ? "left" : alignment[column]!,
            );
            return ` ${heading ? `${CYAN}${value}${RESET}` : value} ${DIM}│${RESET}`;
          })
          .join(""),
    );
  };
  return [
    border("┌", "┬", "┐"),
    ...renderRow(header, true),
    border("├", "┼", "┤"),
    ...rows.flatMap((row, index) => [
      ...(index ? [border("├", "┼", "┤")] : []),
      ...renderRow(row),
    ]),
    border("└", "┴", "┘"),
  ];
}

export function renderMarkdownLine(raw: string, state: MarkdownState): string {
  const line = safeText(raw);
  const fence = /^(\s*)```([^`]*)$/.exec(line);
  if (fence) {
    state.fenced = !state.fenced;
    if (state.fenced) state.fenceIndent = fence[1];
    const indent = state.fenceIndent ?? fence[1];
    if (!state.fenced) state.fenceIndent = undefined;
    return state.fenced
      ? `${indent}${DIM}│ ${fence[2]?.trim() || "code"}${RESET}`
      : `${indent}${DIM}└─${RESET}`;
  }
  if (state.fenced) {
    const indent = state.fenceIndent ?? "";
    const code = line.startsWith(indent) ? line.slice(indent.length) : line;
    return `${indent}${DIM}│${RESET} ${CYAN}${code}${RESET}`;
  }
  const heading = /^(\s{0,3})#{1,6}\s+(.+)$/.exec(line);
  if (heading)
    return `${heading[1]}${MAGENTA}${inline(heading[2]!, state.connectedDirs)}${RESET}`;
  const quote = /^(\s*)>\s?(.+)$/.exec(line);
  if (quote)
    return `${quote[1]}${DIM}│${RESET} ${inline(quote[2]!, state.connectedDirs)}`;
  const list = /^(\s*)(\d+\.|[-*])\s+(.+)$/.exec(line);
  if (list)
    return `${list[1]}${YELLOW}${list[2] === "-" || list[2] === "*" ? "•" : list[2]}${RESET} ${inline(list[3]!, state.connectedDirs)}`;
  if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) return `${DIM}────────${RESET}`;
  return inline(line, state.connectedDirs);
}

/** Render block constructs with the display width so tables reflow on resize. */
export function renderMarkdownLines(
  rawLines: readonly string[],
  state: MarkdownState,
  width: number,
): string[] {
  const lines = rawLines.map(safeText);
  const rendered: string[] = [];
  for (let index = 0; index < lines.length;) {
    const header = !state.fenced ? tableCells(lines[index]!) : null;
    const alignment =
      header && index + 1 < lines.length
        ? tableAlignment(lines[index + 1]!, header.length)
        : null;
    if (header && alignment) {
      const indent = /^(\s*)/.exec(lines[index]!)![1]!;
      const rows: string[][] = [];
      let end = index + 2;
      while (end < lines.length) {
        const cells = tableCells(lines[end]!);
        if (
          !cells ||
          cells.length > header.length ||
          tableAlignment(lines[end]!, header.length)
        )
          break;
        rows.push(
          Array.from(
            { length: header.length },
            (_, column) => cells[column] ?? "",
          ),
        );
        end++;
      }
      rendered.push(
        ...renderTable(
          header,
          rows,
          alignment,
          indent,
          width,
          state.connectedDirs,
        ),
      );
      index = end;
    } else {
      rendered.push(renderMarkdownLine(lines[index]!, state));
      index++;
    }
  }
  return rendered;
}

export function renderMarkdownText(
  text: string,
  width = 100,
  connectedDirs?: readonly string[],
): string {
  return renderMarkdownLines(
    text.split("\n"),
    { fenced: false, connectedDirs },
    width,
  ).join("\n");
}
