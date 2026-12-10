import { randomUUID } from "node:crypto";
import type {
  AgentTool,
  ContentPart,
  ToolContext,
  ToolResult,
} from "@axiom/core";
import { toolPrompts } from "../prompts/tools.ts";
import { localFileReader } from "./local_files.ts";
import {
  BrowserError,
  browserLimits,
  browserTool,
  checkRoles,
  type ConsoleLevel,
  consoleLevels,
  errorResult,
  type HistoryAction,
  historyActions,
  jsonResult,
  localNavigationTarget,
  maxUrlChars,
  presetDimension,
  presetIds,
  readPage,
  resolveUploadPaths,
  type ScrollDirection,
  scrollDirections,
  visualTargetId,
  type WaitState,
  waitStates,
  type WaitUntil,
  waitUntilValues,
  type BrowserCheckArgs,
  type BrowserDriverAction,
  type BrowserDriverSession,
  type BrowserInstallation,
  type OwnedBrowser,
  type PresetArgs,
  type PresetId,
} from "./browser_helpers.ts";

const browserToolPrompts = toolPrompts.browser;

export type MutateAction = Extract<
  BrowserDriverAction,
  {
    kind:
      | "click"
      | "click_at"
      | "type"
      | "press"
      | "hover"
      | "select"
      | "drag"
      | "upload";
  }
>;

export interface BrowserToolsRuntime {
  installation: BrowserInstallation;
  enforceNetworkAllowlists: boolean;
  origins: ReadonlySet<string>;
  imagesEnabled: () => boolean;
  inputAllowed: () => boolean;
  nativeBrowsing: () => boolean;
  runCodeEnabled: () => boolean;
  close: () => Promise<void>;
  navigationTarget: (url: string) => URL;
  readScript: (id: PresetId, signal: AbortSignal) => Promise<string>;
  inBrowser: (
    ctx: ToolContext,
    mayOpen: boolean | "local-file",
    run: (
      session: OwnedBrowser,
      driver: BrowserDriverSession,
      signal: AbortSignal,
    ) => Promise<ToolResult>,
    didDispatchMutation?: () => boolean,
  ) => Promise<ToolResult>;
  mutate: (
    ctx: ToolContext,
    id: string,
    action: MutateAction,
  ) => Promise<ToolResult> | ToolResult;
  takeScreenshot: (
    session: OwnedBrowser,
    driver: BrowserDriverSession,
    signal: AbortSignal,
    origin?: string,
  ) => Promise<{
    meta: Record<string, unknown>;
    image: Extract<ContentPart, { kind: "image" }>;
  }>;
  runChecks: (args: BrowserCheckArgs, ctx: ToolContext) => Promise<ToolResult>;
}

