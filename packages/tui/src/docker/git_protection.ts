import path from "node:path";
import {
  planGitProtection,
  readGitConfig,
  type GitDirectoryPointer,
} from "@axiom/harness/git-protection";

export { planGitProtection };

function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** Return content for a read-only guest copy if the original pointer can no longer resolve. */
export function projectedGitPointer(
  file: string,
  pointer: GitDirectoryPointer,
  root: string,
  mounts: ReadonlyMap<string, string>,
): string | undefined {
  const guestFile = guestPath(root, mounts.get(root)!, file);
  const aliases = [
    root,
    ...[...mounts.keys()].filter((host) => host !== root),
  ].filter((host) => inside(host, pointer.target));
  for (const host of aliases) {
    const target = guestPath(host, mounts.get(host)!, pointer.target);
    if (pointer.worktree) {
      const { path: worktree, configured } = pointer.worktree;
      const guestWorktree = path.posix.resolve(target, configured);
      if (
        ![...mounts].some(
          ([source, guest]) =>
            inside(source, worktree) &&
            guestPath(source, guest, worktree) === guestWorktree,
        )
      )
        continue;
    }
    if (
      path.posix.resolve(path.posix.dirname(guestFile), pointer.value) ===
      target
    )
      return undefined;
    return `${pointer.prefix}${target}\n`;
  }
  throw new Error(
    `Git directory pointer ${file} needs its worktree and Git metadata in the same connected layout. Connect a directory containing both.`,
  );
}

/** Container location of a host path under a mounted root. */
export function guestPath(
  hostRoot: string,
  guestRoot: string,
  hostPath: string,
): string {
  return path.posix.join(
    guestRoot,
    ...path.relative(hostRoot, hostPath).split(path.sep),
  );
}

/** System-level Git config for the container: the host identity as a fallback, nothing executable. */
export function containerGitConfig(cwd: string): string {
  const read = (key: string) => {
    const value = readGitConfig(["--get", key], { cwd })?.trim();
    return value && !/[\x00-\x1f\x7f"\\]/.test(value) ? value : undefined;
  };
  const name = read("user.name");
  const email = read("user.email");
  return [
    "# Written by the Axiom Docker launcher. Repository settings override these values.",
    ...(name || email
      ? [
          "[user]",
          ...(name ? [`\tname = "${name}"`] : []),
          ...(email ? [`\temail = "${email}"`] : []),
        ]
      : []),
    // Bind mounts can show host-owned files under another uid (rootless Docker, user namespaces).
    "[safe]",
    "\tdirectory = *",
    "",
  ].join("\n");
}
