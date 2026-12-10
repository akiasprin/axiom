# Cloudflare clearance pipeline (Camoufox)

`scripts/cloudflare_clearance.py` is the default flow for sites guarded by a
Cloudflare "Managed Challenge" / Turnstile interstitial ("Just a moment..." and
localised equivalents). It is site-agnostic: pass any URL, optionally supply a
site-specific extraction function, and it handles the challenge, geo alignment,
and output.

## Verified-safe launch options

These were established by trial and error against a live Turnstile challenge and
are baked into the script. Each one matters:

| Option | Why |
| --- | --- |
| `disable_coop=True` (default, `--keep-coop` to disable) | **Required for Turnstile.** Challenge pages send `cross-origin-opener-policy: same-origin`, which blocks input from reaching the Turnstile iframe. Without it, clicks silently do nothing (0% success rate observed). It is on by default; pass `--keep-coop` for sites that need COOP preserved. |
| `canvas_noise=False` + `i_know_what_im_doing=True` | Stock canvas. The default noise mode breaks the Turnstile widget's render/click layer. |
| `os=<host OS>` | The identity (UA/platform/WebGL) must match the host machine; a mismatched identity is a strong bot signal. |
| `geoip=<CF-observed exit IP>` | Timezone/locale must match the IP Cloudflare actually sees. Resolve it from `<origin>/cdn-cgi/trace` — never hardcode a region, and never trust a third-party IP echo (split exit routing makes them disagree). |
| `headless="virtual"` | Headed rendering on Xvfb; the widget does not behave the same in true headless mode. |
| `humanize=True` + jittered multi-waypoint mouse motion | Natural cursor behaviour. |
| `persistent_context=True` | The earned `cf_clearance` cookie survives between runs; later runs often skip the challenge entirely. |

## Challenge detection

Interstitial titles are localised (English, Simplified/Traditional Chinese,
Portuguese, ...), so detection matches on stable content markers: `ray id:`,
`cf_chl_opt`, `challenges.cloudflare.com`, "Performance and Security by
Cloudflare", plus observed localised titles. Never match on the title alone.

## Checkbox location and clicking

The Turnstile widget layout varies (theme, language, width), so the script
computes **several candidate positions** per attempt and tries them in order:

1. Logo-relative offsets: the orange Cloudflare logo anchors the widget; the
   checkbox sits left of it (both -251px and -48px offsets have been observed
   to work).
2. Border-cluster scan: dark-bordered square immediately left of the label text.
3. Fixed fallback offsets.

Each click is followed by a screenshot diff to confirm a visual reaction, then
a wait window for clearance. Rounds repeat; a reload with the earned
`cf_clearance` cookie is attempted between rounds.

## Usage

```sh
# Generic: clear the challenge, save the cleared page (HTML + text + screenshot)
python scripts/cloudflare_clearance.py --url https://example.com/protected \
    --out-dir /tmp/run

# With site-specific extraction (module must define async def extract(page))
python scripts/cloudflare_clearance.py --url https://example.com/cart \
    --out-dir /tmp/run --extract mysite:extract

# Explicit geo IP instead of auto-probe, or disable geo pinning
python scripts/cloudflare_clearance.py --url ... --geoip 1.2.3.4
python scripts/cloudflare_clearance.py --url ... --geoip off

# Preserve Cross-Origin-Opener-Policy (off by default; needed for Turnstile)
python scripts/cloudflare_clearance.py --url ... --keep-coop
```

The `--out-dir` also holds the persistent browser profile, so re-running
against the same site reuses the clearance. Extraction results are written to
`result.json`; without `--extract`, the cleared page goes to `page.html` and
`page.txt`.

## Environment requirements

- Camoufox with its browser binary. Set `CAMOUFOX_EXECUTABLE_PATH` (or
  `CAMOUFOX_HOME`) when the binary lives outside the default cache — note the
  binary's mount must allow execution (some sandboxes mount `/tmp` noexec).
- Python deps: `pip install 'camoufox[geoip]' pillow numpy python-xlib`.
- An X display for headed mode: `Xvfb :99 &` then `DISPLAY=:99`, or the script's
  `headless="virtual"` mode manages its own.

## Exit codes

`0` cleared and scraped, `2` challenge not cleared within the retry budget,
non-zero on unexpected errors.