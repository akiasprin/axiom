import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { createBroker } from "../broker.mjs";
import { checkDriver } from "../index.mjs";
import { browserEnvironment } from "../isolation.mjs";
import { supportedPlatform } from "../pins.mjs";

async function fixture(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).once("error", reject),
  );
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function route(url, { method = "GET", headers = {}, body = null } = {}) {
  const result = {};
  result.request = () => ({
    url: () => url,
    method: () => method,
    allHeaders: async () => headers,
    postDataBuffer: () => body,
  });
  result.abort = async () => {
    result.blocked = true;
  };
  result.fulfill = async (response) => {
    result.response = response;
  };
  return result;
}

function brokerFor(t, opts = {}) {
  const lifetime = new AbortController();
  const events = [];
  const broker = createBroker({
    allowRequest: () => true,
    signal: lifetime.signal,
    record: () => (event) => events.push(event),
    ...opts,
  });
  t.after(() => {
    lifetime.abort();
    broker.close();
  });
  return { broker, events };
}

function unexpectedRedirect() {
  assert.fail("The route should not follow a redirect.");
}

test("activation fails closed for a missing pinned browser", async () => {
  await assert.rejects(
    checkDriver({ executablePath: "/missing-camoucat" }),
    /pinned Camoucat|verified Linux/,
  );
  const env = browserEnvironment("/browser", "/profile");
  assert.deepEqual(Object.keys(env).sort(), [
    "AXIOM_CAMOUCAT_EXECUTABLE",
    "HOME",
    "LANG",
    "LC_ALL",
    "MOZ_CRASHREPORTER_DISABLE",
    "PATH",
    "TMPDIR",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
  ]);
  assert.equal(
    browserEnvironment("/browser", "/profile", undefined, true)
      .AXIOM_CAMOUCAT_NETWORK_SANDBOX,
    "1",
  );
});

test(
  "Linux helper defaults to direct sockets and verifies optional network isolation",
  { skip: !supportedPlatform },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "axiom-camoucat-check-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const target = join(directory, "network-sandbox");
    const compiled = spawnSync(
      "cc",
      [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        fileURLToPath(new URL("../network-sandbox.c", import.meta.url)),
        "-o",
        target,
      ],
      { encoding: "utf8" },
    );
    assert.equal(compiled.status, 0, compiled.stderr);
    const direct = spawnSync(target, ["--probe"], {
      env: {},
      encoding: "utf8",
      timeout: 3_000,
    });
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(direct.stdout.trim(), "axiom-browser-sandbox-v3-direct");
    const isolated = spawnSync(target, ["--probe"], {
      env: { AXIOM_CAMOUCAT_NETWORK_SANDBOX: "1" },
      encoding: "utf8",
      timeout: 3_000,
    });
    assert.equal(isolated.status, 0, isolated.stderr);
    assert.equal(isolated.stdout.trim(), "axiom-browser-sandbox-v3-isolated");
    const badFds = spawnSync(target, [], {
      env: { AXIOM_CAMOUCAT_EXECUTABLE: "/usr/bin/true" },
      encoding: "utf8",
    });
    assert.equal(badFds.status, 1);
    assert.match(badFds.stderr, /could not configure/);
  },
);

test("broker requires both the configured loopback origin and an allowed HTTP method", async (t) => {
  let hits = 0;
  const origin = await fixture(t, (_, response) => {
    hits++;
    response.end("ok");
  });
  const noLocal = brokerFor(t, { enforceNetworkAllowlists: true });
  const blockedLocal = route(`${origin}/`);
  await noLocal.broker.route(blockedLocal, unexpectedRedirect);
  assert.equal(blockedLocal.blocked, true);
  assert.equal(noLocal.events[0].outcome, "LOCAL_ORIGIN_REQUIRED");

  const { broker, events } = brokerFor(t, {
    enforceNetworkAllowlists: true,
    localOrigins: [origin],
    allowRequest: (_, method) => method === "GET",
  });
  for (const blocked of [
    route(`${origin}/`, { method: "POST" }),
    route(`ws://${new URL(origin).host}/`),
    route(`http://user:secret@${new URL(origin).host}/`),
    route("http://169.254.169.254/"),
  ]) {
    await broker.route(blocked, unexpectedRedirect);
    assert.equal(blocked.blocked, true);
  }
  const permitted = route(`${origin}/`);
  await broker.route(permitted, unexpectedRedirect);
  assert.equal(permitted.response.body.toString(), "ok");
  assert.equal(hits, 1);
  assert.deepEqual(
    events.map((event) => event.outcome),
    [
      "URL_NOT_AUTHORIZED",
      "INVALID_URL",
      "INVALID_URL",
      "ADDRESS_BLOCKED",
      "FULFILLED",
    ],
  );
});

