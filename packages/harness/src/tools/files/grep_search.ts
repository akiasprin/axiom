import { isUtf8 } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { parentPort } from "node:worker_threads";
import { toolDefaults } from "@axiom/settings";
import type { ToolResult } from "@axiom/core";
import {
  isProbablyBinary,
  resolveSafePath,
  type FileScope,
} from "./fs_utils.ts";
import type { GrepArgs } from "./grep.ts";
import { readScopedFile } from "./scoped_read.ts";

const ignoredDirs = new Set<string>(toolDefaults.grep.ignoredDirs);
type SafePath = ReturnType<typeof resolveSafePath>;

let cachedHasRg: boolean | undefined;
function hasRipgrep(): boolean {
  if (cachedHasRg !== undefined) return cachedHasRg;
  try {
    const res = spawnSync("rg", ["--version"], {
      stdio: "ignore",
      timeout: 1500,
    });
    cachedHasRg = res.status === 0;
  } catch {
    cachedHasRg = false;
  }
  return cachedHasRg;
}

function compileGlob(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, "/").trim();
  let regex = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

function matchesGlob(
  relPath: string,
  matcher: RegExp,
  matchBasename: boolean,
): boolean {
  const posix = relPath.replace(/\\/g, "/");
  if (matcher.test(posix)) return true;
  if (matchBasename) return matcher.test(path.posix.basename(posix));
  return false;
}

function clipLine(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  let keep = maxChars;
  if (/[\uD800-\uDBFF]/.test(line[keep - 1] ?? "")) keep--;
  return `${line.slice(0, keep)} … [truncated ${line.length - keep} chars]`;
}

function grepFileHeader(relPath: string, lossy: boolean): string {
  const warning = lossy
    ? " [non-UTF-8 file, preview may contain replacement characters]"
    : "";
  return `[file: ${relPath}]${warning}`;
}

function formatGrepResult(
  args: GrepArgs,
  roots: SafePath[],
  explicitPaths: string[],
  globText: string | undefined,
  sections: string[],
  matchedFilesMeta: Array<{ path: string; matches: number }>,
  totalMatches: number,
  filesMatched: number,
  filesScanned: number,
  truncated: boolean,
  truncationReason: string,
  skippedNonUtf8Paths = false,
): ToolResult {
  if (skippedNonUtf8Paths) {
    truncated = true;
    truncationReason = [
      truncationReason,
      "skipped non-UTF-8 paths that cannot be resolved safely",
    ]
      .filter(Boolean)
      .join(", ");
  }
  const scopeLabel =
    roots.length === 1
      ? roots[0]!.relPath
      : explicitPaths.length
        ? `${roots.length} paths`
        : `${roots.length} connected dirs`;
  const summary =
    totalMatches === 0
      ? `0 matches (${filesScanned} files scanned${truncated ? ", search incomplete" : ""})`
      : `${totalMatches}${truncated ? "+" : ""} matches in ${filesMatched} file${filesMatched === 1 ? "" : "s"}`;
  const header = `[grep: ${JSON.stringify(args.patterns)} in ${scopeLabel}${globText ? ` | glob=${globText}` : ""} | ${summary}]`;
  const footer = truncated ? `\n... (${truncationReason})` : "";
  return {
    content: `${header}${sections.length > 0 ? `\n${sections.join("\n\n")}` : ""}${footer}`,
    truncated,
    meta: {
      patterns: args.patterns,
      matches: totalMatches,
      filesMatched,
      filesScanned,
      files: matchedFilesMeta,
    },
  };
}

interface RgLineEvent {
  type: "match" | "context";
  data: {
    path?: { text?: string; bytes?: string };
    lines?: { text?: string; bytes?: string };
    line_number?: number;
  };
}

// Some ripgrep versions count only files with matches in JSON summary stats.
// Count NUL-delimited paths first so the scan cap also covers empty files and misses.
function countRipgrepFiles(
  args: string[],
  paths: string[],
): Promise<number | "fallback"> {
  return new Promise((resolve) => {
    const child = spawn("rg", ["--files", "--null", ...args, "--", ...paths], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let count = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      if (count > toolDefaults.grep.maxFilesScanned) return;
      for (let i = chunk.indexOf(0); i !== -1; i = chunk.indexOf(0, i + 1)) {
        if (++count > toolDefaults.grep.maxFilesScanned) {
          child.kill("SIGTERM");
          break;
        }
      }
    });
    child.on("error", () => resolve("fallback"));
    child.on("close", (code) =>
      resolve(code === 0 || code === 1 ? count : "fallback"),
    );
  });
}

