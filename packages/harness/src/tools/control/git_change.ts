/**
 * In Docker mode, Git hooks and configuration are read-only inside the container because Git on
 * the host would run them. This tool asks the host to make one such change: the host validates
 * the request against its own mount table and applies it under the host session's permission.
 */
import {
  resolvePermissions,
  type AgentTool,
  type PermissionMode,
} from "@axiom/core";
import { gitChangeLimits, gitChangeTargetLimits } from "@axiom/settings";
import { toolPrompts } from "../../prompts/tools.ts";
import {
  canonicalizePath,
  isAncestor,
  resolveSafePath,
} from "../files/fs_utils.ts";

export type GitChangeAction =
  "set_config" | "unset_config" | "write_hook" | "delete_hook";

export interface GitChangeRequest {
  /** Repository or any directory inside it, as the container sees it. */
  repository: string;
  action: GitChangeAction;
  key?: string;
  value?: string;
  hook?: string;
  content?: string;
  justification: string;
}

export interface GitChangeResult {
  applied: boolean;
  message: string;
}

export const gitChangeActions: readonly GitChangeAction[] = [
  "set_config",
  "unset_config",
  "write_hook",
  "delete_hook",
];

/** Hook names Git runs; any other file in a hooks directory is never executed by Git. */
export const gitHookNames = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "post-index-change",
] as const;

export { gitChangeLimits };

const configKey = /^[a-z][a-z0-9-]*(?:\.[^\x00-\x1f\x7f]+)?\.[a-z][a-z0-9-]*$/i;
const control = /[\x00-\x08\x0a-\x1f\x7f-\x9f]|\p{Cf}/u;

/**
 * Keys that change where Git looks for hooks or configuration. The running container's read-only
 * mounts were planned from the old values, so these are refused and left to the user on the host.
 */
export function changesGitProtection(key: string): boolean {
  const name = key.toLowerCase();
  return (
    name === "core.hookspath" ||
    name === "include.path" ||
    /^includeif\..+\.path$/.test(name) ||
    name === "core.worktree" ||
    name === "core.repositoryformatversion" ||
    name.startsWith("extensions.")
  );
}

/** Configuration Git on the host would execute as a program or shell command. */
export function runsProgram(key: string, value = ""): boolean {
  const name = key.toLowerCase();
  if (/^alias\..+$/.test(name) || /^submodule\..+\.update$/.test(name))
    return value.trimStart().startsWith("!");
  return /^(?:core\.(?:fsmonitor|sshcommand|pager|editor|askpass|gitproxy)|sequence\.editor|diff\.external|diff\..+\.(?:command|textconv)|filter\..+\.(?:clean|smudge|process)|merge\..+\.driver|credential(?:\..+)?\.helper|gpg(?:\..+)?\.program|pager\..+|remote\..+\.(?:uploadpack|receivepack|vcs)|(?:difftool|mergetool)\..+\.(?:cmd|path)|web\.browser|browser\..+\.(?:cmd|path)|man\..+\.(?:cmd|path)|sendemail\..+|init\.templatedir|protocol\.(?:.+\.)?allow|uploadpack\..+|interactive\.difffilter)$/.test(
    name,
  );
}

