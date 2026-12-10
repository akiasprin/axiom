import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  resolvePermissions,
  validateToolArguments,
  type AgentTool,
  type FileAccessMode,
  type PermissionMode,
  type ToolResult,
} from "@axiom/core";
import { toolDefaults, withoutModelApiKeys } from "@axiom/settings";
import { toolPrompts } from "../../prompts/tools.ts";
import type { CommandJobs } from "./command_jobs.ts";
import {
  commandNotStarted,
  startCapturedCommand,
  type CommandEvent,
  type CommandHandle,
  type CommandRunOptions,
} from "./command_runner.ts";
import {
  isAncestor,
  isGitMetadataPath,
  resolveSafePath,
} from "../files/fs_utils.ts";
import { getLinuxSandbox, linuxCommandArgs } from "./linux_sandbox.ts";
import {
  buildMacSandboxProfile,
  MACOS_SANDBOX_EXEC,
  resolveMacDeveloperDir,
  supportsSandboxedCommands as supportsMacSandbox,
} from "./macos_sandbox.ts";
import { startDockerReadOnlyCommand } from "./docker_read_only.ts";

const { defaultYieldAfterMs, inlineCommandMaxBytes, maxPurposeChars } =
  toolDefaults.execCommand;
const maxYieldAfterMs = 2_147_483_647; // Largest delay accepted by Node timers.

interface CommandInvocation {
  args: string[];
  scriptFile?: string;
  cleanup?: () => Promise<void>;
}

/**
 * Pass short commands directly via `bash -c`, and spill long commands to a
 * read-only temporary script file so they never hit OS `ARG_MAX` / `MAX_ARG_STRLEN`.
 */
