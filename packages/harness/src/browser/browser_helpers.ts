import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentTool, ToolContext, ToolResult } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import type { HarnessExtension } from "../extensions/host.ts";
import { resolveSafePath } from "../tools/files/fs_utils.ts";
import type { BrowserFileReader } from "./local_files.ts";

export const presetIds = [
  "document-outline",
  "visible-table",
  "performance-observer",
  "visual-style",
] as const;
export type PresetId = (typeof presetIds)[number];

export const consoleLevels = [
  "all",
  "error",
  "warning",
  "info",
  "debug",
] as const;
export type ConsoleLevel = (typeof consoleLevels)[number];

export const scrollDirections = ["up", "down", "left", "right"] as const;
export type ScrollDirection = (typeof scrollDirections)[number];

export const waitStates = [
  "visible",
  "hidden",
  "attached",
  "detached",
] as const;
export type WaitState = (typeof waitStates)[number];

export const historyActions = ["back", "forward", "reload"] as const;
export type HistoryAction = (typeof historyActions)[number];

export const waitUntilValues = [
  "domcontentloaded",
  "load",
  "networkidle",
  "commit",
] as const;
export type WaitUntil = (typeof waitUntilValues)[number];

export const readMethods = new Set(["GET", "HEAD", "OPTIONS"]);
export const writeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);
export const browserLimits = toolDefaults.browser;
export const maxUrlChars = browserLimits.maxUrlChars;
export const maxOutputChars = browserLimits.maxOutputChars;
export const checkRoles = [
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "tab",
] as const;

export const visualTargetId = "^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,47}$";
export const presetDimension = {
  type: "integer",
  minimum: browserLimits.minPresetDimension,
  maximum: browserLimits.maxPresetDimension,
};

export type BrowserCheck =
  | { action: "visible"; selector: string }
  | { action: "text"; selector: string; text: string }
  | { action: "click"; role: (typeof checkRoles)[number]; name: string };

export type BrowserCheckArgs = {
  url: string;
  steps: {
    action: BrowserCheck["action"];
    selector?: string;
    text?: string;
    role?: (typeof checkRoles)[number];
    name?: string;
  }[];
  screenshot?: "on_failure" | "always" | "never";
};

export type Viewport = { width: number; height: number };

export type PresetArgs = {
  index?: number;
  maxRows?: number;
  viewport?: Viewport;
  targets?: {
    id: string;
    selector: string;
    region?: boolean;
    geometry?: boolean;
  }[];
};

export type BrowserDriverAction =
  | {
      kind: "navigate";
      url: string;
      waitUntil?: WaitUntil;
      timeoutMs?: number;
      readLocalFile?: BrowserFileReader;
    }
  | { kind: "read"; maxChars: number; depth?: number; boxes?: boolean }
  | { kind: "screenshot"; origin?: string }
  | { kind: "click"; ref: string }
  | { kind: "check"; check: BrowserCheck; origin: string }
  | { kind: "click_at"; x: number; y: number }
  | { kind: "type"; ref: string; text: string }
  | { kind: "press"; key: string }
  | { kind: "hover"; ref: string }
  | { kind: "select"; ref: string; values: string[] }
  | { kind: "drag"; sourceRef: string; targetRef: string }
  | {
      kind: "scroll";
      direction?: ScrollDirection;
      amount?: number;
      ref?: string;
    }
  | { kind: "upload"; ref: string; paths: string[] }
  | { kind: "resize"; width: number; height: number }
  | {
      kind: "wait";
      text?: string;
      textGone?: string;
      selector?: string;
      state?: WaitState;
      timeMs?: number;
      timeoutMs: number;
    }
  | {
      kind: "handle_dialog";
      accept?: boolean;
      promptText?: string;
      clearHistory?: boolean;
    }
  | { kind: "navigate_history"; action: HistoryAction }
  | { kind: "console"; level: ConsoleLevel; limit: number; clear: boolean }
  | { kind: "preset"; script: string; args: PresetArgs }
  | { kind: "run_code"; code: string; timeoutMs: number }
  | { kind: "tabs"; id?: number }
  | { kind: "downloads" }
  | { kind: "capture_start"; performanceScript: string }
  | { kind: "capture_read"; stop: boolean };