/** Structural validation shared by the container tool and the host, which trusts nothing it receives. */
export function validateGitChange(value: unknown): GitChangeRequest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Git change request.");
  const request = value as Record<string, unknown>;
  const text = (
    name: string,
    max: number,
    optional = false,
  ): string | undefined => {
    const field = request[name];
    if (field === undefined && optional) return undefined;
    if (
      typeof field !== "string" ||
      field.length > max ||
      (name !== "value" && name !== "content" && !field.trim())
    ) {
      throw new Error(`Invalid ${name}.`);
    }
    return field;
  };
  const action = request.action;
  if (
    typeof action !== "string" ||
    !gitChangeActions.includes(action as GitChangeAction)
  )
    throw new Error("Invalid action.");
  const repository = text("repository", gitChangeTargetLimits.repositoryChars)!;
  if (control.test(repository))
    throw new Error("The repository path contains control characters.");
  const justification = text(
    "justification",
    gitChangeLimits.justificationChars,
  )!;
  if (control.test(justification))
    throw new Error("The justification must be one line of visible text.");
  const change: GitChangeRequest = {
    repository,
    action: action as GitChangeAction,
    justification,
  };
  if (action === "set_config" || action === "unset_config") {
    const key = text("key", gitChangeTargetLimits.keyChars)!;
    if (!configKey.test(key) || control.test(key))
      throw new Error(
        "Invalid configuration key; use section.name or section.subsection.name.",
      );
    change.key = key;
    if (action === "set_config") {
      change.value = text("value", gitChangeLimits.valueChars)!;
      if (control.test(change.value))
        throw new Error(
          "Configuration values must be one line without control characters.",
        );
    } else if (request.value !== undefined)
      throw new Error("unset_config takes no value.");
    if (request.hook !== undefined || request.content !== undefined)
      throw new Error("Configuration changes take no hook or content.");
  } else {
    const hook = text("hook", 64)!;
    if (!(gitHookNames as readonly string[]).includes(hook))
      throw new Error(`Unknown hook name ${hook}.`);
    change.hook = hook;
    if (action === "write_hook") {
      const content = text("content", gitChangeLimits.hookBytes)!;
      if (
        Buffer.byteLength(content) > gitChangeLimits.hookBytes ||
        content.includes("\0")
      )
        throw new Error("Hook content must be text up to 64 KB.");
      if (!content.trim())
        throw new Error(
          "Hook content is empty; use delete_hook to remove a hook.",
        );
      change.content = content;
    } else if (request.content !== undefined)
      throw new Error("delete_hook takes no content.");
    if (request.key !== undefined || request.value !== undefined)
      throw new Error("Hook changes take no key or value.");
  }
  return change;
}

export function createGitChangeTool(
  requestChange: (
    change: GitChangeRequest,
    signal?: AbortSignal,
  ) => Promise<GitChangeResult>,
  permission?: PermissionMode,
): AgentTool<Partial<GitChangeRequest>> {
  const autoApprove =
    permission !== undefined && resolvePermissions(permission).autoApprove;
  return {
    name: "request_git_change",
    description: autoApprove
      ? toolPrompts.gitChange.bypassDescription
      : toolPrompts.gitChange.description,
    parameters: {
      type: "object",
      properties: {
        repository: {
          type: "string",
          minLength: 1,
          maxLength: gitChangeTargetLimits.repositoryChars,
          description: toolPrompts.gitChange.repository,
        },
        action: {
          type: "string",
          enum: [...gitChangeActions],
          description: toolPrompts.gitChange.action,
        },
        key: {
          type: "string",
          minLength: 3,
          maxLength: gitChangeTargetLimits.keyChars,
          description: toolPrompts.gitChange.key,
        },
        value: {
          type: "string",
          maxLength: gitChangeLimits.valueChars,
          description: toolPrompts.gitChange.value,
        },
        hook: {
          type: "string",
          enum: [...gitHookNames],
          description: toolPrompts.gitChange.hook,
        },
        content: {
          type: "string",
          minLength: 1,
          maxLength: gitChangeLimits.hookBytes,
          description: toolPrompts.gitChange.content,
        },
        justification: {
          type: "string",
          minLength: 1,
          maxLength: gitChangeLimits.justificationChars,
          description: autoApprove
            ? "Why the change is needed."
            : toolPrompts.gitChange.justification,
        },
      },
      required: ["action", "justification"],
      additionalProperties: false,
    },
    async execute(args, ctx) {
      let change: GitChangeRequest;
      try {
        const repository = resolveSafePath(
          ctx,
          args.repository ?? ctx.connectedDirs[0] ?? "",
        ).canonicalPath;
        if (
          !ctx.connectedDirs.some((root) =>
            isAncestor(canonicalizePath(root), repository),
          )
        )
          throw new Error(
            "The repository must be inside a connected directory.",
          );
        change = validateGitChange({ ...args, repository });
      } catch (error) {
        return { content: `ERROR: ${(error as Error).message}`, isError: true };
      }
      if (change.key && changesGitProtection(change.key)) {
        return {
          content: `REFUSED: ${change.key} changes where Git reads hooks or configuration. Ask the user to set it on the host and restart the session.`,
          isError: true,
        };
      }
      ctx.signal?.throwIfAborted();
      const result = await requestChange(change, ctx.signal);
      return result.applied
        ? {
            content: result.message,
            ...(autoApprove ? { meta: { approval: "automatic" } } : {}),
          }
        : { content: `NOT_APPLIED: ${result.message}`, isError: true };
    },
  };
}
