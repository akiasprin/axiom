import { type Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import type { PermissionMode } from "@axiom/core";

export const SSH_PROTOCOL_VERSION = 1;
export const SSH_HEARTBEAT = "\x1eaxiom-ssh-ping";
export const SSH_HEARTBEAT_INTERVAL_MS = 5_000;
export const SSH_READY_TIMEOUT_MS = 90_000;
const maxStartupBytes = 1024 * 1024;

export interface SshLaunchRequest {
  version: number;
  mode: "sandbox" | "docker";
  interactive: boolean;
  args: string[];
  directories: string[];
  sessionsDir?: string;
  baseUrl?: string;
  modelTransport: "http" | "websocket";
  permission: PermissionMode;
  disableSudo?: boolean;
  workerEnv: Record<string, string>;
}

export const sshWorkerSettings = [
  "AXIOM_MODEL",
  "AXIOM_EFFORT",
  "AXIOM_SERVICE_TIER",
  "AXIOM_CONTEXT_WINDOW",
  "AXIOM_MAX_INPUT_TOKENS",
  "AXIOM_MAX_OUTPUT_TOKENS",
  "AXIOM_NETWORK_ALLOWLISTS",
];

export function sshDisplayText(text: string): string {
  return stripVTControlCharacters(text).replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]|\p{Cf}/gu,
    "",
  );
}

/** Read exactly the first line, leaving any following terminal frames on the stream. */
export async function readStartupLine(
  stream: Readable,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    const cleanup = () => {
      stream
        .off("readable", read)
        .off("end", end)
        .off("close", end)
        .off("error", fail);
      signal.removeEventListener("abort", abort);
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const abort = () => fail(signal.reason);
    const end = () => fail(new Error("SSH stream closed during startup."));
    const read = () => {
      let chunk: Buffer | null;
      while ((chunk = stream.read() as Buffer | null) !== null) {
        const newline = chunk.indexOf(10);
        const part = newline < 0 ? chunk : chunk.subarray(0, newline);
        size += part.length;
        if (size > maxStartupBytes) {
          fail(new Error("SSH startup message is too large."));
          return;
        }
        parts.push(part);
        if (newline < 0) continue;
        cleanup();
        if (newline + 1 < chunk.length)
          stream.unshift(chunk.subarray(newline + 1));
        resolve(Buffer.concat(parts, size).toString("utf8"));
        return;
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    stream
      .on("readable", read)
      .once("end", end)
      .once("close", end)
      .once("error", fail);
    if (stream.readableEnded || stream.destroyed) end();
    else read();
  });
}
