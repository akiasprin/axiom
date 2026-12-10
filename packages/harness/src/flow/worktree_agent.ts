import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { isWritablePermission, type AgentTool } from "@axiom/core";
import type { AgentFlowControls } from "../agent/agent_types.ts";
import type { SessionStore } from "../session/session.ts";
import {
  activeWorktree,
  resolveWorktreeStorageRoot,
  WorktreeFlow,
} from "./worktree.ts";
import type { WorktreeCoordinator } from "./worktree_coordinator.ts";
import {
  entryStates,
  errorMessage,
  recordCheckoutVerification,
  shortBranch,
  text,
} from "./worktree_helpers.ts";
import { resolveExecCommandAccess } from "../tools/command/exec_command.ts";
import type { FlowInteractions, FlowRunResult } from "./runtime.ts";
import type { FlowSnapshot } from "./state.ts";

const statusTool = "worktree_flow_status";
const coordToolNames = new Set([
  "worktree_sync",
  "worktree_ready",
  "worktree_inbox",
  "worktree_integrate",
  "worktree_notify",
]);
const controlTools = new Set([statusTool]);
const readTools = new Set([
  "read",
  "list_dir",
  "grep",
  "view_image",
  "web_fetch",
  "skill_load",
  "skill_read",
  "update_plan",
  "get_plan",
  "request_user_input",
  "get_graph",
  "wait_graph",
  "cancel_graph",
  "exec_status",
  "exec_read_output",
  "exec_wait",
  "exec_stop",
  "exec_cancel",
]);
const noArgs = { type: "object", properties: {}, additionalProperties: false };

const commonDepDirs = ["node_modules", ".venv", "venv"] as const;

function hasGitEntry(dir: string): boolean {
  try {
    const info = lstatSync(path.join(dir, ".git"));
    return info.isDirectory() || (info.isFile() && info.nlink === 1);
  } catch {
    return false;
  }
}

