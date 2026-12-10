import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  resolvePermissions,
  ToolRegistry,
  type AgentTool,
  type ModelConfig,
  type ResponseStreamTransport,
  type ServerToolDefinition,
  type ToolApprovalRequest,
} from "@axiom/core";
import { agentDefaults, taskGraphDefaults } from "@axiom/settings";
import { Agent } from "../agent/agent.ts";
import type { MessageMailbox } from "../agent/message_mailbox.ts";
import type { BrowserSession } from "../browser/index.ts";
import type { WorkspaceChanges } from "../changes/workspace_changes.ts";
import { buildSystemPrompt } from "../prompts/system.ts";
import {
  childTaskInstructions,
  childTaskVerificationFeedback,
  formatChildTaskPrompt,
  formatRequiredTaskCheckFeedback,
} from "../prompts/tasks.ts";
import { toolPrompts } from "../prompts/tools.ts";
import { SessionStore } from "../session/session.ts";
import type { SkillCatalog } from "../skills/catalog.ts";
import type {
  ReportTaskBlocker,
  TaskAcceptanceEvidence,
  TaskCheck,
  TaskGraphSnapshot,
  TaskNode,
  TaskOutcome,
} from "./task_graph.ts";
import type { TaskRuntimeEvent } from "./task_graph_metrics.ts";
import {
  describeRequiredTaskCheck,
  describeTaskToolCall,
} from "./task_activity.ts";
import {
  CommandOutputCache,
  createUniversalTools,
  resolveExecCommandAccess,
  type UniversalToolsOptions,
} from "../tools/index.ts";
import {
  isAncestor,
  resolveFileWriteTargets,
  resolveSafePath,
  type FileScope,
} from "../tools/files/fs_utils.ts";
import { summarizeToolResult } from "../tools/tool_result_summary.ts";
import { captureTaskAcceptance } from "./task_acceptance.ts";
import {
  copyTaskArtifactInputs,
  observeTaskCheck,
  taskArtifactAccess,
  taskArtifactPaths,
  taskCheckArgs,
  taskCheckExclusions,
  taskConnectedDirs,
  taskPermission,
  type CheckAttempt,
} from "./task_checks.ts";
import { childTaskSessionPath } from "./task_session_path.ts";
export { childTaskSessionPath } from "./task_session_path.ts";

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A worker has its own history and scratch space, with file tools scoped to assigned paths. */
export function createTaskRunner(options: {
  parent: SessionStore;
  flowWorkspaceRoot?: string;
  /** Journal writable worker calls in the parent session. */
  workspaceChanges?: WorkspaceChanges;
  model: () => ModelConfig;
  createResponseTransport?: (
    sessionId: string,
    model: ModelConfig,
  ) => { request: ResponseStreamTransport; close(): void };
  serverTools?: readonly ServerToolDefinition[];
  runtimeInstructions?: string;
  tools?: Pick<
    UniversalToolsOptions,
    | "webAccess"
    | "imagesEnabled"
    | "virtualized"
    | "virtualizedBoundary"
    | "sandboxOnly"
  >;
  readOnlyTools?: readonly AgentTool<any>[];
  controlTools?: readonly AgentTool<any>[];
  readOnlyToolInstructions?: string;
  createBrowser?: (
    child: SessionStore,
    model: ModelConfig,
  ) => BrowserSession | undefined;
  skills?: SkillCatalog;
  requestApproval?: (
    request: ToolApprovalRequest,
    signal?: AbortSignal,
  ) => Promise<boolean>;
}): (
  graph: TaskGraphSnapshot,
  task: TaskNode,
  signal: AbortSignal,
  report?: (event: TaskRuntimeEvent) => void,
  mailbox?: MessageMailbox,
  reportBlocker?: ReportTaskBlocker,
) => Promise<TaskOutcome> {
  const { parent } = options;
  return async (graph, task, signal, report, mailbox, reportBlocker) => {
    if (signal.aborted)
      throw signal.reason ?? new Error("Task cancelled before starting.");
    const filePath = childTaskSessionPath(
      parent,
      graph.id,
      task.id,
      task.retryId,
    );
    const sessionsDir = path.dirname(parent.filePath);
    const permission = taskPermission(parent.header.permission, task);
    const { fileAccess, bypassSandbox } = resolvePermissions(permission);
    const writable = fileAccess === "read-write";
    if (task.writeScope.length && !writable)
      throw new Error(
        "The session permission is read-only, so a task with a write scope cannot start.",
      );
    const flowWorkspaceRoot = options.flowWorkspaceRoot;
    if (
      flowWorkspaceRoot &&
      task.writeScope.some((target) => !isAncestor(flowWorkspaceRoot, target))
    )
      throw new Error("Child write scope must be inside the managed worktree.");
    const connectedDirs = taskConnectedDirs(parent, task, flowWorkspaceRoot);
    const model = { ...options.model() };
    report?.({ type: "model", id: model.id });
    const child = SessionStore.create({
      filePath,
      sessionsDir,
      connectedDirs,
      modelId: model.id,
      permission,
    });
    const callPaths = new Map<string, string[]>();
    const successfulWrites = new Set<string>();
    const unresolvedWrites = new Set<string>();
    let attemptedWrite = false;
    let verificationFeedback = "";
    const registry = new ToolRegistry();
    const virtualized = options.tools?.virtualized === true;
    const directShell = virtualized || bypassSandbox;
    const scope = { connectedDirs, tempDir: child.header.tempDir };
    const childScratch = realpathSync.native(child.header.tempDir);
    const artifactAccess = taskArtifactAccess(
      parent,
      task,
      childScratch,
      flowWorkspaceRoot,
    );
    await copyTaskArtifactInputs(task, artifactAccess, signal);
    const artifactInputPaths = taskArtifactPaths(task, artifactAccess);
    const inChildScratch = (target: string) => isAncestor(childScratch, target);
    const requiredChecks = task.requiredChecks ?? [];
    const excluded = taskCheckExclusions(parent, childScratch);
    const attempts = new Map<TaskCheck, CheckAttempt>();
    const automaticCheckCalls = new Set<string>();
    let evidence: TaskAcceptanceEvidence | undefined;
    let observesCommands = false;

    function settleFileWrites(
      callId: string,
      succeeded: (target: string) => boolean,
    ) {
      const targets = callPaths.get(callId);
      if (!targets) return;
      callPaths.delete(callId);
      for (const target of targets) {
        if (succeeded(target)) {
          successfulWrites.add(target);
          unresolvedWrites.delete(target);
          attempts.clear();
        } else {
          unresolvedWrites.add(target);
        }
      }
    }

    function matchCheck(
      args: Record<string, unknown> | undefined,
      ctx: FileScope,
    ) {
      const candidates = requiredChecks.filter(
        ({ command }) => command === args?.command,
      );
      if (!candidates.length) return;
      try {
        const cwd = resolveSafePath(
          ctx,
          (args?.cwd as string | undefined) ?? ctx.connectedDirs[0]!,
        ).canonicalPath;
        const check = candidates.find(
          (candidate) => (candidate.cwd ?? ctx.connectedDirs[0]) === cwd,
        );
        if (check) return { check, cwd };
      } catch {
        /* The existing tool reports invalid working directories. */
      }
    }

    const capture = async (checks = requiredChecks) => {
      const state = await captureTaskAcceptance(
        scope,
        task,
        excluded,
        checks,
        virtualized,
        signal,
        artifactAccess,
      );
      const error = state.errors.values().next();
      if (!error.done) throw new Error(error.value);
      return state;
    };

    async function runAutomaticCheck(
      check: TaskCheck,
      turn: number,
    ): Promise<CheckAttempt> {
      signal.throwIfAborted();
      const cwd = check.cwd ?? connectedDirs[0]!;
      const args = taskCheckArgs(check.command, cwd, directShell);
      if (!matchCheck(args, scope)) {
        return { error: childTaskVerificationFeedback.changedDuringCheck };
      }
      const callId = randomUUID();
      attempts.delete(check);
      report?.({ type: "tool", ...describeRequiredTaskCheck(check.command) });
      automaticCheckCalls.add(callId);
      const { result } = await registry
        .execute("exec_command", JSON.stringify(args), {
          ...scope,
          callId,
          signal,
          turn,
        })
        .finally(() => automaticCheckCalls.delete(callId));
      const attempt = attempts.get(check) ?? {
        error:
          summarizeToolResult(result).errorPreview ??
          childTaskVerificationFeedback.incompleteCheck,
      };
      // Only a recorded result can serve as acceptance evidence.
      attempts.delete(check);
      await options.workspaceChanges?.record("exec_command", args, result);
      child.appendTaskCheck({
        turn,
        callId,
        command: check.command,
        cwd,
        result,
        ...("error" in attempt ? { verificationError: attempt.error } : {}),
      });
      attempts.set(check, attempt);
      signal.throwIfAborted();
      return attempt;
    }
    registry.setBeforeExecute((name, args, ctx) => {
      if (!ctx.callId || !automaticCheckCalls.has(ctx.callId))
        report?.({ type: "tool", ...describeTaskToolCall(name, args) });
      if (name === "exec_command" && flowWorkspaceRoot)
        ctx.flowWorkspaceRoot = flowWorkspaceRoot;
      if (name === "write" || name === "edit") {
        const targets = resolveFileWriteTargets(ctx, args);
        for (const [file, canonicalPath] of targets) {
          if (
            !inChildScratch(canonicalPath) &&
            !task.writeScope.some((allowed) =>
              isAncestor(allowed, canonicalPath),
            )
          ) {
            return {
              content: `ERROR: ${file} is outside this task's write scope.`,
              isError: true,
            };
          }
        }
        ctx.fileWriteTargets = targets;
        if ([...targets.values()].every(inChildScratch))
          ctx.trackFileChanges = false;
      } else if (name === "exec_command" && !directShell) {
        const access = resolveExecCommandAccess(args, permission);
        if ("content" in access) return access;
        if (!access.readOnly) {
          return {
            content:
              "ERROR: local child tasks can only run exec_command with workspace_access=read_only.",
            isError: true,
          };
        }
      }
    });
    const commandOutputCache = new CommandOutputCache();
    for (const tool of createUniversalTools({
      ...options.tools,
      permission,
      artifactInputPaths,
      commandOutputCache,
    })) {
      if (tool.name === "edit" || tool.name === "write") {
        registry.register({
          ...tool,
          async execute(args, ctx) {
            const result = await tool.execute(args, ctx);
            const files = result.meta?.files;
            if (
              result.meta?.code === "LOCK_TIMEOUT" ||
              (Array.isArray(files) &&
                files.some((file) => file.code === "LOCK_TIMEOUT"))
            ) {
              report?.("file_lock_timeout");
            }
            if (ctx.callId && Array.isArray(files)) {
              for (const file of files) {
                if (
                  typeof file.canonicalPath === "string" &&
                  inChildScratch(file.canonicalPath)
                )
                  delete file.fileChange;
              }
              const edited = new Set(
                files
                  .filter((file) => file.status === "edited")
                  .map((file) => file.canonicalPath),
              );
              settleFileWrites(ctx.callId, (target) => edited.has(target));
            }
            return result;
          },
        });
        continue;
      }
      if (tool.name !== "exec_command") {
        registry.register(tool);
        continue;
      }
      const execTool = directShell
        ? tool
        : {
            ...tool,
            description: [
              toolPrompts.execCommand.localChildDescription,
              toolPrompts.execCommand.outputGuidance,
              toolPrompts.execCommand.cursorGuidance,
            ].join(" "),
          };
      if (!requiredChecks.length) {
        registry.register(execTool);
        continue;
      }
      observesCommands = true;
      registry.register({
        ...execTool,
        async execute(args, ctx) {
          const access = resolveExecCommandAccess(args, permission);
          if ("content" in access) return access;
          if (access.allowStaleReads) return tool.execute(args, ctx);
          const match = matchCheck(args, ctx);
          if (!match) return tool.execute(args, ctx);
          const { result, attempt } = await observeTaskCheck(
            {
              command: match.check.command,
              cwd: match.cwd,
              callId: ctx.callId,
            },
            async () =>
              (await capture([match.check])).revisions.get(match.check)!,
            () => matchCheck(args, ctx)?.check === match.check,
            () => tool.execute(args, ctx),
          );
          attempts.set(match.check, attempt);
          return result;
        },
      });
    }
    for (const tool of options.readOnlyTools ?? []) {
      if (!tool.parallelSafe || registry.has(tool.name))
        throw new Error(`Invalid child read-only tool: ${tool.name}.`);
      registry.register(tool);
    }
    for (const tool of options.controlTools ?? []) registry.register(tool);
    if (reportBlocker)
      registry.register<{ question: string }>({
        name: "report_task_blocker",
        description:
          "Ask the parent for a decision or missing information you need to continue this task. Call this by itself when genuinely blocked. The task waits and resumes after the parent replies.",
        parameters: {
          type: "object",
          properties: {
            question: {
              type: "string",
              minLength: 1,
              maxLength: taskGraphDefaults.maxBlockerQuestionChars,
            },
          },
          required: ["question"],
          additionalProperties: false,
        },
        async execute({ question }, { turn }) {
          if (turn >= agentDefaults.maxTurns)
            throw new Error("No model turn remains to use a reply.");
          const reply = await reportBlocker(question);
          return {
            content: JSON.stringify({ ...reply, status: "reply_queued" }),
          };
        },
      });
    if (requiredChecks.length && !observesCommands) {
      throw new Error(
        "Required command checks are unavailable because the child has no exec_command tool for verification.",
      );
    }
    const responseTransport = options.createResponseTransport?.(
      child.header.id,
      model,
    );
    const browser = options.createBrowser?.(child, model);
    for (const tool of browser?.extension.tools() ?? [])
      registry.register(tool);
    const toolNames = registry.getDefinitions().map((tool) => tool.name);
    const prompt = formatChildTaskPrompt(graph, task, {
      hasExecCommand: registry.has("exec_command"),
      bypassSandbox,
      hasMultipleConnectedDirs: connectedDirs.length > 1,
      artifactInputPaths,
    });
    const worker = new Agent(
      {
        model,
        responseTransport: responseTransport?.request,
        serverTools: options.serverTools,
        skills: options.skills,
        connectedDirs,
        tempDir: child.header.tempDir,
        workspaceChanges: writable ? options.workspaceChanges : undefined,
        runtimeInstructions:
          writable && registry.has("exec_command")
            ? options.runtimeInstructions
            : undefined,
        systemPrompt: buildSystemPrompt({
          connectedDirs,
          tempDir: child.header.tempDir,
          permission,
          toolNames,
          extraInstructions: [
            childTaskInstructions,
            options.readOnlyToolInstructions,
            browser?.extension.instructions,
          ]
            .filter(Boolean)
            .join("\n\n"),
        }),
        verificationGate: async ({ turn }) => {
          const reject = (feedback: string) => {
            verificationFeedback = feedback;
            return { ok: false, feedback };
          };
          if (
            attemptedWrite &&
            (successfulWrites.size === 0 || unresolvedWrites.size > 0)
          ) {
            return reject(
              successfulWrites.size === 0
                ? childTaskVerificationFeedback.missingWrite
                : childTaskVerificationFeedback.failedWrite,
            );
          }
          if (task.requiredArtifacts?.length || requiredChecks.length) {
            try {
              const current = await capture();
              const checks: TaskAcceptanceEvidence["checks"] = [];
              let ranAutomaticCheck = false;
              for (const check of requiredChecks) {
                let attempt = attempts.get(check);
                if (
                  !attempt ||
                  attempt.revision !== current.revisions.get(check)
                ) {
                  attempt = await runAutomaticCheck(check, turn);
                  ranAutomaticCheck = true;
                }
                if ("error" in attempt) {
                  // Repair can change runtime state outside the workspace revision.
                  attempts.delete(check);
                  return reject(
                    formatRequiredTaskCheckFeedback(check, attempt.error),
                  );
                }
                if (attempt.revision !== current.revisions.get(check))
                  return reject(
                    childTaskVerificationFeedback.changedDuringVerification,
                  );
                checks.push(attempt.proof);
              }
              if (ranAutomaticCheck) {
                const after = await capture();
                if (
                  requiredChecks.some(
                    (check) =>
                      after.revisions.get(check) !==
                      current.revisions.get(check),
                  )
                )
                  return reject(
                    childTaskVerificationFeedback.changedDuringVerification,
                  );
              }
              evidence = { artifacts: current.artifacts, checks };
            } catch (error) {
              return reject(describeError(error));
            }
          }
          return { ok: true };
        },
      },
      registry,
    );
    worker.subscribe((event) => {
      if (event.type === "turn_end") {
        report?.({
          type: "turn_end",
          outputTokens: event.summary.usage.completionTokens,
        });
      } else if (
        event.type === "model_retry" &&
        event.operation === "response"
      ) {
        report?.("model_retry");
      } else if (
        event.type === "tool_call_start" &&
        event.call.name === "exec_command"
      ) {
        const access = resolveExecCommandAccess(event.args, permission);
        if ("content" in access || access.allowStaleReads) return;
        const match = matchCheck(event.args, scope);
        if (match) {
          attempts.set(match.check, {
            error: childTaskVerificationFeedback.incompleteCheck,
          });
        } else if (!access.readOnly) attempts.clear();
      } else if (
        event.type === "tool_call_start" &&
        (event.call.name === "write" || event.call.name === "edit")
      ) {
        // With no assigned paths a bypass child can only use file tools in scratch.
        // A rejected workspace write cannot be retried within an empty scope.
        if (bypassSandbox && !task.writeScope.length) return;
        const files = Array.isArray(event.args.files)
          ? event.args.files
          : [event.args];
        const targets = new Set<string>();
        if (!files.length) attemptedWrite = true;
        for (const file of files) {
          if (typeof file?.path !== "string") {
            attemptedWrite = true;
            continue;
          }
          try {
            const target = resolveSafePath(scope, file.path).canonicalPath;
            if (inChildScratch(target)) continue;
            attemptedWrite = true;
            if (task.writeScope.some((allowed) => isAncestor(allowed, target)))
              targets.add(target);
          } catch {
            attemptedWrite = true;
            /* The tool reports invalid or unauthorized paths. */
          }
        }
        if (targets.size > 0) callPaths.set(event.call.id, [...targets]);
      } else if (event.type === "tool_call_end") {
        settleFileWrites(event.call.id, () => !event.summary.isError);
      }
    });
    const result = await worker
      .run(prompt, {
        signal,
        taskMailbox: mailbox,
        onModelRequest: report,
        requestApproval: options.requestApproval,
        recovery: { session: child },
        contextCheckpoint: child.getContextCheckpoint(model),
        persistContextCheckpoint: (mode, throughItem, window) => {
          child.appendContextCheckpoint(model, mode, throughItem, window);
        },
      })
      .finally(() => {
        commandOutputCache.dispose();
        responseTransport?.close();
        return browser?.close();
      });
    if (
      (result.stopReason !== "final_answer" &&
        result.stopReason !== "terminating_tool") ||
      !result.finalText?.trim()
    ) {
      throw new Error(
        `Child ${task.id} ended with ${result.stopReason}: ${result.error ?? (verificationFeedback || "no final answer")}. Transcript: ${child.filePath}`,
      );
    }
    return {
      result: result.finalText,
      sessionPath: child.filePath,
      ...(evidence ? { evidence } : {}),
    };
  };
}
