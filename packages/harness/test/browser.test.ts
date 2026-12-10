import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import {
  isWritablePermission,
  type ToolContext,
  type ToolResult,
} from "@axiom/core";
import {
  createBrowserExtension,
  type BrowserDriver,
  type BrowserDriverAction,
} from "../src/browser/index.ts";
import { ExtensionHost } from "../src/extensions/host.ts";
import { WebAccess } from "../src/tools/web/web_access.ts";
import { deferred } from "./helpers.ts";

const origin = "https://example.test";
const url = `${origin}/page`;
const ref = "driver:ref/1";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);
const page = {
  text: "A page",
  title: "Example",
  elements: [{ ref, role: "textbox", label: "Name" }],
};
const screenshot = { bytes: png, width: 1, height: 1 };
const defaultResponses = {
  navigate: { ok: true },
  read: page,
  screenshot,
  click: { ok: true },
  check: { ok: true },
  click_at: { ok: true },
  type: { ok: true },
  press: { ok: true },
  hover: { ok: true },
  select: { ok: true },
  drag: { ok: true },
  scroll: { ok: true },
  upload: { ok: true },
  resize: { width: 390, height: 844 },
  wait: { waited: true, matched: "text" },
  handle_dialog: { armed: null, dialogs: [] },
  navigate_history: { url, origin, status: 200 },
  console: { entries: [], total: 0, dropped: 0 },
  tabs: { tabs: [{ id: 1, active: true, origin, title: page.title }] },
  downloads: { downloads: [] },
  preset: { entries: [] },
  capture_start: { capturing: true },
  capture_read: { entries: [{ duration: 4 }] },
  run_code: { value: { title: "Example" }, truncated: false },
};

async function fixture(
  t: TestContext,
  origins: readonly string[] = [origin, "http://localhost:4173"],
  allowScripts = false,
  enforceNetworkAllowlists = true,
  supportsVisualStylePreset = false,
  options: {
    supportsRunCode?: boolean;
    supportsAriaSnapshot?: boolean;
    supportsExtendedInteractions?: boolean;
  } = {},
) {
  const installDir = await mkdtemp(
    path.join(os.tmpdir(), "axiom-browser-test-"),
  );
  const executablePath = path.join(installDir, "fake browser");
  await writeFile(
    path.join(installDir, "browser-path.txt"),
    `${executablePath}\n`,
  );
  const checked: Parameters<BrowserDriver["checkDriver"]>[0][] = [];
  const opened: Parameters<BrowserDriver["createDriver"]>[0][] = [];
  const calls: BrowserDriverAction[] = [];
  const state = {
    loads: 0,
    closes: 0,
    sessionId: "first",
    images: true,
    actions: false,
    run: (action: BrowserDriverAction, _signal?: AbortSignal): unknown =>
      defaultResponses[action.kind],
    onCreate: async (_signal?: AbortSignal) => {},
    onClose: () => {},
  };
  const driver: BrowserDriver = {
    supportsRunCode: options.supportsRunCode ?? allowScripts,
    supportsAriaSnapshot: options.supportsAriaSnapshot ?? false,
    supportsExtendedInteractions: options.supportsExtendedInteractions ?? false,
    supportsChecks: true,
    supportsVisualStylePreset,
    supportsOptionalNetworkAllowlists: true,
    supportsNativeBrowsing: true,
    supportsLocalFiles: true,
    checkDriver: (options) => {
      checked.push(options);
    },
    async createDriver(options) {
      opened.push(options);
      await state.onCreate(options.signal);
      return {
        run(action, signal) {
          calls.push(action);
          return state.run(action, signal);
        },
        close() {
          state.closes++;
          state.onClose();
        },
      };
    },
  };
  const browser = createBrowserExtension({
    installDir,
    origins,
    defaultEnabled: true,
    allowScripts,
    enforceNetworkAllowlists,
    getSessionId: () => state.sessionId,
    imagesEnabled: () => state.images,
    actionsAllowed: () => state.actions,
    loadDriver: (dir) => {
      assert.equal(dir, installDir);
      state.loads++;
      return driver;
    },
  });
  t.after(async () => {
    try {
      await browser.close();
    } finally {
      await rm(installDir, { recursive: true, force: true });
    }
  });
  const host = new ExtensionHost([browser.extension]);
  const ctx: ToolContext = {
    connectedDirs: [installDir],
    tempDir: installDir,
    turn: 1,
  };
  async function enable(sessionHost = host) {
    await sessionHost.setEnabled("browser-camoucat", true);
    const { registry } = sessionHost.snapshot();
    const call = async (
      operation: string,
      args: object = {},
      signal?: AbortSignal,
    ) =>
      (
        await registry.execute(`browser_${operation}`, JSON.stringify(args), {
          ...ctx,
          signal,
        })
      ).result;
    const observe = async () =>
      json<{ observation_id: string }>(await call("read_page")).observation_id;
    return { registry, call, observe };
  }
  return {
    browser,
    host,
    state,
    checked,
    opened,
    calls,
    enable,
    executablePath,
    installDir,
  };
}

function json<T>(result: ToolResult): T {
  assert.equal(result.isError, undefined, String(result.content));
  assert.equal(typeof result.content, "string");
  return JSON.parse(result.content as string) as T;
}

function error(result: ToolResult, pattern: RegExp): void {
  assert.equal(result.isError, true, String(result.content));
  assert.match(String(result.content), pattern);
}

test("registers ordinary serial tools, checks the installation, and brokers only configured origins", async (t) => {
  const grants = [origin.toUpperCase(), "http://localhost:4173"];
  const f = await fixture(t, grants);
  grants.push("https://denied.test");
  assert.deepEqual(f.host.defaultIds(), ["browser-camoucat"]);
  assert.deepEqual(f.host.snapshot().registry.getDefinitions(), []);
  assert.equal(f.state.loads, 0);
  const { registry, call } = await f.enable();
  assert.deepEqual(f.checked, [
    { executablePath: f.executablePath, enforceNetworkAllowlists: true },
  ]);
  const tools = registry.getDefinitions().map(({ name }) => name);
  assert.deepEqual(tools, [
    "browser_capabilities",
    "browser_navigate",
    "browser_close",
    "browser_read_page",
    "browser_screenshot",
    "browser_click",
    "browser_click_at",
    "browser_type",
    "browser_press",
    "browser_run_preset",
    "browser_start_capture",
    "browser_read_capture",
    "browser_run_checks",
  ]);
  assert.ok(tools.every((name) => !registry.isParallelSafe(name)));
  assert.deepEqual(json(await call("capabilities")), {
    driver: "browser-camoucat",
    network_allowlists_enabled: true,
    authorized_origins: [origin, "http://localhost:4173"],
    authorized_origin_count: 2,
    actions_allowed: false,
    tabs: false,
    downloads: false,
    local_files: true,
    screenshots: true,
    checks: true,
    presets: ["document-outline", "visible-table", "performance-observer"],
    performance_capture: true,
    aria_snapshot: false,
    run_code: false,
    console: false,
    extended_interactions: false,
    human_takeover: false,
  });
  error(await call("read_page"), /BROWSER_CLOSED/);
  for (const target of [
    "https://denied.test/",
    "http://example.test/",
    "https://example.test:444/",
    "https://sub.example.test/",
  ]) {
    error(await call("navigate", { url: target }), /URL_NOT_AUTHORIZED/);
  }
  for (const target of [
    "file://remote.invalid/private",
    "data:text/html,x",
    "/relative",
    "https://credentials@example.test/",
  ]) {
    error(await call("navigate", { url: target }), /INVALID_URL/);
  }
  assert.equal(f.opened.length, 0);
  const firstTurn = new AbortController();
  assert.deepEqual(
    json(await call("navigate", { url: `${url}#section` }, firstTurn.signal)),
    { ok: true },
  );
  firstTurn.abort();
  assert.equal(f.opened[0]?.signal?.aborted, false);
  assert.deepEqual(f.calls, [{ kind: "navigate", url: `${url}#section` }]);
  assert.equal(f.opened[0]?.tempDir, f.installDir);
  assert.equal(f.opened[0]?.executablePath, f.executablePath);
  assert.deepEqual(f.opened[0]?.localOrigins, [
    origin,
    "http://localhost:4173",
  ]);
  const broker = f.opened[0]!.allowRequest;
  assert.ok(broker(`${origin}/subresource.js`, "GET"));
  assert.ok(broker(new URL("http://localhost:4173/redirect"), "HEAD"));
  assert.equal(broker("https://denied.test/redirect", "GET"), false);
  assert.equal(broker("http://localhost:4174/subresource.js", "GET"), false);
  assert.equal(broker("ws://localhost:4173/socket", "GET"), false);
  assert.equal(broker(`${origin}/form`, "POST"), false);
  f.state.actions = true;
  assert.ok(broker(`${origin}/form`, "POST"));
  assert.equal(broker(`${origin}/tunnel`, "CONNECT"), false);
  await f.browser.close();
  assert.equal(broker(url, "GET"), false);
  assert.equal(f.state.closes, 1);
});

