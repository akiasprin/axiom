/**
 * Host half of request_git_change. A request from the container is untrusted: it is validated
 * again, its repository is mapped through the host's own mount table, and the approval panel is
 * built here from what is actually on disk. The host applies an approved change itself, writing
 * files in place so read-only bind mounts in the container see the new content at once.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FileAccessMode } from "@axiom/core";
import {
  changesGitProtection,
  runsProgram,
  validateGitChange,
  type GitChangeRequest,
  type GitChangeResult,
} from "@axiom/harness/tools";
import { dockerDefaults } from "@axiom/settings";

export interface GitChangeApproval {
  kind: "git_change";
  /** What will happen, for example "Set remote.origin.url". */
  title: string;
  /** Single-line facts shown above the content. */
  fields: Array<[label: string, value: string]>;
  /** A hook script to be written, or the script a deletion removes. */
  content?: string;
  /** Shown when Git on the host would run what is being approved. */
  warning?: string;
  justification: string;
}

export interface PreparedGitChange {
  approval: GitChangeApproval;
  apply(): GitChangeResult;
}

type Mounts = ReadonlyArray<readonly [host: string, guest: string]>;

function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function lstatOrUndefined(target: string): Stats | undefined {
  try {
    return lstatSync(target);
  } catch {
    return undefined;
  }
}

function digest(bytes: Buffer | undefined): string {
  return bytes ? createHash("sha256").update(bytes).digest("hex") : "missing";
}

/** Host git with no inherited GIT_* overrides; `git config` runs no hooks or fsmonitor. */
function git(args: readonly string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: dockerDefaults.git.commandTimeoutMs,
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
      ),
    });
  } catch {
    return undefined;
  }
}

