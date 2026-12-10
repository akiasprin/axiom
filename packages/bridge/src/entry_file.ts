import { lstatSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectImageMime } from "@axiom/core";
import {
  readableReplyWorktree,
  replyRootIdentity,
  sessionArtifactDirectories,
  verifyMappedReplyWorktree,
  verifyReplyWorktree,
  type SessionStore,
  type ReplyWorkspace,
} from "@axiom/harness";
import { readScopedFile, resolveSafePath } from "@axiom/harness/tools";
import {
  bridgeDefaults,
  dockerDefaults,
  dockerWorkspaceAlias,
  imageDefaults,
} from "@axiom/settings";
import { isMarkdownFile } from "./markdown_preview.ts";
import {
  decodeUriComponentSafe,
  parseFileLineTarget,
  stripFileLineSuffix,
} from "./file_link_target.ts";
import type { BridgeEntry } from "./protocol.ts";
import { decodeHTMLStrict } from "entities";

export function parseEntryFileLink(source: string):
  | {
      filePath: string;
      download: boolean;
      line?: number;
      endLine?: number;
      fragment?: string;
    }
  | undefined {
  const decoded = decodeHTMLStrict(source).trim();
  const [destination = ""] = decoded.split("#", 1);
  const downloadSuffix = "?download=1";
  const download = destination.endsWith(downloadSuffix);
  const fileLink = download
    ? destination.slice(0, -downloadSuffix.length)
    : destination;
  if (
    /^(?:https?|mailto|attachment|javascript|vbscript|data|blob):/i.test(
      fileLink,
    )
  )
    return undefined;
  const target = stripFileLineSuffix(fileLink);
  const sandbox = /^sandbox:/i.test(target);
  try {
    const rawPath = /^file:\//i.test(target)
      ? fileURLToPath(target)
      : decodeUriComponentSafe(
          sandbox ? target.slice("sandbox:".length) : target,
        );
    const filePath = stripFileLineSuffix(rawPath);
    if (
      !filePath ||
      (sandbox && !path.isAbsolute(filePath)) ||
      filePath.startsWith("//") ||
      /^[a-z][a-z\d+.-]*:/i.test(filePath) ||
      /[\\\x00-\x1f\x7f]/.test(filePath)
    )
      return undefined;
    const { line, endLine, fragment } = parseFileLineTarget(decoded);
    return {
      filePath,
      download,
      ...(line === undefined ? {} : { line }),
      ...(endLine === undefined ? {} : { endLine }),
      ...(fragment === undefined ? {} : { fragment }),
    };
  } catch {
    return undefined;
  }
}

/**
 * A relative path written inside a Markdown file that the reply links to,
 * resolved against that file's directory like one of the reply's own links.
 */
export function parseDocumentRef(
  source: string,
  ref: unknown,
): string | undefined {
  const document = parseEntryFileLink(source)?.filePath;
  if (
    !document ||
    !isMarkdownFile(document) ||
    typeof ref !== "string" ||
    !ref ||
    path.isAbsolute(ref) ||
    /^[a-z][a-z\d+.-]*:/i.test(ref) ||
    /[\\\x00-\x1f\x7f]/.test(ref)
  )
    return undefined;
  return path.join(path.dirname(document), ref);
}

/** A JS/style/media asset beside an HTML preview, only through its grant route. */
export function parsePreviewAssetRef(
  source: string,
  ref: unknown,
): string | undefined {
  const document = parseEntryFileLink(source)?.filePath;
  if (
    !document ||
    !/\.html?$/i.test(document) ||
    typeof ref !== "string" ||
    !ref ||
    path.isAbsolute(ref) ||
    /^[a-z][a-z\d+.-]*:/i.test(ref) ||
    /[\\\x00-\x1f\x7f]/.test(ref) ||
    ref
      .split("/")
      .some((segment) => !segment || segment === "." || segment === "..")
  )
    return undefined;
  return path.join(path.dirname(document), ref);
}

type Worktree = Extract<ReplyWorkspace, { kind: "worktree" }>;
export interface SavedFileAccess {
  /** Translate only a currently approved, connected root. */
  workspace: (dir: string) => string | undefined;
  docker: boolean;
}

