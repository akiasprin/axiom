import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  ToolRegistry,
  prepareResponsePayload,
  type ToolResult,
} from "@axiom/core";
import { createBrowserExtension } from "@axiom/harness/browser";

const fixture = `<!doctype html><meta charset="utf-8"><title>Axiom browser smoke</title>
<h1>Browser fixture</h1>
<canvas id="target" width="120" height="80" style="position:absolute;left:32px;top:112px"></canvas>
<div id="state">waiting</div>
<button id="reset">Reset</button>
<table><thead><tr><th>Color</th><th>Count</th></tr></thead><tbody><tr><td>Blue</td><td>1</td></tr></tbody></table>
<script>
const canvas = document.querySelector('#target');
const context = canvas.getContext('2d');
document.querySelector('#reset').addEventListener('click', () => {
  setTimeout(() => { document.querySelector('#state').textContent = 'Ready'; }, 50);
});
context.fillStyle = '#1967d2';
context.fillRect(0, 0, 120, 80);
canvas.addEventListener('click', async () => {
  const response = await fetch('/clicked');
  document.querySelector('#state').textContent = await response.text();
});
</script>`;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function parseResult(result: ToolResult) {
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  assert.equal(typeof result.content, "string");
  return JSON.parse(result.content as string);
}

test(
  "Camoucat previews a local HTML file and its relative assets",
  { timeout: 60_000 },
  async (t) => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "axiom-browser-files-"),
    );
    const browser = createBrowserExtension({
      installDir:
        process.env.AXIOM_BROWSER_INSTALL_DIR ??
        path.join(os.homedir(), ".axiom/browser-camoucat"),
      enforceNetworkAllowlists: true,
      allowScripts: true,
      getSessionId: () => "local-file-smoke",
      imagesEnabled: () => true,
      actionsAllowed: () => true,
    });
    t.after(async () => {
      try {
        await browser.close();
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
    const file = path.join(tempDir, "local preview.html");
    await Promise.all([
      writeFile(
        file,
        `<!doctype html><link rel="stylesheet" href="./style.css">
      <h1>Starting</h1><script src="./script.js"></script>`,
      ),
      writeFile(
        path.join(tempDir, "style.css"),
        "h1 { color: rgb(12, 34, 56) }",
      ),
      writeFile(
        path.join(tempDir, "script.js"),
        "document.querySelector('h1').textContent = 'Local script loaded';",
      ),
    ]);
    await browser.extension.check?.();
    const registry = new ToolRegistry().withTools(browser.extension.tools());
    const call = async (name: string, input: object = {}) =>
      (
        await registry.execute(name, JSON.stringify(input), {
          connectedDirs: [tempDir],
          tempDir,
          turn: 1,
        })
      ).result;

    const { status } = parseResult(
      await call("browser_navigate", {
        url: `${pathToFileURL(file).href}#top`,
      }),
    );
    assert.equal(status, 200);
    const { value } = parseResult(
      await call("browser_run_code", {
        code: "async (page) => page.evaluate(() => getComputedStyle(document.querySelector('h1')).color)",
      }),
    );
    assert.equal(value, "rgb(12, 34, 56)");
    const localRead = parseResult(await call("browser_read_page"));
    assert.match(
      String(localRead.snapshot ?? localRead.text ?? ""),
      /Local script loaded/,
    );
    const screenshot = await call("browser_screenshot");
    assert.equal(
      screenshot.isError,
      undefined,
      JSON.stringify(screenshot.content),
    );
    assert.ok(
      Array.isArray(screenshot.content) &&
        screenshot.content[1]?.kind === "image",
    );
  },
);

test(
  "Camoucat renders a real screenshot and verifies a coordinate click with network capture",
  { timeout: 90_000 },
  async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "axiom-browser-live-"),
    );
    let redirectedHits = 0;
    let clickRequests = 0;
    let redirectedOrigin = "";
    const redirected = createServer((_req, res) => {
      redirectedHits++;
      res.end("Cross-origin page");
    });
    const server = createServer((req, res) => {
      if (req.url === "/clicked") {
        clickRequests++;
        return res.end("click verified");
      }
      if (req.url === "/redirect")
        return res.writeHead(302, { Location: redirectedOrigin }).end();
      res
        .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        .end(fixture);
    });
    let browser: ReturnType<typeof createBrowserExtension> | undefined;
    try {
      redirectedOrigin = await listen(redirected);
      const origin = await listen(server);
      browser = createBrowserExtension({
        installDir:
          process.env.AXIOM_BROWSER_INSTALL_DIR ??
          path.join(os.homedir(), ".axiom/browser-camoucat"),
        enforceNetworkAllowlists: false,
        getSessionId: () => "live-smoke",
        imagesEnabled: () => true,
        actionsAllowed: () => true,
      });
      await browser.extension.check?.();
      const registry = new ToolRegistry();
      for (const tool of browser.extension.tools()) registry.register(tool);
      const call = async (name: string, input: Record<string, unknown> = {}) =>
        (
          await registry.execute(name, JSON.stringify(input), {
            connectedDirs: [tempDir],
            tempDir,
            turn: 1,
          })
        ).result;
      parseResult(await call("browser_start_capture"));
      parseResult(await call("browser_navigate", { url: origin + "/" }));
      const read = parseResult(await call("browser_read_page"));
      assert.match(String(read.snapshot ?? read.text ?? ""), /Browser fixture/);
      const outline = await call("browser_run_preset", {
        preset: "document-outline",
      });
      assert.match(JSON.stringify(parseResult(outline)), /Browser fixture/);
      const table = await call("browser_run_preset", {
        preset: "visible-table",
        args: { index: 0 },
      });
      assert.match(JSON.stringify(parseResult(table)), /Blue/);
      const screenshot = await call("browser_screenshot");
      assert.equal(
        screenshot.isError,
        undefined,
        JSON.stringify(screenshot.content),
      );
      assert.ok(Array.isArray(screenshot.content));
      const [info, image] = screenshot.content;
      assert.ok(
        info?.kind === "text" &&
          image?.kind === "image" &&
          image.mimeType === "image/png" &&
          image.payload.kind === "inline",
      );
      const { observation_id, width, height } = JSON.parse(info.text);
      const png = Buffer.from(image.payload.data, "base64");
      assert.equal(png.readUInt32BE(16), width);
      assert.equal(png.readUInt32BE(20), height);
      const model = {
        id: "image-fixture",
        baseUrl: "http://127.0.0.1",
        apiKey: "unused",
        supportsImages: true,
      };
      const encoded = prepareResponsePayload(model, {
        input: [
          {
            type: "function_call",
            call_id: "canvas",
            name: "browser_screenshot",
            arguments: "{}",
          },
          {
            type: "function_call_output",
            call_id: "canvas",
            output: screenshot.content,
          },
        ],
      });
      assert.match(encoded, /data:image\/png;base64,/);
      parseResult(
        await call("browser_click_at", { observation_id, x: 75, y: 145 }),
      );
      let text = "";
      for (let attempt = 0; attempt < 20; attempt++) {
        const readNext = parseResult(await call("browser_read_page"));
        text = String(readNext.snapshot ?? readNext.text ?? "");
        if (text.includes("click verified")) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.match(text, /click verified/);
      assert.match(
        String(
          (await call("browser_click_at", { observation_id, x: 75, y: 145 }))
            .content,
        ),
        /STALE_TARGET/,
      );
      const capture = parseResult(
        await call("browser_read_capture", { stop: true }),
      );
      assert.equal(clickRequests, 1);
      assert.match(JSON.stringify(capture), /FULFILLED|status.*200/);
      assert.match(JSON.stringify(capture), /responseStart|durationMs/);
      const checks = await call("browser_run_checks", {
        url: origin,
        screenshot: "always",
        steps: [
          { action: "visible", selector: "canvas" },
          { action: "click", role: "button", name: "Reset" },
          { action: "text", selector: "#state", text: "Ready" },
        ],
      });
      assert.equal(checks.isError, undefined, JSON.stringify(checks.content));
      assert.ok(Array.isArray(checks.content));
      const [report, evidence] = checks.content;
      assert.ok(report?.kind === "text" && evidence?.kind === "image");
      assert.equal(JSON.parse(report.text).completed, 3);
      const wrongOrigin = await call("browser_run_checks", {
        url: origin + "/redirect",
        steps: [{ action: "click", role: "button", name: "Reset" }],
      });
      assert.equal(wrongOrigin.isError, true);
      assert.match(String(wrongOrigin.content), /CHECK_NAVIGATION_FAILED/);
      assert.equal(
        parseResult(
          await call("browser_navigate", { url: origin + "/redirect" }),
        ).origin,
        redirectedOrigin,
      );
      const crossRead = parseResult(await call("browser_read_page"));
      assert.match(
        String(crossRead.snapshot ?? crossRead.text ?? ""),
        /Cross-origin page/,
      );
      assert.ok(redirectedHits > 0);
      assert.deepEqual(parseResult(await call("browser_close")), {
        closed: true,
      });
      assert.equal(
        (await readdir(tempDir)).some((name) => name.startsWith("browser-")),
        false,
      );
      const closed = await call("browser_read_page");
      assert.equal(closed.isError, true);
      assert.match(String(closed.content), /BROWSER_CLOSED/);
      parseResult(await call("browser_navigate", { url: origin }));
      const reopenedRead = parseResult(await call("browser_read_page"));
      assert.match(
        String(reopenedRead.snapshot ?? reopenedRead.text ?? ""),
        /Browser fixture/,
      );
    } finally {
      try {
        await browser?.close();
      } finally {
        server.closeAllConnections();
        redirected.closeAllConnections();
        await Promise.all(
          [server, redirected]
            .filter((entry) => entry.listening)
            .map(
              (entry) =>
                new Promise<void>((resolve) => entry.close(() => resolve())),
            ),
        );
        await rm(tempDir, { force: true, recursive: true });
      }
    }
  },
);

