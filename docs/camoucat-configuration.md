# Camoucat configuration reference

A ranked reference for every Camoucat option Axiom can touch, ordered by how much each one is worth in practice. Updated for the versions this repository pins in `plugins/browser-camoucat/pins.mjs`: the TypeScript `camoucat` launcher **0.5.11** (backed by `camoucore` 0.8.1) driving browser build **159.0-beta.47** with `playwright-core` 1.62.0.

Sources: `plugins/browser-camoucat/node_modules/camoucore/dist/camoucat/src/utils.d.ts` (`LaunchOptions`), `sync_api.d.ts`, `server.d.ts`, `fingerprints.d.ts`, `addons.d.ts`, `data-files/warnings.yml`, the browser's own `properties.json`, and Axiom's call site in `plugins/browser-camoucat/index.mjs`.

This is a reference for the launcher and its options. For how Axiom wires the browser into sessions, tools, and network permission, see [Browser automation with Camoucat](./browser-camoucat.md).

## Ranking criteria

Options are grouped into five tiers. The ranking is not alphabetical or by API surface; it follows the value an option delivers:

1. **Does it stop a real leak?** The proxy exit IP and the WebRTC path are the two things Camoucat cannot fix for you.
2. **Does it decide whole-device coherence?** Fonts, GPU, screen, and OS selection move dozens of derived values at once.
3. **Does it change whether the session works or stays believable?** Headless mode, humanize, and the blocking toggles.
4. **Operational cost.** Addons, executable selection, CPU pinning, and caching.
5. **Debuggability.** `debug`, `i_know_what_im_doing`.

Two rules explain most of the "risk" notes below:

- Camoucat draws a complete device identity with fpgen and then repairs it for coherence (fonts, voices, media devices, GPU, screen geometry, scrollbars, Windows caret math and keyboard). **A key you set in `config` skips the repair that belongs to it.**
- Anything listed in `dist/data-files/warnings.yml` raises a `LeakWarning` at launch. Those warnings are the upstream authors' own assessment of detection risk, so they are quoted as the risk column throughout.

## Configuration surfaces

Five layers exist, and they are applied in a fixed order. Mixing them up is the most common source of surprises.

| Layer | Entry point | When it applies |
| --- | --- | --- |
| L1 Launcher options | `Camoucat()`, `NewBrowser()`, `launchServer()`, `launchOptions()`; snake_case keys | Before launch; decides how the identity is drawn |
| L2 Raw properties | The `config` map of L1, keyed by the browser's `properties.json` | Serialized into `CAMOU_CONFIG_1..N`; applied in the browser's C++ layer |
| L3 Firefox prefs | `firefox_user_prefs` plus the build's bundled `.cfg` defaults | Startup, via `CAMOU_PREFS_1..N` chunked like the config |
| L4 Playwright passthrough | Any other camelCase key (`viewport`, `deviceScaleFactor`, `ignoreHTTPSErrors`, ...) | Context and page level |
| L5 Context identity | `NewContext(browser, {preset, os, ff_version, webrtc_ip, proxy, geolocation, ...})` | One identity per context, injected with `addInitScript` |

Mechanics worth remembering:

- `launchOptions()` copies its inputs, so a reused options object does not carry a previous identity's values into the next launch.
- The config map is chunked into `CAMOU_CONFIG_<n>` environment variables (32767 code points per chunk off Windows, 2047 on Windows). Startup prefs use the same chunking in `CAMOU_PREFS_<n>`. Overriding `env` by hand is the easiest way to break this.
- Unknown `config` keys are skipped with a `Skipping unknown patch <key>` line. A wrong value type raises `InvalidPropertyType`.
- `identitySalt()` derives the seed for per-identity draws from the pinned identity (fingerprint, preset, or your own config), so a pinned identity draws the same fonts, voices, GPU, and screen seeds across launches and across both language launchers.

## Tier 1 - Identity coherence and real leaks

The highest value per option. Get these wrong and the rest does not matter.