export function createBrowserTools(runtime: BrowserToolsRuntime): {
  tools: AgentTool<any>[];
  checksTool: AgentTool<any>;
  tabsTool: AgentTool<any>;
  downloadsTool: AgentTool<any>;
  runCodeTool: AgentTool<any>;
  extendedTools: AgentTool<any>[];
} {
  const {
    installation,
    enforceNetworkAllowlists,
    origins,
    imagesEnabled,
    inputAllowed,
    nativeBrowsing,
    runCodeEnabled,
    close,
    navigationTarget,
    readScript,
    inBrowser,
    mutate,
    takeScreenshot,
    runChecks,
  } = runtime;

  const {
    maxPageChars,
    maxRefChars,
    maxAriaDepth,
    maxViewportDimension,
    minViewportDimension,
    maxResizeDimension,
    maxTableIndex,
    maxTableRows,
    maxKeyChars,
    defaultCodeTimeoutMs,
    maxCodeTimeoutMs,
    maxNavigateTimeoutMs,
    maxConsoleEntries,
    defaultConsoleLimit,
    maxWaitMs,
    maxWaitTimeoutMs,
    defaultWaitTimeoutMs,
    maxWaitTextChars,
    maxScrollAmount,
    defaultScrollAmount,
    maxUploadFiles,
    maxSelectValues,
    maxSelectValueChars,
    maxDialogPromptChars,
    maxCheckSteps,
  } = browserLimits;

  const observationId = {
    type: "string",
    pattern: "^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$",
  };
  const ref = { type: "string", minLength: 1, maxLength: maxRefChars };
  const coordinate = {
    type: "number",
    minimum: 0,
    maximum: maxViewportDimension,
  };

  const tools: AgentTool<any>[] = [
    browserTool(
      "browser_capabilities",
      browserToolPrompts.capabilities,
      {},
      [],
      () =>
        jsonResult({
          driver: "browser-camoucat",
          network_allowlists_enabled: enforceNetworkAllowlists,
          authorized_origins: enforceNetworkAllowlists
            ? [...origins].slice(0, 64)
            : [],
          authorized_origin_count: enforceNetworkAllowlists ? origins.size : 0,
          actions_allowed: inputAllowed(),
          tabs: nativeBrowsing(),
          downloads: nativeBrowsing(),
          local_files: installation.supportsLocalFiles,
          screenshots: imagesEnabled(),
          checks: installation.supportsChecks,
          presets: presetIds.filter(
            (preset) =>
              preset !== "visual-style" || installation.supportsVisualStyle,
          ),
          performance_capture: true,
          aria_snapshot: installation.supportsAriaSnapshot,
          run_code: runCodeEnabled(),
          console: installation.supportsExtendedInteractions,
          extended_interactions: installation.supportsExtendedInteractions,
          human_takeover: false,
        }),
    ),
    browserTool(
      "browser_navigate",
      enforceNetworkAllowlists
        ? browserToolPrompts.restrictedNavigate
        : browserToolPrompts.navigate,
      {
        url: { type: "string", minLength: 1, maxLength: maxUrlChars },
        wait_until: { type: "string", enum: waitUntilValues },
        timeout_ms: {
          type: "integer",
          minimum: 1,
          maximum: maxNavigateTimeoutMs,
        },
      },
      ["url"],
      (
        {
          url,
          wait_until,
          timeout_ms,
        }: { url: string; wait_until?: WaitUntil; timeout_ms?: number },
        ctx,
      ) => {
        let target: URL;
        const localFile = /^file:/i.test(url);
        try {
          if (localFile && !installation.supportsLocalFiles)
            throw new BrowserError(
              "LOCAL_FILES_UNAVAILABLE: Update the Camoucat driver to open local files.",
            );
          target = localFile
            ? localNavigationTarget(url, ctx)
            : navigationTarget(url);
        } catch (error) {
          return errorResult((error as BrowserError).message);
        }
        return inBrowser(
          ctx,
          localFile ? "local-file" : true,
          async (session, driver, signal) => {
            session.observation = undefined;
            const result = await driver.run(
              {
                kind: "navigate",
                url: target.href,
                ...(wait_until !== undefined ? { waitUntil: wait_until } : {}),
                ...(timeout_ms !== undefined ? { timeoutMs: timeout_ms } : {}),
                ...(localFile ? { readLocalFile: localFileReader(ctx) } : {}),
              },
              signal,
            );
            return jsonResult(result);
          },
        );
      },
    ),
    browserTool(
      "browser_close",
      browserToolPrompts.close,
      {},
      [],
      async (_, ctx) => {
        if (ctx.signal?.aborted)
          return errorResult(
            "ABORTED: The browser close was cancelled before execution.",
          );
        try {
          await close();
          return jsonResult({ closed: true });
        } catch {
          return errorResult(
            "BROWSER_CLOSE_FAILED: The browser driver reported a cleanup failure.",
          );
        }
      },
    ),
    browserTool(
      "browser_read_page",
      browserToolPrompts.readPage,
      {
        max_chars: { type: "integer", minimum: 1, maximum: maxPageChars },
        depth: { type: "integer", minimum: 1, maximum: maxAriaDepth },
        boxes: { type: "boolean" },
      },
      [],
      (
        {
          max_chars = browserLimits.pageChars,
          depth,
          boxes,
        }: { max_chars?: number; depth?: number; boxes?: boolean },
        ctx,
      ) =>
        inBrowser(ctx, false, async (session, driver, signal) => {
          session.observation = undefined;
          const parsed = readPage(
            await driver.run(
              {
                kind: "read",
                maxChars: max_chars,
                ...(depth !== undefined ? { depth } : {}),
                ...(boxes !== undefined ? { boxes } : {}),
              },
              signal,
            ),
            max_chars,
          );
          const id = randomUUID();
          session.observation = { id, refs: parsed.refs };
          if (parsed.mode === "aria") {
            return jsonResult(
              {
                observation_id: id,
                ...(parsed.url ? { url: parsed.url } : {}),
                title: parsed.title,
                snapshot: parsed.snapshot,
                ...(parsed.dialogs ? { dialogs: parsed.dialogs } : {}),
                truncated: parsed.truncated,
              },
              parsed.truncated,
            );
          }
          return jsonResult(
            {
              observation_id: id,
              title: parsed.title,
              text: parsed.text,
              elements: parsed.elements,
              truncated: parsed.truncated,
            },
            parsed.truncated,
          );
        }),
    ),
    browserTool(
      "browser_screenshot",
      browserToolPrompts.screenshot,
      {},
      [],
      (_, ctx) =>
        imagesEnabled()
          ? inBrowser(ctx, false, async (session, driver, signal) => {
              const { meta, image } = await takeScreenshot(
                session,
                driver,
                signal,
              );
              return {
                content: [{ kind: "text", text: JSON.stringify(meta) }, image],
                meta,
              };
            })
          : errorResult(
              "IMAGES_DISABLED: The current model does not support browser images.",
            ),
    ),
    browserTool(
      "browser_click",
      browserToolPrompts.click,
      { observation_id: observationId, ref },
      ["observation_id", "ref"],
      ({ observation_id, ref }: { observation_id: string; ref: string }, ctx) =>
        mutate(ctx, observation_id, { kind: "click", ref }),
    ),
    browserTool(
      "browser_click_at",
      browserToolPrompts.clickAt,
      {
        observation_id: observationId,
        x: coordinate,
        y: coordinate,
      },
      ["observation_id", "x", "y"],
      (
        {
          observation_id,
          x,
          y,
        }: { observation_id: string; x: number; y: number },
        ctx,
      ) => mutate(ctx, observation_id, { kind: "click_at", x, y }),
    ),
    browserTool(
      "browser_type",
      browserToolPrompts.type,
      {
        observation_id: observationId,
        ref,
        text: { type: "string", maxLength: browserLimits.maxTextInputChars },
      },
      ["observation_id", "ref", "text"],
      (
        {
          observation_id,
          ref,
          text,
        }: { observation_id: string; ref: string; text: string },
        ctx,
      ) => {
        if (/[\uD800-\uDFFF]/u.test(text))
          return errorResult(
            "INVALID_ARGUMENTS: Supply well-formed Unicode text.",
          );
        return mutate(ctx, observation_id, { kind: "type", ref, text });
      },
    ),
    browserTool(
      "browser_press",
      browserToolPrompts.press,
      {
        observation_id: observationId,
        key: { type: "string", minLength: 1, maxLength: maxKeyChars },
      },
      ["observation_id", "key"],
      (
        { observation_id, key }: { observation_id: string; key: string },
        ctx,
      ) => {
        if (!key.trim() || /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(key)) {
          return errorResult(
            "INVALID_ARGUMENTS: Supply a valid Playwright key name or chord.",
          );
        }
        return mutate(ctx, observation_id, { kind: "press", key });
      },
    ),
    browserTool(
      "browser_run_preset",
      browserToolPrompts.runPreset,
      {
        preset: { type: "string", enum: presetIds },
        args: {
          type: "object",
          properties: {
            index: { type: "integer", minimum: 0, maximum: maxTableIndex },
            maxRows: { type: "integer", minimum: 1, maximum: maxTableRows },
            viewport: {
              type: "object",
              properties: { width: presetDimension, height: presetDimension },
              required: ["width", "height"],
              additionalProperties: false,
            },
            targets: {
              type: "array",
              minItems: 1,
              maxItems: browserLimits.maxPresetTargets,
              items: {
                type: "object",
                properties: {
                  id: { type: "string", pattern: visualTargetId },
                  selector: {
                    type: "string",
                    minLength: 1,
                    maxLength: browserLimits.maxSelectorChars,
                  },
                  region: { type: "boolean" },
                  geometry: { type: "boolean" },
                },
                required: ["id", "selector"],
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
      },
      ["preset"],
      ({ preset, args = {} }: { preset: PresetId; args?: PresetArgs }, ctx) => {
        if (!presetIds.includes(preset))
          return errorResult("INVALID_ARGUMENTS: Select a built-in preset.");
        const argKeys = Object.keys(args);
        if (preset === "visual-style") {
          if (!installation.supportsVisualStyle)
            return errorResult(
              "METHOD_DISABLED: Update the Camoucat driver for visual style measurement.",
            );
          if (
            argKeys.some((key) => key !== "targets" && key !== "viewport") ||
            !args.targets?.length ||
            new Set(args.targets.map(({ id }) => id)).size !==
              args.targets.length
          ) {
            return errorResult(
              "INVALID_ARGUMENTS: Supply visual style targets with distinct IDs and an optional viewport.",
            );
          }
        } else if (preset === "visible-table") {
          if (argKeys.some((key) => key !== "index" && key !== "maxRows")) {
            return errorResult(
              "INVALID_ARGUMENTS: This preset accepts only index and maxRows.",
            );
          }
          args = {
            index: args.index ?? 0,
            maxRows: args.maxRows ?? browserLimits.tableRows,
          };
        } else if (argKeys.length) {
          return errorResult(
            "INVALID_ARGUMENTS: This preset takes no arguments.",
          );
        }
        return inBrowser(ctx, false, async (session, driver, signal) => {
          const script = await readScript(preset, signal);
          signal.throwIfAborted();
          if (args.viewport) session.observation = undefined;
          const result = await driver.run(
            { kind: "preset", script, args },
            signal,
          );
          return jsonResult(
            result,
            (result as { truncated?: unknown } | null)?.truncated === true,
          );
        });
      },
    ),
    browserTool(
      "browser_start_capture",
      browserToolPrompts.startCapture,
      {},
      [],
      (_, ctx) =>
        inBrowser(ctx, true, async (_, driver, signal) => {
          const performanceScript = await readScript(
            "performance-observer",
            signal,
          );
          signal.throwIfAborted();
          return jsonResult(
            await driver.run(
              { kind: "capture_start", performanceScript },
              signal,
            ),
          );
        }),
    ),
    browserTool(
      "browser_read_capture",
      browserToolPrompts.readCapture,
      {
        stop: { type: "boolean" },
      },
      [],
      ({ stop = false }: { stop?: boolean }, ctx) =>
        inBrowser(ctx, false, async (_, driver, signal) =>
          jsonResult(await driver.run({ kind: "capture_read", stop }, signal)),
        ),
    ),
  ];

  const checksTool = browserTool(
    "browser_run_checks",
    browserToolPrompts.runChecks,
    {
      url: { type: "string", minLength: 1, maxLength: maxUrlChars },
      steps: {
        type: "array",
        minItems: 1,
        maxItems: maxCheckSteps,
        items: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["visible", "text", "click"] },
            selector: {
              type: "string",
              minLength: 1,
              maxLength: browserLimits.maxSelectorChars,
            },
            text: {
              type: "string",
              minLength: 1,
              maxLength: browserLimits.maxCheckTextChars,
            },
            role: { type: "string", enum: checkRoles },
            name: {
              type: "string",
              minLength: 1,
              maxLength: browserLimits.maxCheckNameChars,
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
      },
      screenshot: { type: "string", enum: ["on_failure", "always", "never"] },
    },
    ["url", "steps"],
    runChecks,
  );

  const tabsTool = browserTool(
    "browser_tabs",
    browserToolPrompts.tabs,
    { id: { type: "integer", minimum: 1 } },
    [],
    ({ id }: { id?: number }, ctx) =>
      inBrowser(ctx, false, async (session, driver, signal) => {
        const result = await driver.run({ kind: "tabs", id }, signal);
        if (id !== undefined) session.observation = undefined;
        return jsonResult(result);
      }),
  );

  const downloadsTool = browserTool(
    "browser_downloads",
    browserToolPrompts.downloads,
    {},
    [],
    (_, ctx) =>
      inBrowser(ctx, false, async (_, driver, signal) =>
        jsonResult(await driver.run({ kind: "downloads" }, signal)),
      ),
  );

  const runCodeTool = browserTool(
    "browser_run_code",
    browserToolPrompts.runCode,
    {
      code: { type: "string", minLength: 1 },
      timeout_ms: { type: "integer", minimum: 1, maximum: maxCodeTimeoutMs },
    },
    ["code"],
    (
      {
        code,
        timeout_ms = defaultCodeTimeoutMs,
      }: { code: string; timeout_ms?: number },
      ctx,
    ) => {
      if (!runCodeEnabled())
        return errorResult(
          "METHOD_DISABLED: Playwright code execution requires a read-write session with scripting enabled.",
        );
      if (!code.trim() || /[\uD800-\uDFFF]/u.test(code)) {
        return errorResult(
          "INVALID_CODE: Supply nonempty valid Playwright JavaScript code.",
        );
      }
      let dispatched = false;
      return inBrowser(
        ctx,
        true,
        async (session, driver, signal) => {
          if (!runCodeEnabled())
            throw new BrowserError(
              "METHOD_DISABLED: Playwright code execution is disabled.",
            );
          session.observation = undefined;
          dispatched = true;
          const result = (await driver.run(
            { kind: "run_code", code, timeoutMs: timeout_ms },
            signal,
          )) as { value: unknown; truncated?: boolean };
          return jsonResult(result, result?.truncated === true);
        },
        () => dispatched,
      );
    },
  );

  const extendedTools: AgentTool<any>[] = [
    browserTool(
      "browser_console",
      browserToolPrompts.console,
      {
        level: { type: "string", enum: consoleLevels },
        limit: { type: "integer", minimum: 1, maximum: maxConsoleEntries },
        clear: { type: "boolean" },
      },
      [],
      (
        {
          level = "all",
          limit = defaultConsoleLimit,
          clear = false,
        }: { level?: ConsoleLevel; limit?: number; clear?: boolean },
        ctx,
      ) =>
        inBrowser(ctx, false, async (_, driver, signal) =>
          jsonResult(
            await driver.run({ kind: "console", level, limit, clear }, signal),
          ),
        ),
    ),
    browserTool(
      "browser_hover",
      browserToolPrompts.hover,
      { observation_id: observationId, ref },
      ["observation_id", "ref"],
      ({ observation_id, ref }: { observation_id: string; ref: string }, ctx) =>
        mutate(ctx, observation_id, { kind: "hover", ref }),
    ),
    browserTool(
      "browser_select",
      browserToolPrompts.select,
      {
        observation_id: observationId,
        ref,
        values: {
          type: "array",
          minItems: 1,
          maxItems: maxSelectValues,
          items: { type: "string", maxLength: maxSelectValueChars },
        },
      },
      ["observation_id", "ref", "values"],
      (
        {
          observation_id,
          ref,
          values,
        }: { observation_id: string; ref: string; values: string[] },
        ctx,
      ) => mutate(ctx, observation_id, { kind: "select", ref, values }),
    ),
    browserTool(
      "browser_drag",
      browserToolPrompts.drag,
      {
        observation_id: observationId,
        source_ref: ref,
        target_ref: ref,
      },
      ["observation_id", "source_ref", "target_ref"],
      (
        {
          observation_id,
          source_ref,
          target_ref,
        }: { observation_id: string; source_ref: string; target_ref: string },
        ctx,
      ) =>
        mutate(ctx, observation_id, {
          kind: "drag",
          sourceRef: source_ref,
          targetRef: target_ref,
        }),
    ),
    browserTool(
      "browser_scroll",
      browserToolPrompts.scroll,
      {
        direction: { type: "string", enum: scrollDirections },
        amount: { type: "integer", minimum: 1, maximum: maxScrollAmount },
        observation_id: observationId,
        ref,
      },
      [],
      (
        {
          direction = "down",
          amount = defaultScrollAmount,
          observation_id,
          ref: targetRef,
        }: {
          direction?: ScrollDirection;
          amount?: number;
          observation_id?: string;
          ref?: string;
        },
        ctx,
      ) => {
        if (!inputAllowed()) {
          return errorResult(
            "ACTION_NOT_AUTHORIZED: Browser input requires explicit approval.",
          );
        }
        if (targetRef !== undefined && observation_id === undefined) {
          return errorResult(
            "INVALID_ARGUMENTS: Scrolling a specific ref requires observation_id.",
          );
        }
        return inBrowser(ctx, false, async (session, driver, signal) => {
          if (targetRef !== undefined) {
            const obs = session.observation;
            if (
              !obs ||
              obs.id !== observation_id ||
              !("refs" in obs) ||
              !obs.refs.has(targetRef)
            ) {
              throw new BrowserError(
                "STALE_TARGET: Use an element reference from the current page read.",
              );
            }
          }
          if (session.observation && "viewport" in session.observation) {
            session.observation = undefined;
          }
          try {
            return jsonResult(
              await driver.run(
                targetRef !== undefined
                  ? { kind: "scroll", ref: targetRef }
                  : { kind: "scroll", direction, amount },
                signal,
              ),
            );
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.startsWith("STALE_TARGET")
            ) {
              session.observation = undefined;
            }
            throw error;
          }
        });
      },
    ),
    browserTool(
      "browser_upload",
      browserToolPrompts.upload,
      {
        observation_id: observationId,
        ref,
        paths: {
          type: "array",
          minItems: 1,
          maxItems: maxUploadFiles,
          items: { type: "string", minLength: 1, maxLength: 4096 },
        },
      },
      ["observation_id", "ref", "paths"],
      (
        {
          observation_id,
          ref: targetRef,
          paths,
        }: { observation_id: string; ref: string; paths: string[] },
        ctx,
      ) => {
        let resolved: string[];
        try {
          resolved = resolveUploadPaths(paths, ctx);
        } catch (error) {
          return errorResult((error as BrowserError).message);
        }
        return mutate(ctx, observation_id, {
          kind: "upload",
          ref: targetRef,
          paths: resolved,
        });
      },
    ),
    browserTool(
      "browser_resize",
      browserToolPrompts.resize,
      {
        width: {
          type: "integer",
          minimum: minViewportDimension,
          maximum: maxResizeDimension,
        },
        height: {
          type: "integer",
          minimum: minViewportDimension,
          maximum: maxResizeDimension,
        },
      },
      ["width", "height"],
      ({ width, height }: { width: number; height: number }, ctx) =>
        inBrowser(ctx, false, async (session, driver, signal) => {
          session.observation = undefined;
          return jsonResult(
            await driver.run({ kind: "resize", width, height }, signal),
          );
        }),
    ),
    browserTool(
      "browser_wait",
      browserToolPrompts.wait,
      {
        text: { type: "string", minLength: 1, maxLength: maxWaitTextChars },
        text_gone: {
          type: "string",
          minLength: 1,
          maxLength: maxWaitTextChars,
        },
        selector: {
          type: "string",
          minLength: 1,
          maxLength: browserLimits.maxSelectorChars,
        },
        state: { type: "string", enum: waitStates },
        time_ms: { type: "integer", minimum: 1, maximum: maxWaitMs },
        timeout_ms: { type: "integer", minimum: 1, maximum: maxWaitTimeoutMs },
      },
      [],
      (
        {
          text,
          text_gone,
          selector,
          state,
          time_ms,
          timeout_ms = defaultWaitTimeoutMs,
        }: {
          text?: string;
          text_gone?: string;
          selector?: string;
          state?: WaitState;
          time_ms?: number;
          timeout_ms?: number;
        },
        ctx,
      ) => {
        const provided = [
          text !== undefined,
          text_gone !== undefined,
          selector !== undefined,
          time_ms !== undefined,
        ].filter(Boolean).length;
        if (provided !== 1) {
          return errorResult(
            "INVALID_ARGUMENTS: Provide exactly one of text, text_gone, selector, or time_ms.",
          );
        }
        return inBrowser(ctx, false, async (_, driver, signal) =>
          jsonResult(
            await driver.run(
              {
                kind: "wait",
                ...(text !== undefined ? { text } : {}),
                ...(text_gone !== undefined ? { textGone: text_gone } : {}),
                ...(selector !== undefined ? { selector } : {}),
                ...(state !== undefined ? { state } : {}),
                ...(time_ms !== undefined ? { timeMs: time_ms } : {}),
                timeoutMs: timeout_ms,
              },
              signal,
            ),
          ),
        );
      },
    ),
    browserTool(
      "browser_handle_dialog",
      browserToolPrompts.handleDialog,
      {
        accept: { type: "boolean" },
        prompt_text: { type: "string", maxLength: maxDialogPromptChars },
        clear_history: { type: "boolean" },
      },
      [],
      (
        {
          accept,
          prompt_text,
          clear_history = false,
        }: {
          accept?: boolean;
          prompt_text?: string;
          clear_history?: boolean;
        },
        ctx,
      ) => {
        if (accept !== undefined && !inputAllowed()) {
          return errorResult(
            "ACTION_NOT_AUTHORIZED: Browser input requires explicit approval.",
          );
        }
        return inBrowser(ctx, false, async (_, driver, signal) =>
          jsonResult(
            await driver.run(
              {
                kind: "handle_dialog",
                ...(accept !== undefined ? { accept } : {}),
                ...(prompt_text !== undefined
                  ? { promptText: prompt_text }
                  : {}),
                clearHistory: clear_history,
              },
              signal,
            ),
          ),
        );
      },
    ),
    browserTool(
      "browser_navigate_history",
      browserToolPrompts.navigateHistory,
      {
        action: { type: "string", enum: historyActions },
      },
      ["action"],
      ({ action }: { action: HistoryAction }, ctx) =>
        inBrowser(ctx, false, async (session, driver, signal) => {
          session.observation = undefined;
          return jsonResult(
            await driver.run({ kind: "navigate_history", action }, signal),
          );
        }),
    ),
  ];

  return {
    tools,
    checksTool,
    tabsTool,
    downloadsTool,
    runCodeTool,
    extendedTools,
  };
}
