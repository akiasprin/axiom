import { Worker } from "node:worker_threads";
import { toolDefaults } from "@axiom/settings";
import type { AgentTool, ToolResult } from "@axiom/core";
import { toolPrompts } from "../../prompts/tools.ts";

export interface GrepArgs {
  /** Match any of these non-empty patterns in a single search. */
  patterns: string[];
  /** Files or directories to search. An empty array uses the default scope. */
  paths?: string[];
  /** Treat each pattern as a JavaScript RegExp (default: false). */
  regex?: boolean;
  /** Perform case-insensitive matching (default: false). */
  case_insensitive?: boolean;
  /** Optional glob filter against relative path or filename (for example '*.ts' or 'src/**\/*.test.ts'). */
  glob?: string;
  /** Number of surrounding context lines to include before and after each match. */
  context_lines?: number;
  /** Maximum matching lines to return. */
  max_results?: number;
  /** Include dotfiles and dot-directories (default: false). */
  include_hidden?: boolean;
}

interface WorkerResponse {
  id: number;
  result?: ToolResult;
  error?: string;
}

const MAX_IDLE_WORKERS = 2;
const idleWorkers: Worker[] = [];
let nextRequestId = 1;

function createGrepWorker(): Worker {
  return new Worker(new URL("./grep_search.ts", import.meta.url), {
    execArgv: ["--experimental-strip-types"],
  });
}

function acquireWorker(): Worker {
  const existing = idleWorkers.pop();
  if (existing) {
    existing.ref();
    return existing;
  }
  return createGrepWorker();
}

function releaseWorker(worker: Worker, healthy: boolean): void {
  if (!healthy || idleWorkers.length >= MAX_IDLE_WORKERS) {
    void worker.terminate().catch(() => {});
    return;
  }
  worker.unref();
  idleWorkers.push(worker);
}

function runInPooledWorker(
  args: GrepArgs,
  scope: {
    connectedDirs: readonly string[];
    tempDir: string;
    additionalFileRoots?: readonly string[];
  },
  signal: AbortSignal,
): Promise<ToolResult> {
  const worker = acquireWorker();
  const id = nextRequestId++;

  return new Promise<ToolResult>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("exit", onExit);
      worker.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const settle = (
      healthy: boolean,
      outcome: { ok: true; value: ToolResult } | { ok: false; error: unknown },
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      releaseWorker(worker, healthy);
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.error);
    };

    const onMessage = (message: WorkerResponse) => {
      if (message?.id !== id) return;
      if (message.error !== undefined) {
        settle(true, { ok: false, error: new Error(message.error) });
      } else {
        settle(true, { ok: true, value: message.result as ToolResult });
      }
    };
    const onExit = (code: number) => {
      settle(false, {
        ok: false,
        error: new Error(
          `grep worker exited before returning a result (code ${code}).`,
        ),
      });
    };
    const onError = (error: Error) => {
      settle(false, { ok: false, error });
    };
    const onAbort = () => {
      settle(false, { ok: false, error: signal.reason });
    };

    worker.on("message", onMessage);
    worker.on("exit", onExit);
    worker.on("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });

    if (signal.aborted) {
      onAbort();
      return;
    }

    worker.postMessage({ id, args, scope });
  });
}

export function createGrepTool(): AgentTool<GrepArgs> {
  return {
    name: "grep",
    parallelSafe: true,
    description: toolPrompts.grep.description,
    parameters: {
      type: "object",
      properties: {
        patterns: {
          type: "array",
          description: toolPrompts.grep.patterns,
          minItems: 1,
          items: { type: "string", minLength: 1 },
        },
        paths: {
          type: "array",
          description: toolPrompts.grep.paths,
          items: { type: "string", minLength: 1 },
        },
        regex: {
          type: "boolean",
          description: toolPrompts.grep.regex,
        },
        case_insensitive: {
          type: "boolean",
          description: toolPrompts.grep.caseInsensitive,
        },
        glob: {
          type: "string",
          description: toolPrompts.grep.glob,
        },
        context_lines: {
          type: "integer",
          description: toolPrompts.grep.contextLines,
          minimum: 0,
          maximum: toolDefaults.grep.maxContextLines,
        },
        max_results: {
          type: "integer",
          description: toolPrompts.grep.maxResults,
          minimum: 1,
          maximum: toolDefaults.grep.maxResultsLimit,
        },
        include_hidden: {
          type: "boolean",
          description: toolPrompts.grep.includeHidden,
        },
      },
      required: ["patterns"],
      additionalProperties: false,
    },
    maxOutputChars: toolDefaults.grep.maxOutputChars,
    async execute(args, ctx) {
      ctx.signal?.throwIfAborted();
      const { patterns } = args;
      if (
        !Array.isArray(patterns) ||
        patterns.length === 0 ||
        patterns.some(
          (entry) => typeof entry !== "string" || entry.length === 0,
        )
      ) {
        return {
          content:
            "ERROR: 'patterns' must be a non-empty array of non-empty strings.",
          isError: true,
        };
      }
      if (args.paths?.some((entry) => entry.trim() === "")) {
        return {
          content: "ERROR: 'paths' entries must be non-blank strings.",
          isError: true,
        };
      }

      const timeout = AbortSignal.timeout(toolDefaults.grep.timeoutMs);
      const signal = ctx.signal
        ? AbortSignal.any([ctx.signal, timeout])
        : timeout;
      try {
        const result = await runInPooledWorker(
          args,
          {
            connectedDirs: ctx.connectedDirs,
            tempDir: ctx.tempDir,
            additionalFileRoots: ctx.additionalFileRoots,
          },
          signal,
        );
        signal.throwIfAborted();
        return result;
      } catch (error) {
        ctx.signal?.throwIfAborted();
        if (timeout.aborted) {
          return {
            content: `ERROR: grep reached its ${toolDefaults.grep.timeoutMs / 1000}s time limit. Narrow the search path or simplify the pattern.`,
            isError: true,
            truncated: true,
          };
        }
        throw error;
      }
    },
  };
}
