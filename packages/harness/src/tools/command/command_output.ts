import { randomUUID } from "node:crypto";
import type { AgentTool, ToolResult } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import { toolPrompts } from "../../prompts/tools.ts";

const { pageBytes, maxRetainedBytes, maxEntries, retentionMs } =
  toolDefaults.commandOutput;

interface Entry {
  bytes: Buffer;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

function isContinuationByte(value: number | undefined): boolean {
  return value !== undefined && (value & 0xc0) === 0x80;
}

/** Stores omitted command output within a single session's tool set. */
export class CommandOutputCache {
  private readonly entries = new Map<string, Entry>();
  private retainedBytes = 0;
  private disposed = false;

  retain(text: string): string | undefined {
    if (this.disposed) return undefined;
    const bytes = Buffer.from(text, "utf8");
    if (!bytes.length || bytes.length > maxRetainedBytes) return undefined;
    for (const oldest of this.entries.keys()) {
      if (
        this.entries.size < maxEntries &&
        this.retainedBytes + bytes.length <= maxRetainedBytes
      )
        break;
      this.remove(oldest);
    }
    const id = randomUUID();
    this.entries.set(id, {
      bytes,
      expiresAt: Date.now() + retentionMs,
      timer: setTimeout(() => this.remove(id), retentionMs).unref(),
    });
    this.retainedBytes += bytes.length;
    return `${id}.0`;
  }

  dispose(): void {
    this.disposed = true;
    for (const id of this.entries.keys()) this.remove(id);
  }

  private remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(id);
    this.retainedBytes -= entry.bytes.length;
  }

  private read(cursor: string): ToolResult {
    const match = /^([0-9a-f-]{36})\.(\d{1,7})$/.exec(cursor);
    if (!match)
      return { content: "ERROR: invalid output cursor.", isError: true };
    const id = match[1]!;
    const entry = this.entries.get(id);
    if (!entry || Date.now() >= entry.expiresAt) {
      this.remove(id);
      return {
        content: "ERROR: command output cursor expired or unavailable.",
        isError: true,
      };
    }
    const { bytes } = entry;
    const start = Number(match[2]);
    if (start >= bytes.length || isContinuationByte(bytes[start]))
      return { content: "ERROR: invalid output cursor.", isError: true };
    let end = Math.min(start + pageBytes, bytes.length);
    while (isContinuationByte(bytes[end])) end--;
    return {
      content: JSON.stringify({
        text: bytes.toString("utf8", start, end),
        next_cursor: end < bytes.length ? `${id}.${end}` : undefined,
      }),
    };
  }

  tool(): AgentTool<{ cursor: string }> {
    return {
      name: "exec_read_output",
      description: toolPrompts.execReadOutput.description,
      parallelSafe: true,
      parameters: {
        type: "object",
        properties: {
          cursor: {
            type: "string",
            maxLength: 64,
            description: toolPrompts.execReadOutput.cursor,
          },
        },
        required: ["cursor"],
        additionalProperties: false,
      },
      execute: async ({ cursor }) => this.read(cursor),
    };
  }
}
