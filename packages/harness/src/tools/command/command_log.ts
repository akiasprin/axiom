import { randomUUID } from "node:crypto";
import type { WriteStream } from "node:fs";
import { open, rm } from "node:fs/promises";
import path from "node:path";
import { toolDefaults } from "@axiom/settings";

const { maxLogBytes } = toolDefaults.commandJobs;

/** Owns the log file for one candidate background command. */
export class CommandLog {
  private readonly closed: Promise<void>;
  private readonly stream?: WriteStream;
  private readonly logPath?: string;
  private state:
    "writing" | "complete" | "limit_reached" | "unavailable" | "write_error";
  private acceptedBytes = 0;

  private constructor(stream?: WriteStream, logPath?: string) {
    this.stream = stream;
    this.logPath = logPath;
    this.state = stream ? "writing" : "unavailable";
    this.closed = stream
      ? new Promise((resolve) => {
          stream.on("error", () => {
            this.state = "write_error";
          });
          stream.once("close", () => {
            if (this.state === "writing") this.state = "complete";
            resolve();
          });
        })
      : Promise.resolve();
  }

  static async create(tempDir: string): Promise<CommandLog> {
    const logPath = path.join(tempDir, `exec-${randomUUID()}.log`);
    const file = await open(logPath, "wx", 0o600).catch(() => undefined);
    if (!file) return new CommandLog();
    try {
      const stream = file.createWriteStream({ highWaterMark: 64 * 1024 });
      return new CommandLog(stream, logPath);
    } catch {
      await file.close().catch(() => {});
      await rm(logPath, { force: true }).catch(() => {});
      return new CommandLog();
    }
  }

  get complete(): boolean {
    return this.state === "complete";
  }

  snapshot() {
    return {
      path: this.logPath,
      state: this.state,
      bytesWritten: this.stream?.bytesWritten ?? 0,
    };
  }

  /** Returns false while the writer needs the command's output pipes paused. */
  write(text: string): boolean {
    if (!text || !this.stream || this.state !== "writing") return true;
    const bytes = Buffer.from(text, "utf8");
    let keep = maxLogBytes - this.acceptedBytes;
    if (bytes.length <= keep) {
      this.acceptedBytes += bytes.length;
      return this.stream.write(bytes);
    }
    this.state = "limit_reached";
    // Keep the log valid UTF-8 even when the size limit falls within a code point.
    while ((bytes[keep]! & 0xc0) === 0x80) keep--;
    return keep === 0 || this.stream.write(bytes.subarray(0, keep));
  }

  onWritable(resume: () => void): void {
    const stream = this.stream;
    if (!stream) return;
    stream.on("drain", resume);
    stream.once("close", () => {
      stream.off("drain", resume);
      resume();
    });
  }

  async finish(): Promise<void> {
    if (this.stream && !this.stream.destroyed && !this.stream.writableEnded)
      this.stream.end();
    await this.closed;
  }

  async discard(): Promise<void> {
    await this.finish();
    if (this.logPath) await rm(this.logPath, { force: true }).catch(() => {});
  }
}
