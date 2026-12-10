import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { toolDefaults } from "@axiom/settings";
import type { AgentTool } from "@axiom/core";
import { toolPrompts } from "../../prompts/tools.ts";
import { formatBytes, resolveSafePath } from "./fs_utils.ts";

export interface ListDirArgs {
  /** Directory path; relative paths are allowed with one connected directory. */
  path?: string;
  /** Recursion depth: 1 = immediate children only; bounds come from toolDefaults.listDir. */
  max_depth?: number;
  /** Include dotfiles / dot-directories (default: false). */
  include_hidden?: boolean;
}

const ignoredDirs = new Set<string>(toolDefaults.listDir.ignoredDirs);

const maxDepthValues = Array.from(
  { length: toolDefaults.listDir.maxDepth - toolDefaults.listDir.minDepth + 1 },
  (_, index) => toolDefaults.listDir.minDepth + index,
);

export function createListDirTool(): AgentTool<ListDirArgs> {
  return {
    name: "list_dir",
    parallelSafe: true,
    description: toolPrompts.listDir.description,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: toolPrompts.listDir.path,
        },
        max_depth: {
          type: "integer",
          description: toolPrompts.listDir.maxDepth,
          enum: maxDepthValues,
        },
        include_hidden: {
          type: "boolean",
          description: toolPrompts.listDir.includeHidden,
        },
      },
      additionalProperties: false,
    },
    async execute(args, ctx) {
      ctx.signal?.throwIfAborted();
      if (
        (typeof args.path !== "string" || args.path.trim() === "") &&
        ctx.connectedDirs.length > 1
      ) {
        return {
          content: `[connected directories]\n${ctx.connectedDirs.map((dir) => `- ${dir}`).join("\n")}\n[temporary directory]\n- ${ctx.tempDir}`,
          meta: { connectedDirs: [...ctx.connectedDirs], tempDir: ctx.tempDir },
        };
      }
      const targetPath =
        typeof args.path === "string" && args.path.trim() !== ""
          ? args.path
          : toolDefaults.listDir.path;
      const maxDepth = Math.min(
        toolDefaults.listDir.maxDepth,
        Math.max(
          toolDefaults.listDir.minDepth,
          Math.floor(args.max_depth ?? toolDefaults.listDir.minDepth),
        ),
      );
      const includeHidden = Boolean(
        args.include_hidden ?? toolDefaults.listDir.includeHidden,
      );

      const { canonicalPath, relPath } = resolveSafePath(ctx, targetPath);
      const rootStat = await lstat(canonicalPath);
      ctx.signal?.throwIfAborted();
      if (!rootStat.isDirectory()) {
        return {
          content: `ERROR: '${relPath}' is not a directory.`,
          isError: true,
        };
      }

      const lines: string[] = [];
      let truncated = false;

      async function walk(
        dirCanonical: string,
        depth: number,
        indent: string,
      ): Promise<void> {
        ctx.signal?.throwIfAborted();
        if (lines.length >= toolDefaults.listDir.maxEntries) {
          truncated = true;
          return;
        }
        let entries: Dirent[];
        try {
          entries = await readdir(dirCanonical, { withFileTypes: true });
        } catch (error) {
          if (depth === 1) throw error;
          const code = (error as NodeJS.ErrnoException).code;
          if (lines.length > 0) {
            lines[lines.length - 1] += code
              ? ` [unreadable: ${code}]`
              : " [unreadable]";
          }
          return;
        }
        ctx.signal?.throwIfAborted();
        const filtered = entries.filter((entry) => {
          if (!includeHidden && entry.name.startsWith(".")) return false;
          if (entry.isDirectory() && ignoredDirs.has(entry.name)) return false;
          return true;
        });

        // Directories first, then files; alphabetical within each group
        filtered.sort((a, b) => {
          const aDir = a.isDirectory() ? 0 : 1;
          const bDir = b.isDirectory() ? 0 : 1;
          if (aDir !== bDir) return aDir - bDir;
          return a.name.localeCompare(b.name);
        });

        for (const entry of filtered) {
          ctx.signal?.throwIfAborted();
          if (lines.length >= toolDefaults.listDir.maxEntries) {
            truncated = true;
            return;
          }
          const entryPath = path.join(dirCanonical, entry.name);
          if (entry.isDirectory()) {
            lines.push(`${indent}${entry.name}/`);
            if (depth < maxDepth) {
              await walk(entryPath, depth + 1, `${indent}  `);
            }
          } else if (entry.isSymbolicLink()) {
            lines.push(`${indent}${entry.name}@`);
          } else {
            let sizeLabel = "";
            try {
              const info = await lstat(entryPath);
              sizeLabel = ` (${formatBytes(info.size)})`;
            } catch {
              // ignore stat error on broken entry
            }
            lines.push(`${indent}${entry.name}${sizeLabel}`);
          }
        }
      }

      await walk(canonicalPath, 1, "");
      ctx.signal?.throwIfAborted();

      if (lines.length === 0) {
        return { content: `[dir: ${relPath} | empty]` };
      }

      const header = `[dir: ${relPath} | ${lines.length}${truncated ? "+" : ""} entries, depth=${maxDepth}]`;
      const footer = truncated
        ? `\n... (capped at ${toolDefaults.listDir.maxEntries} entries; narrow path or lower max_depth)`
        : "";
      return {
        content: `${header}\n${lines.join("\n")}${footer}`,
        truncated,
        meta: { path: relPath, count: lines.length },
      };
    },
  };
}
