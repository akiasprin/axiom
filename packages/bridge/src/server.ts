import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeDefaults, imageDefaults } from "@axiom/settings";
import { detectImageMime, type UserInputResult } from "@axiom/core";
import { sessionFileKind } from "./session_files.ts";
import {
  BRIDGE_PAIRING_CODE,
  BridgeAuth,
  type PairedDeviceRecord,
} from "./auth.ts";
import { BridgeHub, type BridgeHubOptions } from "./hub.ts";
import {
  isMarkdownFile,
  MARKDOWN_PREVIEW_CSP,
  markdownPreviewPage,
} from "./markdown_preview.ts";
import { recentSnapshot } from "./recent_snapshot.ts";
import {
  consentPage,
  externalPreviewCsp,
  hasExternalScripts,
  type PreviewGrant,
  PreviewGrants,
} from "./preview.ts";
import {
  atomicReplaceJson,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_RING_LIMIT,
  bridgeSlashCommands,
  isAllowedLanBind,
  readGatewayRecord,
  type MessageOrigin,
  type SyncEnvelope,
} from "./protocol.ts";
import { isGeneratedImageAttachmentId } from "./session_history.ts";

export interface BridgeServerOptions extends BridgeHubOptions {
  bind?: string;
  port?: number;
  webDir?: string;
}

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

