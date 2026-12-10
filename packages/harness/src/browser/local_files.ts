import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { toolDefaults } from "@axiom/settings";
import { resolveSafePath, type FileScope } from "../tools/files/fs_utils.ts";
import { readScopedFile } from "../tools/files/scoped_read.ts";

const contentTypes: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".mjs": "text/javascript; charset=utf-8",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export type BrowserFileReader = (
  url: URL,
  signal?: AbortSignal,
) => Promise<{ body: Buffer; contentType: string } | undefined>;

export function localFileReader({
  connectedDirs,
  tempDir,
}: FileScope): BrowserFileReader {
  const scope = { connectedDirs, tempDir };
  return async (url, signal) => {
    try {
      const filePath = fileURLToPath(url);
      const result = await readScopedFile(
        scope,
        resolveSafePath(scope, filePath),
        toolDefaults.webFetch.maxResponseBytes,
        signal,
      );
      if (result.kind === "file") {
        return {
          body: result.buffer,
          contentType:
            contentTypes[extname(filePath).toLowerCase()] ??
            "application/octet-stream",
        };
      }
    } catch {
      signal?.throwIfAborted();
    }
  };
}
