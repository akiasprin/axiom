#!/usr/bin/env python3
"""Persistent async HTTP/HTTPS transport with Firefox TLS & HTTP/2 impersonation.

Reads NDJSON request/cancel envelopes from stdin and writes NDJSON response envelopes to stdout.
Each request runs in an isolated AsyncSession (zero cookie-jar or CURLOPT_RESOLVE leakage across
requests) with default_headers=False so Playwright/Firefox headers are not duplicated while
preserving authentic Firefox TLS JA3/JA4 and HTTP/2 SETTINGS.
"""

import asyncio
import base64
import json
import sys
import time
from urllib.parse import urlparse

from curl_cffi import CurlOpt
from curl_cffi.requests import AsyncSession

IMPERSONATE = "firefox"
write_lock = asyncio.Lock()


async def send_reply(payload: dict) -> None:
    line = json.dumps(payload, separators=(",", ":")) + "\n"
    async with write_lock:
        sys.stdout.write(line)
        sys.stdout.flush()


async def handle_request(req: dict) -> None:
    req_id = req["id"]
    url = req["url"]
    method = req.get("method", "GET")
    headers = req.get("headers") or {}
    body_b64 = req.get("bodyBase64")
    body = base64.b64decode(body_b64) if body_b64 else None
    timeout_s = max(0.5, float(req.get("timeoutMs", 8000)) / 1000.0)
    max_body = int(req.get("maxBody", 16 * 1024 * 1024))
    pinned_ip = req.get("pinnedIp")

    curl_options = {}
    if pinned_ip:
        parsed = urlparse(url)
        host = parsed.hostname or ""
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        # Format IPv6 literals in brackets for libcurl CURLOPT_RESOLVE.
        formatted_ip = (
            f"[{pinned_ip}]"
            if ":" in pinned_ip and not pinned_ip.startswith("[")
            else pinned_ip
        )
        curl_options[CurlOpt.RESOLVE] = [f"{host}:{port}:{formatted_ip}"]

    started = time.monotonic()
    try:
        async with AsyncSession(
            impersonate=IMPERSONATE,
            default_headers=False,
            curl_options=curl_options or None,
        ) as session:
            resp = await session.request(
                method=method,
                url=url,
                headers=headers,
                data=body,
                timeout=timeout_s,
                allow_redirects=False,
                verify=True,
                stream=True,
            )
            ttfb_ms = round((time.monotonic() - started) * 1000)
            try:
                content_length = resp.headers.get("content-length")
                if method != "HEAD" and resp.status_code != 304 and content_length:
                    try:
                        if int(content_length) > max_body:
                            await send_reply(
                                {
                                    "id": req_id,
                                    "ok": False,
                                    "code": "RESPONSE_TOO_LARGE",
                                }
                            )
                            return
                    except ValueError:
                        pass

                chunks = []
                total = 0
                if method != "HEAD" and resp.status_code not in (204, 304):
                    async for chunk in resp.aiter_content():
                        total += len(chunk)
                        if total > max_body:
                            await send_reply(
                                {
                                    "id": req_id,
                                    "ok": False,
                                    "code": "RESPONSE_TOO_LARGE",
                                }
                            )
                            return
                        chunks.append(chunk)
                payload_bytes = b"".join(chunks)

                out_headers = {}
                # Preserve multi-value headers (especially Set-Cookie) cleanly.
                raw_items = (
                    resp.headers.multi_items()
                    if hasattr(resp.headers, "multi_items")
                    else list(resp.headers.items())
                )
                for k, v in raw_items:
                    lk = k.lower()
                    if lk in out_headers:
                        if isinstance(out_headers[lk], list):
                            out_headers[lk].append(v)
                        else:
                            out_headers[lk] = [out_headers[lk], v]
                    else:
                        out_headers[lk] = v

                await send_reply(
                    {
                        "id": req_id,
                        "ok": True,
                        "status": resp.status_code,
                        "ttfbMs": ttfb_ms,
                        "headers": out_headers,
                        "bodyBase64": base64.b64encode(payload_bytes).decode("ascii"),
                    }
                )
            finally:
                await resp.aclose()
    except asyncio.CancelledError:
        return
    except Exception as exc:
        await send_reply(
            {
                "id": req_id,
                "ok": False,
                "code": "FAILED",
                "error": str(exc)[:300],
            }
        )


async def main() -> None:
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=16 * 1024 * 1024)
    protocol = asyncio.StreamReaderProtocol(reader)
    await loop.connect_read_pipe(lambda: protocol, sys.stdin)

    tasks: dict[int, asyncio.Task] = {}
    while True:
        line = await reader.readline()
        if not line:
            break
        text = line.decode("utf-8", errors="replace").strip()
        if not text:
            continue
        try:
            msg = json.loads(text)
        except json.JSONDecodeError:
            continue
        if msg.get("op") == "cancel":
            target = tasks.pop(msg.get("id"), None)
            if target is not None:
                target.cancel()
            continue
        req_id = msg.get("id")
        if req_id is None:
            continue
        task = asyncio.create_task(handle_request(msg))
        tasks[req_id] = task
        task.add_done_callback(lambda _t, rid=req_id: tasks.pop(rid, None))

    for task in list(tasks.values()):
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks.values(), return_exceptions=True)


if __name__ == "__main__":
    asyncio.run(main())