const INLINE_FILE_MIME: Record<string, string> = {
  ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".xhtml": "application/xhtml+xml",
  ".svg": "image/svg+xml",
  ".xml": "application/xml",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".ogv": "video/ogg",
  ".webm": "video/webm",
};
function isUtf8Text(buffer: Buffer): boolean {
  if (buffer.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

const SANDBOXED_FILE_MIME = new Set([
  "text/html; charset=utf-8",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/xml",
]);
// Interactive previews run in an opaque origin with no Bridge credentials or
// network access. Do not add allow-same-origin, allow-top-navigation,
// allow-popups, unsafe-eval, or remote script/connect sources here.
const FILE_PREVIEW_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
// A confirmed preview (external scripts) uses externalPreviewCsp() instead:
// HTTPS plus its own token path, still with no connect sources.
// The consent page is server-generated and script-free. It needs the paired
// cookie for its safe link and confirmation POST; untrusted previews stay sandboxed.
const PREVIEW_CONSENT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const PREVIEW_ASSET_MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

export class BridgeServer {
  readonly hub: BridgeHub;
  readonly auth: BridgeAuth;
  readonly bindHost: string;
  readonly requestedPort: number;
  private readonly webDir: string;
  private readonly server: Server;
  private readonly deviceStreams = new Map<string, Set<ServerResponse>>();
  private readonly previewGrants = new PreviewGrants();
  private listeningPort = 0;

  constructor(options: BridgeServerOptions = {}) {
    this.bindHost = options.bind ?? "127.0.0.1";
    if (!isAllowedLanBind(this.bindHost)) {
      throw new Error(
        `Refused to bind '${this.bindHost}'. Only loopback or private LAN IPv4 addresses are allowed (0.0.0.0 and public IPs are forbidden).`,
      );
    }
    this.requestedPort = options.port ?? 7420;
    if (
      !Number.isSafeInteger(this.requestedPort) ||
      this.requestedPort < 0 ||
      this.requestedPort > 65535
    ) {
      throw new Error(`Invalid port: ${this.requestedPort}`);
    }
    this.hub = new BridgeHub(options);
    this.auth = new BridgeAuth(this.hub.dirs.devicesFile);
    const currentFile = fileURLToPath(import.meta.url);
    this.webDir =
      options.webDir ?? path.resolve(path.dirname(currentFile), "../web/dist");
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  get port(): number {
    return this.listeningPort;
  }

  get url(): string {
    return `http://${this.bindHost}:${this.listeningPort}`;
  }

  async start(): Promise<{ url: string; port: number }> {
    this.hub.start();
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(this.requestedPort, this.bindHost, () => {
          this.server.off("error", reject);
          const addr = this.server.address() as AddressInfo;
          this.listeningPort = addr.port;
          resolve();
        });
      }),
      this.hub.whenPendingHostsSettled(),
    ]);
    try {
      atomicReplaceJson(this.hub.dirs.gatewayFile, {
        version: BRIDGE_PROTOCOL_VERSION,
        pid: process.pid,
        bindHost: this.bindHost,
        port: this.listeningPort,
        url: this.url,
        allowedDirs: [...this.hub.allowedDirs],
        startedAt: new Date().toISOString(),
      });
    } catch {
      // Discovery record is best-effort; gateway HTTP service still functions.
    }
    return { url: this.url, port: this.listeningPort };
  }

  async close(): Promise<void> {
    try {
      const current = readGatewayRecord(this.hub.dirs.gatewayFile);
      if (current && current.pid === process.pid && current.url === this.url) {
        rmSync(this.hub.dirs.gatewayFile, { force: true });
      }
    } catch {
      // Best-effort cleanup of gateway discovery record.
    }
    for (const set of this.deviceStreams.values()) {
      for (const res of set) res.end();
    }
    this.deviceStreams.clear();
    this.hub.close();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  private resolveMarkdownPreviewStylesheets(): string[] {
    try {
      const manifestPath = path.join(this.webDir, ".vite", "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
        string,
        { css?: string[]; imports?: string[] }
      >;
      const seen = new Set<string>();
      const stylesheets: string[] = [];
      const collect = (key: string) => {
        if (seen.has(key)) return;
        seen.add(key);
        const entry = manifest[key];
        if (!entry) return;
        for (const imp of entry.imports ?? []) collect(imp);
        for (const css of entry.css ?? []) {
          const href = css.startsWith("/") ? css : `/${css}`;
          if (!stylesheets.includes(href)) stylesheets.push(href);
        }
      };
      collect("src/markdown_view_entry.ts");
      if (stylesheets.length > 0) return stylesheets;
    } catch {
      // Fall back to the standalone entry stylesheet if manifest is unavailable.
    }
    return ["/markdown_view.css"];
  }

  private resolveStaticAsset(
    webPath: string,
  ): { path: string; mime: string; immutable: boolean } | undefined {
    let decoded: string;
    try {
      decoded = decodeURIComponent(webPath);
    } catch {
      return undefined;
    }
    if (
      decoded.includes("\0") ||
      decoded.includes("\\") ||
      !decoded.startsWith("/")
    )
      return undefined;
    const segments = decoded.slice(1).split("/");
    if (
      segments.length === 0 ||
      segments.some((seg) => !seg || seg.startsWith("."))
    )
      return undefined;
    const ext = path.extname(decoded).toLowerCase();
    const mime = STATIC_MIME[ext];
    if (!mime) return undefined;
    try {
      const rootReal = realpathSync(this.webDir);
      const candidate = path.join(rootReal, ...segments);
      const stat = lstatSync(candidate);
      if (!stat.isFile()) return undefined;
      const real = realpathSync(candidate);
      const rel = path.relative(rootReal, real);
      if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
      return {
        path: real,
        mime,
        immutable: segments[0] === "assets" && segments.length >= 2,
      };
    } catch {
      return undefined;
    }
  }

  private setSecurityHeaders(
    res: ServerResponse,
    extra: Record<string, string> = {},
  ): void {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    this.setSecurityHeaders(res, {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    });
    res.statusCode = status;
    res.end(JSON.stringify(body));
  }

  private checkSameOrigin(
    req: IncomingMessage,
    allowNullOrigin = false,
  ): boolean {
    const host = req.headers.host;
    if (!host) return false;
    const origin = req.headers.origin;
    if (origin === "null" && !allowNullOrigin) return false;
    if (origin && origin !== "null") {
      try {
        const parsed = new URL(origin);
        if (parsed.host !== host) return false;
      } catch {
        return false;
      }
    }
    const fetchSite = req.headers["sec-fetch-site"];
    if (
      typeof fetchSite === "string" &&
      fetchSite !== "same-origin" &&
      fetchSite !== "none"
    ) {
      return false;
    }
    return true;
  }

  private previewUrl(grant: PreviewGrant): string {
    return `/api/sessions/${encodeURIComponent(grant.sessionId)}/entries/${encodeURIComponent(grant.entryId)}/preview/${grant.token}/`;
  }

  /** The confirmed preview's own asset path, as a CSP source expression. */
  private previewAssetSource(
    req: IncomingMessage,
    grant: PreviewGrant,
  ): string | undefined {
    const host = req.headers.host;
    // An http: source also matches the https: upgrade behind a TLS proxy.
    return host && /^[A-Za-z0-9.:[\]-]+$/.test(host)
      ? `http://${host}${this.previewUrl(grant)}`
      : undefined;
  }

  /** Serves the original bytes; relative URLs resolve under the token path. */
  private async servePreviewHtml(
    req: IncomingMessage,
    res: ServerResponse,
    grant: PreviewGrant,
  ): Promise<void> {
    const file = await this.hub.readEntryFile(
      grant.sessionId,
      grant.entryId,
      grant.src,
    );
    if (!file) {
      this.setSecurityHeaders(res, {
        "Content-Type": "text/plain; charset=utf-8",
      });
      res.statusCode = 404;
      res.end("Preview unavailable. Reopen the file from the conversation.");
      return;
    }
    this.setSecurityHeaders(res, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": externalPreviewCsp(
        this.previewAssetSource(req, grant),
      ),
    });
    res.statusCode = 200;
    res.end(file.buffer);
  }

  private async servePreviewAsset(
    req: IncomingMessage,
    res: ServerResponse,
    grant: PreviewGrant,
    encodedPath: string,
  ): Promise<void> {
    let ref: string;
    try {
      ref = decodeURIComponent(encodedPath);
    } catch {
      ref = "";
    }
    const segments = ref.split("/");
    const mime = PREVIEW_ASSET_MIME[path.extname(ref).toLowerCase()];
    if (
      !ref ||
      !mime ||
      ref.includes("\\") ||
      ref.includes("\0") ||
      segments.some(
        (segment) => !segment || segment === "." || segment === "..",
      )
    ) {
      this.setSecurityHeaders(res, {
        "Content-Type": "text/plain; charset=utf-8",
      });
      res.statusCode = 404;
      res.end("Preview asset unavailable.");
      return;
    }
    const file = await this.hub.readEntryFile(
      grant.sessionId,
      grant.entryId,
      grant.src,
      ref,
      true,
    );
    if (!file) {
      this.setSecurityHeaders(res, {
        "Content-Type": "text/plain; charset=utf-8",
      });
      res.statusCode = 404;
      res.end("Preview asset unavailable.");
      return;
    }
    this.setSecurityHeaders(res, { "Content-Type": mime, Vary: "Origin" });
    // Module scripts load in CORS mode, and the sandboxed preview's origin is
    // "null". Allow exactly that requester; no credentials are involved.
    if (req.headers.origin === "null") {
      res.setHeader("Access-Control-Allow-Origin", "null");
    }
    if (mime === "image/svg+xml") {
      res.setHeader("Content-Security-Policy", FILE_PREVIEW_CSP);
    }
    res.statusCode = 200;
    res.end(file.buffer);
  }

  private async readJsonBody(
    req: IncomingMessage,
  ): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > bridgeDefaults.http.maxJsonBodyBytes)
        throw new Error("BODY_TOO_LARGE");
      chunks.push(buf);
    }
    if (!total) return {};
    const parsed = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  }

  private async readBinaryBody(
    req: IncomingMessage,
    maxBytes: number,
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) throw new Error("BODY_TOO_LARGE");
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`,
    );
    const pathname = parsedUrl.pathname;

    try {
      // Static WebUI assets (unauthenticated; app checks /api/auth/me and shows pairing modal if 401)
      if (method === "GET" && !pathname.startsWith("/api/")) {
        const webPath = pathname === "/" ? "/index.html" : pathname;
        const asset = this.resolveStaticAsset(webPath);
        if (asset) {
          const body = readFileSync(asset.path);
          const extraHeaders: Record<string, string> = {
            "Content-Type": asset.mime,
          };
          if (asset.immutable) {
            extraHeaders["Cache-Control"] =
              "public, max-age=31536000, immutable";
          }
          this.setSecurityHeaders(res, extraHeaders);
          if (webPath === "/tool_formatter_worker.js") {
            // Only the formatter worker needs permission to compile WebAssembly.
            res.setHeader(
              "Content-Security-Policy",
              "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'",
            );
          }
          res.statusCode = 200;
          res.end(body);
          return;
        }
        if (
          webPath === "/index.html" &&
          !existsSync(path.join(this.webDir, "index.html"))
        ) {
          this.setSecurityHeaders(res, {
            "Content-Type": "text/plain; charset=utf-8",
          });
          res.statusCode = 503;
          res.end(
            'Bridge WebUI assets are not built. Run "npm run build:bridge-web" and reload.\n',
          );
          return;
        }
      }

      if (!pathname.startsWith("/api/")) {
        this.sendJson(res, 404, { error: "Not found" });
        return;
      }

      const previewConsentPost =
        method === "POST" &&
        /^\/api\/sessions\/[^/]+\/entries\/[^/]+\/file$/.test(pathname);
      if (
        method !== "GET" &&
        method !== "HEAD" &&
        // Some browsers send Origin:null for a same-origin consent form.
        // The one-time nonce is still required and verified below.
        !this.checkSameOrigin(req, previewConsentPost)
      ) {
        this.sendJson(res, 403, { error: "Cross-origin request rejected." });
        return;
      }

      // Public pairing exchange endpoint
      if (pathname === "/api/pair/exchange" && method === "POST") {
        const body = await this.readJsonBody(req);
        const code = typeof body.code === "string" ? body.code : "";
        const deviceName =
          typeof body.deviceName === "string" ? body.deviceName : "LAN Browser";
        const clientKey = req.socket.remoteAddress ?? "unknown";
        const result = this.auth.exchangePairingCode(
          code,
          deviceName,
          clientKey,
        );
        if (!result.ok) {
          this.sendJson(res, result.status, { error: result.error });
          return;
        }
        this.sendJson(
          res,
          200,
          { device: { id: result.device.id, name: result.device.name } },
          { "Set-Cookie": result.cookie },
        );
        return;
      }

      // Sandboxed subresources cannot send the pairing cookie. Only a valid
      // per-file preview token may authorize this narrow asset request.
      if (method === "GET") {
        const assetMatch =
          /^\/api\/sessions\/([^/]+)\/entries\/([^/]+)\/preview\/([A-Za-z0-9_-]{32})\/(.+)$/.exec(
            pathname,
          );
        if (assetMatch) {
          const device = this.auth.authenticateCookie(req.headers.cookie);
          const grant = this.previewGrants.get(
            assetMatch[3]!,
            decodeURIComponent(assetMatch[1]!),
            decodeURIComponent(assetMatch[2]!),
            { deviceId: device?.id, clientKey: req.socket.remoteAddress },
          );
          if (grant) {
            await this.servePreviewAsset(req, res, grant, assetMatch[4]!);
            return;
          }
        }
      }

      // Authenticate all other API routes
      const device = this.auth.authenticateCookie(req.headers.cookie);
      if (!device) {
        this.sendJson(res, 401, {
          error: "Authentication required. Enter the LAN pairing password.",
        });
        return;
      }

      if (pathname === "/api/auth/me" && method === "GET") {
        this.sendJson(res, 200, {
          device: { id: device.id, name: device.name },
          host: `${this.bindHost}:${this.listeningPort}`,
          workspaces: this.hub.allowedDirs,
          commands: bridgeSlashCommands,
        });
        return;
      }

      if (pathname === "/api/workspaces" && method === "GET") {
        const dir = parsedUrl.searchParams.get("path");
        if (!dir || dir.includes("\0") || !path.isAbsolute(dir)) {
          this.sendJson(res, 400, {
            error: "An absolute workspace path is required.",
          });
          return;
        }
        const listing = await this.hub.listWorkspaceDirectories(dir);
        if (!listing) {
          this.sendJson(res, 404, {
            error: "Workspace directory unavailable.",
          });
          return;
        }
        this.sendJson(res, 200, listing);
        return;
      }

      if (pathname === "/api/devices" && method === "GET") {
        this.sendJson(res, 200, {
          host: `${this.bindHost}:${this.listeningPort}`,
          url: this.url,
          bindHost: this.bindHost,
          loopbackOnly:
            this.bindHost === "127.0.0.1" || this.bindHost === "localhost",
          pairingCode: BRIDGE_PAIRING_CODE,
          devices: this.auth.listDevices(device.id),
        });
        return;
      }

      if (pathname === "/api/pair/code" && method === "POST") {
        this.sendJson(res, 200, {
          code: BRIDGE_PAIRING_CODE,
          formatted: BRIDGE_PAIRING_CODE,
        });
        return;
      }

      const revokeMatch = /^\/api\/devices\/([^/]+)$/.exec(pathname);
      if (revokeMatch && method === "DELETE") {
        const targetId = decodeURIComponent(revokeMatch[1]!);
        const removed = this.auth.revokeDevice(targetId);
        if (!removed) {
          this.sendJson(res, 404, { error: "Device not found." });
          return;
        }
        this.closeDeviceStreams(targetId);
        const headers =
          targetId === device.id
            ? { "Set-Cookie": this.auth.clearCookieHeader() }
            : undefined;
        this.sendJson(res, 200, { revoked: targetId }, headers);
        return;
      }

      if (pathname === "/api/sessions" && method === "GET") {
        this.sendJson(res, 200, {
          sessions: this.hub.listSessions(),
          workspaces: this.hub.allowedDirs,
        });
        return;
      }

      if (pathname === "/api/sessions/events" && method === "GET") {
        await this.handleSse(req, res, device);
        return;
      }

      if (pathname === "/api/sessions" && method === "POST") {
        const body = await this.readJsonBody(req);
        const workspace =
          typeof body.workspace === "string" ? body.workspace : undefined;
        const runtime = body.runtime === "docker" ? "docker" : "local";
        const snapshot = await this.hub.createSession(workspace, runtime, {
          worktree: body.worktree === true,
        });
        this.sendJson(res, 201, { snapshot });
        return;
      }

      const snapMatch = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
      if (snapMatch && method === "GET") {
        const sessionId = decodeURIComponent(snapMatch[1]!);
        const snapshot = await this.hub.getSnapshot(sessionId);
        if (!snapshot) {
          this.sendJson(res, 404, { error: "Session not found." });
          return;
        }
        const requestedTurns = parsedUrl.searchParams.get("turns") ?? "";
        const turns = /^\d+$/.test(requestedTurns) ? Number(requestedTurns) : 0;
        this.sendJson(
          res,
          200,
          Number.isSafeInteger(turns) && turns > 0
            ? recentSnapshot(snapshot, turns)
            : snapshot,
        );
        return;
      }

      const changesMatch =
        /^\/api\/sessions\/([^/]+)\/worktree\/changes(?:\/([a-f0-9]+)\/(\d+))?$/.exec(
          pathname,
        );
      if (changesMatch && method === "GET") {
        const sessionId = decodeURIComponent(changesMatch[1]!);
        const snapshot = changesMatch[2];
        const reply = await this.hub.sendCommand(sessionId, {
          op: "get_worktree_changes",
          file: snapshot
            ? { snapshot, index: Number(changesMatch[3]) }
            : undefined,
        });
        this.sendJson(
          res,
          reply.status,
          reply.ok ? reply.data : { error: reply.error },
        );
        return;
      }

      const eventsMatch = /^\/api\/sessions\/([^/]+)\/events$/.exec(pathname);
      if (eventsMatch && method === "GET") {
        const sessionId = decodeURIComponent(eventsMatch[1]!);
        await this.handleSse(
          req,
          res,
          device,
          sessionId,
          parsedUrl.searchParams.get("after") ?? undefined,
        );
        return;
      }

      const attachPostMatch = /^\/api\/sessions\/([^/]+)\/attachments$/.exec(
        pathname,
      );
      if (attachPostMatch && method === "POST") {
        const sessionId = decodeURIComponent(attachPostMatch[1]!);
        const mimeType = String(req.headers["content-type"] ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        const rawName = String(req.headers["x-file-name"] ?? "image.png");
        const name = decodeURIComponent(rawName);
        const width = req.headers["x-image-width"]
          ? Number(req.headers["x-image-width"])
          : undefined;
        const height = req.headers["x-image-height"]
          ? Number(req.headers["x-image-height"])
          : undefined;
        const buf = await this.readBinaryBody(req, imageDefaults.maxImageBytes);
        const meta = this.hub.storeAttachment(
          sessionId,
          name,
          mimeType,
          buf,
          Number.isFinite(width) ? width : undefined,
          Number.isFinite(height) ? height : undefined,
        );
        this.sendJson(res, 201, { attachment: meta });
        return;
      }

      const attachGetMatch =
        /^\/api\/sessions\/([^/]+)\/attachments\/([^/]+)$/.exec(pathname);
      if (attachGetMatch && method === "GET") {
        const sessionId = decodeURIComponent(attachGetMatch[1]!);
        const attachmentId = decodeURIComponent(attachGetMatch[2]!);
        const item = await this.hub.readAttachment(sessionId, attachmentId);
        if (!item) {
          this.sendJson(res, 404, { error: "Attachment not found." });
          return;
        }
        const cacheControl = attachmentId.startsWith("preview_")
          ? "private, no-store"
          : isGeneratedImageAttachmentId(attachmentId)
            ? "private, max-age=31536000, immutable"
            : "private, max-age=300";
        this.setSecurityHeaders(res, {
          "Content-Type": item.mimeType,
          "Cache-Control": cacheControl,
        });
        res.statusCode = 200;
        res.end(item.buffer);
        return;
      }

      const filesMatch = /^\/api\/sessions\/([^/]+)\/files$/.exec(pathname);
      if (filesMatch && method === "GET") {
        const sessionId = decodeURIComponent(filesMatch[1]!);
        const listing = await this.hub.listFiles(sessionId);
        if (
          !listing ||
          this.auth.authenticateCookie(req.headers.cookie)?.id !== device.id
        ) {
          this.sendJson(res, 404, {
            error: "Files are unavailable for this session. Try again.",
          });
          return;
        }
        this.sendJson(res, 200, listing);
        return;
      }

      const entryMediaMatch =
        /^\/api\/sessions\/([^/]+)\/entries\/([^/]+)\/media$/.exec(pathname);
      if (entryMediaMatch && method === "GET") {
        const sessionId = decodeURIComponent(entryMediaMatch[1]!);
        const entryId = decodeURIComponent(entryMediaMatch[2]!);
        const src = parsedUrl.searchParams.get("src");
        // A relative path inside the Markdown file that `src` links to.
        const ref = parsedUrl.searchParams.get("ref") ?? undefined;
        const item = src
          ? await this.hub.readEntryMedia(sessionId, entryId, src, ref)
          : undefined;
        if (
          !item ||
          this.auth.authenticateCookie(req.headers.cookie)?.id !== device.id
        ) {
          this.sendJson(res, 404, {
            error:
              "Image unavailable. Retry or regenerate the link in the original workspace.",
          });
          return;
        }
        this.setSecurityHeaders(res, { "Content-Type": item.mimeType });
        res.statusCode = 200;
        res.end(item.buffer);
        return;
      }

      // The confirmed document itself always needs the paired device cookie.
      const previewMatch =
        /^\/api\/sessions\/([^/]+)\/entries\/([^/]+)\/preview\/([A-Za-z0-9_-]{32})\/?$/.exec(
          pathname,
        );
      if (previewMatch && method === "GET") {
        const grant = this.previewGrants.get(
          previewMatch[3]!,
          decodeURIComponent(previewMatch[1]!),
          decodeURIComponent(previewMatch[2]!),
          { deviceId: device.id },
        );
        if (!grant) {
          this.setSecurityHeaders(res, {
            "Content-Type": "text/plain; charset=utf-8",
          });
          res.statusCode = 404;
          res.end(
            "Preview authorization expired or belongs to another device. Reopen the file from the conversation.",
          );
          return;
        }
        await this.servePreviewHtml(req, res, grant);
        return;
      }

      const entryFileMatch =
        /^\/api\/sessions\/([^/]+)\/entries\/([^/]+)\/file$/.exec(pathname);
      if (entryFileMatch && (method === "GET" || method === "POST")) {
        const sessionId = decodeURIComponent(entryFileMatch[1]!);
        const entryId = decodeURIComponent(entryFileMatch[2]!);
        const src = parsedUrl.searchParams.get("src");
        const ref = parsedUrl.searchParams.get("ref") ?? undefined;
        const file = src
          ? await this.hub.readEntryFile(sessionId, entryId, src, ref)
          : undefined;
        if (
          !file ||
          !src ||
          this.auth.authenticateCookie(req.headers.cookie)?.id !== device.id
        ) {
          this.setSecurityHeaders(res, {
            "Content-Type": "text/plain; charset=utf-8",
          });
          res.statusCode = 404;
          res.end(
            "File unavailable or its original workspace could not be verified. Retry from the conversation or regenerate the link in the original workspace.",
          );
          return;
        }
        const { name, buffer, download } = file;
        const imageMime = detectImageMime(buffer);
        const knownMime =
          imageMime ?? INLINE_FILE_MIME[path.extname(name).toLowerCase()];
        if (
          download ||
          parsedUrl.searchParams.get("download") === "1" ||
          // As plain text a binary file would show as noise.
          (method === "GET" &&
            !knownMime &&
            sessionFileKind(name) === "other" &&
            !isUtf8Text(buffer))
        ) {
          this.setSecurityHeaders(res, {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)}`,
          });
          res.end(buffer);
          return;
        }
        if (
          !imageMime &&
          parsedUrl.searchParams.get("preview") === "1" &&
          isMarkdownFile(name)
        ) {
          this.setSecurityHeaders(res, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": MARKDOWN_PREVIEW_CSP,
          });
          res.end(
            markdownPreviewPage(
              name,
              buffer,
              {
                base: `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}`,
                src,
                ref,
              },
              this.resolveMarkdownPreviewStylesheets(),
            ),
          );
          return;
        }
        const mime = knownMime ?? "text/plain; charset=utf-8";
        if (!ref && mime === "text/html; charset=utf-8") {
          const html = buffer.toString("utf8");
          if (method === "POST") {
            const body = await this.readBinaryBody(req, 4096);
            const nonce = new URLSearchParams(body.toString("utf8")).get(
              "consent",
            );
            if (
              nonce &&
              hasExternalScripts(html) &&
              this.previewGrants.confirmConsent(
                nonce,
                sessionId,
                entryId,
                src,
                device.id,
              )
            ) {
              const grant = this.previewGrants.issue(
                sessionId,
                entryId,
                src,
                device.id,
                req.socket.remoteAddress,
              );
              this.setSecurityHeaders(res, {
                "Content-Type": "text/plain; charset=utf-8",
                Location: this.previewUrl(grant),
              });
              res.statusCode = 303;
              res.end();
            } else {
              this.setSecurityHeaders(res, {
                "Content-Type": "text/plain; charset=utf-8",
              });
              res.statusCode = 403;
              res.end(
                "Preview consent expired or does not match this file. Reopen it from the conversation.",
              );
            }
            return;
          }
          // Without consent (or with ?safe=1) the HTML is served below as
          // before: original bytes under FILE_PREVIEW_CSP, no token issued.
          if (
            hasExternalScripts(html) &&
            parsedUrl.searchParams.get("safe") !== "1"
          ) {
            const nonce = this.previewGrants.beginConsent(
              sessionId,
              entryId,
              src,
              device.id,
            );
            const currentUrl = req.url ?? "/";
            this.setSecurityHeaders(res, {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Security-Policy": PREVIEW_CONSENT_CSP,
            });
            res.statusCode = 200;
            res.end(
              consentPage(
                name,
                `${currentUrl}${currentUrl.includes("?") ? "&" : "?"}safe=1`,
                currentUrl,
                nonce,
              ),
            );
            return;
          }
        }
        if (method === "POST") {
          // Only an HTML consent form posts here; keep the old 404 otherwise.
          this.sendJson(res, 404, { error: "API route not found." });
          return;
        }
        this.setSecurityHeaders(res, { "Content-Type": mime });
        if (SANDBOXED_FILE_MIME.has(mime)) {
          res.setHeader("Content-Security-Policy", FILE_PREVIEW_CSP);
        }
        res.end(buffer);
        return;
      }

      const commandMatch = /^\/api\/sessions\/([^/]+)\/commands$/.exec(
        pathname,
      );
      if (commandMatch && method === "POST") {
        const sessionId = decodeURIComponent(commandMatch[1]!);
        const body = await this.readJsonBody(req);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!/^\/[a-z][\w-]*(?:\s|$)/i.test(text)) {
          this.sendJson(res, 400, { error: "Enter a slash command." });
          return;
        }
        const reply = await this.hub.sendCommand(sessionId, {
          op: "slash",
          text,
        });
        this.sendJson(
          res,
          reply.status,
          reply.ok ? reply.data : { error: reply.error },
        );
        return;
      }

      const msgMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(pathname);
      if (msgMatch && method === "POST") {
        const sessionId = decodeURIComponent(msgMatch[1]!);
        const body = await this.readJsonBody(req);
        const text = typeof body.text === "string" ? body.text : "";
        const clientMsgId = body.client_msg_id;
        if (typeof clientMsgId !== "string" || !clientMsgId.trim()) {
          this.sendJson(res, 400, { error: "client_msg_id is required." });
          return;
        }
        const origin: MessageOrigin =
          body.origin === "desktop" ? "desktop" : "mobile";
        const attachmentIds = Array.isArray(body.attachments)
          ? body.attachments.filter((x): x is string => typeof x === "string")
          : [];
        const attachments = this.hub.resolveAttachmentPayloads(
          sessionId,
          attachmentIds,
        );
        if (!text.trim() && !attachments.length) {
          this.sendJson(res, 400, {
            error: "Message text or attachment is required.",
          });
          return;
        }
        const reply = await this.hub.sendCommand(sessionId, {
          op: "send",
          clientMsgId,
          text,
          origin,
          attachments: attachments.length ? attachments : undefined,
        });
        this.sendJson(
          res,
          reply.status,
          reply.ok
            ? (reply.data ?? { ok: true })
            : { error: reply.error ?? "Failed" },
        );
        return;
      }

      const withdrawMatch = /^\/api\/sessions\/([^/]+)\/mailbox\/([^/]+)$/.exec(
        pathname,
      );
      if (withdrawMatch && method === "DELETE") {
        const sessionId = decodeURIComponent(withdrawMatch[1]!);
        const msgId = decodeURIComponent(withdrawMatch[2]!);
        const reply = await this.hub.sendCommand(sessionId, {
          op: "withdraw",
          msgId,
        });
        this.sendJson(
          res,
          reply.status,
          reply.ok
            ? (reply.data ?? { ok: true })
            : { error: reply.error ?? "Failed" },
        );
        return;
      }

      const deliverMatch = /^\/api\/sessions\/([^/]+)\/mailbox\/deliver$/.exec(
        pathname,
      );
      if (deliverMatch && method === "POST") {
        const sessionId = decodeURIComponent(deliverMatch[1]!);
        const reply = await this.hub.sendCommand(sessionId, {
          op: "deliver_now",
        });
        this.sendJson(
          res,
          reply.status,
          reply.ok
            ? (reply.data ?? { ok: true })
            : { error: reply.error ?? "Failed" },
        );
        return;
      }

      const interactMatch =
        /^\/api\/sessions\/([^/]+)\/interactions\/([^/]+)$/.exec(pathname);
      if (interactMatch && method === "POST") {
        const sessionId = decodeURIComponent(interactMatch[1]!);
        const callId = decodeURIComponent(interactMatch[2]!);
        const body = await this.readJsonBody(req);
        const actor = device.name;
        if (body.decision === "allow" || body.decision === "deny") {
          const reply = await this.hub.submitInteraction(sessionId, callId, {
            kind: "approval",
            decision: body.decision,
            actor,
          });
          this.sendJson(
            res,
            reply.status,
            reply.ok
              ? (reply.data ?? { ok: true })
              : { error: reply.error, resolution: reply.resolution },
          );
          return;
        }
        if (body.result && typeof body.result === "object") {
          const reply = await this.hub.submitInteraction(sessionId, callId, {
            kind: "question",
            result: body.result as UserInputResult,
            actor,
          });
          this.sendJson(
            res,
            reply.status,
            reply.ok
              ? (reply.data ?? { ok: true })
              : { error: reply.error, resolution: reply.resolution },
          );
          return;
        }
        this.sendJson(res, 400, { error: "Invalid interaction payload." });
        return;
      }

      const cancelMatch = /^\/api\/sessions\/([^/]+)\/cancel$/.exec(pathname);
      if (cancelMatch && method === "POST") {
        const sessionId = decodeURIComponent(cancelMatch[1]!);
        const reply = await this.hub.sendCommand(sessionId, { op: "stop" });
        this.sendJson(
          res,
          reply.status,
          reply.ok
            ? (reply.data ?? { ok: true })
            : { error: reply.error ?? "Failed" },
        );
        return;
      }

      this.sendJson(res, 404, { error: "API route not found." });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg === "BODY_TOO_LARGE") {
        this.sendJson(res, 413, { error: "Request body too large." });
        return;
      }
      this.sendJson(res, 500, { error: msg });
    }
  }

  private async handleSse(
    req: IncomingMessage,
    res: ServerResponse,
    device: PairedDeviceRecord,
    sessionId?: string,
    afterParam?: string,
  ): Promise<void> {
    this.setSecurityHeaders(res, {
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.statusCode = 200;
    res.flushHeaders?.();

    let streams = this.deviceStreams.get(device.id);
    if (!streams) {
      streams = new Set();
      this.deviceStreams.set(device.id, streams);
    }
    streams.add(res);

    const writeEvent = (event: string, data: unknown, id?: string) => {
      if (res.writableEnded) return;
      if (id) res.write(`id: ${id}\n`);
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const writeDirectory = (
      sessions: ReturnType<BridgeHub["listSessions"]>,
    ) => {
      writeEvent("sessions", { sessions });
    };
    const writeSync = (env: SyncEnvelope) =>
      writeEvent("sync", env, `${env.ownerId}:${env.seq}`);
    // Collect live events while the host reads its replay buffer. The two sources can overlap.
    let buffered: SyncEnvelope[] | undefined = [];
    let overflow = false;
    const unsubscribe =
      sessionId === undefined
        ? this.hub.subscribeDirectory(writeDirectory)
        : this.hub.subscribe(sessionId, (item) => {
            if (buffered) {
              if (item.kind === "envelope") {
                if (buffered.length < BRIDGE_RING_LIMIT)
                  buffered.push(item.envelope);
                else overflow = true;
              }
            } else if (item.kind === "sessions") {
              writeDirectory(item.sessions);
            } else {
              writeSync(item.envelope);
            }
          });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": keepalive\n\n");
    }, bridgeDefaults.http.sseHeartbeatMs);
    res.once("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      streams.delete(res);
      if (streams.size === 0 && this.deviceStreams.get(device.id) === streams)
        this.deviceStreams.delete(device.id);
    });

    if (sessionId === undefined) {
      writeDirectory(this.hub.listSessions());
      return;
    }

    const cursor =
      (typeof req.headers["last-event-id"] === "string"
        ? req.headers["last-event-id"]
        : afterParam) || undefined;
    try {
      const replay = await this.hub.replayEvents(sessionId, cursor);
      if (res.destroyed || res.writableEnded) return;
      if (replay.resync || overflow) {
        writeEvent("resync", {
          reason: overflow
            ? "replay_buffer_overflow"
            : "cursor_expired_or_owner_changed",
        });
      } else {
        const sent = new Map<string, number>();
        for (const env of [...replay.envelopes, ...buffered]) {
          if (env.seq <= (sent.get(env.ownerId) ?? 0)) continue;
          writeSync(env);
          sent.set(env.ownerId, env.seq);
        }
      }
      buffered = undefined;
      writeDirectory(this.hub.listSessions());
    } catch {
      // Headers have already been sent. Close the stream so EventSource can reconnect.
      res.end();
    }
  }

  private closeDeviceStreams(deviceId: string): void {
    const streams = this.deviceStreams.get(deviceId);
    if (!streams) return;
    for (const res of streams) res.end();
    this.deviceStreams.delete(deviceId);
  }
}
