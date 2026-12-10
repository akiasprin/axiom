import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import {
  extractUserUrls,
  registerUniversalTools,
  supportsSandboxedCommands,
  WebAccess,
} from "../src/tools/index.ts";

test("extractUserUrls stops at Chinese punctuation and keeps balanced URL brackets", () => {
  const guide = "https://example.com/a.html";
  const wiki = "https://en.wikipedia.org/wiki/Rust_(programming_language)";
  assert.deepEqual(extractUserUrls(`总结 [${guide}](${guide})，顺便对比下`), [
    guide,
  ]);
  assert.deepEqual(extractUserUrls(`（${guide}）以及【${guide}】`), [guide]);
  assert.deepEqual(extractUserUrls(`阅读 ${wiki}。`), [wiki]);
  assert.deepEqual(extractUserUrls(`[${wiki}](${wiki})`), [wiki]);
  assert.deepEqual(extractUserUrls(`阅读 ${wiki})`), [wiki]);
});

test("mailbox instructions extend URL grants for the current run", () => {
  const access = new WebAccess([], true);
  const first = new URL("https://example.com/first");
  const second = new URL("https://example.com/second");
  access.authorizeUserMessage(`Read ${first.href}`);
  access.addUserMessages(["Compare the response", `Also read ${second.href}`]);
  assert.equal(access.isAllowed(first), true);
  assert.equal(access.isAllowed(second), true);
  access.clearUserMessage();
  assert.equal(access.isAllowed(first), false);
});

