import { spawn } from "node:child_process";
import { existsSync, realpath, realpathSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { Socket } from "node:net";
import path from "node:path";
import { detectImageMime, isPermissionMode } from "@axiom/core";
import {
  readSketchGraph,
  readWorktreeDocket,
  SessionStore,
  worktreeRepositoryRoot,
  type GeneratedImageEntry,
} from "@axiom/harness";
import {
  bridgeDefaults,
  dockerDefaults,
  dockerWorkspaceAlias,
} from "@axiom/settings";
import { decodeHTMLStrict } from "entities";
import { Marked, type Token, type Tokens } from "marked";
import footnotes from "marked-footnote";
import { decodeUriComponentSafe } from "./file_link_target.ts";
import {
  BRIDGE_OWNER_PATTERN,
  BRIDGE_PROTOCOL_VERSION,
  readSafeJson,
  type BridgeDocketSnapshot,
  type BridgeEntry,
  type BridgeImagePayload,
  type BridgeIpcMessage,
  type BridgeRuntime,
  type BridgeSessionRecord,
  type BridgeSessionSummary,
  type BridgeSnapshot,
  type SyncEnvelope,
} from "./protocol.ts";
import { readBridgeSessionHistory } from "./session_history.ts";

export interface StoredAttachment {
  id: string;
  sessionId: string;
  name: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  bytes: number;
  width?: number;
  height?: number;
  buffer: Buffer;
  createdAt: number;
}

export interface BridgeHubOptions {
  bridgeDir?: string;
  sessionsDir?: string;
  allowedDirs?: readonly string[];
  cliEntryPath?: string;
  spawnIdleMs?: number;
  allowPortForward?: boolean;
  portForwardLanAddress?: string;
  extensions?: readonly string[];
  imageModel?: string;
}

export interface PendingRpc {
  resolve: (reply: Extract<BridgeIpcMessage, { type: "reply" }>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface HostConnection {
  record: BridgeSessionRecord;
  socket: Socket;
  pending: Map<string, PendingRpc>;
  snapshot: BridgeSnapshot | null;
  lastMessageAt?: string;
  reboundSequence?: number;
  ready: boolean;
  readyPromise: Promise<HostConnection | undefined>;
  resolveReady: (conn: HostConnection | undefined) => void;
  supportsEntryFiles?: boolean;
  closed: boolean;
}

export interface SpawnWaiter {
  sessionId?: string;
  connection?: HostConnection;
  resolve: (conn: HostConnection) => void;
  adopt?: (conn: HostConnection) => void;
  cancel: (error: Error) => void;
}

export interface SavedSession {
  summary: ReturnType<typeof SessionStore.list>[number];
  hostWorkspace: string;
  runtime: BridgeRuntime;
  sessionsDir: string;
}

export interface SavedImageIndex {
  filePath: string;
  mtimeMs: number;
  size: number;
  primaryDir: string;
  images: Map<string, GeneratedImageEntry>;
}

export const SAVED_IMAGE_INDEX_CACHE_LIMIT = 16;

export type SessionListener = (
  event:
    | { kind: "envelope"; envelope: SyncEnvelope }
    | { kind: "sessions"; sessions: BridgeSessionSummary[] },
) => void;

export const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export function realpathNative(target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    realpath.native(target, (error, resolved) => {
      if (error) reject(error);
      else resolve(resolved);
    });
  });
}

export function isCanonicalBase64(data: string, bytes: number): boolean {
  if (bytes === 0) return data.length === 0;
  if (data.length !== 4 * Math.ceil(bytes / 3)) return false;
  const rem = bytes % 3;
  if (rem === 0) return /^[A-Za-z0-9+/]+$/.test(data);
  if (rem === 1) return /^[A-Za-z0-9+/]+[AQgw]==$/.test(data);
  return /^[A-Za-z0-9+/]+[AEIMQUYcgkosw048]=$/.test(data);
}

export function decodeBridgeImage(
  image: Partial<BridgeImagePayload> | undefined,
  maxImageBytes: number,
): Pick<StoredAttachment, "mimeType" | "buffer"> | undefined {
  if (
    !image ||
    typeof image.base64 !== "string" ||
    typeof image.bytes !== "number" ||
    !Number.isSafeInteger(image.bytes) ||
    image.bytes <= 0 ||
    image.bytes > maxImageBytes ||
    !isCanonicalBase64(image.base64, image.bytes)
  )
    return undefined;
  const buffer = Buffer.from(image.base64, "base64");
  if (buffer.length !== image.bytes) return undefined;
  const mimeType = detectImageMime(buffer);
  if (!mimeType || mimeType !== image.mimeType) return undefined;
  return { mimeType, buffer };
}

export function latestMessageAt(
  previous: string | undefined,
  entry: BridgeEntry,
) {
  return (entry.kind === "user" || entry.kind === "agent") &&
    (!previous || entry.ts > previous)
    ? entry.ts
    : previous;
}

const STARTUP_DIAGNOSTIC_RULES: ReadonlyArray<
  readonly [string | RegExp, string]
> = [
  ["Missing API key.", "Missing API key."],
  ["SESSION_LOCKED:", "The session is already open for writing."],
  [
    "Start Docker mode from a non-root",
    "Docker mode requires a non-root account.",
  ],
  [/\bspawn docker ENOENT\b/, "Docker CLI was not found in PATH."],
  [
    "Docker live mounts require a local Unix-socket Docker context.",
    "Docker live mounts require a local Unix-socket Docker context.",
  ],
  [
    "The Docker context must point to a Unix socket.",
    "The Docker context must point to a Unix socket.",
  ],
  [
    /Cannot connect to the Docker daemon|Is the docker daemon running|failed to connect to the docker API|connect: (?:no such file or directory|connection refused)/i,
    "Could not connect to the Docker daemon. Make sure Docker is running.",
  ],
  [
    "The Docker image predates Git hook protection.",
    "The Docker image predates Git hook protection. Run npm run docker:build.",
  ],
  [
    "The Docker image uses an older terminal protocol.",
    "The Docker image uses an older terminal protocol. Run npm run docker:build.",
  ],
  [
    "The Docker image uses an older session lock.",
    "The Docker image uses an older session lock. Run npm run docker:build.",
  ],
  [
    "The Docker image does not support passwordless sudo.",
    "The Docker image does not support passwordless sudo. Run npm run docker:build.",
  ],
  [
    "The Docker image does not support port forwarding.",
    "The Docker image does not support port forwarding. Run npm run docker:build.",
  ],
  [
    /Docker image [^\r\n]+ is unavailable\./,
    "The Axiom Docker image is unavailable. Run npm run docker:build.",
  ],
  [
    "The Axiom Docker container is not running.",
    "The Axiom Docker container failed to start.",
  ],
  [
    "The Docker launcher gateway differs from the saved session.",
    "The Docker launcher gateway differs from the saved session.",
  ],
  [
    "The directory overlaps Docker control or Axiom session storage.",
    "The directory overlaps Docker control or Axiom session storage.",
  ],
  [
    "The directory overlaps host schedule storage.",
    "The directory overlaps host schedule storage.",
  ],
];

export function startupDiagnostic(stderr: string): string {
  // CLI output can include credentials or paths. Only report known conditions.
  for (const [pattern, message] of STARTUP_DIAGNOSTIC_RULES) {
    if (
      typeof pattern === "string"
        ? stderr.includes(pattern)
        : pattern.test(stderr)
    )
      return message;
  }
  if (
    /ENOENT: no such file or directory, stat /.test(stderr) &&
    /docker\.sock/i.test(stderr)
  )
    return "Could not connect to the Docker daemon. Make sure Docker is running.";
  return "";
}

export function markdownImagePath(src: string): string | undefined {
  src = decodeHTMLStrict(src);
  const sandbox = src.startsWith("sandbox:");
  try {
    const filePath = decodeUriComponentSafe(
      sandbox ? src.slice("sandbox:".length) : src,
    );
    if (
      !filePath ||
      (sandbox && !filePath.startsWith("/")) ||
      filePath.startsWith("//") ||
      /^[a-z][a-z\d+.-]*:/i.test(filePath) ||
      /[\\\x00-\x1f\x7f]/.test(filePath)
    )
      return undefined;
    return filePath;
  } catch {
    return undefined;
  }
}

export function declaresMarkdownTarget(
  text: string,
  src: string,
  kind: "image" | "link",
): boolean {
  return markdownTargets(text, kind, src).length > 0;
}

/**
 * The image or link destinations the WebUI renders for a reply, in order.
 * With `only`, stop at the first destination equal to it.
 */
export function markdownTargets(
  text: string,
  kind: "image" | "link",
  only?: string,
): string[] {
  const hidden = new Set<Token>();
  const targets: string[] = [];
  let done = false;
  try {
    const parser = new Marked();
    const extension = footnotes();
    const block = extension.extensions?.[0];
    // Match the WebUI's handling of footnotes after prose for both links and images.
    if (block && "tokenizer" in block) {
      block.start = (source) => {
        const index = source.search(/\n\[\^[^\]\n]+\]:/);
        return index < 0 ? undefined : index + 1;
      };
    }
    parser.use(extension);
    parser.walkTokens(parser.lexer(text), (token) => {
      if (done || hidden.has(token)) return;
      if (token.type === kind) {
        const { href } = token as Tokens.Image | Tokens.Link;
        if (only === undefined) targets.push(href);
        else if (href === only) {
          targets.push(href);
          done = true;
          return;
        }
      }
      // Skip destinations the WebUI renders as text or omits.
      const children =
        token.type === "image"
          ? (token as Tokens.Image).tokens
          : token.type === "footnote" && token.refs.length === 0
            ? (token.content as Token[])
            : undefined;
      if (children)
        parser.walkTokens(children, (child) => {
          hidden.add(child);
        });
    });
  } catch {
    return [];
  }
  return targets;
}

