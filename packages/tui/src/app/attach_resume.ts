import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPermissionMode, type PermissionMode } from "@axiom/core";
import { SessionStore, type SessionSummary } from "@axiom/harness";
import {
  dockerDefaults,
  dockerWorkspaceAlias,
  terminalColors,
} from "@axiom/settings";
import {
  readSafeJson,
  resolveBridgeRoot,
  type BridgeRuntime,
  type BridgeSessionRecord,
} from "../../../bridge/src/protocol.ts";
import { assertAttachPermission } from "./session.ts";
import {
  AttachError,
  connectAttachedTerminal,
  type AttachDisconnectResult,
  type ConnectAttachedTerminalOptions,
} from "./tui_attach.ts";

const { DIM, YELLOW, RESET } = terminalColors;

export interface LiveBridgeSession {
  recordPath: string;
  record: BridgeSessionRecord;
}

export interface ResumableSessionItem extends SessionSummary {
  runtime: BridgeRuntime;
  live: boolean;
  tuiAttached: boolean;
  hostWorkspace?: string;
}

export interface ListResumableSessionsOptions {
  sessionsDir?: string;
  dockerSessionsDir?: string;
  bridgeDir?: string;
  runtimeFilter?: BridgeRuntime;
  model?: string;
  permission?: PermissionMode;
  connectedDirs?: readonly string[];
}

export interface ColdDockerResumeTarget {
  summary: SessionSummary;
  hostDirectories: string[];
  sessionsDir: string;
}

export interface TryAttachResumeOptions {
  resumeArg?: string;
  sessionsDir?: string;
  dockerSessionsDir?: string;
  bridgeDir?: string;
  runtimePreference?: BridgeRuntime;
  permission?: PermissionMode;
  ignoredFlags?: readonly string[];
  terminalOptions?: ConnectAttachedTerminalOptions;
  writeNotice?: (text: string) => void;
}

export type TryAttachResumeResult =
  | { attached: false }
  | {
      attached: true;
      record: BridgeSessionRecord;
      result: AttachDisconnectResult;
    };

export function defaultDockerSessionsDir(): string {
  return path.join(os.homedir(), dockerDefaults.hostSessionsDir);
}

export function isDockerGuestDir(dir: string | undefined): boolean {
  return (
    typeof dir === "string" &&
    dir.startsWith(`${dockerDefaults.guestWorkspaceRoot}/`)
  );
}

export function formatResumableSessionBadge(
  item: ResumableSessionItem,
): string {
  const tags: string[] = [];
  if (item.live) tags.push(item.tuiAttached ? "live · attached" : "live");
  if (item.runtime === "docker") tags.push("docker");
  if (item.permission === "bypass-permissions") tags.push(item.permission);
  return tags.length ? `[${tags.join(" · ")}]` : "";
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function cleanupStaleRecord(entry: LiveBridgeSession): void {
  try {
    rmSync(entry.recordPath, { force: true });
  } catch {
    /* Best-effort cleanup. */
  }
  if (entry.record.attachSocketPath) {
    try {
      rmSync(entry.record.attachSocketPath, { force: true });
    } catch {
      /* Best-effort cleanup. */
    }
  }
  if (entry.record.socketPath) {
    try {
      rmSync(entry.record.socketPath, { force: true });
    } catch {
      /* Best-effort cleanup. */
    }
  }
}

/**
 * Lists live Bridge session records on this machine, removing stale files whose host PID is dead.
 */
export function listLiveBridgeSessions(
  bridgeDir?: string,
): LiveBridgeSession[] {
  const dir = resolveBridgeRoot(bridgeDir);
  const sessionsDir = path.join(dir, "sessions");
  if (!existsSync(sessionsDir)) return [];

  const live: LiveBridgeSession[] = [];
  let names: string[];
  try {
    names = readdirSync(sessionsDir);
  } catch {
    return [];
  }

  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const recordPath = path.join(sessionsDir, name);
    let record: BridgeSessionRecord;
    try {
      record = JSON.parse(
        readFileSync(recordPath, "utf8"),
      ) as BridgeSessionRecord;
    } catch {
      continue;
    }
    if (
      !record ||
      !isPermissionMode(record.permission) ||
      typeof record.sessionId !== "string" ||
      typeof record.pid !== "number"
    )
      continue;
    if (!isPidAlive(record.pid)) {
      cleanupStaleRecord({ recordPath, record });
      continue;
    }
    live.push({ recordPath, record });
  }

  live.sort((a, b) => b.record.startedAt.localeCompare(a.record.startedAt));
  return live;
}

