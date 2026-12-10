import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  imagePartFromBytes,
  type ToolContext,
  type ToolResult,
} from "@axiom/core";
import { networkAllowlistsEnabled } from "@axiom/settings";
import { browserInstructions } from "../prompts/extensions.ts";
import {
  BrowserError,
  browserLimits,
  browserSessionClosedResult,
  closeBrowserSafely,
  configuredOrigins,
  errorResult,
  importDriver,
  jsonResult,
  mapBrowserDriverError,
  pageText,
  parseBrowserCheck,
  parseHttpUrl,
  readMethods,
  screenshot,
  writeMethods,
  type BrowserCheck,
  type BrowserCheckArgs,
  type BrowserDriver,
  type BrowserDriverAction,
  type BrowserDriverSession,
  type BrowserExtensionOptions,
  type BrowserInstallation,
  type BrowserSession,
  type BrowserSessionOptions,
  type OwnedBrowser,
  type PresetId,
} from "./browser_helpers.ts";
import { createBrowserTools, type MutateAction } from "./browser_tools.ts";

export type {
  BrowserDriver,
  BrowserDriverAction,
  BrowserDriverSession,
  BrowserExtensionOptions,
  BrowserSession,
} from "./browser_helpers.ts";

export function createBrowserExtension(
  options: BrowserExtensionOptions,
): BrowserSession & {
  forSession(session: BrowserSessionOptions): BrowserSession;
} {
  const installDir = path.resolve(options.installDir);
  const enforceNetworkAllowlists =
    options.enforceNetworkAllowlists ?? networkAllowlistsEnabled();
  if (options.ignoreHTTPSErrors && enforceNetworkAllowlists) {
    throw new BrowserError(
      "--browser-ignore-https-errors requires network allowlists to be disabled.",
    );
  }
  const origins = configuredOrigins(options.origins ?? []);
  let installation:
    Promise<{ driver: BrowserDriver; executablePath: string }> | undefined;
  let driverSupportsRunCode = false;
  let driverSupportsAriaSnapshot = false;
  let driverSupportsExtendedInteractions = false;
  let driverSupportsChecks = false;
  let driverSupportsVisualStyle = false;
  let driverSupportsNativeBrowsing = false;
  let driverSupportsLocalFiles = false;

  function prepare() {
    return (installation ??= (async () => {
      const executablePath = (
        await readFile(path.join(installDir, "browser-path.txt"), "utf8")
      ).trim();
      if (
        !path.isAbsolute(executablePath) ||
        /[\x00-\x1f\x7f]/.test(executablePath)
      ) {
        throw new Error(
          "Browser installation must record an absolute executable path in browser-path.txt.",
        );
      }
      const driver = await (options.loadDriver ?? importDriver)(installDir);
      if (
        typeof driver.checkDriver !== "function" ||
        typeof driver.createDriver !== "function"
      ) {
        throw new Error(
          "Browser driver must export checkDriver and createDriver.",
        );
      }
      if (
        !enforceNetworkAllowlists &&
        driver.supportsOptionalNetworkAllowlists !== true
      ) {
        throw new BrowserError(
          "Update the Camoucat driver package to run with network allowlists disabled.",
        );
      }
      if (
        options.allowScripts &&
        options.actionsAllowed() &&
        driver.supportsRunCode !== true
      ) {
        throw new BrowserError(
          "The installed browser driver lacks Playwright code execution support. Update the Camoucat driver package.",
        );
      }
      if (options.ignoreHTTPSErrors && driver.supportsNativeBrowsing !== true) {
        throw new BrowserError(
          "The installed Camoucat driver lacks the HTTPS certificate option. Update the browser driver.",
        );
      }
      await driver.checkDriver({ executablePath, enforceNetworkAllowlists });
      driverSupportsRunCode = driver.supportsRunCode === true;
      driverSupportsAriaSnapshot = driver.supportsAriaSnapshot === true;
      driverSupportsExtendedInteractions =
        driver.supportsExtendedInteractions === true;
      driverSupportsChecks = driver.supportsChecks === true;
      driverSupportsVisualStyle = driver.supportsVisualStylePreset === true;
      driverSupportsNativeBrowsing = driver.supportsNativeBrowsing === true;
      driverSupportsLocalFiles = driver.supportsLocalFiles === true;
      return { driver, executablePath };
    })().catch((error: unknown) => {
      installation = undefined;
      if (error instanceof BrowserError) throw error;
      throw new Error(
        `Browser installation check failed for ${installDir}. Verify the installed driver and browser-path.txt.`,
        { cause: error },
      );
    }));
  }

  const shared: BrowserInstallation = {
    enforceNetworkAllowlists,
    origins,
    prepare,
    get supportsRunCode() {
      return driverSupportsRunCode;
    },
    get supportsAriaSnapshot() {
      return driverSupportsAriaSnapshot;
    },
    get supportsExtendedInteractions() {
      return driverSupportsExtendedInteractions;
    },
    get supportsChecks() {
      return driverSupportsChecks;
    },
    get supportsVisualStyle() {
      return driverSupportsVisualStyle;
    },
    get supportsNativeBrowsing() {
      return driverSupportsNativeBrowsing;
    },
    get supportsLocalFiles() {
      return driverSupportsLocalFiles;
    },
  };
  return {
    ...createBrowserSession(options, shared),
    forSession: (session) =>
      createBrowserSession(
        {
          ...session,
          allowScripts: options.allowScripts,
          ignoreHTTPSErrors: options.ignoreHTTPSErrors,
          actionsAllowed: () =>
            options.actionsAllowed() && session.actionsAllowed(),
          imagesEnabled: () =>
            options.imagesEnabled() && session.imagesEnabled(),
        },
        shared,
      ),
  };
}

