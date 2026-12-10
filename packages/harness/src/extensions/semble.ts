import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentTool, ToolContext } from "@axiom/core";
import { sembleDefaults } from "@axiom/settings";
import { sembleInstructions } from "../prompts/extensions.ts";
import { toolPrompts } from "../prompts/tools.ts";
import type { HarnessExtension } from "./host.ts";

const runFile = promisify(execFile);
const { maxTopK, maxSnippetLines, snippetLines } = sembleDefaults;
type SearchArgs = {
  query: string;
  content?: "code" | "docs" | "config" | "all";
  top_k?: number;
  max_snippet_lines?: number;
};
type RelatedArgs = {
  path: string;
  line: number;
  repo?: string;
  top_k?: number;
  max_snippet_lines?: number;
};

function repoRoots(ctx: ToolContext, requested?: string): string[] {
  if (ctx.connectedDirs.length === 0)
    throw new Error("No directories are connected.");
  if (!requested) return [...ctx.connectedDirs];
  const absolute = realpathSync(path.resolve(requested));
  if (!ctx.connectedDirs.some((root) => realpathSync(root) === absolute)) {
    throw new Error("repo must be the absolute path of a connected directory.");
  }
  return [absolute];
}

function bounded(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  return Math.min(max, Math.max(0, value ?? fallback));
}

function formatResults(raw: string): string {
  const data: unknown = JSON.parse(raw);
  const entries = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? ((data as Record<string, unknown>).results ??
        (data as Record<string, unknown>).chunks ??
        (data as Record<string, unknown>).matches)
      : undefined;
  if (!Array.isArray(entries)) {
    throw new Error(
      "unrecognized JSON response (expected a result array or an object with results, chunks, or matches).",
    );
  }
  if (entries.length === 0) return "No matches.";
  const blocks: string[] = [];
  let chars = 0;
  let invalidEntries = 0;
  for (const [i, entry] of entries.entries()) {
    if (!entry || typeof entry !== "object") {
      invalidEntries++;
      continue;
    }
    const item = entry as Record<string, any>;
    const chunk =
      item.chunk && typeof item.chunk === "object" ? item.chunk : item;
    const location = `${chunk.file_path ?? chunk.path ?? "?"}:${chunk.start_line ?? "?"}-${chunk.end_line ?? "?"}`;
    const block = `[${i + 1}] ${location}\n${chunk.content ?? chunk.snippet ?? ""}`;
    if (chars + block.length > sembleDefaults.maxResultChars) {
      blocks.push("... (results truncated; narrow the query or reduce top_k)");
      break;
    }
    blocks.push(block);
    chars += block.length;
  }
  if (blocks.length === 0 && invalidEntries > 0) {
    throw new Error(
      "unrecognized JSON response (entries were not result objects).",
    );
  }
  return blocks.join("\n\n") || "No matches.";
}

// Semble needs locale, home/cache and network settings for model downloads; never API keys or tokens.
const inheritedEnv =
  /^(?:PATH|HOME|USER|LOGNAME|SHELL|TERM|TMPDIR|TZ|LANG|LC_\w+|XDG_\w+|HF_HOME|HF_HUB_\w+|HF_ENDPOINT|SEMBLE_\w+|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|(?:HTTPS?|NO|ALL)_PROXY|(?:https?|no|all)_proxy)$/;

export function sembleEnv(tempDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => inheritedEnv.test(key)),
  );
  if (tempDir) {
    env.SEMBLE_CACHE_LOCATION = path.join(tempDir, "semble");
    env.SEMBLE_GRAMMARS_CACHE_DIR = path.join(tempDir, "semble-grammars");
  }
  return env;
}

function options(topK: number, snippetLines: number): string[] {
  return [
    "--top-k",
    String(topK),
    "--max-snippet-lines",
    String(snippetLines),
    "--format",
    "json",
  ];
}

