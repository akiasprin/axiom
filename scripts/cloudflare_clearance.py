"""Cloudflare clearance + scraping pipeline with Camoufox.

Generic default flow for sites guarded by a Cloudflare "Managed Challenge" /
Turnstile interstitial ("Just a moment..." / localised equivalents):

  1. Launch Camoufox headed on a virtual display with the verified-safe options
     (see docs below).
  2. Detect the Cloudflare interstitial by content markers (title is localised,
     so never match on it alone).
  3. Locate the Turnstile checkbox by pixel analysis of a screenshot (the orange
     Cloudflare logo anchors the widget; the checkbox sits left of it).
  4. Click with human-like motion and wait for clearance.
  5. Once cleared, hand the page to `extract(page)` for site-specific scraping.

Verified against a WHMCS cart page protected by a Cloudflare Turnstile challenge.
The critical options:

  * ``disable_coop=True`` — REQUIRED for Turnstile checkbox clicks. The challenge
    page sends ``cross-origin-opener-policy: same-origin``, which blocks input
    from reaching the Turnstile iframe. Without this flag clicks silently do
    nothing (0% success); with it the click reaches the widget.
  * ``canvas_noise=False`` + ``i_know_what_im_doing=True`` — stock canvas. The
    default noise mode breaks the Turnstile widget's render/click layer.
  * ``os=<host OS>`` — claim the host OS so the identity (UA/platform/WebGL)
    matches the machine; a mismatched identity is a strong bot signal.
  * ``geoip="auto"`` — derive timezone/locale from the exit IP that Cloudflare
    actually observes, via ``<site>/cdn-cgi/trace``. Never hardcode a region.
  * ``headless="virtual"`` — headed rendering on Xvfb.

Usage:

    python cloudflare_clearance.py --url https://example.com/cart.php \
        --out-dir /tmp/run [--extract mymodule:extract_fn]

``--extract`` points at a Python module (importable from --out-dir or cwd) with a
function ``async def extract(page) -> dict`` that runs after clearance and returns
JSON-serialisable data. Without it, the pipeline saves the cleared page's HTML,
visible text, and a screenshot.
"""

from __future__ import annotations

import argparse
import asyncio
import importlib.util
import json
import os
import platform
import sys
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

# ---------------------------------------------------------------------------
# Environment: Camoufox binary location (noexec-safe override) and browser opts.
# ---------------------------------------------------------------------------

os.environ.setdefault(
    "CAMOUFOX_EXECUTABLE_PATH",
    str(
        Path(os.environ.get("CAMOUFOX_HOME", "/axiom-state/.scratch/axiom-LtDE2A"))
        / "camoufox/browsers/official/158.0.1-beta.41-60e25f6e/camoufox-bin"
    ),
)

try:
    import numpy as np
    from PIL import Image
    from camoufox.async_api import AsyncCamoufox
except ImportError as exc:  # pragma: no cover
    sys.exit(
        f"Missing dependency ({exc}). Install with: "
        "pip install 'camoufox[geoip]' pillow numpy python-xlib"
    )

# ---------------------------------------------------------------------------
# Interstitial detection. Titles are localised (English, Simplified/Traditional
# Chinese, Portuguese, ...), so match on stable content markers instead.
# ---------------------------------------------------------------------------

_INTERSTITIAL_MARKERS = (
    "ray id:",
    "cf_chl_opt",
    "performance and security by cloudflare",
    "challenges.cloudflare.com",
    "just a moment",
    "verifying you are human",
    "security verification",
    "checking your browser",
)


def is_interstitial(html: str) -> bool:
    """True when the page is a Cloudflare challenge interstitial."""
    h = html.lower()
    if any(marker in h for marker in _INTERSTITIAL_MARKERS):
        return True
    # Localised titles we have actually observed; kept as a cheap extra signal.
    return any(
        t in html
        for t in (
            "請稍候",
            "请稍候",
            "正在執行安全驗證",
            "正在进行安全验证",
            "Executando verificação",
            "Um momento",
        )
    )