test("browser checks run once in order, report the failed step, and enforce access before navigation", async (t) => {
  const f = await fixture(t);
  const { call } = await f.enable();
  const steps = [
    { action: "visible", selector: "canvas" },
    { action: "click", role: "button", name: "Reset" },
    { action: "text", selector: "#status", text: "Ready" },
  ];
  error(
    await call("run_checks", { url: "https://denied.test", steps }),
    /URL_NOT_AUTHORIZED/,
  );
  error(
    await call("run_checks", { url: origin, steps }),
    /ACTION_NOT_AUTHORIZED/,
  );
  error(
    await call("run_checks", {
      url: origin,
      steps: [{ action: "text", selector: "#status" }],
    }),
    /INVALID_ARGUMENTS/,
  );
  assert.equal(f.calls.length, 0);
  f.state.actions = true;
  f.state.run = (action) => {
    if (action.kind === "navigate") return { origin, status: 200 };
    if (action.kind === "check" && action.check.action === "text") {
      return { ok: false, error: "CHECK_TIMEOUT: Expected Ready." };
    }
    return defaultResponses[action.kind];
  };
  const failed = await call("run_checks", {
    url: origin,
    steps: [...steps, steps[0]!],
  });
  assert.equal(failed.isError, true);
  assert.ok(Array.isArray(failed.content));
  const [info, image] = failed.content;
  assert.ok(info?.kind === "text" && image?.kind === "image");
  const result = JSON.parse(info.text);
  assert.equal(result.completed, 2);
  assert.equal(result.failed_step, 3);
  assert.match(result.failure, /CHECK_TIMEOUT/);
  assert.deepEqual(
    f.calls.map(({ kind }) => kind),
    ["navigate", "check", "check", "check", "screenshot"],
  );
  f.state.run = (action) =>
    action.kind === "navigate"
      ? { origin, status: 200 }
      : defaultResponses[action.kind];
  const success = await call("run_checks", { url: origin, steps });
  assert.deepEqual(json(success), { ok: true, completed: 3, total: 3 });
  assert.equal(f.opened.length, 1);
});

test("activation validates the installed executable path before importing its driver", async (t) => {
  const installDir = await mkdtemp(
    path.join(os.tmpdir(), "axiom-browser-install-test-"),
  );
  t.after(() => rm(installDir, { recursive: true, force: true }));
  const browserPath = path.join(installDir, "browser-path.txt");
  await writeFile(browserPath, "relative/path\n");
  await writeFile(
    path.join(installDir, "index.mjs"),
    [
      "export const supportsOptionalNetworkAllowlists = true;",
      "export function checkDriver({ executablePath }) {",
      "  if (!executablePath.endsWith('fake-bin')) throw new Error('unexpected executable');",
      "}",
      "export function createDriver() { throw new Error('browser opened during activation'); }",
    ].join("\n"),
  );
  const { extension } = createBrowserExtension({
    installDir,
    getSessionId: () => "first",
    imagesEnabled: () => false,
    actionsAllowed: () => false,
  });
  const host = new ExtensionHost([extension]);
  await assert.rejects(host.setEnabled(extension.id, true), (error: Error) => {
    assert.ok(error.cause instanceof Error);
    assert.match(error.cause.message, /absolute executable path/);
    return true;
  });
  assert.deepEqual(host.enabledIds(), []);
  await writeFile(browserPath, path.join(installDir, "fake-bin"));
  await host.setEnabled(extension.id, true);
  assert.deepEqual(host.enabledIds(), [extension.id]);
});

test("an empty browser grant cannot start navigation or performance capture", async (t) => {
  const f = await fixture(t, []);
  const { call } = await f.enable();
  error(await call("navigate", { url }), /URL_NOT_AUTHORIZED/);
  error(await call("start_capture"), /URL_NOT_AUTHORIZED/);
  assert.deepEqual(f.opened, []);
});

test("browser navigation reads local files and assets within the current scope without a network grant", async (t) => {
  const f = await fixture(t, []);
  const { call } = await f.enable();
  const file = pathToFileURL(path.join(f.installDir, "preview page.html"));
  const css = new URL("style.css", file);
  const link = new URL("outside.html", file);
  await writeFile(file, "<h1>Preview</h1>");
  await writeFile(css, "body { color: red }");
  await symlink(path.dirname(f.installDir), link);
  const escaped = new URL("outside.html/unavailable.html", file);
  error(await call("navigate", { url: escaped.href }), /FILE_NOT_AUTHORIZED/);
  assert.equal(f.opened.length, 0);

  json(await call("navigate", { url: `${file.href}#heading` }));
  const action = f.calls[0];
  assert.equal(action?.kind, "navigate");
  assert.equal(action.url, `${file.href}#heading`);
  assert.ok(action.readLocalFile);
  const html = await action.readLocalFile(file);
  assert.equal(html?.body.toString(), "<h1>Preview</h1>");
  assert.equal(html?.contentType, "text/html; charset=utf-8");
  assert.equal(
    (await action.readLocalFile(css))?.body.toString(),
    "body { color: red }",
  );
  assert.equal(await action.readLocalFile(escaped), undefined);
  assert.equal(f.opened[0]?.allowRequest(url, "GET"), false);
});