/**
 * Reverse-resolves a Docker guest workspace path (`/workspace/<alias>`) back to its host directory.
 */
export function resolveDockerHostWorkspace(
  guestDir: string,
  options?: {
    bridgeDir?: string;
    cwd?: string;
    live?: readonly LiveBridgeSession[];
  },
): string | undefined {
  const prefix = `${dockerDefaults.guestWorkspaceRoot}/`;
  if (!guestDir.startsWith(prefix)) return undefined;
  const alias = guestDir.slice(prefix.length);
  if (!/^[a-f0-9]{24}$/.test(alias)) return undefined;

  const verifyCandidate = (
    candidate: string | undefined,
  ): string | undefined => {
    if (!candidate || !path.isAbsolute(candidate)) return undefined;
    try {
      const canonical = realpathSync.native(candidate);
      if (
        dockerWorkspaceAlias(canonical) === alias &&
        statSync(canonical).isDirectory()
      ) {
        return canonical;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const cwdMatch = verifyCandidate(options?.cwd ?? process.cwd());
  if (cwdMatch) return cwdMatch;

  const dockerWorkspacesDir = path.join(
    resolveBridgeRoot(options?.bridgeDir),
    "docker-workspaces",
  );
  const remembered = readSafeJson(
    path.join(dockerWorkspacesDir, `${alias}.json`),
    32_768,
  );
  if (typeof remembered === "string") {
    const matched = verifyCandidate(remembered);
    if (matched) return matched;
  }

  const live = options?.live ?? listLiveBridgeSessions(options?.bridgeDir);
  for (const entry of live) {
    const matched = verifyCandidate(entry.record.workspace);
    if (matched) return matched;
  }

  return undefined;
}

export function resolveDockerSessionHostDirs(
  connectedDirs: readonly string[],
  options: {
    sessionId: string;
    explicitConnect?: readonly string[];
    bridgeDir?: string;
    cwd?: string;
    live?: readonly LiveBridgeSession[];
  },
): string[] {
  if (options.explicitConnect?.length) return [...options.explicitConnect];
  const resolved: string[] = [];
  for (const [index, dir] of connectedDirs.entries()) {
    const hostDir = resolveDockerHostWorkspace(dir, options);
    if (hostDir) {
      if (!resolved.includes(hostDir)) resolved.push(hostDir);
    } else if (index === 0) {
      throw new Error(
        `Cannot determine host workspace for Docker session ${options.sessionId}. Pass --connect <workspace-dir> to resume it.`,
      );
    }
  }
  if (!resolved.length) {
    throw new Error(
      `Cannot determine host workspace for Docker session ${options.sessionId}. Pass --connect <workspace-dir> to resume it.`,
    );
  }
  return resolved;
}

function sessionRecency(
  item: Pick<SessionSummary, "lastMessageAt" | "updatedAt" | "createdAt">,
): string {
  return item.lastMessageAt ?? item.updatedAt ?? item.createdAt;
}

function matchesConnectedDirs(
  item: ResumableSessionItem,
  requested: readonly string[],
): boolean {
  if (item.runtime === "local") {
    return JSON.stringify(item.connectedDirs) === JSON.stringify(requested);
  }
  const requestedGuest = requested.map((dir) => {
    try {
      const canonical = realpathSync.native(path.resolve(dir));
      return `${dockerDefaults.guestWorkspaceRoot}/${dockerWorkspaceAlias(canonical)}`;
    } catch {
      return `${dockerDefaults.guestWorkspaceRoot}/${dockerWorkspaceAlias(path.resolve(dir))}`;
    }
  });
  if (JSON.stringify(item.connectedDirs) === JSON.stringify(requestedGuest))
    return true;
  if (item.hostWorkspace && requested.length === 1) {
    try {
      return (
        realpathSync.native(path.resolve(requested[0]!)) === item.hostWorkspace
      );
    } catch {
      return path.resolve(requested[0]!) === item.hostWorkspace;
    }
  }
  return false;
}

/**
 * Lists all resumable sessions across Local history, Docker history, and live Bridge/WebUI sessions.
 */
export function listResumableSessions(
  options: ListResumableSessionsOptions = {},
): ResumableSessionItem[] {
  const live = listLiveBridgeSessions(options.bridgeDir);
  const liveById = new Map<string, LiveBridgeSession>();
  for (const entry of live) {
    const existing = liveById.get(entry.record.sessionId);
    if (
      !existing ||
      (options.runtimeFilter &&
        entry.record.runtime === options.runtimeFilter &&
        existing.record.runtime !== options.runtimeFilter)
    ) {
      liveById.set(entry.record.sessionId, entry);
    }
  }

  const byId = new Map<string, ResumableSessionItem>();
  const addSaved = (
    items: readonly SessionSummary[],
    defaultRuntime: BridgeRuntime,
  ) => {
    for (const item of items) {
      if (byId.has(item.id)) continue;
      const liveEntry = liveById.get(item.id);
      const runtime: BridgeRuntime =
        liveEntry?.record.runtime ??
        (isDockerGuestDir(item.connectedDirs[0]) ? "docker" : defaultRuntime);
      const hostWorkspace =
        liveEntry?.record.workspace ??
        (runtime === "docker" && item.connectedDirs[0]
          ? resolveDockerHostWorkspace(item.connectedDirs[0], {
              bridgeDir: options.bridgeDir,
              live,
            })
          : item.connectedDirs[0]);
      byId.set(item.id, {
        ...item,
        permission: liveEntry?.record.permission ?? item.permission,
        title: item.title ?? (liveEntry?.record.title || undefined),
        runtime,
        live: Boolean(liveEntry),
        tuiAttached: Boolean(liveEntry?.record.tuiAttached),
        hostWorkspace,
      });
    }
  };

  if (options.sessionsDir && !options.dockerSessionsDir) {
    addSaved(
      SessionStore.list(options.sessionsDir, { includeDockerHistory: true }),
      "local",
    );
  } else {
    if (options.runtimeFilter !== "docker") {
      addSaved(SessionStore.list(options.sessionsDir), "local");
    }
    if (options.runtimeFilter !== "local") {
      const dockerDir = options.dockerSessionsDir ?? defaultDockerSessionsDir();
      addSaved(
        SessionStore.list(dockerDir, { includeDockerHistory: true }),
        "docker",
      );
    }
  }

  // Ensure live WebUI/Bridge sessions are always included even if not found in default directories.
  for (const [sessionId, entry] of liveById) {
    if (byId.has(sessionId)) continue;
    const rec = entry.record;
    byId.set(sessionId, {
      id: rec.sessionId,
      filePath: rec.sessionId,
      createdAt: rec.startedAt,
      updatedAt: rec.startedAt,
      lastMessageAt: rec.startedAt,
      title: rec.title || undefined,
      modelId: rec.model,
      permission: rec.permission,
      connectedDirs: [rec.workspace],
      itemCount: 0,
      imageCount: 0,
      imageBytes: 0,
      runtime: rec.runtime,
      live: true,
      tuiAttached: rec.tuiAttached,
      hostWorkspace: rec.workspace,
    });
  }

  return [...byId.values()]
    .filter(
      (item) =>
        (!options.runtimeFilter || item.runtime === options.runtimeFilter) &&
        (!options.model || item.modelId === options.model) &&
        (!options.permission || item.permission === options.permission) &&
        (!options.connectedDirs?.length ||
          matchesConnectedDirs(item, options.connectedDirs)),
    )
    .sort(
      (a, b) =>
        sessionRecency(b).localeCompare(sessionRecency(a)) ||
        a.id.localeCompare(b.id),
    );
}

function findMatchingSummary(
  sessions: readonly SessionSummary[],
  trimmed: string,
): SessionSummary | undefined {
  const resolvedPath = path.resolve(trimmed);
  const byPath = sessions.find(
    (item) =>
      item.filePath === trimmed || path.resolve(item.filePath) === resolvedPath,
  );
  if (byPath) return byPath;
  if (trimmed.includes(path.sep)) {
    // Docker maps an alias of the mounted storage directory to the same guest file.
    // Compare directories only, never promote an unrelated path by basename.
    const file = path.basename(resolvedPath);
    return sessions.find((item) => {
      if (
        !path.isAbsolute(item.filePath) ||
        path.basename(item.filePath) !== file
      )
        return false;
      try {
        return (
          realpathSync.native(path.dirname(item.filePath)) ===
          realpathSync.native(path.dirname(resolvedPath))
        );
      } catch {
        return false;
      }
    });
  }

  const byExactId = sessions.find(
    (item) => item.id === trimmed || path.basename(item.filePath) === trimmed,
  );
  if (byExactId) return byExactId;

  const byPrefix = sessions.filter((item) => item.id.startsWith(trimmed));
  if (byPrefix.length === 1) return byPrefix[0];

  return undefined;
}

/**
 * Resolves a saved Docker session before deciding on container permissions and mounts.
 */
export function resolveColdDockerResume(options: {
  resumeArg: string;
  sessionsDir?: string;
  dockerSessionsDir?: string;
  bridgeDir?: string;
  dockerOnly?: boolean;
  explicitConnect?: readonly string[];
  cwd?: string;
}): ColdDockerResumeTarget | null {
  const raw = options.resumeArg.trim();
  const trimmed =
    options.dockerOnly && path.dirname(raw) === dockerDefaults.guestStateDir
      ? path.basename(raw)
      : raw;
  if (!trimmed) return null;

  const dockerDir =
    options.dockerSessionsDir ??
    options.sessionsDir ??
    defaultDockerSessionsDir();

  const sharedStorage = options.sessionsDir && !options.dockerSessionsDir;
  if (
    !sharedStorage &&
    !options.dockerOnly &&
    findMatchingSummary(SessionStore.list(options.sessionsDir), trimmed)
  )
    return null;
  const dockerMatch = findMatchingSummary(
    SessionStore.list(dockerDir, { includeDockerHistory: true }),
    trimmed,
  );
  if (
    !dockerMatch ||
    (sharedStorage && !isDockerGuestDir(dockerMatch.connectedDirs[0]))
  )
    return null;

  const hostDirectories = resolveDockerSessionHostDirs(
    dockerMatch.connectedDirs,
    {
      sessionId: dockerMatch.id,
      explicitConnect: options.explicitConnect,
      bridgeDir: options.bridgeDir,
      cwd: options.cwd,
    },
  );
  return { summary: dockerMatch, hostDirectories, sessionsDir: dockerDir };
}

function resolveTargetSessionId(
  resumeArg: string,
  sessionsDir?: string,
  runtimePreference?: BridgeRuntime,
  dockerSessionsDir?: string,
  bridgeDir?: string,
): string | undefined {
  const trimmed = resumeArg.trim();
  if (!trimmed) return undefined;
  const listed = listResumableSessions({
    sessionsDir,
    dockerSessionsDir,
    bridgeDir,
    runtimeFilter: runtimePreference,
  });
  const matched = findMatchingSummary(listed, trimmed);
  if (matched) return matched.id;

  return trimmed;
}

function matchAttachableSession(
  live: readonly LiveBridgeSession[],
  resumeArg: string,
  sessionsDir?: string,
  runtimePreference?: BridgeRuntime,
  dockerSessionsDir?: string,
  bridgeDir?: string,
): LiveBridgeSession | undefined {
  const attachable = live.filter(
    (entry) =>
      typeof entry.record.attachSocketPath === "string" &&
      entry.record.attachSocketPath.length > 0 &&
      existsSync(entry.record.attachSocketPath),
  );
  if (!attachable.length) return undefined;

  const targetId = resolveTargetSessionId(
    resumeArg,
    sessionsDir,
    runtimePreference,
    dockerSessionsDir,
    bridgeDir,
  );
  if (!targetId) return undefined;

  const exactMatches = attachable.filter(
    (entry) => entry.record.sessionId === targetId,
  );
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1 && runtimePreference) {
    return (
      exactMatches.find((e) => e.record.runtime === runtimePreference) ??
      exactMatches[0]
    );
  }
  if (exactMatches.length > 1) return exactMatches[0];

  if (targetId.length >= 6) {
    const prefixMatches = attachable.filter((entry) =>
      entry.record.sessionId.startsWith(targetId),
    );
    if (prefixMatches.length === 1) return prefixMatches[0];
  }

  return undefined;
}

/**
 * Attempts to hot-attach the current TUI to an already-running headless session matching `resumeArg`.
 * Returns `{ attached: false }` when no live attachable session matches (or when a stale record is cleaned up)
 * so the caller can fall back to cold `--resume`.
 * Throws if the session is live and already has another TUI attached.
 */
export async function tryAttachResume(
  options: TryAttachResumeOptions,
): Promise<TryAttachResumeResult> {
  const resumeArg = options.resumeArg?.trim();
  if (!resumeArg) return { attached: false };

  const live = listLiveBridgeSessions(options.bridgeDir);
  const match = matchAttachableSession(
    live,
    resumeArg,
    options.sessionsDir,
    options.runtimePreference,
    options.dockerSessionsDir,
    options.bridgeDir,
  );
  if (!match || !match.record.attachSocketPath) return { attached: false };
  assertAttachPermission(
    match.record.sessionId,
    match.record.permission,
    options.permission,
  );

  const writeNotice =
    options.writeNotice ?? ((text: string) => process.stderr.write(text));

  if (options.ignoredFlags?.length) {
    writeNotice(
      `${YELLOW}[warning] Attaching to running session ${match.record.sessionId.slice(0, 8)}; startup options (${options.ignoredFlags.join(", ")}) are ignored. Use slash commands inside the session to change settings.${RESET}\n`,
    );
  }

  try {
    const result = await connectAttachedTerminal(
      match.record.attachSocketPath,
      options.terminalOptions,
    );
    if (result.reason === "detached") {
      writeNotice(
        `${DIM}Detached from TUI. Background session ${match.record.sessionId.slice(0, 8)} is still running; use \`axiom --resume ${match.record.sessionId}\` to reconnect.${RESET}\n`,
      );
    } else if (result.message) {
      writeNotice(
        `${DIM}Background session ended: ${result.message}${RESET}\n`,
      );
    }
    return { attached: true, record: match.record, result };
  } catch (error) {
    if (error instanceof AttachError && error.code === "ALREADY_ATTACHED") {
      throw new Error(
        `Session ${match.record.sessionId} already has an attached terminal.`,
        { cause: error },
      );
    }
    if (!isPidAlive(match.record.pid)) {
      cleanupStaleRecord(match);
      return { attached: false };
    }
    if (
      error instanceof AttachError &&
      (error.code === "CONNECT_FAILED" || error.code === "HANDSHAKE_TIMEOUT")
    ) {
      return { attached: false };
    }
    throw error;
  }
}
