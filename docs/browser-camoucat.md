# Browser automation with Camoucat

Axiom's `browser-camoucat` skill and extension are powered by the pinned **Camoucat** launcher (`camoucat@0.5.11` / Firefox build `159.0-beta.47`). The skill routes browser tasks to the extension's available methods and loads API-specific guidance on demand. The extension owns one temporary browser context per Axiom session. It starts on the first browser operation and discards the context on session reset or exit.

DAG child agents get the browser tools and skill when the extension is enabled. Each child opens its own context and closes it when the task ends. Browser network and image settings apply to child browsers.

## Docker

Build the Axiom runtime image with the pinned browser and driver. New Docker sessions expose the extension by default when the bundled driver is available. `--browser off` disables it. Use `--browser camoucat` to request it explicitly, including when reopening a session that previously had it disabled.

```sh
npm run docker:build
npm run axiom -- --docker \
  --skill browser-camoucat -p 'Open https://example.com and inspect the rendered page.'
```

## Native installation

The base install has no browser dependency. Native installation currently supports Linux x64 and arm64. It needs the browser libraries, `unzip`, and a C compiler for the network sandbox helper. See the Dockerfile for Debian package names. On macOS, use Axiom's Docker mode. Enable the native driver per session with `--browser camoucat`.

```sh
mkdir -p ~/.axiom/browser-camoucat
cp plugins/browser-camoucat/package*.json plugins/browser-camoucat/*.mjs \
  plugins/browser-camoucat/*.c plugins/browser-camoucat/*.py ~/.axiom/browser-camoucat/
npm --prefix ~/.axiom/browser-camoucat ci --omit=dev --ignore-scripts
npm --prefix ~/.axiom/browser-camoucat run install:browser
npm run axiom -- --browser camoucat
```

By default, Firefox handles requests directly, including redirects, streaming responses, WebSockets, and WebRTC. Browser input tools are available with either workspace permission. New windows and tabs become the active page, and downloads are saved to the session's temporary directory. Firefox validates HTTPS certificates by default. Use `--browser-ignore-https-errors` when testing a development site with an untrusted certificate.

Set `AXIOM_NETWORK_ALLOWLISTS=1` when launching Axiom to enable the browser socket restrictions, the broker origin, request method and address checks, and `web_fetch` grants. In this mode, each navigation, redirect, and subresource origin needs a repeatable `--browser-origin` grant matching its scheme, host and port. Loopback requires an exact grant, private addresses outside loopback are blocked, and browser input and HTTP write methods require a read-write session. The broker also limits request size, duration, and concurrency. Update the native driver and helper together or rebuild the Docker image to apply the new default.

## Working with the browser

- `browser_capabilities` reports the session's methods, presets, `aria_snapshot`, `run_code`, `console`, `extended_interactions`, and `network_allowlists_enabled` setting.
- `browser_navigate` loads a page (and `browser_navigate_history` handles `back`, `forward`, and `reload`). Use `browser_read_page` for the full Accessibility Tree (ARIA snapshot) with inline `[ref=...]` handles (optional `depth`, `boxes`, `max_chars`), and `browser_screenshot` for visual review or coordinate clicks. Within the same document, `observation_id` can be reused across sequential interactions until navigation, scroll (for screenshot coordinates), resize, DOM detachment, or `STALE_TARGET` invalidates it.
- `browser_console` reads captured `console` logs and uncaught `pageerror` exceptions with optional level filtering (`all`, `error`, `warning`, `info`, `debug`) and clearing.
- Extended interaction tools cover `browser_hover`, `browser_select`, `browser_drag`, `browser_scroll` (viewport wheel or ref scroll-into-view), `browser_upload` (scoped to connected directories and session temp storage), `browser_resize`, `browser_wait`, `browser_handle_dialog` (pre-arming dialog accept/dismiss + recorded dialog history), and full Playwright key chords in `browser_press` (e.g. `Control+a`, `Meta+k`).
- When `browser_capabilities` reports `local_files`, pass an absolute `file://` URL to open a file from a connected directory or the session temporary directory. A private browser preview loads relative assets from the same file scope. HTTP(S) requests from the preview follow the session's network permission.
- `browser_tabs` lists open pages and can switch to a tab by ID. Use `browser_downloads` to find completed downloads and their paths before closing the browser. Both tools are available in the default network mode.
- `browser_close` closes the current session's browser and releases its temporary profile. It also works in read-only sessions. A later navigation opens a fresh browser.
- `browser_screenshot` returns a PNG as a tool image with CSS viewport size and the observation ID. Use the current image for coordinate actions such as clicking a Canvas. Structural reads remain available to sessions that disable images.
- `browser_run_preset` runs the packaged outline, visible-table extractor, performance sample, or `visual-style` measurement. The visual preset collects computed colors, type sizes, and region areas at a requested CSS viewport without screenshots. Add `geometry: true` to targets that need raw layout boxes and horizontal overflow measurements. Existing native installations need the updated driver files, and existing Docker images need a rebuild.
- `browser_start_capture` and `browser_read_capture` manage a bounded window of page performance and request metadata. Start the capture before reproducing a slow click or navigation. The default mode records Firefox responses and network failures. The restricted mode records broker outcomes and upstream timing.
- `browser_run_checks` opens a preview and runs up to 32 ordered checks in the same browser session. Use `visible` with a CSS selector, `text` with a selector and expected substring, or `click` with an accessible role and exact name. The tool stops at the first failure or the 90-second limit. It returns the completed step count and can include one screenshot (`on_failure`, `always`, or `never`). Clicks use the session's existing action permissions. An installed driver with check support advertises it in `browser_capabilities`.
- The current headless driver has no in-session human takeover interface. When real verification is needed, the skill pauses and tells the user which step is blocked.

The skill's `references/` directory contains method guidance. Its `scripts/` directory contains fixed page-side presets loaded from the runtime package. The browser tool takes a preset ID and validated arguments.

## Playwright `browser_run_code`

`browser_run_code` (direct Playwright `page` and `context` API) is available by default in a read-write session with the browser enabled. Use `--no-browser-allow-scripts` to disable it for the session.

```sh
npm run axiom -- --browser camoucat --permission read-write
```

For the Docker launcher, add `--docker`. An existing native driver install needs the updated plugin files, and an existing Docker image needs to be rebuilt.

- `browser_run_code` directly exposes the live Playwright `page` and `context` objects (accepting either `async (page, context) => { ... }` or a function body referencing `page` and `context`), enabling multi-step Playwright automation, routing, isolated-world `page.evaluate(...)`, main-world `page.evaluate('mw:...')`, and developer inspection (default timeout 30,000 ms, up to 600,000 ms). Runtime errors return `CODE_EXECUTION_ERROR` without closing the browser.

## Verification

Run `npm run test:browser-local` against the installed driver. The local fixtures test real PNG delivery, viewport clicks, performance collection, an unapproved redirect, Playwright `browser_run_code`, and cleanup after a deadline. Set `AXIOM_BROWSER_INSTALL_DIR` if the driver is installed outside the native default. The separate `npm run test:image-gateway` probe checks whether a configured gateway forwards a tool-returned image to its model.

[Skill entry](../packages/harness/src/prompts/skills/browser-camoucat/SKILL.md) · [Browser contract](./browser-agent-spec.md) · [Browser architecture](./browser-agent-plan.md) · [Live model image probe](../packages/core/test/image.gateway.ts)