export interface BrowserDriverSession {
  close(): Promise<void> | void;
  /** Screenshots report the full CSS viewport. Coordinate clicks revalidate it and the document. */
  run(
    action: BrowserDriverAction,
    signal?: AbortSignal,
  ): Promise<unknown> | unknown;
}

export interface BrowserDriver {
  supportsRunCode?: boolean;
  supportsAriaSnapshot?: boolean;
  supportsExtendedInteractions?: boolean;
  supportsChecks?: boolean;
  supportsVisualStylePreset?: boolean;
  supportsOptionalNetworkAllowlists?: boolean;
  supportsNativeBrowsing?: boolean;
  supportsLocalFiles?: boolean;
  checkDriver(options: {
    executablePath: string;
    enforceNetworkAllowlists?: boolean;
  }): Promise<unknown> | unknown;
  createDriver(options: {
    executablePath: string;
    tempDir: string;
    allowRequest(url: string | URL, method: string): boolean;
    localOrigins?: readonly string[];
    enforceNetworkAllowlists?: boolean;
    allowScripts?: boolean;
    ignoreHTTPSErrors?: boolean;
    signal?: AbortSignal;
  }): Promise<BrowserDriverSession> | BrowserDriverSession;
}

export interface BrowserSessionOptions {
  getSessionId(): string;
  imagesEnabled(): boolean;
  actionsAllowed(): boolean;
}

export interface BrowserExtensionOptions extends BrowserSessionOptions {
  installDir: string;
  defaultEnabled?: boolean;
  origins?: readonly string[];
  enforceNetworkAllowlists?: boolean;
  allowScripts?: boolean;
  ignoreHTTPSErrors?: boolean;
  loadDriver?(installDir: string): Promise<BrowserDriver> | BrowserDriver;
}

export interface BrowserSession {
  extension: HarnessExtension;
  close(): Promise<void>;
}

export interface BrowserInstallation {
  enforceNetworkAllowlists: boolean;
  origins: ReadonlySet<string>;
  prepare(): Promise<{ driver: BrowserDriver; executablePath: string }>;
  readonly supportsRunCode: boolean;
  readonly supportsAriaSnapshot: boolean;
  readonly supportsExtendedInteractions: boolean;
  readonly supportsChecks: boolean;
  readonly supportsVisualStyle: boolean;
  readonly supportsNativeBrowsing: boolean;
  readonly supportsLocalFiles: boolean;
}

export type Observation = { id: string } & (
  { refs: ReadonlySet<string> } | { viewport: Viewport }
);

export type OwnedBrowser = {
  id: string;
  controller: AbortController;
  driver: Promise<BrowserDriverSession>;
  observation?: Observation;
};

export type Element = { ref: string; label: string; role: string };

export class BrowserError extends Error {}

export function validUrlString(input: string): boolean {
  return (
    input.length <= maxUrlChars &&
    input.trim() === input &&
    !/[\x00-\x1f\x7f\\]/.test(input)
  );
}