function lineCount(text: string): number {
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** Map a container path to the host through the launcher's mounts, refusing links that leave the root. */
function hostDirectory(
  guestInput: string,
  mounts: Mounts,
): { host: string; root: string } {
  if (!guestInput.startsWith("/"))
    throw new Error("The repository must be an absolute container path.");
  const guest = path.posix.normalize(guestInput);
  const mount = mounts.find(
    ([, root]) => guest === root || guest.startsWith(`${root}/`),
  );
  if (!mount)
    throw new Error("The repository is not inside a connected directory.");
  const [hostRoot, guestRoot] = mount;
  const candidate = path.join(
    hostRoot,
    ...path.posix.relative(guestRoot, guest).split("/").filter(Boolean),
  );
  let real: string;
  try {
    real = realpathSync.native(candidate);
  } catch {
    throw new Error("The repository path does not exist on the host.");
  }
  if (!inside(hostRoot, real))
    throw new Error("The repository path leaves its connected directory.");
  return { host: real, root: hostRoot };
}

/** The repository's Git directory, worktree, and the directory holding its shared config and hooks. */
function findRepository(start: string, root: string, mounts: Mounts) {
  for (
    let directory = start;
    inside(root, directory);
    directory = path.dirname(directory)
  ) {
    const dotGit = path.join(directory, ".git");
    const info = lstatOrUndefined(dotGit);
    if (info?.isSymbolicLink())
      throw new Error(
        "This repository's .git is a symbolic link, which is not supported.",
      );
    let gitDir: string | undefined;
    if (info?.isDirectory()) gitDir = dotGit;
    else if (info?.isFile()) {
      const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(
        readFileSync(dotGit, "utf8"),
      )?.[1];
      if (!pointer)
        throw new Error("This repository's .git file is not a gitdir pointer.");
      gitDir = realpathSync.native(path.resolve(directory, pointer));
    }
    if (gitDir) {
      if (!mounts.some(([host]) => inside(host, gitDir!)))
        throw new Error(
          "The repository's Git directory is outside the connected directories.",
        );
      let common = gitDir;
      const commondir = lstatOrUndefined(path.join(gitDir, "commondir"));
      if (commondir?.isFile())
        common = realpathSync.native(
          path.resolve(
            gitDir,
            readFileSync(path.join(gitDir, "commondir"), "utf8").trim(),
          ),
        );
      if (!mounts.some(([host]) => inside(host, common)))
        throw new Error(
          "The repository's Git directory is outside the connected directories.",
        );
      return { worktree: directory, gitDir, common };
    }
    if (directory === root) break;
  }
  throw new Error("The path is not inside a Git repository.");
}

function regularFile(target: string, label: string): Buffer | undefined {
  const info = lstatOrUndefined(target);
  if (!info) return undefined;
  if (!info.isFile()) throw new Error(`${label} is not a regular file.`);
  return readFileSync(target);
}

export function prepareGitChange(
  input: unknown,
  mounts: Mounts,
  permission: FileAccessMode,
): PreparedGitChange {
  const change: GitChangeRequest = validateGitChange(input);
  if (permission !== "read-write")
    throw new Error(
      "Connected directories are read-only in this session, so Git changes are not allowed.",
    );
  const { host, root } = hostDirectory(change.repository, mounts);
  const { worktree, common } = findRepository(host, root, mounts);
  const configFile = path.join(common, "config");
  const repository: [string, string] = ["Repository", worktree];

  if (change.action === "set_config" || change.action === "unset_config") {
    const key = change.key!;
    if (changesGitProtection(key))
      throw new Error(
        `${key} changes where Git reads hooks or configuration. Set it on the host and restart the session.`,
      );
    const before = regularFile(configFile, "The repository configuration");
    if (!before) throw new Error("The repository has no configuration file.");
    const current =
      git(["config", "--file", configFile, "--get-all", "--", key])
        ?.split("\n")
        .filter((line) => line !== "") ?? [];
    if (change.action === "unset_config" && current.length === 0)
      throw new Error(`${key} is not set in this repository.`);
    const warning =
      change.action === "set_config" && runsProgram(key, change.value)
        ? "Git on the host will run this value as a program or shell command."
        : undefined;
    return {
      approval: {
        kind: "git_change",
        title: `${change.action === "set_config" ? "Set" : "Unset"} ${key}`,
        fields: [
          repository,
          ["Current", current.length ? current.join("  ·  ") : "(not set)"],
          ...(change.action === "set_config"
            ? [["New value", change.value!] as [string, string]]
            : []),
        ],
        ...(warning ? { warning } : {}),
        justification: change.justification,
      },
      apply() {
        const latest = regularFile(configFile, "The repository configuration");
        if (digest(latest) !== digest(before)) {
          return {
            applied: false,
            message:
              "The repository configuration changed after the request was shown. Nothing was changed; request it again.",
          };
        }
        const scratch = mkdtempSync(
          path.join(os.tmpdir(), "axiom-git-change-"),
        );
        try {
          const copy = path.join(scratch, "config");
          writeFileSync(copy, latest!, { mode: 0o600 });
          const args =
            change.action === "set_config"
              ? [
                  "config",
                  "--file",
                  copy,
                  "--replace-all",
                  "--",
                  key,
                  change.value!,
                ]
              : ["config", "--file", copy, "--unset-all", "--", key];
          execFileSync("git", args, {
            stdio: ["ignore", "ignore", "pipe"],
            timeout: dockerDefaults.git.commandTimeoutMs,
            env: Object.fromEntries(
              Object.entries(process.env).filter(
                ([name]) => !name.startsWith("GIT_"),
              ),
            ),
          });
          // Rewrite in place: a file bind mount in the container keeps pointing at this inode.
          writeFileSync(configFile, readFileSync(copy));
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
        return {
          applied: true,
          message:
            change.action === "set_config"
              ? `Set ${key} in ${change.repository}.`
              : `Removed ${key} from ${change.repository}.`,
        };
      },
    };
  }

  // Hooks live in core.hooksPath when it is set, which Docker mode only protects inside connected directories.
  const configured =
    git([
      "config",
      "--file",
      configFile,
      "--includes",
      "--get",
      "core.hooksPath",
    ])?.trim() ||
    git([
      "config",
      "--global",
      "--includes",
      "--get",
      "core.hooksPath",
    ])?.trim();
  const expanded = configured?.startsWith("~/")
    ? path.join(os.homedir(), configured.slice(2))
    : configured;
  const hooksDir = expanded
    ? path.resolve(worktree, expanded)
    : path.join(common, "hooks");
  let realHooks: string;
  try {
    realHooks = realpathSync.native(hooksDir);
  } catch {
    throw new Error(
      `The hooks directory ${hooksDir} does not exist on the host.`,
    );
  }
  if (
    realHooks !== hooksDir &&
    realHooks.toLowerCase() !== hooksDir.toLowerCase()
  )
    throw new Error(
      "The hooks directory is a symbolic link, which is not supported.",
    );
  if (!mounts.some(([mountHost]) => inside(mountHost, realHooks))) {
    throw new Error(
      `The hooks directory ${realHooks} is outside the connected directories. Change hooks there on the host.`,
    );
  }
  const hookFile = path.join(realHooks, change.hook!);
  const before = regularFile(hookFile, "The existing hook");
  const existing = before?.toString("utf8");
  if (change.action === "delete_hook" && existing === undefined)
    throw new Error(`There is no ${change.hook} hook to delete.`);
  return {
    approval: {
      kind: "git_change",
      title: `${change.action === "write_hook" ? "Write" : "Delete"} the ${change.hook} hook`,
      fields: [
        repository,
        ["Hook file", hookFile],
        [
          "Effect",
          change.action === "delete_hook"
            ? `removes the existing script (${lineCount(existing!)} lines)`
            : existing === undefined
              ? "creates a new executable script"
              : `replaces the existing script (${lineCount(existing)} lines)`,
        ],
      ],
      content: change.action === "write_hook" ? change.content! : existing!,
      ...(change.action === "write_hook"
        ? {
            warning: `Git on the host will run this script as the ${change.hook} hook.`,
          }
        : {}),
      justification: change.justification,
    },
    apply() {
      if (
        digest(regularFile(hookFile, "The existing hook")) !== digest(before)
      ) {
        return {
          applied: false,
          message:
            "The hook changed after the request was shown. Nothing was changed; request it again.",
        };
      }
      if (change.action === "delete_hook") {
        unlinkSync(hookFile);
        return {
          applied: true,
          message: `Deleted the ${change.hook} hook in ${change.repository}.`,
        };
      }
      writeFileSync(hookFile, change.content!, { mode: 0o755 });
      chmodSync(hookFile, 0o755);
      return {
        applied: true,
        message: `Wrote the ${change.hook} hook in ${change.repository}.`,
      };
    },
  };
}