test("bypass browser sessions inherit unrestricted navigation and keep per-session observations", async (t) => {
  t.mock.property(process, "env", {
    ...process.env,
    AXIOM_NETWORK_ALLOWLISTS: "1",
  });
  const permission = "bypass-permissions";
  const access = new WebAccess().forPermission(permission);
  const f = await fixture(t, [], true, access.enforceNetworkAllowlists);
  f.state.actions = isWritablePermission(permission);
  const child = f.browser.forSession({
    getSessionId: () => "child",
    imagesEnabled: () => false,
    actionsAllowed: () => isWritablePermission(permission),
  });
  t.after(() => child.close());
  const parentTools = await f.enable();
  const childTools = await f.enable(new ExtensionHost([child.extension]));
  const redirected = "http://other.test:8080";
  f.state.run = (action) =>
    action.kind === "navigate"
      ? { origin: redirected, status: 200 }
      : defaultResponses[action.kind];
  for (const { call, observe } of [parentTools, childTools]) {
    const capabilities = json<{
      network_allowlists_enabled: boolean;
      actions_allowed: boolean;
      run_code: boolean;
    }>(await call("capabilities"));
    assert.equal(capabilities.network_allowlists_enabled, false);
    assert.equal(capabilities.actions_allowed, true);
    assert.equal(capabilities.run_code, true);
    json(await call("start_capture"));
    const driver = f.opened.at(-1)!;
    assert.equal(driver.enforceNetworkAllowlists, false);
    assert.equal(driver.allowScripts, true);
    assert.equal(driver.ignoreHTTPSErrors, undefined);
    assert.ok(driver.allowRequest(url, "GET"));
    assert.ok(driver.allowRequest(new URL(redirected), "GET"));
    assert.ok(driver.allowRequest(`${redirected}/form`, "POST"));
    for (const invalid of [
      "data:text/plain,hello",
      "https://user:secret@example.test/",
    ]) {
      assert.equal(driver.allowRequest(invalid, "GET"), false);
      error(await call("navigate", { url: invalid }), /INVALID_URL/);
    }
    const navigation = json<{ origin: string }>(
      await call("navigate", { url }),
    );
    assert.equal(navigation.origin, redirected);
    assert.deepEqual(
      json(await call("run_code", { code: "async (p) => p.title()" })),
      defaultResponses.run_code,
    );
    json(await call("click", { observation_id: await observe(), ref }));
    const steps = [{ action: "click", role: "button", name: "Reset" }];
    error(await call("run_checks", { url, steps }), /CHECK_NAVIGATION_FAILED/);
    assert.deepEqual(
      json(await call("run_checks", { url: redirected, steps })),
      { ok: true, completed: 1, total: 1 },
    );
  }
  assert.deepEqual(f.checked, [
    { executablePath: f.executablePath, enforceNetworkAllowlists: false },
  ]);
  assert.equal(f.opened.length, 2);
  error(await childTools.call("screenshot"), /IMAGES_DISABLED/);
  const observation_id = await parentTools.observe();
  error(
    await childTools.call("click", { observation_id, ref }),
    /STALE_TARGET/,
  );
  await child.close();
  assert.equal(f.opened[1]!.allowRequest(url, "GET"), false);
  assert.equal(f.opened[0]!.allowRequest(url, "GET"), true);
  json(await parentTools.call("click", { observation_id, ref }));
  assert.equal(new WebAccess().enforceNetworkAllowlists, true);
});

test("bypassing network allowlists respects an explicit opt-out of Playwright code execution", async (t) => {
  const access = new WebAccess([], true).forPermission("bypass-permissions");
  const f = await fixture(t, [], false, access.enforceNetworkAllowlists);
  f.state.actions = true;
  const { registry, call } = await f.enable();
  assert.equal(
    json<{ run_code: boolean }>(await call("capabilities")).run_code,
    false,
  );
  assert.ok(
    !registry
      .getDefinitions()
      .some(
        ({ name }) =>
          name === "browser_run_code" || name === "browser_run_script",
      ),
  );
  json(await call("navigate", { url }));
  assert.deepEqual(f.calls, [{ kind: "navigate", url }]);
  assert.equal(f.opened[0]?.allowScripts, undefined);
});

test("disabling network allowlists permits navigation and input in a read-only workspace", async (t) => {
  const f = await fixture(t, [], true, false);
  const { call, observe } = await f.enable();
  const capabilities = json<{
    network_allowlists_enabled: boolean;
    actions_allowed: boolean;
    run_code: boolean;
    tabs: boolean;
    downloads: boolean;
  }>(await call("capabilities"));
  assert.equal(capabilities.network_allowlists_enabled, false);
  assert.deepEqual(f.checked, [
    { executablePath: f.executablePath, enforceNetworkAllowlists: false },
  ]);
  assert.equal(capabilities.actions_allowed, true);
  assert.equal(capabilities.run_code, false);
  assert.equal(capabilities.tabs, true);
  assert.equal(capabilities.downloads, true);
  json(await call("start_capture"));
  json(await call("navigate", { url: "http://localhost:4174/page" }));
  json(await call("navigate", { url }));
  const driver = f.opened[0]!;
  assert.equal(driver.enforceNetworkAllowlists, false);
  assert.equal(
    driver.allowRequest("https://sub.example.test/redirect", "POST"),
    true,
  );
  const observation_id = await observe();
  assert.deepEqual(json(await call("click", { observation_id, ref })), {
    ok: true,
  });
  assert.deepEqual(json(await call("tabs", { id: 1 })), defaultResponses.tabs);
  assert.deepEqual(json(await call("downloads")), defaultResponses.downloads);
  error(
    await call("navigate", { url: "file:///private" }),
    /FILE_NOT_AUTHORIZED/,
  );
  await f.browser.close();
  assert.equal(driver.allowRequest(url, "GET"), false);
});

test("bounds page observations and reuses the latest observation across same-document input", async (t) => {
  const f = await fixture(t);
  const { call, observe } = await f.enable();
  await call("navigate", { url });
  const first = await observe();
  assert.match(first, /^[0-9a-f-]{36}$/);
  error(
    await call("click", { observation_id: first, ref }),
    /ACTION_NOT_AUTHORIZED/,
  );
  assert.equal(f.calls.length, 2);

  f.state.actions = true;
  const second = await observe();
  assert.notEqual(first, second);
  error(await call("click", { observation_id: first, ref }), /STALE_TARGET/);
  error(
    await call("click", { observation_id: second, ref: "invented" }),
    /STALE_TARGET/,
  );
  assert.deepEqual(json(await call("click", { observation_id: second, ref })), {
    ok: true,
  });
  // Reusing the same observation_id within the same document succeeds for sequential input.
  error(
    await call("type", { observation_id: second, ref, text: "\ud800" }),
    /INVALID_ARGUMENTS/,
  );
  await call("type", { observation_id: second, ref, text: "Mañana 🌤" });
  error(
    await call("press", { observation_id: second, key: "\u0007" }),
    /INVALID_ARGUMENTS/,
  );
  await call("press", { observation_id: second, key: "Control+L" });
  await call("press", { observation_id: second, key: "Enter" });
  // Navigating invalidates the prior observation_id.
  await call("navigate", { url });
  error(await call("click", { observation_id: second, ref }), /STALE_TARGET/);
  assert.deepEqual(
    f.calls.filter(({ kind }) => ["click", "type", "press"].includes(kind)),
    [
      { kind: "click", ref },
      { kind: "type", ref, text: "Mañana 🌤" },
      { kind: "press", key: "Control+L" },
      { kind: "press", key: "Enter" },
    ],
  );

  f.state.run = (action) =>
    action.kind === "read"
      ? {
          title: "t".repeat(1_000),
          text: "long page",
          elements: Array.from({ length: 40 }, (_, i) => ({
            ref: `ref${i}`,
            label: "l".repeat(300),
            role: "r".repeat(80),
          })),
        }
      : defaultResponses[action.kind];
  const reported = await call("read_page", { max_chars: 4 });
  const bounded = json<
    typeof page & { observation_id: string; truncated: boolean }
  >(reported);
  assert.equal(reported.truncated, true);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.text, "long");
  assert.equal(bounded.title.length, 512);
  assert.equal(bounded.elements.length, 40);
  assert.deepEqual(bounded.elements[0], {
    ref: "ref0",
    label: "l".repeat(256),
    role: "r".repeat(64),
  });
  assert.deepEqual(f.calls.at(-1), { kind: "read", maxChars: 4 });
  assert.deepEqual(
    json(
      await call("click", {
        observation_id: bounded.observation_id,
        ref: "ref39",
      }),
    ),
    { ok: true },
  );
  await call("navigate", { url });
  error(
    await call("click", {
      observation_id: bounded.observation_id,
      ref: "ref0",
    }),
    /STALE_TARGET/,
  );
});

