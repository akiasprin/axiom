import path from "node:path";
import { isWritablePermission } from "@axiom/core";
import { dockerDefaults, dockerWorkspaceAlias } from "@axiom/settings";
import { flowRecord, type FlowSnapshot } from "../flow/state.ts";
import {
  checkStorage,
  contains,
  getGitObjectFormat,
  getGitObjectType,
  privateFile,
  requireDirectory,
  resolveGitDirs,
  resolveLinkedWorktreeAdmin,
  verifyGitDirLayout,
} from "../flow/worktree_git_base.ts";
import { WorktreeGitJobs } from "../flow/worktree_git_jobs.ts";
import {
  activeWorktree,
  checkWorktreeRepository,
  resolveWorktreeStorageRoot,
  text,
} from "../flow/worktree_helpers.ts";
import type { SessionStore } from "./session.ts";

/** Local request provenance. Reading a file still requires current authorization. */
export type ReplyWorkspace =
  | {
      version: 1;
      kind: "workspace";
      roots: { path: string; identity: string }[];
    }
  | {
      version: 1;
      kind: "worktree";
      flowId: string;
      repository: string;
      checkout: string;
    }
  | { version: 1; kind: "unavailable" };

type ReplyWorktree = Extract<ReplyWorkspace, { kind: "worktree" }>;

function validPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    path.isAbsolute(value) &&
    path.resolve(value) === value &&
    !/[\x00-\x1f\x7f-\x9f]/.test(value)
  );
}

// Persistent root identity must never embed volatile OS device/inode numbers
// that change across macOS APFS reboots or Docker remounts.
export function replyRootIdentity(root: string): string {
  requireDirectory(root);
  if (
    process.env.AXIOM_VIRTUALIZED === "1" &&
    path.dirname(root) === dockerDefaults.guestWorkspaceRoot &&
    /^[a-f0-9]{24}$/.test(path.basename(root))
  )
    return `mount:${path.basename(root)}`;
  return `path:${dockerWorkspaceAlias(root)}`;
}

/** Replay must not depend on which directories are mounted or connected today. */
export function parseReplyWorkspace(value: unknown): ReplyWorkspace {
  if (flowRecord(value) && value.version === 1) {
    if (
      value.kind === "workspace" &&
      Array.isArray(value.roots) &&
      value.roots.length > 0 &&
      value.roots.every(
        (root) =>
          flowRecord(root) &&
          validPath(root.path) &&
          typeof root.identity === "string" &&
          /^(?:mount|path):[a-f0-9]{24}$/.test(root.identity),
      ) &&
      new Set(value.roots.map((root) => root.path)).size === value.roots.length
    )
      return {
        version: 1,
        kind: "workspace",
        roots: value.roots.map(({ path, identity }) => ({ path, identity })),
      };
    if (
      value.kind === "worktree" &&
      typeof value.flowId === "string" &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.flowId) &&
      validPath(value.repository) &&
      validPath(value.checkout)
    )
      return {
        version: 1,
        kind: "worktree",
        flowId: value.flowId,
        repository: value.repository,
        checkout: value.checkout,
      };
  }
  return { version: 1, kind: "unavailable" };
}

const readableStates = new Set([
  "work",
  "choose_exit",
  "confirm_discard",
  "retained",
  "merged",
]);

export function readableReplyWorktree(
  session: SessionStore,
  snapshot: FlowSnapshot,
) {
  if (
    !isWritablePermission(session.header.permission) ||
    snapshot.definition !== "worktree" ||
    (snapshot.version !== 1 && snapshot.version !== 2) ||
    !readableStates.has(snapshot.state) ||
    (snapshot.data.storage_base !== undefined &&
      !validPath(snapshot.data.storage_base)) ||
    snapshot.pending?.kind === "action" ||
    snapshot.lastEvent === "cleaned" ||
    snapshot.lastEvent === "cleanup_failed"
  )
    return;
  const source = parseReplyWorkspace({
    version: 1,
    kind: "worktree",
    flowId: snapshot.id,
    repository: snapshot.data.repository,
    checkout: snapshot.data.checkout,
  });
  if (source.kind === "worktree" && text(snapshot.data, "base")) return source;
}

function worktreeLocation(session: SessionStore, snapshot: FlowSnapshot) {
  const source = readableReplyWorktree(session, snapshot);
  if (!source) return;
  const base = text(snapshot.data, "base");
  const storage = resolveWorktreeStorageRoot(session, snapshot);
  if (!base || source.checkout !== path.join(storage, "checkout")) return;
  checkWorktreeRepository(session, snapshot, source.repository);
  requireDirectory(source.repository);
  requireDirectory(source.checkout);
  return { source, storage, base };
}