test("broker applies allowlist checks to service worker script requests", async (t) => {
  const origin = await fixture(t, (_, response) => response.end("worker"));
  const { broker, events } = brokerFor(t, {
    enforceNetworkAllowlists: true,
    localOrigins: [origin],
    allowRequest: (url) => url === `${origin}/worker.js`,
  });
  const allowed = route(`${origin}/worker.js`, {
    headers: { "service-worker": "script", "sec-fetch-dest": "serviceworker" },
  });
  await broker.route(allowed, unexpectedRedirect);
  assert.equal(allowed.response?.body.toString(), "worker");

  const denied = route(`${origin}/denied.js`, {
    headers: { "service-worker": "script" },
  });
  await broker.route(denied, unexpectedRedirect);
  assert.equal(denied.blocked, true);
  assert.deepEqual(
    events.map(({ outcome }) => outcome),
    ["FULFILLED", "URL_NOT_AUTHORIZED"],
  );
});

test("broker defaults to loopback access and HTTP methods outside the allowlist", async (t) => {
  const methods = [];
  const origin = await fixture(t, (request, response) => {
    methods.push(request.method);
    response.end("ok");
  });
  const { broker, events } = brokerFor(t);
  for (const method of ["GET", "POST", "PROPFIND"]) {
    const request = route(`${origin}/`, { method });
    await broker.route(request, unexpectedRedirect);
    assert.equal(request.response?.body.toString(), "ok");
  }
  assert.deepEqual(methods, ["GET", "POST", "PROPFIND"]);
  assert.deepEqual(
    events.map(({ outcome }) => outcome),
    ["FULFILLED", "FULFILLED", "FULFILLED"],
  );
});

