import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import type { FileAccessMode, ToolContext } from "@axiom/core";
import { isGitMetadataPath } from "../files/fs_utils.ts";

export type SandboxScope = Pick<
  ToolContext,
  "connectedDirs" | "tempDir" | "sessionArtifactDirs" | "flowWorkspaceRoot"
>;

/** Prepare the mount points without ever granting access to their shared parent. */
export function sandboxSessionDirs(
  scope: SandboxScope,
  access: FileAccessMode,
) {
  return (scope.sessionArtifactDirs ?? []).filter((dir) => {
    try {
      if (isGitMetadataPath(dir)) return false;
      if (
        access === "read-write" &&
        !lstatSync(dir, { throwIfNoEntry: false })
      ) {
        const parent = path.dirname(dir);
        if (realpathSync.native(parent) !== parent) return false;
        try {
          mkdirSync(dir, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      return lstatSync(dir).isDirectory() && realpathSync.native(dir) === dir;
    } catch {
      return false;
    }
  });
}

// exec_command applies its own linked-worktree Git policy to the checkout.
export function gitProtectionRoots(
  scope: SandboxScope,
  roots: readonly string[],
) {
  return roots.filter((root) => root !== scope.flowWorkspaceRoot);
}