test("returns a screenshot image with viewport metadata and refuses stale or out-of-bounds coordinates", async (t) => {
  const f = await fixture(t);
  const { call, observe } = await f.enable();
  await call("navigate", { url });
  const readId = await observe();
  f.state.images = false;
  error(await call("screenshot"), /IMAGES_DISABLED/);
  assert.equal(f.calls.length, 2);
  f.state.images = true;
  const shot = await call("screenshot");
  assert.ok(Array.isArray(shot.content));
  const [text, image] = shot.content;
  assert.equal(text?.kind, "text");
  assert.equal(image?.kind, "image");
  assert.equal(image.mimeType, "image/png");
  assert.equal(image.payload.kind, "inline");
  assert.equal(image.payload.data, png.toString("base64"));
  const id = shot.meta?.observation_id;
  assert.equal(typeof id, "string");
  assert.notEqual(id, readId);
  assert.deepEqual(JSON.parse(text.text), shot.meta);
  assert.deepEqual(shot.meta, {
    observation_id: id,
    width: 1,
    height: 1,
    coordinate_space: "viewport_css_pixels",
    mimeType: "image/png",
    bytes: png.length,
  });

  error(
    await call("click_at", { observation_id: id, x: 0, y: 0 }),
    /ACTION_NOT_AUTHORIZED/,
  );
  f.state.actions = true;
  error(
    await call("click_at", { observation_id: readId, x: 0, y: 0 }),
    /STALE_TARGET/,
  );
  error(
    await call("click_at", { observation_id: id, x: 1, y: 0 }),
    /INVALID_COORDINATES/,
  );
  assert.equal(f.calls.filter(({ kind }) => kind === "click_at").length, 0);
  f.state.run = (action) => {
    if (action.kind === "click_at")
      throw new Error("STALE_TARGET: The viewport changed.");
    return defaultResponses[action.kind];
  };
  error(
    await call("click_at", { observation_id: id, x: 0, y: 0 }),
    /STALE_TARGET/,
  );
  assert.deepEqual(f.calls.slice(-2), [
    { kind: "screenshot" },
    { kind: "click_at", x: 0, y: 0 },
  ]);
  error(
    await call("click_at", { observation_id: id, x: 0, y: 0 }),
    /STALE_TARGET/,
  );
  assert.equal(f.calls.filter(({ kind }) => kind === "click_at").length, 1);

  f.state.run = (action) => defaultResponses[action.kind];
  const next = (await call("screenshot")).meta?.observation_id;
  assert.deepEqual(
    json(await call("click_at", { observation_id: next, x: 0.5, y: 0.5 })),
    { ok: true },
  );
  assert.deepEqual(f.calls.slice(-2), [
    { kind: "screenshot" },
    { kind: "click_at", x: 0.5, y: 0.5 },
  ]);
  // Same-document coordinate clicks can reuse the screenshot observation until invalidated.
  assert.deepEqual(
    json(await call("click_at", { observation_id: next, x: 0, y: 0 })),
    { ok: true },
  );
  await call("navigate", { url });
  error(
    await call("click_at", { observation_id: next, x: 0, y: 0 }),
    /STALE_TARGET/,
  );
});

test("collects visual styles with trusted code and invalidates observations after a viewport change", async (t) => {
  const f = await fixture(t, [origin], false, true, true);
  const { call, observe } = await f.enable();
  const capabilities = json<{ presets: string[]; run_code: boolean }>(
    await call("capabilities"),
  );
  assert.ok(capabilities.presets.includes("visual-style"));
  assert.equal(capabilities.run_code, false);
  await call("navigate", { url });
  const current = await observe();
  const targets = [
    { id: "panel", selector: ".approval", region: true, geometry: true },
  ];
  error(
    await call("run_preset", {
      preset: "visual-style",
      args: { targets: [{ ...targets[0], geometry: "true" }] },
    }),
    /invalid arguments/,
  );
  error(
    await call("run_preset", {
      preset: "visual-style",
      args: { targets: [...targets, ...targets] },
    }),
    /distinct IDs/,
  );
  const viewport = { width: 390, height: 844 };
  assert.deepEqual(
    json(
      await call("run_preset", {
        preset: "visual-style",
        args: { targets, viewport },
      }),
    ),
    { entries: [] },
  );
  assert.deepEqual(f.calls.at(-1), {
    kind: "preset",
    script: await readFile(
      new URL(
        "../src/skills/builtin/browser-camoucat/scripts/visual-style.js",
        import.meta.url,
      ),
      "utf8",
    ),
    args: { targets, viewport },
  });
  f.state.actions = true;
  error(await call("click", { observation_id: current, ref }), /STALE_TARGET/);
});

test("collects raw layout geometry independently of clipped visual samples", async (t) => {
  const f = await fixture(t, [origin], false, true, true);
  const { call } = await f.enable();
  const viewport = { width: 390, height: 300 };
  const rect = (left: number, top: number, right: number, bottom: number) => ({
    left,
    top,
    right,
    bottom,
  });
  function element(
    box: ReturnType<typeof rect>,
    parentElement: object | null,
    overrides: {
      scrollWidth?: number;
      opacity?: string;
      overflowX?: string;
    } = {},
  ) {
    const width = box.right - box.left;
    const height = box.bottom - box.top;
    return {
      parentElement,
      getBoundingClientRect: () => ({ ...box, width, height }),
      getClientRects: () => [box],
      offsetWidth: width,
      offsetHeight: height,
      clientLeft: 0,
      clientTop: 0,
      clientWidth: width,
      clientHeight: height,
      scrollWidth: overrides.scrollWidth ?? width,
      style: {
        visibility: "visible",
        display: "block",
        opacity: overrides.opacity ?? "1",
        overflowX: overrides.overflowX ?? "visible",
        overflowY: "visible",
        mixBlendMode: "normal",
        filter: "none",
        clipPath: "none",
        backgroundImage: "none",
        backgroundColor: "rgb(250, 250, 250)",
        color: "rgb(0, 0, 0)",
        fontSize: "14px",
        fontWeight: "400",
      },
    };
  }
  const rootBox = rect(0, 0, 390, 0);
  const scrollerBox = rect(10, 20, 110, 60);
  const partialBox = rect(40, 25, 160, 40);
  const clippedBox = rect(120, 40, 200, 55);
  const belowBox = rect(-5.25, 310, 90.5, 330);
  const root = element(rootBox, null);
  const body = element(rect(0, 0, 390, 900), root, { scrollWidth: 450 });
  const scroller = element(scrollerBox, body, {
    scrollWidth: 200,
    overflowX: "auto",
  });
  const partial = element(partialBox, scroller);
  const below = element(belowBox, body, { scrollWidth: 95 });
  const transparent = element(rootBox, body, { opacity: "0" });
  const nodes = new Map([
    ["html", [root]],
    [".scroll", [scroller]],
    [".item", [partial, element(clippedBox, scroller)]],
    [".below", [below]],
    [".hidden", [element(partialBox, transparent)]],
    [".many", Array.from({ length: 101 }, () => element(belowBox, body))],
  ]);
  f.state.run = (action) => {
    if (action.kind !== "preset") return defaultResponses[action.kind];
    const collect = runInNewContext(action.script, {
      window: { innerWidth: viewport.width, innerHeight: viewport.height },
      document: {
        documentElement: root,
        body,
        scrollingElement: body,
        querySelectorAll: (selector: string) => nodes.get(selector) ?? [],
      },
      getComputedStyle: (node: typeof root) => node.style,
    });
    return collect({
      targets: action.args.targets,
      expectedViewport: action.args.viewport,
    });
  };
  await call("navigate", { url });
  async function collect(
    targets: NonNullable<
      Extract<BrowserDriverAction, { kind: "preset" }>["args"]["targets"]
    >,
  ) {
    return json<{
      geometry?: {
        id: string;
        box: ReturnType<typeof rect>;
        overflowX: number;
      }[];
      issues: { id: string; reason: string }[];
      composition?: unknown;
      measurements: { id: string; box: ReturnType<typeof rect> }[];
      typography: { id: string; sizes: number[] }[];
    }>(
      await call("run_preset", {
        preset: "visual-style",
        args: { targets, viewport },
      }),
    );
  }
  const targets = [
    { id: "page", selector: "html" },
    { id: "scroller", selector: ".scroll" },
    { id: "items", selector: ".item", region: true },
    { id: "below", selector: ".below" },
    { id: "hidden", selector: ".hidden" },
    { id: "missing", selector: ".missing" },
  ];
  const legacy = await collect(targets);
  assert.ok(!Object.hasOwn(legacy, "geometry"));
  assert.deepEqual(
    await collect(targets.map((target) => ({ ...target, geometry: false }))),
    legacy,
  );
  assert.deepEqual(
    legacy.measurements.find(({ id }) => id === "items.1")?.box,
    rect(40, 25, 110, 40),
  );
  assert.deepEqual(
    legacy.typography.find(({ id }) => id === "items"),
    {
      id: "items",
      sizes: [14],
    },
  );
  const { geometry, issues, ...visual } = await collect(
    targets.map((target) => ({ ...target, geometry: true })),
  );
  assert.deepEqual(geometry, [
    { id: "page.1", box: rootBox, overflowX: 60 },
    { id: "scroller.1", box: scrollerBox, overflowX: 100 },
    { id: "items.1", box: partialBox, overflowX: 0 },
    { id: "items.2", box: clippedBox, overflowX: 0 },
    { id: "below.1", box: belowBox, overflowX: 0 },
  ]);
  assert.deepEqual(
    { ...visual, issues: issues.slice(0, legacy.issues.length) },
    legacy,
  );
  assert.deepEqual(issues.slice(legacy.issues.length), [
    { id: "hidden", reason: "no-geometry-match" },
    { id: "missing", reason: "no-geometry-match" },
  ]);

  assert.deepEqual(
    (await collect([{ id: "missing", selector: ".missing", geometry: true }]))
      .geometry,
    [],
  );
  const bounded = await collect([
    { id: "many", selector: ".many", geometry: true },
    { id: "items", selector: ".item", region: true, geometry: true },
  ]);
  assert.deepEqual(
    bounded.geometry?.map(({ id }) => id),
    Array.from({ length: 48 }, (_, index) => `many.${index + 1}`),
  );
  assert.deepEqual(bounded.issues, [
    { id: "many", reason: "selector-match-limit" },
    { id: "many", reason: "no-visible-match" },
    { id: "many", reason: "geometry-limit" },
    { id: "items", reason: "geometry-limit" },
    { id: "items", reason: "no-geometry-match" },
  ]);
  assert.deepEqual(bounded.typography, [{ id: "items", sizes: [14] }]);
  assert.ok(legacy.composition);
  assert.deepEqual(bounded.composition, legacy.composition);
});

