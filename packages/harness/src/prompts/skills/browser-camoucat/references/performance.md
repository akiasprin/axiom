# Performance

Use `browser_run_preset` with the advertised `performance-observer` ID and the registered argument schema. Run it on the intended tab after the user-relevant load or interaction. Run it again for a fresh sample from that document when needed. For a before-and-after comparison, record the page state and compare under similar conditions.

The preset returns bounded navigation, paint, largest contentful paint, and recent resource timing data where the browser exposes them. Times are milliseconds relative to the document's performance time origin for timestamps, and milliseconds elapsed for durations. Report missing fields and resource truncation as coverage limits. Browser timing buffers and per-origin visibility can limit the sample. Resource rows are timing entries and may include cached loads.

The driver evaluates the fixed preset source for each snapshot. The preset reads the browser's timing buffers, disconnects its temporary paint observer, and returns the result directly. URL fields retain only a bounded HTTP(S) origin.

To collect metrics alongside a bounded network capture, check the session's capture capability, call `browser_start_capture` before the authorized action, then call `browser_read_capture`. Use `stop: true` on the final read when supported. The performance snapshot describes the current document, so read it before leaving the page whose timings matter. See [network](network.md) for request metadata and scope.