test(
  "Camoucat measures rendered styles and responsive layout without screenshots",
  { timeout: 40_000 },
  async (t) => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "axiom-browser-visual-style-"),
    );
    const server = createServer((_request, response) =>
      response.writeHead(200, { "content-type": "text/html" }).end(`
    <!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      body { margin: 0; background: #f8fafc }
      .accent { height: 3vh; background: #2563eb }
      .approval { background: #f4f5f7; color: #7d8492; font-size: 12px }
      .path { font-size: 12px }
      @media (max-width: 500px) { .accent { height: 60vh } .path:last-child { font-size: 14px } }
    </style>
    <div class="accent"></div><div class="approval"><span>Review before running</span></div>
    <div><div class="path">one.ts</div><div class="path">two.ts</div></div>`),
    );
    let browser: ReturnType<typeof createBrowserExtension> | undefined;
    t.after(async () => {
      try {
        await browser?.close();
      } finally {
        server.closeAllConnections();
        if (server.listening)
          await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(tempDir, { force: true, recursive: true });
      }
    });
    const origin = await listen(server);
    browser = createBrowserExtension({
      installDir:
        process.env.AXIOM_BROWSER_INSTALL_DIR ??
        path.join(os.homedir(), ".axiom/browser-camoucat"),
      origins: [origin],
      enforceNetworkAllowlists: true,
      getSessionId: () => "visual-style-smoke",
      imagesEnabled: () => false,
      actionsAllowed: () => false,
    });
    await browser.extension.check?.();
    const registry = new ToolRegistry().withTools(browser.extension.tools());
    const call = async (name: string, input: object) =>
      parseResult(
        (
          await registry.execute(name, JSON.stringify(input), {
            connectedDirs: [],
            tempDir,
            turn: 1,
          })
        ).result,
      );
    for (const [width, height] of [
      [1280, 720],
      [390, 844],
    ] as const) {
      await call("browser_navigate", { url: origin });
      const viewport = { width, height };
      const sample = await call("browser_run_preset", {
        preset: "visual-style",
        args: {
          viewport,
          targets: [
            { id: "accent", selector: ".accent", region: true, geometry: true },
            { id: "approval", selector: ".approval span" },
            { id: "diff-path", selector: ".path" },
          ],
        },
      });
      assert.deepEqual(sample.viewport, viewport);
      assert.deepEqual(sample.issues, []);
      assert.deepEqual(
        sample.typography.find(
          (entry: { id: string }) => entry.id === "diff-path",
        ).sizes,
        width === 390 ? [12, 14] : [12, 12],
      );
      const foreground = sample.samples.find(
        (entry: { id: string }) => entry.id === "approval.1.fg",
      );
      assert.deepEqual(foreground.layers.slice(-2), [
        "rgb(244, 245, 247)",
        "rgb(125, 132, 146)",
      ]);
      const accent = sample.composition.regions.find(
        (entry: { sample: string }) => entry.sample === "accent.1.bg",
      );
      const expectedShare = width === 390 ? 0.6 : 0.03;
      assert.ok(Math.abs(accent.share - expectedShare) < 0.001);
      const [geometry] = sample.geometry;
      assert.equal(geometry.id, "accent.1");
      assert.equal(geometry.overflowX, 0);
      assert.equal(geometry.box.right - geometry.box.left, width);
      assert.ok(
        Math.abs(
          geometry.box.bottom - geometry.box.top - height * expectedShare,
        ) < 1,
      );
    }
  },
);

