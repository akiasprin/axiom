import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  resolvePermissions,
  ToolRegistry,
  type FileAccessMode,
} from "@axiom/core";
import { taskGraphDefaults } from "@axiom/settings";
import type { WorkspaceChanges } from "../changes/workspace_changes.ts";
import { childTaskVerificationFeedback } from "../prompts/tasks.ts";
import { SessionStore } from "../session/session.ts";
import {
  createExecCommandTool,
  supportsCommandExecution,
} from "../tools/command/exec_command.ts";
import { resolveSafePath } from "../tools/files/fs_utils.ts";
import {
  captureTaskAcceptance,
  readRequiredArtifacts,
} from "./task_acceptance.ts";
import {
  observeTaskCheck,
  taskArtifactAccess,
  taskArtifactPaths,
  taskCheckArgs,
  taskCheckExclusions,
  taskConnectedDirs,
  taskPermission,
} from "./task_checks.ts";
import type {
  TaskAcceptanceEvidence,
  TaskCheck,
  TaskNode,
  TaskVerification,
  TaskVerifier,
} from "./task_graph.ts";
import { childTaskSessionPath } from "./task_session_path.ts";

function compareArtifacts(
  task: TaskNode,
  artifacts: TaskAcceptanceEvidence["artifacts"],
) {
  return artifacts.map((artifact) => ({
    ...artifact,
    changed:
      task.evidence?.artifacts.find(({ path }) => path === artifact.path)
        ?.revision !== artifact.revision,
  }));
}

export function createTaskVerifier({
  parent,
  virtualized = false,
  virtualizedBoundary,
  workspaceChanges,
  getFlowWorkspaceRoot,
}: {
  parent: SessionStore;
  virtualized?: boolean;
  /** File access the virtualized environment enforces by itself. */
  virtualizedBoundary?: FileAccessMode;
  workspaceChanges?: WorkspaceChanges;
  getFlowWorkspaceRoot?: () => string | undefined;
}): TaskVerifier {
  return async (graph, task, turn, signal, reserveWriteScope) => {
    const flowWorkspaceRoot = getFlowWorkspaceRoot?.();
    const connectedDirs = taskConnectedDirs(parent, task, flowWorkspaceRoot);
    const requiredChecks = task.requiredChecks ?? [];
    if (!requiredChecks.length) {
      const artifacts = await readRequiredArtifacts(
        { connectedDirs, tempDir: parent.header.tempDir },
        task,
        signal,
      );
      return {
        verification: {
          artifacts: compareArtifacts(task, artifacts),
          checks: [],
        },
        checks: [],
      };
    }
    const child = SessionStore.open(
      childTaskSessionPath(parent, graph.id, task.id, task.retryId),
      {
        sessionsDir: path.dirname(parent.filePath),
        repair: false,
      },
    );
    const permission = taskPermission(parent.header.permission, task);
    const directShell =
      virtualized || resolvePermissions(permission).bypassSandbox;
    const scope = { connectedDirs, tempDir: child.header.tempDir };
    const artifactAccess = taskArtifactAccess(
      parent,
      task,
      realpathSync.native(scope.tempDir),
      flowWorkspaceRoot,
    );
    const excluded = taskCheckExclusions(
      parent,
      realpathSync.native(scope.tempDir),
    );
    const capture = (checks: readonly TaskCheck[] = requiredChecks) =>
      captureTaskAcceptance(
        scope,
        task,
        excluded,
        checks,
        virtualized,
        signal,
        artifactAccess,
      );
    const current = await capture();
    const results: TaskVerification["checks"] = [];
    const proofs = new Map<
      TaskCheck,
      TaskAcceptanceEvidence["checks"][number]
    >();
    let reran = false;
    const registry = new ToolRegistry();
    if (supportsCommandExecution(virtualized, permission))
      registry.register(
        createExecCommandTool(
          permission,
          virtualized,
          taskArtifactPaths(task, artifactAccess),
          undefined,
          false,
          undefined,
          virtualizedBoundary,
        ),
      );
    for (const [index, check] of requiredChecks.entries()) {
      signal?.throwIfAborted();
      const inputError = current.errors.get(check);
      if (inputError !== undefined) {
        results.push({
          index,
          status: "failed",
          error: inputError.slice(0, taskGraphDefaults.maxErrorPreviewChars),
        });
        continue;
      }
      const cwd = check.cwd ?? connectedDirs[0]!;
      const proof = task.evidence?.checks.find(
        (entry) => entry.command === check.command && entry.cwd === cwd,
      );
      if (proof?.revision && proof.revision === current.revisions.get(check)) {
        proofs.set(check, proof);
        results.push({ index, status: "reused", callId: proof.callId });
        continue;
      }
      if (!registry.has("exec_command")) {
        results.push({
          index,
          status: "failed",
          error: "Command verification is unavailable in this runtime.",
        });
        continue;
      }
      if (virtualized && !reserveWriteScope()) {
        results.push({
          index,
          status: "deferred",
          error:
            "An overlapping task owns this write scope. Retry verification after it settles.",
        });
        continue;
      }
      reran = true;
      const args = taskCheckArgs(check.command, cwd, directShell);
      const callId = randomUUID();
      const { result, attempt } = await observeTaskCheck(
        { command: check.command, cwd, callId },
        async () => {
          const state = await capture([check]);
          const error = state.errors.get(check);
          if (error !== undefined) throw new Error(error);
          return state.revisions.get(check)!;
        },
        () => resolveSafePath(scope, cwd).canonicalPath === cwd,
        async () =>
          (
            await registry.execute("exec_command", JSON.stringify(args), {
              ...scope,
              flowWorkspaceRoot,
              callId,
              turn,
              signal,
            })
          ).result,
      );
      await workspaceChanges?.record("exec_command", args, result);
      parent.appendTaskCheck({
        turn,
        callId,
        command: check.command,
        cwd,
        result,
        ...("error" in attempt ? { verificationError: attempt.error } : {}),
      });
      if ("error" in attempt)
        results.push({
          index,
          status: "failed",
          callId,
          error: attempt.error.slice(0, taskGraphDefaults.maxErrorPreviewChars),
        });
      else {
        proofs.set(check, attempt.proof);
        results.push({ index, status: "rerun", callId });
      }
    }
    const final = reran ? await capture() : current;
    for (const [index, check] of requiredChecks.entries()) {
      const proof = proofs.get(check);
      if (proof && proof.revision !== final.revisions.get(check)) {
        proofs.delete(check);
        results[index] = {
          index,
          status: "failed",
          callId: proof.callId,
          error: (
            final.errors.get(check) ??
            childTaskVerificationFeedback.changedDuringVerification
          ).slice(0, taskGraphDefaults.maxErrorPreviewChars),
        };
      }
    }
    return {
      verification: {
        checks: results,
        artifacts: compareArtifacts(task, final.artifacts),
      },
      checks: [...proofs.values()],
    };
  };
}
