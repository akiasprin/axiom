# Input

Use an `observation_id` and inline `[ref=...]` from `browser_read_page` for ref-based actions, or from `browser_screenshot` for coordinate clicks. Within the same document, you may reuse the current `observation_id` across sequential form fills, clicks, and key presses until navigation, viewport changes, or DOM detachment invalidate it (`STALE_TARGET`).

## Core element actions

- `browser_click` — click a `ref` from the current ARIA snapshot.
- `browser_click_at` — click CSS pixel coordinates `(x, y)` from the current viewport screenshot.
- `browser_type` — fill a text control `ref` with Unicode text.
- `browser_press` — send a key or chord (for example `Enter`, `Escape`, `Tab`, `Control+a`, `Meta+k`, `Shift+Tab`).

## Extended interaction & control primitives

- `browser_hover` — hover over a `ref` to reveal tooltips, menus, or hover states.
- `browser_select` — select one or more values or labels in a `<select>` control `ref`.
- `browser_drag` — drag from `source_ref` to `target_ref`.
- `browser_scroll` — scroll the viewport (`direction`: `up`/`down`/`left`/`right`, `amount` in px) or scroll a specific `ref` into view (requires `observation_id`).
- `browser_upload` — attach local files from connected directories or session temp storage to a file input `ref`.
- `browser_resize` — resize the CSS viewport (`width`, `height`, e.g. `390x844` mobile or `1280x800` desktop). Invalidates prior coordinate observations.
- `browser_wait` — wait for `text`, `text_gone`, a CSS `selector` (`state`: `visible`/`hidden`/`attached`/`detached`), or `time_ms`.
- `browser_handle_dialog` — pre-arm `accept` (`true`/`false`) + optional `prompt_text` for the next `alert`/`confirm`/`prompt`/`beforeunload` dialog and read recorded dialog history. Unarmed dialogs are recorded and auto-dismissed so clicks never deadlock.

Leave passwords, recovery phrases, one-time codes, and other authentication secrets for [user handoff](user-handoff.md).
