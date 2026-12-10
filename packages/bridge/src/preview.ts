import { randomBytes } from "node:crypto";

const GRANT_TTL_MS = 30 * 60 * 1000;
const CONSENT_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING = 128;

export interface PreviewGrant {
  token: string;
  sessionId: string;
  entryId: string;
  src: string;
  deviceId: string;
  /** Network address of the device that confirmed, for cookie-less assets. */
  clientKey: string;
  expiresAt: number;
}

interface PendingConsent {
  nonce: string;
  sessionId: string;
  entryId: string;
  src: string;
  deviceId: string;
  expiresAt: number;
}

export interface PreviewRequester {
  /** Present when the request carries the pairing cookie. */
  deviceId?: string;
  clientKey?: string;
}

function id(): string {
  return randomBytes(24).toString("base64url");
}

/** Short-lived, per-file and per-device capabilities for interactive previews. */
export class PreviewGrants {
  private readonly grants = new Map<string, PreviewGrant>();
  private readonly pending = new Map<string, PendingConsent>();

  private prune(now = Date.now()): void {
    for (const [key, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(key);
    }
    for (const [key, consent] of this.pending) {
      if (consent.expiresAt <= now) this.pending.delete(key);
    }
    while (this.pending.size > MAX_PENDING) {
      this.pending.delete(this.pending.keys().next().value!);
    }
    while (this.grants.size > MAX_PENDING) {
      this.grants.delete(this.grants.keys().next().value!);
    }
  }

  beginConsent(
    sessionId: string,
    entryId: string,
    src: string,
    deviceId: string,
  ): string {
    this.prune();
    const nonce = id();
    this.pending.set(nonce, {
      nonce,
      sessionId,
      entryId,
      src,
      deviceId,
      expiresAt: Date.now() + CONSENT_TTL_MS,
    });
    return nonce;
  }

  /** Single use: a mismatched attempt also burns the nonce (fail closed). */
  confirmConsent(
    nonce: string,
    sessionId: string,
    entryId: string,
    src: string,
    deviceId: string,
  ): boolean {
    this.prune();
    const consent = this.pending.get(nonce);
    this.pending.delete(nonce);
    return Boolean(
      consent &&
      consent.sessionId === sessionId &&
      consent.entryId === entryId &&
      consent.src === src &&
      consent.deviceId === deviceId,
    );
  }

  issue(
    sessionId: string,
    entryId: string,
    src: string,
    deviceId: string,
    clientKey: string | undefined,
  ): PreviewGrant {
    this.prune();
    const grant: PreviewGrant = {
      token: id(),
      sessionId,
      entryId,
      src,
      deviceId,
      clientKey: clientKey ?? "",
      expiresAt: Date.now() + GRANT_TTL_MS,
    };
    this.grants.set(grant.token, grant);
    return grant;
  }

  get(
    token: string,
    sessionId: string,
    entryId: string,
    requester: PreviewRequester,
  ): PreviewGrant | undefined {
    this.prune();
    const grant = this.grants.get(token);
    if (!grant || grant.expiresAt <= Date.now()) return;
    if (grant.sessionId !== sessionId || grant.entryId !== entryId) return;
    // A paired request must come from the device that confirmed.
    if (requester.deviceId !== undefined) {
      return grant.deviceId === requester.deviceId ? grant : undefined;
    }
    // Sandboxed subresources omit cookies. The token is their capability, and
    // it only works from the address that confirmed, so a token leaked by a
    // CDN script cannot be replayed from another machine on the network.
    return grant.clientKey && requester.clientKey === grant.clientKey
      ? grant
      : undefined;
  }
}

const SCRIPT_SRC = /<script\b[^>]*\bsrc\s*=/i;
const MODULE_PRELOAD = /<link\b[^>]*\brel\s*=\s*["']?\s*modulepreload\b/i;
const SCRIPT_BODY = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;
const MODULE_IMPORT =
  /\bimport\s*(?:\(\s*["'`]|["']|[\w*{][^;]*?\bfrom\s*["'])/;

/** Scripts that load code from a URL: script src, modulepreload, or imports. */
export function hasExternalScripts(html: string): boolean {
  if (SCRIPT_SRC.test(html) || MODULE_PRELOAD.test(html)) return true;
  for (const match of html.matchAll(SCRIPT_BODY)) {
    if (MODULE_IMPORT.test(match[1] ?? "")) return true;
  }
  return false;
}

/**
 * CSP for a confirmed preview: HTTPS resources plus this preview's own asset
 * path. Plain-HTTP hosts (routers, local dev servers, other Bridge routes)
 * stay unreachable, and fetch/XHR/WebSocket stay blocked.
 */
export function externalPreviewCsp(localAssetPrefix?: string): string {
  const sources = `${localAssetPrefix ? ` ${localAssetPrefix}` : ""} https:`;
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src 'unsafe-inline' blob:${sources}`,
    `style-src 'unsafe-inline'${sources}`,
    `img-src data: blob:${sources}`,
    `font-src data:${sources}`,
    `media-src data: blob:${sources}`,
    `worker-src blob:${sources}`,
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
  ].join("; ");
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char]!,
  );
}

export function consentPage(
  fileName: string,
  safeUrl: string,
  postUrl: string,
  nonce: string,
): string {
  const name = escapeHtml(fileName);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>External scripts blocked</title>
<style>
  :root { color-scheme: light dark; font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: #19191b; color: #f5f5f7; }
  main { box-sizing: border-box; width: min(560px, calc(100% - 32px)); padding: 28px; border: 1px solid #414145; border-radius: 18px; background: #313133; }
  h1 { margin: 0 0 14px; font-size: 23px; line-height: 1.25; }
  p { margin: 0 0 14px; color: #e5e5ea; }
  code { overflow-wrap: anywhere; color: #f5f5f7; }
  .warning { padding: 12px 14px; border-left: 3px solid #f1bf73; background: #262219; color: #f1bf73; }
  .actions { display: grid; gap: 10px; margin-top: 22px; }
  a, button { box-sizing: border-box; min-height: 46px; padding: 12px 16px; border-radius: 11px; font: 600 15px/1.2 inherit; text-align: center; text-decoration: none; cursor: pointer; }
  a { border: 1px solid #525b78; color: #f5f5f7; }
  button { border: 0; background: #5cb8ff; color: #031526; }
  form { margin: 0; }
  button { width: 100%; }
  small { display: block; margin-top: 16px; color: #b9b9bf; }
  @media (prefers-color-scheme: light) {
    body { background: #fcfcfd; color: #19191b; }
    main { background: #ffffff; border-color: #d2d2d5; }
    p { color: #313133; }
    code { color: #19191b; }
    .warning { background: #fbf4e6; color: #8b5400; }
    a { color: #19191b; border-color: #616169; }
    button { background: #354fb3; color: #fff; }
    small { color: #595960; }
  }
</style></head>
<body><main>
  <h1>External scripts are blocked</h1>
  <p><code>${name}</code> loads JavaScript from other files or URLs. It has not been run yet.</p>
  <p class="warning">Allow this only if you trust the file and its CDN dependencies. Once allowed, its scripts can load other scripts, styles and images from this file's folder and from HTTPS sites, and those sites can see what the page sends them. Bridge credentials, Bridge APIs and plain-HTTP services on your network stay blocked.</p>
  <div class="actions">
    <a href="${escapeHtml(safeUrl)}">Continue without external scripts</a>
    <form method="post" action="${escapeHtml(postUrl)}">
      <input type="hidden" name="consent" value="${escapeHtml(nonce)}">
      <button type="submit">Allow external scripts for this file</button>
    </form>
  </div>
  <small>This choice applies only to this file on this device and expires after 30 minutes. fetch, XHR and WebSocket stay blocked.</small>
</main></body></html>`;
}