test("broker checks redirect methods and target grants before following and redacts capture", async (t) => {
  const forbidden = await fixture(t, () =>
    assert.fail("Denied origin received a request."),
  );
  const origin = await fixture(t, (request, response) => {
    if (request.url.startsWith("/forbidden"))
      response.writeHead(302, { location: `${forbidden}/?token=private` });
    else
      response.writeHead(303, {
        location: "/next?token=private",
        "set-cookie": "private=value",
      });
    response.end();
  });
  const checks = [];
  const { broker, events } = brokerFor(t, {
    enforceNetworkAllowlists: true,
    localOrigins: [origin],
    allowRequest: (url, method) => {
      checks.push([url, method]);
      return new URL(url).origin === origin;
    },
  });
  const denied = route(`${origin}/forbidden?secret=1`);
  await broker.route(denied, unexpectedRedirect);
  assert.equal(denied.blocked, true);
  assert.ok(checks.some(([url]) => url.startsWith(forbidden)));
  const converted = route(`${origin}/redirect`, {
    method: "POST",
    headers: { authorization: "private", cookie: "private" },
  });
  await broker.route(converted, (_request, target) => {
    assert.equal(target.url.pathname, "/next");
    assert.equal(target.method, "GET");
    return { status: 200, body: "handled" };
  });
  assert.equal(converted.response.body, "handled");
  assert.ok(
    checks.some(
      ([url, method]) =>
        url === `${origin}/next?token=private` && method === "GET",
    ),
  );
  assert.deepEqual(
    events.map(({ status }) => status),
    [302, 303],
  );
  assert.ok(
    events.every(
      ({ durationMs, ttfbMs }) => durationMs >= ttfbMs && ttfbMs >= 0,
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(events),
    /private|secret|token|authorization|cookie/,
  );
});

test(
  "TLS worker returns HTTP statuses with and without a pinned IP",
  { timeout: 10_000 },
  async (t) => {
    const python = process.env.AXIOM_BROWSER_TLS_PYTHON;
    if (!python) return t.skip("AXIOM_BROWSER_TLS_PYTHON is unset");
    const origin = await fixture(t, (request, response) => {
      if (request.method === "POST") {
        let bytes = 0;
        request.on("data", (chunk) => {
          bytes += chunk.length;
        });
        request.on("end", () => {
          response.writeHead(200).end(`received:${bytes}`);
        });
        return;
      }
      response
        .writeHead(request.url === "/forbidden" ? 403 : 200)
        .end("Fixture response");
    });
    const child = spawn(
      python,
      [fileURLToPath(new URL("../tls-transport.py", import.meta.url))],
      {
        env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    const lines = createInterface({ input: child.stdout });
    const exit = once(child, "close");
    t.after(() => {
      lines.close();
      child.kill();
    });

    const pinnedUrl = new URL("/forbidden", origin);
    pinnedUrl.hostname = "axiom-worker-fixture.invalid";
    // 3 MiB raw upload encodes to ~4 MiB base64 JSON (> the old 2 MiB StreamReader limit).
    const largePayload = Buffer.alloc(3 * 1024 * 1024, 0x61);
    const requests = [
      { id: 1, url: `${origin}/ok`, timeoutMs: 2_000 },
      { id: 2, url: pinnedUrl.href, pinnedIp: "127.0.0.1", timeoutMs: 2_000 },
      {
        id: 3,
        url: `${origin}/upload`,
        method: "POST",
        bodyBase64: largePayload.toString("base64"),
        timeoutMs: 4_000,
      },
    ];
    const expected = [
      [200, "Fixture response"],
      [403, "Fixture response"],
      [200, `received:${largePayload.length}`],
    ];
    const replies = lines[Symbol.asyncIterator]();
    for (const [index, [expectedStatus, expectedBody]] of expected.entries()) {
      child.stdin.write(`${JSON.stringify(requests[index])}\n`);
      const reply = await Promise.race([
        replies.next(),
        exit.then(([code]) => {
          assert.fail(`TLS worker exited before replying with code ${code}`);
        }),
      ]);
      assert.equal(reply.done, false);
      const result = JSON.parse(reply.value);
      assert.equal(result.id, requests[index].id);
      assert.equal(result.ok, true, result.error);
      assert.equal(result.status, expectedStatus);
      assert.equal(
        Buffer.from(result.bodyBase64, "base64").toString(),
        expectedBody,
      );
    }
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
  },
);

test("broker strips hop headers, bounds payloads, and fulfills compressed content as decoded bytes", async (t) => {
  let hits = 0;
  const origin = await fixture(t, (request, response) => {
    hits++;
    assert.equal(request.headers.host, new URL(origin).host);
    assert.equal(request.headers["proxy-authorization"], undefined);
    assert.equal(request.headers["x-connection-only"], undefined);
    if (request.url === "/huge") {
      response.writeHead(200, { "content-length": 20 * 1024 * 1024 });
      response.flushHeaders();
      return;
    }
    response.setHeader("content-type", "text/plain");
    response.setHeader("content-encoding", "gzip");
    response.end(gzipSync("rendered"));
  });
  const { broker, events } = brokerFor(t, { localOrigins: [origin] });
  const upload = route(`${origin}/upload`, {
    method: "POST",
    body: Buffer.alloc(5 * 1024 * 1024),
  });
  const huge = route(`${origin}/huge`);
  const gzip = route(`${origin}/gzip`, {
    headers: {
      host: "wrong",
      connection: "x-connection-only",
      "x-connection-only": "private",
      "proxy-authorization": "private",
    },
  });
  for (const request of [upload, huge, gzip])
    await broker.route(request, unexpectedRedirect);
  assert.equal(upload.blocked, true);
  assert.equal(huge.blocked, true);
  assert.equal(gzip.response.body.toString(), "rendered");
  assert.equal(gzip.response.headers["content-encoding"], undefined);
  assert.equal(gzip.response.headers["content-type"], "text/plain");
  assert.equal(hits, 2);
  assert.deepEqual(
    events.map((event) => event.outcome),
    ["REQUEST_BODY_BLOCKED", "RESPONSE_TOO_LARGE", "FULFILLED"],
  );
});
