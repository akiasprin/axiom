import { Worker } from "node:worker_threads";
import type { WorktreeGit } from "./worktree_git.ts";

// Only synchronous operations with plain data arguments and results cross this boundary.
export type GitOperation =
  | "provisionDetachedFromRef"
  | "changeSnapshot"
  | "checkoutStatus"
  | "localCommitCount"
  | "verifyCheckout";

const idleKeepAliveMs = 15_000;

interface PendingJob {
  repository: string;
  storageRoot: string;
  operation: GitOperation;
  args: unknown[];
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

/** Reuse a single worker across sequential and concurrent steps, keeping it warm briefly. */
export class WorktreeGitJobs {
  private idle?: Worker;
  private expiry?: NodeJS.Timeout;
  private detachIdle?: () => void;
  private busy = false;
  private readonly queue: PendingJob[] = [];

  run<K extends GitOperation>(
    repository: string,
    storageRoot: string,
    operation: K,
    ...args: Parameters<WorktreeGit[K]>
  ): Promise<ReturnType<WorktreeGit[K]>> {
    return new Promise((resolve, reject) => {
      this.queue.push({
        repository,
        storageRoot,
        operation,
        args,
        resolve,
        reject,
      });
      this.drain();
    });
  }

  private parkIdle(worker: Worker): void {
    if (this.idle) {
      void worker.terminate();
      return;
    }
    this.idle = worker;
    worker.unref();
    const clearIdle = () => {
      if (this.idle !== worker) return;
      clearTimeout(this.expiry);
      this.expiry = undefined;
      this.idle = undefined;
      this.detachIdle = undefined;
      worker.off("error", onIdleFail);
      worker.off("exit", onIdleExit);
    };
    const onIdleExit = () => {
      clearIdle();
    };
    const onIdleFail = () => {
      clearIdle();
      void worker.terminate();
    };
    worker.once("error", onIdleFail);
    worker.once("exit", onIdleExit);
    this.detachIdle = () => {
      worker.off("error", onIdleFail);
      worker.off("exit", onIdleExit);
      clearTimeout(this.expiry);
      this.expiry = undefined;
      this.idle = undefined;
      this.detachIdle = undefined;
    };
    this.expiry = setTimeout(() => {
      clearIdle();
      void worker.terminate();
    }, idleKeepAliveMs).unref();
  }

  private drain(): void {
    if (this.busy) return;
    const next = this.queue.shift();
    if (!next) return;
    this.busy = true;
    let worker: Worker;
    try {
      const existing = this.idle;
      if (existing) {
        this.detachIdle?.();
        worker = existing;
      } else {
        worker = new Worker(
          new URL("./worktree_git_worker.ts", import.meta.url),
          {
            execArgv: ["--experimental-strip-types"],
          },
        );
      }
      worker.ref();
    } catch (error) {
      this.busy = false;
      next.reject(error instanceof Error ? error : new Error(String(error)));
      queueMicrotask(() => this.drain());
      return;
    }

    // Don't terminate a running mutation on cancellation. The owning Flow must
    // journal its outcome and release the session lock only after it settles.
    let settled = false;
    const finish = (keepWorker: boolean, callback: () => void) => {
      if (settled) return;
      settled = true;
      worker.off("error", failed);
      worker.off("exit", exited);
      worker.off("message", received);
      if (keepWorker) {
        this.parkIdle(worker);
      } else {
        void worker.terminate();
      }
      this.busy = false;
      callback();
      this.drain();
    };

    const failed = (error: Error) => {
      finish(false, () => next.reject(error));
    };
    const exited = (code: number) => {
      finish(false, () =>
        next.reject(
          new Error(
            `Worktree Git worker exited without a result (code ${code}).`,
          ),
        ),
      );
    };
    const received = ({ value, error }: { value: unknown; error?: string }) => {
      finish(true, () => {
        if (error !== undefined) next.reject(new Error(error));
        else next.resolve(value);
      });
    };

    worker.once("error", failed);
    worker.once("exit", exited);
    worker.once("message", received);
    try {
      worker.postMessage({
        repository: next.repository,
        storageRoot: next.storageRoot,
        operation: next.operation,
        args: next.args,
      });
    } catch (error) {
      failed(error instanceof Error ? error : new Error(String(error)));
    }
  }
}
