import { parentPort } from "node:worker_threads";
import { WorktreeGit } from "./worktree_git.ts";
import type { GitOperation } from "./worktree_git_jobs.ts";

// The parent supplies the operation and already resolved storage, never a
// function name from the journal. Reopen in verification-only mode every time.
parentPort!.on(
  "message",
  ({
    repository,
    storageRoot,
    operation,
    args,
  }: {
    repository: string;
    storageRoot: string;
    operation: GitOperation;
    args: unknown[];
  }) => {
    try {
      const git = new WorktreeGit(repository, storageRoot, "open");
      const value = Reflect.apply(git[operation], git, args);
      parentPort!.postMessage({ value });
    } catch (error) {
      parentPort!.postMessage({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
);