export function isDocketSnapshot(
  value: unknown,
): value is BridgeDocketSnapshot {
  if (!value || typeof value !== "object") return false;
  const {
    title,
    stage,
    status,
    detail,
    presentation: view,
  } = value as Partial<BridgeDocketSnapshot>;
  if (
    view !== undefined &&
    (!view ||
      typeof view.id !== "string" ||
      !Number.isSafeInteger(view.revision) ||
      !["setup", "work", "exit"].includes(view.stage) ||
      typeof view.summary !== "string" ||
      typeof view.repository !== "string" ||
      typeof view.directory !== "string" ||
      !Array.isArray(view.actions) ||
      !["ready", "resume", "finish", "review", "status", "busy"].includes(
        view.primaryAction?.id,
      ) ||
      typeof view.primaryAction?.label !== "string" ||
      (view.changes &&
        ![view.changes.files, view.changes.added, view.changes.removed].every(
          Number.isSafeInteger,
        )))
  )
    return false;
  return (
    typeof title === "string" &&
    typeof stage === "string" &&
    typeof status === "string" &&
    (detail === undefined || typeof detail === "string")
  );
}

export function validateDocketEvent(envelope: SyncEnvelope): SyncEnvelope {
  if (
    envelope.type === "docket" &&
    envelope.docket !== null &&
    !isDocketSnapshot(envelope.docket)
  ) {
    return {
      type: "resync_required",
      reason: "invalid_docket",
      ownerId: envelope.ownerId,
      seq: envelope.seq,
    };
  }
  return envelope;
}

