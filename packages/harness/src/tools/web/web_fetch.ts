import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { load } from "cheerio";
import { convert } from "html-to-text";
import type { AgentTool, ToolContext, ToolResult } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import { toolPrompts } from "../../prompts/tools.ts";
import { resolveSafePath } from "../files/fs_utils.ts";
import { parseWebUrl, WebAccess } from "./web_access.ts";

export interface WebFetchArgs {
  url: string;
}

function readableHtml(html: string): { title: string; text: string } {
  const $ = load(html);
  const title =
    $("title").first().text().replace(/\s+/g, " ").trim() ||
    $("h1").first().text().replace(/\s+/g, " ").trim();
  $(
    "script, style, noscript, template, svg, iframe, form, nav, footer, aside, [aria-hidden='true']",
  ).remove();
  const root = $("main").first().length
    ? $("main").first()
    : $("article").first().length
      ? $("article").first()
      : $("[role='main']").first().length
        ? $("[role='main']").first()
        : $("body").first();
  if (root.is("body")) root.children("header").remove();
  const text = convert(root.html() ?? "", {
    wordwrap: false,
    selectors: [
      { selector: "img", format: "skip" },
      { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
    ],
  })
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

function charsetFrom(headers: Headers, bytes: Uint8Array): string {
  const declared = /charset\s*=\s*["']?([^;\s"']+)/i.exec(
    headers.get("content-type") ?? "",
  )?.[1];
  if (declared) return declared;
  const head = Buffer.from(bytes.subarray(0, 4096)).toString("latin1");
  return (
    /<meta[^>]+charset\s*=\s*["']?([a-z0-9_-]+)/i.exec(head)?.[1] ?? "utf-8"
  );
}

async function readBounded(response: Response): Promise<Uint8Array> {
  const maxBytes = toolDefaults.webFetch.maxResponseBytes;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new Error(
      `RESPONSE_TOO_LARGE: content-length exceeds ${maxBytes} bytes.`,
    );
  }
  if (!response.body)
    throw new Error("EMPTY_RESPONSE: server returned no response body.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(`RESPONSE_TOO_LARGE: page exceeds ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function fetchPage(
  initialUrl: URL,
  access: WebAccess,
  signal: AbortSignal,
): Promise<{ response: Response; finalUrl: URL }> {
  let current = initialUrl;
  for (
    let redirects = 0;
    redirects <= toolDefaults.webFetch.maxRedirects;
    redirects++
  ) {
    let response: Response;
    try {
      response = await fetch(current, {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        headers: {
          Accept:
            "text/html, application/xhtml+xml, text/markdown;q=0.9, application/json;q=0.9, text/plain;q=0.8",
          "User-Agent": "Axiom web_fetch/0.1",
        },
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw new Error(
          signal.reason?.name === "TimeoutError"
            ? `FETCH_TIMEOUT: request exceeded ${toolDefaults.webFetch.timeoutMs} ms.`
            : "FETCH_ABORTED: request was cancelled.",
        );
      }
      throw new Error(`FETCH_FAILED: ${(error as Error).message}`);
    }
    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.has("location")
    ) {
      await response.body?.cancel();
      if (redirects === toolDefaults.webFetch.maxRedirects) {
        throw new Error(
          `TOO_MANY_REDIRECTS: limit is ${toolDefaults.webFetch.maxRedirects}.`,
        );
      }
      const next = parseWebUrl(
        new URL(response.headers.get("location")!, current).href,
      );
      if (next.origin !== initialUrl.origin && !access.isAllowed(next)) {
        throw new Error(`REDIRECT_NOT_AUTHORIZED: ${next.href}`);
      }
      current = next;
      continue;
    }
    return { response, finalUrl: current };
  }
  throw new Error("TOO_MANY_REDIRECTS");
}

async function fetchReadableText(
  url: URL,
  access: WebAccess,
  ctx: ToolContext,
): Promise<ToolResult> {
  const timeout = AbortSignal.timeout(toolDefaults.webFetch.timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const { response, finalUrl } = await fetchPage(url, access, signal);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `HTTP_ERROR: ${response.status} ${response.statusText} from ${finalUrl.href}`,
    );
  }
  const contentType =
    response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ??
    "";
  if (
    contentType &&
    ![
      "text/html",
      "application/xhtml+xml",
      "text/plain",
      "text/markdown",
      "application/json",
    ].includes(contentType)
  ) {
    await response.body?.cancel();
    throw new Error(
      `UNSUPPORTED_CONTENT_TYPE: '${contentType}'. HTML, Markdown, JSON, and plain text are supported.`,
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBounded(response);
  } catch (error) {
    if (signal.aborted) {
      throw new Error(
        signal.reason?.name === "TimeoutError"
          ? `FETCH_TIMEOUT: request exceeded ${toolDefaults.webFetch.timeoutMs} ms.`
          : "FETCH_ABORTED: request was cancelled.",
      );
    }
    throw error;
  }
  if (bytes.subarray(0, Math.min(bytes.length, 4096)).includes(0)) {
    throw new Error("BINARY_RESPONSE: page is not readable text.");
  }
  let decoded: string;
  try {
    decoded = new TextDecoder(charsetFrom(response.headers, bytes)).decode(
      bytes,
    );
  } catch {
    decoded = new TextDecoder("utf-8").decode(bytes);
  }
  const html =
    contentType === "text/html" ||
    contentType === "application/xhtml+xml" ||
    (!contentType && /^\s*</.test(decoded));
  const { title, text } = html
    ? readableHtml(decoded)
    : { title: "", text: decoded.trim() };
  if (!text) {
    throw new Error(
      "NO_READABLE_TEXT: page has no readable body; it may require JavaScript rendering.",
    );
  }

  const header = `[web page | ${finalUrl.href} | ${response.status}${title ? ` | ${title}` : ""}]`;
  const meta: Record<string, unknown> = {
    url: finalUrl.href,
    title,
    status: response.status,
    bytes: bytes.length,
    textChars: text.length,
  };
  if (text.length <= toolDefaults.webFetch.inlineChars) {
    return { content: `${header}\n${text}`, meta };
  }
  const textPath = path.join(ctx.tempDir, `web-${randomUUID()}.txt`);
  resolveSafePath(ctx, textPath);
  await writeFile(textPath, text, { encoding: "utf8", flag: "wx" });
  meta.textPath = textPath;
  return {
    content: `${header}\n${text.slice(0, toolDefaults.webFetch.inlineChars)}\n\n... (${text.length - toolDefaults.webFetch.inlineChars} more characters; use read on ${textPath} for the full extracted page)`,
    truncated: true,
    meta,
  };
}

export function createWebFetchTool(access: WebAccess): AgentTool<WebFetchArgs> {
  return {
    name: "web_fetch",
    parallelSafe: true,
    description: toolPrompts.webFetch.description,
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: access.enforceNetworkAllowlists
            ? toolPrompts.webFetch.restrictedUrl
            : toolPrompts.webFetch.url,
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
    maxOutputChars: toolDefaults.webFetch.maxOutputChars,
    async execute(args, ctx) {
      let url: URL;
      try {
        url = parseWebUrl(args.url);
      } catch (error) {
        return { content: (error as Error).message, isError: true };
      }
      if (!access.isAllowed(url)) {
        return {
          content: `URL_NOT_AUTHORIZED: ${url.href} was not supplied by the user in this turn or covered by an allowed origin.`,
          isError: true,
        };
      }
      try {
        return await fetchReadableText(url, access, ctx);
      } catch (error) {
        return { content: (error as Error).message, isError: true };
      }
    },
  };
}