| Option | Type / default | Effect | Risk and notes |
| --- | --- | --- | --- |
| `proxy` | `{server, username?, password?, bypass?}` / none | Browser-level proxy in Playwright's format | Camoucat cannot fix the exit IP for you. Using a proxy without `geoip` raises the unsuppressible `proxy_without_geoip` warning |
| `geoip` | `string \| boolean` / unset | `true` resolves the proxy's exit IP; an IP string skips the lookup. Sets timezone, `locale:language/region/script`, geolocation, and `webrtc:ipv4/6` in one pass, and decides whether IPv6 is kept (`network:ipv4Only`) without a proxy | Effectively mandatory with a proxy. Needs the optional `maxmind` package; downloads the GeoIP database on first use |
| `geoip_db` | `string` / `camoucat set --geoip` choice | Selects the GeoIP database, for example `"GeoIP AIO by daijro"` | Deprecated sources warn; a database older than its normal refresh window warns too |
| `canvas_noise` | `boolean \| null` / automatic | Randomizes canvas and WebGL readback, the way `privacy.resistFingerprinting` does in Tor Browser, Mullvad, and LibreWolf | Defaults **on** when the identity claims another OS or another GPU, because the real canvas would show the host. Explicitly on or off means the browser reads as a privacy-hardened Firefox, which warns |
| `webgl_config` | `[vendor, renderer]` / drawn | Pins one GPU that fpgen recorded for the target OS; parameters, extensions, and precision formats all follow that machine | Requires `os`; an unrecorded pair throws. Must stay coherent with `canvas_noise` and `screen` |
| `os` | `string \| string[]` / fpgen's real distribution | `"windows"`, `"macos"`, `"linux"`, or a list to draw from. Drives fonts, GPU, caret math, keyboard behavior, scrollbars, and WebGPU visibility | The foundation of the whole identity. Cross-OS impersonation on a software-rendering host still draws a hardware GPU, which reads as a driver failure |
| `fonts`, `custom_fonts_only` | `string[]` / `false` | Adds font families on top of the target OS's own list | `custom_fonts_only` while spoofing an OS is a high-value tell: the font list no longer matches the OS, and throwing when nothing resolves is deliberate |
| `fingerprint_preset` | `boolean \| object` / `undefined` | Uses a bundled **real device** preset: `true` draws one at random, an object pins one. The v150 bundle ships macos 58, windows 168, linux 59; the legacy bundle ships 25/71/17 | More plausible than a synthetic draw. A preset's GPU turns canvas noise on |
| `fingerprint` | fpgen object / drawn | Uses your own fpgen fingerprint | Warns (`custom_fingerprint`), but it is also the identity salt, so it makes the derived draws stable |
| `config` (raw properties) | `object` / drawn | Overrides generated values directly | Each override bypasses its own coherence repair. See the property table below |
| `ff_version` | `number` / the browser's own | Claims another Firefox major version in the UA | Warns: UA version against engine version is an easy mismatch. Rotating between browser builds is the safer route |
| `block_webrtc` | `boolean` / `false` | Disables WebRTC outright | The safe fallback, but "off" is itself a signal. Axiom enables it only in broker mode |

Locale deserves a note of its own: with a proxy and no `geoip`, `no_region` warns that the generated region may not match the IP. With `geoip`, the region comes from the exit IP instead.

## Tier 2 - Run mode and plausibility

These decide whether the session starts at all and whether it looks like a real desktop.

