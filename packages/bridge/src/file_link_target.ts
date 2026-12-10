import type { BridgeSessionFileKind } from "./protocol_types.ts";

/** Maximum 1-based line number accepted from a file link target. */
const MAX_LINE_NUMBER = 10_000_000;

/**
 * Matches trailing line/range/column suffixes on a file link path:
 * `:42`, `:42-50`, `:42:5`, `:42:5-50:12`, `:L42`, `:L42-L50`, and `%3A`-encoded variants.
 */
export const FILE_LINE_SUFFIX =
  /(?::|%3a)L?(\d+)(?:(?::|%3a)\d+)?(?:-L?(\d+)(?:(?::|%3a)\d+)?)?$/i;

/** Matches GitHub-style line anchors in URL fragments: `#L42`, `#L42-L50`, `#L42-50`, `#L42C5-L50C12`. */
const LINE_FRAGMENT = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;

export interface ParsedFileLineTarget {
  /** 1-based starting line when the link targets lines. */
  line?: number;
  /** 1-based inclusive ending line (always >= `line` when `line` is set). */
  endLine?: number;
  /** Non-line URL fragment such as a Markdown heading anchor (`#setup`). */
  fragment?: string;
}

const KIND_EXTENSIONS: ReadonlyArray<[BridgeSessionFileKind, string]> = [
  ["markdown", "md markdown"],
  ["image", "png jpg jpeg gif webp svg avif bmp ico"],
  ["html", "html htm xhtml"],
  ["pdf", "pdf"],
  ["media", "mp3 m4a wav flac ogg oga opus mp4 m4v mov webm ogv"],
  [
    "code",
    "ts tsx mts cts js jsx mjs cjs py pyi rb go rs java kt kts swift c h cpp cc cxx hpp hh cs php lua sh bash zsh fish ps1 sql css scss less vue svelte graphql gql diff patch dockerfile makefile mk",
  ],
  [
    "text",
    "txt text log csv tsv json jsonl json5 jsonc yaml yml toml ini cfg conf env xml rst tex",
  ],
];

export const SESSION_FILE_KINDS: ReadonlySet<string> = new Set<string>([
  ...KIND_EXTENSIONS.map(([kind]) => kind),
  "other",
]);

const KIND_BY_EXTENSION = new Map(
  KIND_EXTENSIONS.flatMap(([kind, names]) =>
    names.split(" ").map((name) => [name, kind] as const),
  ),
);

export const PREVIEWABLE_FILE_KINDS: ReadonlySet<BridgeSessionFileKind> =
  new Set<BridgeSessionFileKind>(["markdown", "code", "text", "image"]);

export function sessionFileKind(name: string): BridgeSessionFileKind {
  const base = name.split(/[/\\]/).at(-1) ?? name;
  const lower = base.toLowerCase();
  if (/^(?:dockerfile|containerfile|makefile|gnumakefile)$/.test(lower))
    return "code";
  const dot = lower.lastIndexOf(".");
  return (dot > 0 && KIND_BY_EXTENSION.get(lower.slice(dot + 1))) || "other";
}

/** Decode percent-encoded sequences while preserving literal `%` characters in filenames. */
export function decodeUriComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (match) => {
      try {
        return decodeURIComponent(match);
      } catch {
        return match;
      }
    });
  }
}

export function stripFileLineSuffix(target: string): string {
  return target.replace(FILE_LINE_SUFFIX, "");
}

function normalizeLineRange(
  rawStart: string | undefined,
  rawEnd: string | undefined,
): { line: number; endLine: number } | undefined {
  if (!rawStart) return undefined;
  const start = Number(rawStart);
  const end = rawEnd !== undefined ? Number(rawEnd) : start;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 1 ||
    end < 1 ||
    start > MAX_LINE_NUMBER ||
    end > MAX_LINE_NUMBER
  ) {
    return undefined;
  }
  return start <= end
    ? { line: start, endLine: end }
    : { line: end, endLine: start };
}

/**
 * Extract 1-based line ranges (`:42`, `:42-50`, `:42:5`, `:L42`, `#L42`, `#L42-L50`)
 * or a non-line anchor fragment (`#usage`) from a file link target.
 */
export function parseFileLineTarget(source: string): ParsedFileLineTarget {
  const trimmed = source.trim();
  const hash = trimmed.indexOf("#");
  const destination = (hash < 0 ? trimmed : trimmed.slice(0, hash)).replace(
    /\?download=1$/,
    "",
  );
  const rawFragment = hash < 0 ? "" : trimmed.slice(hash + 1);
  const decodedFragment = rawFragment
    ? decodeUriComponentSafe(rawFragment)
    : "";

  const suffixMatch = FILE_LINE_SUFFIX.exec(destination);
  let range = suffixMatch
    ? normalizeLineRange(suffixMatch[1], suffixMatch[2])
    : undefined;

  let fragment: string | undefined;
  if (decodedFragment) {
    const fragmentLineMatch = LINE_FRAGMENT.exec(decodedFragment);
    if (fragmentLineMatch) {
      range ??= normalizeLineRange(fragmentLineMatch[1], fragmentLineMatch[2]);
    } else {
      fragment = decodedFragment;
    }
  }

  return {
    ...(range ? { line: range.line, endLine: range.endLine } : {}),
    ...(fragment ? { fragment } : {}),
  };
}