# ---------------------------------------------------------------------------
# Exit-IP geo detection via Cloudflare's own trace endpoint (authoritative:
# this is the IP Cloudflare sees for the target site, not a third-party echo).
# ---------------------------------------------------------------------------


def _parse_trace(text: str) -> dict:
    out = {}
    for line in text.splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            out[key.strip()] = value.strip()
    return out


async def detect_cf_exit(page, site_origin: str) -> dict:
    """Return Cloudflare's trace (ip, loc, colo) for `site_origin`, or {}."""
    try:
        await page.goto(
            f"{site_origin}/cdn-cgi/trace",
            wait_until="domcontentloaded",
            timeout=45_000,
        )
        await page.wait_for_timeout(1_500)
        return _parse_trace(await page.evaluate("document.body.innerText"))
    except Exception:
        return {}


# ---------------------------------------------------------------------------
# Turnstile checkbox location by pixel analysis (multiple candidate heuristics).
# The widget layout varies (theme, language, width), so several candidate
# positions are computed per attempt and tried in order.
# ---------------------------------------------------------------------------


def find_checkbox_candidates(png_path: str) -> list:
    """Return candidate (x, y) page coordinates for the Turnstile checkbox, best
    first. Multiple heuristics because the widget layout/theme varies:

      A. logo-relative offset (observed working offsets: -251 and -48 px from the
         orange logo centre, +12 px down).
      B. dark-bordered square immediately left of the label text block: scan the
         checkbox row left of the logo for border clusters and pick the one that
         looks like a ~20px square outline.
      C. fixed fallback relative to the widget's left edge.
    """
    arr = np.asarray(Image.open(png_path).convert("RGB")).astype(int)
    h, w = arr.shape[:2]
    r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]

    orange = (r > 200) & (r < 255) & (g > 90) & (g < 170) & (b < 80)
    oys, oxs = np.where(orange)
    if not len(oxs):
        return []
    logo_cx = int((oxs.min() + oxs.max()) // 2)
    logo_cy = int((oys.min() + oys.max()) // 2)
    row_y = logo_cy + 12

    candidates = []

    # --- A: logo-relative offsets (both observed to work) ---
    for dx in (-251, -48):
        candidates.append((logo_cx + dx, row_y))

    # --- B: border-cluster scan on the checkbox row ---
    if 0 <= row_y < h:
        row = arr[row_y]
        dark = np.where(row.sum(axis=1) < 600)[0]
        dark = dark[(dark > logo_cx - 320) & (dark < logo_cx - 20)]
        if len(dark):
            groups, cur = [], [int(dark[0])]
            for x in dark[1:]:
                if int(x) - cur[-1] <= 10:
                    cur.append(int(x))
                else:
                    groups.append((cur[0], cur[-1]))
                    cur = [int(x)]
            groups.append((cur[0], cur[-1]))
            # A checkbox border shows as two close vertical edges ~18-24px apart,
            # or a filled square. Prefer narrow pairs / small blocks.
            for g0, g1 in groups:
                width = g1 - g0
                if width <= 30:
                    candidates.append(((g0 + g1) // 2, row_y))

    # --- C: de-duplicate, keep order, drop out-of-frame points ---
    seen, out = set(), []
    for x, y in candidates:
        if 0 < x < w and 0 < y < h and (x, y) not in seen:
            seen.add((x, y))
            out.append((x, y))
    return out


def shot_changed(path_a: str, path_b: str) -> bool:
    """Whether two screenshots differ (click produced a visual reaction)."""
    a = Image.open(path_a).convert("RGB")
    b = Image.open(path_b).convert("RGB")
    if a.size != b.size:
        return True
    from PIL import ImageChops

    return ImageChops.difference(a, b).getbbox() is not None


# ---------------------------------------------------------------------------
# Human-like input.
# ---------------------------------------------------------------------------


async def human_click(page, x: int, y: int) -> None:
    """Move along a jittered multi-waypoint path, pause, then click."""
    vp = page.viewport_size or {"width": 1920, "height": 969}
    await page.mouse.move(x * 0.4, y * 1.5, steps=6)
    await page.wait_for_timeout(250)
    await page.mouse.move((x * 0.4 + x) / 2 + 40, (y * 1.5 + y) / 2 - 25, steps=14)
    await page.wait_for_timeout(200)
    await page.mouse.move(x - 35, y + 20, steps=10)
    await page.wait_for_timeout(160)
    await page.mouse.move(x, y, steps=6)
    await page.wait_for_timeout(350)
    await page.mouse.click(x, y)


# ---------------------------------------------------------------------------
# Core pipeline.
# ---------------------------------------------------------------------------


def _host_os() -> str:
    return {"Darwin": "macos", "Windows": "windows"}.get(platform.system(), "linux")


async def clear_cloudflare(
    page,
    context,
    url: str,
    out_dir: Path,
    *,
    max_rounds: int = 3,
    max_clicks_per_round: int = 4,
    clearance_wait_s: int = 30,
    verbose: bool = True,
) -> bool:
    """Navigate to `url` and clear the Cloudflare interstitial. Returns True
    when the real page is reached. Relies on the persistent profile so a
    previously earned cf_clearance cookie can short-circuit later runs."""
    log = (lambda *a: print(*a, flush=True)) if verbose else (lambda *a: None)

    for round_no in range(max_rounds):
        await page.goto(url, wait_until="domcontentloaded", timeout=90_000)
        await page.wait_for_timeout(4_000)
        try:
            if not is_interstitial(await page.content()):
                log(f"[round {round_no}] already cleared (profile cookie)")
                return True
        except Exception:
            pass

        for attempt in range(max_clicks_per_round):
            shot = out_dir / f"cf_pre_r{round_no}_a{attempt}.png"
            await page.screenshot(path=str(shot))
            candidates = find_checkbox_candidates(str(shot))
            if not candidates:
                log(f"[round {round_no} click {attempt}] no widget visible")
                await page.wait_for_timeout(1_500)
                continue
            # Try each candidate position in order until the page clears.
            for ci, (cx, cy) in enumerate(candidates):
                await human_click(page, cx, cy)
                await page.wait_for_timeout(1_500)
                post = out_dir / f"cf_post_r{round_no}_a{attempt}_c{ci}.png"
                await page.screenshot(path=str(post))
                log(
                    f"[round {round_no} click {attempt} cand {ci}] at ({cx},{cy}), "
                    f"visual change: {shot_changed(str(shot), str(post))}"
                )
                for _ in range(clearance_wait_s):
                    try:
                        html = await page.content()
                    except Exception:
                        await page.wait_for_timeout(1_500)
                        continue
                    if not is_interstitial(html):
                        log(f"[round {round_no}] CLEARED")
                        return True
                    await page.wait_for_timeout(1_000)
            await page.wait_for_timeout(1_500)

        # A fresh cf_clearance may let a plain reload through.
        try:
            await page.reload(wait_until="domcontentloaded", timeout=90_000)
            await page.wait_for_timeout(5_000)
            if not is_interstitial(await page.content()):
                log(f"[round {round_no}] CLEARED after reload")
                return True
        except Exception:
            pass
        await page.wait_for_timeout(2_000)

    log("FAILED to clear after all rounds")
    return False


def _load_extract(spec: Optional[str], search_dirs):
    """Load `module:function` (or `module`) as an async/sync callable."""
    if not spec:
        return None
    if ":" in spec:
        mod_name, fn_name = spec.split(":", 1)
    else:
        mod_name, fn_name = spec, "extract"
    for d in search_dirs:
        path = Path(d) / f"{mod_name}.py"
        if path.exists():
            mod_spec = importlib.util.spec_from_file_location(mod_name, path)
            mod = importlib.util.module_from_spec(mod_spec)
            mod_spec.loader.exec_module(mod)
            return getattr(mod, fn_name)
    raise SystemExit(f"extract module '{mod_name}.py' not found in {search_dirs}")


async def resolve_geo_ip(page, origin: str) -> Optional[str]:
    """Return the exit IP Cloudflare observes for `origin`, via cdn-cgi/trace."""
    trace = await detect_cf_exit(page, origin)
    if trace.get("ip"):
        print(
            f"CF exit: ip={trace.get('ip')} loc={trace.get('loc')} "
            f"colo={trace.get('colo')}",
            flush=True,
        )
        return trace["ip"]
    print("WARN: could not read cdn-cgi/trace; proceeding without geo pin", flush=True)
    return None


async def _launch(args, geoip, out_dir: Path):
    """Launch Camoufox with the verified-safe option set."""
    return AsyncCamoufox(
        headless="virtual",
        humanize=True,
        user_data_dir=str(out_dir / "profile"),
        persistent_context=True,
        viewport={"width": args.width, "height": args.height},
        os=args.os or _host_os(),
        canvas_noise=False,
        i_know_what_im_doing=True,
        # ON by default: challenge pages send cross-origin-opener-policy:
        # same-origin, which blocks clicks from reaching the Turnstile iframe.
        # Pass --keep-coop to preserve COOP for sites that need it.
        disable_coop=not args.keep_coop,
        geoip=geoip,  # "auto" resolves below; explicit IP or None
    )


async def run(args) -> int:
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    origin = "{0.scheme}://{0.netloc}".format(urlparse(args.url))

    # Phase 1 (geoip=auto only): probe Cloudflare's observed exit IP on a probe
    # profile, then relaunch the real run with geoip pinned to that IP so the
    # presented timezone/locale match the IP Cloudflare actually sees.
    if args.geoip == "auto":
        async with await _launch(args, None, out_dir / "probe") as ctx:
            probe_page = await ctx.new_page()
            args.geoip = await resolve_geo_ip(probe_page, origin) or "off"

    async with await _launch(
        args, args.geoip if args.geoip != "off" else None, out_dir
    ) as context:
        page = await context.new_page()
        await page.set_viewport_size({"width": args.width, "height": args.height})

        cleared = await clear_cloudflare(
            page, context, args.url, out_dir, verbose=not args.quiet
        )
        if not cleared:
            await page.screenshot(path=str(out_dir / "final_failed.png"))
            return 2

        await page.wait_for_timeout(args.settle_ms / 1000)
        await page.screenshot(path=str(out_dir / "final.png"), full_page=True)
        print("TITLE:", await page.title(), flush=True)

        extract = _load_extract(args.extract, [str(out_dir), os.getcwd()])
        if extract:
            result = extract(page)
            if asyncio.iscoroutine(result):
                result = await result
            (out_dir / "result.json").write_text(
                json.dumps(result, ensure_ascii=False, indent=1)
            )
            print(json.dumps(result, ensure_ascii=False, indent=1)[:2000], flush=True)
        else:
            html = await page.content()
            (out_dir / "page.html").write_text(html)
            text = await page.evaluate("document.body ? document.body.innerText : ''")
            (out_dir / "page.txt").write_text(text)
            print(f"saved page.html ({len(html)} bytes), page.txt", flush=True)

        cookies = [(c["name"], c["domain"]) for c in await context.cookies()]
        print("COOKIES:", cookies, flush=True)
        return 0


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--url", required=True, help="target page URL")
    ap.add_argument(
        "--out-dir", default="./cf-run", help="output dir (profile lives here)"
    )
    ap.add_argument("--width", type=int, default=1920)
    ap.add_argument("--height", type=int, default=969)
    ap.add_argument(
        "--os",
        default=None,
        choices=["windows", "macos", "linux"],
        help="identity OS (default: host OS)",
    )
    ap.add_argument(
        "--geoip",
        default="auto",
        help="'auto' (probe CF trace, then pin geo to that exit IP), "
        "an explicit IP, or 'off'",
    )
    ap.add_argument(
        "--extract",
        default=None,
        help="module:function for post-clearance scraping (e.g. dmit:extract)",
    )
    ap.add_argument(
        "--settle-ms",
        type=int,
        default=5000,
        help="wait after clearance for AJAX content",
    )
    ap.add_argument(
        "--keep-coop",
        action="store_true",
        help="keep Cross-Origin-Opener-Policy enabled (default: disabled, which "
        "is required for Turnstile checkbox clicks)",
    )
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()
    raise SystemExit(asyncio.run(run(args)))


if __name__ == "__main__":
    main()
