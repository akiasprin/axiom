# Page runtime

## `browser_run_preset`

Check the advertised preset IDs and use the registered argument schema for the current browser session. The host resolves the allowlisted ID to fixed packaged code and passes that code to the driver.

| Preset ID | Arguments | Coverage |
| --- | --- | --- |
| `document-outline` | Empty object. | Page title and rendered headings/landmarks in the top-level document. |
| `visible-table` | `index` (zero-based, up to 256) and `maxRows` (default 50, max 200). | Native HTML tables intersecting the viewport. |
| `performance-observer` | Empty object. | Bounded navigation/paint/resource timing metrics. See [performance](performance.md). |
| `visual-style` | `targets` with unique IDs and CSS selectors (up to 32), optional `region`/`geometry`, optional `viewport`. | Computed colors, typography, region areas, and layout geometry without screenshots. |

## `browser_run_code`

Run custom Playwright code with direct access to the live Playwright `page` and `context` objects. Check that `browser_capabilities` reports `run_code: true` and `browser_run_code` is registered (enabled by default in read-write sessions; disable with `--no-browser-allow-scripts`).

- `code` accepts either an async function expression such as `async (page, context) => { ... }` or an async function body directly referencing `page` and `context` and returning a value.
- Use `await page.evaluate(...)` for isolated-world DOM evaluation, or `await page.evaluate("mw:...")` to access page main-world globals (`window.*`) and bypass strict page CSP.
- Can open a fresh browser directly (e.g. `await page.goto(...)`), run complex multi-step Playwright locators, assertions, route interception, viewport changes, or multi-tab workflows in one tool call.
- `timeout_ms` is optional (default 30,000, up to 600,000).
- Runtime exceptions return `CODE_EXECUTION_ERROR` without closing the browser session. Re-observe with `browser_read_page` or `browser_screenshot` afterward if you use ref-based tools next.