| Option | Type / default | Effect | Risk and notes |
| --- | --- | --- | --- |
| `headless` | `boolean \| "virtual" \| "virtual-gpu"` / `false` | `true` runs patched headless Firefox. `"virtual"` runs a real browser on a private Xvfb display; `"virtual-gpu"` runs a headless Xorg server bound to one GPU | The virtual modes are Linux-only and need `Xvfb` plus `setpriv`, or Xorg plus a GPU driver. Xvfb has no GPU, so canvas and WebGL render in software |
| `gpu`, `require_gpu` | `string \| number` / `$CAMOUCAT_GPU`; `true` | Chooses the GPU for `"virtual-gpu"` by index, render node, card node, PCI address, vendor:device ids, or vendor name | `require_gpu` fails the launch when the browser never rendered on the GPU, which is what `gpu_software_rendering` warns about. `false` downgrades it to a warning |
| `virtual_display` | `string` / none | Attaches to an X display such as `":99"`; `launchOptions()` then sets `DISPLAY` and `GDK_BACKEND=x11` and deletes `WAYLAND_DISPLAY` in the environment it generates | Alternative to `headless: "virtual"`, not a combination. The display string must not outlive the display that owns it |
| `screen` | `Screen` or `{min_width, max_width, min_height, max_height}` / the real display when headed | Bounds the generated screen. Headed launches also clamp the window into the real display | Asking for more than the real display throws in headful mode |
| `window` | `[number, number]` / generated | Fixes the outer window size instead of drawing one | `clampWindowDimensions` still enforces inner <= outer <= avail <= screen |
| `humanize` | `boolean \| number` / off | Human-like cursor movement via Camoucat's Playwright JS `attach()` driver (`myuri`) | Cheap and effective against behavioural detection. Axiom attaches `{ mouse: myuri(), keyboard: raw(), scroll: raw() }` on the launched context |
| `main_world_eval` | `boolean` / `false` | Lets `mw:` init scripts and the `mw:` evaluate prefix run in the page's main JavaScript world | Axiom enables it alongside `browser_run_code` so `page.evaluate("mw:...")` can inspect main-world globals |
| `firefox_user_prefs` | `object` / none | Adds Firefox prefs; each toggle writes on or off so a persistent profile cannot keep a stale value | Can override Camoucat's own prefs, including `media.peerconnection.enabled` and `layout.css.devPixelsPerPx` |
| `args`, `env` | `string[]` / a copy of `process.env` | Browser command line arguments and environment | `env` replaces the generated `CAMOU_CONFIG_*` and fontconfig pointer unless you merge |
| `enable_cache` | `boolean` / `false` | Turns on page and request caching (`browser.cache.memory.enable` and three related prefs) | Uses more memory and works against the "every session looks new" goal |
| `block_images` | `boolean` / `false` | Blocks image requests | Reported to cause detection issues on major WAFs |
| `block_webgl` | `boolean` / `false` | Disables WebGL | Many WAFs check whether WebGL is enabled. Off by default for a reason |
| `disable_coop` | `boolean` / `false` | Disables Cross-Origin-Opener-Policy handling so cross-origin iframe elements, such as a Turnstile checkbox, can be clicked | Sophisticated WAFs can detect it |
| `locale` | `string \| string[]` / from `geoip` | Sets locale(s); the first is used for `Intl`, and the UI language pref `intl.locale.requested` follows | Without a region Camoucat generates one, which may not match the IP |
| `pin_cpu_cores` | `boolean` / `false` | Pins the browser to as many cores as `navigator.hardwareConcurrency` reports (Linux and Windows) | Costs real CPU and serializes concurrent launches. Off by default; without it, the core count is snapped down to a plausible value instead |
| `is_mobile` | Playwright passthrough | Not supported | Camoucat only draws desktop identities, so mobile options leak a desktop UA, platform, fonts, GPU, and screen. The option is ignored rather than emulated |

## Tier 3 - Raw properties (`config`)

These are the browser's own knobs, taken from the `properties.json` beside the executable. Passing a removed key prints a skip line and does nothing. A marker of * bypasses the automatic repair that key would otherwise get.

### navigator, screen, and window