export function parseSessionRecord(
  filePath: string,
): BridgeSessionRecord | null {
  const raw = readSafeJson(filePath);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Partial<BridgeSessionRecord>;
  if (
    rec.version !== BRIDGE_PROTOCOL_VERSION ||
    !isPermissionMode(rec.permission) ||
    typeof rec.ownerId !== "string" ||
    !BRIDGE_OWNER_PATTERN.test(rec.ownerId) ||
    typeof rec.sessionId !== "string" ||
    typeof rec.socketPath !== "string" ||
    typeof rec.workspace !== "string" ||
    (rec.runtime !== "local" && rec.runtime !== "docker")
  ) {
    return null;
  }
  return rec as BridgeSessionRecord;
}

export function applyEnvelopeToCache(
  conn: HostConnection,
  env: SyncEnvelope,
): void {
  const snap = conn.snapshot;
  if (!snap) return;
  if (env.seq > snap.seq) snap.seq = env.seq;
  if (env.type === "entry") {
    conn.lastMessageAt = latestMessageAt(conn.lastMessageAt, env.entry);
    const existing = snap.entries.findIndex((e) => e.id === env.entry.id);
    if (existing >= 0) snap.entries[existing] = env.entry;
    else {
      const before = env.beforeEntryId
        ? snap.entries.findIndex((e) => e.id === env.beforeEntryId)
        : -1;
      if (before >= 0) snap.entries.splice(before, 0, env.entry);
      else snap.entries.push(env.entry);
    }
  } else if (env.type === "text_delta") {
    const target = snap.entries.findLast((e) => e.id === env.entryId);
    if (target?.kind === "agent" || target?.kind === "reasoning")
      target.text += env.delta;
  } else if (env.type === "reply_interrupted") {
    const target = snap.entries.find((e) => e.id === env.entryId);
    if (target?.kind === "agent") {
      target.streaming = false;
      target.interrupted = true;
    }
  } else if (env.type === "interaction") {
    const existing = snap.interactions.findIndex(
      (i) => i.callId === env.interaction.callId,
    );
    if (existing >= 0) snap.interactions[existing] = env.interaction;
    else snap.interactions.push(env.interaction);
  } else if (env.type === "mailbox") {
    snap.queued = env.queued;
  } else if (env.type === "plan") {
    snap.plan = env.plan ?? undefined;
  } else if (env.type === "telemetry") {
    snap.telemetry = { ...snap.telemetry, ...env.telemetry };
  } else if (env.type === "graphs") {
    snap.graphs = env.graphs;
  } else if (env.type === "sketch") {
    snap.sketch = env.sketch;
  } else if (env.type === "docket") {
    snap.docket = env.docket ?? undefined;
    snap.worktreeRole = env.docket
      ? "worktree"
      : snap.repository
        ? "main"
        : undefined;
  } else if (env.type === "coordination") {
    snap.coordination = env.coordination ?? undefined;
  } else if (env.type === "session_settings") {
    Object.assign(snap, env.settings);
    conn.record.model = env.settings.model;
    conn.record.title = env.settings.title;
    if (env.settings.permission)
      conn.record.permission = env.settings.permission;
  } else if (env.type === "run") {
    snap.running = env.running;
    snap.failure = env.failure;
    if (env.title !== undefined) {
      snap.title = env.title;
      conn.record.title = env.title;
    }
  } else if (env.type === "tui_attached") {
    snap.tuiAttached = env.tuiAttached;
    conn.record.tuiAttached = env.tuiAttached;
  }
}