test("loads only bundled preset and performance functions and bounds generic output", async (t) => {
  const f = await fixture(t);
  const { call } = await f.enable();
  const script = (name: string) =>
    readFile(
      new URL(
        `../src/skills/builtin/browser-camoucat/scripts/${name}.js`,
        import.meta.url,
      ),
      "utf8",
    );
  const [outline, table, performanceScript] = await Promise.all([
    script("document-outline"),
    script("visible-table"),
    script("performance-observer"),
  ]);
  assert.match(performanceScript, /getEntriesByType\("navigation"\)/);
  assert.doesNotMatch(performanceScript, /__axiomReadPerformance/);
  await call("start_capture");
  await call("navigate", { url });
  error(
    await call("run_preset", { preset: "../../script" }),
    /invalid arguments/,
  );
  error(
    await call("run_preset", { preset: "visible-table", args: { index: 257 } }),
    /invalid arguments/,
  );
  error(
    await call("run_preset", {
      preset: "visible-table",
      args: { maxRows: 201 },
    }),
    /invalid arguments/,
  );
  error(
    await call("run_preset", {
      preset: "visible-table",
      args: { script: "evil()" },
    }),
    /invalid arguments/,
  );
  error(
    await call("run_preset", {
      preset: "document-outline",
      args: { index: 0 },
    }),
    /takes no arguments/,
  );
  error(
    await call("run_preset", {
      preset: "performance-observer",
      args: { index: 0 },
    }),
    /takes no arguments/,
  );
  assert.deepEqual(
    json(await call("run_preset", { preset: "document-outline" })),
    { entries: [] },
  );
  assert.deepEqual(
    json(await call("run_preset", { preset: "performance-observer" })),
    { entries: [] },
  );
  await call("run_preset", { preset: "visible-table" });
  await call("run_preset", {
    preset: "visible-table",
    args: { index: 2, maxRows: 4 },
  });
  await call("read_capture");
  assert.deepEqual(json(await call("read_capture", { stop: true })), {
    entries: [{ duration: 4 }],
  });
  assert.deepEqual(f.calls, [
    { kind: "capture_start", performanceScript },
    { kind: "navigate", url },
    { kind: "preset", script: outline, args: {} },
    { kind: "preset", script: performanceScript, args: {} },
    { kind: "preset", script: table, args: { index: 0, maxRows: 50 } },
    { kind: "preset", script: table, args: { index: 2, maxRows: 4 } },
    { kind: "capture_read", stop: false },
    { kind: "capture_read", stop: true },
  ]);
  f.state.run = () => ({ value: "a".repeat(130_000) });
  const bounded = await call("read_capture");
  assert.equal(bounded.truncated, true);
  const parsedBounded = json<{ truncated: boolean; preview: string }>(bounded);
  assert.equal(parsedBounded.truncated, true);
  assert.ok(parsedBounded.preview.length > 100_000);
  assert.ok(String(bounded.content).length <= 120_000);
});

test("browser_navigate forwards relaxed wait_until, timeout_ms, and long URLs", async (t) => {
  const f = await fixture(t, [origin]);
  const { call } = await f.enable();
  const longUrl = `${origin}/callback?token=${"a".repeat(4_000)}`;
  assert.deepEqual(
    json(
      await call("navigate", {
        url: longUrl,
        wait_until: "networkidle",
        timeout_ms: 90_000,
      }),
    ),
    defaultResponses.navigate,
  );
  assert.deepEqual(f.calls.at(-1), {
    kind: "navigate",
    url: longUrl,
    waitUntil: "networkidle",
    timeoutMs: 90_000,
  });
});

test("browser_run_code requires opt-in and write access, and browser_run_script is removed", async (t) => {
  const f = await fixture(t, [origin], true);
  const readOnly = await f.enable();
  assert.equal(
    json<{ run_code: boolean }>(await readOnly.call("capabilities")).run_code,
    false,
  );
  assert.equal(
    readOnly.registry
      .getDefinitions()
      .some(
        ({ name }) =>
          name === "browser_run_code" || name === "browser_run_script",
      ),
    false,
  );

  f.state.actions = true;
  const { registry, call } = await f.enable();
  assert.equal(
    json<{ run_code: boolean }>(await call("capabilities")).run_code,
    true,
  );
  assert.equal(registry.isParallelSafe("browser_run_code"), false);
  assert.equal(
    registry.getDefinitions().some(({ name }) => name === "browser_run_script"),
    false,
  );
  await call("navigate", { url });
  assert.equal(f.opened[0]?.allowScripts, true);
  error(await call("run_code", { code: " " }), /INVALID_CODE/);
  const largeCode = `/* ${"x".repeat(20_000)} */\nasync (page) => page.title()`;
  assert.deepEqual(
    json(await call("run_code", { code: largeCode, timeout_ms: 45_000 })),
    { value: { title: "Example" }, truncated: false },
  );
  assert.deepEqual(f.calls.at(-1), {
    kind: "run_code",
    code: largeCode,
    timeoutMs: 45_000,
  });
  f.state.actions = false;
  error(
    await call("run_code", { code: "async (p) => p.title()" }),
    /METHOD_DISABLED/,
  );
});