function within(root: string, target: string) {
  return target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Which kind of directory a linked file was found in. */
export type LinkedFileArea =
  "workspace" | "worktree" | "images" | "docs" | "scratch";

function sidecar(session: SessionStore, target: string, docker: boolean) {
  const journal = session.filePath;
  const temp = session.header.tempDir;
  const state = dockerDefaults.guestStateDir;
  const roots: [string, string, LinkedFileArea][] = [];
  if (journal) {
    const parent = path.dirname(journal);
    const source = docker ? state : parent;
    const directories = sessionArtifactDirectories(journal);
    for (const area of ["images", "docs"] as const) {
      const root = directories[area];
      roots.push([path.join(source, path.basename(root)), root, area]);
    }
    if (docker && path.dirname(temp) === path.join(state, ".scratch"))
      roots.push([
        temp,
        path.join(parent, ".scratch", path.basename(temp)),
        "scratch",
      ]);
  }
  if (!docker) {
    // macOS typically spells the parent as /tmp while its real path is /private/tmp.
    // Match both so links using either spelling resolve to the same scratch directory.
    let actual: string | undefined;
    try {
      actual = path.join(
        realpathSync.native(path.dirname(temp)),
        path.basename(temp),
      );
    } catch {
      // Missing scratch parent cannot resolve.
    }
    if (actual) {
      roots.push([temp, actual, "scratch"]);
      if (actual !== temp) roots.push([actual, actual, "scratch"]);
    }
  }
  for (const [from, root, area] of roots) {
    if (within(from, target))
      return { root, file: path.join(root, path.relative(from, target)), area };
  }
}

/** Pick exactly one lexical root before resolving symlinks. Never probe for a name. */
function locate(
  session: SessionStore,
  requestId: string | undefined,
  filePath: string,
  saved?: SavedFileAccess,
):
  | {
      root: string;
      file: string;
      worktree: Worktree | undefined;
      area: LinkedFileArea;
    }
  | undefined {
  const source = requestId ? session.getReplyWorkspace(requestId) : undefined;
  if (requestId && (!source || source.kind === "unavailable")) return;
  const absolute = path.isAbsolute(filePath);
  if (absolute) {
    const owned = sidecar(
      session,
      path.resolve(filePath),
      saved?.docker ?? false,
    );
    if (owned) return { ...owned, worktree: undefined };
  }
  if (!source) {
    // An older reply cannot prove which checkout was active. File existence,
    // the active checkout and remembered (unapproved) roots are not evidence.
    if (
      session.header.initialWorktreeBase !== undefined ||
      session
        .getFlowJournal?.()
        .list()
        .some(
          (flow) =>
            flow.definition === "worktree" && flow.state !== "current_checkout",
        )
    )
      return;
    if (
      !absolute &&
      (session.connectedDirs.length !== 1 ||
        session.rememberedDirectories?.length)
    )
      return;
  }
  const workspace = (root: string) =>
    session.connectedDirs.includes(root)
      ? saved
        ? saved.workspace(root)
        : root
      : undefined;
  if (source?.kind === "worktree") {
    const { checkout, repository, flowId } = source;
    const original = path.resolve(checkout, filePath);
    if (!within(checkout, original) || !workspace(repository)) return;
    let root = checkout;
    if (saved?.docker) {
      const flow = session.getFlowJournal().get(flowId);
      if (!flow) return;
      const binding = readableReplyWorktree(session, flow);
      if (
        !binding ||
        binding.repository !== repository ||
        binding.checkout !== checkout
      )
        return;
      const state = dockerDefaults.guestStateDir;
      const standard = path.join(
        state,
        path.basename(session.filePath) + ".flow-data",
      );
      const base = flow.data.storage_base ?? standard;
      if (
        typeof base !== "string" ||
        (base !== standard && !session.getWorktreeDirHistory().has(base)) ||
        !within(state, base) ||
        checkout !== path.join(base, flowId, "checkout")
      )
        return;
      root = path.join(
        path.dirname(session.filePath),
        path.relative(state, checkout),
      );
    }
    return {
      root,
      file: path.join(root, path.relative(checkout, original)),
      worktree: source,
      area: "worktree",
    };
  }
  const roots =
    source?.kind === "workspace"
      ? source.roots
      : session.header.connectedDirs.map((path) => ({
          path,
          identity: undefined,
        }));
  if (!roots.length || (!absolute && roots.length !== 1)) return;
  const target = path.resolve(roots[0]!.path, filePath);
  const from = roots
    .filter((dir) => within(dir.path, target))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!from) return;
  const root = workspace(from.path);
  if (!root) return;
  if (from.identity !== undefined) {
    const current = saved?.docker
      ? `mount:${dockerWorkspaceAlias(root)}`
      : replyRootIdentity(root);
    if (current !== from.identity) return;
  }
  return {
    root,
    file: path.join(root, path.relative(from.path, target)),
    worktree: undefined,
    area: "workspace",
  };
}

function directoryIdentity(root: string) {
  if (!path.isAbsolute(root) || realpathSync.native(root) !== root) return;
  const info = lstatSync(root, { bigint: true });
  if (info.isDirectory()) return `${info.dev}:${info.ino}`;
}