test(
  "Camoucat runs authorized Playwright code with main-world eval, large outputs, and cleanup",
  { timeout: 40_000 },
  async (t) => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "axiom-browser-script-"),
    );
    let browser: ReturnType<typeof createBrowserExtension> | undefined;
    let blockedHits = 0;
    let markScriptStarted!: () => void;
    const scriptStarted = new Promise<void>((resolve) => {
      markScriptStarted = resolve;
    });
    const blocked = createServer((_request, response) => {
      blockedHits++;
      response.end();
    });
    const server = createServer((request, response) => {
      if (request.url === "/to-script") {
        response.writeHead(302, { Location: "/" }).end();
        return;
      }
      if (request.url === "/script-started") {
        markScriptStarted();
        return response.end();
      }
      if (request.url === "/data") return response.end("fixture data");
      response.writeHead(200, {
        "content-type": "text/html",
        "content-security-policy":
          "script-src 'none'; script-src-elem 'nonce-Zml4dHVyZS1ub25jZQ=='",
      });
      response.end(`<title>Script test</title><h1>Original</h1>
        <script nonce="Zml4dHVyZS1ub25jZQ==">window.fixtureGlobal = 'page global';</script>
        <script>window.unapprovedInline = true;</script>`);
    });
    t.after(async () => {
      try {
        await browser?.close();
      } finally {
        for (const entry of [server, blocked]) entry.closeAllConnections();
        await Promise.all(
          [server, blocked].map(
            (entry) =>
              new Promise<void>((resolve) => entry.close(() => resolve())),
          ),
        );
        await rm(tempDir, { force: true, recursive: true });
      }
    });
    const [origin, blockedOrigin] = await Promise.all([
      listen(server),
      listen(blocked),
    ]);
    browser = createBrowserExtension({
      installDir:
        process.env.AXIOM_BROWSER_INSTALL_DIR ??
        path.join(os.homedir(), ".axiom/browser-camoucat"),
      origins: [origin],
      enforceNetworkAllowlists: true,
      allowScripts: true,
      getSessionId: () => "script-smoke",
      imagesEnabled: () => false,
      actionsAllowed: () => true,
    });
    await browser.extension.check?.();
    const registry = new ToolRegistry();
    for (const tool of browser.extension.tools()) registry.register(tool);
    const call = async (
      name: string,
      input: Record<string, unknown> = {},
      signal?: AbortSignal,
    ) =>
      (
        await registry.execute(name, JSON.stringify(input), {
          connectedDirs: [tempDir],
          tempDir,
          turn: 1,
          signal,
        })
      ).result;
    const observe = async () => parseResult(await call("browser_read_page"));
    const runCode = (code: string, timeout_ms?: number, signal?: AbortSignal) =>
      call("browser_run_code", { code, timeout_ms }, signal);

    const caps = parseResult(await call("browser_capabilities"));
    assert.equal(caps.run_code, true);
    assert.equal(caps.driver, "browser-camoucat");
    const navigation = parseResult(
      await call("browser_navigate", { url: `${origin}/to-script` }),
    );
    assert.equal(navigation.status, 200);
    assert.deepEqual(
      parseResult(
        await runCode(
          "async (page) => ({ title: await page.title(), path: new URL(page.url()).pathname })",
        ),
      ),
      { value: { title: "Script test", path: "/" }, truncated: false },
    );
    assert.match(String((await runCode("return (;")).content), /INVALID_CODE/);
    assert.deepEqual(
      parseResult(
        await runCode(
          `async (page) => page.evaluate(${JSON.stringify(
            `mw:(async () => {
            document.querySelector('h1').textContent = 'Updated';
            const payload = await (await fetch('/data')).text();
            const denied = await fetch(${JSON.stringify(blockedOrigin)}).then(() => false, () => true);
            return {
              title: document.title,
              fixtureGlobal: window.fixtureGlobal,
              unapprovedInline: typeof window.unapprovedInline,
              payload,
              denied,
              node: typeof process,
            };
          })()`,
          )})`,
        ),
      ),
      {
        value: {
          title: "Script test",
          fixtureGlobal: "page global",
          unapprovedInline: "undefined",
          payload: "fixture data",
          denied: true,
          node: "undefined",
        },
        truncated: false,
      },
    );
    assert.equal(blockedHits, 0);
    const updated = await observe();
    assert.match(String(updated.snapshot ?? updated.text ?? ""), /Updated/);
    const large = await runCode("async () => 'x'.repeat(60_000)");
    const largeParsed = parseResult(large);
    assert.equal(largeParsed.value, "x".repeat(60_000));
    assert.equal(largeParsed.truncated, false);

    // Runtime exception returns CODE_EXECUTION_ERROR without closing the browser.
    const runtimeErr = await runCode(
      "async () => { throw new Error('expected-boom'); }",
    );
    assert.equal(runtimeErr.isError, true);
    assert.match(
      String(runtimeErr.content),
      /CODE_EXECUTION_ERROR.*expected-boom/,
    );
    assert.match(String((await observe()).snapshot ?? ""), /Updated/);

    // Deadline expiry closes the browser and cleans temp files.
    const expired = await runCode("async () => new Promise(() => {})", 100);
    assert.equal(expired.isError, true);
    assert.match(String(expired.content), /EFFECT_UNKNOWN/);
    assert.match(
      String((await call("browser_read_page")).content),
      /BROWSER_CLOSED/,
    );
    assert.deepEqual(await readdir(tempDir), []);
    parseResult(await call("browser_navigate", { url: origin }));
    assert.match(String((await observe()).snapshot ?? ""), /Original/);

    const aborter = new AbortController();
    const running = runCode(
      "async (page) => { await page.evaluate(() => fetch('/script-started')); await new Promise(() => {}); }",
      5_000,
      aborter.signal,
    );
    await Promise.race([
      scriptStarted,
      running.then((result) => assert.fail(String(result.content))),
    ]);
    aborter.abort();
    const cancelled = await running;
    assert.equal(cancelled.isError, true);
    assert.match(String(cancelled.content), /EFFECT_UNKNOWN/);
    assert.match(
      String((await call("browser_read_page")).content),
      /BROWSER_CLOSED/,
    );
    assert.deepEqual(await readdir(tempDir), []);
  },
);