| Property | Type | Notes |
| --- | --- | --- |
| `navigator.userAgent` | str | * Generated from `os` and `ff_version` |
| `navigator.appVersion` | str | Derived from the UA |
| `navigator.oscpu` | str | Kept in step with the UA's architecture on Linux |
| `navigator.platform` | str | * |
| `navigator.language` | str | From `locale` or `geoip` |
| `navigator.hardwareConcurrency` | uint | * Snapped to plausible core counts, capped by the host |
| `navigator.maxTouchPoints` | uint | * A non-zero value also adds `(any-pointer: coarse)` and the Touch interfaces, like a real touchscreen laptop |
| `navigator.doNotTrack` | str | |
| `navigator.globalPrivacyControl` | bool | |
| `screen.width`, `screen.height` | uint | * Bounded by `screen` |
| `screen.availWidth`, `screen.availHeight`, `screen.availTop`, `screen.availLeft` | uint | Keep the taskbar delta |
| `screen.colorDepth`, `screen.pixelDepth` | uint | |
| `window.innerWidth`, `window.innerHeight` | uint | * |
| `window.outerWidth`, `window.outerHeight` | uint | * |
| `window.screenX`, `window.screenY` | int | Clamped inside the screen |
| `window.devicePixelRatio` | double | * Must stay coherent with the screen and the GPU |

### Network and headers

| Property | Type | Notes |
| --- | --- | --- |
| `headers.User-Agent` | str | Setting it by hand warns |
| `headers.Accept-Language` | str | Follows `locale` |
| `headers.Accept-Encoding` | str | |
| `webrtc:ipv4`, `webrtc:ipv6` | str | Usually set by `geoip` |
| `network:ipv4Only` | bool | Set automatically when the machine's IPv6 geolocates elsewhere (`ipv6_elsewhere`) |

### Locale and geolocation

| Property | Type | Notes |
| --- | --- | --- |
| `locale:language`, `locale:region`, `locale:script`, `locale:all` | str | Prefer the `locale` option |
| `timezone` | str | Prefer `geoip` |
| `geolocation:latitude`, `geolocation:longitude`, `geolocation:accuracy` | double | Prefer `geoip` or the context-level `geolocation` |

### Fonts and speech

| Property | Type | Notes |
| --- | --- | --- |
| `fonts` | array | * Drawn per OS with marker fonts, or supplied via `fonts` |
| `voices` | array | * Full voice objects, not `"Name:lang:type"` strings |
| `voices:blockIfNotDefined` | bool | Forced on so the host's voice list is not exposed |

### Graphics and media devices

| Property | Type | Notes |
| --- | --- | --- |
| `webGl:vendor`, `webGl:renderer` | str | Follow `webgl_config` or the drawn GPU |
| `webGl:supportedExtensions`, `webGl2:supportedExtensions` | array | |
| `webGl:parameters`, `webGl2:parameters` | dict | |
| `webGl:shaderPrecisionFormats`, `webGl2:shaderPrecisionFormats` (+ `:blockIfNotDefined`) | dict / bool | |
| `mediaDevices:enabled`, `:micros`, `:webcams`, `:speakers` | bool / uint | * Drawn together with the label and group lists below |
| `mediaDevices:microphoneLabels`, `:microphoneGroups`, `:webcamLabels`, `:webcamGroups`, `:speakerLabels`, `:speakerGroups` | array | An empty `enumerateDevices()` list is a headless tell |
| `media:spoof_codecs` | bool | |
| `AudioContext:sampleRate`, `:outputLatency`, `:maxChannelCount` | uint / double / uint | |

### Behaviour and runtime switches

| Property | Type | Notes |
| --- | --- | --- |
| `humanize`, `humanize:maxTime`, `humanize:minTime` | bool / double / double | Set through the `humanize` option |
| `showcursor` | bool | |
| `input:windowsKeyboard` | bool | Follows the claimed OS |
| `allowMainWorld` | bool | Set by `main_world_eval` |
| `disableWorldIsolation` | bool | |
| `allowAddonNewtab` | bool | Set by `allow_addon_new_tab` |
| `forceScopeAccess` | bool | |
| `instantAnimations` | bool | Every finite animation finishes at once; `getComputedTiming()` then reports duration 0 |
| `addons` | array | * Paths to extracted addons |
| `certificatePaths`, `certificates` | array | |
| `debug` | bool | Browser-side debug output |

### Removed in this build (55 keys)

Passing any of these only prints a skip line.

