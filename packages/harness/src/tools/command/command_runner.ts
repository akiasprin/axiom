import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { toolDefaults } from "@axiom/settings";
import type { ToolResult } from "@axiom/core";
import { headTailTruncate } from "../files/fs_utils.ts";
import type { CommandLog } from "./command_log.ts";
import {
  progressFilePath,
  watchCommandProgress,
  type ProgressSnapshot,
} from "./command_progress.ts";

export type CommandEvent =
  | { type: "output"; stream: "stdout" | "stderr"; text: string }
  | {
      type: "progress_snapshot";
      snapshot: ProgressSnapshot;
      observedAt: number;
    }
  | { type: "deadline_exceeded" }
  | { type: "exited"; exitCode: number | null; signal: NodeJS.Signals | null };

export type CommandResultPresenter = (
  maxOutputJsonChars?: number,
) => ToolResult;

export interface CommandHandle {
  started: Promise<boolean>;
  /** Wait for finalization before choosing how the result will be displayed. */
  finished: Promise<CommandResultPresenter>;
  readonly completion: Promise<ToolResult>;
  readonly exited: boolean;
}

export interface CommandRunOptions {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Optional data piped to file descriptor 3. Standard input remains closed. */
  extraInput?: Buffer;
  signal?: AbortSignal;
  timeoutMs: number;
  maxOutputChars: number;
  retainOutput?: (text: string) => string | undefined;
  outputLog?: CommandLog;
  label: string;
  onEvent?: (event: CommandEvent) => void;
  /** Watch the fixed progress file in the job's private scratch directory. */
  progressScratch?: string;
  /** Release resources owned by this launch after output drain or a launch failure. */
  cleanup?: () => Promise<void>;
}

function signalProcess(
  pid: number,
  signal: NodeJS.Signals | 0,
): "present" | "gone" | "eperm" | "unknown" {
  try {
    process.kill(pid, signal);
    return "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "eperm";
    return "unknown";
  }
}

/** A detached launch owns its group until the last member exits, independently of its pipes. */
function commandGroup(pid: number | undefined) {
  let state: "present" | "gone" | "unknown" = "present";
  let exitedAt: number | undefined;
  let escalation: NodeJS.Timeout | undefined;
  let killedAt: number | undefined;

  const send = (signal: NodeJS.Signals | 0) => {
    if (!pid || pid <= 1 || state !== "present") return false;
    // A reaped leader must stay absent. Never signal a replacement leader or
    // revisit a group once it disappeared, even if the drain timer fires later.
    if (
      exitedAt !== undefined &&
      signal !== 0 &&
      signalProcess(pid, 0) !== "gone"
    ) {
      state = "unknown";
      return false;
    }
    const result = signalProcess(-pid, signal);
    if (exitedAt === undefined && result !== "present") {
      // The single-process fallback is safe only while we own the child PID.
      return signalProcess(pid, signal) === "present";
    }
    // On macOS, kill(-pgid, ...) can transiently return EPERM while the last
    // member of the group is exiting; keep polling until ESRCH or the post-kill
    // deadline expires instead of latching "unknown" immediately.
    state = result === "eperm" ? "present" : result;
    return state === "present";
  };
  const force = () => {
    if (killedAt !== undefined) return;
    send("SIGKILL");
    killedAt = performance.now();
  };
  const terminate = (
    graceMs: number = toolDefaults.execCommand.killGraceMs,
  ) => {
    if (escalation || !send("SIGTERM")) return;
    escalation = setTimeout(force, graceMs);
    escalation.unref();
  };

  return {
    terminate,
    leaderExited() {
      exitedAt = performance.now();
      send(0);
    },
    async finish(outputHeldOpen: boolean) {
      try {
        if (send(0)) {
          if (outputHeldOpen) force();
          else {
            // Ordinary exit uses the remaining drain budget. A cancellation
            // already in progress keeps its original escalation deadline.
            const drainUntil =
              (exitedAt ?? performance.now()) +
              toolDefaults.execCommand.outputDrainMs;
            terminate(Math.max(0, drainUntil - performance.now()));
          }
          // Keep shutdown alive through escalation even when no pipes remain.
          // Reaping orphaned children depends on the host's init process.
          while (send(0)) {
            if (killedAt !== undefined && performance.now() - killedAt >= 200)
              return false;
            await delay(20);
          }
        }
        return state === "gone";
      } finally {
        clearTimeout(escalation);
      }
    },
  };
}

