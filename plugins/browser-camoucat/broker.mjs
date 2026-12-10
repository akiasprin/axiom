import { spawn } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { existsSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { brotliDecompress, gunzip, inflate } from "node:zlib";
import ipaddr from "ipaddr.js";

const methods = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);
const redirects = new Set([301, 302, 303, 307, 308]);
const hopHeaders = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const decoders = new Map([
  ["gzip", promisify(gunzip)],
  ["deflate", promisify(inflate)],
  ["br", promisify(brotliDecompress)],
]);
const maxHeaders = 64 * 1024;
const maxUpload = 4 * 1024 * 1024;
const maxBody = 16 * 1024 * 1024;
const maxSessionBytes = 256 * 1024 * 1024;
const requestTimeout = 20_000;
const maxActive = 32;
const maxRequests = 2_048;
const burst = 256;

export class BrokerError extends Error {}

export function parseHttpUrl(input) {
  if (
    typeof input !== "string" ||
    input.length > 8192 ||
    input.trim() !== input ||
    /[\x00-\x1f\x7f\\]/.test(input) ||
    !/^https?:\/\/[^/?#]/i.test(input)
  ) {
    throw new BrokerError("INVALID_URL");
  }
  const url = URL.parse(input);
  if (!url?.hostname || url.username || url.password)
    throw new BrokerError("INVALID_URL");
  return url;
}

function host(url) {
  return url.hostname.replace(/^\[|\]$/g, "");
}

function localHost(name) {
  return (
    name === "localhost" ||
    (ipaddr.isValid(name) && ipaddr.process(name).range() === "loopback")
  );
}

function publicAddress(address) {
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast") return false;
  return ip.kind() === "ipv4" || ip.match(ipaddr.IPv6.parse("2000::"), 3);
}

async function resolveAddress(url, localOrigins, signal) {
  const name = host(url);
  if (localHost(name)) {
    if (!localOrigins.has(url.origin))
      throw new BrokerError("LOCAL_ORIGIN_REQUIRED");
    return {
      address: name === "localhost" ? "127.0.0.1" : name,
      family: name.includes(":") ? 6 : 4,
    };
  }
  let addresses;
  if (ipaddr.isValid(name)) {
    addresses = [name];
  } else {
    const resolver = new Resolver({ timeout: 2_000, tries: 1 });
    const cancel = () => resolver.cancel();
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      addresses = (
        await Promise.allSettled([
          resolver.resolve4(name),
          resolver.resolve6(name),
        ])
      ).flatMap((result) => {
        if (result.status === "fulfilled") return result.value;
        if (result.reason?.code === "ENODATA") return [];
        throw new BrokerError("DNS_FAILED");
      });
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  if (!addresses.length || addresses.some((address) => !publicAddress(address)))
    throw new BrokerError("ADDRESS_BLOCKED");
  const address = addresses[0];
  return { address, family: address.includes(":") ? 6 : 4 };
}

function filteredHeaders(input, side) {
  const entries = Object.entries(input);
  const nominated = new Set(
    String(input.connection ?? "")
      .toLowerCase()
      .split(",")
      .map((name) => name.trim()),
  );
  const headers = Object.create(null);
  let size = 0;
  for (const [name, value] of entries) {
    size += name.length + String(value).length + 4;
    if (size > maxHeaders) throw new BrokerError("HEADERS_TOO_LARGE");
    if (
      value === undefined ||
      hopHeaders.has(name) ||
      nominated.has(name) ||
      name.startsWith("proxy-")
    )
      continue;
    if (
      side === "request" &&
      (name === "host" || name === "accept-encoding" || name === "expect")
    )
      continue;
    if (
      side === "response" &&
      (name === "content-encoding" || name === "alt-svc")
    )
      continue;
    headers[name] = Array.isArray(value)
      ? value.join(name === "set-cookie" ? "\n" : ", ")
      : value;
  }
  return headers;
}

function redirectTarget(url, method, status, location) {
  if (!location) return undefined;
  const target = URL.parse(location, url);
  if (!target) throw new BrokerError("INVALID_REDIRECT");
  const nextMethod =
    (status === 303 && method !== "HEAD") ||
    ((status === 301 || status === 302) && method === "POST")
      ? "GET"
      : method;
  return { url: parseHttpUrl(target.href), method: nextMethod };
}

async function timed(promise, signal) {
  signal.throwIfAborted();
  let abort;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Persistent curl_cffi worker providing Firefox TLS/HTTP2 impersonation with IP pinning. */
function createTlsTransport() {
  const pythonPath = process.env.AXIOM_BROWSER_TLS_PYTHON;
  const scriptPath = join(import.meta.dirname, "tls-transport.py");
  if (!pythonPath || !existsSync(pythonPath) || !existsSync(scriptPath))
    return null;
  let child = null;
  let nextId = 1;
  let buf = "";
  let stderrTail = "";
  const pending = new Map();

  function failAll(error) {
    if (stderrTail.trim()) {
      console.warn(
        `[axiom-browser] tls-transport stderr: ${stderrTail.trim()}`,
      );
      stderrTail = "";
    }
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    child = null;
    buf = "";
  }

  function ensureChild() {
    if (child && child.exitCode === null && child.signalCode === null)
      return child;
    stderrTail = "";
    child = spawn(pythonPath, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-512);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const entry = pending.get(msg.id);
        if (!entry) continue;
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    });
    child.once("error", () => failAll(new BrokerError("FAILED")));
    child.once("exit", () => failAll(new BrokerError("FAILED")));
    return child;
  }

  function request(payload, signal) {
    signal.throwIfAborted();
    const proc = ensureChild();
    const id = nextId++;
    return timed(
      new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, (err) => {
          if (err) {
            pending.delete(id);
            reject(err);
          }
        });
      }),
      signal,
    ).catch((error) => {
      if (
        pending.delete(id) &&
        proc.exitCode === null &&
        proc.signalCode === null
      ) {
        try {
          proc.stdin.write(`${JSON.stringify({ op: "cancel", id })}\n`);
        } catch {}
      }
      throw error;
    });
  }

  function close() {
    const proc = child;
    failAll(new BrokerError("FAILED"));
    try {
      proc?.kill("SIGTERM");
    } catch {}
  }

  return { request, close };
}

