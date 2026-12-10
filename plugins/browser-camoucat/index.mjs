import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  DefaultAddons,
  attach as attachHumanize,
  launchOptions as camoucatLaunchOptions,
  myuri,
  raw,
} from "camoucat";
import { firefox } from "playwright-core";
import { BrokerError, createBroker, parseHttpUrl } from "./broker.mjs";
import { browserEnvironment, checkIsolation } from "./isolation.mjs";

const actionTimeout = 60_000;
const validWaitUntil = new Set([
  "domcontentloaded",
  "load",
  "networkidle",
  "commit",
]);
/** Screen draws from the mainstream desktop pool; DPR stays coherent with it. */
const screenDraws = [
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1536, height: 864 },
  { width: 1600, height: 900 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
];
const deviceScaleFactors = [1, 1, 1, 1.25, 1.5, 2];
const prefs = {
  "app.update.enabled": false,
  "network.protocol-handler.external-default": false,
};
const restrictedPrefs = {
  ...prefs,
  "media.peerconnection.enabled": false,
  "network.http.http3.enable": false,
  "network.dns.disablePrefetch": true,
  "network.prefetch-next": false,
  "network.predictor.enabled": false,
  "network.trr.mode": 5,
};

class DriverError extends Error {}

export async function checkDriver({
  executablePath,
  enforceNetworkAllowlists = false,
}) {
  await checkIsolation(executablePath, enforceNetworkAllowlists);
}

function scriptSource(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 48_000)
    throw new DriverError("INVALID_SCRIPT");
  return value.trim();
}

function boundedResult(json) {
  return typeof json === "string" ? JSON.parse(json) : null;
}

function performanceResult(value, authorize) {
  if (!value || typeof value !== "object") return null;
  const metric = (number) =>
    Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER
      ? number
      : null;
  const origin = (input) => {
    if (typeof input !== "string" || input.length > 256) return null;
    try {
      const url = parseHttpUrl(input);
      authorize(url, "GET");
      return url.origin;
    } catch {
      return null;
    }
  };
  const metrics = (source, fields) =>
    Object.fromEntries(fields.map((field) => [field, metric(source?.[field])]));
  const navigation = value.navigation;
  const largestPaint = value.largestContentfulPaint;
  const resources = Array.isArray(value.resources) ? value.resources : [];
  const types = [
    "audio",
    "beacon",
    "body",
    "css",
    "embed",
    "fetch",
    "frame",
    "iframe",
    "image",
    "img",
    "input",
    "link",
    "navigation",
    "object",
    "ping",
    "script",
    "track",
    "video",
    "xmlhttprequest",
  ];
  return {
    origin: origin(value.origin),
    elapsed: metric(value.elapsed),
    navigation: navigation
      ? {
          type: ["navigate", "reload", "back_forward", "prerender"].includes(
            navigation.type,
          )
            ? navigation.type
            : null,
          ...metrics(navigation, [
            "duration",
            "responseStart",
            "domContentLoadedEventEnd",
            "loadEventEnd",
          ]),
        }
      : null,
    paint: metrics(value.paint, ["firstPaint", "firstContentfulPaint"]),
    largestContentfulPaint: largestPaint
      ? {
          origin: origin(largestPaint.origin),
          ...metrics(largestPaint, ["startTime", "size"]),
        }
      : null,
    resourceCount: metric(value.resourceCount),
    resources: resources.slice(-60).map((entry) => ({
      origin: origin(entry?.origin),
      initiatorType: types.includes(entry?.initiatorType)
        ? entry.initiatorType
        : null,
      ...metrics(entry, ["startTime", "duration", "transferSize"]),
    })),
    truncated: value.truncated === true || resources.length > 60,
  };
}

const serialize = `const json = JSON.stringify(value ?? null);\nreturn json.length <= 65536 ? json : '{"truncated":true}';`;

function withoutFragment(url) {
  return url.href.split("#", 1)[0];
}

/** Launch an isolated Xvfb display ("virtual" headless mode) and resolve its DISPLAY string. */
function startVirtualDisplay(signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(signal.reason ?? new DriverError("ABORTED"));
    const child = spawn(
      "Xvfb",
      [
        "-displayfd",
        "3",
        "-screen",
        "0",
        "1920x1080x24",
        "-nolisten",
        "tcp",
        "-noreset",
      ],
      {
        stdio: ["ignore", "ignore", "pipe", "pipe"],
        env: { PATH: "/usr/bin:/bin" },
      },
    );
    const fd3 = child.stdio[3];
    let settled = false;
    let displayBuf = "";
    let stderrBuf = "";
    const timer = setTimeout(() => {
      fail(
        new DriverError(
          "BROWSER_START_FAILED: Timed out waiting for Xvfb virtual display.",
        ),
      );
    }, 5_000);
    timer.unref?.();
    const onAbort = () => fail(signal.reason ?? new DriverError("ABORTED"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanupListeners = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fd3?.removeAllListeners("data");
      child.stderr?.removeAllListeners("data");
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      child.kill("SIGTERM");
      reject(error);
    };
    const onError = (cause) =>
      fail(
        new DriverError("BROWSER_START_FAILED: Could not launch Xvfb.", {
          cause,
        }),
      );
    const onExit = (code, sig) =>
      fail(
        new DriverError(
          `BROWSER_START_FAILED: Xvfb exited (${code ?? sig}): ${stderrBuf.trim()}`,
        ),
      );
    child.stderr?.on("data", (chunk) => {
      if (stderrBuf.length < 1024) stderrBuf += chunk.toString("utf8");
    });
    fd3?.on("data", (chunk) => {
      displayBuf += chunk.toString("utf8");
      const nl = displayBuf.indexOf("\n");
      if (nl === -1) return;
      const num = displayBuf.slice(0, nl).trim();
      if (!/^\d+$/.test(num)) {
        fail(
          new DriverError(
            `BROWSER_START_FAILED: Unexpected Xvfb displayfd output '${num}'.`,
          ),
        );
        return;
      }
      settled = true;
      cleanupListeners();
      resolve({ display: `:${num}`, process: child });
    });
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

async function stopVirtualDisplay(displayHandle) {
  const child = displayHandle?.process;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve();
    }, 1_500);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export const supportsRunCode = true;
export const supportsAriaSnapshot = true;
export const supportsExtendedInteractions = true;
export const supportsChecks = true;
export const supportsVisualStylePreset = true;
export const supportsOptionalNetworkAllowlists = true;
export const supportsNativeBrowsing = true;
export const supportsLocalFiles = true;

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const ARIA_REF_RE = /\[ref=([a-zA-Z0-9_-]+)\]/g;
const CONSOLE_MAX_ENTRIES = 500;
const DIALOG_MAX_ENTRIES = 64;

function extractAriaRefs(snapshot) {
  const out = new Set();
  for (const match of snapshot.matchAll(ARIA_REF_RE)) {
    if (match[1]) out.add(match[1]);
  }
  return out;
}

function toJsonSafe(value, depth = 0, seen = new WeakSet()) {
  if (value === undefined || value === null) return null;
  if (
    typeof value === "boolean" ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value === "number") return String(value);
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) {
    return {
      type: "Buffer",
      byteLength: value.byteLength,
      base64: Buffer.from(value).toString("base64"),
    };
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  if (depth >= 8) return "[MaxDepth]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => toJsonSafe(item, depth + 1, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || typeof v === "function") continue;
    out[k] = toJsonSafe(v, depth + 1, seen);
  }
  return out;
}