/* Keep an exact byte budget while retaining the beginning and the latest output. */
class BoundedOutput {
  private readonly headCapacity = Math.floor(
    toolDefaults.execCommand.maxCaptureBytes * toolDefaults.truncate.headRatio,
  );
  private readonly tailCapacity =
    toolDefaults.execCommand.maxCaptureBytes - this.headCapacity;
  private readonly head = Buffer.allocUnsafe(this.headCapacity);
  private readonly tail = Buffer.allocUnsafe(this.tailCapacity);
  private headLength = 0;
  private tailLength = 0;
  private tailWriteOffset = 0;
  private totalBytes = 0;

  append(text: string): void {
    if (!text) return;
    const chunk = Buffer.from(text, "utf8");
    this.totalBytes += chunk.length;
    const headBytes = Math.min(
      chunk.length,
      this.headCapacity - this.headLength,
    );
    chunk.copy(this.head, this.headLength, 0, headBytes);
    this.headLength += headBytes;
    const remainder = chunk.subarray(headBytes);
    if (remainder.length >= this.tailCapacity) {
      remainder.copy(this.tail, 0, remainder.length - this.tailCapacity);
      this.tailLength = this.tailCapacity;
      this.tailWriteOffset = 0;
    } else if (remainder.length > 0) {
      const first = Math.min(
        remainder.length,
        this.tailCapacity - this.tailWriteOffset,
      );
      remainder.copy(this.tail, this.tailWriteOffset, 0, first);
      remainder.copy(this.tail, 0, first);
      this.tailWriteOffset =
        (this.tailWriteOffset + remainder.length) % this.tailCapacity;
      this.tailLength = Math.min(
        this.tailCapacity,
        this.tailLength + remainder.length,
      );
    }
  }

  finish(): { text: string; omittedBytes: number } {
    const tail =
      this.tailLength === this.tailCapacity
        ? Buffer.concat([
            this.tail.subarray(this.tailWriteOffset),
            this.tail.subarray(0, this.tailWriteOffset),
          ])
        : this.tail.subarray(0, this.tailLength);
    const head = this.head.subarray(0, this.headLength);
    const omittedBytes = this.totalBytes - head.length - tail.length;
    const headDecoder = new StringDecoder("utf8");
    if (omittedBytes === 0)
      return {
        text: headDecoder.write(head) + headDecoder.end(tail),
        omittedBytes,
      };
    // The capture boundary can bisect a code point. Leave pending head bytes
    // unflushed and skip any continuation bytes at the beginning of the tail.
    const first = headDecoder.write(head);
    let start = 0;
    while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
    const last = tail.subarray(start).toString("utf8");
    return {
      text: `${first}\n... [capture omitted ${omittedBytes} bytes] ...\n${last}`,
      omittedBytes,
    };
  }
}