async function verifyWorktree(
  session: SessionStore,
  worktree: Worktree,
  saved?: SavedFileAccess,
): Promise<boolean> {
  if (!saved?.docker) return verifyReplyWorktree(session, worktree);
  const hostRepository = saved.workspace(worktree.repository);
  const hostStateDir = path.dirname(session.filePath);
  if (
    !hostRepository ||
    !hostStateDir ||
    hostRepository === hostStateDir ||
    within(hostRepository, hostStateDir) ||
    within(hostStateDir, hostRepository)
  )
    return false;
  return verifyMappedReplyWorktree(session, worktree, {
    guestRepository: worktree.repository,
    hostRepository,
    guestStateDir: dockerDefaults.guestStateDir,
    hostStateDir,
  });
}

/** Shared by live hosts and saved sessions, for both file links and Markdown images. */
export async function readLinkedFile(
  session: SessionStore,
  entry: Extract<BridgeEntry, { kind: "agent" }>,
  filePath: string,
  image: boolean,
  saved?: SavedFileAccess,
) {
  try {
    const location = locate(session, entry.requestId, filePath, saved);
    if (!location) return;
    const { root, file, worktree } = location;
    const identity = directoryIdentity(root);
    if (!identity) return;
    const scope = { connectedDirs: [root], tempDir: root };
    const target = resolveSafePath(scope, file);
    const maxBytes = image
      ? imageDefaults.maxImageBytes
      : bridgeDefaults.files.maxBytes;
    if (worktree) {
      const revision = session.getFlowJournal().get(worktree.flowId)?.revision;
      if (!(await verifyWorktree(session, worktree, saved))) return;
      if (
        directoryIdentity(root) !== identity ||
        session.getFlowJournal().get(worktree.flowId)?.revision !== revision
      )
        return;
    }
    const result = await readScopedFile(scope, target, maxBytes);
    if (result.kind !== "file" || directoryIdentity(root) !== identity) return;
    const current = locate(session, entry.requestId, filePath, saved);
    if (current?.root !== root || current.file !== file) return;
    if (worktree && !(await verifyWorktree(session, worktree, saved))) return;
    const mimeType = image ? detectImageMime(result.buffer) : undefined;
    if (image && !mimeType) return;
    return { buffer: result.buffer, mimeType };
  } catch {
    // A missing checkout, malformed journal or changed path invalidates this read.
    return undefined;
  }
}

export type LinkedFileProbe =
  | { status: "unavailable"; directory?: true }
  | {
      status: "available" | "missing" | "too_large";
      /** The resolved file, the same for every link that reaches it. */
      key: string;
      area: LinkedFileArea;
      /** The directory the file belongs to. */
      root: string;
      /** The file's path inside `root`. */
      relative: string;
      worktree?: Worktree;
      bytes?: number;
    };

/**
 * Where `readLinkedFile` would read, and whether it could, without reading
 * the file. Pass one `verified` map per listing so each worktree is checked once.
 */
export async function probeLinkedFile(
  session: SessionStore,
  entry: Extract<BridgeEntry, { kind: "agent" }>,
  filePath: string,
  image: boolean,
  saved?: SavedFileAccess,
  verified: Map<string, Promise<boolean>> = new Map(),
): Promise<LinkedFileProbe> {
  try {
    const location = locate(session, entry.requestId, filePath, saved);
    if (!location || !directoryIdentity(location.root))
      return { status: "unavailable" };
    const { root, file, worktree, area } = location;
    const scope = { connectedDirs: [root], tempDir: root };
    const target = resolveSafePath(scope, file);
    if (worktree) {
      const id = `${worktree.flowId}\0${worktree.checkout}`;
      let check = verified.get(id);
      if (!check) {
        check = verifyWorktree(session, worktree, saved);
        verified.set(id, check);
      }
      if (!(await check)) return { status: "unavailable" };
    }
    const found = {
      key: target.canonicalPath,
      area,
      root,
      relative: path.relative(root, file),
      ...(worktree ? { worktree } : {}),
    };
    const info = await lstat(target.canonicalPath, { bigint: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return;
        throw error;
      },
    );
    if (!info) return { status: "missing", ...found };
    if (!info.isFile())
      return info.isDirectory()
        ? { status: "unavailable", directory: true }
        : { status: "unavailable" };
    const bytes = Number(info.size);
    const maxBytes = image
      ? imageDefaults.maxImageBytes
      : bridgeDefaults.files.maxBytes;
    return {
      status: bytes > maxBytes ? "too_large" : "available",
      ...found,
      bytes,
    };
  } catch {
    // The same failures make readLinkedFile refuse the link.
    return { status: "unavailable" };
  }
}