test("web_fetch reads an authorized page, controls redirects and limits, and keeps long text readable", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "axiom-web-test-"));
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  const origin = "http://192.168.1.200:8792";
  const guide = `${origin}/IR-RAG-Study-Guide.html`;
  const { maxResponseBytes } = toolDefaults.webFetch;
  const access = new WebAccess([], true);
  const registry = registerUniversalTools(new ToolRegistry(), {
    permission: "read-only",
    webAccess: access,
  });
  const ctx = { connectedDirs: [tempDir], tempDir, turn: 1 };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "manual");
    if (url === guide) {
      return new Response(
        "<html><head><title>IR RAG Guide</title></head><body><nav>Menu</nav><main><h1>Guide</h1><p>Retrieval, ranking, and evaluation.</p><script>ignore me</script></main></body></html>",
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    if (url === `${origin}/body-header`)
      return new Response(
        "<html><body><header>Site menu</header><h1>Article title</h1><p>Article body.</p></body></html>",
        { headers: { "content-type": "text/html" } },
      );
    if (url === `${origin}/readme.md`)
      return new Response("# README\nUseful notes.", {
        headers: { "content-type": "text/markdown; charset=utf-8" },
      });
    if (url === `${origin}/data.json`)
      return new Response('{"answer":42}', {
        headers: { "content-type": "application/json" },
      });
    if (url === `${origin}/redirect`)
      return new Response(null, { status: 302, headers: { location: guide } });
    if (url === `${origin}/cross-origin`)
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:9999/private" },
      });
    if (url === `${origin}/loop`)
      return new Response(null, {
        status: 302,
        headers: { location: "/loop" },
      });
    if (url === `${origin}/large`)
      return new Response("x", {
        headers: {
          "content-type": "text/plain",
          "content-length": String(maxResponseBytes + 1),
        },
      });
    if (url === `${origin}/chunked-large`)
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(maxResponseBytes + 1));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/plain" } },
      );
    if (url === `${origin}/full-budget`)
      return new Response(
        "Fetch at the response limit\n".padEnd(maxResponseBytes, "x"),
        {
          headers: { "content-type": "text/plain" },
        },
      );
    if (url === `${origin}/long`)
      return new Response(
        `<main><h1>Long guide</h1>${"<p>Long paragraph about retrieval quality.</p>".repeat(1000)}</main>`,
        { headers: { "content-type": "text/html" } },
      );
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  try {
    assert.throws(
      () => new WebAccess([`${origin}/private`]),
      /Invalid allowed origin/,
    );
    assert.throws(
      () => new WebAccess([`${origin}/#fragment`]),
      /Invalid allowed origin/,
    );
    assert.equal(
      new WebAccess([origin], true).isAllowed(new URL(`${origin}/any-page`)),
      true,
    );
    assert.deepEqual(
      registry.getDefinitions().map((d) => d.name),
      [
        "read",
        "list_dir",
        "grep",
        "view_image",
        ...(supportsSandboxedCommands()
          ? ["exec_command", "exec_read_output"]
          : []),
        "web_fetch",
      ],
    );
    access.authorizeUserMessage(`总结 ${guide}。`);
    const read = await registry.execute(
      "web_fetch",
      JSON.stringify({ url: guide }),
      ctx,
    );
    assert.equal(read.result.isError, undefined);
    assert.match(read.result.content as string, /IR RAG Guide/);
    assert.match(
      read.result.content as string,
      /Retrieval, ranking, and evaluation/,
    );
    assert.doesNotMatch(read.result.content as string, /Menu|ignore me/);
    access.clearUserMessage();

    for (const [url, expected] of [
      [`${origin}/body-header`, /Article body/],
      [`${origin}/readme.md`, /Useful notes/],
      [`${origin}/data.json`, /"answer":42/],
    ] as const) {
      access.authorizeUserMessage(`读 ${url}。`);
      const result = await registry.execute(
        "web_fetch",
        JSON.stringify({ url }),
        ctx,
      );
      assert.equal(result.result.isError, undefined);
      assert.match(result.result.content as string, expected);
      if (url.endsWith("body-header"))
        assert.doesNotMatch(result.result.content as string, /Site menu/);
    }
    access.clearUserMessage();

    const before = requests.length;
    const denied = await registry.execute(
      "web_fetch",
      JSON.stringify({ url: guide }),
      ctx,
    );
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content as string, /URL_NOT_AUTHORIZED/);
    assert.equal(requests.length, before);

    access.authorizeUserMessage(`Open ${origin}/redirect`);
    const redirected = await registry.execute(
      "web_fetch",
      JSON.stringify({ url: `${origin}/redirect` }),
      ctx,
    );
    assert.equal(redirected.result.isError, undefined);
    assert.equal(redirected.result.meta?.url, guide);

    access.authorizeUserMessage(`Open ${origin}/cross-origin`);
    const cross = await registry.execute(
      "web_fetch",
      JSON.stringify({ url: `${origin}/cross-origin` }),
      ctx,
    );
    assert.equal(cross.result.isError, true);
    assert.match(cross.result.content as string, /REDIRECT_NOT_AUTHORIZED/);
    assert.equal(requests.includes("http://127.0.0.1:9999/private"), false);

    access.authorizeUserMessage(`Open ${origin}/loop`);
    const loop = await registry.execute(
      "web_fetch",
      JSON.stringify({ url: `${origin}/loop` }),
      ctx,
    );
    assert.equal(loop.result.isError, true);
    assert.match(loop.result.content as string, /TOO_MANY_REDIRECTS/);

    access.authorizeUserMessage(`Open ${origin}/large`);
    const large = await registry.execute(
      "web_fetch",
      JSON.stringify({ url: `${origin}/large` }),
      ctx,
    );
    assert.equal(large.result.isError, true);
    assert.match(large.result.content as string, /RESPONSE_TOO_LARGE/);

    access.authorizeUserMessage(`Open ${origin}/chunked-large`);
    const chunked = await registry.execute(
      "web_fetch",
      JSON.stringify({ url: `${origin}/chunked-large` }),
      ctx,
    );
    assert.equal(chunked.result.isError, true);
    assert.match(chunked.result.content as string, /RESPONSE_TOO_LARGE/);

    access.authorizeUserMessage(`Open ${origin}/full-budget`);
    const fullBudget = await registry.execute(
      "web_fetch",
      JSON.stringify({ url: `${origin}/full-budget` }),
      ctx,
    );
    assert.equal(fullBudget.result.isError, undefined);
    assert.equal(fullBudget.result.truncated, true);
    assert.equal(fullBudget.result.meta?.bytes, maxResponseBytes);
    const fullBudgetPage = await registry.execute(
      "read",
      JSON.stringify({
        files: [{ path: fullBudget.result.meta?.textPath, limit: 1 }],
      }),
      ctx,
    );
    assert.equal(fullBudgetPage.result.isError, undefined);
    assert.match(
      String(fullBudgetPage.result.content),
      /Fetch at the response limit/,
    );

    access.authorizeUserMessage(`Open ${origin}/long`);
    const long = await registry.execute(
      "web_fetch",
      JSON.stringify({ url: `${origin}/long` }),
      ctx,
    );
    assert.equal(long.result.isError, undefined);
    assert.equal(long.result.truncated, true);
    const textPath = String(long.result.meta?.textPath);
    assert.equal(path.dirname(textPath), tempDir);
    assert.match(
      readFileSync(textPath, "utf8"),
      /Long paragraph about retrieval quality/,
    );
    const page = await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: textPath, offset: 1, limit: 10 }] }),
      ctx,
    );
    assert.equal(page.result.isError, undefined);
    assert.match(page.result.content as string, /Long guide/i);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("bypass web_fetch follows ungranted redirects without changing other sessions' grants", async (t) => {
  t.mock.property(process, "env", {
    ...process.env,
    AXIOM_NETWORK_ALLOWLISTS: "1",
  });
  async function listen(server: Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  }
  const requests: string[] = [];
  const destination = await listen(
    createServer((req, res) => {
      requests.push(req.url!);
      res.end("Redirected page");
    }),
  );
  const target = `${destination}/page`;
  const invalid = `http://user:secret@${new URL(target).host}/private`;
  const origin = await listen(
    createServer((req, res) => {
      requests.push(req.url!);
      const location = req.url === "/credentials" ? invalid : target;
      res.writeHead(302, { location }).end();
    }),
  );
  const start = `${origin}/redirect`;
  const access = new WebAccess();
  assert.equal(access.forPermission("read-only"), access);
  assert.equal(access.forPermission("read-write"), access);
  const bypass = access.forPermission("bypass-permissions");
  assert.equal(bypass.enforceNetworkAllowlists, false);
  assert.equal(bypass.forPermission("bypass-permissions"), bypass);

  const normal = registerUniversalTools(new ToolRegistry(), {
    permission: "read-write",
    webAccess: access,
  });
  const unrestricted = registerUniversalTools(new ToolRegistry(), {
    permission: "bypass-permissions",
    webAccess: access,
  });
  const ctx = { connectedDirs: [os.tmpdir()], tempDir: os.tmpdir(), turn: 1 };
  const read = async (registry: ToolRegistry, url: string) =>
    (await registry.execute("web_fetch", JSON.stringify({ url }), ctx)).result;

  const result = await read(unrestricted, start);
  assert.equal(result.isError, undefined, String(result.content));
  assert.equal(result.meta?.url, target);
  assert.match(String(result.content), /Redirected page/);
  assert.deepEqual(requests, ["/redirect", "/page"]);
  for (const url of ["file:///private", invalid, `${origin}/credentials`]) {
    assert.match(
      String((await read(unrestricted, url)).content),
      /INVALID_URL/,
    );
  }
  assert.deepEqual(requests, ["/redirect", "/page", "/credentials"]);

  assert.equal(new WebAccess().enforceNetworkAllowlists, true);
  assert.match(
    String((await read(normal, start)).content),
    /URL_NOT_AUTHORIZED/,
  );
  access.authorizeUserMessage(start);
  bypass.clearUserMessage();
  assert.match(
    String((await read(normal, start)).content),
    /REDIRECT_NOT_AUTHORIZED/,
  );
  assert.deepEqual(requests, [
    "/redirect",
    "/page",
    "/credentials",
    "/redirect",
  ]);
});