- Removed in 130.0.1-beta.12 (14): the legacy lowercase `webgl:` / `webgl2:` keys, including `contextAttributes`, `parameters`, `shaderPrecisionFormats`, `supportedExtensions`, `vendor`, and `renderer`.
- Removed in 146.0.1-beta.25 (2): `enableRemoteSubframes`, `navigator.buildID`.
- Removed in 156.0.1-beta.32 (34): all `battery:*` keys, `canvas:seed`, `canvas:aaOffset`, `canvas:aaCapOffset`, `fonts:spacing_seed`, `disableInstantAnimations`, `memorysaver`, `document.body.client*`, `navigator.appCodeName`, `appName`, `cookieEnabled`, `languages`, `onLine`, `product`, `productSub`, `pdfViewerEnabled`, `screen.pageXOffset`, `screen.pageYOffset`, `voices:fakeCompletion` and its `:charsPerSecond`, `webGl:parameters:blockIfNotDefined`, `webGl2:parameters:blockIfNotDefined`, `webrtc:localipv4`, `webrtc:localipv6`, `window.history.length`, and `window.scrollMax/MinX/Y`.
- Removed in 156.0.1-beta.37 (3): `disableTheming`, `webGl:contextAttributes`, `webGl2:contextAttributes`.
- Removed in 158.0-beta.41 (1): `audio:seed`. Audio now renders exactly as stock Firefox does, because a per-session noise value became a tell rather than a disguise.

## Tier 4 - Addons, executables, and process options

| Option | Effect |
| --- | --- |
| `addons` | Paths to extracted Firefox addon folders, each with a `manifest.json` |
| `exclude_addons` | Default addons to leave out. Currently only `"UBO"` (uBlock Origin) exists; browser releases bundle it beside the binary |
| `allow_addon_new_tab` | Lets an addon open new tabs |
| `executable_path` | Launch a specific binary. Bypasses the managed install and its upgrade logic, and warns when the build predates what your `playwright-core` sends |
| `browser` | Select another installed build, for example `"official/stable/134.0.2-beta.20"`. Never downloaded. Mutually exclusive with `executable_path` |
| `i_know_what_im_doing` | Suppresses every `LeakWarning` except `proxy_without_geoip` |
| `from_options` | `Camoucat()` and `NewBrowser()` only: use a set produced by `launchOptions()` unchanged |
| `persistent_context`, `user_data_dir` | Launch a persistent profile and return a `BrowserContext` instead of a `Browser` |
| `port`, `ws_path` | `launchServer()` only. Persistent contexts cannot be served over a websocket endpoint |

## Tier 5 - Environment variables

`camoucore` reads `CAMOUCAT_*` first and falls back to legacy `CAMOUFOX_*` aliases when unset.

| Variable | Purpose |
| --- | --- |
| `CAMOUCAT_FPGEN_DATA` | Directory for the fpgen model data; defaults to `<install dir>/fpgen` |
| `CAMOUCAT_EXECUTABLE_PATH` | Point every launch at one build without passing `executable_path` |
| `CAMOUCAT_GPU` | Default GPU for `headless: "virtual-gpu"` |
| `CAMOUCAT_GPU_WAIT_S` | How long to wait for the GPU display to come up |
| `CAMOUCAT_VIRTUAL_DISPLAY_SIZE` | `"<width>x<height>[x<depth>]"` for the Xvfb display |
| `CAMOUCAT_VIRTUAL_DISPLAY_COMPOSITE` | `1` forces the composite capture path |
| `CAMOUCAT_DEBUG` | Extra diagnostics from the IP and GeoIP path |
| `CAMOU_CONFIG_<n>`, `CAMOU_PREFS_<n>` | Generated chunks. Do not set them by hand unless you mean to replace the whole identity |

## Context-level options (multiple identities)

`NewContext(browser, options)` gives every context its own identity: navigator, screen, WebGL, fonts, voices, applied through `addInitScript` so the values disappear before page scripts can read them.