test("retires the previous session and its observations across a replacement or explicit close", async (t) => {
  const f = await fixture(t);
  const { call, observe } = await f.enable();
  f.state.actions = true;
  await call("navigate", { url });
  const old = await observe();
  f.state.sessionId = "second";
  assert.equal(f.opened[0]?.allowRequest(url, "GET"), false);
  error(await call("read_page"), /BROWSER_CLOSED/);
  assert.equal(f.state.closes, 1);
  await call("navigate", { url });
  error(await call("click", { observation_id: old, ref }), /STALE_TARGET/);
  assert.equal(f.opened.length, 2);
  f.state.actions = false;
  for (const result of await Promise.all([call("close"), call("close")])) {
    assert.deepEqual(json(result), { closed: true });
  }
  assert.equal(f.state.closes, 2);
  error(await call("read_page"), /BROWSER_CLOSED/);
  await call("capabilities");
  assert.equal(f.opened.length, 2);
  await call("navigate", { url });
  assert.equal(f.opened.length, 3);
  assert.equal(f.state.loads, 1);
});

test("retries failed cleanup before opening a replacement and revokes the old broker grant", async (t) => {
  const f = await fixture(t);
  const { call } = await f.enable();
  await call("navigate", { url });
  f.state.onClose = () => {
    throw new Error("fake close failure");
  };
  error(
    await call("close"),
    /^BROWSER_CLOSE_FAILED: The browser driver reported a cleanup failure\.$/,
  );
  assert.equal(f.opened[0]?.allowRequest(url, "GET"), false);
  error(await call("navigate", { url }), /BROWSER_CLOSE_FAILED/);
  assert.equal(f.opened.length, 1);
  f.state.onClose = () => {};
  assert.deepEqual(json(await call("navigate", { url })), { ok: true });
  assert.equal(f.opened.length, 2);
});

test("rejects overlapping operations and closes the active driver on cancellation", async (t) => {
  const f = await fixture(t);
  const { call } = await f.enable();
  const entered = deferred();
  const closed = deferred();
  const controller = new AbortController();
  let driverSignal: AbortSignal | undefined;
  f.state.run = async (_action, signal) => {
    driverSignal = signal;
    entered.resolve();
    await closed.promise;
    return { ok: true };
  };
  f.state.onClose = closed.resolve;
  const action = call("navigate", { url }, controller.signal);
  await entered.promise;
  error(await call("navigate", { url }), /BROWSER_BUSY/);
  controller.abort();
  assert.equal(driverSignal?.aborted, true);
  assert.equal(f.opened[0]?.allowRequest(url, "GET"), false);
  error(await action, /ABORTED/);
  assert.equal(f.state.closes, 1);
  await f.browser.close();
  assert.equal(f.state.closes, 1);
  error(await call("read_page"), /BROWSER_CLOSED/);
});

test("reports a sanitized transport failure and passes through an HTTP 403 on the same session", async (t) => {
  const f = await fixture(t);
  const { call } = await f.enable();
  f.state.run = () => {
    throw new Error(
      "BROWSER_TRANSPORT_FAILED: upstream details with a private token",
    );
  };
  const failure = await call("navigate", { url });
  error(
    failure,
    /^BROWSER_TRANSPORT_FAILED: The browser could not complete the upstream HTTP request\.$/,
  );
  f.state.run = () => ({ origin, status: 403 });
  assert.deepEqual(json(await call("navigate", { url })), {
    origin,
    status: 403,
  });
  assert.equal(f.opened.length, 1);
  assert.equal(f.state.closes, 0);
});

test("a driver timeout releases ownership so the next navigation can open a fresh browser", async (t) => {
  const f = await fixture(t);
  const { call } = await f.enable();
  await call("navigate", { url });
  f.state.run = () => {
    throw new Error("TIMEOUT: Browser action expired.");
  };
  error(await call("read_page"), /TIMEOUT/);
  assert.equal(f.state.closes, 1);
  assert.equal(f.opened[0]?.allowRequest(url, "GET"), false);
  f.state.run = (action) => defaultResponses[action.kind];
  assert.deepEqual(json(await call("navigate", { url })), { ok: true });
  assert.equal(f.opened.length, 2);
});

test("explicit close drains a late driver startup and allows a subsequent fresh session", async (t) => {
  const f = await fixture(t);
  const { call } = await f.enable();
  const entered = deferred();
  const release = deferred();
  f.state.onCreate = async () => {
    entered.resolve();
    await release.promise;
  };
  const action = call("navigate", { url });
  await entered.promise;
  const close = call("close");
  assert.equal(f.opened[0]?.signal?.aborted, true);
  assert.equal(f.opened[0]?.allowRequest(url, "GET"), false);
  error(await call("navigate", { url }), /BROWSER_BUSY/);
  release.resolve();
  error(await action, /ABORTED/);
  assert.deepEqual(json(await close), { closed: true });
  assert.equal(f.state.closes, 1);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(json(await call("navigate", { url })), { ok: true });
  assert.equal(f.opened.length, 2);
});

test("supports full Accessibility Tree snapshots beyond 32 refs with depth and boxes options", async (t) => {
  const f = await fixture(t, [origin], false, true, false, {
    supportsAriaSnapshot: true,
    supportsExtendedInteractions: true,
  });
  f.state.actions = true;
  const { call } = await f.enable();
  const caps = json<{
    aria_snapshot: boolean;
    console: boolean;
    extended_interactions: boolean;
    human_takeover: boolean;
  }>(await call("capabilities"));
  assert.equal(caps.aria_snapshot, true);
  assert.equal(caps.console, true);
  assert.equal(caps.extended_interactions, true);
  assert.equal(caps.human_takeover, false);

  const ariaLines = [
    "- main [ref=e1]:",
    ...Array.from(
      { length: 60 },
      (_, i) => `  - button "Action ${i + 1}" [ref=e${i + 2}]`,
    ),
    '  - iframe "Embedded" [ref=e62]:',
    '    - textbox "Inner field" [ref=f1e1]',
  ].join("\n");

  f.state.run = (action) => {
    if (action.kind === "read") {
      return {
        url,
        title: "Complex Form",
        snapshot: ariaLines,
        dialogs: [
          { type: "alert", message: "Saved", handled: "auto-dismissed" },
        ],
      };
    }
    return defaultResponses[action.kind];
  };

  await call("navigate", { url });
  const read = json<{
    observation_id: string;
    url: string;
    title: string;
    snapshot: string;
    dialogs: Array<{ message: string }>;
    truncated: boolean;
  }>(await call("read_page", { depth: 6, boxes: true }));
  assert.equal(read.url, url);
  assert.equal(read.title, "Complex Form");
  assert.equal(read.truncated, false);
  assert.equal(read.dialogs[0]?.message, "Saved");
  assert.match(read.snapshot, /\[ref=e61\]/);
  assert.match(read.snapshot, /\[ref=f1e1\]/);
  assert.deepEqual(f.calls.at(-1), {
    kind: "read",
    maxChars: 32_000,
    depth: 6,
    boxes: true,
  });

  // Refs beyond #32 (e61) and nested iframe refs (f1e1) are all authorized.
  assert.deepEqual(
    json(
      await call("click", { observation_id: read.observation_id, ref: "e61" }),
    ),
    { ok: true },
  );
  // Same-document observation_id can be reused for nested iframe refs without re-reading.
  assert.deepEqual(
    json(
      await call("type", {
        observation_id: read.observation_id,
        ref: "f1e1",
        text: "hello iframe",
      }),
    ),
    { ok: true },
  );
  // Navigating invalidates the observation_id.
  await call("navigate", { url });
  error(
    await call("click", { observation_id: read.observation_id, ref: "f1e1" }),
    /STALE_TARGET/,
  );
});