function isFunctionExpressionCandidate(trimmed) {
  let offset = 0;
  const asyncMatch = /^async\s+/.exec(trimmed);
  if (asyncMatch) offset = asyncMatch[0].length;
  const rest = trimmed.slice(offset);
  if (/^function\b/.test(rest)) return rest.endsWith("}");
  if (/^[A-Za-z_$][\w$]*\s*=>/.test(rest)) return true;
  if (!rest.startsWith("(")) return false;
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return /^\s*=>/.test(rest.slice(i + 1));
    }
  }
  return false;
}

async function awaitWithSignal(promise, signal) {
  signal.throwIfAborted();
  let stop;
  const interrupted = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  promise.catch(() => {});
  try {
    return await Promise.race([promise, interrupted]);
  } finally {
    if (stop) signal.removeEventListener("abort", stop);
  }
}

function matchesConsoleLevel(entryLevel, filter) {
  if (filter === "all" || filter === "debug") return true;
  if (filter === "error") {
    return entryLevel === "error" || entryLevel === "pageerror";
  }
  if (filter === "warning") {
    return (
      entryLevel === "warning" ||
      entryLevel === "error" ||
      entryLevel === "pageerror"
    );
  }
  if (filter === "info") {
    return entryLevel !== "debug" && entryLevel !== "trace";
  }
  return true;
}