/** Maps a Docker guest mount such as `/workspace/<alias>` to its host directory. */
export type GuestDirResolver = (guestDir: string) => string | undefined;

/**
 * Report a session's repository as a host path. Docker hosts see their mounts
 * under `/workspace/<alias>`, and the WebUI groups sessions by repository, so
 * an untranslated guest path would split one repository into several groups.
 * A path that cannot be mapped is returned unchanged.
 */
export function hostRepository(
  runtime: BridgeRuntime,
  hostWorkspace: string,
  repository: string | undefined,
  resolveGuestDir?: GuestDirResolver,
): string | undefined {
  const root = `${dockerDefaults.guestWorkspaceRoot}/`;
  if (runtime !== "docker" || !repository?.startsWith(root)) return repository;
  const [alias = "", ...rest] = repository.slice(root.length).split("/");
  const hostDir =
    alias === dockerWorkspaceAlias(hostWorkspace)
      ? hostWorkspace
      : resolveGuestDir?.(`${root}${alias}`);
  return hostDir ? path.join(hostDir, ...rest) : repository;
}

/** The host directory as a repository root, canonical like live host reports. */
function hostGitRoot(dir: string): string | undefined {
  if (!existsSync(path.join(dir, ".git"))) return undefined;
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/**
 * The repository a live host belongs to. Docker guests started before
 * repository reports still mount a host checkout, so check it on the host as
 * saved Docker sessions do.
 */
function liveRepository(
  record: BridgeSessionRecord,
  reported: string | undefined,
  resolveGuestDir: GuestDirResolver | undefined,
): string | undefined {
  const repository = hostRepository(
    record.runtime,
    record.workspace,
    reported,
    resolveGuestDir,
  );
  if (repository || record.runtime !== "docker") return repository;
  return hostGitRoot(record.workspace);
}

/** The repository a saved session belongs to, matching what its live host reports. */
function savedRepository(
  { hostWorkspace, runtime }: SavedSession,
  docket: BridgeDocketSnapshot | undefined,
  resolveGuestDir: GuestDirResolver | undefined,
  store?: SessionStore,
): string | undefined {
  const reported = docket?.presentation?.repository;
  if (reported)
    return hostRepository(runtime, hostWorkspace, reported, resolveGuestDir);
  // Docker journals hold guest paths, so check the mounted host directory instead.
  if (runtime === "local" && store) return worktreeRepositoryRoot(store);
  return hostGitRoot(hostWorkspace);
}

export function liveSnapshot(
  record: BridgeSessionRecord,
  snapshot: BridgeSnapshot & { entryFilesRpc?: boolean },
  resolveGuestDir?: GuestDirResolver,
): BridgeSnapshot {
  const { entryFilesRpc: _entryFilesRpc, ...cleanSnapshot } = snapshot;
  const { runtime } = record;
  const workspace =
    runtime === "docker"
      ? path.basename(record.workspace) || record.workspace
      : cleanSnapshot.workspace;
  const docket = isDocketSnapshot(cleanSnapshot.docket)
    ? cleanSnapshot.docket
    : undefined;
  const repository = liveRepository(
    record,
    cleanSnapshot.repository ??
      docket?.presentation?.repository ??
      record.repository,
    resolveGuestDir,
  );
  const worktreeRole =
    cleanSnapshot.worktreeRole ??
    (docket ? "worktree" : repository ? "main" : undefined);
  const coordination =
    cleanSnapshot.coordination ?? docket?.presentation?.coordination;
  return {
    ...cleanSnapshot,
    workspace,
    runtime,
    docket,
    ...(repository ? { repository } : {}),
    ...(worktreeRole ? { worktreeRole } : {}),
    ...(coordination ? { coordination } : {}),
  };
}

export function openSavedSession({
  summary,
  sessionsDir,
}: SavedSession): SessionStore {
  return SessionStore.open(summary.filePath, {
    sessionsDir,
    writer: false,
    repair: false,
    restoreTemp: false,
    includeDockerHistory: true,
  });
}

export function readOfflineSnapshot(
  match: SavedSession | undefined,
  resolveGuestDir?: GuestDirResolver,
): BridgeSnapshot | null {
  try {
    if (!match) return null;
    const { summary: saved, hostWorkspace, runtime } = match;
    const store = openSavedSession(match);
    try {
      const { entries, plan, graphs } = readBridgeSessionHistory(store);
      const sketchGraph = readSketchGraph(store);
      const docket = readWorktreeDocket(store);
      const repository = savedRepository(match, docket, resolveGuestDir, store);
      const worktreeRole = docket
        ? "worktree"
        : repository
          ? "main"
          : undefined;
      const modelSettings = store.getCurrentModelSettings();
      return {
        version: BRIDGE_PROTOCOL_VERSION,
        ownerId: "history",
        sessionId: saved.id,
        title: saved.title ?? "",
        workspace: path.basename(hostWorkspace) || hostWorkspace,
        ...(repository ? { repository } : {}),
        ...(worktreeRole ? { worktreeRole } : {}),
        runtime,
        model: saved.modelId,
        serviceTier: store.getServiceTier(),
        reasoningEffort: store.getReasoningEffort(),
        permission: saved.permission,
        tuiAttached: false,
        running: false,
        sketch: { active: false, graph: sketchGraph },
        ...(docket ? { docket } : {}),
        plan,
        telemetry: modelSettings?.contextWindowTokens
          ? { contextWindow: modelSettings.contextWindowTokens }
          : undefined,
        graphs,
        seq: entries.length,
        entries,
        interactions: [],
        queued: [],
      };
    } finally {
      store.close();
    }
  } catch {
    return null;
  }
}

export function summarizeSavedSession(
  saved: SavedSession,
  resolveGuestDir?: GuestDirResolver,
): BridgeSessionSummary {
  const { summary: item, hostWorkspace, runtime } = saved;
  let docket: BridgeDocketSnapshot | undefined;
  if (existsSync(`${item.filePath}.flow-journal`)) {
    try {
      const store = openSavedSession(saved);
      try {
        docket = readWorktreeDocket(store);
      } finally {
        store.close();
      }
    } catch {
      // Best-effort docket lookup for saved sessions.
    }
  }
  const repository = savedRepository(saved, docket, resolveGuestDir);
  const worktreeRole = docket ? "worktree" : repository ? "main" : undefined;
  return {
    id: item.id,
    title: item.title ?? "",
    workspace: path.basename(hostWorkspace) || hostWorkspace,
    ...(repository ? { repository } : {}),
    ...(worktreeRole ? { worktreeRole } : {}),
    runtime,
    ...(docket ? { docket } : {}),
    model: item.modelId,
    permission: item.permission,
    live: false,
    tuiAttached: false,
    running: false,
    pendingCount: 0,
    preview:
      runtime === "docker"
        ? "Saved Docker session · Send a message to resume"
        : "Saved session · Send a message to resume",
    updatedAt: item.lastMessageAt ?? item.createdAt,
  };
}

/**
 * Session list order: sessions waiting for an answer, then live sessions, then
 * the latest message. Times compare by the minute the sidebar shows, so
 * sessions active in the same minute keep their places instead of trading them
 * on every reply; ties put the newer session first (IDs start with their
 * creation time).
 */
export function compareSessionSummaries(
  a: BridgeSessionSummary,
  b: BridgeSessionSummary,
): number {
  if (a.pendingCount !== b.pendingCount) return b.pendingCount - a.pendingCount;
  if (a.live !== b.live) return Number(b.live) - Number(a.live);
  return (
    b.updatedAt.slice(0, 16).localeCompare(a.updatedAt.slice(0, 16)) ||
    b.id.localeCompare(a.id)
  );
}

export function summarizeLiveSession(
  conn: HostConnection,
  existingUpdatedAt?: string,
  resolveGuestDir?: GuestDirResolver,
): BridgeSessionSummary {
  const snap = conn.snapshot;
  const rec = conn.record;
  const lastEntry = snap?.entries.findLast(
    (entry) => entry.kind !== "reasoning",
  );
  let preview = "Active session";
  if (lastEntry?.kind === "tools") {
    const count = lastEntry.items.length;
    preview = `${count} tool call${count === 1 ? "" : "s"}`;
  } else if (lastEntry?.kind === "notice") {
    preview = [lastEntry.kicker, lastEntry.title].filter(Boolean).join(" · ");
  } else if (lastEntry) {
    const count = lastEntry.attachments?.length;
    preview =
      lastEntry.text ||
      (count ? `[${count} image${count === 1 ? "" : "s"}]` : "");
  }
  const pendingCount = snap
    ? snap.interactions.filter((i) => i.status === "pending").length
    : 0;
  const repository = liveRepository(
    rec,
    snap?.repository ??
      snap?.docket?.presentation?.repository ??
      rec.repository,
    resolveGuestDir,
  );
  const worktreeRole =
    snap?.worktreeRole ??
    (snap?.docket ? "worktree" : repository ? "main" : undefined);
  const coordination =
    snap?.coordination ?? snap?.docket?.presentation?.coordination;
  return {
    id: rec.sessionId,
    ownerId: rec.ownerId,
    title: snap?.title ?? rec.title ?? "",
    workspace:
      snap?.workspace ?? (path.basename(rec.workspace) || rec.workspace),
    ...(repository ? { repository } : {}),
    ...(worktreeRole ? { worktreeRole } : {}),
    runtime: rec.runtime,
    branch: snap?.branch ?? rec.branch,
    ...(snap?.docket ? { docket: snap.docket } : {}),
    ...(coordination ? { coordination } : {}),
    model: snap?.model ?? rec.model,
    permission: rec.permission,
    live: true,
    tuiAttached: snap?.tuiAttached ?? rec.tuiAttached,
    running: snap?.running ?? false,
    pendingCount,
    preview: preview.slice(0, bridgeDefaults.previews.sessionChars),
    updatedAt: conn.lastMessageAt ?? existingUpdatedAt ?? rec.startedAt,
  };
}

export async function listWorkspaceDirectoriesInScope(
  dir: string,
  isAllowed: (canonicalDir: string) => boolean,
): Promise<{
  path: string;
  directories: Array<{ name: string; path: string }>;
} | null> {
  try {
    const canonicalDir = await realpathNative(dir);
    if (!isAllowed(canonicalDir)) return null;
    const before = await lstat(canonicalDir, { bigint: true });
    if (!before.isDirectory()) return null;
    const entries = await readdir(canonicalDir, { withFileTypes: true });
    const after = await lstat(canonicalDir, { bigint: true });
    // Check for replacement of the directory or a parent during the read.
    if (
      !after.isDirectory() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      (await realpathNative(canonicalDir)) !== canonicalDir
    )
      return null;
    const directories = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          entry.name !== "node_modules",
      )
      .map((entry) => entry.name)
      .sort()
      .map((name) => ({ name, path: path.join(canonicalDir, name) }));
    return { path: canonicalDir, directories };
  } catch {
    return null;
  }
}

