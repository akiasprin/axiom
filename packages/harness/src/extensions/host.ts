/** Session-scoped, atomic extension snapshots for tools and instructions. */
import { ToolRegistry, type AgentTool, type ResponseItem } from "@axiom/core";
import { extensionStatePrefix } from "../prompts/extensions.ts";

export interface HarnessExtension {
  id: string;
  description: string;
  instructions: string;
  /** Enabled in new sessions and legacy sessions without recorded extension state. */
  defaultEnabled?: boolean;
  tools(): AgentTool<any>[];
  /** Check prerequisites before publishing the extension to the agent. */
  check?(): Promise<void> | void;
}

export class ExtensionHost {
  private readonly catalog = new Map<string, HarnessExtension>();
  private readonly active = new Set<string>();
  private readonly baseTools: readonly AgentTool<any>[];

  constructor(
    extensions: readonly HarnessExtension[],
    baseTools: readonly AgentTool<any>[] = [],
  ) {
    this.baseTools = baseTools;
    for (const extension of extensions) {
      if (
        !/^[a-z][a-z0-9_-]*$/.test(extension.id) ||
        this.catalog.has(extension.id)
      ) {
        throw new Error(`Invalid or duplicate extension id: ${extension.id}`);
      }
      this.catalog.set(extension.id, extension);
    }
  }

  list(): Array<{ id: string; description: string; enabled: boolean }> {
    return [...this.catalog.values()].map(({ id, description }) => ({
      id,
      description,
      enabled: this.active.has(id),
    }));
  }

  enabledIds(): string[] {
    return [...this.catalog.keys()].filter((id) => this.active.has(id));
  }

  defaultIds(): string[] {
    return [...this.catalog.values()]
      .filter((extension) => extension.defaultEnabled)
      .map((extension) => extension.id);
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const extension = this.catalog.get(id);
    if (!extension)
      throw new Error(
        `Unknown extension '${id}'. Available: ${[...this.catalog.keys()].join(", ")}.`,
      );
    if (enabled && !this.active.has(id)) await extension.check?.();
    const wasEnabled = this.active.has(id);
    if (enabled) this.active.add(id);
    else this.active.delete(id);
    try {
      this.snapshot();
    } catch (error) {
      if (wasEnabled) this.active.add(id);
      else this.active.delete(id);
      throw error;
    }
  }

  /** Build a fresh registry; failure leaves the currently published agent untouched. */
  snapshot(baseTools = this.baseTools): {
    registry: ToolRegistry;
    instructions: string;
  } {
    const registry = new ToolRegistry();
    for (const tool of baseTools) registry.register(tool);
    for (const id of this.enabledIds()) {
      for (const tool of this.catalog.get(id)!.tools()) registry.register(tool);
    }
    const instructions = this.enabledIds()
      .map((id) => this.catalog.get(id)!.instructions.trim())
      .filter(Boolean)
      .join("\n\n");
    return { registry, instructions };
  }
}

/** Null means no extension state was ever recorded; [] means explicitly disabled. */
export function extensionIdsFromHistory(
  items: readonly ResponseItem[],
): string[] | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (
      !("role" in item) ||
      item.role !== "developer" ||
      typeof item.content !== "string"
    )
      continue;
    const line = item.content
      .split("\n")
      .findLast((part: string) => part.startsWith(extensionStatePrefix));
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(
        line.slice(extensionStatePrefix.length),
      );
      if (Array.isArray(parsed) && parsed.every((id) => typeof id === "string"))
        return parsed;
    } catch {
      /* Ignore malformed historical state. */
    }
  }
  return null;
}