export function createDialogTracker(maxEntries = DIALOG_MAX_ENTRIES) {
  const entries = [];
  const pending = new Set();
  let nextPolicy = null;

  return {
    arm(accept, promptText) {
      nextPolicy = { accept: accept === true, promptText };
    },
    getArmed() {
      return nextPolicy ? { ...nextPolicy } : null;
    },
    onDialog(tabId, dialog) {
      const policy = nextPolicy;
      nextPolicy = null;
      const accept = policy ? policy.accept === true : false;
      const record = {
        ts: new Date().toISOString(),
        tabId,
        type: dialog.type(),
        message: dialog.message().slice(0, 4_000),
        defaultValue: dialog.defaultValue().slice(0, 2_000),
        handled: policy
          ? accept
            ? "accepted"
            : "dismissed"
          : "auto-dismissed",
      };
      if (entries.length >= maxEntries) entries.shift();
      entries.push(record);
      const settlement = Promise.resolve()
        .then(() =>
          accept ? dialog.accept(policy?.promptText) : dialog.dismiss(),
        )
        .catch((error) => {
          record.handled = "failed";
          record.error = String(
            error instanceof Error ? error.message : error,
          ).slice(0, 512);
        });
      pending.add(settlement);
      void settlement.finally(() => pending.delete(settlement));
      return settlement;
    },
    async settle(maxWaitMs = 200) {
      if (pending.size === 0) return;
      let timer;
      try {
        await Promise.race([
          Promise.allSettled([...pending]),
          new Promise((resolve) => {
            timer = setTimeout(resolve, maxWaitMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    snapshot(limit) {
      const slice = limit === undefined ? entries : entries.slice(-limit);
      return slice.map((entry) => ({ ...entry }));
    },
    clear() {
      entries.length = 0;
    },
  };
}

export async function createDriver({
  executablePath,
  tempDir,
  allowRequest,
  signal,
  localOrigins = [],
  enforceNetworkAllowlists = false,
  allowScripts = false,
  ignoreHTTPSErrors = false,
}) {
  signal?.throwIfAborted();
  if (typeof tempDir !== "string" || !isAbsolute(tempDir))
    throw new DriverError("INVALID_TEMP_DIR");
  const { helper, executable } = await checkIsolation(
    executablePath,
    enforceNetworkAllowlists,
  );
  signal?.throwIfAborted();

  const controller = new AbortController();
  const refs = new Map();
  let ariaRefs = new Set();
  let ariaGeneration;
  const pages = new Map();
  const downloads = [];
  const latestDownload = new WeakMap();
  const consoleEntries = [];
  let consoleSeq = 0;
  let consoleDropped = 0;
  const dialogTracker = createDialogTracker();
  let nextTabId = 0;
  let virtualDisplay;
  let context;
  let page;
  let viewport;
  let capture;
  let coordinateGeneration;
  let keyTarget;
  let generation = 0;
  let sequence;
  let localPreview;
  let busy = false;
  let launch;
  let closing;
  let contextClosed = false;
  let closed = false;
  function captureRequest() {
    const current = capture;
    if (!current) return;
    return (event) => {
      if (capture !== current) return;
      if (current.network.length < 48) current.network.push(event);
      else current.dropped++;
    };
  }

  const broker = enforceNetworkAllowlists
    ? createBroker({
        allowRequest,
        localOrigins,
        enforceNetworkAllowlists,
        signal: controller.signal,
        record: captureRequest,
      })
    : undefined;
  const directory = await mkdtemp(join(tempDir, "browser-")).catch(() => {
    broker?.close();
    throw new DriverError(
      "BROWSER_TEMP_DIR: Could not create a temporary profile.",
    );
  });

  async function disposeFocus({ focus, scriptMarker }) {
    try {
      if (scriptMarker) {
        await focus.evaluate((_, marker) => {
          Array.from(document.childNodes)
            .find((node) => node.nodeType === 8 && node.data === marker)
            ?.remove();
        }, scriptMarker);
      }
    } finally {
      await focus.dispose();
    }
  }

  async function clearTargets() {
    const handles = [...refs.values()];
    const target = keyTarget;
    refs.clear();
    ariaRefs = new Set();
    ariaGeneration = undefined;
    keyTarget = undefined;
    coordinateGeneration = undefined;
    await Promise.allSettled([
      ...handles.map((handle) => handle.dispose()),
      ...(target ? [disposeFocus(target)] : []),
    ]);
  }

  function selectPage(next) {
    if (page === next) return;
    page = next;
    generation++;
    void clearTargets();
  }

  function trackPage(next) {
    for (const existing of pages.values()) {
      if (existing === next) {
        selectPage(next);
        return;
      }
    }
    const id = ++nextTabId;
    pages.set(id, next);
    selectPage(next);
    next.on("framenavigated", (frame) => {
      if (page !== next || frame !== next.mainFrame()) return;
      generation++;
      void clearTargets();
      if (
        localPreview?.page === next &&
        !localPreview.pendingUrl &&
        URL.parse(frame.url())?.origin !== localPreview.origin
      )
        void clearLocalPreview().catch(() => {});
    });
    next.on("close", () => {
      pages.delete(id);
      if (page === next) selectPage([...pages.values()].at(-1));
    });
    next.on("console", (msg) => {
      const loc = msg.location();
      const entry = {
        seq: ++consoleSeq,
        ts: new Date().toISOString(),
        tabId: id,
        level: msg.type(),
        text: msg.text().slice(0, 8_000),
        ...(loc?.url
          ? {
              location: `${loc.url}:${loc.lineNumber ?? 0}:${loc.columnNumber ?? 0}`,
            }
          : {}),
      };
      if (consoleEntries.length >= CONSOLE_MAX_ENTRIES) {
        consoleEntries.shift();
        consoleDropped++;
      }
      consoleEntries.push(entry);
    });
    next.on("pageerror", (err) => {
      const entry = {
        seq: ++consoleSeq,
        ts: new Date().toISOString(),
        tabId: id,
        level: "pageerror",
        text: String(err?.stack || err?.message || err).slice(0, 8_000),
      };
      if (consoleEntries.length >= CONSOLE_MAX_ENTRIES) {
        consoleEntries.shift();
        consoleDropped++;
      }
      consoleEntries.push(entry);
    });
    next.on("dialog", (dialog) => {
      void dialogTracker.onDialog(id, dialog);
    });
    if (broker) return;
    next.on("download", (download) => {
      const entry = { name: download.suggestedFilename(), status: "pending" };
      latestDownload.set(next, entry);
      if (downloads.length === 64) downloads.shift();
      downloads.push(entry);
      void download.path().then(
        (path) => Object.assign(entry, { path, status: "completed" }),
        () => {
          entry.status = "failed";
        },
      );
    });
  }

  async function ensurePage() {
    if (page && !page.isClosed()) return page;
    const existing = context.pages().find((tab) => !tab.isClosed());
    if (existing) {
      trackPage(existing);
      return existing;
    }
    const created = await context.newPage();
    trackPage(created);
    return created;
  }

  function recordNativeRequests() {
    const requests = new WeakMap();
    context.on("request", (request) => {
      const record = captureRequest();
      if (!record) return;
      try {
        const { origin } = parseHttpUrl(request.url());
        requests.set(request, { record, origin, started: performance.now() });
      } catch {
        // Only record HTTP origins.
      }
    });
    function finish(request, status, outcome) {
      const pending = requests.get(request);
      if (!pending) return;
      requests.delete(request);
      const durationMs = Math.round(performance.now() - pending.started);
      pending.record({
        origin: pending.origin,
        method: request.method().slice(0, 16),
        status,
        ttfbMs: status === null ? null : durationMs,
        durationMs,
        outcome,
      });
    }
    context.on("response", (response) => {
      finish(response.request(), response.status(), "RESPONSE");
    });
    context.on("requestfailed", (request) => {
      const reason = request.failure()?.errorText;
      finish(
        request,
        null,
        /^NS_ERROR_[A-Z0-9_]+$/.test(reason) ? reason : "FAILED",
      );
    });
  }

  async function observeDocument(original, includeFocus = true) {
    const observedPage = page;
    const url = observedPage.url();
    const focus = await observedPage.evaluateHandle(
      (captureFocus) => (captureFocus ? document.activeElement : null),
      includeFocus,
    );
    const target = { generation: original, focus, url };
    if (
      original !== generation ||
      observedPage !== page ||
      observedPage.url() !== url
    ) {
      await disposeFocus(target).catch(() => {});
      throw new DriverError(
        "STALE_TARGET: Observe the current document again.",
      );
    }
    keyTarget = target;
  }

  function matchesNavigation(request) {
    return (
      sequence &&
      sequence.url === request.url() &&
      request.method() === "GET" &&
      request.isNavigationRequest() &&
      request.frame() === page?.mainFrame()
    );
  }

  function followNavigationRedirect(request, target, headers) {
    if (!target || target.method !== "GET" || !matchesNavigation(request)) {
      throw new BrokerError("REDIRECT_BLOCKED");
    }
    sequence.target = target.url;
    const redirectHeaders = {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Firefox does not intercept redirected channels, so synthesize the
      // navigation response headers a real 30x hop would carry. Cloudflare reads
      // sec-fetch-* to judge navigation authenticity.
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
      "sec-fetch-site": "cross-site",
      "sec-fetch-user": "?1",
      upgrade_insecure_requests: "1",
    };
    if (headers["set-cookie"])
      redirectHeaders["set-cookie"] = headers["set-cookie"];
    // Give the browser the permitted response cookies, then issue a new
    // navigation whose first request is routed.
    return { status: 200, headers: redirectHeaders, body: "<!doctype html>" };
  }

  async function routeLocalFile(route) {
    const request = route.request();
    const url = new URL(request.url());
    const preview = localPreview;
    if (url.origin !== preview?.origin || request.method() !== "GET")
      return route.abort("blockedbyclient");

    let frame;
    try {
      frame = request.frame();
    } catch {
      return route.abort("blockedbyclient");
    }
    const isInitialNavigation =
      url.href === preview.pendingUrl &&
      frame === preview.page.mainFrame() &&
      request.isNavigationRequest() &&
      !request.redirectedFrom();
    if (
      frame.page() !== preview.page ||
      (!isInitialNavigation &&
        URL.parse(frame.url())?.origin !== preview.origin &&
        URL.parse((await request.headerValue("referer")) ?? "")?.origin !==
          preview.origin)
    )
      return route.abort("blockedbyclient");

    const fileUrl = new URL("file:///");
    fileUrl.pathname = url.pathname;
    const file = await preview.read(fileUrl, controller.signal);
    if (localPreview !== preview) return route.abort("blockedbyclient");
    return route.fulfill({
      status: file ? 200 : 404,
      contentType: file?.contentType ?? "text/plain; charset=utf-8",
      body: file?.body ?? "Local file unavailable.",
      headers: {
        "cache-control": "no-store",
        "referrer-policy": "same-origin",
        "x-content-type-options": "nosniff",
        "x-frame-options": "SAMEORIGIN",
      },
    });
  }

  async function clearLocalPreview() {
    const preview = localPreview;
    localPreview = undefined;
    if (preview && !preview.page.isClosed())
      await preview.page.unroute(`${preview.origin}/**`, routeLocalFile);
  }

  async function start() {
    controller.signal.throwIfAborted();
    virtualDisplay = await startVirtualDisplay(controller.signal);
    controller.signal.throwIfAborted();
    const baseEnv = browserEnvironment(
      executable,
      directory,
      virtualDisplay.display,
      enforceNetworkAllowlists,
    );
    // Vary the claimed screen and render scale across sessions so screen-size and
    // DPR clustering do not group every session into one bucket.
    const screen = screenDraws[Math.floor(Math.random() * screenDraws.length)];
    const dpr =
      deviceScaleFactors[Math.floor(Math.random() * deviceScaleFactors.length)];
    viewport = {
      width: Math.min(screen.width, 1920),
      height: Math.min(screen.height, 1080),
    };
    let launchEnv = baseEnv;
    const modePrefs = broker ? restrictedPrefs : prefs;
    let launchPrefs = modePrefs;
    let launchArgs = [];
    try {
      const camou = await camoucatLaunchOptions({
        executable_path: executable,
        headless: false,
        virtual_display: virtualDisplay.display,
        os: "linux",
        geoip: false,
        main_world_eval: allowScripts,
        // Camoucat 0.5.11 runs humanization in the Playwright JS driver via
        // attachHumanize() below rather than inside Firefox C++.
        humanize: false,
        block_webrtc: !!broker,
        // Keep canvas_noise enabled so planRendering() never spawns an extra
        // unsandboxed hostGpu probe outside network-sandbox.
        canvas_noise: true,
        // Disable the bundled uBlock Origin addon so ad/popup filters never
        // block target=_blank tabs, local dev endpoints, or broker requests.
        exclude_addons: [DefaultAddons.UBO],
        screen: {
          min_width: screen.width,
          max_width: screen.width,
          min_height: screen.height,
          max_height: screen.height,
        },
        config: { "window.devicePixelRatio": dpr },
        firefox_user_prefs: modePrefs,
        env: baseEnv,
        i_know_what_im_doing: true,
      });
      launchEnv = { ...camou.env, ...baseEnv };
      launchPrefs = { ...(camou.firefoxUserPrefs ?? {}), ...modePrefs };
      launchArgs = Array.isArray(camou.args) ? camou.args : [];
    } catch (error) {
      // Do not hide fingerprint setup failures silently; fall back only after warning.
      console.warn(
        `[axiom-browser] camoucatLaunchOptions failed; falling back to base environment: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (allowScripts) {
        launchEnv = { ...baseEnv, CAMOU_CONFIG_1: '{"allowMainWorld":true}' };
      }
    }
    controller.signal.throwIfAborted();
    try {
      context = await firefox.launchPersistentContext(
        join(directory, "profile"),
        {
          executablePath: helper,
          args: launchArgs,
          env: launchEnv,
          firefoxUserPrefs: launchPrefs,
          headless: false,
          viewport,
          deviceScaleFactor: dpr,
          acceptDownloads: !broker,
          ...(!broker
            ? {
                downloadsPath: join(directory, "downloads"),
                ignoreHTTPSErrors,
              }
            : {}),
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          serviceWorkers: "allow",
          timeout: 12_000,
        },
      );
    } catch (error) {
      await stopVirtualDisplay(virtualDisplay);
      virtualDisplay = undefined;
      throw error;
    }
    controller.signal.throwIfAborted();
    // Attach myuri mouse humanization on real Playwright contexts so clicks and
    // hovers use natural trajectories while keeping keyboard/scroll fast and
    // reliable for large text inputs and bounded action timeouts.
    if (
      typeof context.pages === "function" &&
      context.pages().some((tab) => tab?.mouse && tab?.locator)
    ) {
      attachHumanize(
        context,
        { mouse: myuri(), keyboard: raw(), scroll: raw() },
        "linux",
        true,
      );
    }
    context.setDefaultTimeout(15_000);
    context.setDefaultNavigationTimeout(broker ? 20_000 : 45_000);
    if (broker) {
      await context.routeWebSocket("**/*", (socket) =>
        socket.close({ code: 1008, reason: "WebSockets are disabled" }),
      );
      await context.route("**/*", (route) =>
        broker.route(route, followNavigationRedirect, (request, code) => {
          if (matchesNavigation(request)) sequence.failure = code;
        }),
      );
    } else {
      recordNativeRequests();
    }
    trackPage(context.pages()[0] ?? (await context.newPage()));
    context.on("page", (next) => {
      if (broker && pages.size > 0) void next.close().catch(() => {});
      else trackPage(next);
    });
    context.on("close", () => {
      void close().catch(() => {});
    });
  }

  function onAbort() {
    void close().catch(() => {});
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  function close() {
    if (closed) return Promise.resolve();
    closing ??= Promise.resolve()
      .then(async () => {
        signal?.removeEventListener("abort", onAbort);
        controller.abort();
        broker?.close();
        capture = undefined;
        localPreview = undefined;
        await launch?.catch(() => {});
        try {
          if (!contextClosed) {
            await context?.close();
            contextClosed = true;
          }
          await stopVirtualDisplay(virtualDisplay);
          virtualDisplay = undefined;
          await clearTargets();
          await rm(directory, { recursive: true, force: true, maxRetries: 3 });
          closed = true;
        } catch (cause) {
          throw new DriverError(
            "BROWSER_CLOSE_FAILED: Camoucat could not clean up its session.",
            { cause },
          );
        }
      })
      .finally(() => {
        closing = undefined;
      });
    return closing;
  }

  function requirePageScope() {
    if (!broker || page.url() === "about:blank") return;
    const url = parseHttpUrl(page.url());
    if (localPreview?.page === page && localPreview.origin === url.origin)
      return;
    broker.authorize(url, "GET");
  }

  function navigationResult(url, response) {
    return { origin: url.origin, status: response?.status() ?? null };
  }

  function resolveGotoOptions(action) {
    const waitUntil = action?.waitUntil ?? "domcontentloaded";
    if (!validWaitUntil.has(waitUntil)) throw new DriverError("INVALID_ACTION");
    const gotoOptions = { waitUntil };
    if (action?.timeoutMs !== undefined) {
      if (
        !Number.isInteger(action.timeoutMs) ||
        action.timeoutMs < 1 ||
        action.timeoutMs > 300_000
      ) {
        throw new DriverError("INVALID_ACTION");
      }
      gotoOptions.timeout = action.timeoutMs;
    }
    return gotoOptions;
  }

  async function navigate(input, action) {
    let url = parseHttpUrl(input);
    const gotoOptions = resolveGotoOptions(action);
    await clearTargets();
    await clearLocalPreview();
    if (!broker) {
      const target = await ensurePage();
      const previousDownload = latestDownload.get(target);
      try {
        const response = await target.goto(url.href, gotoOptions);
        return navigationResult(new URL(target.url()), response);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !/Download is starting|NS_BINDING_ABORTED/i.test(error.message)
        ) {
          throw error;
        }
        if (latestDownload.get(target) === previousDownload) {
          await target
            .waitForEvent("download", { timeout: 1_000 })
            .catch(() => {
              throw error;
            });
        }
        return {
          origin: url.origin,
          status: null,
          download: latestDownload.get(target).name,
        };
      }
    }
    const visited = new Set();
    try {
      for (let count = 0; count <= 10; count++) {
        broker.authorize(url, "GET");
        if (visited.has(url.href)) break;
        visited.add(url.href);
        const navigation = { url: withoutFragment(url) };
        sequence = navigation;
        const target = await ensurePage();
        const response = await target
          .goto(url.href, gotoOptions)
          .catch((error) => {
            if (navigation.failure) throw new BrokerError(navigation.failure);
            throw error;
          });
        if (!navigation.target) {
          requirePageScope();
          return navigationResult(parseHttpUrl(page.url()), response);
        }
        url = navigation.target;
      }
      throw new DriverError(
        "REDIRECT_LIMIT: The browser reached its navigation redirect limit.",
      );
    } finally {
      sequence = undefined;
    }
  }

  async function navigateLocalFile(input, readLocalFile, action) {
    const file = new URL(input);
    const gotoOptions = resolveGotoOptions(action);
    const target = await ensurePage();
    // A private origin preserves relative URLs while the harness reads each file in scope.
    const url = new URL(`http://${randomUUID()}.axiom-files.invalid`);
    url.pathname = file.pathname;
    url.search = file.search;
    url.hash = file.hash;
    const preview = {
      origin: url.origin,
      page: target,
      pendingUrl: withoutFragment(url),
      read: readLocalFile,
    };
    await clearTargets();
    await clearLocalPreview();
    localPreview = preview;
    try {
      await target.route(`${preview.origin}/**`, routeLocalFile);
      const response = await target.goto(url.href, gotoOptions);
      return navigationResult(new URL(target.url()), response);
    } catch (error) {
      await clearLocalPreview().catch(() => {});
      throw error;
    } finally {
      preview.pendingUrl = undefined;
    }
  }

  async function read(action) {
    const { maxChars, depth, boxes } = action;
    if (!Number.isInteger(maxChars) || maxChars < 0)
      throw new DriverError("INVALID_MAX_CHARS");
    await clearTargets();
    const original = generation;
    try {
      const snapshot = await page.ariaSnapshot({
        mode: "ai",
        ...(Number.isInteger(depth) ? { depth } : {}),
        ...(boxes === true ? { boxes: true } : {}),
      });
      if (generation !== original) {
        throw new DriverError("STALE_TARGET: Read the current document again.");
      }
      const title = await page.title().catch(() => "");
      const url = page.url();
      ariaRefs = extractAriaRefs(snapshot);
      ariaGeneration = original;
      await observeDocument(original);
      await dialogTracker.settle();
      const recentDialogs = dialogTracker.snapshot(16);
      return {
        url,
        title,
        snapshot,
        ...(recentDialogs.length > 0 ? { dialogs: recentDialogs } : {}),
      };
    } catch (error) {
      await clearTargets();
      throw error;
    }
  }

  function resolveAriaLocator(ref, original) {
    if (
      typeof ref !== "string" ||
      !ref ||
      original !== generation ||
      ariaGeneration !== original ||
      !ariaRefs.has(ref)
    ) {
      throw new DriverError("STALE_TARGET: Read the current document again.");
    }
    return page.locator(`aria-ref=${ref}`);
  }

  async function useTarget(
    action,
    handle = refs.get(action.ref),
    original = generation,
  ) {
    if (handle) {
      if (
        !(await handle
          .evaluate(
            (node) =>
              node.isConnected &&
              node.ownerDocument === document &&
              !node.closest("[inert], [aria-hidden=true]"),
          )
          .catch(() => false)) ||
        !(await handle.isVisible().catch(() => false)) ||
        original !== generation
      ) {
        throw new DriverError("STALE_TARGET: Read the current document again.");
      }
      if (action.kind === "click") await handle.click();
      else {
        if (typeof action.text !== "string")
          throw new DriverError("INVALID_TEXT");
        await handle.fill(action.text);
      }
      return;
    }

    if (action.kind === "drag") {
      const source = resolveAriaLocator(action.sourceRef, original);
      const target = resolveAriaLocator(action.targetRef, original);
      try {
        await source.dragTo(target);
      } catch (error) {
        if (original !== generation) {
          throw new DriverError(
            "STALE_TARGET: Read the current document again.",
          );
        }
        throw new DriverError(
          `BROWSER_ACTION_FAILED: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }

    const locator = resolveAriaLocator(action.ref, original);
    try {
      switch (action.kind) {
        case "click":
          await locator.click();
          break;
        case "type":
          if (typeof action.text !== "string")
            throw new DriverError("INVALID_TEXT");
          await locator.fill(action.text);
          break;
        case "hover":
          await locator.hover();
          break;
        case "select":
          await locator.selectOption(action.values);
          break;
        case "upload":
          await locator.setInputFiles(action.paths);
          break;
        case "scroll":
          await locator.scrollIntoViewIfNeeded();
          break;
        default:
          throw new DriverError("INVALID_ACTION");
      }
    } catch (error) {
      if (error instanceof DriverError) throw error;
      if (
        original !== generation ||
        (error instanceof Error &&
          /not attached|detached|resolved to 0 elements|waiting for locator/i.test(
            error.message,
          ))
      ) {
        throw new DriverError("STALE_TARGET: Read the current document again.");
      }
      throw new DriverError(
        `BROWSER_ACTION_FAILED: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function checkPage({ origin, check }) {
    if (new URL(page.url()).origin !== origin) {
      return {
        ok: false,
        error: "CHECK_ORIGIN_CHANGED: The page left the preview origin.",
      };
    }
    await clearTargets();
    const original = generation;
    const timeout = 10_000;
    try {
      if (check.action === "click") {
        const target = await page
          .getByRole(check.role, { name: check.name, exact: true })
          .elementHandle({ timeout });
        try {
          await useTarget({ kind: "click" }, target, original);
        } finally {
          await target.dispose().catch(() => {});
        }
      } else {
        const target = page.locator(`css=${check.selector}`);
        await (
          check.action === "text"
            ? target.filter({ hasText: check.text })
            : target
        ).waitFor({ state: "visible", timeout });
        if (original !== generation) {
          return {
            ok: false,
            error: "STALE_TARGET: The document changed during the check.",
          };
        }
      }
      if (new URL(page.url()).origin !== origin) {
        return {
          ok: false,
          error: "CHECK_ORIGIN_CHANGED: The page left the preview origin.",
        };
      }
      return { ok: true };
    } catch (error) {
      if (error?.name === "TimeoutError") {
        return {
          ok: false,
          error:
            "CHECK_TIMEOUT: No matching visible element completed the step.",
        };
      }
      if (
        error instanceof Error &&
        /strict mode violation/i.test(error.message)
      ) {
        return {
          ok: false,
          error: "AMBIGUOUS_TARGET: The check matched more than one element.",
        };
      }
      throw error;
    }
  }

  async function evaluatePreset(source, args) {
    const script = source.replace(/;$/, "");
    return boundedResult(
      await page.evaluate(`(async () => {
      const args = ${JSON.stringify(args)};
      const entry = (${script}\n);
      const value = await (typeof entry === 'function' ? entry(args) : entry);
      ${serialize}
    })()`),
    );
  }

  async function preset(action) {
    const {
      index,
      maxRows,
      viewport: requestedViewport,
      targets,
    } = action.args ?? {};
    if (
      (index !== undefined &&
        (!Number.isInteger(index) || index < 0 || index > 256)) ||
      (maxRows !== undefined &&
        (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 200))
    ) {
      throw new DriverError("INVALID_PRESET_ARGS");
    }
    const script = scriptSource(action.script);
    if (requestedViewport !== undefined) {
      const { width, height } = requestedViewport;
      if (
        ![width, height].every(
          (value) => Number.isInteger(value) && value >= 120 && value <= 4_096,
        )
      ) {
        throw new DriverError("INVALID_PRESET_ARGS");
      }
      await clearTargets();
      await page.setViewportSize({ width, height });
      viewport = { width, height };
      requirePageScope();
    }
    return evaluatePreset(script, {
      index,
      maxRows,
      targets,
      expectedViewport: requestedViewport,
    });
  }

  async function runCode(code) {
    const activePage = await ensurePage();
    await clearTargets();

    const trimmed = code.trim().replace(/;+\s*$/, "");
    let fn;
    if (isFunctionExpressionCandidate(trimmed)) {
      try {
        const factory = new Function(`return (${trimmed}\n);`);
        const candidate = factory();
        if (typeof candidate === "function") fn = candidate;
      } catch {
        // Fall through to async function body compilation.
      }
    }
    if (!fn) {
      try {
        fn = new AsyncFunction("page", "context", code);
      } catch (err) {
        throw new DriverError(
          `INVALID_CODE: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    try {
      const returned = await fn(activePage, context);
      const currentPage = page && !page.isClosed() ? page : activePage;
      const vp = !currentPage.isClosed() ? currentPage.viewportSize() : null;
      if (vp) viewport = { width: vp.width, height: vp.height };
      return { value: toJsonSafe(returned), truncated: false };
    } catch (err) {
      if (err instanceof DriverError || err instanceof BrokerError) throw err;
      throw new DriverError(
        `CODE_EXECUTION_ERROR: ${err instanceof Error ? err.stack || err.message : String(err)}`,
      );
    } finally {
      await clearTargets();
    }
  }

  function readConsole(action) {
    const { level = "all", limit = 50, clear = false } = action;
    const filtered = consoleEntries.filter((entry) =>
      matchesConsoleLevel(entry.level, level),
    );
    const entries = filtered.slice(-limit);
    const total = filtered.length;
    const dropped = consoleDropped;
    if (clear) {
      consoleEntries.length = 0;
      consoleDropped = 0;
    }
    return { entries, total, dropped };
  }

  async function resizeViewport(width, height) {
    await clearTargets();
    await page.setViewportSize({ width, height });
    viewport = { width, height };
    return { width, height };
  }

  async function scrollPage(action) {
    if (action.ref !== undefined) {
      await useTarget(action);
      coordinateGeneration = undefined;
      const pos = await page
        .evaluate(() => ({
          x: Math.round(window.scrollX),
          y: Math.round(window.scrollY),
        }))
        .catch(() => null);
      return pos ? { ok: true, scrollX: pos.x, scrollY: pos.y } : { ok: true };
    }
    const amount = action.amount ?? 500;
    const dx =
      action.direction === "left"
        ? -amount
        : action.direction === "right"
          ? amount
          : 0;
    const dy =
      action.direction === "up"
        ? -amount
        : action.direction === "down" || !action.direction
          ? amount
          : 0;
    const before = await page
      .evaluate(() => ({ x: window.scrollX, y: window.scrollY }))
      .catch(() => ({ x: 0, y: 0 }));
    coordinateGeneration = undefined;
    await page.mouse.wheel(dx, dy);
    // Firefox applies smooth wheel scrolling asynchronously; wait briefly for
    // scrollX/scrollY to settle so follow-up reads or screenshots see it.
    const settled = await page
      .evaluate(
        (prev) =>
          new Promise((resolve) => {
            const started = performance.now();
            const deadline = started + 450;
            let moved = false;
            let stableFrames = 0;
            let lastX = window.scrollX;
            let lastY = window.scrollY;
            const step = () => {
              const now = performance.now();
              const x = window.scrollX;
              const y = window.scrollY;
              if (x !== prev.x || y !== prev.y) moved = true;
              if (x === lastX && y === lastY) stableFrames++;
              else stableFrames = 0;
              lastX = x;
              lastY = y;
              if (
                now >= deadline ||
                (moved && stableFrames >= 3) ||
                (!moved && now - started >= 180)
              ) {
                resolve({ x: Math.round(x), y: Math.round(y) });
                return;
              }
              requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
          }),
        before,
      )
      .catch(() => null);
    return settled
      ? { ok: true, scrollX: settled.x, scrollY: settled.y }
      : { ok: true };
  }

  async function waitForCondition(action, signal) {
    if (action.timeMs !== undefined) {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, action.timeMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      return { waited: true, timeMs: action.timeMs };
    }
    const timeout = action.timeoutMs ?? 10_000;
    try {
      if (action.text !== undefined) {
        await page
          .getByText(action.text)
          .first()
          .waitFor({ state: "visible", timeout });
        return { waited: true, matched: "text" };
      }
      if (action.textGone !== undefined) {
        await page
          .getByText(action.textGone)
          .first()
          .waitFor({ state: "hidden", timeout });
        return { waited: true, matched: "text_gone" };
      }
      if (action.selector !== undefined) {
        await page
          .locator(action.selector)
          .first()
          .waitFor({ state: action.state ?? "visible", timeout });
        return { waited: true, matched: "selector" };
      }
      throw new DriverError("INVALID_ACTION");
    } catch (error) {
      if (error instanceof DriverError) throw error;
      if (error?.name === "TimeoutError") {
        throw new DriverError(
          `WAIT_TIMEOUT: Condition not met within ${timeout}ms.`,
        );
      }
      throw new DriverError(
        `BROWSER_ACTION_FAILED: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function handleDialogAction(action) {
    await dialogTracker.settle();
    if (action.accept !== undefined) {
      dialogTracker.arm(action.accept, action.promptText);
    }
    const recorded = dialogTracker.snapshot();
    if (action.clearHistory) dialogTracker.clear();
    return { armed: dialogTracker.getArmed(), dialogs: recorded };
  }

  async function navigateHistoryAction(action) {
    await clearTargets();
    let response = null;
    if (action.action === "back") {
      response = await page.goBack({ waitUntil: "domcontentloaded" });
    } else if (action.action === "forward") {
      response = await page.goForward({ waitUntil: "domcontentloaded" });
    } else if (action.action === "reload") {
      response = await page.reload({ waitUntil: "domcontentloaded" });
    } else {
      throw new DriverError("INVALID_ACTION");
    }
    requirePageScope();
    const url = page.url();
    return {
      url,
      origin: URL.parse(url)?.origin ?? null,
      status: response?.status() ?? null,
    };
  }

  function startCapture(source) {
    capture = { script: scriptSource(source), network: [], dropped: 0 };
    return { capturing: true };
  }

  async function readCapture(stop) {
    if (!capture)
      return { capturing: false, network: [], performance: null, dropped: 0 };
    const current = capture;
    try {
      const metrics = await evaluatePreset(current.script, {});
      return {
        capturing: !stop,
        performance: performanceResult(metrics, (url, method) =>
          broker?.authorize(url, method),
        ),
        network: [...current.network],
        dropped: current.dropped,
      };
    } finally {
      if (stop) capture = undefined;
    }
  }

  async function dispatch(action, signal) {
    if (action.kind === "run_code") return runCode(action.code);
    if (action.kind === "navigate" && action.readLocalFile)
      return navigateLocalFile(action.url, action.readLocalFile, action);
    if (action.kind === "navigate") return navigate(action.url, action);
    if (!broker && action.kind === "downloads") return { downloads };
    if (!broker && action.kind === "tabs") {
      if (action.id !== undefined) {
        const selected = pages.get(action.id);
        if (!selected) throw new DriverError("TAB_NOT_FOUND");
        selectPage(selected);
      }
      return {
        tabs: await Promise.all(
          [...pages].map(async ([id, tab]) => ({
            id,
            active: tab === page,
            origin: URL.parse(tab.url())?.origin ?? null,
            title: (await tab.title().catch(() => "")).slice(0, 512),
          })),
        ),
      };
    }
    if (!page) throw new DriverError("BROWSER_CLOSED");
    requirePageScope();
    if (action.kind === "read") return read(action);
    if (action.kind === "console") return readConsole(action);
    if (action.kind === "resize")
      return resizeViewport(action.width, action.height);
    if (action.kind === "wait") return waitForCondition(action, signal);
    if (action.kind === "handle_dialog") return handleDialogAction(action);
    if (action.kind === "navigate_history")
      return navigateHistoryAction(action);
    if (action.kind === "check") return checkPage(action);
    if (action.kind === "screenshot") {
      if (action.origin && new URL(page.url()).origin !== action.origin)
        throw new DriverError("CHECK_ORIGIN_CHANGED");
      await clearTargets();
      const original = generation;
      const bytes = await page.screenshot({
        type: "png",
        scale: "css",
        timeout: 15_000,
      });
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      if (
        original !== generation ||
        width !== viewport.width ||
        height !== viewport.height
      ) {
        throw new DriverError("STALE_TARGET: Take a new viewport screenshot.");
      }
      await observeDocument(original);
      coordinateGeneration = original;
      return { bytes, width, height };
    }
    if (action.kind === "preset") return preset(action);
    if (action.kind === "capture_start")
      return startCapture(action.performanceScript);
    if (action.kind === "capture_read") return readCapture(action.stop);
    switch (action.kind) {
      case "click":
      case "type":
      case "hover":
      case "select":
      case "drag":
      case "upload":
        await useTarget(action);
        break;
      case "scroll":
        return await scrollPage(action);
      case "click_at":
        if (
          coordinateGeneration !== generation ||
          !Number.isFinite(action.x) ||
          !Number.isFinite(action.y) ||
          action.x < 0 ||
          action.x >= viewport.width ||
          action.y < 0 ||
          action.y >= viewport.height
        ) {
          throw new DriverError(
            "STALE_TARGET: Use coordinates from the current viewport screenshot.",
          );
        }
        await page.mouse.click(action.x, action.y);
        break;
      case "press": {
        if (
          typeof action.key !== "string" ||
          !action.key.trim() ||
          action.key.length > 128 ||
          /[\x00-\x1f\x7f]/.test(action.key)
        ) {
          throw new DriverError("INVALID_KEY");
        }
        const target = keyTarget;
        if (!target || target.generation !== generation) {
          throw new DriverError(
            "STALE_TARGET: Observe the current keyboard focus again.",
          );
        }
        await page.keyboard.press(action.key);
        break;
      }
      default:
        throw new DriverError("INVALID_ACTION");
    }
    return { ok: true };
  }

  async function run(action, operationSignal) {
    if (closing || controller.signal.aborted || page?.isClosed())
      throw new DriverError("BROWSER_CLOSED");
    if (busy) throw new DriverError("BROWSER_BUSY");
    const customCode = action.kind === "run_code";
    if (customCode) {
      if (!allowScripts)
        throw new DriverError(
          "METHOD_DISABLED: Playwright code execution is disabled.",
        );
      if (
        typeof action.code !== "string" ||
        !action.code.trim() ||
        !Number.isInteger(action.timeoutMs) ||
        action.timeoutMs < 1 ||
        action.timeoutMs > 600_000
      ) {
        throw new DriverError(
          "INVALID_CODE: Supply valid Playwright code and timeout.",
        );
      }
    }
    busy = true;
    const timeoutMs = customCode
      ? action.timeoutMs
      : action.kind === "wait"
        ? Math.max(
            actionTimeout,
            (action.timeMs ?? action.timeoutMs ?? 15_000) + 5_000,
          )
        : action.kind === "navigate" || action.kind === "navigate_history"
          ? Math.max(actionTimeout, (action.timeoutMs ?? 45_000) + 5_000)
          : actionTimeout;
    const launchTimeout = AbortSignal.timeout(actionTimeout);
    const launchSignal = AbortSignal.any([
      controller.signal,
      launchTimeout,
      ...(operationSignal ? [operationSignal] : []),
    ]);
    let dispatched = false;
    let actionAbortTimeout;
    let actionSignal;
    try {
      launch ??= start().catch((cause) => {
        throw new DriverError(
          "BROWSER_START_FAILED: Camoucat could not start.",
          { cause },
        );
      });
      await awaitWithSignal(launch, launchSignal);
      actionAbortTimeout = AbortSignal.timeout(timeoutMs);
      actionSignal = AbortSignal.any([
        controller.signal,
        actionAbortTimeout,
        ...(operationSignal ? [operationSignal] : []),
      ]);
      actionSignal.throwIfAborted();
      dispatched = true;
      return await awaitWithSignal(
        dispatch(action, actionSignal),
        actionSignal,
      );
    } catch (error) {
      const activeSignal = dispatched ? actionSignal : launchSignal;
      const activeTimeout = dispatched ? actionAbortTimeout : launchTimeout;
      if (
        activeSignal?.aborted ||
        (customCode &&
          dispatched &&
          error instanceof DriverError &&
          error.message.startsWith("EFFECT_UNKNOWN:"))
      ) {
        await close();
        if (customCode && dispatched)
          throw new DriverError(
            "EFFECT_UNKNOWN: The code may have changed the page before the session closed.",
          );
        throw new DriverError(
          activeTimeout?.aborted
            ? "TIMEOUT: The browser action expired and its session was closed."
            : "ABORTED: The browser action was cancelled and its session was closed.",
        );
      }
      if (error instanceof DriverError || error instanceof BrokerError)
        throw error;
      throw new DriverError(
        `BROWSER_ACTION_FAILED: ${error instanceof Error ? error.message : "The browser action could not be completed."}`,
      );
    } finally {
      busy = false;
    }
  }

  return { run, close };
}
