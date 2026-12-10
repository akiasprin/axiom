import { toolDefaults } from "@axiom/settings";
import {
  isWritablePermission,
  type AgentTool,
  type FileAccessMode,
  type PermissionMode,
  type ToolRegistry,
} from "@axiom/core";
import type { CommandJobs } from "./command/command_jobs.ts";
import { CommandOutputCache } from "./command/command_output.ts";
import { createEditTool } from "./files/edit.ts";
import {
  createExecCommandTool,
  supportsCommandExecution,
} from "./command/exec_command.ts";
import { createGrepTool } from "./files/grep.ts";
import { createListDirTool } from "./files/list_dir.ts";
import { createReadTool } from "./files/read.ts";
import { createViewImageTool } from "./files/view_image.ts";
import { createWriteTool } from "./files/write.ts";
import { createWebFetchTool } from "./web/web_fetch.ts";
export {
  createGetPlanTool,
  createPlanContinuityGate,
  createUpdatePlanTool,
  validatePlan,
  type PlanStep,
  type PlanSnapshot,
  type PlanStatus,
} from "./control/update_plan.ts";
export { createConnectDirectoryTool } from "./control/connect_directory.ts";
export {
  changesGitProtection,
  createGitChangeTool,
  gitChangeLimits,
  gitHookNames,
  runsProgram,
  validateGitChange,
  type GitChangeAction,
  type GitChangeRequest,
  type GitChangeResult,
} from "./control/git_change.ts";
export {
  createConfirmGraphRepairTool,
  createTaskGraphTools,
  getGraphRepairConfirmations,
  graphOutcomeSucceeded,
} from "./control/task_graph.ts";
export {
  createRequestUserInputTool,
  formatUserInputInteraction,
  validateUserInputQuestions,
  validateUserInputResult,
} from "./control/request_user_input.ts";
import type { WebAccess } from "./web/web_access.ts";

export {
  createReadTool,
  type ReadArgs,
  type ReadRequest,
} from "./files/read.ts";
export { createWriteTool, type WriteArgs } from "./files/write.ts";
export {
  createEditTool,
  type EditArgs,
  type EditFileRequest,
} from "./files/edit.ts";
export {
  createExecCommandTool,
  resolveExecCommandAccess,
  supportsSandboxedCommands,
  type ExecCommandArgs,
} from "./command/exec_command.ts";
export { CommandJobs, createCommandJobTools } from "./command/command_jobs.ts";
export { CommandOutputCache } from "./command/command_output.ts";
export { buildMacSandboxProfile } from "./command/macos_sandbox.ts";
export { createListDirTool, type ListDirArgs } from "./files/list_dir.ts";
export { createGrepTool, type GrepArgs } from "./files/grep.ts";
export { createWebFetchTool, type WebFetchArgs } from "./web/web_fetch.ts";
export {
  createViewImageTool,
  loadImageFromFile,
  type ViewImageArgs,
} from "./files/view_image.ts";
export { WebAccess, extractUserUrls, parseWebUrl } from "./web/web_access.ts";
export type { PermissionMode } from "@axiom/core";
export {
  resolveSafePath,
  resolveFileWriteTargets,
  headTailTruncate,
  isProbablyBinary,
  sha256,
  fileRevHash,
  fileRevision,
  formatBytes,
  type FileScope,
} from "./files/fs_utils.ts";

export { readScopedFile } from "./files/scoped_read.ts";
export {
  InMemoryFileStateTracker,
  statFingerprint,
} from "./files/file_state.ts";

export interface UniversalToolsOptions {
  /** Writable permissions expose write and edit. The default is read-write. */
  permission?: PermissionMode;
  /** When present, register a locally executed web_fetch tool. */
  webAccess?: WebAccess;
  /** Omit visual tools when the selected model is known to reject images. */
  imagesEnabled?: boolean;
  /** The caller provides the execution boundary, so commands use direct Bash. */
  virtualized?: boolean;
  /** File access that boundary enforces on its own, such as Docker mounts. */
  virtualizedBoundary?: FileAccessMode;
  /** Disable host escalation for sandboxed permissions even when an approval handler is available. */
  sandboxOnly?: boolean;
  /** Paths of the task's verified artifact inputs, in definition order. */
  artifactInputPaths?: readonly string[];
  /** Enable managed execution using the current session's command supervisor. */
  commandJobs?: CommandJobs;
  /** A session-owned cache to dispose when the tool set is retired. */
  commandOutputCache?: CommandOutputCache;
}

/**
 * Returns Axiom's minimal universal tool set in a deterministic order,
 * keeping the LLM prompt prefix KV-cache stable.
 */
export function createUniversalTools(
  options: UniversalToolsOptions = {},
): AgentTool<any>[] {
  const { permission = toolDefaults.universal.permission } = options;

  const tools: AgentTool<any>[] = [
    createReadTool(),
    createListDirTool(),
    createGrepTool(),
  ];
  if (options.imagesEnabled !== false) tools.push(createViewImageTool());

  if (isWritablePermission(permission)) {
    tools.push(createWriteTool(), createEditTool());
  }

  if (supportsCommandExecution(options.virtualized, permission)) {
    const output = options.commandOutputCache ?? new CommandOutputCache();
    tools.push(
      createExecCommandTool(
        permission,
        options.virtualized,
        options.artifactInputPaths,
        options.commandJobs,
        options.sandboxOnly,
        (text) => output.retain(text),
        options.virtualizedBoundary,
      ),
      output.tool(),
    );
  }

  if (options.webAccess)
    tools.push(createWebFetchTool(options.webAccess.forPermission(permission)));

  return tools;
}

export function registerUniversalTools(
  registry: ToolRegistry,
  options: UniversalToolsOptions = {},
): ToolRegistry {
  for (const tool of createUniversalTools(options)) {
    registry.register(tool);
  }
  return registry;
}
