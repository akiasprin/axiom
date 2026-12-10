import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isWritablePermission, type UserInputQuestion } from "@axiom/core";
import {
  flowRecord,
  type FlowData,
  type FlowQuestion,
  type FlowSnapshot,
  type FlowTransition,
} from "./state.ts";
import { readCheckoutChanges, type WorktreeChanges } from "./worktree_git.ts";
import { isFlowRunning } from "./runtime.ts";
import { branchPrefix, contains, entry, key } from "./worktree_git_base.ts";
import type { WorktreeCoordSummary } from "./worktree_coordinator.ts";
import type { SessionStore } from "../session/session.ts";

export { branchPrefix, key };

export function shortBranch(ref: string): string {
  return ref.replace(branchPrefix, "");
}

export function text(data: FlowData, name: string): string {
  const value = data[name];
  return typeof value === "string" ? value : "";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function line(value: string, max: number): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .slice(0, max);
}

export interface Choice {
  id: string;
  label: string;
  description: string;
  result: FlowTransition;
  recommended?: boolean;
}

export function question(
  id: string,
  header: string,
  wording: string,
  choices: Choice[],
  searchKey?: string,
  presentation?: UserInputQuestion["presentation"],
): FlowQuestion {
  const options: UserInputQuestion["options"] = choices.map(
    ({ id, label, description, recommended }) => ({
      id,
      label: line(label, 120),
      description: line(description, 400),
      ...(recommended ? { recommended } : {}),
    }),
  );
  return {
    question: {
      id,
      header,
      question: line(wording, 600),
      options,
      ...(presentation ? { presentation } : {}),
    },
    options: Object.fromEntries(choices.map(({ id, result }) => [id, result])),
    ...(searchKey ? { searchKey } : {}),
  };
}

export interface WorktreeDocket {
  title: string;
  stage: string;
  status: string;
  detail?: string;
  presentation: WorktreePresentation;
}

export interface WorktreePresentation {
  id: string;
  revision: number;
  stage: "setup" | "work" | "exit";
  status: "active" | "checking" | "waiting" | "paused" | "blocked";
  summary: string;
  repository: string;
  directory: string;
  customDirectory: boolean;
  checkout?: string;
  branch?: string;
  base?: string;
  baseCommit?: string;
  question?: string;
  primaryAction: {
    id: "ready" | "resume" | "finish" | "review" | "status" | "busy";
    label: string;
  };
  actions: ("status" | "changes" | "discard")[];
  blockedReason?: string;
  changes?: {
    files: number;
    added: number;
    removed: number;
    localCommits?: number;
  };
  coordination?: WorktreeCoordSummary;
}

// Remember verification failures for the active session only. A saved session
// may be opened on a host with different filesystem paths (e.g. Docker).
const checkoutErrors = new WeakMap<
  SessionStore,
  { id: string; reason: string }
>();
export function recordCheckoutVerification(
  session: SessionStore,
  id: string,
  reason?: string,
) {
  if (reason) checkoutErrors.set(session, { id, reason });
  else checkoutErrors.delete(session);
}

