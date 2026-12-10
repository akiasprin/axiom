import { mkdirSync } from "node:fs";
import { imageDefaults, toolDefaults } from "@axiom/settings";
import {
  isPermissionMode,
  isWritablePermission,
  stripToolResultMedia,
  validateToolResult,
  type FileStateTracker,
  type ModelResponse,
  type ResponseItem,
  type ToolRegistry,
  type ToolResult,
} from "@axiom/core";
import type {
  AgentEvent,
  AgentOptions,
  AgentRunOptions,
  AgentRunResult,
  TurnSummary,
} from "./agent_types.ts";
import { awaitWithCancelGrace, errorMessageOf } from "./agent_helpers.ts";
import {
  generatedImageReferences,
  generatedImageToolName,
  type StoredToolResult,
} from "../session/generated_images.ts";
import { sessionArtifactDirectories } from "../session/session_paths.ts";
import { resolveExecCommandAccess } from "../tools/command/exec_command.ts";
import { summarizeToolResult } from "../tools/tool_result_summary.ts";
import type { PlanSnapshot } from "../tools/control/update_plan.ts";

export const sessionFileReaders: readonly string[] = [
  "read",
  "grep",
  "list_dir",
  "view_image",
  generatedImageToolName,
];

export interface ExecuteTurnToolsParams {
  turn: number;
  calls: ModelResponse["toolCalls"];
  executionMode: "parallel" | "sequential";
  tempDir: string;
  cancelGraceMs: number;
  /** Read for each call, so a permission change applies to calls that have not started. */
  registry: () => ToolRegistry;
  fileState: FileStateTracker;
  input: ResponseItem[];
  turnSummary: TurnSummary;
  recoveredResponse: ModelResponse | undefined;
  responsePauseVersion: number;
  journal:
    | ReturnType<
        NonNullable<
          NonNullable<AgentRunOptions["recovery"]>["session"]
        >["beginModelTurn"]
      >
    | undefined;
  session: NonNullable<AgentRunOptions["recovery"]>["session"] | undefined;
  recovery: AgentRunOptions["recovery"];
  signal: AbortSignal | undefined;
  mailbox: AgentRunOptions["mailbox"] | AgentRunOptions["taskMailbox"];
  taskMailbox: AgentRunOptions["taskMailbox"];
  flow: AgentRunOptions["flow"];
  plan: AgentOptions["planning"];
  changes: AgentOptions["workspaceChanges"];
  defaultChangeGoal: AgentOptions["defaultChangeGoal"];
  onWorkspaceWrite: AgentRunOptions["onWorkspaceWrite"];
  onToolOutputCommitted: AgentRunOptions["onToolOutputCommitted"];
  /** Read for each call from the session's current permission. */
  requestApproval: () => AgentRunOptions["requestApproval"];
  requestUserInput: AgentRunOptions["requestUserInput"];
  getRoots: () => readonly string[];
  activeImageBytes: () => number;
  appendHistoryItems: (
    items: readonly ResponseItem[],
    source?: "user_prompt" | "sketch_prompt" | "internal",
  ) => Promise<void>;
  emit: (ev: AgentEvent) => void;
}

export interface ExecuteTurnToolsResult {
  terminatingTool: AgentRunResult["terminatingTool"];
  deliveredAttachment: boolean;
}

