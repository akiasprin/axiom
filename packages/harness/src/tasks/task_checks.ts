import { realpathSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  isWritablePermission,
  resolvePermissions,
  type PermissionMode,
  type ToolResult,
} from "@axiom/core";
import {
  childTaskVerificationFeedback,
  formatFailedTaskCheck,
} from "../prompts/tasks.ts";
import type { SessionStore } from "../session/session.ts";
import { isAncestor, resolveSafePath } from "../tools/files/fs_utils.ts";
import { toolResultPreview } from "../tools/tool_result_summary.ts";
import {
  readArtifactFileState,
  type TaskArtifactAccess,
} from "./task_acceptance.ts";
import type { TaskAcceptanceEvidence, TaskDefinition } from "./task_graph.ts";

export type CheckAttempt =
  | { revision: string; proof: TaskAcceptanceEvidence["checks"][number] }
  | { revision?: string; error: string };

/**
 * A child's permission follows the parent's current one and never exceeds it.
 * Every child of a bypass-permissions parent inherits it, even with an empty write scope.
 */
export function taskPermission(
  parent: PermissionMode,
  task: Pick<TaskDefinition, "writeScope">,
): PermissionMode {
  if (resolvePermissions(parent).bypassSandbox) return parent;
  return isWritablePermission(parent) && task.writeScope.length
    ? "read-write"
    : "read-only";
}

export function taskConnectedDirs(
  parent: SessionStore,
  task: TaskDefinition,
  flowWorkspaceRoot?: string,
) {
  if (flowWorkspaceRoot) return [flowWorkspaceRoot];
  const parentScratch = realpathSync.native(parent.header.tempDir);
  return task.writeScope.some((allowed) => isAncestor(parentScratch, allowed))
    ? [...parent.connectedDirs, parent.header.tempDir]
    : parent.connectedDirs;
}

export function taskArtifactAccess(
  parent: SessionStore,
  task: TaskDefinition,
  childScratch: string,
  flowWorkspaceRoot?: string,
): TaskArtifactAccess {
  const sourceScope = {
    connectedDirs: flowWorkspaceRoot
      ? [flowWorkspaceRoot]
      : parent.connectedDirs,
    tempDir: parent.header.tempDir,
  };
  const copies = new Map<string, string>();
  if (!task.artifactInputs?.length) return { sourceScope, copies };
  const parentScratch = realpathSync.native(parent.header.tempDir);
  for (const [index, input] of (task.artifactInputs ?? []).entries()) {
    let canonicalPath = input.path;
    try {
      canonicalPath = resolveSafePath(sourceScope, input.path).canonicalPath;
    } catch {
      // Acceptance verification reports an unavailable or out-of-scope source.
    }
    if (
      isAncestor(parent.header.tempDir, input.path) ||
      isAncestor(parentScratch, canonicalPath)
    )
      copies.set(
        input.path,
        path.join(
          childScratch,
          "artifact-inputs",
          String(index + 1),
          path.basename(input.path),
        ),
      );
  }
  return { sourceScope, copies };
}

export function taskArtifactPaths(
  task: TaskDefinition,
  { copies }: TaskArtifactAccess,
): string[] {
  return (task.artifactInputs ?? []).map(
    ({ path }) => copies.get(path) ?? path,
  );
}

export async function copyTaskArtifactInputs(
  task: TaskDefinition,
  { sourceScope, copies }: TaskArtifactAccess,
  signal: AbortSignal,
): Promise<void> {
  for (const input of task.artifactInputs ?? []) {
    const copyPath = copies.get(input.path);
    if (!copyPath) continue;
    await mkdir(path.dirname(copyPath), { recursive: true, mode: 0o700 });
    try {
      const source = await readArtifactFileState(
        sourceScope,
        input.path,
        signal,
        { copyPath },
      );
      if (source.revision !== input.revision)
        throw new Error(
          `Expected ${input.revision}, found ${source.revision}.`,
        );
    } catch (error) {
      await rm(copyPath, { force: true });
      signal.throwIfAborted();
      throw new Error(
        `Could not stage artifact input ${JSON.stringify(input.path)}. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export function taskCheckExclusions(
  parent: SessionStore,
  childScratch: string,
) {
  const sessionsDir = realpathSync.native(path.dirname(parent.filePath));
  return new Set([
    realpathSync.native(parent.filePath),
    path.join(sessionsDir, ".agents"),
    path.join(sessionsDir, ".changes"),
    childScratch,
  ]);
}

export function taskCheckArgs(
  command: string,
  cwd: string,
  directShell: boolean,
) {
  return {
    command,
    cwd,
    ...(directShell ? {} : { workspace_access: "read_only" as const }),
  };
}

export async function observeTaskCheck(
  { command, cwd, callId }: { command: string; cwd: string; callId?: string },
  captureRevision: () => Promise<string>,
  cwdStillMatches: () => boolean,
  execute: () => ToolResult | Promise<ToolResult>,
): Promise<{ result: ToolResult; attempt: CheckAttempt }> {
  const before = await captureRevision().then(
    (revision) => ({ revision }),
    (error: unknown) => ({
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  const sameCwd = cwdStillMatches();
  const result = await execute();
  const exitCode = result.meta?.exitCode;
  if (
    result.isError ||
    exitCode !== 0 ||
    !callId ||
    result.meta?.outputHeldOpen
  ) {
    const reason =
      typeof exitCode === "number" && exitCode !== 0
        ? formatFailedTaskCheck(exitCode)
        : childTaskVerificationFeedback.incompleteCheck;
    // The runner's status line and notes explain timeouts and held-open output.
    const output = toolResultPreview(result);
    return {
      result,
      attempt: {
        revision: "revision" in before ? before.revision : undefined,
        error: output ? `${reason}\n${output}` : reason,
      },
    };
  }
  if ("error" in before) return { result, attempt: { error: before.error } };
  try {
    const after = await captureRevision();
    if (sameCwd && cwdStillMatches() && before.revision === after)
      return {
        result,
        attempt: {
          revision: after,
          proof: { command, cwd, callId, exitCode: 0, revision: after },
        },
      };
  } catch (error) {
    return {
      result,
      attempt: {
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
  return {
    result,
    attempt: { error: childTaskVerificationFeedback.changedDuringCheck },
  };
}