function hasDirectory(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function findMissingWorktreeDeps(
  repository: string,
  checkout: string,
): string[] {
  return commonDepDirs.filter(
    (name) =>
      hasDirectory(path.join(repository, name)) &&
      !hasDirectory(path.join(checkout, name)),
  );
}

function repositoryFor(session: SessionStore): string | undefined {
  const current = activeWorktree(session);
  if (current && typeof current.data.repository === "string")
    return current.data.repository;
  // Requiring a connected repository root avoids granting the model a parent of a connected subdirectory.
  for (const dir of session.connectedDirs ?? []) {
    try {
      const root = realpathSync.native(dir);
      if (hasGitEntry(root)) return root;
    } catch {
      // Ignore inaccessible entries and check remaining connected directories.
    }
  }
  return undefined;
}

export function worktreeUnavailableReason(session: SessionStore): string {
  if (!isWritablePermission(session.header.permission))
    return "Worktree Flow requires a writable (read-write) session.";
  for (const connected of session.connectedDirs) {
    try {
      let dir = realpathSync.native(connected);
      while (true) {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
        if (hasGitEntry(dir))
          return `Connected directory is a subdirectory of Git repository ${dir}. Connect the repository root with /connect ${dir} to use Worktree Flow.`;
      }
    } catch {
      // Check remaining connected directories.
    }
  }
  return "Worktree commands require a writable session rooted at a Git repository.";
}

/** Save the requested entry state before terminal, Bridge or model initialization can be interrupted. */
export function prepareWorktreeEntry(
  session: SessionStore,
  baseHint?: string,
): void {
  if (
    !isWritablePermission(session.header.permission) ||
    activeWorktree(session)
  )
    return;
  const repository = repositoryFor(session);
  if (!repository) return;
  const flow = new WorktreeFlow(session, repository);
  flow.start(baseHint);
}

/** Resolve the canonical Git repository root for a session (anchored to main repository even when in a worktree). */
export function worktreeRepositoryRoot(
  session: SessionStore,
): string | undefined {
  return repositoryFor(session);
}

export function worktreeTaskScope(session: SessionStore): string | undefined {
  const active = activeWorktree(session);
  const checkout = active?.data.checkout;
  if (
    typeof checkout === "string" &&
    active &&
    /^[a-f0-9-]{36}$/.test(active.id)
  ) {
    try {
      const expected = resolveWorktreeStorageRoot(session, active);
      if (
        checkout === path.join(realpathSync.native(expected), "checkout") &&
        realpathSync.native(checkout) === checkout &&
        lstatSync(checkout).isDirectory()
      )
        return checkout;
    } catch {
      return undefined;
    }
  }
}

export type WorktreeFlowResultSource = "command" | "resume";

export interface WorktreeAgentOptions extends FlowInteractions {
  /** Includes command jobs, active graphs and write scopes still held after cancellation. */
  writersBusy?: () => boolean;
  onAccepted?: () => void;
  onResult?: (result: FlowRunResult, source: WorktreeFlowResultSource) => void;
  /** Optional cross-session coordinator uniting main and worktree sessions via SharedBroadcast. */
  coordinator?: WorktreeCoordinator;
}

export type WorktreeCommandAction = "enter" | "discard" | "resume";

interface WorktreeAgentControls extends AgentFlowControls {
  runCommand(action: WorktreeCommandAction, baseHint?: string): Promise<void>;
}

/** Integrate ephemeral detached worktrees and coordination tools with the host and Agent. */
export function createWorktreeAgentControls(
  session: SessionStore,
  options: WorktreeAgentOptions = {},
): WorktreeAgentControls | undefined {
  if (!isWritablePermission(session.header.permission)) return;
  let active = activeWorktree(session);
  if (!active && !options.requestUserInput && !options.coordinator) return;
  const repository = repositoryFor(session);
  if (!repository) {
    if (active)
      throw new Error("The active Worktree Flow repository is unavailable.");
    return;
  }
  const flow = new WorktreeFlow(session, repository);
  let checkoutError: string | undefined;
  let missingDeps: string[] = [];
  const blockedRecoveryHint =
    "Do not retry workspace file, search, or command tools while blocked; explain the error to the user and suggest /worktree resume (after fixing the repository or mount path) or /worktree discard.";
  const verify = (snapshot: FlowSnapshot | undefined) => {
    checkoutError = undefined;
    missingDeps = [];
    if (!snapshot || entryStates.has(snapshot.state)) return;
    try {
      const verified = flow.verifiedCheckout(snapshot);
      if (verified) {
        missingDeps = findMissingWorktreeDeps(repository, verified);
        return verified;
      }
      checkoutError = "The selected worktree could not be verified.";
    } catch (error) {
      checkoutError = `The selected worktree is unavailable. ${errorMessage(error)}`;
    } finally {
      recordCheckoutVerification(session, snapshot.id, checkoutError);
    }
  };
  let checkout = verify(active);

  const updateActive = (snapshot: FlowSnapshot) => {
    active = activeWorktree(session);
    if (!active || active.state === "work") checkout = verify(active);
    options.onState?.(snapshot);
  };
  const busyMessage =
    "Wait for command jobs and task graphs to finish writing before changing worktrees. Cancelled tasks may still be stopping.";
  const requireIdle = () => {
    if (options.writersBusy?.()) throw new Error(busyMessage);
  };
  const interactions: FlowInteractions = {
    ...options,
    onState: updateActive,
    requestUserInput:
      options.requestUserInput &&
      (async (...args) => {
        const answer = await options.requestUserInput!(...args);
        if (answer.status === "answered") requireIdle();
        return answer;
      }),
  };
  const continueFrom = async (
    snapshot: FlowSnapshot,
    source: WorktreeFlowResultSource,
    accepted = false,
  ) => {
    requireIdle();
    if (!accepted) options.onAccepted?.();
    let result: FlowRunResult;
    try {
      result = await flow.runner.run(snapshot.id, interactions);
    } finally {
      updateActive(flow.runner.get(snapshot.id));
    }
    options.onResult?.(result, source);
    return result;
  };

  const tools: AgentTool<any>[] = [
    {
      name: statusTool,
      description:
        "Read the active Worktree Flow stage, repository, checkout path, branch, base commit, and local commit count.",
      parameters: noArgs,
      parallelSafe: true,
      async execute() {
        if (!active) return { content: "There is no active Worktree Flow." };
        const { state, data, detail } = active;
        const liveStatus =
          checkout && !checkoutError
            ? await flow.checkoutStatus(active)
            : undefined;
        return {
          content: JSON.stringify({
            state,
            detail,
            ...(checkoutError
              ? {
                  checkoutError,
                  connectedDirs: [...session.connectedDirs],
                  recoveryHint: blockedRecoveryHint,
                }
              : {}),
            ...(missingDeps.length > 0
              ? { missingDependencies: missingDeps }
              : {}),
            repository: data.repository,
            checkout: data.checkout,
            branch: liveStatus?.branch ?? data.branch,
            base: data.base_ref,
            baseCommit: data.base,
            ...(liveStatus
              ? {
                  head: liveStatus.head,
                  localCommits: liveStatus.localCommits,
                  mergedIntoBase: liveStatus.mergedIntoBase,
                  unmergedCommits: liveStatus.unmergedCommits,
                  dirty: liveStatus.dirty,
                }
              : {}),
            ...(options.coordinator
              ? {
                  coordination: options.coordinator.getCachedSummary(),
                  pendingDeliveries: options.coordinator.listInbox(),
                }
              : {}),
          }),
        };
      },
    },
    ...(options.coordinator
      ? options.coordinator.createTools(
          active?.state === "work" ? "worktree" : "main",
        )
      : []),
  ];

  return {
    async runCommand(action, baseHint) {
      if (action === "discard" && !options.requestUserInput)
        throw new Error(
          "Discarding a worktree requires an interactive session.",
        );
      if (
        action === "resume" &&
        active?.state === "confirm_discard" &&
        !options.requestUserInput
      )
        throw new Error("Resuming deletion requires an interactive session.");
      requireIdle();
      if (action === "resume") {
        if (active && active.state !== "work")
          await continueFrom(active, "resume");
        else if (active) {
          checkout = verify(active);
          options.onState?.(active);
          if (checkoutError) throw new Error(checkoutError);
        }
        return;
      }
      if (action === "enter") {
        if (!active) {
          await continueFrom(flow.start(baseHint, options.signal), "command");
        } else if (entryStates.has(active.state)) {
          await continueFrom(active, "command");
        } else {
          throw new Error(
            "A worktree is already active. Use /worktree ready to deliver to main, /worktree sync to align with main, /worktree branch <name> to promote to a branch, or /worktree discard to remove it.",
          );
        }
        return;
      }
      // action === "discard"
      if (!active || entryStates.has(active.state))
        throw new Error("No active worktree to discard.");
      if (active.state === "work") {
        const next = await flow.discard(active, interactions);
        await continueFrom(next, "command");
      } else if (
        active.state === "confirm_discard" ||
        active.state === "delete_worktree"
      ) {
        await continueFrom(active, "command");
      } else {
        throw new Error(
          "Resume or finish the pending worktree action before discarding it.",
        );
      }
    },
    tools,
    isBarrier: () => false,
    connectedDirs: () =>
      checkout ? [checkout] : active ? [] : session.connectedDirs,
    writableRoot: () => (active?.state === "work" ? checkout : undefined),
    requiresForegroundCommands: () =>
      active !== undefined && active.state !== "work",
    instructions: () => {
      const coordInstructions = options.coordinator?.promptInstructions();
      const withCoord = (base: string) =>
        coordInstructions ? `${base}\n\n${coordInstructions}` : base;
      if (checkoutError)
        return withCoord(
          `${checkoutError} Worktree Flow is still active. Workspace access is blocked until the checkout can be verified. Inspect with ${statusTool}. ${blockedRecoveryHint}`,
        );
      if (active?.state === "work" && checkout) {
        const branch = shortBranch(text(active.data, "branch"));
        const baseRef = shortBranch(text(active.data, "base_ref"));
        const depHint =
          missingDeps.length > 0
            ? ` Note: dependencies present in the main repository (${missingDeps.join(", ")}) are not in this worktree checkout; install them or add them to .worktreeinclude before running local project binaries.`
            : "";
        const coordHint = options.coordinator
          ? " Work optimistically in isolation without interrupting other sessions unless needed. Use worktree_sync to align with committed main changes, worktree_ready only when the user asks to deliver to main (never mutate refs/heads/main directly), and worktree_notify only when brief cross-session communication is genuinely needed."
          : "";
        return withCoord(
          `Worktree Flow is active. The current workspace is the isolated Git worktree at ${checkout}${branch ? ` on branch ${branch}` : " (detached HEAD, zero branch pollution)"}${baseRef ? ` (anchored on ${baseRef})` : ""}, attached to main repository ${repository}. Stay in the worktree across turns while the user continues working—do NOT call worktree_ready automatically after finishing an individual task. To inspect the current Worktree Flow state, call ${statusTool}.${coordHint}${depHint}`,
        );
      }
      if (active)
        return withCoord(
          `Worktree Flow is at ${active.state}. Inspect with ${statusTool}. The user can run /worktree resume to finish the pending action.`,
        );
      return withCoord(
        `Use the current checkout by default (users enter an isolated worktree directly via /worktree).${options.coordinator ? " If the user asks about parallel worktrees or pending deliveries, use worktree_inbox, worktree_integrate (only on explicit user confirmation), or worktree_notify." : ""}`,
      );
    },
    admit(name, args) {
      if (coordToolNames.has(name)) return;
      if (!active || controlTools.has(name)) return;
      if (
        !checkout &&
        (!readTools.has(name) ||
          ["read", "list_dir", "grep", "view_image"].includes(name))
      )
        return checkoutError
          ? `${checkoutError} ${blockedRecoveryHint}`
          : "Finish setting up or resuming the worktree with /worktree resume before accessing files.";
      if (readTools.has(name) || active.state === "work") return;
      if (name === "exec_command") {
        const access = resolveExecCommandAccess(
          args,
          session.header.permission,
        );
        if ("readOnly" in access && access.readOnly) return;
      }
      return "Editing is paused while a worktree decision is pending. Resume with /worktree resume and choose Keep worktree to make changes.";
    },
  };
}
