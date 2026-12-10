import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";

const e2eDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(e2eDir, "../../../..");

interface FixtureHandle {
  bridgeUrl: string;
  controlUrl: string;
  pairingCode: string;
  close: () => Promise<void>;
}

async function startFixtureServer(): Promise<FixtureHandle> {
  const proc: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ["--experimental-strip-types", path.join(e2eDir, "fixture_server.ts")],
    { cwd: repoRoot, stdio: ["pipe", "pipe", "pipe"] },
  );

  let stderr = "";
  proc.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  const ready = await new Promise<{
    bridgeUrl: string;
    controlUrl: string;
    pairingCode: string;
  }>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(new Error(`Fixture server timed out. stderr:\n${stderr}`));
    }, 15_000);

    proc.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const idx = buffer.indexOf("\n");
      if (idx >= 0) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buffer.slice(0, idx)));
        } catch (err) {
          reject(err);
        }
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Fixture server exited (${code}). stderr:\n${stderr}`));
    });
  });

  return {
    ...ready,
    close: async () => {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          proc.once("exit", () => resolve());
          setTimeout(resolve, 3_000);
        });
      }
    },
  };
}

/**
 * Visible position: fixed boxes within 10px of the viewport's top or bottom.
 * iOS Safari tints its bars from those, so the drawer must never leave one.
 */
function fixedAtViewportEdges(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>("body *"))
      .filter((el) => {
        const style = getComputedStyle(el);
        if (style.position !== "fixed" || style.visibility === "hidden")
          return false;
        const rect = el.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.right > 0 &&
          rect.left < innerWidth &&
          (rect.top < 10 || rect.bottom > innerHeight - 10)
        );
      })
      .map((el) => el.id || el.className.toString()),
  );
}

function attachRuntimeErrorCollector(page: Page): () => string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      // Expected initial 401 before pairing is normal HTTP status logging.
      if (text.includes("status of 401")) return;
      errors.push(`console.error: ${text}`);
    }
  });
  return () => errors;
}

async function pairAndOpenAlpha(
  page: Page,
  fixture: FixtureHandle,
): Promise<void> {
  await page.goto(fixture.bridgeUrl);
  await expect(page.locator("#pair-scrim")).toBeVisible();
  await page.fill("#pair-code-input", fixture.pairingCode);
  await page.fill("#pair-name-input", "Playwright Desktop");
  await page.click("#pair-submit-btn");
  await expect(page.locator("#pair-scrim")).toBeHidden();
  await expect(page.locator("#session-list .session-item")).toHaveCount(2);

  // Select Alpha Engineering if not already active
  const alphaRow = page.locator("#session-list .session-item", {
    hasText: "Alpha Engineering",
  });
  await alphaRow.click();
  await expect(page.locator("#m-title")).toHaveText("Alpha Engineering");
}

let fixture: FixtureHandle;

test.beforeAll(async () => {
  fixture = await startFixtureServer();
});

test.afterAll(async () => {
  await fixture?.close();
});

test("1. pairs with real BridgeServer, serves PWA manifest & strict CSP with zero runtime errors", async ({
  page,
}) => {
  const getErrors = attachRuntimeErrorCollector(page);
  await pairAndOpenAlpha(page, fixture);

  // Verify PWA manifest link & endpoint
  const manifestHref = await page
    .locator('link[rel="manifest"]')
    .getAttribute("href");
  expect(manifestHref).toBe("/manifest.webmanifest");
  const manifestRes = await page.request.get(
    `${fixture.bridgeUrl}/manifest.webmanifest`,
  );
  expect(manifestRes.status()).toBe(200);
  expect(manifestRes.headers()["content-type"]).toContain(
    "application/manifest+json",
  );

  expect(getErrors()).toEqual([]);
});

test("2. streams live replies with KaTeX and displays scroll-to-bottom pill with unread state", async ({
  page,
}) => {
  const getErrors = attachRuntimeErrorCollector(page);
  await pairAndOpenAlpha(page, fixture);

  // Send a live message through the composer
  await page.fill("#m-input", "Hello live bridge");
  await page.click("#m-send-btn");

  await expect(page.locator("#m-stream")).toContainText("Hello live bridge");
  await expect(page.locator("#m-stream")).toContainText(
    "Reply for Hello live bridge",
  );
  // KaTeX math rendered cleanly without raw $...$
  await expect(page.locator("#m-stream .katex")).toBeVisible();

  // Emit enough messages to make #m-stream overflow, scroll up, then trigger a new live message
  await page.request.post(`${fixture.controlUrl}/emit-live-messages`, {
    data: { count: 8 },
  });
  await expect(page.locator("#m-stream")).toContainText(
    "Live streamed paragraph #8",
  );

  await page.evaluate(() => {
    const stream = document.getElementById("m-stream")!;
    stream.scrollTop = 0;
    stream.dispatchEvent(new Event("scroll"));
  });

  await expect(page.locator("#btn-scroll-bottom")).toBeVisible();

  // Emit one more live message while scrolled up -> unread label appears
  await page.request.post(`${fixture.controlUrl}/emit-live-messages`, {
    data: { count: 1 },
  });
  await expect(page.locator("#btn-scroll-bottom")).toContainText(
    "New messages",
  );

  // Click pill -> scrolls to bottom and hides pill
  await page.click("#btn-scroll-bottom");
  await expect(page.locator("#btn-scroll-bottom")).toBeHidden();
  expect(getErrors()).toEqual([]);
});

test("3. renders approval card with WASM formatter worker under strict CSP and submits decision", async ({
  page,
}) => {
  const getErrors = attachRuntimeErrorCollector(page);
  await pairAndOpenAlpha(page, fixture);

  await page.request.post(`${fixture.controlUrl}/emit-approval`);
  const card = page.locator('[data-interaction-call-id="call_e2e_approval"]');
  await expect(card).toBeVisible();
  await expect(card).toContainText("Verify live approval and WASM formatter");

  // Give the real WASM formatter worker a moment to format the Python inline snippet
  await expect(card.locator(".approval-command")).toContainText("print(x)");

  await card.getByRole("button", { name: "Allow" }).click();
  await expect
    .poll(async () => {
      const res = await page.request.get(
        `${fixture.controlUrl}/approval-status`,
      );
      const body = (await res.json()) as { approved: boolean | null };
      return body.approved;
    })
    .toBe(true);

  expect(getErrors()).toEqual([]);
});

test("4. upgrades Task DAG (list, detail, timing) and Worktree Diff (Prism TS, lazy Rust, tree, Split)", async ({
  page,
}) => {
  const getErrors = attachRuntimeErrorCollector(page);
  await pairAndOpenAlpha(page, fixture);

  // Open Inspector pane
  await page.click("#btn-toggle-bento");
  const dagCard = page.locator("#bento-dag-card");
  await expect(dagCard).toBeVisible();

  // Task list beside the detail; the failed task is selected first.
  const list = dagCard.locator('[data-dag-node-list="true"]');
  const detail = dagCard.locator(".dag-inspector-pane");
  await expect(list.locator("[data-node-id]")).toHaveCount(4);
  await expect(detail.locator("h3")).toHaveText("n4");
  await expect(detail).toContainText("Threshold exceeded");
  const boxes = await dagCard.evaluate((card) => {
    const left = card
      .querySelector('[data-dag-node-list="true"]')
      ?.getBoundingClientRect();
    const right = card
      .querySelector(".dag-inspector-pane")
      ?.getBoundingClientRect();
    return { listW: left?.width ?? 0, rightW: right?.width ?? 0 };
  });
  expect(boxes.listW).toBeGreaterThan(280);
  expect(boxes.rightW).toBeGreaterThan(boxes.listW);

  // Timing recorded by the host reaches the row.
  await expect(list.locator('[data-node-id="n1"]')).toContainText("2m 05s");
  await expect(list.locator('[data-node-id="n3"]')).toContainText(
    "Waiting on n2",
  );

  // Rows and dependency chips change the selection; arrow keys move it.
  await list.locator('[data-node-id="n3"]').click();
  await expect(detail.locator("h3")).toHaveText("n3");
  await detail.locator(".dag-dep-chip", { hasText: "n2" }).click();
  await expect(detail.locator("h3")).toHaveText("n2");
  await expect(detail).toContainText("Implement worker");
  await expect(detail).toContainText("750 output tokens");
  const scope = detail.getByRole("button", { name: /Write scope/ });
  await scope.click();
  // The task revision stays the same as live activity arrives via SSE.
  const update = await page.request.post(
    `${fixture.controlUrl}/emit-task-activity`,
  );
  expect(update.ok()).toBeTruthy();
  await expect(list.locator('[data-node-id="n2"]')).toContainText(
    "Check worker formatting",
  );
  await expect(detail.locator("ol li").first()).toContainText(
    "Check worker formatting",
  );
  await expect(scope).toHaveAttribute("aria-expanded", "true");
  await list.locator('[data-node-id="n2"]').press("ArrowDown");
  await expect(detail.locator("h3")).toHaveText("n3");

  // Switch to Workspace Changes tab
  await page.click("#btn-inspector-changes");
  const diffCard = page.locator("#bento-diff-card");
  await expect(diffCard).toBeVisible();
  await expect(
    diffCard.locator(".diff-line.add .source-token-keyword").first(),
  ).toHaveText("const");

  // Select Rust file -> lazy Prism rust grammar downloads and highlights "pub"
  await diffCard
    .locator('.file-row[data-file-path="src/core/engine.rs"]')
    .click();
  await expect(
    diffCard.locator(".diff-line.add .source-token-keyword").first(),
  ).toHaveText("pub");

  // Toggle Tree view and collapse src/ folder
  await page.click("#btn-worktree-view-tree");
  const srcFolder = diffCard.locator('[data-folder-path="src"]');
  await expect(srcFolder).toBeVisible();
  await srcFolder.click();
  await expect(srcFolder).toHaveAttribute("aria-expanded", "false");

  // Toggle desktop Split diff mode
  await page.click("#btn-worktree-diff-split");
  await expect(diffCard.locator(".diff-hunk")).toHaveAttribute(
    "data-diff-mode",
    "split",
  );
  expect(getErrors()).toEqual([]);
});

test("mobile task details open above the list and return focus on Escape", async ({
  page,
}) => {
  const getErrors = attachRuntimeErrorCollector(page);
  await pairAndOpenAlpha(page, fixture);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click("#btn-toggle-bento");
  const task = page.locator('#bento-dag-card [data-node-id="n2"]');
  await task.click();
  const sheet = page.locator(".dag-inspector-pane");
  await expect(sheet).toBeVisible();
  await expect(sheet.locator("h3")).toHaveText("n2");
  await expect(sheet.locator("#btn-close-dag-sheet")).toBeFocused();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBe(0);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(task).toBeFocused();
  expect(getErrors()).toEqual([]);
});

test("5. supports ⌘K Command Palette, ⌘⇧F In-Session Search, and mobile 390×844 reload persistence", async ({
  page,
}) => {
  const getErrors = attachRuntimeErrorCollector(page);
  await pairAndOpenAlpha(page, fixture);

  // Open ⌘K Command Palette and switch to Beta Ops via keyboard
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.locator("#command-palette")).toBeVisible();
  await page.fill("#command-palette-input", "beta");
  await page.keyboard.press("Enter");
  await expect(page.locator("#m-title")).toHaveText("Beta Ops");

  // Switch back to Alpha Engineering via Command Palette
  await page.keyboard.press("ControlOrMeta+k");
  await page.fill("#command-palette-input", "alpha");
  await page.keyboard.press("Enter");
  await expect(page.locator("#m-title")).toHaveText("Alpha Engineering");

  // Open In-Session Search via header button and switch to Turns tab
  await page.click("#btn-session-search");
  await expect(page.locator("#session-search-bar")).toBeVisible();
  await page.click("#btn-session-turns-tab");
  await expect(page.locator("#session-turns-list")).toBeVisible();
  await page.click("#btn-session-search-close");
  await expect(page.locator("#session-search-bar")).toBeHidden();

  // Switch to mobile viewport 390x844, toggle light theme, type draft, and reload
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click("#btn-open-drawer");
  await expect(page.locator("#sidebar")).toHaveClass(/open/);
  await page.keyboard.press("Escape");

  await page.click("#btn-theme");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.fill("#m-input", "Persisted mobile draft");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("#m-input")).toHaveValue("Persisted mobile draft");
  expect(getErrors()).toEqual([]);
});

test("6. keeps a long mobile transcript and composer together throughout the drawer motion", async ({
  page,
  request,
}) => {
  const getErrors = attachRuntimeErrorCollector(page);
  await pairAndOpenAlpha(page, fixture);
  await request.post(`${fixture.controlUrl}/emit-live-messages`, {
    data: { count: 60 },
  });
  await expect(
    page.locator("#m-stream").getByText("Live streamed paragraph #60"),
  ).toBeVisible();

  // Mount the virtualized window scroller from a fresh mobile page.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.locator('[data-virtualized="true"]')).toBeVisible();
  await expect(
    page.locator("#m-stream").getByText("Live streamed paragraph #60"),
  ).toBeVisible();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const latestBefore = await page
    .locator("#m-stream")
    .getByText("Live streamed paragraph #60")
    .boundingBox();
  expect(latestBefore).not.toBeNull();
  expect(await fixedAtViewportEdges(page)).toEqual([]);

  await page.click("#btn-open-drawer");
  expect(await fixedAtViewportEdges(page)).toEqual([]);
  // Sample the moving card, not just the settled drawer.
  await page.waitForTimeout(90);
  const middle = await page.evaluate(() => {
    const card = document.querySelector(".paper-col")!.getBoundingClientRect();
    const header = document.querySelector(".m-header")!.getBoundingClientRect();
    const dock = document
      .querySelector("#composer-dock")!
      .getBoundingClientRect();
    const rootStyle = getComputedStyle(document.documentElement);
    const visibleText = Array.from(
      document.querySelectorAll<HTMLElement>(
        "#m-stream [data-index], #m-stream .msg-row",
      ),
    )
      .filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight;
      })
      .map((row) => row.innerText)
      .join("\n");
    return {
      cardHeight: card.height,
      cardTop: card.top,
      cardX: card.x,
      headerTop: header.top,
      dockX: dock.x,
      htmlOverflowY: rootStyle.overflowY,
      visibleText,
      scrollY: window.scrollY,
    };
  });
  expect(middle.cardHeight).toBeLessThan(844);
  expect(middle.cardHeight).toBeGreaterThan(0);
  expect(middle.headerTop).toBeGreaterThanOrEqual(middle.cardTop - 2);
  expect(middle.headerTop).toBeLessThan(200);
  expect(middle.htmlOverflowY).toBe("visible");
  expect(middle.visibleText).toContain("Live streamed paragraph");
  expect(Math.abs(middle.dockX - middle.cardX)).toBeLessThan(2);
  expect(middle.scrollY).toBe(scrollBefore);
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
    "content",
    "#252527",
  );

  // Live events must not clear or re-layout the visible card.
  await request.post(`${fixture.controlUrl}/emit-live-messages`, {
    data: { count: 2, start: 61 },
  });
  await expect(page.locator("#m-stream")).toContainText(
    "Live streamed paragraph #60",
  );
  await expect(page.locator("#m-stream")).not.toContainText(
    "Live streamed paragraph #61",
  );

  await expect(page.locator("#sidebar")).toHaveClass(/open/);
  expect(await fixedAtViewportEdges(page)).toEqual([]);
  // Close (as picking a session does) and sample every frame of the motion:
  // the card grows back to full size, which is when Safari's bar flipped.
  const closing = await page.evaluate(async () => {
    const frames: Array<{
      active: boolean;
      openAttr: boolean;
      edges: number;
      scrollY: number;
      htmlOverflowY: string;
      htmlBg: string;
      scrimRadius: number;
    }> = [];
    document.getElementById("drawer-scrim")!.click();
    const start = performance.now();
    await new Promise<void>((resolve) => {
      const tick = () => {
        const edges = Array.from(
          document.querySelectorAll<HTMLElement>("body *"),
        ).filter((el) => {
          const style = getComputedStyle(el);
          if (style.position !== "fixed" || style.visibility === "hidden")
            return false;
          const rect = el.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.right > 0 &&
            rect.left < innerWidth &&
            (rect.top < 10 || rect.bottom > innerHeight - 10)
          );
        }).length;
        const rootStyle = getComputedStyle(document.documentElement);
        const scrimStyle = getComputedStyle(
          document.getElementById("drawer-scrim")!,
        );
        frames.push({
          active: document.documentElement.dataset.drawer !== undefined,
          openAttr: document.documentElement.dataset.drawerOpen !== undefined,
          edges,
          scrollY: window.scrollY,
          htmlOverflowY: rootStyle.overflowY,
          htmlBg: rootStyle.backgroundColor,
          scrimRadius: parseFloat(scrimStyle.borderRadius) || 0,
        });
        if (performance.now() - start < 600) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    return frames;
  });
  const closingFrames = closing.filter((frame) => frame.active);
  expect(closingFrames.length).toBeGreaterThan(3);
  expect(closingFrames.some((frame) => frame.openAttr)).toBe(false);
  expect(closing.filter((frame) => frame.edges > 0)).toEqual([]);
  expect(
    closingFrames.filter((frame) => frame.scrollY !== scrollBefore),
  ).toEqual([]);
  expect(
    closingFrames.filter((frame) => frame.htmlOverflowY !== "visible"),
  ).toEqual([]);
  // Corners and root backdrop must already be transitioning back before settle,
  // not stuck at 42px / --chrome until the final frame.
  expect(closingFrames.some((frame) => frame.scrimRadius < 35)).toBe(true);
  expect(
    closingFrames.some((frame) => frame.htmlBg !== "rgb(37, 37, 39)"),
  ).toBe(true);
  await expect(page.locator("#sidebar")).not.toHaveClass(/open/);
  await expect(page.locator("html")).not.toHaveAttribute("data-drawer", "");
  await expect(
    page.locator("#m-stream").getByText("Live streamed paragraph #62"),
  ).toBeVisible();
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
    "content",
    "#19191b",
  );
  const latestAfter = await page
    .locator("#m-stream")
    .getByText("Live streamed paragraph #62")
    .boundingBox();
  expect(latestAfter).not.toBeNull();
  // Measurement can adjust document height and scrollY together. The visible
  // reading position, not the absolute scroll number, must stay continuous.
  expect(Math.abs(latestAfter!.y - latestBefore!.y)).toBeLessThan(2);
  expect(getErrors()).toEqual([]);
});

test("7. runs inline preview scripts without Bridge origin storage or network", async ({
  page,
  request,
}) => {
  await pairAndOpenAlpha(page, fixture);
  await request.post(`${fixture.controlUrl}/emit-html-link`);
  await expect(page.locator("#m-stream")).toContainText(
    "Open interactive preview",
  );
  const entryId = await page
    .locator("#m-stream .msg-row.agent")
    .last()
    .getAttribute("data-entry-id");
  expect(entryId).toBeTruthy();

  const previewResponse = await page.goto(
    `${fixture.bridgeUrl}/api/sessions/sess_alpha/entries/${entryId}/file?src=interactive.html`,
  );
  expect(previewResponse?.status()).toBe(200);
  await page.click("#run-preview");
  await expect(page.locator("#preview-result")).toHaveText("inline script ran");
  await expect(page.locator("#network-result")).toHaveText("blocked");
  await expect(page.locator("#storage-result")).toHaveText("blocked");
  expect(await page.evaluate(() => self.origin)).toBe("null");
});

test("8. asks before enabling local and CDN external scripts", async ({
  page,
  request,
}) => {
  // A stand-in HTTPS CDN; the request never leaves the browser.
  await page.route("https://cdn.axiom.test/cdn.js", (route) =>
    route.fulfill({
      contentType: "text/javascript; charset=utf-8",
      body: `document.getElementById("cdn-result").textContent = "cdn script ran";`,
    }),
  );
  await pairAndOpenAlpha(page, fixture);
  await request.post(`${fixture.controlUrl}/emit-external-html-link`);
  await expect(page.locator("#m-stream")).toContainText(
    "Open external script preview",
  );
  const entryId = await page
    .locator("#m-stream .msg-row.agent")
    .last()
    .getAttribute("data-entry-id");
  const sourceUrl = `${fixture.bridgeUrl}/api/sessions/sess_alpha/entries/${entryId}/file?src=external.html`;

  await page.goto(sourceUrl);
  await expect(
    page.getByRole("heading", { name: "External scripts are blocked" }),
  ).toBeVisible();
  await page
    .getByRole("link", {
      name: "Continue without external scripts",
    })
    .click();
  await expect(page.locator("#local-script-result")).toHaveText("not run");
  await expect(page.locator("#module-result")).toHaveText("not run");
  await expect(page.locator("#cdn-result")).toHaveText("not run");
  await expect(page.locator("#lan-result")).toHaveText("not run");

  await page.goto(sourceUrl);
  await Promise.all([
    page.waitForURL(/\/preview\/[A-Za-z0-9_-]{32}\/$/),
    page
      .getByRole("button", {
        name: "Allow external scripts for this file",
      })
      .click(),
  ]);
  await expect(page.locator("#local-script-result")).toHaveText(
    "local external script ran",
  );
  // ES modules load in CORS mode from the sandbox's null origin.
  await expect(page.locator("#module-result")).toHaveText("module graph ran");
  await expect(page.locator("#cdn-result")).toHaveText("cdn script ran");
  await expect(page.locator("#network-result")).toHaveText("blocked");
  await expect(page.locator("#storage-result")).toHaveText("blocked");
  // Plain-HTTP hosts on the network stay out of reach after consent.
  await expect(page.locator("#lan-result")).toHaveText("not run");
  expect(await page.evaluate(() => self.origin)).toBe("null");

  // Sandboxed subresources omit cookies, so the token (from this address)
  // authorizes listed asset types only. The document still needs the cookie.
  const asset = await request.get(`${page.url()}external.js`, {
    headers: { Origin: "null" },
  });
  expect(asset.status()).toBe(200);
  expect(asset.headers()["access-control-allow-origin"]).toBe("null");
  expect(await asset.text()).toContain("local external script ran");
  // HTML is not an asset type: the token cannot read the document itself.
  expect((await request.get(`${page.url()}external.html`)).status()).toBe(404);
  expect((await request.get(`${page.url()}../external.js`)).status()).toBe(401);
  expect((await request.get(page.url())).status()).toBe(401);
});