test("exposes browser_run_code with direct Playwright API and preserves session on code errors", async (t) => {
  const f = await fixture(t, [], true, false, false, {
    supportsRunCode: true,
    supportsAriaSnapshot: true,
    supportsExtendedInteractions: true,
  });
  // Disabled in read-only mode
  const ro = await f.enable();
  assert.equal(
    ro.registry
      .getDefinitions()
      .some(({ name }) => name === "browser_run_code"),
    false,
  );

  // Enabled in read-write mode
  f.state.actions = true;
  const { registry, call } = await f.enable();
  assert.equal(
    registry.getDefinitions().some(({ name }) => name === "browser_run_code"),
    true,
  );
  assert.equal(registry.isParallelSafe("browser_run_code"), false);
  const caps = json<{ run_code: boolean }>(await call("capabilities"));
  assert.equal(caps.run_code, true);

  // Can open a fresh browser without prior browser_navigate
  const code =
    "async (page) => { await page.goto('https://example.test'); return { title: await page.title() }; }";
  assert.deepEqual(json(await call("run_code", { code, timeout_ms: 45_000 })), {
    value: { title: "Example" },
    truncated: false,
  });
  assert.equal(f.opened.length, 1);
  assert.deepEqual(f.calls.at(-1), {
    kind: "run_code",
    code,
    timeoutMs: 45_000,
  });

  // Runtime errors surface cleanly without closing the browser context
  f.state.run = (action) => {
    if (action.kind === "run_code") {
      throw new Error(
        "CODE_EXECUTION_ERROR: TypeError: page.missing is not a function",
      );
    }
    return defaultResponses[action.kind];
  };
  error(
    await call("run_code", { code: "await page.missing()" }),
    /CODE_EXECUTION_ERROR: TypeError/,
  );
  assert.equal(f.state.closes, 0);
});

test("supports console debugging and extended interaction primitives with upload boundary enforcement", async (t) => {
  const f = await fixture(t, [origin], false, true, false, {
    supportsAriaSnapshot: true,
    supportsExtendedInteractions: true,
  });
  const { registry, call } = await f.enable();
  const names = registry.getDefinitions().map(({ name }) => name);
  for (const expected of [
    "browser_console",
    "browser_hover",
    "browser_select",
    "browser_drag",
    "browser_scroll",
    "browser_upload",
    "browser_resize",
    "browser_wait",
    "browser_handle_dialog",
    "browser_navigate_history",
  ]) {
    assert.ok(names.includes(expected), `missing ${expected}`);
  }

  f.state.run = (action) => {
    if (action.kind === "read") {
      return {
        url,
        title: "Interactive",
        snapshot:
          '- button "Menu" [ref=e1]\n- combobox "Role" [ref=e2]\n- button "Item A" [ref=e3]\n- region "Dropzone" [ref=e4]\n- button "Upload" [ref=e5]',
      };
    }
    if (action.kind === "console") {
      return {
        entries: [{ seq: 1, level: "error", text: "Boom" }],
        total: 1,
        dropped: 0,
      };
    }
    return defaultResponses[action.kind];
  };

  await call("navigate", { url });
  // browser_console works even in read-only mode
  assert.deepEqual(
    json(await call("console", { level: "error", limit: 10, clear: true })),
    {
      entries: [{ seq: 1, level: "error", text: "Boom" }],
      total: 1,
      dropped: 0,
    },
  );
  assert.deepEqual(f.calls.at(-1), {
    kind: "console",
    level: "error",
    limit: 10,
    clear: true,
  });

  // Enable actions for interaction primitives
  f.state.actions = true;
  const obs1 = json<{ observation_id: string }>(
    await call("read_page"),
  ).observation_id;
  json(await call("hover", { observation_id: obs1, ref: "e1" }));
  assert.deepEqual(f.calls.at(-1), { kind: "hover", ref: "e1" });

  const obs2 = json<{ observation_id: string }>(
    await call("read_page"),
  ).observation_id;
  json(
    await call("select", {
      observation_id: obs2,
      ref: "e2",
      values: ["admin"],
    }),
  );
  assert.deepEqual(f.calls.at(-1), {
    kind: "select",
    ref: "e2",
    values: ["admin"],
  });

  const obs3 = json<{ observation_id: string }>(
    await call("read_page"),
  ).observation_id;
  error(
    await call("drag", {
      observation_id: obs3,
      source_ref: "e3",
      target_ref: "missing",
    }),
    /STALE_TARGET/,
  );
  json(
    await call("drag", {
      observation_id: obs3,
      source_ref: "e3",
      target_ref: "e4",
    }),
  );
  assert.deepEqual(f.calls.at(-1), {
    kind: "drag",
    sourceRef: "e3",
    targetRef: "e4",
  });

  // Viewport scroll invalidates screenshot coordinate observations while preserving ARIA ref observations
  const shot = await call("screenshot");
  assert.equal(shot.isError, undefined);
  const shotObs = (shot.meta as { observation_id: string }).observation_id;
  json(await call("scroll", { direction: "down", amount: 600 }));
  assert.deepEqual(f.calls.at(-1), {
    kind: "scroll",
    direction: "down",
    amount: 600,
  });
  error(
    await call("click_at", { observation_id: shotObs, x: 10, y: 10 }),
    /STALE_TARGET/,
  );
  error(await call("scroll", { ref: "e4" }), /INVALID_ARGUMENTS/);
  const obs4 = json<{ observation_id: string }>(
    await call("read_page"),
  ).observation_id;
  json(await call("scroll", { observation_id: obs4, ref: "e4" }));
  assert.deepEqual(f.calls.at(-1), { kind: "scroll", ref: "e4" });
  json(await call("click", { observation_id: obs4, ref: "e4" }));
  assert.deepEqual(f.calls.at(-1), { kind: "click", ref: "e4" });

  // Upload enforces workspace boundary
  const uploadFile = path.join(f.installDir, "sample.txt");
  await writeFile(uploadFile, "hello");
  const obs5 = json<{ observation_id: string }>(
    await call("read_page"),
  ).observation_id;
  error(
    await call("upload", {
      observation_id: obs5,
      ref: "e5",
      paths: ["/etc/passwd"],
    }),
    /FILE_NOT_AUTHORIZED/,
  );
  json(
    await call("upload", {
      observation_id: obs5,
      ref: "e5",
      paths: [uploadFile],
    }),
  );
  assert.deepEqual(f.calls.at(-1), {
    kind: "upload",
    ref: "e5",
    paths: [await realpath(uploadFile)],
  });

  // Resize invalidates prior observations
  const obs6 = json<{ observation_id: string }>(
    await call("read_page"),
  ).observation_id;
  assert.deepEqual(json(await call("resize", { width: 390, height: 844 })), {
    width: 390,
    height: 844,
  });
  error(
    await call("click", { observation_id: obs6, ref: "e1" }),
    /STALE_TARGET/,
  );

  // Wait validates exactly one condition
  error(await call("wait", {}), /INVALID_ARGUMENTS/);
  error(
    await call("wait", { text: "Ready", time_ms: 100 }),
    /INVALID_ARGUMENTS/,
  );
  json(await call("wait", { text: "Ready", timeout_ms: 5_000 }));
  assert.deepEqual(f.calls.at(-1), {
    kind: "wait",
    text: "Ready",
    timeoutMs: 5_000,
  });

  // Dialog handling & history navigation
  json(
    await call("handle_dialog", {
      accept: true,
      prompt_text: "yes",
      clear_history: true,
    }),
  );
  assert.deepEqual(f.calls.at(-1), {
    kind: "handle_dialog",
    accept: true,
    promptText: "yes",
    clearHistory: true,
  });
  json(await call("navigate_history", { action: "back" }));
  assert.deepEqual(f.calls.at(-1), {
    kind: "navigate_history",
    action: "back",
  });
});

