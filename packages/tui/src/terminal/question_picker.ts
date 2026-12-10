import type { UserInputQuestion } from "@axiom/core";
import {
  CURSOR_MARKER,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { TerminalTheme } from "./live_output.ts";

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;
const safe = (text: string) =>
  stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
const fit = (text: string, width: number) => truncateToWidth(text, width, "…");

type PickerState = {
  theme: TerminalTheme;
  question: UserInputQuestion;
  index: number;
  total: number;
  selected: number;
  details?: { scroll: number; pageSize: number };
  custom?: { render: (width: number) => string[]; error: string };
};

export function questionCustomLabel(
  question: UserInputQuestion,
): string | undefined {
  return (
    question.presentation?.customLabel ||
    (question.presentation?.actionButtons ? undefined : "Write your own answer")
  );
}

function preview(lines: string[], height: number, width: number): string[] {
  const shown = lines.slice(0, height);
  if (shown.length && shown.length < lines.length)
    shown[shown.length - 1] = fit(`${shown.at(-1)}…`, width);
  return shown;
}

function renderChoices(
  width: number,
  height: number,
  { question, selected, theme }: PickerState,
): string[] {
  const customLabel = questionCustomLabel(question);
  const choices = customLabel
    ? [...question.options, { label: customLabel }]
    : question.options;
  const count = Math.min(choices.length, height);
  const start = Math.max(
    0,
    Math.min(selected - Math.floor(count / 2), choices.length - count),
  );
  const active = selected - start;
  const indent = width >= 6 ? 2 : 0;
  const contentWidth = width - indent;
  const visible = choices.slice(start, start + count).map((choice) => {
    const label = safe(choice.label);
    const recommended = "recommended" in choice && choice.recommended;
    const badge =
      recommended && visibleWidth(`${label}  ★ Recommended`) <= contentWidth
        ? "  ★ Recommended"
        : "";
    const title = recommended && !badge ? `★ ${label}` : label;
    return {
      title: wrapTextWithAnsi(title, contentWidth),
      details:
        "description" in choice
          ? wrapTextWithAnsi(safe(choice.description), contentWidth)
          : [],
      badge,
      actionId:
        question.presentation?.actionButtons && "id" in choice
          ? choice.id
          : undefined,
    };
  });

  // Reserve one line per visible choice before expanding labels and descriptions.
  const lineCounts = visible.map(() => 1);
  const priority = [
    ...(active >= 0 ? [active] : []),
    ...[...visible.keys()].filter((index) => index !== active),
  ];
  let remaining = height - count;
  for (const index of priority) {
    const { title, details } = visible[index]!;
    const extra = Math.min(remaining, title.length + details.length - 1);
    lineCounts[index]! += extra;
    remaining -= extra;
  }

  return visible.flatMap(({ title, details, badge, actionId }, index) => {
    const focused = index === active;
    const shown = lineCounts[index]!;
    const lines = [
      ...preview(title, shown, contentWidth),
      ...preview(details, Math.max(0, shown - title.length), contentWidth),
    ];
    return lines.map((text, line) => {
      const detail = line >= title.length;
      const prefix =
        focused && line === 0 && indent ? "❯ " : " ".repeat(indent);
      const recommendation =
        line === 0 && badge
          ? `\x1b[${focused ? "38;5;221" : "33"}m${badge}\x1b[39m`
          : "";
      const row = `${prefix}${text}${recommendation}`;
      if (!focused) {
        if (detail) return dim(row);
        if (actionId === "discard") return `\x1b[38;5;203m${row}\x1b[0m`;
        return actionId === "approve" ? theme.boldAccent(row) : row;
      }
      const padding = " ".repeat(Math.max(0, width - visibleWidth(row)));
      const foreground = detail
        ? "38;5;250"
        : actionId === "discard"
          ? "1;38;5;203"
          : `1;${theme.focusedAccentCode}`;
      return `\x1b[48;5;236;${foreground}m${row}${padding}\x1b[0m`;
    });
  });
}

function renderCustomAnswer(
  width: number,
  height: number,
  custom: NonNullable<PickerState["custom"]>,
  label: string,
  theme: TerminalTheme,
): string[] {
  const error = custom.error
    ? preview(
        wrapTextWithAnsi(custom.error, width),
        Math.min(2, height - 1),
        width,
      )
    : [];
  const showLabel = height - error.length >= 2;
  const available = height - error.length - Number(showLabel);
  const input = custom.render(width).slice(1, -1);
  const cursor = input.findIndex((line) => line.includes(CURSOR_MARKER));
  const start = Math.max(0, cursor - available + 1);
  return [
    ...(showLabel ? [theme.boldAccent(fit(safe(label), width))] : []),
    ...input
      .slice(start, start + available)
      .map((line) => `\x1b[48;5;236;38;5;255m${line}\x1b[0m`),
    ...error.map((line) => `\x1b[31m${line}\x1b[0m`),
  ];
}

function renderDetails(
  width: number,
  height: number,
  text: string,
  viewport: NonNullable<PickerState["details"]>,
): string[] {
  const lines = text
    .split(/\r\n?|\n/)
    .flatMap((line) =>
      line
        ? wrapTextWithAnsi(safe(line.replaceAll("\t", "    ")), width)
        : [""],
    );
  // Recompute the bounds when terminal width or height changes.
  viewport.pageSize = height;
  viewport.scroll = Math.min(
    viewport.scroll,
    Math.max(0, lines.length - height),
  );
  return lines.slice(viewport.scroll, viewport.scroll + height);
}

export function renderQuestionPicker(
  width: number,
  height: number,
  state: PickerState,
): string[] {
  const { question, index, total, selected, details, custom } = state;
  const panelWidth = Math.min(width, 96);
  const framed = panelWidth >= 28 && height >= 8;
  const showTitle = height >= 3;
  const showFooter = height >= 2;
  const contentWidth = panelWidth - (framed ? 4 : 0);
  const bodyHeight =
    height - Number(showTitle) - Number(showFooter) - Number(framed);
  const choiceCount =
    question.options.length + Number(Boolean(questionCustomLabel(question)));
  const preferredRows = custom
    ? 2 + Number(Boolean(custom.error))
    : choiceCount + 1;
  const minimumRows = custom?.error ? 2 : 1;
  const promptHeight = Math.max(
    0,
    Math.min(bodyHeight - minimumRows, Math.max(1, bodyHeight - preferredRows)),
  );
  const prompt = preview(
    wrapTextWithAnsi(safe(question.question), contentWidth),
    promptHeight,
    contentWidth,
  );
  const gap = framed && bodyHeight - prompt.length > preferredRows ? [""] : [];
  const available = bodyHeight - prompt.length - gap.length;
  const body =
    details && question.presentation?.details
      ? renderDetails(
          contentWidth,
          bodyHeight,
          question.presentation.details,
          details,
        )
      : [
          ...prompt.map((line) => `\x1b[1m${line}\x1b[0m`),
          ...gap,
          ...(custom
            ? renderCustomAnswer(
                contentWidth,
                available,
                custom,
                question.presentation?.customLabel || "Custom answer",
                state.theme,
              )
            : renderChoices(contentWidth, available, state)),
        ];

  const progress =
    total > 1 && contentWidth >= 8
      ? ` ${index + 1}/${total}${framed ? " ─" : ""}`
      : "";
  const label = fit(
    safe(question.header),
    contentWidth - visibleWidth(progress) - Number(framed),
  );
  const ruleWidth = contentWidth - visibleWidth(label + progress);
  const heading = framed
    ? `${dim("╭─ ")}${state.theme.boldAccent(label)}${dim(` ${"─".repeat(ruleWidth - 1)}${progress}╮`)}`
    : `${state.theme.boldAccent(label)}${dim(`${" ".repeat(ruleWidth)}${progress}`)}`;

  const action =
    !custom && selected === question.options.length
      ? "Write"
      : index + 1 < total
        ? "Next"
        : custom
          ? "Submit"
          : question.presentation?.actionButtons
            ? "Select"
            : "Confirm";
  const cancel =
    question.presentation?.cancelLabel ||
    (question.presentation?.actionButtons ? "Pause" : "Cancel");
  const detailHint =
    question.presentation?.details && !custom ? "  d Details" : "";
  const hints = `${custom ? "" : "↑↓ Move  "}Enter ${action}  Esc ${safe(cancel)}${detailHint}`;
  const arrows = custom ? "" : "↑↓  ";
  const compact = `${arrows}Enter ${action}  Esc${detailHint}`;
  const minimal = `${arrows}↵  Esc${detailHint ? "  d" : ""}`;
  const hint = (
    details
      ? [
          "↑↓ / PgUp PgDn Scroll  d / Esc Back",
          "↑↓ Scroll  d / Esc Back",
          "↑↓  d Back",
        ]
      : [hints, compact, `${arrows}↵  Esc${detailHint}`, minimal]
  ).find((text) => visibleWidth(text) <= contentWidth);
  const footer = dim(fit(hint ?? (details ? "d Back" : minimal), contentWidth));
  if (showFooter) body.push(footer);

  return framed
    ? [
        heading,
        ...body.map(
          (line) =>
            `${dim("│ ")}${line}${" ".repeat(Math.max(0, contentWidth - visibleWidth(line)))}${dim(" │")}`,
        ),
        dim(`╰${"─".repeat(panelWidth - 2)}╯`),
      ]
    : [...(showTitle ? [heading] : []), ...body];
}
