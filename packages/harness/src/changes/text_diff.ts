import { changeDefaults } from "@axiom/settings";

export interface TextChange {
  start: number;
  end: number;
  afterStart: number;
  afterEnd: number;
  before: string;
  after: string;
}

// Keep worst-case edit distance work bounded. Widely rewritten blocks can still be
// represented as a single replacement and replayed exactly.
const { maxCells, maxInlineTokens } = changeDefaults.diff;

function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function offsets(parts: readonly string[]): number[] {
  const result = [0];
  for (const part of parts) result.push(result.at(-1)! + part.length);
  return result;
}

type ReplacementRange = Omit<TextChange, "before" | "after">;

function replacementRanges(
  before: string[],
  after: string[],
): ReplacementRange[] {
  let head = 0;
  let left = before.length;
  let right = after.length;
  while (head < left && head < right && before[head] === after[head]) head++;
  while (left > head && right > head && before[left - 1] === after[right - 1]) {
    left--;
    right--;
  }
  const changes: ReplacementRange[] = [];
  function add(
    start: number,
    end: number,
    afterStart: number,
    afterEnd: number,
  ): void {
    if (start === end && afterStart === afterEnd) return;
    changes.push({ start, end, afterStart, afterEnd });
  }
  const width = right - head + 1;
  const height = left - head + 1;
  if (width === 1 || height === 1 || width * height > maxCells) {
    add(head, left, head, right);
    return changes;
  }
  const table = new Uint32Array(width * height);
  for (let row = height - 2; row >= 0; row--) {
    for (let column = width - 2; column >= 0; column--) {
      const index = row * width + column;
      table[index] =
        before[head + row] === after[head + column]
          ? 1 + table[index + width + 1]!
          : Math.max(table[index + width]!, table[index + 1]!);
    }
  }
  let a = head;
  let b = head;
  let start = a;
  let afterStart = b;
  while (a < left && b < right) {
    const index = (a - head) * width + b - head;
    if (before[a] === after[b]) {
      add(start, a, afterStart, b);
      start = ++a;
      afterStart = ++b;
    } else if (table[index + width]! >= table[index + 1]!) {
      a++;
    } else {
      b++;
    }
  }
  add(start, left, afterStart, right);
  return changes;
}

function replacements(before: string[], after: string[]): TextChange[] {
  const previous = offsets(before);
  const current = offsets(after);
  return replacementRanges(before, after).map(
    ({ start, end, afterStart, afterEnd }) => ({
      start: previous[start]!,
      end: previous[end]!,
      afterStart: current[afterStart]!,
      afterEnd: current[afterEnd]!,
      before: before.slice(start, end).join(""),
      after: after.slice(afterStart, afterEnd).join(""),
    }),
  );
}

function rangeLabel(start: number, end: number): string {
  const count = end - start;
  if (count === 0) return `${start},0`;
  return count === 1 ? `${start + 1}` : `${start + 1},${count}`;
}

function* prefixedLines(
  parts: string[],
  start: number,
  end: number,
  prefix: string,
): Generator<string> {
  for (let index = start; index < end; index++) {
    const line = parts[index]!;
    yield prefix + line.replace(/\r?\n$/, "");
    if (!line.endsWith("\n")) yield "\\ No newline at end of file";
  }
}

/** Unified diff hunks with three context lines on each side. */
export function* unifiedDiffLines(
  before: string,
  after: string,
): Generator<string> {
  const previous = lines(before);
  const current = lines(after);
  const ranges = replacementRanges(previous, current);
  const context = 3;
  for (let start = 0; start < ranges.length;) {
    const first = ranges[start]!;
    let end = start + 1;
    while (
      end < ranges.length &&
      ranges[end]!.start - ranges[end - 1]!.end <= 2 * context
    )
      end++;
    const last = ranges[end - 1]!;
    const leading = Math.min(context, first.start, first.afterStart);
    const trailing = Math.min(
      context,
      previous.length - last.end,
      current.length - last.afterEnd,
    );
    let cursor = first.start - leading;
    const oldEnd = last.end + trailing;
    yield `@@ -${rangeLabel(cursor, oldEnd)} +${rangeLabel(first.afterStart - leading, last.afterEnd + trailing)} @@`;
    for (let index = start; index < end; index++) {
      const edit = ranges[index]!;
      yield* prefixedLines(previous, cursor, edit.start, " ");
      yield* prefixedLines(previous, edit.start, edit.end, "-");
      yield* prefixedLines(current, edit.afterStart, edit.afterEnd, "+");
      cursor = edit.end;
    }
    yield* prefixedLines(previous, cursor, oldEnd, " ");
    start = end;
  }
}

export interface LineCounts {
  added: number;
  removed: number;
}

export function countChangedLines(
  before: string,
  after: string,
): LineCounts | undefined {
  if (before === after) return { added: 0, removed: 0 };
  const previous = lines(before);
  const current = lines(after);
  // Skip the count if the comparison could fall back to a coarse replacement.
  let start = 0;
  let end = previous.length;
  let nextEnd = current.length;
  while (start < end && start < nextEnd && previous[start] === current[start])
    start++;
  while (
    end > start &&
    nextEnd > start &&
    previous[end - 1] === current[nextEnd - 1]
  ) {
    end--;
    nextEnd--;
  }
  if (
    end > start &&
    nextEnd > start &&
    (end - start + 1) * (nextEnd - start + 1) > maxCells
  )
    return undefined;
  const counts = { added: 0, removed: 0 };
  for (const change of replacements(previous, current)) {
    counts.added += lines(change.after).length;
    counts.removed += lines(change.before).length;
  }
  return counts;
}

// Preserve identifiers and punctuation as anchors so independent changes on
// the same line can be attributed separately without knowing the file language.
function tokens(text: string): string[] | undefined {
  const result: string[] = [];
  for (const [token] of text.matchAll(
    /[\p{L}\p{M}\p{N}_$]+|[^\S\r\n]+|\r\n|./gsu,
  )) {
    if (result.length === maxInlineTokens) return undefined;
    result.push(token);
  }
  return result;
}

export function diffText(before: string, after: string): TextChange[] {
  if (before === after) return [];
  return replacements(lines(before), lines(after)).flatMap((block) => {
    if (!block.before || !block.after) return [block];
    const left = tokens(block.before);
    const right = tokens(block.after);
    if (!left || !right) return [block];
    return replacements(left, right).map((part) => ({
      ...part,
      start: block.start + part.start,
      end: block.start + part.end,
      afterStart: block.afterStart + part.afterStart,
      afterEnd: block.afterStart + part.afterEnd,
    }));
  });
}

export function applyTextChanges(
  base: string,
  changes: readonly TextChange[],
): string {
  let offset = 0;
  const pieces: string[] = [];
  for (const change of changes) {
    if (
      change.start < offset ||
      change.end < change.start ||
      base.slice(change.start, change.end) !== change.before
    ) {
      throw new Error("Logical changes overlap or do not match the baseline.");
    }
    pieces.push(base.slice(offset, change.start), change.after);
    offset = change.end;
  }
  pieces.push(base.slice(offset));
  return pieces.join("");
}