async function searchWithRipgrep(
  args: GrepArgs,
  scope: FileScope,
  roots: SafePath[],
  explicitPaths: string[],
  globText: string | undefined,
  contextLines: number,
  maxResults: number,
  useRegex: boolean,
  caseInsensitive: boolean,
  includeHidden: boolean,
): Promise<ToolResult | "fallback"> {
  // Ripgrep -g matches relative to cwd, not per-root, and does not filter
  // explicit file arguments; fall back to the JS walker for path-scoped globs.
  if (globText && (globText.includes("/") || explicitPaths.length > 0)) {
    return "fallback";
  }

  // Ripgrep --max-filesize only applies during directory traversal, not to
  // explicitly passed file paths; filter oversized explicit files up front.
  const rgPaths: string[] = [];
  let hasDirectory = false;
  let skippedExplicitFiles = 0;
  for (const root of roots) {
    let st;
    try {
      st = await lstat(root.canonicalPath);
    } catch {
      return "fallback";
    }
    if (st.isFile()) {
      if (st.size > toolDefaults.grep.maxFileBytes) {
        skippedExplicitFiles++;
        continue;
      }
      rgPaths.push(root.canonicalPath);
    } else if (st.isDirectory()) {
      hasDirectory = true;
      rgPaths.push(root.canonicalPath);
    } else {
      return "fallback";
    }
  }
  if (rgPaths.length === 0) {
    return formatGrepResult(
      args,
      roots,
      explicitPaths,
      globText,
      [],
      [],
      0,
      0,
      skippedExplicitFiles,
      false,
      "",
    );
  }

  const rgArgs = [
    "--no-ignore",
    "--no-follow",
    "--max-filesize",
    String(toolDefaults.grep.maxFileBytes),
  ];
  if (includeHidden) rgArgs.push("--hidden");
  for (const dir of ignoredDirs) {
    rgArgs.push("-g", `!**/${dir}/**`);
  }
  if (globText) rgArgs.push("-g", globText);
  const fileCount = hasDirectory
    ? await countRipgrepFiles(rgArgs, rgPaths)
    : rgPaths.length;
  // Only the ordered JS walker can stop at a deterministic file boundary.
  if (
    fileCount === "fallback" ||
    fileCount + skippedExplicitFiles > toolDefaults.grep.maxFilesScanned
  )
    return "fallback";

  rgArgs.push("--json", "--no-heading", "--color=never");
  if (!useRegex) rgArgs.push("-F");
  if (caseInsensitive) rgArgs.push("-i");
  if (contextLines > 0) rgArgs.push("-C", String(contextLines));
  for (const pattern of args.patterns) {
    rgArgs.push("-e", pattern);
  }
  rgArgs.push("--");
  for (const p of rgPaths) rgArgs.push(p);

  const budget = toolDefaults.grep.maxOutputChars - 360;
  const sections: string[] = [];
  const matchedFilesMeta: Array<{ path: string; matches: number }> = [];
  let usedChars = 0;
  let totalMatches = 0;
  let filesMatched = 0;
  let truncated = false;
  let truncationReason = "";
  let skippedNonUtf8Paths = false;

  const fileGroups = new Map<
    string,
    {
      relPath: string;
      lossy: boolean;
      lines: Array<{ num: number; text: string; isMatch: boolean }>;
      matches: number;
    }
  >();
  const verifiedPaths = new Map<string, SafePath | null>();

  const verifyPath = (rawPath: string): SafePath | null => {
    const cached = verifiedPaths.get(rawPath);
    if (cached !== undefined) return cached;
    try {
      const safe = resolveSafePath(scope, rawPath);
      verifiedPaths.set(rawPath, safe);
      return safe;
    } catch {
      verifiedPaths.set(rawPath, null);
      return null;
    }
  };

  return await new Promise<ToolResult | "fallback">((resolve) => {
    let settled = false;
    let remainder = "";
    const finish = (value: ToolResult | "fallback") => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const child = spawn("rg", rgArgs, {
      stdio: ["ignore", "pipe", "ignore"],
    });

    child.on("error", () => finish("fallback"));

    const processLine = (line: string) => {
      if (!line || truncated) return;
      let event: RgLineEvent;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type !== "match" && event.type !== "context") return;
      // ripgrep uses base64 for invalid UTF-8. A lossy path could name a different file.
      if (event.data?.path?.bytes !== undefined) {
        skippedNonUtf8Paths = true;
        return;
      }
      const rawPath = event.data?.path?.text;
      const lineNum = event.data?.line_number;
      if (!rawPath || typeof lineNum !== "number") return;
      const safe = verifyPath(rawPath);
      if (!safe) return;

      const lines = event.data?.lines;
      const rawText =
        lines?.bytes !== undefined
          ? Buffer.from(lines.bytes, "base64").toString("utf8")
          : lines?.text;
      if (typeof rawText !== "string") return;
      const text = rawText.replace(/\r?\n$/, "");
      let group = fileGroups.get(safe.canonicalPath);
      if (!group) {
        group = { relPath: safe.relPath, lossy: false, lines: [], matches: 0 };
        fileGroups.set(safe.canonicalPath, group);
      }
      if (lines?.bytes !== undefined) group.lossy = true;
      const isMatch = event.type === "match";
      if (isMatch) {
        if (totalMatches >= maxResults) {
          truncated = true;
          truncationReason = `capped at ${maxResults} matches; narrow path, add a glob, or increase max_results`;
          child.kill("SIGTERM");
          return;
        }
        group.matches++;
        totalMatches++;
      }
      group.lines.push({ num: lineNum, text, isMatch });
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const combined = remainder + chunk;
      const lines = combined.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
        if (truncated) break;
      }
    });

    child.on("close", (code) => {
      if (remainder && !truncated) processLine(remainder);
      // Exit code 2 means invalid regex or unsupported feature (e.g. JS lookarounds).
      if (!truncated && code === 2) {
        finish("fallback");
        return;
      }
      const filesScanned = truncated
        ? fileGroups.size
        : fileCount + skippedExplicitFiles;
      for (const group of fileGroups.values()) {
        if (group.matches === 0) continue;
        group.lines.sort((a, b) => a.num - b.num);
        const rendered: string[] = [grepFileHeader(group.relPath, group.lossy)];
        let prevNum: number | undefined;
        for (const entry of group.lines) {
          if (prevNum !== undefined && entry.num > prevNum + 1)
            rendered.push("--");
          const sep = entry.isMatch ? ":" : "-";
          rendered.push(
            `${entry.num}${sep} ${clipLine(entry.text, toolDefaults.grep.maxLineChars)}`,
          );
          prevNum = entry.num;
        }
        const section = rendered.join("\n");
        if (usedChars + section.length + 2 > budget) {
          if (sections.length === 0) {
            sections.push(section.slice(0, Math.max(0, budget - 40)) + "\n…");
            usedChars = budget;
            filesMatched++;
            matchedFilesMeta.push({
              path: group.relPath,
              matches: group.matches,
            });
          }
          truncated = true;
          truncationReason = "output limit reached; narrow path or add a glob";
          break;
        }
        sections.push(section);
        usedChars += section.length + 2;
        filesMatched++;
        matchedFilesMeta.push({ path: group.relPath, matches: group.matches });
      }
      finish(
        formatGrepResult(
          args,
          roots,
          explicitPaths,
          globText,
          sections,
          matchedFilesMeta,
          totalMatches,
          filesMatched,
          filesScanned,
          truncated,
          truncationReason,
          skippedNonUtf8Paths,
        ),
      );
    });
  });
}