function createBrowserSession(
  options: BrowserSessionOptions &
    Pick<
      BrowserExtensionOptions,
      "allowScripts" | "defaultEnabled" | "ignoreHTTPSErrors"
    >,
  installation: BrowserInstallation,
): BrowserSession {
  const { enforceNetworkAllowlists, origins, prepare } = installation;
  let owner: OwnedBrowser | undefined;
  let retiring: OwnedBrowser | undefined;
  let closing: Promise<void> | undefined;
  let active: { controller: AbortController; done: Promise<void> } | undefined;
  const inputAllowed = () =>
    !enforceNetworkAllowlists || options.actionsAllowed();
  const nativeBrowsing = () =>
    !enforceNetworkAllowlists && installation.supportsNativeBrowsing;
  const runCodeEnabled = () =>
    options.allowScripts === true &&
    installation.supportsRunCode &&
    options.actionsAllowed();

  function closeOwner(): Promise<void> {
    if (closing) return closing;
    const previous = owner ?? retiring;
    owner = undefined;
    if (!previous) return Promise.resolve();
    retiring = previous;
    previous.controller.abort();
    closing = previous.driver
      .then(
        (driver) => driver.close(),
        () => {},
      )
      .then(() => {
        retiring = undefined;
      })
      .finally(() => {
        closing = undefined;
      });
    return closing;
  }

  async function close(): Promise<void> {
    const operation = active;
    const cleanup = closeOwner();
    operation?.controller.abort();
    try {
      await cleanup;
    } finally {
      await operation?.done;
    }
  }

  function authorizeRequest(input: string | URL, method: string): boolean {
    try {
      const url = parseHttpUrl(typeof input === "string" ? input : input.href);
      if (!enforceNetworkAllowlists) return true;
      const verb = method.toUpperCase();
      return (
        origins.has(url.origin) &&
        (readMethods.has(verb) ||
          (writeMethods.has(verb) && options.actionsAllowed()))
      );
    } catch {
      return false;
    }
  }

  async function inBrowser(
    ctx: ToolContext,
    mayOpen: boolean | "local-file",
    run: (
      session: OwnedBrowser,
      driver: BrowserDriverSession,
      signal: AbortSignal,
    ) => Promise<ToolResult>,
    didDispatchMutation?: () => boolean,
  ): Promise<ToolResult> {
    if (active || closing)
      return errorResult(
        "BROWSER_BUSY: Wait for the current browser operation to finish.",
      );
    const id = options.getSessionId();
    const controller = new AbortController();
    const signal = ctx.signal
      ? AbortSignal.any([ctx.signal, controller.signal])
      : controller.signal;
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    active = { controller, done };
    let interruptedCleanup: Promise<void> | undefined;
    const onAbort = () => {
      interruptedCleanup = closeOwner();
      void interruptedCleanup.catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (id !== options.getSessionId())
        throw new BrowserError("BROWSER_CLOSED: The owning session changed.");
    };
    try {
      if (retiring || (owner && owner.id !== id)) {
        await closeOwner().catch(() => {
          throw new BrowserError(
            "BROWSER_CLOSE_FAILED: The previous browser session failed to close.",
          );
        });
      }
      assertCurrent();
      if (!owner) {
        if (!mayOpen)
          throw new BrowserError("BROWSER_CLOSED: Navigate to a page first.");
        if (
          enforceNetworkAllowlists &&
          !origins.size &&
          mayOpen !== "local-file"
        ) {
          throw new BrowserError(
            "URL_NOT_AUTHORIZED: Configure a browser origin before opening the browser.",
          );
        }
        const lifetime = new AbortController();
        const session: OwnedBrowser = {
          id,
          controller: lifetime,
          driver: prepare().then(({ driver, executablePath }) => {
            assertCurrent();
            return driver.createDriver({
              executablePath,
              tempDir: ctx.tempDir,
              signal: lifetime.signal,
              localOrigins: [...origins],
              enforceNetworkAllowlists,
              ...(runCodeEnabled() ? { allowScripts: true } : {}),
              ...(options.ignoreHTTPSErrors ? { ignoreHTTPSErrors: true } : {}),
              allowRequest: (url, method) =>
                owner === session &&
                id === options.getSessionId() &&
                authorizeRequest(url, method),
            });
          }),
        };
        owner = session;
      }
      const session = owner;
      const driver = await session.driver.catch((error: unknown) => {
        if (owner === session) owner = undefined;
        throw error;
      });
      assertCurrent();
      const result = await run(session, driver, signal);
      assertCurrent();
      return result;
    } catch (error) {
      if (signal.aborted || id !== options.getSessionId()) {
        const cleaned = await closeBrowserSafely(
          () => interruptedCleanup ?? closeOwner(),
        );
        return signal.aborted
          ? browserSessionClosedResult(
              "ABORTED",
              "The browser operation was cancelled and its session was closed.",
              { mutated: didDispatchMutation?.(), cleaned },
            )
          : browserSessionClosedResult(
              "BROWSER_CLOSED",
              "The owning session changed.",
              { mutated: didDispatchMutation?.(), cleaned },
            );
      }
      return mapBrowserDriverError(error, closeOwner, didDispatchMutation);
    } finally {
      signal.removeEventListener("abort", onAbort);
      active = undefined;
      finish();
    }
  }

  function requireActions(): void {
    if (!inputAllowed())
      throw new BrowserError(
        "ACTION_NOT_AUTHORIZED: Browser input requires explicit approval.",
      );
  }

  function mutate(ctx: ToolContext, id: string, action: MutateAction) {
    if (!inputAllowed())
      return errorResult(
        "ACTION_NOT_AUTHORIZED: Browser input requires explicit approval.",
      );
    let dispatched = false;
    return inBrowser(
      ctx,
      false,
      async (session, driver, signal) => {
        requireActions();
        const observation = session.observation;
        if (!observation || observation.id !== id) {
          throw new BrowserError(
            "STALE_TARGET: Take a fresh page observation before acting.",
          );
        }
        if (
          "ref" in action &&
          (!("refs" in observation) || !observation.refs.has(action.ref))
        ) {
          throw new BrowserError(
            "STALE_TARGET: Use an element reference from the current page read.",
          );
        }
        if (
          action.kind === "drag" &&
          (!("refs" in observation) ||
            !observation.refs.has(action.sourceRef) ||
            !observation.refs.has(action.targetRef))
        ) {
          throw new BrowserError(
            "STALE_TARGET: Use element references from the current page read.",
          );
        }
        if (action.kind === "click_at") {
          if (!options.imagesEnabled())
            throw new BrowserError(
              "IMAGES_DISABLED: Coordinate clicks require browser images.",
            );
          if (!("viewport" in observation))
            throw new BrowserError(
              "STALE_TARGET: Take a fresh screenshot before clicking coordinates.",
            );
          const { width, height } = observation.viewport;
          if (!(
            action.x >= 0 &&
            action.x < width &&
            action.y >= 0 &&
            action.y < height
          )) {
            throw new BrowserError(
              "INVALID_COORDINATES: The target is outside the screenshot viewport.",
            );
          }
        }
        try {
          dispatched = true;
          return jsonResult(await driver.run(action, signal));
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.startsWith("STALE_TARGET")
          ) {
            session.observation = undefined;
          }
          throw error;
        }
      },
      () => dispatched,
    );
  }

  function readScript(id: PresetId, signal: AbortSignal) {
    return readFile(
      new URL(
        `../skills/builtin/browser-camoucat/scripts/${id}.js`,
        import.meta.url,
      ),
      { encoding: "utf8", signal },
    );
  }

  function navigationTarget(url: string): URL {
    const target = parseHttpUrl(url);
    if (enforceNetworkAllowlists && !origins.has(target.origin))
      throw new BrowserError(
        "URL_NOT_AUTHORIZED: The destination origin has no configured browser grant.",
      );
    return target;
  }

  async function takeScreenshot(
    session: OwnedBrowser,
    driver: BrowserDriverSession,
    signal: AbortSignal,
    origin?: string,
  ) {
    session.observation = undefined;
    const { bytes, width, height } = screenshot(
      await driver.run(
        { kind: "screenshot", ...(origin ? { origin } : {}) },
        signal,
      ),
    );
    const image = imagePartFromBytes(bytes);
    const id = randomUUID();
    const meta = {
      observation_id: id,
      width,
      height,
      coordinate_space: "viewport_css_pixels",
      mimeType: image.mimeType,
      bytes: bytes.length,
    };
    session.observation = { id, viewport: { width, height } };
    return { meta, image };
  }

  async function runChecks(
    args: BrowserCheckArgs,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    let target: URL;
    let steps: BrowserCheck[];
    try {
      target = navigationTarget(args.url);
      steps = args.steps.map((step, index) => {
        try {
          return parseBrowserCheck(step);
        } catch (error) {
          throw new BrowserError(
            `INVALID_ARGUMENTS: Step ${index + 1}: ${(error as Error).message}`,
          );
        }
      });
      if (steps.some((step) => step.action === "click")) requireActions();
    } catch (error) {
      return errorResult((error as Error).message);
    }
    const deadline = AbortSignal.timeout(browserLimits.checkTimeoutMs);
    const signal = ctx.signal
      ? AbortSignal.any([ctx.signal, deadline])
      : deadline;
    let completed = 0;
    let phase: "navigate" | "check" | "screenshot" = "navigate";
    let pendingClick = false;
    const summary = (failure?: string) => ({
      ok: failure === undefined,
      completed,
      total: steps.length,
      ...(failure !== undefined
        ? {
            failure,
            phase,
            ...(phase === "check" ? { failed_step: completed + 1 } : {}),
            ...(pendingClick ? { effect_unknown: true } : {}),
          }
        : {}),
    });
    let reported = false;
    let failedCheck: ReturnType<typeof summary> | undefined;
    const result = await inBrowser(
      { ...ctx, signal },
      true,
      async (session, driver, operation) => {
        session.observation = undefined;
        const navigation = (await driver.run(
          { kind: "navigate", url: target.href },
          operation,
        )) as {
          origin?: string;
          status?: number | null;
        } | null;
        let failure: string | undefined;
        if (
          navigation?.origin !== target.origin ||
          (navigation.status !== null && typeof navigation.status !== "number")
        ) {
          failure =
            "CHECK_NAVIGATION_FAILED: The preview did not load on the requested origin.";
        } else if (navigation.status !== null && navigation.status >= 400) {
          failure = `CHECK_NAVIGATION_FAILED: HTTP ${navigation.status}.`;
        } else {
          phase = "check";
          for (const check of steps) {
            if (check.action === "click") requireActions();
            pendingClick = check.action === "click";
            const outcome = (await driver.run(
              { kind: "check", check, origin: target.origin },
              operation,
            )) as {
              ok?: boolean;
              error?: unknown;
            } | null;
            if (outcome?.ok !== true) {
              failure =
                typeof outcome?.error === "string"
                  ? pageText(outcome.error, 256)
                  : "BROWSER_DRIVER_ERROR: The driver returned an invalid check result.";
              break;
            }
            pendingClick = false;
            completed++;
          }
        }
        const report = summary(failure);
        const wantScreenshot =
          args.screenshot === "always" ||
          (failure !== undefined && args.screenshot !== "never");
        const isError = failure !== undefined ? true : undefined;
        if (
          wantScreenshot &&
          options.imagesEnabled() &&
          navigation?.origin === target.origin
        ) {
          if (isError) failedCheck = report;
          phase = "screenshot";
          const { meta, image } = await takeScreenshot(
            session,
            driver,
            operation,
            target.origin,
          );
          reported = true;
          return {
            content: [
              {
                kind: "text",
                text: JSON.stringify({ ...report, screenshot: meta }),
              },
              image,
            ],
            meta,
            ...(isError ? { isError } : {}),
          };
        }
        reported = true;
        return { ...jsonResult(report), ...(isError ? { isError } : {}) };
      },
    );
    if (result.isError && !reported) {
      const failure =
        deadline.aborted && !ctx.signal?.aborted
          ? "TIMEOUT: The browser checks reached their time limit."
          : String(result.content);
      const report = failedCheck
        ? { ...failedCheck, screenshot_error: failure }
        : summary(failure);
      return { ...jsonResult(report), isError: true };
    }
    return result;
  }

  const {
    tools,
    checksTool,
    tabsTool,
    downloadsTool,
    runCodeTool,
    extendedTools,
  } = createBrowserTools({
    installation,
    enforceNetworkAllowlists,
    origins,
    imagesEnabled: options.imagesEnabled,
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
  });

  return {
    extension: {
      id: "browser-camoucat",
      description: "Browse HTTP(S) pages with Camoucat",
      defaultEnabled: options.defaultEnabled,
      instructions: browserInstructions(enforceNetworkAllowlists),
      tools: () => [
        ...tools,
        ...(installation.supportsChecks ? [checksTool] : []),
        ...(nativeBrowsing() ? [tabsTool, downloadsTool] : []),
        ...(installation.supportsExtendedInteractions ? extendedTools : []),
        ...(runCodeEnabled() ? [runCodeTool] : []),
      ],
      check: async () => {
        await prepare();
      },
    },
    close,
  };
}