function presentWorktree(
  session: SessionStore,
  active: FlowSnapshot,
  stage: WorktreePresentation["stage"],
  label: string,
): WorktreePresentation {
  const { data, state, pending } = active;
  const checkout = text(data, "checkout") || undefined;
  const branch = shortBranch(text(data, "branch")) || undefined;
  const base =
    shortBranch(text(data, "base_ref")).replace(/^refs\/tags\//, "tag ") ||
    text(data, "base").slice(0, 12) ||
    undefined;
  const failure = checkoutErrors.get(session);
  const unavailable =
    stage === "work" && failure?.id === active.id ? failure.reason : undefined;
  const blocked = Boolean(unavailable) || state === "entry_blocked";
  const decision =
    pending?.kind === "question" ? pending.prompt.question : undefined;
  const live = isFlowRunning(session.getFlowJournal(), active.id);
  const paused = stage !== "work" && !live;
  const status = paused
    ? "paused"
    : blocked
      ? "blocked"
      : decision
        ? "waiting"
        : stage === "work"
          ? "active"
          : "checking";
  const actions: WorktreePresentation["actions"] = ["status"];
  if (
    checkout &&
    stage !== "setup" &&
    !unavailable &&
    state !== "delete_worktree" &&
    state !== "clean_integrated" &&
    state !== "clean_merged"
  )
    actions.push("changes");
  if (stage === "work" && checkout && !unavailable) actions.push("discard");
  const summary = unavailable
    ? "Workspace unavailable"
    : paused
      ? stage === "setup"
        ? "Setup paused"
        : "Exit paused"
      : stage === "work"
        ? branch
          ? `On ${branch}`
          : "Working in isolation"
        : label;
  const primaryAction: WorktreePresentation["primaryAction"] = unavailable
    ? { id: "resume", label: "Verify workspace" }
    : paused
      ? { id: "resume", label: "Resume" }
      : decision
        ? { id: "review", label }
        : stage === "work"
          ? { id: "ready", label: "Send to main" }
          : {
              id: "busy",
              label:
                stage === "setup"
                  ? "Creating…"
                  : state === "clean_integrated"
                    ? "Cleaning…"
                    : "Deleting…",
            };
  const directory = session.getWorktreeDir();
  const stats =
    state === "confirm_discard" && pending?.kind === "question"
      ? pending.prompt.options.discard?.data?.discard_summary
      : null;
  const changes =
    flowRecord(stats) &&
    typeof stats.files === "number" &&
    typeof stats.added === "number" &&
    typeof stats.removed === "number"
      ? {
          files: stats.files,
          added: stats.added,
          removed: stats.removed,
          localCommits:
            typeof stats.local_commits === "number"
              ? stats.local_commits
              : undefined,
        }
      : undefined;
  return {
    changes,
    id: active.id,
    revision: active.revision,
    stage,
    status,
    summary,
    repository: text(data, "repository"),
    directory: directory ?? `${session.filePath}.flow-data`,
    customDirectory: Boolean(directory),
    checkout,
    branch,
    base,
    baseCommit: text(data, "base") || undefined,
    question: decision?.id,
    primaryAction,
    actions,
    blockedReason: blocked
      ? unavailable || active.detail || decision?.question || label
      : undefined,
  };
}

export const entryStates = new Set([
  "choose_entry",
  "provision",
  "entry_blocked",
]);
export const stateLabels: Record<string, string> = {
  choose_entry: "Choose workspace",
  provision: "Creating workspace",
  entry_blocked: "Review setup",
  work: "Working in isolation",
  choose_exit: "Exit worktree",
  clean_integrated: "Cleaning up worktree",
  clean_merged: "Cleaning up worktree",
  confirm_discard: "Review deletion",
  delete_worktree: "Deleting worktree",
};

export function readWorktreeDocket(
  session: SessionStore,
  coordination?: WorktreeCoordSummary,
): WorktreeDocket | undefined {
  const active = activeWorktree(session);
  if (!active) return undefined;
  const status = Object.hasOwn(stateLabels, active.state)
    ? stateLabels[active.state]!
    : "Review workspace";
  const stage =
    active.state === "work"
      ? "Work"
      : entryStates.has(active.state)
        ? "Setup"
        : "Exit";
  const branch = shortBranch(text(active.data, "branch"));
  const detail =
    (active.detail ?? (branch || text(active.data, "base_ref"))) || undefined;
  const presentation = presentWorktree(
    session,
    active,
    stage === "Work" ? "work" : stage === "Setup" ? "setup" : "exit",
    status,
  );
  if (coordination) presentation.coordination = coordination;
  return {
    title: "Worktree Flow",
    stage,
    status,
    detail: detail || undefined,
    presentation,
  };
}

function canonicalizeWorktreeBase(target: string): string {
  const resolved = path.resolve(target);
  const missing: string[] = [];
  let current = resolved;
  while (!entry(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  if (missing.length === 0) {
    let real: string;
    try {
      real = realpathSync.native(current);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "ENOENT" &&
        lstatSync(current).isSymbolicLink()
      )
        throw new Error(
          `Worktree directory path is a broken symlink: '${target}'.`,
        );
      throw error;
    }
    if (!lstatSync(real).isDirectory())
      throw new Error(
        `Worktree directory path exists and is not a directory: '${target}'.`,
      );
    return real;
  }
  const realAncestor = realpathSync.native(current);
  if (!lstatSync(realAncestor).isDirectory())
    throw new Error(`Parent path is not a directory: '${current}'.`);
  return path.join(realAncestor, ...missing);
}

export function resolveWorktreeDir(
  session: SessionStore,
  input: string,
): string {
  const trimmed = input.trim();
  if (!trimmed || /[\x00-\x1f\x7f-\x9f]/.test(trimmed))
    throw new Error("Enter a valid directory path.");
  const expanded =
    trimmed === "~"
      ? homedir()
      : trimmed.startsWith("~/")
        ? path.join(homedir(), trimmed.slice(2))
        : trimmed;
  if (!path.isAbsolute(expanded) && session.connectedDirs.length > 1)
    throw new Error(
      "Use an absolute directory path or ~/ when multiple directories are connected.",
    );
  const resolved = path.isAbsolute(expanded)
    ? expanded
    : path.resolve(session.connectedDirs[0]!, expanded);
  const canonical = canonicalizeWorktreeBase(resolved);
  if (/[\x00-\x1f\x7f-\x9f]/.test(canonical))
    throw new Error("Worktree directory name contains control characters.");
  for (const dir of session.connectedDirs) {
    const connected = realpathSync.native(dir);
    if (contains(connected, canonical) || contains(canonical, connected))
      throw new Error(
        `Worktree directory '${canonical}' cannot overlap connected workspace '${connected}'.`,
      );
  }
  return canonical;
}

export function checkWorktreeOverlap(
  session: SessionStore,
  directory: string,
): void {
  const configured = session.getWorktreeDir();
  if (!configured) return;
  const connected = realpathSync.native(directory);
  if (contains(connected, configured) || contains(configured, connected))
    throw new Error(
      `Connected directory '${connected}' cannot overlap worktree directory '${configured}'.`,
    );
}

export function resolveWorktreeStorageRoot(
  session: SessionStore,
  snapshot: FlowSnapshot,
): string {
  if (!/^[a-f0-9-]{36}$/.test(snapshot.id))
    throw new Error("Invalid Worktree Flow instance identity.");
  const defaultBase = `${session.filePath}.flow-data`;
  const recorded = text(snapshot.data, "storage_base");
  if (!recorded || recorded === defaultBase)
    return path.join(defaultBase, snapshot.id);
  if (session.getWorktreeDirHistory().has(recorded))
    return path.join(recorded, snapshot.id);
  // Older sessions recorded the spelling of the sessions directory. Only
  // accept aliases of this exact session's default, never a redirected base.
  if (
    path.isAbsolute(recorded) &&
    path.basename(recorded) === path.basename(defaultBase)
  ) {
    try {
      if (
        realpathSync.native(path.dirname(recorded)) ===
        path.dirname(defaultBase)
      )
        return path.join(defaultBase, snapshot.id);
    } catch {
      // An unavailable alias cannot establish ownership.
    }
  }
  throw new Error(
    "Worktree Flow storage directory is not authorized for this session.",
  );
}

const terminalStates = new Set([
  "merged",
  "current_checkout",
  "abandoned",
  "retained",
]);

export function activeWorktree(
  session: SessionStore,
): FlowSnapshot | undefined {
  const records = session.getFlowJournal?.().list();
  return records?.findLast(
    (snapshot) =>
      snapshot.definition === "worktree" && !terminalStates.has(snapshot.state),
  );
}

export function checkWorktreeRepository(
  session: SessionStore,
  snapshot: FlowSnapshot,
  repository: string,
): void {
  if (
    text(snapshot.data, "repository") !== repository ||
    !/^[a-f0-9-]{36}$/.test(snapshot.id)
  )
    throw new Error("Worktree Flow repository or instance identity changed.");
  if (
    !session.connectedDirs.some((dir) =>
      contains(realpathSync.native(dir), repository),
    )
  )
    throw new Error(
      "The Worktree Flow repository is outside the session's connected directories.",
    );
}

// TUI, attach and Bridge can ask for the same checkout at the same time. Only
// share work in flight, so reopening the panel always picks up fresh shell edits.
const pendingChanges = new WeakMap<
  SessionStore,
  {
    flowId: string;
    revision: number;
    result: Promise<WorktreeChanges | undefined>;
  }
>();

export async function readWorktreeChanges(
  session: SessionStore,
): Promise<WorktreeChanges | undefined> {
  const active = activeWorktree(session);
  if (
    !active ||
    entryStates.has(active.state) ||
    !isWritablePermission(session.header.permission)
  )
    return undefined;
  const checkout = text(active.data, "checkout");
  const base = text(active.data, "base");
  if (!checkout || !base) return undefined;
  let repository: string;
  let storageRoot: string;
  try {
    repository = realpathSync.native(text(active.data, "repository"));
    checkWorktreeRepository(session, active, repository);
    storageRoot = resolveWorktreeStorageRoot(session, active);
  } catch {
    return undefined;
  }
  const pending = pendingChanges.get(session);
  if (pending?.flowId === active.id && pending.revision === active.revision)
    return pending.result;
  const result = readCheckoutChanges({
    repository,
    storageRoot,
    flowId: active.id,
    checkout,
    base,
  }).then((changes) => {
    const current = activeWorktree(session);
    return current?.id === active.id && current.revision === active.revision
      ? changes
      : undefined;
  });
  pendingChanges.set(session, {
    flowId: active.id,
    revision: active.revision,
    result,
  });
  try {
    return await result;
  } finally {
    if (pendingChanges.get(session)?.result === result)
      pendingChanges.delete(session);
  }
}