async function searchGrep(
  args: GrepArgs,
  scope: FileScope,
): Promise<ToolResult> {
  const useRegex = Boolean(args.regex ?? toolDefaults.grep.regex);
  const caseInsensitive = Boolean(
    args.case_insensitive ?? toolDefaults.grep.caseInsensitive,
  );
  const includeHidden = Boolean(
    args.include_hidden ?? toolDefaults.grep.includeHidden,
  );
  const contextLines = Math.min(
    toolDefaults.grep.maxContextLines,
    Math.max(
      0,
      Math.floor(args.context_lines ?? toolDefaults.grep.contextLines),
    ),
  );
  const maxResults = Math.min(
    toolDefaults.grep.maxResultsLimit,
    Math.max(1, Math.floor(args.max_results ?? toolDefaults.grep.maxResults)),
  );

  const globText = args.glob?.trim().replace(/\\/g, "/") || undefined;
  const explicitPaths = args.paths?.map((entry) => entry.trim()) ?? [];
  const inputs = explicitPaths.length
    ? explicitPaths
    : scope.connectedDirs.length === 1
      ? [toolDefaults.grep.path]
      : scope.connectedDirs;
  const roots = inputs.map((input) => resolveSafePath(scope, input));

  // Fast path: delegate to native ripgrep when available on PATH.
  if (hasRipgrep()) {
    const rgResult = await searchWithRipgrep(
      args,
      scope,
      roots,
      explicitPaths,
      globText,
      contextLines,
      maxResults,
      useRegex,
      caseInsensitive,
      includeHidden,
    );
    if (rgResult !== "fallback") return rgResult;
  }

  let matcher: (text: string) => boolean;
  if (useRegex) {
    const expressions: RegExp[] = [];
    const flags = caseInsensitive ? "i" : "";
    for (const pattern of args.patterns) {
      try {
        expressions.push(new RegExp(pattern, flags));
      } catch (error) {
        return {
          content: `ERROR: Invalid regex '${pattern}': ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
    }
    matcher = (text) => expressions.some((expression) => expression.test(text));
  } else {
    const needles = caseInsensitive
      ? args.patterns.map((pattern) => pattern.toLowerCase())
      : args.patterns;
    matcher = (text) => {
      const haystack = caseInsensitive ? text.toLowerCase() : text;
      return needles.some((needle) => haystack.includes(needle));
    };
  }

  const globMatcher = globText ? compileGlob(globText) : undefined;
  const globMatchBasename = globText ? !globText.includes("/") : false;

  const seenFiles = explicitPaths.length > 1 ? new Set<string>() : undefined;
  const connectedRoots =
    globMatcher && explicitPaths.length
      ? scope.connectedDirs.flatMap((dir) => [
          path.resolve(dir),
          resolveSafePath(scope, dir).canonicalPath,
        ])
      : [];

  function matchesFile(file: string, searchRoot: string): boolean {
    if (!globMatcher) return true;
    if (
      matchesGlob(
        path.relative(searchRoot, file),
        globMatcher,
        globMatchBasename,
      )
    )
      return true;
    return connectedRoots.some((root) => {
      const relative = path.relative(root, file);
      return (
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative) &&
        matchesGlob(relative, globMatcher, globMatchBasename)
      );
    });
  }

  const budget = toolDefaults.grep.maxOutputChars - 360;
  const sections: string[] = [];
  let usedChars = 0;
  let totalMatches = 0;
  let filesMatched = 0;
  let filesScanned = 0;
  let truncated = false;
  let truncationReason = "";
  let skippedNonUtf8Paths = false;

  const matchedFilesMeta: Array<{
    path: string;
    matches: number;
  }> = [];

  async function searchFile(
    target: SafePath,
    searchRoot: string,
  ): Promise<void> {
    if (!matchesFile(target.absPath, searchRoot)) return;
    if (seenFiles?.has(target.canonicalPath)) return;
    if (filesScanned >= toolDefaults.grep.maxFilesScanned) {
      truncated = true;
      truncationReason = `capped at ${toolDefaults.grep.maxFilesScanned} scanned files; narrow path or add a glob`;
      return;
    }
    seenFiles?.add(target.canonicalPath);
    filesScanned++;

    let buf: Buffer;
    try {
      const file = await readScopedFile(
        scope,
        target,
        toolDefaults.grep.maxFileBytes,
      );
      if (file.kind !== "file" || file.buffer.length === 0) return;
      buf = file.buffer;
    } catch {
      return;
    }
    if (isProbablyBinary(buf)) return;
    const { relPath } = target;

    const text = buf.toString("utf8");
    if (!useRegex && !matcher(text)) return;

    const lines = text.split(/\r?\n/);
    const matchIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (matcher(lines[i]!)) {
        matchIndices.push(i);
        if (totalMatches + matchIndices.length >= maxResults) {
          truncated = true;
          truncationReason = `capped at ${maxResults} matches; narrow path, add a glob, or increase max_results`;
          break;
        }
      }
    }
    if (matchIndices.length === 0) return;

    const matchSet = new Set(matchIndices);
    const lineIndexesToShow = new Set<number>();
    for (const idx of matchIndices) {
      const start = Math.max(0, idx - contextLines);
      const end = Math.min(lines.length - 1, idx + contextLines);
      for (let j = start; j <= end; j++) lineIndexesToShow.add(j);
    }
    const sortedIndexes = [...lineIndexesToShow].sort((a, b) => a - b);

    const rendered: string[] = [grepFileHeader(relPath, !isUtf8(buf))];
    let prevIdx: number | undefined;
    for (const idx of sortedIndexes) {
      if (prevIdx !== undefined && idx > prevIdx + 1) rendered.push("--");
      const sep = matchSet.has(idx) ? ":" : "-";
      rendered.push(
        `${idx + 1}${sep} ${clipLine(lines[idx]!, toolDefaults.grep.maxLineChars)}`,
      );
      prevIdx = idx;
    }

    const section = rendered.join("\n");
    if (usedChars + section.length + 2 > budget) {
      if (sections.length === 0) {
        sections.push(section.slice(0, Math.max(0, budget - 40)) + "\n…");
        usedChars = budget;
        totalMatches += matchIndices.length;
        filesMatched++;
        matchedFilesMeta.push({
          path: relPath,
          matches: matchIndices.length,
        });
      }
      truncated = true;
      truncationReason = "output limit reached; narrow path or add a glob";
      return;
    }

    sections.push(section);
    usedChars += section.length + 2;
    totalMatches += matchIndices.length;
    filesMatched++;
    matchedFilesMeta.push({
      path: relPath,
      matches: matchIndices.length,
    });
  }

  async function walkDir(dir: SafePath, searchRoot: string): Promise<void> {
    let entries: Dirent<Buffer>[];
    try {
      if (
        resolveSafePath(scope, dir.absPath).canonicalPath !== dir.canonicalPath
      )
        return;
      const before = await lstat(dir.canonicalPath, { bigint: true });
      if (!before.isDirectory()) return;
      entries = await readdir(dir.canonicalPath, {
        withFileTypes: true,
        encoding: "buffer",
      });
      const after = await lstat(dir.canonicalPath, { bigint: true });
      if (
        !after.isDirectory() ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        resolveSafePath(scope, dir.absPath).canonicalPath !== dir.canonicalPath
      )
        return;
    } catch {
      return;
    }

    const filtered: Array<{ name: string; directory: boolean }> = [];
    for (const entry of entries) {
      const directory = entry.isDirectory();
      if (!directory && !entry.isFile()) continue;
      const name = entry.name.toString("utf8");
      if (!includeHidden && name.startsWith(".")) continue;
      if (!isUtf8(entry.name)) {
        skippedNonUtf8Paths = true;
        continue;
      }
      if (directory && ignoredDirs.has(name)) continue;
      filtered.push({ name, directory });
    }

    filtered.sort((a, b) => {
      const aDir = a.directory ? 1 : 0;
      const bDir = b.directory ? 1 : 0;
      if (aDir !== bDir) return aDir - bDir;
      return a.name.localeCompare(b.name);
    });

    for (const entry of filtered) {
      if (truncated) return;
      let target: SafePath;
      try {
        target = resolveSafePath(scope, path.join(dir.absPath, entry.name));
      } catch {
        continue;
      }
      if (target.canonicalPath !== path.join(dir.canonicalPath, entry.name))
        continue;
      if (entry.directory) {
        await walkDir(target, searchRoot);
      } else {
        await searchFile(target, searchRoot);
      }
    }
  }

  for (const root of roots) {
    if (truncated) break;
    const rootStat = await lstat(root.canonicalPath);
    if (rootStat.isFile()) {
      await searchFile(root, path.dirname(root.absPath));
    } else if (rootStat.isDirectory()) {
      await walkDir(root, root.absPath);
    } else {
      return {
        content: `ERROR: '${root.relPath}' is neither a regular file nor a directory.`,
        isError: true,
      };
    }
  }

  return formatGrepResult(
    args,
    roots,
    explicitPaths,
    globText,
    sections,
    matchedFilesMeta,
    totalMatches,
    filesMatched,
    filesScanned,
    truncated,
    truncationReason,
    skippedNonUtf8Paths,
  );
}

interface WorkerRequest {
  id: number;
  args: GrepArgs;
  scope: FileScope;
}

parentPort!.on("message", async (request: WorkerRequest) => {
  try {
    const result = await searchGrep(request.args, request.scope);
    parentPort!.postMessage({ id: request.id, result });
  } catch (error) {
    parentPort!.postMessage({
      id: request.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
