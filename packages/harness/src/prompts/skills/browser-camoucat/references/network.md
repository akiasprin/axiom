# Network

Use scoped passive capture for authorized troubleshooting when both capture tools are registered and enabled. For page-load timing or resource durations alone, use [performance](performance.md) if its preset is available.

## `browser_start_capture`

For session-scoped capture, call with the declared start arguments just before the relevant authorized navigation or interaction. Keep the capture window limited to that activity and away from sign-in, verification, and other sensitive steps.

## `browser_read_capture`

Read the current capture after the action. Use `stop: true` on the final read when the schema supports it. Work from the returned browser or broker metadata such as origin, method, status, outcome, and timing. Report coverage limits from dropped events, a missing capture, or result truncation. Keep raw credentials, cookies, authorization headers, and request or response bodies outside the report.

Use a separate diagnostics API only if it is explicitly registered and enabled for the session. Keep troubleshooting passive and within the user's requested scope. Leave request interception, injection, and replay outside this workflow.