export function parseHttpUrl(input: string): URL {
  if (!validUrlString(input) || !/^https?:\/\/[^/?#]/i.test(input)) {
    throw new BrowserError(
      "INVALID_URL: Provide an absolute HTTP(S) URL without embedded credentials.",
    );
  }
  const url = URL.parse(input);
  if (!url?.hostname || url.username || url.password) {
    throw new BrowserError(
      "INVALID_URL: Provide an absolute HTTP(S) URL without embedded credentials.",
    );
  }
  return url;
}

export function localNavigationTarget(input: string, ctx: ToolContext): URL {
  let target: URL;
  let filePath: string;
  try {
    if (!validUrlString(input) || !/^file:\/\/(?:localhost)?\//i.test(input))
      throw new Error();
    target = new URL(input);
    filePath = fileURLToPath(target);
    if (filePath.includes("\0")) throw new Error();
  } catch {
    throw new BrowserError("INVALID_URL: Provide an absolute local file URL.");
  }
  try {
    resolveSafePath(ctx, filePath);
  } catch {
    throw new BrowserError(
      "FILE_NOT_AUTHORIZED: Use a file in a connected directory or the session temporary directory.",
    );
  }
  return target;
}

export function resolveUploadPaths(
  paths: readonly string[],
  ctx: ToolContext,
): string[] {
  if (!paths.length || paths.length > browserLimits.maxUploadFiles) {
    throw new BrowserError(
      `INVALID_ARGUMENTS: Supply between 1 and ${browserLimits.maxUploadFiles} local file paths.`,
    );
  }
  return paths.map((input) => {
    if (
      typeof input !== "string" ||
      !input.trim() ||
      input.includes("\0") ||
      /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(input)
    ) {
      throw new BrowserError(
        "INVALID_ARGUMENTS: Supply valid local file paths.",
      );
    }
    try {
      return resolveSafePath(ctx, input).canonicalPath;
    } catch {
      throw new BrowserError(
        "FILE_NOT_AUTHORIZED: Upload files must reside inside a connected directory or the session temporary directory.",
      );
    }
  });
}

export function configuredOrigins(
  inputs: readonly string[],
): ReadonlySet<string> {
  return new Set(
    inputs.map((input) => {
      const url = parseHttpUrl(input);
      if (!/^https?:\/\/[^/?#\s@*]+\/?$/i.test(input)) {
        throw new Error(
          "Invalid browser origin. Provide a scheme, host, and optional port.",
        );
      }
      return url.origin;
    }),
  );
}

export async function importDriver(installDir: string): Promise<BrowserDriver> {
  return import(pathToFileURL(path.join(installDir, "index.mjs")).href);
}

export function errorResult(content: string): ToolResult {
  return { content, isError: true };
}

export function jsonResult(value: unknown, truncated = false): ToolResult {
  const content = JSON.stringify(value) ?? "null";
  if (content.length <= maxOutputChars) return { content, truncated };
  let end = Math.min(content.length, Math.max(0, maxOutputChars - 64));
  let serialized = JSON.stringify({
    truncated: true,
    preview: content.slice(0, end),
  });
  while (serialized.length > maxOutputChars && end > 0) {
    const excess = serialized.length - maxOutputChars;
    end = Math.max(0, end - Math.max(Math.ceil(excess / 2), 64));
    serialized = JSON.stringify({
      truncated: true,
      preview: content.slice(0, end),
    });
  }
  return {
    content: serialized,
    truncated: true,
  };
}

export function pageText(text: string, maxChars: number): string {
  return text
    .slice(0, maxChars)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uD800-\uDFFF]/gu, "\uFFFD");
}

const ARIA_REF_PATTERN = /\[ref=([a-zA-Z0-9_-]+)\]/g;

export function extractAriaRefs(snapshot: string): Set<string> {
  const refs = new Set<string>();
  for (const match of snapshot.matchAll(ARIA_REF_PATTERN)) {
    const id = match[1];
    if (id && id.length <= browserLimits.maxRefChars) {
      refs.add(id);
    }
  }
  return refs;
}

export type ParsedPageRead =
  | {
      mode: "aria";
      url?: string;
      title: string;
      snapshot: string;
      refs: Set<string>;
      dialogs?: unknown[];
      truncated: boolean;
    }
  | {
      mode: "legacy";
      title: string;
      text: string;
      elements: Element[];
      refs: Set<string>;
      truncated: boolean;
    };

export function readPage(raw: unknown, maxChars: number): ParsedPageRead {
  const result = raw as {
    url?: unknown;
    snapshot?: unknown;
    dialogs?: unknown;
    truncated?: unknown;
    text?: unknown;
    title?: unknown;
    elements?: unknown;
  } | null;

  // Full Accessibility Tree (ARIA Snapshot) returned by modern Playwright drivers.
  if (
    typeof result?.snapshot === "string" &&
    typeof result.title === "string"
  ) {
    const truncated =
      result.snapshot.length > maxChars ||
      result.title.length > browserLimits.maxPageTitleChars ||
      result.truncated === true;
    const boundedSnapshot = pageText(result.snapshot, maxChars);
    const refs = extractAriaRefs(boundedSnapshot);
    return {
      mode: "aria",
      ...(typeof result.url === "string"
        ? { url: pageText(result.url, maxUrlChars) }
        : {}),
      title: pageText(result.title, browserLimits.maxPageTitleChars),
      snapshot: boundedSnapshot,
      refs,
      ...(Array.isArray(result.dialogs) && result.dialogs.length > 0
        ? { dialogs: result.dialogs }
        : {}),
      truncated,
    };
  }

  // Legacy text + elements fallback for older drivers/fixtures.
  if (
    typeof result?.text !== "string" ||
    typeof result.title !== "string" ||
    !Array.isArray(result.elements)
  ) {
    throw new BrowserError(
      "BROWSER_DRIVER_ERROR: The driver returned an invalid page read.",
    );
  }
  const refs = new Set<string>();
  const elements: Element[] = [];
  let truncated =
    result.text.length > maxChars ||
    result.title.length > browserLimits.maxPageTitleChars ||
    result.elements.length > browserLimits.maxElements;
  for (const entry of result.elements.slice(
    0,
    browserLimits.maxElements,
  ) as unknown[]) {
    const element = entry as Partial<Record<keyof Element, unknown>> | null;
    if (
      typeof element?.ref !== "string" ||
      !element.ref ||
      element.ref.length > browserLimits.maxRefChars ||
      /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(element.ref) ||
      refs.has(element.ref) ||
      typeof element.label !== "string" ||
      typeof element.role !== "string"
    ) {
      throw new BrowserError(
        "BROWSER_DRIVER_ERROR: The driver returned an invalid or duplicate element reference.",
      );
    }
    refs.add(element.ref);
    truncated ||=
      element.label.length > browserLimits.maxLabelChars ||
      element.role.length > browserLimits.maxRoleChars;
    elements.push({
      ref: element.ref,
      label: pageText(element.label, browserLimits.maxLabelChars),
      role: pageText(element.role, browserLimits.maxRoleChars),
    });
  }
  return {
    mode: "legacy",
    text: pageText(result.text, maxChars),
    title: pageText(result.title, browserLimits.maxPageTitleChars),
    elements,
    refs,
    truncated,
  };
}

export function screenshot(raw: unknown): Viewport & { bytes: Uint8Array } {
  const result = raw as (Viewport & { bytes?: unknown }) | null;
  if (
    !(result?.bytes instanceof Uint8Array) ||
    !Number.isInteger(result.width) ||
    !Number.isInteger(result.height) ||
    result.width < 1 ||
    result.height < 1 ||
    result.width > browserLimits.maxViewportDimension ||
    result.height > browserLimits.maxViewportDimension
  ) {
    throw new BrowserError(
      "BROWSER_DRIVER_ERROR: The driver returned an invalid screenshot or viewport.",
    );
  }
  return { bytes: result.bytes, width: result.width, height: result.height };
}

export function parseBrowserCheck(
  step: BrowserCheckArgs["steps"][number],
): BrowserCheck {
  const { action, selector, text, role, name } = step;
  if (action === "click") {
    if (role && name?.trim() && selector === undefined && text === undefined)
      return { action, role, name };
    throw new BrowserError("A click step requires role and name.");
  }
  if (
    !selector?.trim() ||
    selector.includes(">>") ||
    role !== undefined ||
    name !== undefined
  )
    throw new BrowserError("A visible or text step requires a CSS selector.");
  if (action === "visible" && text === undefined) return { action, selector };
  if (action === "text" && text?.trim()) return { action, selector, text };
  throw new BrowserError("Only a text step takes a non-empty text value.");
}

export function browserTool<Args>(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: readonly string[],
  execute: AgentTool<Args>["execute"],
): AgentTool<Args> {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
    maxOutputChars,
    execute,
  };
}

