import { resolvePermissions, type PermissionMode } from "@axiom/core";
import { networkAllowlistsEnabled, toolDefaults } from "@axiom/settings";

/** Canonical HTTP(S) URL used for both authorization and requests. */
export function parseWebUrl(input: string): URL {
  if (
    typeof input !== "string" ||
    input.length === 0 ||
    input.length > toolDefaults.webFetch.maxUrlChars ||
    input.trim() !== input
  ) {
    throw new Error(
      "INVALID_URL: expected a full HTTP(S) URL without surrounding whitespace.",
    );
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("INVALID_URL: expected a valid HTTP(S) URL.");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !url.hostname ||
    url.username ||
    url.password
  ) {
    throw new Error(
      "INVALID_URL: only HTTP(S) URLs without embedded credentials are supported.",
    );
  }
  url.hash = "";
  return url;
}

/** URLs in a current, user-authored CLI message grant access only for that turn. */
export function extractUserUrls(message: string): string[] {
  const urls = new Set<string>();
  // Prose often follows a URL without a space ("https://x.com/a\u4E2D\u6587\u8BF4\u660E"), so one candidate stops at
  // the first CJK character. Paths and hosts can also be CJK ("/wiki/\u4E2D\u6587\u7EF4\u57FA\u767E\u79D1", "\u4F8B\u3048.jp"), so a
  // second candidate runs to whitespace or CJK punctuation. Both are the user's own text.
  const conservative =
    /https?:\/\/(?:(?!\]\()[^\s<>"'`\u2000-\u206F\u3000-\u30FF\u3400-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF])+/gi;
  const greedy =
    /https?:\/\/(?:(?!\]\()[^\s<>"'`\u2000-\u206F\u3000-\u303F\uFF00-\uFFEF])+/gi;
  const candidates = [
    ...message.matchAll(conservative),
    ...message.matchAll(greedy),
  ].map((match) => match[0]);
  for (let candidate of candidates) {
    while (candidate.length > 0) {
      const last = candidate.at(-1);
      if (last && ".,;!?".includes(last)) {
        candidate = candidate.slice(0, -1);
      } else if (last === ")" || last === "]") {
        const open = last === ")" ? "(" : "[";
        const close = last;
        const opens = candidate.split(open).length - 1;
        const closes = candidate.split(close).length - 1;
        if (closes <= opens) break;
        candidate = candidate.slice(0, -1);
      } else {
        break;
      }
    }
    try {
      urls.add(parseWebUrl(candidate).href);
    } catch {
      // Keep malformed URLs out of the authorization set.
    }
  }
  return [...urls];
}

/**
 * Network permissions are separate from filesystem connections. The CLI
 * replaces the exact user-URL grant before each prompt and clears it after.
 */
export class WebAccess {
  readonly enforceNetworkAllowlists: boolean;
  private readonly allowedOrigins: ReadonlySet<string>;
  private userUrls = new Set<string>();

  constructor(
    origins: readonly string[] = [],
    enforceNetworkAllowlists = networkAllowlistsEnabled(),
  ) {
    this.enforceNetworkAllowlists = enforceNetworkAllowlists;
    this.allowedOrigins = new Set(
      origins.map((origin) => {
        const url = parseWebUrl(origin);
        if (url.pathname !== "/" || url.search || origin.includes("#")) {
          throw new Error(
            `Invalid allowed origin '${origin}': use only scheme, host, and optional port.`,
          );
        }
        return url.origin;
      }),
    );
  }

  forPermission(permission: PermissionMode): WebAccess {
    return resolvePermissions(permission).bypassNetworkAllowlists &&
      this.enforceNetworkAllowlists
      ? new WebAccess([], false)
      : this;
  }

  authorizeUserMessage(message: string): void {
    if (this.enforceNetworkAllowlists)
      this.userUrls = new Set(extractUserUrls(message));
  }

  addUserMessages(messages: readonly string[]): void {
    if (!this.enforceNetworkAllowlists) return;
    for (const message of messages)
      for (const url of extractUserUrls(message)) this.userUrls.add(url);
  }

  clearUserMessage(): void {
    this.userUrls.clear();
  }

  isAllowed(url: URL): boolean {
    return (
      !this.enforceNetworkAllowlists ||
      this.userUrls.has(url.href) ||
      this.allowedOrigins.has(url.origin)
    );
  }
}