| Option | Effect |
| --- | --- |
| `preset` | A fingerprint preset for this context; omitted means fpgen draws a new identity |
| `os` | Target OS for the drawn identity |
| `ff_version` | Firefox major version claimed in the UA (a string here) |
| `webrtc_ip` | IPv4 or IPv6 address to spoof in WebRTC ICE candidates |
| `proxy` | Per-context proxy in Playwright's format; without both `webrtc_ip` and `timezoneId` it resolves the proxy's exit IP and throws `InvalidIP` when that fails |
| `geolocation` | `{latitude, longitude, accuracy?}` |
| everything else | Passed straight to Playwright's `newContext()` |

Constraint: on a browser launched without canvas noise, contexts must claim the host's OS and GPU. Asking for anything else throws `ValueError`.

## What the Axiom driver already fixes

`plugins/browser-camoucat/index.mjs` builds its launch options explicitly, so most of L1 is decided for you when Axiom runs the browser:

- Fixed: `headless: false` with a driver-managed Xvfb display passed as `virtual_display`, `os: "linux"`, `geoip: false`, `humanize: false` (mouse trajectories are attached via Camoucat's JS `attach(context, { mouse: myuri(), keyboard: raw(), scroll: raw() })` driver), `canvas_noise: true`, `exclude_addons: [DefaultAddons.UBO]`, and `i_know_what_im_doing: true`.
- Randomized per session: one of six mainstream resolutions (1366x768 through 2560x1440) as an exact `screen` bound, and one of `[1, 1, 1, 1.25, 1.5, 2]` as `config["window.devicePixelRatio"]`, so screen-size and DPR clustering does not group every session together. The same value is passed to Playwright as `deviceScaleFactor`.
- Broker mode (network allowlists enabled) adds `block_webrtc: true` plus restricted prefs: WebRTC off, HTTP/3 off, TRR off, and prefetch and predictor disabled.
- The driver's own baseline prefs are `app.update.enabled: false` and `network.protocol-handler.external-default: false`, and it launches with `handleSIGINT/SIGTERM/SIGHUP: false`, `serviceWorkers: "allow"`, and a 12-second launch timeout.
- The driver also redirects the browser's filesystem footprint into the session directory: `HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_RUNTIME_DIR`, and `TMPDIR` all point there, and the process runs through the pinned network-sandbox helper rather than the raw binary.
- If `launchOptions()` throws, the driver warns and falls back to a minimal `CAMOU_CONFIG_1` carrying only `allowMainWorld` when scripts are enabled. Fingerprint failures are never silent.

In practice that leaves `firefox_user_prefs` additions and Axiom-level permission as the knobs worth changing; the OS, GeoIP, and canvas strategy are deliberate.

## Where a pipeline deliberately breaks the ranking

`scripts/cloudflare_clearance.py` trades identity realism for challenge success on Turnstile sites. It sets `disable_coop: true`, `canvas_noise: false`, `os` to the host OS, `geoip` to the exit IP Cloudflare actually observes, and `persistent_context: true` so an earned `cf_clearance` cookie survives between runs. Every one of those is a deliberate opt-out of a Tier 1 or Tier 2 recommendation, documented in [Cloudflare clearance pipeline](./cloudflare-clearance.md). Read that combination as a site-specific exception, not as a counter-example to the tiers above.

## Verification

Useful when changing any of the above:

- `debug: true` prints the config sent to the browser and lists coherence violations.
- `camoucat test <url>` opens a headed browser with the Playwright inspector attached.
- `camoucat version` reports the active build and the GeoIP database state.
- `npm run test:browser-local` exercises the installed driver end to end, including PNG delivery, viewport clicks, performance capture, unapproved redirects, Playwright `browser_run_code`, and cleanup after a deadline.

[Browser automation with Camoucat](./browser-camoucat.md) · [Cloudflare clearance pipeline](./cloudflare-clearance.md) · [Browser architecture](./browser-agent-plan.md) · [Pinned versions](../plugins/browser-camoucat/pins.mjs) · [Axiom driver](../plugins/browser-camoucat/index.mjs)