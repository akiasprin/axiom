import path from "node:path";
import type { PermissionMode } from "@axiom/core";
import { resolveSessionsDir, SessionStore } from "@axiom/harness";
import { sessionDefaults, toolDefaults } from "@axiom/settings";

/** A running session changes its permission only through its own /permission command. */
export function assertAttachPermission(
  sessionId: string,
  current: PermissionMode,
  requested?: PermissionMode,
): void {
  if (requested !== undefined && current !== requested)
    throw new Error(
      `Session ${sessionId} is running with permission ${current} (requested ${requested}). Attach without --permission and use /permission in the session to change it.`,
    );
}

/**
 * Resuming restores the saved permission. An explicit --permission is the user's
 * change and is recorded like /permission. SSH resumes must name the current
 * permission because the devbox worker checks its sandbox before the session opens.
 */
export function openOrCreateSession(
  connectedDirs: readonly string[],
  modelId: string,
  permission: PermissionMode | undefined,
  resumeArg?: string,
  sessionsDir?: string,
  strictScope = false,
  initialWorktreeBase?: string,
): SessionStore {
  if (!resumeArg) {
    return SessionStore.create({
      connectedDirs,
      modelId,
      permission: permission ?? toolDefaults.universal.permission,
      sessionsDir,
      writer: true,
      discardEmptyOnClose: true,
      initialWorktreeBase,
    });
  }
  const open = (filePath: string) =>
    SessionStore.open(filePath, {
      sessionsDir,
      writer: true,
      validateHeader(header) {
        if (
          strictScope &&
          (header.permission !== permission ||
            JSON.stringify(header.connectedDirs) !==
              JSON.stringify(connectedDirs))
        ) {
          throw new Error(
            `The saved SSH session uses permission ${header.permission} with its original connected directories. Reconnect with --permission ${header.permission} and the same --connect directories.`,
          );
        }
      },
    });
  const sessionPath =
    !path.isAbsolute(resumeArg) && !resumeArg.includes(path.sep)
      ? path.join(
          resolveSessionsDir(sessionsDir),
          resumeArg.endsWith(sessionDefaults.fileExt)
            ? resumeArg
            : `${resumeArg}${sessionDefaults.fileExt}`,
        )
      : path.resolve(resumeArg);
  const session = open(sessionPath);
  try {
    if (permission !== undefined) session.setPermission(permission);
  } catch (error) {
    session.close();
    throw error;
  }
  return session;
}
