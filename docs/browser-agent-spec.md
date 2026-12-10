# Browser agent contract

**Status** · Core contract implemented by the Camoucat runtime (`plugins/browser-camoucat/`); optional future extensions are listed at the end. See [Browser automation with Camoucat](./browser-camoucat.md) for usage and CLI flags. [Architecture and status](./browser-agent-plan.md)

## Core invariants

- **Zero overhead when disabled:** When `--browser off` (or uninstalled natively), no `browser_*` tools register and no browser process starts.
- **Single owner, serial execution:** Browser tools are never `parallelSafe`. Each root session and each DAG child owns its own temporary browser context and serializes operations in model call order.
- **Untrusted page data:** Page text, DOM attributes, network/performance captures, and script results are untrusted inputs to the model. Permissions and network grants come exclusively from the host.
- **No automatic replay on unknown effects:** After cancellation, timeout, or failure with possible side effects, observe current state before retrying; if a custom script times out or fails after dispatch, the driver closes the context and reports `EFFECT_UNKNOWN`.
- **Fresh observations on resume:** `--resume` restores the conversation transcript only; prior tab IDs, observations, and refs expire and require fresh navigation.

## Model-visible tools

The Camoucat extension exposes a compact, bounded tool set validated by [browser_tools.ts](../packages/harness/src/browser/browser_tools.ts) with budgets in [tools.ts](../packages/settings/src/tools.ts):

| Tool group | Tools & contract |
| --- | --- |
| Discovery & lifecycle | `browser_capabilities` (advertises enabled methods, presets, `aria_snapshot`, `local_files`, `run_code`, `console`, `extended_interactions`, `network_allowlists_enabled`), `browser_tabs` (list/switch), `browser_downloads`, `browser_close` (works in read-only too). |
| Navigation & reading | `browser_navigate` (HTTP(S) or authorized `file://` preview, optional `wait_until` and `timeout_ms`), `browser_navigate_history` (`back`/`forward`/`reload`), `browser_read_page` (full Accessibility Tree YAML ARIA snapshot with inline `[ref=...]` handles, optional `depth`, `boxes`, `max_chars` up to 100k), `browser_screenshot` (tool image PNG + CSS viewport size + `observation_id`). |
| Interaction | Ref-based and coordinate input actions (`browser_click`, `browser_click_at`, `browser_type`, `browser_press` with full Playwright key chords, `browser_hover`, `browser_select`, `browser_drag`, `browser_scroll`, `browser_upload` scoped to connected dirs/tempDir, `browser_resize`, `browser_wait`, `browser_handle_dialog`). Observations can be reused within the same document and return `STALE_TARGET` after navigation, resize, DOM detachment, or tab switch. |
| Debugging, presets, checks & capture | `browser_console` (ring buffer of up to 500 `console` messages and `pageerror` exceptions), `browser_run_preset` (outline, visible table up to 200 rows, performance sample, `visual-style`), `browser_run_checks` (up to 32 ordered `visible` / `text` / `click` steps within 90 s + optional screenshot), `browser_start_capture` / `browser_read_capture` (bounded performance and request metadata). |
| Playwright code | `browser_run_code` (direct Playwright `page` and `context` API access for developer automation, supporting both isolated-world `page.evaluate(...)` and main-world `page.evaluate('mw:...')`, returning `CODE_EXECUTION_ERROR` without closing the browser). Enabled by default in read-write sessions; disable with `--no-browser-allow-scripts`. |

## Network and error contract

- **Default vs. allowlist network mode:** By default, Firefox handles requests directly (use `--browser-ignore-https-errors` for local self-signed dev servers). Setting `AXIOM_NETWORK_ALLOWLISTS=1` routes browser egress through the local broker and `network-sandbox` helper, requiring exact `--browser-origin` grants for navigations, redirects, and subresources, blocking private non-loopback addresses, and restricting HTTP write methods and browser input to read-write sessions.
- **Stable error codes:** Tool results report structured errors such as `INVALID_ARGUMENTS`, `METHOD_DISABLED`, `BROWSER_BUSY`, `URL_NOT_AUTHORIZED`, `NETWORK_BLOCKED`, `STALE_TARGET`, `TAB_NOT_FOUND`, `TIMEOUT`, `ABORTED`, `EFFECT_UNKNOWN`, and `BROWSER_CLOSED`, redacting sensitive local paths and credentials.

## Optional future extensions (deferred)

Keep additions minimal and opt-in only when real workflows require them:

- **Cropped visual zoom:** Bounded region screenshots carrying an explicit model-pixel to CSS-viewport coordinate map tied to `observation_id`. [Proposed media work](./media-capabilities.md#proposed-media-work)
- **Assisted login / persistent profiles:** Explicit user-selected profile or visible browser handoff, keeping raw cookies and credentials outside model-facing tools.
- **Scoped file upload grants:** Host-issued single-use file grants bound to session, origin, path, and size.

[Browser user guide](./browser-camoucat.md) · [Camoucat configuration](./camoucat-configuration.md) · [Roadmap](./README.md#roadmap)
