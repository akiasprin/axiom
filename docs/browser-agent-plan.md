# Browser agent architecture and status

**Status** · Implemented with Camoucat (`plugins/browser-camoucat/`) for Docker and supported Linux installations. Root sessions and DAG children each own an isolated browser context with explicit `browser_close` and session-end cleanup. [Browser user guide](./browser-camoucat.md) · [Browser contract](./browser-agent-spec.md)

## Design trade-offs

Axiom keeps browser automation optional, lightweight, and separate from the base native install:

- **Static vs. interactive split:** `web_fetch` handles lightweight static HTTP(S) text retrieval; the optional Camoucat extension handles rendered DOM, screenshots, pointer/keyboard actions, checks, and Playwright code through the standard Axiom loop and image contract. [Media capabilities](./media-capabilities.md) · [Agent loop](./agent-loop.md)
- **Trusted local extension first:** The driver attaches through `ExtensionHost` with explicit CLI lifecycle ownership rather than adding a separate MCP server layer. When disabled, startup imports no driver and registers no `browser_*` tools. [Extensions](./extensions.md)
- **Structured reads + screenshots:** Routine interaction uses bounded DOM observations and short-lived element refs; visual targets (such as Canvas) use PNG screenshots with viewport metadata. Browser tools always execute serially (`parallelSafe: false`).
- **Process-level isolation:** Each Axiom session gets its own temporary profile and browser context, started lazily on first use and closed on `/new`, reset, or exit. Under `AXIOM_NETWORK_ALLOWLISTS=1`, the pinned `network-sandbox` helper and local broker enforce per-origin grants and socket boundaries.

## Actual directory layout

```text
packages/
  harness/
    src/browser/
      index.ts              # Harness browser extension entry point
      browser_tools.ts      # Tool schemas, validation, and driver dispatch
      browser_helpers.ts    # Observation formatting and result budgets
      local_files.ts        # Authorized local file:// preview scoping
    src/prompts/skills/
      browser-camoucat/     # Built-in skill instructions, references, and page presets
  settings/src/tools.ts     # toolDefaults.browser budgets and limits
plugins/
  browser-camoucat/
    pins.mjs                # Pinned Camoucat launcher and browser build versions
    install.mjs             # Explicit native browser installer
    index.mjs               # Camoucat launcher, session/tab lifecycle, ARIA refs, run_code, and presets
    broker.mjs              # Optional allowlist HTTP(S) broker (AXIOM_NETWORK_ALLOWLISTS=1)
    isolation.mjs           # Per-session XDG/TMPDIR/Xvfb isolation
    network-sandbox.c       # Compiled Linux socket sandbox helper
    tls-transport.py        # Broker upstream TLS helper
```

## Verification status

- **Implemented & tested locally (`npm run test:browser-local`):** real PNG delivery, viewport coordinate clicks, performance capture, unapproved redirect blocking, Playwright `browser_run_code` (including main-world `mw:` evaluation), and context cleanup after deadlines.
- **Target-gateway image probe (`npm run test:image-gateway`):** verifies that a configured gateway forwards tool-returned PNGs to the model before relying on visual browser workflows. [Live image probe](../packages/core/test/image.gateway.ts)
- **Remaining optional checks:** verify target-environment egress for WebSockets, service workers, and redirects separately in both native Linux and Docker deployments when enabling `AXIOM_NETWORK_ALLOWLISTS=1`. [Browser verification](./browser-camoucat.md#verification) · [Roadmap](./README.md#roadmap)
