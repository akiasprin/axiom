import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { firefox } from "playwright-core";
import { checkDriver, createDriver } from "../index.mjs";

function findAriaRef(snapshot, role, label) {
  const escapedRole = role.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `\\b${escapedRole}\\s+"${escapedLabel}"[^\\n]*\\[ref=([a-zA-Z0-9_-]+)\\]`,
  );
  const match = pattern.exec(snapshot);
  assert.ok(match, `Expected ${role} "${label}" in snapshot:\n${snapshot}`);
  return match[1];
}

async function fixture(t, handler, tls) {
  const server = tls
    ? https.createServer(tls, handler)
    : http.createServer(handler);
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).once("error", reject),
  );
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    server,
    origin: `${tls ? "https" : "http"}://127.0.0.1:${server.address().port}`,
  };
}

test(
  "default Firefox supports redirects, streaming, sockets, tabs, downloads and large transfers",
  { timeout: 45_000 },
  async (t) => {
    const executablePath = (
      await readFile(new URL("../browser-path.txt", import.meta.url), "utf8")
    ).trim();
    const tempDir = await mkdtemp(join(tmpdir(), "axiom-camoucat-native-"));
    const browser = await createDriver({
      executablePath,
      tempDir,
      allowScripts: true,
    });
    t.after(async () => {
      await browser.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    const { origin, server } = await fixture(t, (request, response) => {
      const path = new URL(request.url, "http://localhost").pathname;
      switch (path) {
        case "/start":
          return response.writeHead(302, { location: "/?private=token" }).end();
        case "/redirect-resource":
          return response.writeHead(302, { location: "/resource" }).end();
        case "/resource":
          return response.end("redirected");
        case "/large":
          return response.end(Buffer.alloc(8 * 1024 * 1024 + 1, 32));
        case "/upload": {
          let bytes = 0;
          request.on("data", (chunk) => {
            bytes += chunk.length;
          });
          request.on("end", () => response.end(String(bytes)));
          return;
        }
        case "/events":
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write("data: streaming\n\n");
          return;
        case "/tab":
          return response
            .writeHead(200, { "content-type": "text/html" })
            .end("<title>Popup</title><h1>Popup page</h1>");
        case "/download":
          return response
            .writeHead(200, {
              "content-disposition": "attachment; filename=fixture.txt",
            })
            .end("downloaded fixture");
        default:
          return response.writeHead(200, { "content-type": "text/html" })
            .end(`<!doctype html><title>Default mode</title>
            <a href="/tab" target="_blank">Open tab</a><a href="/download">Download file</a>
            <script>
              window.fixtureGlobal = 'page global';
              Promise.all([
                fetch('/redirect-resource').then(r => r.text()),
                fetch('/large').then(r => r.arrayBuffer()).then(b => b.byteLength),
                fetch('/upload', {method: 'POST', body: 'x'.repeat(300000)}).then(r => r.text()),
                new Promise(resolve => {
                  const events = new EventSource('/events');
                  events.onmessage = e => { events.close(); resolve(e.data); };
                }),
                new Promise(resolve => {
                  const ws = new WebSocket(location.origin.replace('http:', 'ws:') + '/socket');
                  ws.onmessage = e => { ws.close(); resolve(e.data); };
                }),
                typeof RTCPeerConnection,
              ]).then(
                (features) => { document.body.dataset.features = JSON.stringify(features); },
                (error) => { document.body.dataset.features = JSON.stringify(String(error)); },
              );
            </script>`);
      }
    });
    server.on("upgrade", (request, socket) => {
      const accept = createHash("sha1")
        .update(
          request.headers["sec-websocket-key"] +
            "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
        )
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.write(
        Buffer.concat([Buffer.from([0x81, 6]), Buffer.from("socket")]),
      );
      socket.once("data", () => socket.end());
      t.after(() => socket.destroy());
    });

    await browser.run({
      kind: "capture_start",
      performanceScript: "() => ({})",
    });
    assert.deepEqual(
      await browser.run({ kind: "navigate", url: origin + "/start" }),
      { origin, status: 200 },
    );
    await browser.run({ kind: "read", maxChars: 200 });
    const features = await browser.run({
      kind: "run_code",
      code: `async (page) => {
        await page.waitForFunction(() => Boolean(document.body.dataset.features));
        return page.evaluate("mw:([...JSON.parse(document.body.dataset.features), window.fixtureGlobal])");
      }`,
      timeoutMs: 8_000,
    });
    assert.deepEqual(features.value, [
      "redirected",
      8 * 1024 * 1024 + 1,
      "300000",
      "streaming",
      "socket",
      "function",
      "page global",
    ]);
    const capture = await browser.run({ kind: "capture_read", stop: true });
    assert.ok(
      capture.network.some(
        ({ status, outcome }) => status === 302 && outcome === "RESPONSE",
      ),
    );
    assert.doesNotMatch(JSON.stringify(capture), /private|token/);

    async function click(label) {
      const page = await browser.run({ kind: "read", maxChars: 4_000 });
      const ref = findAriaRef(page.snapshot, "link", label);
      await browser.run({ kind: "click", ref });
    }
    await click("Open tab");
    let tabs;
    for (let attempt = 0; attempt < 30; attempt++) {
      ({ tabs } = await browser.run({ kind: "tabs" }));
      if (tabs.find((tab) => tab.active)?.title === "Popup") break;
      await delay(50);
    }
    assert.equal(tabs.length, 2);
    assert.equal(tabs.find((tab) => tab.active).title, "Popup");
    await browser.run({ kind: "tabs", id: tabs.find((tab) => !tab.active).id });

    await click("Download file");
    let download;
    for (let attempt = 0; attempt < 30; attempt++) {
      [download] = (await browser.run({ kind: "downloads" })).downloads;
      if (download?.status === "completed") break;
      await delay(50);
    }
    assert.equal(download?.name, "fixture.txt");
    assert.equal(download?.status, "completed");
    assert.ok(download.path.startsWith(tempDir + "/"));
    assert.equal(await readFile(download.path, "utf8"), "downloaded fixture");
    assert.deepEqual(
      await browser.run({ kind: "navigate", url: origin + "/download" }),
      { origin, status: null, download: "fixture.txt" },
    );
  },
);

test(
  "default Firefox validates certificates and honors an explicit development override",
  { timeout: 35_000 },
  async (t) => {
    const executablePath = (
      await readFile(new URL("../browser-path.txt", import.meta.url), "utf8")
    ).trim();
    const tempDir = await mkdtemp(join(tmpdir(), "axiom-camoucat-https-"));
    t.after(() => rm(tempDir, { recursive: true, force: true }));
    const keyFile = join(tempDir, "key.pem");
    const certFile = join(tempDir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { stdio: "ignore" },
    );
    const { origin } = await fixture(
      t,
      (_, response) => response.end("fixture"),
      {
        key: await readFile(keyFile),
        cert: await readFile(certFile),
      },
    );
    const strictTls = await createDriver({ executablePath, tempDir });
    try {
      await assert.rejects(
        strictTls.run({ kind: "navigate", url: origin }),
        /BROWSER_ACTION_FAILED/,
      );
    } finally {
      await strictTls.close();
    }
    const dev = await createDriver({
      executablePath,
      tempDir,
      ignoreHTTPSErrors: true,
    });
    try {
      assert.deepEqual(await dev.run({ kind: "navigate", url: origin }), {
        origin,
        status: 200,
      });
    } finally {
      await dev.close();
    }
  },
);

test(
  "pinned Firefox uses authorized broker requests, viewport input, trusted scripts, and cancellation",
  { timeout: 40_000 },
  async (t) => {
    const marker = new URL("../browser-path.txt", import.meta.url);
    const executablePath = (await readFile(marker, "utf8")).trim();
    const assets =
      process.env.AXIOM_BROWSER_TEST_ASSETS ??
      new URL(
        "../../../packages/harness/src/skills/builtin/browser-camoucat/scripts/",
        import.meta.url,
      );
    const script = (name) =>
      readFile(
        typeof assets === "string"
          ? join(assets, `${name}.js`)
          : new URL(`${name}.js`, assets),
        "utf8",
      );
    const [outline, tables, timing] = await Promise.all(
      ["document-outline", "visible-table", "performance-observer"].map(script),
    );
    const tempDir = await mkdtemp(join(tmpdir(), "axiom-camoucat-smoke-"));
    let browser;
    t.after(async () => {
      try {
        await browser?.close();
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
    let forbiddenHits = 0;
    let upgrades = 0;
    let stylesheetRedirectHits = 0;
    let sessionCookie;
    const { origin: forbidden } = await fixture(t, (_, response) => {
      forbiddenHits++;
      response.end("unexpected");
    });
    let reachedHang;
    const hanging = new Promise((resolve) => {
      reachedHang = resolve;
    });
    let reachedKeyboardCheck;
    const keyboardCheck = new Promise((resolve) => {
      reachedKeyboardCheck = resolve;
    });
    const { origin, server } = await fixture(t, (request, response) => {
      const path = new URL(request.url, "http://localhost").pathname;
      if (path === "/hang") {
        reachedHang();
        return;
      }
      if (path === "/keyboard-check") {
        reachedKeyboardCheck(response);
        return;
      }
      if (path === "/keyboard-original") {
        return response.writeHead(200, { "content-type": "text/html" })
          .end(`<h1>Original page</h1>
        <script>fetch('/keyboard-check').then(() => location.assign('/keyboard-replacement'));</script>`);
      }
      if (path === "/keyboard-replacement") {
        return response
          .writeHead(200, { "content-type": "text/html" })
          .end("<h1>Replacement page</h1>");
      }
      if (path === "/start")
        return response
          .writeHead(302, {
            location: "/page?private=token",
            "set-cookie": ["fixture=private; Path=/", "second=present; Path=/"],
          })
          .end();
      if (path === "/redirect-denied")
        return response.writeHead(302, { location: `${forbidden}/` }).end();
      if (path === "/redirect-style")
        return response.writeHead(302, { location: "/hidden.css" }).end();
      if (path === "/hidden.css") stylesheetRedirectHits++;
      if (path === "/page") sessionCookie = request.headers.cookie;
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><title>Fixture</title><h1>Browser fixture</h1>
      <link rel="stylesheet" href="/redirect-style">
      <img src="${forbidden}/image?private=token">
      <p id="status">Ready</p><button id="button">Change status</button>
      <label>Search <input id="search"></label>
      <table><tr><td>First table</td></tr></table>
      <table><tr><td>Second table</td></tr><tr><td>Later row</td></tr></table>
      <canvas width="100" height="48" style="position:fixed;top:300px;left:40px"></canvas>
      <script>
        const status = document.querySelector('#status');
        window.__axiomReadPerformance = () => { status.textContent = 'Page timing helper called'; return null; };
        document.querySelector('#button').onclick = () => { status.textContent = 'Button clicked'; };
        const search = document.querySelector('#search');
        search.onkeydown = e => { if (e.key === 'Enter') status.textContent = 'Entered ' + search.value; };
        const canvas = document.querySelector('canvas');
        canvas.getContext('2d').fillRect(0, 0, 100, 48);
        canvas.onclick = () => { status.textContent = 'Canvas clicked'; };
        new WebSocket(location.origin.replace('http:', 'ws:') + '/socket');
      </script>`);
    });
    server.on("upgrade", (_request, socket) => {
      upgrades++;
      socket.destroy();
    });

    await checkDriver({ executablePath, enforceNetworkAllowlists: true });
    const warnings = t.mock.method(console, "warn");
    browser = await createDriver({
      executablePath,
      tempDir,
      enforceNetworkAllowlists: true,
      localOrigins: [origin],
      allowRequest: (url, method) =>
        new URL(url).origin === origin && method === "GET",
    });

    assert.deepEqual(
      await browser.run({ kind: "capture_start", performanceScript: timing }),
      { capturing: true },
    );
    const launchFallback = warnings.mock.calls.find(({ arguments: args }) =>
      String(args[0]).includes("camoucatLaunchOptions failed"),
    );
    assert.equal(
      launchFallback,
      undefined,
      launchFallback?.arguments.join(" "),
    );
    warnings.mock.restore();
    assert.ok(
      (await browser.run({ kind: "capture_read", stop: false })).performance,
    );
    assert.deepEqual(
      await browser.run({ kind: "navigate", url: `${origin}/start` }),
      { origin, status: 200 },
    );
    assert.deepEqual(sessionCookie?.split(/;\s*/).sort(), [
      "fixture=private",
      "second=present",
    ]);
    const observed = await browser.run({ kind: "read", maxChars: 4_000 });
    assert.equal(observed.title, "Fixture");
    assert.match(observed.snapshot, /Browser fixture/);
    const buttonRef = findAriaRef(observed.snapshot, "button", "Change status");
    const searchRef = findAriaRef(observed.snapshot, "textbox", "Search");
    // Same-document interactions reuse the current ARIA refs and keyboard focus without re-reading.
    await browser.run({ kind: "click", ref: buttonRef });
    const afterClick = await browser.run({ kind: "read", maxChars: 4_000 });
    assert.match(afterClick.snapshot, /Button clicked/);
    const nextSearchRef = findAriaRef(afterClick.snapshot, "textbox", "Search");
    assert.ok(searchRef);
    await browser.run({
      kind: "type",
      ref: nextSearchRef,
      text: "fixture text",
    });
    await browser.run({ kind: "press", key: "Enter" });
    assert.match(
      (await browser.run({ kind: "read", maxChars: 4_000 })).snapshot,
      /Entered fixture text/,
    );
    const viewport = { width: 1280, height: 720 };
    await browser.run({ kind: "preset", script: outline, args: { viewport } });
    const screenshot = await browser.run({ kind: "screenshot" });
    assert.equal(screenshot.width, viewport.width);
    assert.equal(screenshot.height, viewport.height);
    assert.ok(screenshot.bytes instanceof Uint8Array);
    assert.equal(
      Buffer.from(screenshot.bytes.subarray(0, 8)).toString("hex"),
      "89504e470d0a1a0a",
    );
    await browser.run({ kind: "click_at", x: 65, y: 320 });
    assert.match(
      (await browser.run({ kind: "read", maxChars: 4_000 })).snapshot,
      /Canvas clicked/,
    );
    assert.equal(
      (await browser.run({ kind: "preset", script: outline, args: {} }))
        .headings[0].text,
      "Browser fixture",
    );
    const table = await browser.run({
      kind: "preset",
      script: tables,
      args: { index: 1, maxRows: 1 },
    });
    assert.equal(table.rows[0].cells[0].text, "Second table");
    assert.equal(table.rows.length, 1);
    await assert.rejects(
      browser.run({ kind: "navigate", url: `${origin}/redirect-denied` }),
      /URL_NOT_AUTHORIZED/,
    );
    assert.equal(forbiddenHits, 0);
    assert.equal(upgrades, 0);
    assert.equal(stylesheetRedirectHits, 0);
    const captured = await browser.run({ kind: "capture_read", stop: true });
    assert.equal(captured.performance?.origin, origin);
    assert.match(
      (await browser.run({ kind: "read", maxChars: 4_000 })).snapshot,
      /Canvas clicked/,
    );
    assert.ok(
      captured.network.some(
        ({ status, ttfbMs }) => status === 200 && ttfbMs >= 0,
      ),
    );
    assert.ok(
      captured.network.some(
        ({ status, outcome }) =>
          status === 302 && outcome === "URL_NOT_AUTHORIZED",
      ),
    );
    assert.doesNotMatch(JSON.stringify(captured), /private|token|cookie/);
    assert.deepEqual(await browser.run({ kind: "capture_read", stop: false }), {
      capturing: false,
      network: [],
      performance: null,
      dropped: 0,
    });

    await browser.run({ kind: "navigate", url: `${origin}/keyboard-original` });
    assert.match(
      (await browser.run({ kind: "read", maxChars: 4_000 })).snapshot,
      /Original page/,
    );
    (await keyboardCheck).end();
    let heading;
    for (let i = 0; i < 12; i++) {
      const sample = await browser
        .run({ kind: "preset", script: outline })
        .catch(() => null);
      heading = sample?.headings?.[0]?.text;
      if (heading === "Replacement page") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(heading, "Replacement page");
    await assert.rejects(
      browser.run({ kind: "press", key: "Enter" }),
      /STALE_TARGET/,
    );

    const abort = new AbortController();
    const operation = browser.run(
      { kind: "navigate", url: `${origin}/hang` },
      abort.signal,
    );
    await hanging;
    await assert.rejects(
      browser.run({ kind: "read", maxChars: 16 }),
      /BROWSER_BUSY/,
    );
    abort.abort();
    await assert.rejects(operation, /ABORTED/);
    await assert.rejects(
      browser.run({ kind: "read", maxChars: 16 }),
      /BROWSER_CLOSED/,
    );
    await browser.close();
    assert.deepEqual(await readdir(tempDir), []);
  },
);

test(
  "a failed browser close revokes the session and can be retried",
  { timeout: 10_000 },
  async (t) => {
    const executablePath = (
      await readFile(new URL("../browser-path.txt", import.meta.url), "utf8")
    ).trim();
    const tempDir = await mkdtemp(join(tmpdir(), "axiom-camoucat-close-"));
    t.after(() => rm(tempDir, { recursive: true, force: true }));
    const close = t.mock.fn(async () => {});
    close.mock.mockImplementationOnce(async () => {
      throw new Error("temporary close failure");
    });
    const launch = t.mock.method(
      firefox,
      "launchPersistentContext",
      async () => ({
        setDefaultTimeout() {},
        setDefaultNavigationTimeout() {},
        async routeWebSocket() {},
        async route() {},
        pages: () => [
          { url: () => "about:blank", on() {}, isClosed: () => false },
        ],
        on() {},
        close,
      }),
    );
    const browser = await createDriver({
      executablePath,
      tempDir,
      allowRequest: () => false,
    });
    await browser.run({
      kind: "capture_start",
      performanceScript: "() => ({})",
    });
    assert.equal(launch.mock.calls[0].arguments[1].serviceWorkers, "allow");
    assert.equal(
      launch.mock.calls[0].arguments[1].env.AXIOM_CAMOUCAT_NETWORK_SANDBOX,
      undefined,
    );
    await assert.rejects(browser.close(), /BROWSER_CLOSE_FAILED/);
    await assert.rejects(
      browser.run({ kind: "capture_read" }),
      /BROWSER_CLOSED/,
    );
    assert.equal((await readdir(tempDir)).length, 1);
    await Promise.all([browser.close(), browser.close()]);
    assert.equal(close.mock.callCount(), 2);
    assert.deepEqual(await readdir(tempDir), []);
  },
);

test(
  "run_code starts its timeout after browser launch and recreates a closed page in broker mode",
  { timeout: 10_000 },
  async (t) => {
    const executablePath = (
      await readFile(new URL("../browser-path.txt", import.meta.url), "utf8")
    ).trim();
    const tempDir = await mkdtemp(join(tmpdir(), "axiom-camoucat-runcode-"));
    t.after(() => rm(tempDir, { recursive: true, force: true }));
    const events = new Map();
    let pageCounter = 0;
    const makePage = () => {
      const id = ++pageCounter;
      let closed = false;
      const listeners = new Map();
      return {
        id,
        url: () => "https://example.test/",
        isClosed: () => closed,
        viewportSize: () => ({ width: 1280, height: 720 }),
        on(name, fn) {
          listeners.set(name, fn);
        },
        async goto() {
          return { status: () => 200 };
        },
        async close() {
          closed = true;
          listeners.get("close")?.();
        },
      };
    };
    const pagesList = [makePage()];
    t.mock.method(firefox, "launchPersistentContext", async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return {
        setDefaultTimeout() {},
        setDefaultNavigationTimeout() {},
        async routeWebSocket() {},
        async route() {},
        pages: () => pagesList.filter((tab) => !tab.isClosed()),
        async newPage() {
          const next = makePage();
          pagesList.push(next);
          events.get("page")?.(next);
          return next;
        },
        on(name, fn) {
          events.set(name, fn);
        },
        async close() {},
      };
    });
    const browser = await createDriver({
      executablePath,
      tempDir,
      enforceNetworkAllowlists: true,
      allowScripts: true,
      allowRequest: (url) => new URL(url).origin === "https://example.test",
    });
    t.after(() => browser.close());
    const result = await browser.run({
      kind: "run_code",
      code: "async (page) => { await page.close(); return 'closed-first'; }",
      timeoutMs: 150,
    });
    assert.equal(result.value, "closed-first");
    const nav = await browser.run({
      kind: "navigate",
      url: "https://example.test/",
    });
    assert.equal(nav.origin, "https://example.test");
    assert.equal(pagesList.filter((tab) => !tab.isClosed()).length, 1);
  },
);

test(
  "Camoucat supports full ARIA snapshots (>32 elements), run_code, console capture, and extended interactions",
  { timeout: 45_000 },
  async (t) => {
    const executablePath = (
      await readFile(new URL("../browser-path.txt", import.meta.url), "utf8")
    ).trim();
    const tempDir = await mkdtemp(join(tmpdir(), "axiom-camoucat-aria-"));
    const browser = await createDriver({
      executablePath,
      tempDir,
      allowScripts: true,
    });
    t.after(async () => {
      await browser.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    const buttons = Array.from(
      { length: 40 },
      (_, idx) =>
        `<button id="b${idx + 1}" onclick="document.querySelector('#out').textContent='btn-${idx + 1}'">Action ${idx + 1}</button>`,
    ).join("");
    const { origin } = await fixture(t, (request, response) => {
      const path = new URL(request.url, "http://localhost").pathname;
      if (path === "/second") {
        return response
          .writeHead(200, { "content-type": "text/html" })
          .end("<title>Second</title><h1>Second page</h1>");
      }
      response.writeHead(200, { "content-type": "text/html" })
        .end(`<!doctype html>
        <title>Camoucat ARIA</title>
        <div id="out">init</div>
        <div id="hover-state">idle</div>
        <button id="hover-btn" onmouseenter="document.querySelector('#hover-state').textContent='hovered'">Hover me</button>
        <label>Plan <select id="plan" onchange="document.querySelector('#out').textContent='plan-' + this.value">
          <option value="free">Free</option>
          <option value="pro">Pro</option>
        </select></label>
        <button id="ask" onclick="document.querySelector('#out').textContent='prompt-' + prompt('Code?')">Ask</button>
        ${buttons}
        <script>
          console.error("smoke-console-error");
          setTimeout(() => { throw new Error("smoke-uncaught-error"); }, 10);
        </script>`);
    });

    await browser.run({ kind: "navigate", url: `${origin}/` });
    const full = await browser.run({ kind: "read", maxChars: 32_000 });
    const btn40Ref = findAriaRef(full.snapshot, "button", "Action 40");
    await browser.run({ kind: "click", ref: btn40Ref });
    assert.match(
      (await browser.run({ kind: "read", maxChars: 32_000 })).snapshot,
      /btn-40/,
    );

    const beforeHover = await browser.run({ kind: "read", maxChars: 32_000 });
    const hoverRef = findAriaRef(beforeHover.snapshot, "button", "Hover me");
    await browser.run({ kind: "hover", ref: hoverRef });
    assert.match(
      (await browser.run({ kind: "read", maxChars: 32_000 })).snapshot,
      /hovered/,
    );

    const beforeSelect = await browser.run({ kind: "read", maxChars: 32_000 });
    const planRef = findAriaRef(beforeSelect.snapshot, "combobox", "Plan");
    await browser.run({ kind: "select", ref: planRef, values: ["pro"] });
    assert.match(
      (await browser.run({ kind: "read", maxChars: 32_000 })).snapshot,
      /plan-pro/,
    );

    await browser.run({
      kind: "handle_dialog",
      accept: true,
      promptText: "4242",
    });
    const beforeDialog = await browser.run({ kind: "read", maxChars: 32_000 });
    const askRef = findAriaRef(beforeDialog.snapshot, "button", "Ask");
    await browser.run({ kind: "click", ref: askRef });
    assert.match(
      (await browser.run({ kind: "read", maxChars: 32_000 })).snapshot,
      /prompt-4242/,
    );

    await browser.run({ kind: "resize", width: 1024, height: 640 });
    await browser.run({ kind: "screenshot" });
    await browser.run({ kind: "scroll", direction: "down", amount: 50 });
    await assert.rejects(
      browser.run({ kind: "click_at", x: 10, y: 10 }),
      /STALE_TARGET/,
    );
    const codeResult = await browser.run({
      kind: "run_code",
      code: "async (page, context) => ({ title: await page.title(), viewport: page.viewportSize(), pages: context.pages().length })",
      timeoutMs: 10_000,
    });
    assert.deepEqual(codeResult.value, {
      title: "Camoucat ARIA",
      viewport: { width: 1024, height: 640 },
      pages: 1,
    });
    await browser.run({
      kind: "run_code",
      code: "(async () => { globalThis.__axiomIifeSingle = (globalThis.__axiomIifeSingle ?? 0) + 1; })()",
      timeoutMs: 5_000,
    });
    const iifeCount = await browser.run({
      kind: "run_code",
      code: "return globalThis.__axiomIifeSingle;",
      timeoutMs: 5_000,
    });
    assert.equal(iifeCount.value, 1);

    await browser.run({ kind: "wait", timeMs: 60 });
    const logs = await browser.run({
      kind: "console",
      level: "error",
      limit: 20,
      clear: false,
    });
    assert.ok(
      logs.entries.some((entry) => entry.text.includes("smoke-console-error")),
    );
    assert.ok(
      logs.entries.some(
        (entry) =>
          entry.level === "pageerror" &&
          entry.text.includes("smoke-uncaught-error"),
      ),
    );

    await browser.run({ kind: "navigate", url: `${origin}/second` });
    await browser.run({ kind: "navigate_history", action: "back" });
    assert.equal(
      (await browser.run({ kind: "read", maxChars: 32_000 })).title,
      "Camoucat ARIA",
    );
  },
);
