/**
 * Deterministic ToolRegistry: preserves registration order so the LLM Prompt Prefix
 * (systemPrompt + tools[]) stays byte-identical across turns for KV-Cache hits.
 */

import { toolDefaults } from "@axiom/settings";
import {
  stripToolResultMedia,
  truncateContentText,
  validateToolResult,
} from "./content.ts";
import type { ToolDefinition } from "./provider_contract.ts";
import type { AgentTool, ToolContext, ToolResult } from "./types.ts";
import {
  assertSupportedToolSchema,
  normalizeStrictToolArguments,
  validateToolArguments,
} from "./tool_arguments.ts";

function formatThrownError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  const message = (err as { message?: unknown } | null | undefined)?.message;
  if (typeof message === "string" && message) return message;
  try {
    return String(err) || "empty error";
  } catch {
    return "unprintable thrown value";
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, AgentTool<any>>();
  private beforeExecute?: (
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) => ToolResult | (() => void) | undefined;

  /** A guard can reject a call or return a release callback held until execution finishes. */
  setBeforeExecute(
    check: (
      name: string,
      args: Record<string, unknown>,
      ctx: ToolContext,
    ) => ToolResult | (() => void) | undefined,
  ): this {
    this.beforeExecute = check;
    return this;
  }

  register<TArgs = Record<string, unknown>>(tool: AgentTool<TArgs>): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`Duplicate tool registration: '${tool.name}'`);
    }
    assertSupportedToolSchema(tool.parameters, tool.name);
    this.tools.set(tool.name, tool);
    return this;
  }

  withTools(tools: readonly AgentTool<any>[]): ToolRegistry {
    const registry = new ToolRegistry();
    registry.beforeExecute = this.beforeExecute;
    for (const tool of this.tools.values()) registry.register(tool);
    for (const tool of tools) registry.register(tool);
    return registry;
  }

  restrictTo(names: ReadonlySet<string>): ToolRegistry {
    const registry = new ToolRegistry();
    registry.beforeExecute = this.beforeExecute;
    for (const [name, tool] of this.tools) {
      if (names.has(name)) registry.tools.set(name, tool);
    }
    return registry;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  isParallelSafe(name: string): boolean {
    return this.tools.get(name)?.parallelSafe === true;
  }

  getDefinitions(): ToolDefinition[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      // Keep the runtime schema intact, including its actual required fields.
      strict: false,
    }));
  }

  normalizeArguments(
    name: string,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    const tool = this.tools.get(name);
    if (!tool) return args;
    // Older sessions can replay nulls for optional fields. Unknown keys and
    // required nulls must still reach validation before any guard or execution.
    const normalized = normalizeStrictToolArguments(args, tool.parameters);
    return tool.normalizeArguments?.(normalized) ?? normalized;
  }

  async execute(
    name: string,
    rawArgsJson: string,
    ctx: ToolContext,
  ): Promise<{ args: Record<string, unknown>; result: ToolResult }> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        args: {},
        result: { content: `ERROR: unknown tool '${name}'.`, isError: true },
      };
    }

    let args: Record<string, unknown> = {};
    if (rawArgsJson.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawArgsJson);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("expected a JSON object");
        }
        args = parsed;
      } catch (err) {
        return {
          args: {},
          result: {
            content: `ERROR: invalid JSON arguments for '${name}': ${(err as Error).message}`,
            isError: true,
          },
        };
      }
    }

    const executionContext = { ...ctx };
    let cleanupError: string | undefined;
    try {
      args = this.normalizeArguments(name, args);
      const argumentError = validateToolArguments(args, tool.parameters);
      if (argumentError) {
        return {
          args,
          result: {
            content: `ERROR: invalid arguments for '${name}': ${argumentError}`,
            isError: true,
          },
        };
      }

      const guard = this.beforeExecute?.(name, args, executionContext);
      let raw: ToolResult;
      try {
        raw =
          typeof guard === "function"
            ? await tool.execute(args, executionContext)
            : (guard ?? (await tool.execute(args, executionContext)));
      } finally {
        // A failing release must not replace the outcome of the tool call.
        if (typeof guard === "function") {
          try {
            guard();
          } catch (err) {
            cleanupError = formatThrownError(err);
          }
        }
      }
      try {
        validateToolResult(raw);
      } catch (error) {
        raw = stripToolResultMedia(raw, error);
      }
      if (cleanupError) {
        const note = `[Post-execution cleanup failed: ${cleanupError}]`;
        raw = {
          ...raw,
          content:
            typeof raw.content === "string"
              ? `${raw.content}\n${note}`
              : [...raw.content, { kind: "text", text: note }],
        };
      }
      const cap = tool.maxOutputChars ?? toolDefaults.registry.maxOutputChars;
      const limited = truncateContentText(raw.content, cap);
      return {
        args,
        result: {
          ...raw,
          content: limited.content,
          truncated: Boolean(raw.truncated || limited.truncated),
        },
      };
    } catch (err) {
      const cleanupNote = cleanupError
        ? ` Post-execution cleanup also failed: ${cleanupError}`
        : "";
      return {
        args,
        result: {
          content: `ERROR: tool '${name}' threw: ${formatThrownError(err)}${cleanupNote}`,
          isError: true,
        },
      };
    }
  }
}