async function prepareCommandInvocation(
  command: string,
  tempDir: string,
  maxInlineBytes = inlineCommandMaxBytes,
): Promise<CommandInvocation> {
  if (Buffer.byteLength(command, "utf8") <= maxInlineBytes) {
    return { args: ["-o", "pipefail", "-c", command] };
  }
  const parent = realpathSync.native(tempDir);
  const dir = await mkdtemp(path.join(parent, "exec-script-"));
  const scriptFile = path.join(dir, "command.sh");
  try {
    await writeFile(scriptFile, command, { encoding: "utf8", mode: 0o400 });
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return {
    args: ["-o", "pipefail", "--", scriptFile],
    scriptFile,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export function resolveFlowWorktreeGitDirs(flowRoot: string):
  | {
      dotGit: string;
      adminDir: string;
      commonDir: string;
    }
  | undefined {
  try {
    const dotGit = path.join(flowRoot, ".git");
    const info = lstatSync(dotGit);
    if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024) return;
    const match = /^gitdir:\s*(.+)$/.exec(readFileSync(dotGit, "utf8").trim());
    if (!match?.[1] || /[\x00-\x1f\x7f]/.test(match[1])) return;
    const adminDir = realpathSync.native(
      path.resolve(flowRoot, match[1].trim()),
    );
    if (!statSync(adminDir).isDirectory()) return;
    const commonFile = path.join(adminDir, "commondir");
    const commonInfo = lstatSync(commonFile);
    if (
      !commonInfo.isFile() ||
      commonInfo.nlink !== 1 ||
      commonInfo.size > 64 * 1024
    )
      return;
    const commonRel = readFileSync(commonFile, "utf8").trim();
    if (!commonRel || /[\x00-\x1f\x7f]/.test(commonRel)) return;
    const commonDir = realpathSync.native(path.resolve(adminDir, commonRel));
    if (
      !statSync(commonDir).isDirectory() ||
      !isAncestor(path.join(commonDir, "worktrees"), adminDir)
    )
      return;
    return { dotGit, adminDir, commonDir };
  } catch {
    return;
  }
}

export interface ExecCommandArgs {
  command: string;
  cwd?: string;
  timeout_ms?: number;
  sandbox_permissions?: "use_default" | "require_escalated";
  justification?: string;
  workspace_access?: "read_only";
  allow_stale_reads?: boolean;
  purpose?: string;
  mode?: "foreground" | "auto" | "managed";
  yield_after_ms?: number;
  watch_progress?: boolean;
}

type AccessArguments = {
  [
    Key in
      | "workspace_access"
      | "allow_stale_reads"
      | "purpose"
      | "sandbox_permissions"
  ]?: unknown;
};

/** The same validated mode is used by the writer guards and the executor. */
export function resolveExecCommandAccess(
  args: AccessArguments,
  permission: PermissionMode = toolDefaults.universal.permission,
): { readOnly: boolean; allowStaleReads: boolean } | ToolResult {
  const { bypassSandbox } = resolvePermissions(permission);
  const readOnly = args.workspace_access === "read_only";
  const allowStaleReads = args.allow_stale_reads === true;
  if (
    (args.workspace_access !== undefined && !readOnly) ||
    (args.allow_stale_reads !== undefined &&
      typeof args.allow_stale_reads !== "boolean")
  ) {
    return {
      content: "ERROR: invalid workspace access or stale-read option.",
      isError: true,
    };
  }
  if (
    !bypassSandbox &&
    readOnly &&
    args.sandbox_permissions === "require_escalated"
  ) {
    return {
      content: "ERROR: read_only requires sandboxed execution.",
      isError: true,
    };
  }
  const purpose = args.purpose;
  if (
    purpose !== undefined &&
    (typeof purpose !== "string" ||
      !purpose.trim() ||
      purpose.length > maxPurposeChars ||
      /[\x00-\x1f\x7f-\x9f]|\p{Cf}/u.test(purpose))
  ) {
    return {
      content: `ERROR: purpose must be a single non-empty line of up to ${maxPurposeChars} characters.`,
      isError: true,
    };
  }
  if (allowStaleReads && (!readOnly || !purpose)) {
    return {
      content:
        "ERROR: allow_stale_reads requires workspace_access=read_only and a purpose.",
      isError: true,
    };
  }
  return bypassSandbox
    ? { readOnly: false, allowStaleReads: false }
    : { readOnly, allowStaleReads };
}

// Replayed calls can contain the former strict schema's nullable fields. Drop
// only valid legacy options so guards, previews and the executor agree on access.
function normalizeBypassArguments(args: Record<string, unknown>) {
  const {
    workspace_access,
    allow_stale_reads,
    sandbox_permissions,
    justification,
    ...rest
  } = args;
  const access = resolveExecCommandAccess(
    {
      workspace_access: workspace_access ?? undefined,
      allow_stale_reads: allow_stale_reads ?? undefined,
      purpose: args.purpose,
    },
    "bypass-permissions",
  );
  if ("content" in access) return args;
  if (
    sandbox_permissions != null &&
    sandbox_permissions !== "use_default" &&
    sandbox_permissions !== "require_escalated"
  )
    return args;
  if (
    justification != null &&
    (typeof justification !== "string" ||
      justification.length > toolDefaults.execCommand.maxJustificationChars)
  )
    return args;
  return rest;
}

export function supportsSandboxedCommands(): boolean {
  return supportsMacSandbox() || getLinuxSandbox() !== null;
}

export function supportsCommandExecution(
  virtualized = false,
  permission: PermissionMode = toolDefaults.universal.permission,
): boolean {
  return virtualized || resolvePermissions(permission).bypassSandbox
    ? existsSync("/bin/bash")
    : supportsSandboxedCommands();
}

export function createExecCommandTool(
  permission: PermissionMode,
  virtualized = false,
  artifactInputPaths: readonly string[] = [],
  jobs?: CommandJobs,
  sandboxOnly = false,
  retainOutput?: CommandRunOptions["retainOutput"],
  /** File access the virtualized environment itself enforces, such as Docker mounts. */
  virtualizedBoundary?: FileAccessMode,
): AgentTool<ExecCommandArgs> {
  const { fileAccess, bypassSandbox } = resolvePermissions(permission);
  // A read-only permission inside a writable container needs the read-only helper for every command.
  const enforceReadOnly =
    virtualized &&
    fileAccess === "read-only" &&
    virtualizedBoundary === "read-write";
  const description = bypassSandbox
    ? virtualized
      ? toolPrompts.execCommand.virtualizedBypassDescription
      : toolPrompts.execCommand.bypassDescription
    : virtualized
      ? toolPrompts.execCommand.virtualizedDescription
      : toolPrompts.execCommand.description;
  const { maxJustificationChars } = toolDefaults.execCommand;
  const artifactEnv = Object.fromEntries(
    artifactInputPaths.map((file, index) => [
      `AXIOM_ARTIFACT_INPUT_${index + 1}`,
      file,
    ]),
  );
  const parameters = {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: toolPrompts.execCommand.command,
      },
      cwd: { type: "string", description: toolPrompts.execCommand.cwd },
      ...(bypassSandbox
        ? {}
        : {
            workspace_access: {
              type: "string",
              enum: ["read_only"],
              description: toolPrompts.execCommand.workspaceAccess,
            },
            allow_stale_reads: {
              type: "boolean",
              description: toolPrompts.execCommand.allowStaleReads,
            },
          }),
      purpose: {
        type: "string",
        maxLength: maxPurposeChars,
        description: bypassSandbox
          ? "State in one short line what this command is meant to check."
          : toolPrompts.execCommand.purpose,
      },
      timeout_ms: {
        type: "integer",
        description: toolPrompts.execCommand.timeout,
        minimum: toolDefaults.execCommand.minTimeoutMs,
        maximum: toolDefaults.execCommand.maxTimeoutMs,
      },
      ...(jobs
        ? {
            mode: {
              type: "string",
              enum: ["foreground", "auto", "managed"],
              description:
                "Auto (default when eligible) returns the result within the initial wait or a job ID at handoff. Managed returns a job ID after launch. " +
                (bypassSandbox
                  ? "Foreground waits for completion. Commands pause outside the Work stage of Worktree Flow. "
                  : "Foreground waits for completion and is required for host approval. In read-only sessions, set workspace_access=read_only for background work. Worktree Flow supports these modes during Work and allows only foreground inspection in other stages. ") +
                "Use exec_status, exec_wait, or exec_cancel with the job ID. Avoid editing paths a job is writing and check its result before using its output.",
            },
            yield_after_ms: {
              type: "integer",
              minimum: 0,
              maximum: maxYieldAfterMs,
              description: `Auto handoff wait in milliseconds (${defaultYieldAfterMs} if omitted). Ignored in foreground and managed modes.`,
            },
            watch_progress: {
              type: "boolean",
              description: `Enable progress and state reporting for explicit managed${bypassSandbox ? "" : " read-only"} commands. Atomically replace $AXIOM_EXEC_PROGRESS_FILE with a JSON checkpoint containing phase, completed, and stallAfterMs, or with {"state":"ready","condition":"…"}, {"state":"blocked","reason":"…"}, or {"watch":false} to clear the report and pause monitoring.`,
            },
          }
        : {}),
      ...(bypassSandbox || virtualized || sandboxOnly
        ? {}
        : {
            sandbox_permissions: {
              type: "string",
              enum: ["use_default", "require_escalated"],
              description: toolPrompts.execCommand.sandboxPermissions,
            },
            justification: {
              type: "string",
              maxLength: maxJustificationChars,
              description: toolPrompts.execCommand.justification,
            },
          }),
    },
    required: ["command"],
    additionalProperties: false,
  };
  return {
    name: "exec_command",
    ...(bypassSandbox ? { normalizeArguments: normalizeBypassArguments } : {}),
    description: [
      description,
      jobs && toolPrompts.execCommand.managedOutputGuidance,
      toolPrompts.execCommand.outputGuidance,
      retainOutput && toolPrompts.execCommand.cursorGuidance,
    ]
      .filter(Boolean)
      .join(" "),
    parameters,
    maxOutputChars:
      toolDefaults.execCommand.maxOutputChars +
      toolDefaults.execCommand.outputHeaderAllowance,
    async execute(args, ctx) {
      const access = resolveExecCommandAccess(args, permission);
      if ("content" in access) return access;
      if (typeof args.command !== "string" || !args.command.trim()) {
        return {
          content: "ERROR: command must be a non-empty string.",
          isError: true,
        };
      }
      if (args.command.includes("\0")) {
        return {
          content: "ERROR: command cannot contain null bytes.",
          isError: true,
        };
      }
      const flowRoot = ctx.flowWorkspaceRoot;
      const flowScoped = flowRoot !== undefined;
      if (bypassSandbox && ctx.flowForegroundOnly)
        return {
          content:
            "ERROR: Worktree Flow pauses writable commands outside the Work stage.",
          isError: true,
        };
      const requiresApproval =
        !bypassSandbox &&
        !virtualized &&
        args.sandbox_permissions === "require_escalated";
      if (
        !bypassSandbox &&
        (sandboxOnly || ctx.flowForegroundOnly) &&
        args.sandbox_permissions === "require_escalated"
      ) {
        return {
          content:
            "HOST_EXEC_DISABLED: this session requires sandboxed commands.",
          isError: true,
        };
      }
      const backgroundAllowed =
        !ctx.flowForegroundOnly &&
        (access.readOnly || fileAccess === "read-write");
      const defaultMode =
        jobs && !requiresApproval && backgroundAllowed ? "auto" : "foreground";
      const mode = args.mode === undefined ? defaultMode : args.mode;
      const watchProgress = args.watch_progress === true;
      if (
        bypassSandbox ||
        args.mode !== undefined ||
        args.yield_after_ms !== undefined ||
        args.watch_progress !== undefined
      ) {
        const error = validateToolArguments(
          bypassSandbox ? normalizeBypassArguments({ ...args }) : { ...args },
          parameters,
        );
        if (error)
          return {
            content: `ERROR: invalid exec_command arguments: ${error}.`,
            isError: true,
          };
      }
      if (watchProgress && mode !== "managed")
        return {
          content: "ERROR: watch_progress=true requires mode=managed.",
          isError: true,
        };
      if (watchProgress && !bypassSandbox && !access.readOnly)
        return {
          content:
            "ERROR: watch_progress=true requires workspace_access=read_only.",
          isError: true,
        };
      if (mode !== "foreground") {
        if (requiresApproval)
          return {
            content: "ERROR: direct host approval requires mode=foreground.",
            isError: true,
          };
        if (ctx.flowForegroundOnly)
          return {
            content:
              "ERROR: Worktree Flow allows only foreground inspection outside the Work stage.",
            isError: true,
          };
        if (!backgroundAllowed)
          return {
            content:
              "ERROR: background commands in a read-only session require workspace_access=read_only.",
            isError: true,
          };
      }
      let cwd: string;
      let canonicalCwd: string;
      try {
        if (flowScoped) {
          if (
            !path.isAbsolute(flowRoot) ||
            path.parse(flowRoot).root === flowRoot ||
            realpathSync.native(flowRoot) !== flowRoot ||
            !statSync(flowRoot).isDirectory()
          ) {
            throw new Error(
              "The Worktree Flow checkout must be a canonical directory.",
            );
          }
          if (
            ctx.connectedDirs.length !== 1 ||
            ctx.connectedDirs[0] !== flowRoot
          )
            throw new Error(
              "The connected directory must be exactly the Worktree Flow checkout.",
            );
          canonicalCwd = realpathSync.native(
            path.resolve(flowRoot, args.cwd ?? flowRoot),
          );
          if (!isAncestor(flowRoot, canonicalCwd))
            throw new Error("cwd must be inside the Worktree Flow checkout.");
          cwd = canonicalCwd;
        } else {
          const resolved = resolveSafePath(
            ctx,
            args.cwd ?? ctx.connectedDirs[0]!,
          );
          cwd = resolved.absPath;
          canonicalCwd = resolved.canonicalPath;
        }
        if (!statSync(cwd).isDirectory())
          throw new Error("cwd must be a directory.");
      } catch (error) {
        return {
          content: `ERROR: invalid command environment: ${(error as Error).message}`,
          isError: true,
        };
      }
      const timeoutMs = Math.min(
        toolDefaults.execCommand.maxTimeoutMs,
        Math.max(
          toolDefaults.execCommand.minTimeoutMs,
          Math.floor(args.timeout_ms ?? toolDefaults.execCommand.timeoutMs),
        ),
      );
      const bash = "/bin/bash";
      const readOnly = access.readOnly || enforceReadOnly;
      const scope = virtualizedBoundary
        ? `, environment ${virtualizedBoundary}`
        : "";
      const label = access.allowStaleReads
        ? `exec_command (session ${permission}; workspace read-only${scope}; stale reads allowed)`
        : readOnly
          ? `exec_command (session ${permission}; workspace read-only${scope})`
          : virtualized
            ? `exec_command (session ${permission}; environment ${virtualizedBoundary ?? "read-write"})`
            : "exec_command";
      const capture = {
        timeoutMs,
        maxOutputChars: toolDefaults.execCommand.maxOutputChars,
        retainOutput,
      };
      const startDirect = async (
        label: string,
        signal?: AbortSignal,
        onEvent?: (event: CommandEvent) => void,
        outputLog?: CommandRunOptions["outputLog"],
        progressScratch?: string,
      ): Promise<CommandHandle> => {
        let invocation: CommandInvocation | undefined;
        const cleanup = async () => {
          if (progressScratch) {
            await rm(progressScratch, { recursive: true, force: true }).catch(
              () => {},
            );
          }
          await invocation?.cleanup?.();
        };
        try {
          invocation = await prepareCommandInvocation(
            args.command,
            ctx.tempDir,
          );
          return startCapturedCommand({
            executable: bash,
            args: invocation.args,
            cwd,
            env: {
              ...withoutModelApiKeys(process.env),
              ...artifactEnv,
              TMPDIR: progressScratch ?? ctx.tempDir,
              TMP: progressScratch ?? ctx.tempDir,
              TEMP: progressScratch ?? ctx.tempDir,
              PAGER: "cat",
              GIT_PAGER: "cat",
            },
            ...capture,
            signal,
            onEvent,
            outputLog,
            label,
            progressScratch,
            cleanup,
          });
        } catch (error) {
          await cleanup();
          return commandNotStarted({
            content: `ERROR: failed to start ${label}: ${(error as Error).message}`,
            isError: true,
          });
        }
      };
      if (requiresApproval) {
        const justification = args.justification?.trim();
        if (!justification) {
          return {
            content:
              "HOST_EXEC_JUSTIFICATION_REQUIRED: explain why this command must run outside the sandbox.",
            isError: true,
          };
        }
        const hiddenControl = /[\x00-\x09\x0b-\x1f\x7f-\x9f]|\p{Cf}/u;
        const hiddenSingleLine = /[\x00-\x1f\x7f-\x9f]|\p{Cf}/u;
        if (
          hiddenControl.test(args.command) ||
          hiddenSingleLine.test(justification) ||
          hiddenSingleLine.test(cwd)
        ) {
          return {
            content:
              "HOST_EXEC_UNDISPLAYABLE: command, reason, or directory contains hidden control characters.",
            isError: true,
          };
        }
        if (!ctx.requestApproval) {
          return {
            content:
              "HOST_EXEC_APPROVAL_UNAVAILABLE: interactive approval is required for direct host execution.",
            isError: true,
          };
        }
        const approved = await ctx.requestApproval(
          {
            kind: "host_command",
            command: args.command,
            cwd,
            justification,
            timeoutMs,
            callId: ctx.callId,
          },
          ctx.signal,
        );
        if (!approved)
          return {
            content:
              "HOST_EXEC_DENIED: user declined direct host execution. The command was not run.",
            isError: true,
          };
        if (ctx.signal?.aborted)
          return {
            content: "HOST_EXEC_ABORTED: run was cancelled before execution.",
            isError: true,
          };
        try {
          if (flowScoped) {
            const current = realpathSync.native(
              path.resolve(flowRoot, args.cwd ?? flowRoot),
            );
            if (
              !isAncestor(flowRoot, current) ||
              current !== canonicalCwd ||
              !statSync(current).isDirectory()
            ) {
              throw new Error("working directory changed during approval");
            }
          } else {
            const current = resolveSafePath(
              ctx,
              args.cwd ?? ctx.connectedDirs[0]!,
            );
            if (
              current.canonicalPath !== canonicalCwd ||
              !statSync(current.absPath).isDirectory()
            ) {
              throw new Error("working directory changed during approval");
            }
          }
        } catch {
          return {
            content:
              "HOST_EXEC_CWD_CHANGED: working directory changed during approval. The command was not run.",
            isError: true,
          };
        }
        return (await startDirect("exec_command (host)", ctx.signal))
          .completion;
      }
      const useNativeSandbox = !bypassSandbox && !virtualized;
      const linuxSandbox = useNativeSandbox ? getLinuxSandbox() : null;
      if (useNativeSandbox && !linuxSandbox && !supportsMacSandbox()) {
        return {
          content:
            "ERROR: sandboxed command execution is unavailable in this environment.",
          isError: true,
        };
      }
      const effectiveAccess = access.readOnly ? "read-only" : fileAccess;
      const writableFlowRoot =
        effectiveAccess === "read-write" ? flowRoot : undefined;
      const start = async (
        onEvent?: (event: CommandEvent) => void,
        signal?: AbortSignal,
        outputLog?: CommandRunOptions["outputLog"],
      ): Promise<CommandHandle> => {
        if (bypassSandbox)
          return startDirect(
            virtualized
              ? "exec_command (bypass-permissions, virtualized)"
              : "exec_command (bypass-permissions, host)",
            signal,
            onEvent,
            outputLog,
            watchProgress
              ? await mkdtemp(path.join(ctx.tempDir, "exec-progress-"))
              : undefined,
          );
        if (virtualized && !readOnly)
          return startDirect(label, signal, onEvent, outputLog);
        const launch = { ...capture, label, signal, onEvent, outputLog };
        if (virtualized) {
          let invocation: CommandInvocation | undefined;
          try {
            invocation = await prepareCommandInvocation(
              args.command,
              ctx.tempDir,
            );
            return await startDockerReadOnlyCommand(
              {
                executable: bash,
                args: invocation.args,
                cwd: canonicalCwd,
                env: { ...withoutModelApiKeys(process.env), ...artifactEnv },
                cleanup: invocation.cleanup,
                ...launch,
              },
              ctx.connectedDirs,
              watchProgress,
            );
          } catch (error) {
            await invocation?.cleanup?.();
            return commandNotStarted({
              content: `ERROR: failed to start ${label}: ${(error as Error).message}`,
              isError: true,
            });
          }
        }

        let scratch: string | undefined;
        let invocation: CommandInvocation | undefined;
        const cleanup = async () => {
          if (scratch)
            await rm(scratch, { recursive: true, force: true }).catch(() => {});
          await invocation?.cleanup?.();
        };
        try {
          const developerDir = linuxSandbox
            ? undefined
            : resolveMacDeveloperDir();
          if (access.readOnly || flowScoped) {
            const tempRoot = realpathSync.native(ctx.tempDir);
            if (isGitMetadataPath(tempRoot))
              throw new Error(
                "Command scratch space must be outside Git metadata.",
              );
            if (flowScoped && isAncestor(flowRoot, tempRoot))
              throw new Error(
                "Command scratch space must be outside the Worktree Flow checkout.",
              );
            scratch = await mkdtemp(
              flowScoped
                ? path.join(tempRoot, "exec-flow-")
                : path.join(ctx.tempDir, "exec-readonly-"),
            );
          }
          invocation = await prepareCommandInvocation(
            args.command,
            ctx.tempDir,
          );
          const scope = scratch
            ? {
                connectedDirs: flowScoped
                  ? [flowRoot]
                  : [...ctx.connectedDirs, ctx.tempDir],
                tempDir: scratch,
                sessionArtifactDirs: ctx.sessionArtifactDirs,
                flowWorkspaceRoot: flowRoot,
              }
            : ctx;
          const env: NodeJS.ProcessEnv = {
            ...artifactEnv,
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: scope.tempDir,
            TMPDIR: scope.tempDir,
            TMP: scope.tempDir,
            TEMP: scope.tempDir,
            XDG_CACHE_HOME: scope.tempDir,
            NPM_CONFIG_CACHE: scope.tempDir,
            AXIOM_TEMP_PARENT_DIR: scope.tempDir,
            LANG: process.env.LANG ?? "C.UTF-8",
            CI: "1",
            PAGER: "cat",
            GIT_PAGER: "cat",
            GIT_OPTIONAL_LOCKS: "0",
            ...(developerDir ? { DEVELOPER_DIR: developerDir } : {}),
            AXIOM_SANDBOX_NETWORK_DISABLED: "1",
          };
          // A Worktree Flow checkout is a linked Git worktree whose shared .git
          // commonDir sits outside flowRoot. Allow Git object/ref operations while
          // keeping hooks, config, and worktree pointers strictly read-only.
          const flowGitDirs = flowScoped
            ? resolveFlowWorktreeGitDirs(flowRoot)
            : undefined;
          const commandArgs = linuxSandbox
            ? linuxCommandArgs(
                scope,
                canonicalCwd,
                [bash, ...invocation.args],
                effectiveAccess,
              )
            : [
                "-p",
                buildMacSandboxProfile(scope, effectiveAccess, developerDir),
                bash,
                ...invocation.args,
              ];
          if (flowGitDirs) {
            const worktreesDir = path.join(flowGitDirs.commonDir, "worktrees");
            const refsHeadsDir = path.join(
              flowGitDirs.commonDir,
              "refs",
              "heads",
            );
            const packedRefsFile = path.join(
              flowGitDirs.commonDir,
              "packed-refs",
            );
            let protectAllBranches = false;
            let mainBranchRefPath: string | undefined;
            try {
              const wtHead = readFileSync(
                path.join(flowGitDirs.adminDir, "HEAD"),
                "utf8",
              ).trim();
              protectAllBranches = !wtHead.startsWith("ref: ");
              const mainHead = readFileSync(
                path.join(flowGitDirs.commonDir, "HEAD"),
                "utf8",
              ).trim();
              if (mainHead.startsWith("ref: refs/heads/")) {
                const relRef = mainHead.slice("ref: ".length).trim();
                if (relRef && relRef !== wtHead.slice("ref: ".length).trim()) {
                  mainBranchRefPath = path.join(flowGitDirs.commonDir, relRef);
                }
              }
            } catch {
              // Fall back to standard Git metadata protections if HEAD cannot be read.
            }
            const protectedGitPaths = [
              flowGitDirs.dotGit,
              path.join(flowGitDirs.commonDir, "HEAD"),
              path.join(flowGitDirs.commonDir, "index"),
              path.join(flowGitDirs.commonDir, "hooks"),
              path.join(flowGitDirs.commonDir, "config"),
              path.join(flowGitDirs.commonDir, "modules"),
              ...(protectAllBranches
                ? [refsHeadsDir, packedRefsFile]
                : mainBranchRefPath
                  ? [mainBranchRefPath]
                  : []),
              path.join(flowGitDirs.adminDir, "gitdir"),
              path.join(flowGitDirs.adminDir, "commondir"),
              path.join(flowGitDirs.adminDir, "config.worktree"),
            ];
            if (linuxSandbox) {
              const chdirIndex = commandArgs.indexOf("--chdir");
              if (chdirIndex >= 0) {
                const gitMounts = [
                  writableFlowRoot !== undefined ? "--bind" : "--ro-bind",
                  flowGitDirs.commonDir,
                  flowGitDirs.commonDir,
                  ...(writableFlowRoot !== undefined
                    ? [
                        ...(existsSync(worktreesDir)
                          ? ["--ro-bind", worktreesDir, worktreesDir]
                          : []),
                        "--bind",
                        flowGitDirs.adminDir,
                        flowGitDirs.adminDir,
                        ...protectedGitPaths
                          .filter(existsSync)
                          .flatMap((entry) => ["--ro-bind", entry, entry]),
                      ]
                    : []),
                ];
                commandArgs.splice(chdirIndex, 0, ...gitMounts);
              }
            } else {
              const commonLiteral = JSON.stringify(flowGitDirs.commonDir);
              commandArgs[1] += `\n(allow file-read* (subpath ${commonLiteral}))\n(allow file-read-metadata (path-ancestors ${commonLiteral}))`;
              if (writableFlowRoot !== undefined) {
                const worktreesLiteral = JSON.stringify(worktreesDir);
                const adminLiteral = JSON.stringify(flowGitDirs.adminDir);
                const denied = protectedGitPaths
                  .flatMap((entry) => {
                    const literal = JSON.stringify(entry);
                    return [`(literal ${literal})`, `(subpath ${literal})`];
                  })
                  .join(" ");
                commandArgs[1] +=
                  `\n(allow file-write* (subpath ${commonLiteral}))` +
                  `\n(deny file-write* (literal ${worktreesLiteral}) (subpath ${worktreesLiteral}))` +
                  `\n(allow file-write* (subpath ${adminLiteral}))` +
                  `\n(deny file-write* ${denied})`;
              }
            }
          }
          if (invocation.scriptFile) {
            if (linuxSandbox) {
              const chdirIndex = commandArgs.indexOf("--chdir");
              if (chdirIndex >= 0) {
                commandArgs.splice(
                  chdirIndex,
                  0,
                  "--ro-bind",
                  invocation.scriptFile,
                  invocation.scriptFile,
                );
              }
            } else {
              const scriptLiteral = JSON.stringify(invocation.scriptFile);
              commandArgs[1] +=
                `\n(allow file-read* (literal ${scriptLiteral}))` +
                `\n(allow file-read-metadata (path-ancestors ${scriptLiteral}))`;
            }
          }
          if (writableFlowRoot !== undefined && !linuxSandbox) {
            commandArgs[1] += `\n(deny file-link)`;
          }
          return startCapturedCommand({
            executable: linuxSandbox?.executable ?? MACOS_SANDBOX_EXEC,
            args: commandArgs,
            cwd,
            env,
            extraInput: linuxSandbox?.filter,
            progressScratch: watchProgress ? scratch : undefined,
            cleanup,
            ...launch,
          });
        } catch (error) {
          await cleanup();
          return commandNotStarted({
            content: `ERROR: invalid command sandbox: ${(error as Error).message}`,
            isError: true,
          });
        }
      };
      const execution =
        jobs && mode !== "foreground"
          ? jobs.launch({
              mode,
              yieldMs:
                mode === "auto"
                  ? (args.yield_after_ms ?? defaultYieldAfterMs)
                  : 0,
              callId: ctx.callId,
              signal: ctx.signal,
              tempDir: ctx.tempDir,
              authority: bypassSandbox
                ? permission
                : readOnly
                  ? "read-only"
                  : fileAccess,
              start,
            })
          : (await start(undefined, ctx.signal)).completion;
      if (!bypassSandbox) return execution;
      const result = await execution;
      return {
        ...result,
        meta: { ...result.meta, commandPermission: permission },
      };
    },
  };
}
