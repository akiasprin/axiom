# Harness extensions

A `HarnessExtension` supplies an ID, description, model instructions, and tools. `ExtensionHost` owns the catalog and enabled set: `setEnabled` checks prerequisites before activation, validates the combined registry (rejecting duplicate tool names), and rolls back on failure. `snapshot()` returns a deterministic registry and matching instructions. [Extension host](../packages/harness/src/extensions/host.ts) · [CLI](../packages/tui/src/app/main.ts)

Tool definitions and instructions change only between root runs (`Agent.run()` receives its definitions at run start). The CLI persists enabled IDs and instructions as a developer item, which `--resume` and `/rewind` restore. `/new` and sessions without saved state fall back to entries marked `defaultEnabled`. Repeatable `--extension <id>` flags override the startup set: optional default or restored extensions warn and stay off if prerequisites fail, whereas an explicitly requested extension fails startup.

Use `/extension` in the terminal to list extensions, `/extension on <id>` to enable one, and `/extension off <id>` to disable it.

## Built-in extensions

| ID | Default | Tools | Requirements & notes |
| --- | --- | --- | --- |
| `semble` | On when `semble` CLI is available | `semble_search`, `semble_find_related` | Semantic code search over connected roots. |
| `image-generation` | On when images are enabled | `generate_image` | Generates or edits images via the configured Images API gateway (`--no-images` disables). |
| `browser-camoucat` (Camoucat) | On in Docker; opt-in on native Linux (`--browser camoucat`) | `browser_*` | Headless Camoucat driver managed per session by the CLI. |

### Semble

Install the Semble CLI with `uv tool install semble` and put `semble` on `PATH`. Semble activates automatically when `semble --version` succeeds, and runs as a host subprocess with a filtered environment, timeout, and cancellation support (separate from the shell command sandbox). `npm run docker:build` bundles Semble **0.8.0** and stores its embedding cache in mounted session storage for reuse across containers. [Semble extension](../packages/harness/src/extensions/semble.ts) · [Dockerfile](../Dockerfile)

- `semble_search` searches all currently connected roots; `semble_find_related` takes a relative file path (and optional `repo` selector) within a 26,000-character output budget.
- Index and grammar caches live under session scratch space. Newly started task-graph children inherit Semble as read-only tools.

### Image generation

`image-generation` exposes `generate_image` (default model `gpt-image-2`, configurable via `--image-model`) backed by the gateway's `/images/generations` and `/images/edits` endpoints with partial-image streaming previews and per-session PNG storage under `<session>.images/`. See [Image generation extension](./media-capabilities.md#image-generation-extension) and [image_generation.ts](../packages/harness/src/extensions/image_generation.ts).

### Browser automation (Camoucat)

The optional Camoucat plugin (`plugins/browser-camoucat/`) attaches through the same `ExtensionHost` catalog with explicit CLI lifecycle ownership (`--browser camoucat` / `--browser off`). Root sessions and DAG children each receive an isolated temporary browser context. See [Browser automation with Camoucat](./browser-camoucat.md).