function truncateToJsonChars(
  body: string,
  initial: ReturnType<typeof headTailTruncate>,
  maxJsonChars: number,
): ReturnType<typeof headTailTruncate> {
  if (JSON.stringify(initial.text).length <= maxJsonChars) return initial;
  if (maxJsonChars <= 2) return headTailTruncate(body, 0);
  let low = Math.max(0, Math.floor((maxJsonChars - 2) / 6));
  let high = Math.min(body.length, maxJsonChars - 2);
  let best = headTailTruncate(body, low);
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = headTailTruncate(body, mid);
    if (JSON.stringify(candidate.text).length <= maxJsonChars) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

export function commandNotStarted(result: ToolResult): CommandHandle {
  return {
    started: Promise.resolve(false),
    finished: Promise.resolve(() => result),
    completion: Promise.resolve(result),
    exited: false,
  };
}

/** Capture bounded output, including the tail where test failures usually appear. */
export function startCapturedCommand(
  options: CommandRunOptions,
): CommandHandle {
  let confirmStart!: (value: boolean) => void;
  const started = new Promise<boolean>((resolve) => {
    confirmStart = resolve;
  });
  let exited = false;
  const progress =
    options.progressScratch === undefined ? undefined : new AbortController();
  let progressPolls: Promise<void> | undefined;
  const stopProgress = () => progress?.abort();
  const result = new Promise<CommandResultPresenter>((resolve) => {
    if (options.signal?.aborted) {
      confirmStart(false);
      resolve(() => ({
        content: `ERROR: ${options.label} aborted before execution.`,
        isError: true,
      }));
      return;
    }
    const startedAt = Date.now();
    let child: ReturnType<typeof spawn>;
    let canonicalProgressScratch: string | undefined;
    try {
      canonicalProgressScratch =
        options.progressScratch === undefined
          ? undefined
          : realpathSync.native(options.progressScratch);
      child = spawn(options.executable, options.args, {
        cwd: options.cwd,
        env:
          canonicalProgressScratch === undefined
            ? options.env
            : {
                ...options.env,
                AXIOM_EXEC_PROGRESS_FILE: progressFilePath(
                  canonicalProgressScratch,
                ),
              },
        detached: true,
        stdio: options.extraInput
          ? ["ignore", "pipe", "pipe", "pipe"]
          : ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      confirmStart(false);
      resolve(() => ({
        content: `ERROR: failed to start ${options.label}: ${(error as Error).message}`,
        isError: true,
      }));
      return;
    }

    const captured = new BoundedOutput();
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const group = commandGroup(child.pid);
    let drainTimer: NodeJS.Timeout | undefined;

    const emit = (event: CommandEvent) => {
      try {
        options.onEvent?.(event);
      } catch {
        // Observers must not interfere with process supervision or cleanup.
      }
    };
    const log = options.outputLog;
    log?.onWritable(() => {
      child.stdout?.resume();
      child.stderr?.resume();
    });
    const captureStream = (
      stream: NonNullable<typeof child.stdout>,
      name: "stdout" | "stderr",
    ) => {
      // Decode each pipe separately so interleaved chunks cannot split a UTF-8 character.
      const decoder = new StringDecoder("utf8");
      const append = (text: string) => {
        captured.append(text);
        if (log?.write(text) === false) {
          child.stdout?.pause();
          child.stderr?.pause();
        }
        if (text && options.onEvent)
          emit({ type: "output", stream: name, text });
      };
      stream.on("data", (chunk: Buffer) => append(decoder.write(chunk)));
      stream.on("end", () => append(decoder.end()));
    };
    if (child.stdout) captureStream(child.stdout, "stdout");
    if (child.stderr) captureStream(child.stderr, "stderr");
    const extraInput = child.stdio[3];
    if (options.extraInput && extraInput && "write" in extraInput) {
      // The child can exit before opening the descriptor, including on cancellation.
      extraInput.on("error", () => {});
      extraInput.end(options.extraInput);
    }

    const terminateChild = () => {
      stopProgress();
      group.terminate();
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChild();
      emit({ type: "deadline_exceeded" });
    }, options.timeoutMs);
    timeoutTimer.unref();
    const onAbort = () => {
      if (!exited) aborted = true;
      terminateChild();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    const cleanup = () => {
      stopProgress();
      clearTimeout(timeoutTimer);
      if (drainTimer) clearTimeout(drainTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const prepareResult = async (
      code: number | null,
      signal: NodeJS.Signals | null,
      outputHeldOpen: boolean,
    ): Promise<CommandResultPresenter> => {
      const groupStopped = await group.finish(outputHeldOpen);
      const elapsedMs = Date.now() - startedAt;
      const { text: output, omittedBytes } = captured.finish();
      const body = output.trimEnd();
      const status = timedOut
        ? `timed out after ${options.timeoutMs}ms`
        : aborted
          ? "aborted"
          : signal
            ? `killed by ${signal}`
            : `exit_code=${code ?? 0}`;
      const isError =
        timedOut || aborted || signal !== null || code !== 0 || !groupStopped;
      const drainNote = outputHeldOpen
        ? `\n[${options.label}: a background process kept the output open after the command exited. Stopped waiting. Processes that left the group may still be running.]`
        : "";
      const cleanupNote = groupStopped
        ? ""
        : `\n[${options.label}: could not confirm process group termination. Background processes may still be running.]`;
      const meta = {
        exitCode: code,
        signal,
        timedOut,
        aborted,
        elapsedMs,
        omittedBytes,
        outputHeldOpen,
        ...(!groupStopped && { groupCleanupUnconfirmed: true }),
      };
      return (maxOutputJsonChars) => {
        const preview = headTailTruncate(body, options.maxOutputChars);
        const { text, truncated, omittedRange } =
          maxOutputJsonChars !== undefined
            ? truncateToJsonChars(body, preview, maxOutputJsonChars)
            : preview;
        const logCoversOutput =
          maxOutputJsonChars !== undefined && log?.complete;
        const cursor =
          !logCoversOutput &&
          omittedRange &&
          options.retainOutput?.(body.slice(...omittedRange));
        const cursorHint = cursor
          ? `[Read omitted captured output with exec_read_output and cursor ${JSON.stringify(cursor)}.]\n`
          : "";
        return {
          content: `[${options.label} | ${status}, ${elapsedMs}ms${omittedBytes ? `, capture omitted ${omittedBytes} bytes` : ""}]\n${cursorHint}${text || "(no output)"}${drainNote}${cleanupNote}`,
          isError,
          truncated: truncated || omittedBytes > 0,
          meta,
        };
      };
    };
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      outputHeldOpen: boolean,
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(prepareResult(code, signal, outputHeldOpen));
    };
    child.once("spawn", () => {
      if (progress && canonicalProgressScratch !== undefined) {
        progressPolls = watchCommandProgress(
          canonicalProgressScratch,
          progress.signal,
          (snapshot, observedAt) =>
            emit({ type: "progress_snapshot", snapshot, observedAt }),
        );
      }
      confirmStart(true);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      confirmStart(false);
      cleanup();
      resolve(() => ({
        content: `ERROR: failed to start ${options.label}: ${error.message}`,
        isError: true,
      }));
    });
    child.on("exit", (code, signal) => {
      exited = true;
      stopProgress();
      group.leaderExited();
      // The command itself finished. Group cleanup and output drain keep their own bounds.
      clearTimeout(timeoutTimer);
      // "close" waits for every holder of stdout/stderr, including descendants that called
      // setsid/setpgrp. Bound that wait so timeouts and cancellation still settle the call.
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code, signal, true);
      }, toolDefaults.execCommand.outputDrainMs);
      emit({ type: "exited", exitCode: code, signal });
    });
    child.on("close", (code, signal) => finish(code, signal, false));
  });
  const finished = result.finally(
    progress
      ? async () => {
          stopProgress();
          try {
            await progressPolls;
          } finally {
            await options.cleanup?.();
          }
        }
      : options.cleanup,
  );
  let completion: Promise<ToolResult> | undefined;
  return {
    started,
    finished,
    get completion() {
      return (completion ??= finished.then((present) => present()));
    },
    get exited() {
      return exited;
    },
  };
}

export function runCapturedCommand(
  options: CommandRunOptions,
): Promise<ToolResult> {
  return startCapturedCommand(options).completion;
}
