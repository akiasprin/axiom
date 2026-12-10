import type { PermissionMode, ToolResultSummary } from "@axiom/core";
import { generatedImageToolName } from "@axiom/harness";
import { terminalColors } from "@axiom/settings";
import { displayFilePath } from "./display_path.ts";

const { DIM, RED, RESET } = terminalColors;

export function parseToolDisplayArgs(json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json);
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    /* A malformed tool request can still have a result. */
  }
  return {};
}

// Terminal string controls include image protocols and unterminated payloads.
const terminalStrings =
  /(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[P_X^]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g;
const terminalEscapes = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g;
const colorSequence = /^\x1b\[[0-9;:]*m$/;

export function terminalText(text: string, preserveTabs = false): string {
  const safe = terminalOutput(text).replace(
    /\bdata:image\/[^\s"'<>()[\]]+/gi,
    "[image data]",
  );
  return preserveTabs ? safe : safe.replace(/\t/g, "    ");
}

/**
 * The last filter before text reaches the terminal. Model output, tool names and gateway errors
 * are untrusted: they could set the window title, write the clipboard (OSC 52), clear the screen,
 * or use a bare "\r" to overwrite what the user reads. Color sequences are kept only when the
 * caller added them (`keepColors`); everything else except newlines and tabs is removed.
 */
export function terminalOutput(text: string, keepColors = false): string {
  return (
    text
      .replace(terminalStrings, "")
      .replace(terminalEscapes, (sequence) =>
        keepColors && colorSequence.test(sequence) ? sequence : "",
      )
      .replace(/\r\n/g, "\n")
      // Remove the remaining controls, but not the ESC that starts a color sequence kept above.
      .replace(/\x1b\[[0-9;:]*m|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (part) =>
        keepColors && part.length > 1 ? part : "",
      )
  );
}

/** One line of untrusted text, such as a model-supplied tool name. */
export function terminalLabel(text: string, maxChars = 120): string {
  return preview(text, maxChars);
}

function preview(text: string, maxChars: number, keepEnd = false): string {
  const safe = terminalText(text).replace(/\s+/g, " ").trim();
  if (safe.length <= maxChars) return safe;
  return keepEnd
    ? `…${safe.slice(1 - maxChars).replace(/^[\udc00-\udfff]/, "")}`
    : `${safe.slice(0, maxChars - 1).replace(/[\ud800-\udbff]$/, "")}…`;
}

export function formatToolTarget(
  name: string,
  args: Record<string, unknown>,
  connectedDirs: readonly string[] = [process.cwd()],
): string {
  if (name === "semble_search") {
    const fields: string[] = [];
    if (typeof args.query === "string")
      fields.push(`query=${JSON.stringify(preview(args.query, 100))}`);
    if (typeof args.repo === "string")
      fields.push(
        `repo=${preview(displayFilePath(args.repo, connectedDirs), 120)}`,
      );
    if (typeof args.content === "string")
      fields.push(`content=${preview(args.content, 20)}`);
    for (const key of ["top_k", "max_snippet_lines"]) {
      const value = args[key];
      if (typeof value === "number" && Number.isInteger(value))
        fields.push(`${key}=${value}`);
    }
    return fields.join(" · ");
  }
  if (name === "web_fetch")
    return typeof args.url === "string" ? preview(args.url, 120) : "";
  if (
    (name === "skill_load" || name === "skill_read") &&
    typeof args.id === "string"
  ) {
    const target =
      name === "skill_read" && typeof args.path === "string"
        ? `${args.id} · ${args.path}`
        : args.id;
    return preview(target, 120);
  }
  if (name === "grep") {
    const fields: string[] = [];
    if (typeof args.pattern === "string") {
      fields.push(JSON.stringify(preview(args.pattern, 60)));
    } else if (Array.isArray(args.patterns)) {
      const patterns = args.patterns.filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.length > 0,
      );
      const [firstPattern] = patterns;
      if (firstPattern !== undefined) {
        const first = JSON.stringify(preview(firstPattern, 60));
        fields.push(
          patterns.length === 1
            ? first
            : `${first} (+${patterns.length - 1} more)`,
        );
      }
    }
    if (typeof args.path === "string" && args.path.trim()) {
      fields.push(preview(displayFilePath(args.path, connectedDirs), 120));
    } else if (Array.isArray(args.paths)) {
      const paths = args.paths.filter(
        (entry): entry is string => typeof entry === "string" && !!entry.trim(),
      );
      const [firstPath] = paths;
      if (firstPath) {
        const first = preview(
          displayFilePath(firstPath.trim(), connectedDirs),
          120,
        );
        fields.push(
          paths.length === 1 ? first : `${first} (+${paths.length - 1} more)`,
        );
      }
    }
    if (typeof args.glob === "string" && args.glob.trim())
      fields.push(`glob=${preview(args.glob, 40)}`);
    return fields.join(" · ");
  }
  if ((name === "read" || name === "edit") && Array.isArray(args.files)) {
    const paths = args.files
      .map((item) =>
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).path === "string"
          ? displayFilePath(
              (item as Record<string, unknown>).path as string,
              connectedDirs,
            )
          : "",
      )
      .filter(Boolean);
    if (paths.length === 0) return `${args.files.length} files`;
    const firstPath = paths[0]!;
    if (name === "read" && args.files.length === 1) {
      const request = args.files[0] as Record<string, unknown>;
      const fields = [preview(firstPath, 120, true)];
      for (const key of ["offset", "limit"]) {
        const value = request[key];
        if (typeof value === "number" && Number.isInteger(value))
          fields.push(`${key}=${value}`);
      }
      return fields.filter(Boolean).join(" · ");
    }
    const first = preview(firstPath, 80);
    return paths.length === 1 ? first : `${first} (+${paths.length - 1} more)`;
  }
  if (
    !["read", "list_dir", "edit"].includes(name) ||
    typeof args.path !== "string"
  )
    return "";
  const filePath = displayFilePath(args.path, connectedDirs);
  if (name === "edit") {
    const summary = [preview(filePath, 160)];
    if (Array.isArray(args.edits))
      summary.push(
        `${args.edits.length} edit${args.edits.length === 1 ? "" : "s"}`,
      );
    else if (
      typeof args.old_text === "string" &&
      typeof args.new_text === "string"
    )
      summary.push("1 edit");
    if (args.replace_all === true) summary.push("replace all");
    return summary.filter(Boolean).join(" · ");
  }
  const safe = preview(filePath, 500);
  return safe.length > 120 ? `…${safe.slice(-119)}` : safe;
}

export function formatToolStart(
  name: string,
  args: Record<string, unknown>,
  connectedDirs?: readonly string[],
  permission?: PermissionMode,
): string {
  if (name !== "exec_command") {
    const target = formatToolTarget(name, args, connectedDirs);
    return `╶> ${terminalLabel(name, 80)}${target ? ` ${target}` : ""}`;
  }
  const command =
    typeof args.command === "string" ? preview(args.command, 500) : "";
  const bypass = permission === "bypass-permissions";
  const approval =
    !bypass && args.sandbox_permissions === "require_escalated"
      ? " (awaiting host approval)"
      : "";
  const access = bypass
    ? " (bypass-permissions)"
    : args.workspace_access === "read_only"
      ? ` (session ${permission ?? "default"}; workspace read-only; $TMPDIR only${args.allow_stale_reads === true ? "; stale reads allowed" : ""})`
      : "";
  const purpose =
    access && typeof args.purpose === "string"
      ? ` ${preview(args.purpose, 160)}`
      : "";
  return `╶> exec_command${approval}${access}${purpose}${command ? `\n     ${command}` : ""}`;
}

export function formatToolEnd(
  name: string,
  target: string,
  summary?: ToolResultSummary,
): string {
  const prefix = `${DIM}  <╴ ${terminalLabel(name, 80)}${target ? ` ${target}` : ""}`;
  if (!summary) return `${prefix} [result saved]${RESET}\n`;
  const tag = summary.isError ? "err" : "ok";
  const elapsedMs = summary.elapsedMs;
  const duration =
    name === "exec_command" && !summary.isError && elapsedMs !== undefined
      ? elapsedMs < 1_000
        ? `, ${elapsedMs}ms`
        : `, ${(elapsedMs / 1_000).toFixed(1)}s`
      : "";
  const truncation = summary.truncated ? ", truncated" : "";
  const images = summary.imageCount
    ? `, ${summary.imageCount} image(s) ${summary.mimeTypes.join(", ")}, ${summary.imageBytes} bytes`
    : "";
  const status = `[${tag}, ${summary.textChars} chars${duration}${images}${truncation}]`;
  const badge = summary.isError ? `${RED}${status}${RESET}${DIM}` : status;
  const failure = summary.isError
    ? formatToolFailure(summary.errorPreview)
    : "";
  const detail =
    name === generatedImageToolName && !summary.isError && summary.outputPreview
      ? `${terminalOutput(summary.outputPreview).replace(/^(?=.)/gm, "  ")}\n`
      : "";
  return `${prefix} ${badge}${failure ? ` · ${failure}` : ""}${RESET}\n${detail}`;
}

export function formatToolFailure(errorPreview?: string): string {
  return errorPreview
    ? preview(errorPreview, 220).replace(
        /^\[exec_command(?: \(host\))? \| ([^\]]+)\](?: · )?/,
        "$1 · ",
      )
    : "";
}