test("web_fetch follows cross-origin redirects without grants when allowlists are disabled", async (t) => {
  const start = "https://example.test/redirect";
  const target = "http://127.0.0.1:9999/page";
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    requests.push(url.href);
    assert.equal(options.method, "GET");
    assert.equal(options.credentials, "omit");
    if (url.href === start)
      return new Response(null, { status: 302, headers: { location: target } });
    return new Response("Redirected page");
  });
  const registry = registerUniversalTools(new ToolRegistry(), {
    webAccess: new WebAccess([], false),
  });
  const ctx = { connectedDirs: [os.tmpdir()], tempDir: os.tmpdir(), turn: 1 };
  const result = await registry.execute(
    "web_fetch",
    JSON.stringify({ url: start }),
    ctx,
  );
  assert.equal(result.result.isError, undefined);
  assert.equal(result.result.meta?.url, target);
  assert.match(String(result.result.content), /Redirected page/);
  assert.deepEqual(requests, [start, target]);
});

test("a URL with a CJK path or host is granted in full, as well as its ASCII prefix", () => {
  const permission = new WebAccess([], true);
  permission.authorizeUserMessage(
    "总结 https://zh.wikipedia.org/wiki/中文维基百科",
  );
  assert.equal(
    permission.isAllowed(new URL("https://zh.wikipedia.org/wiki/中文维基百科")),
    true,
  );
  assert.equal(
    permission.isAllowed(new URL("https://zh.wikipedia.org/wiki/其他页面")),
    false,
  );
  assert.deepEqual(
    extractUserUrls("看 https://example.com/a中文说明").map(decodeURI),
    ["https://example.com/a", "https://example.com/a中文说明"],
  );
  assert.deepEqual(extractUserUrls("打开https://例え.jp/path。谢谢"), [
    "https://xn--r8jz45g.jp/path",
  ]);
  assert.deepEqual(extractUserUrls("链接：https://x.com/p，然后"), [
    "https://x.com/p",
  ]);
});