/** Capture the effective tool roots before the model can change the Flow. */
export function captureReplyWorkspace(
  session: SessionStore,
  roots: readonly string[],
): ReplyWorkspace {
  try {
    const active = activeWorktree(session);
    if (active) {
      const location = worktreeLocation(session, active);
      if (
        location &&
        roots.length === 1 &&
        roots[0] === location.source.checkout
      )
        return location.source;
    } else if (roots.every((root) => session.connectedDirs.includes(root))) {
      return parseReplyWorkspace({
        version: 1,
        kind: "workspace",
        roots: roots.map((path) => ({
          path,
          identity: replyRootIdentity(path),
        })),
      });
    }
  } catch {
    // An unreadable Flow journal or missing checkout cannot establish provenance.
  }
  return { version: 1, kind: "unavailable" };
}

const jobs = new WorktreeGitJobs();

/** Reopen only the original Flow's existing storage, including a kept checkout. */
export async function verifyReplyWorktree(
  session: SessionStore,
  source: ReplyWorktree,
): Promise<boolean> {
  try {
    const journal = session.getFlowJournal();
    const snapshot = journal.get(source.flowId);
    if (!snapshot || source.version !== 1 || source.kind !== "worktree")
      return false;
    const location = worktreeLocation(session, snapshot);
    if (
      !location ||
      location.source.repository !== source.repository ||
      location.source.checkout !== source.checkout
    )
      return false;
    const verified = await jobs.run(
      source.repository,
      location.storage,
      "verifyCheckout",
      source.checkout,
      location.base,
    );
    return verified && journal.get(snapshot.id)?.revision === snapshot.revision;
  } catch {
    return false;
  }
}

export interface MappedWorktreeMounts {
  guestRepository: string;
  hostRepository: string;
  guestStateDir: string;
  hostStateDir: string;
}

function mapGuestToHostPath(
  mounts: MappedWorktreeMounts,
  guestPath: string,
): string | undefined {
  if (contains(mounts.guestRepository, guestPath)) {
    const rel = path.posix.relative(mounts.guestRepository, guestPath);
    return rel
      ? path.join(mounts.hostRepository, ...rel.split("/"))
      : mounts.hostRepository;
  }
  if (contains(mounts.guestStateDir, guestPath)) {
    const rel = path.posix.relative(mounts.guestStateDir, guestPath);
    return rel
      ? path.join(mounts.hostStateDir, ...rel.split("/"))
      : mounts.hostStateDir;
  }
  return undefined;
}

/**
 * Verify a stopped Docker worktree directly on the host by translating its
 * container mount paths (`/workspace/<alias>` and `/axiom-state`) back to the
 * authorized host directories—without launching a verification container.
 */
export function verifyMappedReplyWorktree(
  session: SessionStore,
  source: ReplyWorktree,
  mounts: MappedWorktreeMounts,
): boolean {
  try {
    if (
      source.version !== 1 ||
      source.kind !== "worktree" ||
      source.repository !== mounts.guestRepository ||
      !session.connectedDirs.includes(mounts.guestRepository)
    )
      return false;
    const journal = session.getFlowJournal();
    const snapshot = journal.get(source.flowId);
    if (!snapshot) return false;
    const binding = readableReplyWorktree(session, snapshot);
    if (
      !binding ||
      binding.repository !== source.repository ||
      binding.checkout !== source.checkout
    )
      return false;
    const base = text(snapshot.data, "base");
    if (!base) return false;
    const standard = path.posix.join(
      mounts.guestStateDir,
      `${path.basename(session.filePath)}.flow-data`,
    );
    const storageBase = snapshot.data.storage_base ?? standard;
    if (
      typeof storageBase !== "string" ||
      (storageBase !== standard &&
        !session.getWorktreeDirHistory().has(storageBase)) ||
      !contains(mounts.guestStateDir, storageBase)
    )
      return false;
    const guestStorage = path.posix.join(storageBase, snapshot.id);
    const guestCheckout = path.posix.join(guestStorage, "checkout");
    if (guestCheckout !== source.checkout) return false;

    const hostStorage = mapGuestToHostPath(mounts, guestStorage);
    const hostCheckout = mapGuestToHostPath(mounts, guestCheckout);
    if (
      !hostStorage ||
      !hostCheckout ||
      hostCheckout !== path.join(hostStorage, "checkout")
    )
      return false;

    const { gitDir, commonDir } = resolveGitDirs(mounts.hostRepository, {
      containWithin: mounts.hostRepository,
    });
    verifyGitDirLayout(gitDir, commonDir);
    requireDirectory(hostStorage);
    requireDirectory(hostCheckout);
    checkStorage(hostStorage, mounts.guestRepository);

    const hostAdmin = resolveLinkedWorktreeAdmin({
      checkout: hostCheckout,
      commonDir,
      guestCheckout,
      mapGuestToHost: (guestPath) => mapGuestToHostPath(mounts, guestPath),
    });
    const headRaw = privateFile(path.join(hostAdmin, "HEAD")).trim();
    if (!headRaw) return false;

    const format = getGitObjectFormat(mounts.hostRepository, gitDir);
    if (
      getGitObjectType(mounts.hostRepository, gitDir, base, format) !== "commit"
    )
      return false;

    return journal.get(snapshot.id)?.revision === snapshot.revision;
  } catch {
    return false;
  }
}
