import { diffText, type TextChange } from "./text_diff.ts";

export interface CreatedSpan {
  start: number;
  end: number;
  key: string;
}

export interface CreatedFileGroups {
  revision: string;
  spans: CreatedSpan[];
}

export function creationInsertion(
  text: string,
  start = 0,
  end = text.length,
): TextChange {
  return {
    start: 0,
    end: 0,
    afterStart: start,
    afterEnd: end,
    before: "",
    after: text.slice(start, end),
  };
}

/** Splice a later edit into the creation without assigning its neighbours to the new goal. */
export function updateCreatedSpans(
  before: string,
  after: string,
  previous: readonly CreatedSpan[],
  keyFor: (edit: TextChange) => string,
): { spans: CreatedSpan[]; links: Array<{ from?: string; to: string }> } {
  const spans: CreatedSpan[] = [];
  const links: Array<{ from?: string; to: string }> = [];
  let cursor = 0;
  let previousIndex = 0;
  let offset = 0;
  const append = (start: number, end: number, from?: string) => {
    if (start === end && after.length) return;
    const to = keyFor(creationInsertion(after, start, end));
    spans.push({ start, end, key: to });
    links.push({ from, to });
  };
  const preserve = (end: number) => {
    while (cursor < end) {
      while (previous[previousIndex] && previous[previousIndex]!.end <= cursor)
        previousIndex++;
      const old = previous[previousIndex]!;
      const next = Math.min(old.end, end);
      append(cursor + offset, next + offset, old.key);
      cursor = next;
    }
  };
  for (const edit of diffText(before, after)) {
    preserve(edit.start);
    if (edit.after) append(edit.afterStart, edit.afterEnd);
    cursor = edit.end;
    offset = edit.afterEnd - edit.end;
  }
  preserve(before.length);
  if (!spans.length) append(0, 0);
  return { spans, links };
}