export function createBroker({
  allowRequest,
  localOrigins = [],
  enforceNetworkAllowlists = false,
  signal,
  record,
}) {
  if (typeof allowRequest !== "function" || !Array.isArray(localOrigins))
    throw new Error("Invalid browser authorization settings.");
  const local = new Set(
    localOrigins.map((input) => {
      const url = parseHttpUrl(input);
      if (!/^https?:\/\/[^/?#]+\/?$/i.test(input))
        throw new Error("Configure exact browser fixture origins.");
      return url.origin;
    }),
  );
  // Separate agents prevent use of the process-wide proxy agent or its connection pool.
  const httpAgent = new http.Agent({ keepAlive: false });
  const httpsAgent = new https.Agent({ keepAlive: false });
  const tlsTransport = createTlsTransport();
  let active = 0;
  let requests = 0;
  let transferred = 0;
  let tokens = burst;
  let refillTime = performance.now();

  function authorize(url, method) {
    let allowed = false;
    if (!enforceNetworkAllowlists || methods.has(method)) {
      try {
        allowed = allowRequest(url.href, method) === true;
      } catch {
        /* permission errors deny */
      }
    }
    if (!allowed) throw new BrokerError("URL_NOT_AUTHORIZED");
    if (
      enforceNetworkAllowlists &&
      localHost(host(url)) &&
      !local.has(url.origin)
    ) {
      throw new BrokerError("LOCAL_ORIGIN_REQUIRED");
    }
  }

  function charge(bytes) {
    transferred += bytes;
    if (transferred > maxSessionBytes)
      throw new BrokerError("SESSION_BUDGET_EXCEEDED");
  }

  function admit() {
    const now = performance.now();
    tokens = Math.min(burst, tokens + (now - refillTime) * 0.024);
    refillTime = now;
    if (
      active >= maxActive ||
      tokens < 1 ||
      requests >= maxRequests ||
      transferred > maxSessionBytes
    ) {
      throw new BrokerError("REQUEST_BUDGET_EXCEEDED");
    }
    tokens--;
    requests++;
  }

  async function requestUpstream(
    url,
    method,
    headers,
    body,
    requestSignal,
    event,
    redirect,
  ) {
    const pinned = enforceNetworkAllowlists
      ? await resolveAddress(url, local, requestSignal)
      : undefined;
    requestSignal.throwIfAborted();
    authorize(url, method);
    const secure = url.protocol === "https:";
    if (secure && tlsTransport && !localHost(host(url))) {
      const res = await tlsTransport
        .request(
          {
            url: url.href,
            method,
            headers,
            ...(body ? { bodyBase64: body.toString("base64") } : {}),
            timeoutMs: requestTimeout,
            maxBody,
            ...(pinned ? { pinnedIp: pinned.address } : {}),
          },
          requestSignal,
        )
        .catch((cause) => {
          throw new BrokerError("BROWSER_TRANSPORT_FAILED", { cause });
        });
      if (!res.ok) {
        throw new BrokerError(
          res.code === "RESPONSE_TOO_LARGE"
            ? "RESPONSE_TOO_LARGE"
            : "BROWSER_TRANSPORT_FAILED",
        );
      }
      event.ttfbMs = res.ttfbMs;
      event.status = res.status;
      if (redirects.has(res.status)) {
        const loc = Array.isArray(res.headers?.location)
          ? res.headers.location[0]
          : res.headers?.location;
        const target = redirectTarget(url, method, res.status, loc);
        if (target) authorize(target.url, target.method);
        return await redirect(
          target,
          filteredHeaders(res.headers ?? {}, "response"),
        );
      }
      const payload = res.bodyBase64
        ? Buffer.from(res.bodyBase64, "base64")
        : Buffer.alloc(0);
      if (payload.length > maxBody) throw new BrokerError("RESPONSE_TOO_LARGE");
      charge(payload.length);
      const respHeaders = filteredHeaders(res.headers ?? {}, "response");
      const rawSize = Number(
        Array.isArray(res.headers?.["content-length"])
          ? res.headers["content-length"][0]
          : res.headers?.["content-length"],
      );
      if (method === "HEAD" && Number.isSafeInteger(rawSize) && rawSize >= 0)
        respHeaders["content-length"] = String(rawSize);
      return { status: res.status, headers: respHeaders, body: payload };
    }
    const transport = secure ? https : http;
    const upstreamStart = performance.now();
    const incoming = await new Promise((resolve, reject) => {
      const request = transport.request(
        url,
        {
          method,
          headers,
          signal: requestSignal,
          maxHeaderSize: maxHeaders,
          agent: secure ? httpsAgent : httpAgent,
          rejectUnauthorized: true,
          ...(pinned
            ? {
                autoSelectFamily: false,
                family: pinned.family,
                lookup: (_hostname, _options, callback) =>
                  callback(null, pinned.address, pinned.family),
              }
            : {}),
        },
        resolve,
      );
      request.once("error", reject);
      const closeTunnel = (_response, socket) => {
        socket.destroy();
        reject(new BrokerError("UPGRADE_BLOCKED"));
      };
      request.once("upgrade", closeTunnel);
      request.once("connect", closeTunnel);
      request.end(body);
    });
    event.ttfbMs = Math.round(performance.now() - upstreamStart);
    event.status = incoming.statusCode;
    try {
      if (redirects.has(incoming.statusCode)) {
        const target = redirectTarget(
          url,
          method,
          incoming.statusCode,
          incoming.headers.location,
        );
        if (target) authorize(target.url, target.method);
        return await redirect(
          target,
          filteredHeaders(incoming.headers, "response"),
        );
      }
      const size = Number(incoming.headers["content-length"]);
      if (method !== "HEAD" && incoming.statusCode !== 304 && size > maxBody)
        throw new BrokerError("RESPONSE_TOO_LARGE");
      let bytes = 0;
      const chunks = [];
      for await (const chunk of incoming) {
        charge(chunk.length);
        bytes += chunk.length;
        if (bytes > maxBody) throw new BrokerError("RESPONSE_TOO_LARGE");
        chunks.push(chunk);
      }
      let payload = Buffer.concat(chunks, bytes);
      const encoding = incoming.headers["content-encoding"]
        ?.trim()
        .toLowerCase();
      if (payload.length && encoding && encoding !== "identity") {
        const decode = decoders.get(encoding);
        if (!decode) throw new BrokerError("RESPONSE_ENCODING_BLOCKED");
        payload = await timed(
          decode(payload, { maxOutputLength: maxBody }),
          requestSignal,
        );
        charge(payload.length);
      }
      const headers = filteredHeaders(incoming.headers, "response");
      if (method === "HEAD" && Number.isSafeInteger(size) && size >= 0)
        headers["content-length"] = String(size);
      return { status: incoming.statusCode, headers, body: payload };
    } finally {
      incoming.destroy();
    }
  }

  async function route(route, redirect, onFailure) {
    const request = route.request();
    const started = performance.now();
    const event = {
      origin: null,
      method: methods.has(request.method()) ? request.method() : "OTHER",
      status: null,
      ttfbMs: null,
      outcome: "FAILED",
    };
    const capture = record?.();
    let admitted = false;
    try {
      signal.throwIfAborted();
      const url = parseHttpUrl(request.url());
      admit();
      authorize(url, request.method());
      event.origin = url.origin;
      active++;
      admitted = true;
      const requestSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(requestTimeout),
      ]);
      const rawHeaders = await timed(request.allHeaders(), requestSignal);
      const headers = filteredHeaders(rawHeaders, "request");
      if (Number(rawHeaders["content-length"]) > maxUpload)
        throw new BrokerError("REQUEST_TOO_LARGE");
      const body = request.postDataBuffer() ?? undefined;
      if (
        body &&
        (body.length > maxUpload ||
          request.method() === "GET" ||
          request.method() === "HEAD")
      ) {
        throw new BrokerError("REQUEST_BODY_BLOCKED");
      }
      if (!(
        url.protocol === "https:" &&
        tlsTransport &&
        !localHost(host(url))
      )) {
        headers["accept-encoding"] = "identity";
      }
      if (body) {
        charge(body.length);
        headers["content-length"] = String(body.length);
      }
      const response = await requestUpstream(
        url,
        request.method(),
        headers,
        body,
        requestSignal,
        event,
        (target, redirectHeaders) => redirect(request, target, redirectHeaders),
      );
      requestSignal.throwIfAborted();
      event.durationMs = Math.round(performance.now() - started);
      await timed(route.fulfill(response), requestSignal);
      event.outcome = "FULFILLED";
    } catch (error) {
      event.outcome = error instanceof BrokerError ? error.message : "FAILED";
      try {
        onFailure?.(request, event.outcome);
      } finally {
        await route.abort("blockedbyclient").catch(() => {});
      }
    } finally {
      if (admitted) active--;
      capture?.({
        durationMs: Math.round(performance.now() - started),
        ...event,
      });
    }
  }

  function close() {
    httpAgent.destroy();
    httpsAgent.destroy();
    tlsTransport?.close();
  }

  return { authorize, route, close };
}