export interface SpawnHeadlessHostOptions {
  closed: boolean;
  cliEntryPath: string;
  spawnIdleMs: number;
  sessionsDir?: string;
  dockerPortArgs: readonly string[];
  extensionArgs: readonly string[];
  imageModel?: string;
  cwd: string;
  bridgeRoot: string;
  spawnedWaiters: Map<number, SpawnWaiter>;
  extraArgs: string[];
  runtime: SavedSession["runtime"];
  sessionId?: string;
}

export function spawnHeadlessHostProcess(
  opts: SpawnHeadlessHostOptions,
): Promise<HostConnection> {
  if (opts.closed) return Promise.reject(new Error("Bridge hub closed."));
  if (!existsSync(opts.cliEntryPath)) {
    return Promise.reject(
      new Error(`CLI entrypoint not found: ${opts.cliEntryPath}`),
    );
  }
  const args = [
    "--experimental-strip-types",
    opts.cliEntryPath,
    "--bridge",
    "--bridge-headless",
    `--bridge-idle-ms=${opts.spawnIdleMs}`,
    ...(opts.sessionsDir ? [`--sessions-dir=${opts.sessionsDir}`] : []),
    ...(opts.runtime === "docker" ? opts.dockerPortArgs : []),
    ...(opts.sessionId === undefined ? opts.extensionArgs : []),
    ...(opts.imageModel === undefined
      ? []
      : [`--image-model=${opts.imageModel}`]),
    ...opts.extraArgs,
  ];
  const child = spawn(process.execPath, args, {
    cwd: opts.cwd,
    env: { ...process.env, AXIOM_BRIDGE_DIR: opts.bridgeRoot },
    stdio: [opts.runtime === "docker" ? "pipe" : "ignore", "ignore", "pipe"],
    detached: true,
  });
  child.stdin?.on("error", () => {});
  child.stderr?.on("error", () => {});
  child.unref();
  if (child.stderr instanceof Socket) child.stderr.unref();

  return new Promise<HostConnection>((resolve, reject) => {
    const pid = child.pid;
    let settled = false;
    let stderr = "";
    const onStderr = (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(
        -bridgeDefaults.headless.maxDiagnosticChars,
      );
    };

    const cleanup = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      if (pid !== undefined && opts.spawnedWaiters.get(pid) === waiter)
        opts.spawnedWaiters.delete(pid);
      child.off("error", onError);
      child.off("exit", onExit);
      child.stderr?.off("data", onStderr);
      return true;
    };
    const fail = (error: Error): boolean => {
      if (!cleanup()) return false;
      waiter.connection?.socket.destroy();
      reject(error);
      return true;
    };
    const waiter: SpawnWaiter = {
      sessionId: opts.sessionId,
      resolve: (conn) => {
        if (cleanup()) resolve(conn);
      },
      adopt: (conn) => {
        if (!cleanup()) return;
        child.stdin?.destroy();
        child.once("error", () => {});
        child.kill();
        resolve(conn);
      },
      cancel: (error) => {
        if (!fail(error)) return;
        child.stdin?.destroy();
        child.once("error", () => {});
        child.kill();
      },
    };
    const onError = (err: NodeJS.ErrnoException) => {
      fail(
        new Error(
          `Headless Axiom CLI failed to start${err.code ? ` (${err.code})` : ""}.`,
        ),
      );
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const status = signal
        ? `from signal ${signal}`
        : `with code ${code ?? "unknown"}`;
      const hint = startupDiagnostic(stderr);
      fail(
        new Error(
          `Headless Axiom CLI exited early ${status}.${hint ? ` ${hint}` : ""}`,
        ),
      );
    };
    const timer = setTimeout(() => {
      waiter.cancel(
        new Error(
          "Timed out waiting for headless Axiom CLI to connect to Bridge.",
        ),
      );
    }, bridgeDefaults.headless.startupTimeoutMs);

    if (pid !== undefined) opts.spawnedWaiters.set(pid, waiter);
    child.stderr?.on("data", onStderr);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}