const DIRECT_ERROR_MESSAGES: Record<string, string> = {
  STALE_TARGET: "STALE_TARGET: Take a fresh page observation before acting.",
  CHECK_ORIGIN_CHANGED:
    "CHECK_ORIGIN_CHANGED: The page left the preview origin.",
  TAB_NOT_FOUND: "TAB_NOT_FOUND: List the current browser tabs.",
  METHOD_DISABLED: "METHOD_DISABLED: Playwright code execution is disabled.",
  WAIT_TIMEOUT:
    "WAIT_TIMEOUT: The wait condition was not met within timeout_ms.",
  BROWSER_TRANSPORT_FAILED:
    "BROWSER_TRANSPORT_FAILED: The browser could not complete the upstream HTTP request.",
  URL_NOT_AUTHORIZED:
    "URL_NOT_AUTHORIZED: The browser destination is outside the permitted network scope.",
  LOCAL_ORIGIN_REQUIRED:
    "URL_NOT_AUTHORIZED: The browser destination is outside the permitted network scope.",
  ADDRESS_BLOCKED:
    "URL_NOT_AUTHORIZED: The browser destination is outside the permitted network scope.",
};

const PASSTHROUGH_ERROR_CODES = new Set([
  "INVALID_CODE",
  "CODE_EXECUTION_ERROR",
  "BROWSER_ACTION_FAILED",
  "WAIT_TIMEOUT",
]);

