import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { ToolContext } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";

export type FileScope = Pick<
  ToolContext,
  "connectedDirs" | "tempDir" | "additionalFileRoots"
>;

export function isAncestor(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

export function canonicalizePath(inputPath: string): string {
  const absolute = path.resolve(inputPath);
  let ancestor = absolute;
  while (true) {
    try {
      // The native realpath returns the on-disk spelling. On case- and normalization-insensitive
      // volumes (default macOS) File.txt, file.txt and NFC/NFD names then share one boundary and lock key.
      return path.join(
        realpathSync.native(ancestor),
        path.relative(ancestor, absolute),
      );
    } catch (error) {
      let entryExists = true;
      try {
        // An existing but unresolved entry may be a dangling symlink. Do not
        // let a later write follow it outside the allowed directory.
        lstatSync(ancestor);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT")
          throw statError;
        entryExists = false;
      }
      if (entryExists) throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
}

/**
 * Git metadata is executable configuration: a changed .git/config or hook runs on the host
 * the next time git does. Compare case-insensitively because default macOS volumes are.
 */
export function isGitMetadataPath(canonicalPath: string): boolean {
  return canonicalPath
    .split(path.sep)
    .some((segment) => segment.toLowerCase() === ".git");
}

/**
 * Resolve a path against one connected directory, then enforce all connected
 * directory and temporary-directory boundaries.
 */
export function resolveSafePath(
  scope: FileScope,
  inputPath: string,
): { absPath: string; canonicalPath: string; relPath: string } {
  if (scope.connectedDirs.length === 0)
    throw new Error("No directories are connected.");
  if (!path.isAbsolute(inputPath) && scope.connectedDirs.length > 1) {
    throw new Error(
      "Use an absolute path when multiple directories are connected.",
    );
  }
  const roots = [
    ...[...scope.connectedDirs, scope.tempDir].map(canonicalizePath),
    ...(scope.additionalFileRoots ?? []),
  ];
  const primaryRoot = canonicalizePath(scope.connectedDirs[0]);
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(primaryRoot, inputPath);

  // Check the target or its nearest existing ancestor to catch symlink escapes.
  const checkTarget = canonicalizePath(candidate);
  if (!roots.some((root) => isAncestor(root, checkTarget))) {
    throw new Error(
      `Path '${inputPath}' is outside connected directories and the temporary directory.`,
    );
  }

  const relPath =
    scope.connectedDirs.length === 1 && isAncestor(primaryRoot, candidate)
      ? path.relative(primaryRoot, candidate) || "."
      : candidate;
  return { absPath: candidate, canonicalPath: checkTarget, relPath };
}

/** Resolve each requested file for scope checks and file locks. */
export function resolveFileWriteTargets(
  scope: FileScope,
  args: Record<string, unknown>,
): Map<string, string> {
  const files = Array.isArray(args.files) ? args.files : [args];
  const targets = new Map<string, string>();
  for (const file of files) {
    const target: unknown = file?.path;
    if (typeof target !== "string" || target.trim() === "")
      throw new Error("'path' must be a non-empty string.");
    targets.set(target, resolveSafePath(scope, target).canonicalPath);
  }
  return targets;
}

function beforeSurrogatePair(text: string, offset: number): number {
  const previous = text.charCodeAt(offset - 1);
  const next = text.charCodeAt(offset);
  return previous >= 0xd800 &&
    previous <= 0xdbff &&
    next >= 0xdc00 &&
    next <= 0xdfff
    ? offset - 1
    : offset;
}

/**
 * Pi-style head + tail truncation: preserves both the beginning (command context)
 * and the end (compiler errors, stack traces, test summaries).
 */
export function headTailTruncate(
  text: string,
  maxChars: number,
  headRatio = toolDefaults.truncate.headRatio,
): { text: string; truncated: boolean; omittedRange?: [number, number] } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const budget = maxChars - toolDefaults.truncate.separatorAllowanceChars;
  if (budget <= 0) {
    const end = beforeSurrogatePair(text, Math.max(0, maxChars));
    return {
      text: text.slice(0, end),
      truncated: true,
      omittedRange: [end, text.length],
    };
  }
  const minHead = Math.min(
    toolDefaults.truncate.minHeadChars,
    Math.floor(budget * headRatio),
  );
  const minTail = Math.min(
    toolDefaults.truncate.minTailChars,
    budget - minHead,
  );
  const headLen = Math.max(
    minHead,
    Math.min(budget - minTail, Math.floor(budget * headRatio)),
  );
  const tailLen = Math.max(minTail, budget - headLen);
  const headEnd = beforeSurrogatePair(text, headLen);
  const tailOffset = text.length - tailLen;
  const tailStart =
    beforeSurrogatePair(text, tailOffset) === tailOffset
      ? tailOffset
      : tailOffset + 1;
  return {
    text: `${text.slice(0, headEnd)}\n\n... [truncated ${tailStart - headEnd} chars] ...\n\n${text.slice(tailStart)}`,
    truncated: true,
    omittedRange: [headEnd, tailStart],
  };
}

/** Simple null-byte heuristic in the first 4KB to avoid dumping binary files into context. */
export function isProbablyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, toolDefaults.binarySampleBytes);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** File content revision: first 96 bits of BLAKE2s-256, encoded as 16 base64url characters. */
export function createFileRevisionHash() {
  const hash = createHash("blake2s256");
  return {
    update(content: Buffer | string) {
      hash.update(content);
    },
    digest() {
      return hash
        .digest()
        .subarray(0, toolDefaults.fileRevision.bytes)
        .toString("base64url");
    },
  };
}

export function fileRevHash(content: Buffer | string): string {
  const hash = createFileRevisionHash();
  hash.update(content);
  return hash.digest();
}

export const fileRevision = fileRevHash;

export function rawFileHeader(
  path: string,
  startLine: number,
  endLine: number,
  totalLines: number,
  revision: string,
): string {
  return `[file: ${path} | lines ${startLine}-${endLine} of ${totalLines} | revision=${revision} | format=raw]`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