test("built-in preset scripts honor relaxed resource and table limits", async () => {
  const [perfSource, tableSource] = await Promise.all([
    readFile(
      new URL(
        "../src/skills/builtin/browser-camoucat/scripts/performance-observer.js",
        import.meta.url,
      ),
      "utf8",
    ),
    readFile(
      new URL(
        "../src/skills/builtin/browser-camoucat/scripts/visible-table.js",
        import.meta.url,
      ),
      "utf8",
    ),
  ]);

  const fakeResources = Array.from({ length: 65 }, (_, i) => ({
    name: `https://example.test/asset-${i}.js`,
    initiatorType: "script",
    startTime: i,
    duration: 5,
    transferSize: 100,
  }));
  const collectPerf = runInNewContext(perfSource, {
    window: {
      location: { href: "https://example.test/" },
      performance: {
        now: () => 500,
        getEntriesByType: (type: string) =>
          type === "resource" ? fakeResources : [],
      },
      PerformanceObserver: undefined,
    },
  });
  const perf = collectPerf();
  assert.equal(perf.resourceCount, 65);
  assert.equal(perf.resources.length, 60);
  assert.equal(perf.truncated, true);

  const visibleStyle = {
    display: "table",
    visibility: "visible",
    opacity: "1",
    contentVisibility: "visible",
    clipPath: "none",
    clip: "auto",
    overflowX: "visible",
    overflowY: "visible",
  };
  const box = {
    left: 0,
    top: 0,
    right: 100,
    bottom: 20,
    width: 100,
    height: 20,
  };
  const makeCell = (text: string) => {
    const cell: Record<string, unknown> = {
      localName: "td",
      parentElement: null,
      getBoundingClientRect: () => box,
      _text: text,
    };
    return cell;
  };
  const makeRows = (count: number) => {
    const list = Array.from({ length: count }, (_, idx) => {
      const cells = [makeCell(`r${idx}`)];
      return {
        parentElement: null,
        getBoundingClientRect: () => box,
        cells: { item: (c: number) => cells[c] ?? null },
      };
    });
    return { item: (r: number) => list[r] ?? null };
  };
  const tableNode = {
    namespaceURI: "http://www.w3.org/1999/xhtml",
    parentElement: null,
    getBoundingClientRect: () => box,
    rows: makeRows(65),
  };
  const collectTable = runInNewContext(tableSource, {
    Node: { TEXT_NODE: 3 },
    window: {
      visualViewport: { offsetLeft: 0, offsetTop: 0, width: 1280, height: 800 },
    },
    document: {
      documentElement: { clientWidth: 1280, clientHeight: 800 },
      scrollingElement: null,
      getElementsByTagName: () => ({
        item: (i: number) => (i <= 120 ? tableNode : null),
      }),
      createTreeWalker: (cell: { _text: string }) => {
        let done = false;
        return {
          nextNode: () => {
            if (done) return null;
            done = true;
            return {
              nodeType: 3,
              length: cell._text.length,
              data: cell._text,
              parentElement: {
                closest: (sel: string) => (sel === "table" ? tableNode : null),
              },
            };
          },
        };
      },
      createRange: () => ({
        setStart() {},
        setEnd() {},
        getBoundingClientRect: () => box,
      }),
    },
    getComputedStyle: () => visibleStyle,
  });
  const tableResult = collectTable({ index: 120, maxRows: 60 });
  assert.equal(tableResult.found, true);
  assert.equal(tableResult.index, 120);
  assert.equal(tableResult.rows.length, 60);
  assert.equal(tableResult.truncated, true);
});

test("preserves EFFECT_UNKNOWN and primary errors when browser cleanup also fails, and keeps INVALID_CODE compile detail", async (t) => {
  const f = await fixture(t, [origin], true);
  f.state.actions = true;
  const { call, observe } = await f.enable();
  await call("navigate", { url });

  // INVALID_CODE preserves compile error details instead of masking them with a generic string.
  f.state.run = () => {
    throw new Error("INVALID_CODE: Unexpected token '}'");
  };
  error(
    await call("run_code", { code: "return }" }),
    /^INVALID_CODE: Unexpected token '\}'/,
  );

  // Driver EFFECT_UNKNOWN + cleanup failure must keep EFFECT_UNKNOWN as primary error.
  f.state.run = () => {
    throw new Error("EFFECT_UNKNOWN: page closed mid-script");
  };
  f.state.onClose = () => {
    throw new Error("cleanup failed");
  };
  const effectUnknown = await call("run_code", { code: "return 1;" });
  error(effectUnknown, /^EFFECT_UNKNOWN:/);
  error(effectUnknown, /BROWSER_CLOSE_FAILED/);

  // Recover cleanup, then verify aborted mutate (click) after dispatch + cleanup failure keeps EFFECT_UNKNOWN.
  f.state.onClose = () => {};
  f.state.run = (action) => defaultResponses[action.kind];
  await call("navigate", { url });
  const obs = await observe();
  const entered = deferred();
  const controller = new AbortController();
  f.state.run = async (_action, signal) => {
    entered.resolve();
    await new Promise<void>((_, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("ABORTED")), {
        once: true,
      });
    });
  };
  f.state.onClose = () => {
    throw new Error("cleanup failed on abort");
  };
  const clickPromise = call(
    "click",
    { observation_id: obs, ref },
    controller.signal,
  );
  await entered.promise;
  controller.abort();
  const abortedClick = await clickPromise;
  error(abortedClick, /^EFFECT_UNKNOWN \(ABORTED\):/);
  error(abortedClick, /BROWSER_CLOSE_FAILED/);
  f.state.onClose = () => {};
});

test("dialog tracker waits for dialog handling and records failures instead of swallowing them", async () => {
  const camoucat = (await import(
    new URL("../../../plugins/browser-camoucat/index.mjs", import.meta.url).href
  )) as {
    createDialogTracker: () => {
      arm: (accept: boolean, promptText?: string) => void;
      onDialog: (
        tabId: string,
        dialog: {
          type: () => string;
          message: () => string;
          defaultValue: () => string;
          accept: (promptText?: string) => Promise<void>;
          dismiss: () => Promise<void>;
        },
      ) => Promise<void>;
      settle: (maxWaitMs?: number) => Promise<void>;
      snapshot: () => Array<{ handled: string; error?: string }>;
    };
  };
  const tracker = camoucat.createDialogTracker();

  // settle() waits for the browser to finish handling the dialog.
  tracker.arm(true, "yes");
  const acceptGate = deferred();
  const okSettlement = tracker.onDialog("tab-1", {
    type: () => "confirm",
    message: () => "Proceed?",
    defaultValue: () => "",
    accept: async () => {
      await acceptGate.promise;
    },
    dismiss: async () => {},
  });
  let settled = false;
  const settling = tracker.settle(5_000).then(() => {
    settled = true;
  });
  await Promise.resolve();
  assert.equal(settled, false);
  acceptGate.resolve();
  await Promise.all([okSettlement, settling]);
  assert.equal(tracker.snapshot()[0]?.handled, "accepted");
  assert.equal(tracker.snapshot()[0]?.error, undefined);

  // A failed accept is recorded as failed with its error.
  tracker.arm(true);
  const failSettlement = tracker.onDialog("tab-1", {
    type: () => "confirm",
    message: () => "Delete?",
    defaultValue: () => "",
    accept: async () => {
      throw new Error("dialog already closed");
    },
    dismiss: async () => {},
  });
  await failSettlement;
  const failed = tracker.snapshot()[1];
  assert.equal(failed?.handled, "failed");
  assert.match(failed?.error ?? "", /dialog already closed/);
});