async function execute(
  binary: string,
  args: string[],
  ctx: ToolContext,
): Promise<{ content: string; isError?: boolean }> {
  try {
    const { stdout } = await runFile(binary, args, {
      signal: ctx.signal,
      timeout: sembleDefaults.timeoutMs,
      maxBuffer: sembleDefaults.maxBufferBytes,
      env: sembleEnv(ctx.tempDir),
    });
    return { content: formatResults(stdout) };
  } catch (error) {
    return {
      content: `Semble failed: ${error instanceof Error ? error.message.slice(0, sembleDefaults.errorChars) : String(error)}`,
      isError: true,
    };
  }
}

export function createSembleExtension(
  binary: string = sembleDefaults.binary,
): HarnessExtension {
  const tools: AgentTool<any>[] = [
    {
      name: "semble_search",
      description: toolPrompts.semble.search,
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: toolPrompts.semble.query,
          },
          content: {
            type: "string",
            enum: ["code", "docs", "config", "all"],
            description: toolPrompts.semble.content,
          },
          top_k: { type: "integer", minimum: 1, maximum: maxTopK },
          max_snippet_lines: {
            type: "integer",
            minimum: 0,
            maximum: maxSnippetLines,
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      parallelSafe: true,
      execute: async (args: SearchArgs, ctx) => {
        const roots = repoRoots(ctx);
        // Options first, then "--": a query such as "-> Result" must never be parsed as an option.
        return execute(
          binary,
          [
            "search",
            "--content",
            args.content ?? "code",
            ...options(
              bounded(args.top_k, sembleDefaults.searchTopK, maxTopK),
              bounded(args.max_snippet_lines, snippetLines, maxSnippetLines),
            ),
            "--",
            args.query,
            ...roots,
          ],
          ctx,
        );
      },
    },
    {
      name: "semble_find_related",
      description: toolPrompts.semble.findRelated,
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: toolPrompts.semble.path,
          },
          line: { type: "integer", minimum: 1 },
          repo: {
            type: "string",
            description: toolPrompts.semble.repo,
          },
          top_k: { type: "integer", minimum: 1, maximum: maxTopK },
          max_snippet_lines: {
            type: "integer",
            minimum: 0,
            maximum: maxSnippetLines,
          },
        },
        required: ["path", "line"],
        additionalProperties: false,
      },
      parallelSafe: true,
      execute: async (args: RelatedArgs, ctx) => {
        const roots = repoRoots(ctx, args.repo);
        if (
          path.isAbsolute(args.path) ||
          args.path.split(/[\\/]/).includes("..")
        ) {
          throw new Error(
            "path must be a relative file within a connected directory.",
          );
        }
        if (
          !roots.some((root) => {
            try {
              const relative = args.path.startsWith(`${path.basename(root)}/`)
                ? args.path.slice(path.basename(root).length + 1)
                : args.path;
              const candidate = realpathSync(path.join(root, relative));
              return (
                candidate.startsWith(`${root}${path.sep}`) &&
                statSync(candidate).isFile()
              );
            } catch {
              return false;
            }
          })
        )
          throw new Error(
            "path must name a file inside a connected directory.",
          );
        return execute(
          binary,
          [
            "find-related",
            ...options(
              bounded(args.top_k, sembleDefaults.relatedTopK, maxTopK),
              bounded(args.max_snippet_lines, snippetLines, maxSnippetLines),
            ),
            "--",
            args.path,
            String(args.line),
            ...roots,
          ],
          ctx,
        );
      },
    },
  ];
  return {
    id: "semble",
    description: "Semantic and symbol code search",
    defaultEnabled: true,
    instructions: sembleInstructions,
    tools: () => tools,
    check: async () => {
      const { timeoutMs, maxBufferBytes, errorChars } =
        sembleDefaults.versionCheck;
      try {
        await runFile(binary, ["--version"], {
          timeout: timeoutMs,
          maxBuffer: maxBufferBytes,
          env: sembleEnv(),
        });
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        throw new Error(
          missing
            ? `'${binary}' was not found on PATH`
            : `'${binary} --version' failed: ${(error as Error).message.slice(0, errorChars)}`,
        );
      }
    },
  };
}