const SESSION_CLOSING_CODES = new Set([
  "TIMEOUT",
  "ABORTED",
  "BROWSER_CLOSED",
  "BROWSER_START_FAILED",
  "BROWSER_CLOSE_FAILED",
  "EFFECT_UNKNOWN",
]);

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

export async function closeBrowserSafely(
  closeOwner: () => Promise<void>,
): Promise<boolean> {
  try {
    await closeOwner();
    return true;
  } catch {
    return false;
  }
}

/**
 * Report why a browser session closed. A dispatched page mutation makes the
 * outcome unknown whatever closed the session, and a failed cleanup is added
 * to the cause instead of replacing it.
 */
export function browserSessionClosedResult(
  code: string,
  message: string,
  options: { mutated?: boolean; cleaned: boolean },
): ToolResult {
  const primary = options.mutated
    ? `EFFECT_UNKNOWN${code === "EFFECT_UNKNOWN" ? "" : ` (${code})`}: The browser operation may have changed the page before the session closed. Inspect the current state before retrying.`
    : `${code}: ${message}`;
  return errorResult(
    options.cleaned
      ? primary
      : `${primary} Additionally, browser session cleanup failed (BROWSER_CLOSE_FAILED).`,
  );
}

const SESSION_CLOSED_MESSAGES: Record<string, string> = {
  BROWSER_START_FAILED:
    "Camoucat could not start. Check the pinned installation and Firefox system libraries.",
  BROWSER_CLOSE_FAILED: "The browser driver reported a cleanup failure.",
};

export async function mapBrowserDriverError(
  error: unknown,
  closeOwner: () => Promise<void>,
  didDispatchMutation?: () => boolean,
): Promise<ToolResult> {
  if (error instanceof BrowserError) return errorResult(error.message);
  const code =
    error instanceof Error ? error.message.split(":", 1)[0] : undefined;
  if (code && PASSTHROUGH_ERROR_CODES.has(code) && error instanceof Error) {
    return errorResult(pageText(error.message, browserLimits.maxErrorChars));
  }
  if (code && code in DIRECT_ERROR_MESSAGES) {
    return errorResult(DIRECT_ERROR_MESSAGES[code]!);
  }
  if (code && SESSION_CLOSING_CODES.has(code)) {
    const cleaned = await closeBrowserSafely(closeOwner);
    return browserSessionClosedResult(
      code,
      SESSION_CLOSED_MESSAGES[code] ??
        "The browser session closed. Navigate again to continue.",
      {
        mutated: code === "EFFECT_UNKNOWN" || didDispatchMutation?.(),
        // The driver already reports its own failed cleanup as the cause.
        cleaned: cleaned || code === "BROWSER_CLOSE_FAILED",
      },
    );
  }
  const safeCode = code && SAFE_ERROR_CODE.test(code) ? ` (${code})` : "";
  return errorResult(
    `BROWSER_DRIVER_ERROR${safeCode}: The browser operation failed. Check the browser installation or observe the page again.`,
  );
}
