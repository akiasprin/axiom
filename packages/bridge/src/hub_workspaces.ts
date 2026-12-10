import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { resolveSessionsDir, SessionStore } from "@axiom/harness";
import { dockerDefaults, dockerWorkspaceAlias } from "@axiom/settings";
import {
  readSafeJson,
  type BridgeDirectories,
  type BridgeRuntime,
} from "./protocol.ts";
import type { SavedSession } from "./hub_helpers.ts";

export interface HubWorkspaceScope {
  readonly allowedDirs: readonly string[];
  readonly dirs: BridgeDirectories;
  readonly sessionsDir?: string;
}

export function isCanonicalWorkspaceAllowed(
  allowedDirs: readonly string[],
  dir: string,
): boolean {
  return allowedDirs.some((allowed) => {
    const prefix = allowed.endsWith(path.sep)
      ? allowed
      : `${allowed}${path.sep}`;
    return dir === allowed || dir.startsWith(prefix);
  });
}

export function isWorkspaceAllowed(
  allowedDirs: readonly string[],
  dir: string,
): boolean {
  let normalized: string;
  try {
    normalized = realpathSync.native(path.resolve(dir));
  } catch {
    normalized = path.resolve(dir);
  }
  return isCanonicalWorkspaceAllowed(allowedDirs, normalized);
}

export function resolveDockerHostWorkspace(
  scope: HubWorkspaceScope,
  guestDir: string,
): string | undefined {
  const prefix = `${dockerDefaults.guestWorkspaceRoot}/`;
  if (!guestDir.startsWith(prefix)) return undefined;
  const alias = guestDir.slice(prefix.length);
  if (!/^[a-f0-9]{24}$/.test(alias)) return undefined;
  const root = scope.allowedDirs.find(
    (dir) => dockerWorkspaceAlias(dir) === alias,
  );
  try {
    const workspace =
      root ??
      readSafeJson(
        path.join(scope.dirs.dockerWorkspacesDir, `${alias}.json`),
        32_768,
      );
    if (typeof workspace !== "string" || !path.isAbsolute(workspace))
      return undefined;
    const canonical = realpathSync.native(workspace);
    return isCanonicalWorkspaceAllowed(scope.allowedDirs, canonical) &&
      dockerWorkspaceAlias(canonical) === alias &&
      statSync(canonical).isDirectory()
      ? canonical
      : undefined;
  } catch {
    return undefined;
  }
}

export function resolveDockerHostDirectories(
  scope: HubWorkspaceScope,
  connectedDirs: readonly string[],
  primaryHostWorkspace: string,
): string[] {
  const resolved = [primaryHostWorkspace];
  for (const guestDir of connectedDirs.slice(1)) {
    const hostDir = resolveDockerHostWorkspace(scope, guestDir);
    if (hostDir && !resolved.includes(hostDir)) resolved.push(hostDir);
  }
  return resolved;
}

export function savedSessionDirectories(
  sessionsDir?: string,
): Array<[string, BridgeRuntime]> {
  const dirs: Array<[string, BridgeRuntime]> = [
    [resolveSessionsDir(sessionsDir), "local"],
  ];
  if (!sessionsDir)
    dirs.push([path.join(homedir(), dockerDefaults.hostSessionsDir), "docker"]);
  return dirs;
}

export function listSavedSessions(scope: HubWorkspaceScope): SavedSession[] {
  const results: SavedSession[] = [];
  const seen = new Set<string>();
  for (const [sessionsDir, defaultRuntime] of savedSessionDirectories(
    scope.sessionsDir,
  )) {
    try {
      for (const item of SessionStore.list(sessionsDir, {
        includeDockerHistory: true,
      })) {
        if (seen.has(item.id)) continue;
        const primaryDir = item.connectedDirs[0];
        if (!primaryDir) continue;
        const dockerWorkspace = resolveDockerHostWorkspace(scope, primaryDir);
        const hostWorkspace =
          dockerWorkspace ??
          (isWorkspaceAllowed(scope.allowedDirs, primaryDir)
            ? primaryDir
            : undefined);
        if (!hostWorkspace) continue;
        const runtime = dockerWorkspace ? "docker" : defaultRuntime;
        seen.add(item.id);
        results.push({ summary: item, hostWorkspace, runtime, sessionsDir });
      }
    } catch {
      // History listing is best-effort.
    }
  }
  return results;
}