export async function executeTurnTools(
  params: ExecuteTurnToolsParams,
): Promise<ExecuteTurnToolsResult> {
  const {
    turn,
    calls,
    executionMode,
    tempDir,
    cancelGraceMs,
    registry: currentRegistry,
    fileState,
    input,
    turnSummary,
    recoveredResponse,
    responsePauseVersion,
    journal,
    session,
    recovery,
    signal,
    mailbox,
    taskMailbox,
    flow,
    plan,
    changes,
    defaultChangeGoal,
    onWorkspaceWrite,
    onToolOutputCommitted,
    requestApproval,
    requestUserInput,
    getRoots,
    activeImageBytes,
    appendHistoryItems,
    emit,
  } = params;

  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const fileStateView = fileState.snapshot();
  const artifactDirs =
    session && Object.values(sessionArtifactDirectories(session.filePath));

  // Only read and grep receive the journal. Sketch owns its document writes.
  function fileRoots(name: string) {
    if (!plan && session && (name === "write" || name === "edit")) {
      return isWritablePermission(session.header.permission)
        ? artifactDirs
        : undefined;
    }
    const planned = plan?.toolNames.has(name) ? plan.readRoots : undefined;
    if (!session || !artifactDirs || !sessionFileReaders.includes(name))
      return planned;
    const roots =
      name === "read" || name === "grep"
        ? [session.filePath, ...artifactDirs]
        : artifactDirs;
    return planned ? [...new Set([...roots, ...planned])] : roots;
  }

  type ExecutedTool = {
    call: (typeof calls)[number];
    args: Record<string, unknown>;
    result: StoredToolResult;
    reused: boolean;
  };

  const completed = new Map<number, ExecutedTool>();
  let questionBarrier: string | undefined;
  let deliveredAttachment = false;
  let nextToPersist = 0;
  let persistQueue = Promise.resolve();

  const persistCompleted = (index: number, item: ExecutedTool) => {
    completed.set(index, item);
    // Parallel tools can finish out of order; preserve the model's call order in history.
    persistQueue = persistQueue.then(async () => {
      while (completed.has(nextToPersist)) {
        const ready = completed.get(nextToPersist)!;
        const alreadyCommitted = journal?.outputs.has(ready.call.id) ?? false;
        if (!alreadyCommitted) {
          let replacement: ToolResult | undefined;
          try {
            if (ready.reused && session)
              ready.result = session.restoreToolResult(ready.result);
            const summary = validateToolResult(ready.result);
            if (
              summary.imageBytes &&
              activeImageBytes() + summary.imageBytes >
                imageDefaults.maxRequestImageBytes
            ) {
              throw new Error(
                `IMAGE_BUDGET_EXCEEDED: request contains more than ${imageDefaults.maxRequestImageBytes} image bytes.`,
              );
            }
          } catch (error) {
            replacement = stripToolResultMedia(ready.result, error);
            ready.result = replacement;
          }
          const output: ResponseItem = {
            type: "function_call_output",
            call_id: ready.call.id,
            output: ready.result.content,
          };
          if (session && journal) {
            session.projectToolResult(
              journal.request.id,
              ready.call.id,
              replacement,
            );
            input.push(output);
          } else {
            await appendHistoryItems([output]);
          }
          await onToolOutputCommitted?.(ready.call.name, ready.result);
        }
        if (
          !ready.reused &&
          ready.call.name === "update_plan" &&
          !ready.result.isError &&
          ready.result.meta?.plan
        ) {
          emit({
            type: "plan_updated",
            turn,
            plan: ready.result.meta.plan as PlanSnapshot,
          });
        }
        const summary = summarizeToolResult(
          ready.result,
          !ready.reused || !alreadyCommitted,
        );
        turnSummary.toolCalls.push({
          id: ready.call.id,
          name: ready.call.name,
          args: ready.args,
          resultChars: summary.textChars,
          imageCount: summary.imageCount,
          imageBytes: summary.imageBytes,
          isError: summary.isError,
          truncated: summary.truncated,
        });
        const attachments = ready.result.isError
          ? []
          : (ready.result.attachments ?? []);
        deliveredAttachment ||=
          attachments.length > 0 ||
          (alreadyCommitted &&
            generatedImageReferences(ready.result).length > 0);
        if (!ready.reused || (attachments.length > 0 && !alreadyCommitted)) {
          const content = ready.result.content;
          const images = [
            ...(Array.isArray(content)
              ? content.filter((part) => part.kind === "image")
              : []),
            ...attachments,
          ];
          emit({
            type: "tool_call_end",
            turn,
            call: ready.call,
            summary,
            ...(images.length ? { images } : {}),
          });
        }
        completed.delete(nextToPersist++);
      }
    });
    return persistQueue;
  };

  const execOne = async (
    call: (typeof calls)[number],
    index: number,
  ): Promise<ExecutedTool> => {
    const registry = currentRegistry();
    let previewArgs: Record<string, unknown> = {};
    try {
      previewArgs = registry.normalizeArguments(
        call.name,
        JSON.parse(call.argumentsJson || "{}"),
      );
    } catch {
      previewArgs = {};
    }
    const saved =
      journal?.outputs.get(call.id) ?? journal?.results.get(call.id);
    if (!saved && recovery?.retainOnAbort?.()) signal?.throwIfAborted();
    let item: ExecutedTool;
    if (saved) {
      item = { call, args: previewArgs, result: saved, reused: true };
    } else {
      emit({ type: "tool_call_start", turn, call, args: previewArgs });
      const started = journal?.started.has(call.id) ?? false;
      const skipReason = signal?.aborted
        ? "the run was cancelled"
        : (questionBarrier ??
          (mailbox?.isPaused ||
          (mailbox?.pauseVersion ?? 0) !== responsePauseVersion
            ? "the user paused this tool plan"
            : null));
      let args = previewArgs;
      let result: ToolResult;
      if (session && started && call.name !== "request_user_input") {
        result = session.getInterruptedToolResult(call.id, true);
      } else if (skipReason) {
        result = {
          content: `ERROR: Tool call skipped because ${skipReason}.`,
          isError: true,
        };
      } else if (
        recoveredResponse &&
        call.name === "request_user_input" &&
        !requestUserInput
      ) {
        result = {
          content: JSON.stringify({
            status: "unavailable",
            reason: "Interactive input is unavailable.",
          }),
        };
      } else {
        if (session && journal && !started)
          session.startToolCall(journal.request.id, call.id);
        const interrupt =
          mailbox && !taskMailbox ? new AbortController() : undefined;
        let offMessage: (() => void) | undefined;
        if (interrupt) {
          offMessage = mailbox!.onMessage(() =>
            interrupt.abort(new Error("A user message is queued.")),
          );
          if (mailbox!.size > 0)
            interrupt.abort(new Error("A user message is queued."));
        }
        try {
          const scope = { connectedDirs: getRoots(), tempDir };
          let denied: string | undefined;
          try {
            denied = flow?.admit(call.name, previewArgs);
          } catch (error) {
            denied = errorMessageOf(error);
          }
          if (denied) {
            result = { content: `ERROR: ${denied}`, isError: true };
          } else {
            const execution = await awaitWithCancelGrace(
              registry.execute(call.name, call.argumentsJson, {
                ...scope,
                flowWorkspaceRoot: flow?.writableRoot(),
                flowForegroundOnly: flow?.requiresForegroundCommands?.(),
                additionalFileRoots: fileRoots(call.name),
                sessionArtifactDirs:
                  call.name === "exec_command" ? artifactDirs : undefined,
                turn,
                callId: call.id,
                trackFileChanges: changes !== undefined,
                fileState,
                fileStateView,
                signal,
                interruptSignal: interrupt?.signal,
                publishImagePreview: (preview) => {
                  if (!signal?.aborted && !interrupt?.signal.aborted)
                    emit({
                      type: "tool_image_preview",
                      turn,
                      call,
                      preview,
                    });
                },
                requestApproval: requestApproval(),
                requestUserInput,
              }),
              signal,
              cancelGraceMs,
            );
            if (execution.timedOut) {
              args = previewArgs;
              result = {
                content: `ERROR: Tool '${call.name}' did not respond to cancellation within ${cancelGraceMs}ms. Its side effects may still be running; inspect current state before retrying.`,
                isError: true,
              };
            } else {
              ({ args, result } = execution.value);
            }
            // The permission can change while a command runs; judge it by the one it ran under.
            const ranAs = result.meta?.commandPermission;
            const access =
              call.name === "exec_command"
                ? resolveExecCommandAccess(
                    args,
                    isPermissionMode(ranAs)
                      ? ranAs
                      : session?.header.permission,
                  )
                : undefined;
            if (
              (access && "readOnly" in access && !access.readOnly) ||
              call.name === "exec_status" ||
              call.name === "exec_wait" ||
              call.name === "exec_cancel"
            ) {
              await fileState.syncAfterCommand(toolDefaults.read.maxFileBytes);
            }
          }
        } finally {
          offMessage?.();
        }
      }
      await changes?.record(
        call.name,
        args,
        result,
        defaultChangeGoal,
        onWorkspaceWrite,
      );
      if (session && journal)
        session.saveToolResult(journal.request.id, call.id, result);
      emit({ type: "tool_execution_end", turn, call });
      item = { call, args, result, reused: false };
    }
    await persistCompleted(index, item);
    if (
      call.name === "request_user_input" ||
      flow?.isBarrier(call.name) ||
      (taskMailbox &&
        call.name === "report_task_blocker" &&
        !item.result.isError)
    )
      questionBarrier ??= `it was issued after ${call.name}, whose result must be read before more tools run`;
    return item;
  };

  const executed: ExecutedTool[] = [];
  if (executionMode === "sequential") {
    for (const [index, call] of calls.entries())
      executed.push(await execOne(call, index));
  } else {
    let pending: Promise<ExecutedTool>[] = [];
    const flush = async () => {
      const settled = await Promise.allSettled(pending);
      pending = [];
      for (const tool of settled) {
        if (tool.status === "rejected") throw tool.reason;
        executed.push(tool.value);
      }
    };
    for (const [index, call] of calls.entries()) {
      if (currentRegistry().isParallelSafe(call.name)) {
        pending.push(execOne(call, index));
      } else {
        await flush();
        executed.push(await execOne(call, index));
      }
    }
    await flush();
  }

  let terminatingTool: AgentRunResult["terminatingTool"];
  for (const item of executed) {
    if (item.result.terminate) {
      terminatingTool = {
        name: item.call.name,
        args: item.args,
        result: item.result,
      };
    }
  }

  return { terminatingTool, deliveredAttachment };
}
