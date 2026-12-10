import { createHash } from "node:crypto";
import {
  validateContent,
  type InputContent,
  type ToolApprovalRequest,
  type UserInputQuestion,
} from "@axiom/core";
import { activeWorktree, readSketchGraph } from "@axiom/harness";
import type {
  ScheduledPromptOrigin,
  ScheduleRunOutcome,
} from "@axiom/harness/schedules";
import { createProposeScheduleTool } from "@axiom/harness/schedules/proposal_tool";
import { taskGraphDefaults, terminalColors } from "@axiom/settings";
import { InteractiveTerminal } from "../terminal/interactive_input.ts";
import { terminalLabel, terminalText } from "../terminal/tool_activity.ts";
import type { BridgeRunFailure } from "../../../bridge/src/protocol.ts";
import {
  formatBridgeRunFailure,
  formatBridgeUnexpectedFailure,
} from "./bridge_host_helpers.ts";
import { checkScheduleDirectory } from "./main_launch.ts";
import type { MainContext, PromptDraft, RemotePrompt } from "./main_types.ts";
import { createMainWorktreeControls } from "./main_worktree.ts";
import { emptyResponseMessage, runOnePrompt } from "./run_prompt.ts";

const { DIM, YELLOW, RED, RESET } = terminalColors;

export function reportScheduleError(ctx: MainContext, error: unknown): void {
  ctx.liveOutput.write(
    `${YELLOW}[schedule] ${terminalText(error instanceof Error ? error.message : String(error))}${RESET}\n`,
  );
}

export async function finishScheduledPrompt(
  ctx: MainContext,
  sessionId: string,
  runId: string,
  status: ScheduleRunOutcome,
  reason?: string,
): Promise<void> {
  try {
    await ctx.scheduleClient?.request(sessionId, {
      kind: "finish",
      runId,
      status,
      reason,
    });
  } catch (error) {
    reportScheduleError(ctx, error);
  }
}

export function onScheduleDue(ctx: MainContext, sessionId: string): void {
  if (ctx.session.header.id !== sessionId) return;
  ctx.scheduleDue = true;
  queueMicrotask(() => continueIdleWork(ctx));
}

export async function bindScheduleScope(ctx: MainContext): Promise<void> {
  ctx.scheduleDue = false;
  ctx.scheduleSessionId = undefined;
  if (!ctx.scheduleClient) return;
  try {
    if (!ctx.dockerTerminal) {
      for (const directory of ctx.session.connectedDirs)
        checkScheduleDirectory(directory);
    }
    await ctx.scheduleClient.request(ctx.session.header.id, {
      kind: "scope",
      filePath: ctx.session.filePath,
    });
    ctx.scheduleSessionId = ctx.session.header.id;
  } catch (error) {
    reportScheduleError(ctx, error);
  }
}

export function startRun(
  ctx: MainContext,
  prompt: InputContent | null,
  {
    retry = false,
    automatic = false,
    submission,
    skill,
    scheduledPrompt,
    queuedPlanning,
  }: {
    retry?: boolean;
    automatic?: boolean;
    submission?: PromptDraft;
    skill?: string;
    scheduledPrompt?: ScheduledPromptOrigin;
    queuedPlanning?: boolean;
  } = {},
): void {
  if (!automatic) ctx.automaticGraphRuns = 0;
  const planning = retry
    ? ctx.session.getRecoverableTurn(ctx.model)?.request.planning === true
    : (queuedPlanning ?? (ctx.planningMode && !automatic));
  ctx.retryingPlanningTurn = retry && planning && !ctx.planningMode;
  // Sketch reviews queued replies separately so each gets its own graph revision.
  const runMailbox =
    !planning &&
    !scheduledPrompt &&
    planning === ctx.planningMode &&
    ctx.mailbox
      .peekEntries()
      .every(({ metadata }) => metadata?.planning === planning)
      ? ctx.mailbox
      : undefined;
  ctx.activeRunAcceptsQueue = runMailbox !== undefined;
  // Clear any pause state left by an interrupted run before accepting a new prompt.
  ctx.mailbox.resume();
  ctx.autoContinue = true;
  ctx.bridgeHost?.setRunning(true);
  ctx.runStatus.start();
  ctx.liveOutput.requestRender();
  const controller = new AbortController();
  ctx.runState.activeAbort = controller;
  controller.signal.addEventListener(
    "abort",
    () => {
      ctx.runStatus.clearImagePreview();
      ctx.liveOutput.requestRender();
    },
    { once: true },
  );
  ctx.activeScheduledPrompt = scheduledPrompt;
  const runSession = ctx.session;
  const runJobs = ctx.commandJobs;
  const beforeItems = runSession.getItems().length;
  const submissionId =
    submission && "submissionId" in submission
      ? submission.submissionId
      : undefined;
  let restoredDraft = false;
  let failure: BridgeRunFailure | undefined;
  let scheduleOutcome: ScheduleRunOutcome = "failed";
  let scheduleReason: string | undefined;

  const hasUnansweredPrompt = () => {
    const addedItems = ctx.session.getItems().slice(beforeItems);
    return (
      addedItems.some((item) => "role" in item && item.role === "user") &&
      addedItems.every(
        (item) =>
          "role" in item && (item.role === "user" || item.role === "developer"),
      )
    );
  };

  const restoreUnansweredPrompt = async (): Promise<boolean> => {
    const terminal = ctx.interactive;
    if (
      controller.signal.reason !== ctx.escInterruption ||
      ctx.closing ||
      !submission ||
      !terminal ||
      prompt === null ||
      !hasUnansweredPrompt()
    )
      return false;
    if (
      submissionId !== undefined &&
      !(await ctx.remoteTerminal()?.prepareDraft(submissionId))
    )
      return false;
    if (
      ctx.closing ||
      ctx.session !== runSession ||
      !runSession.retractUnansweredPrompt(beforeItems, prompt)
    )
      return false;
    ctx.consoleSubscriber.breakText();
    ctx.runStatus.resetContext();
    ctx.liveOutput.clear();
    ctx.writeConversationHistory(ctx.conversationHistory());
    terminal.resetPromptHistory(ctx.session.getUserPrompts(), true);
    for (const queued of ctx.mailbox.peekAll()) ctx.showUserMessage(queued);
    if (terminal instanceof InteractiveTerminal && "line" in submission)
      terminal.restoreDraft(submission);
    else if (submissionId !== undefined)
      ctx.remoteTerminal()?.finishDraft(submissionId, true);
    return true;
  };

  const showSavedPromptHint = () => {
    const canRetry = !!ctx.session.getRecoverableTurn(ctx.model);
    if (canRetry) ctx.autoContinue = false;
    if (hasUnansweredPrompt()) {
      const hint = canRetry
        ? "Use /retry to continue, or /rewind last to drop it."
        : "Use /rewind last to drop it before continuing.";
      ctx.liveOutput.write(
        `${YELLOW}[unfinished prompt saved] ${hint}${RESET}\n`,
      );
    } else if (canRetry) {
      ctx.liveOutput.write(
        `${YELLOW}Use /retry to continue the interrupted model turn.${RESET}\n`,
      );
    }
  };

  const task = (async () => {
    const terminal = ctx.interactive;
    try {
      const localApproval =
        terminal && !ctx.bridgeHeadless
          ? (request: ToolApprovalRequest, signal?: AbortSignal) =>
              terminal.requestApproval(request, signal)
          : undefined;
      const localUserInput =
        terminal && !ctx.bridgeHeadless
          ? (questions: readonly UserInputQuestion[], signal?: AbortSignal) =>
              ctx.requestTerminalUserInput(terminal, questions, signal)
          : undefined;
      const approvalHandler = ctx.bridgeHost
        ? (request: ToolApprovalRequest, signal?: AbortSignal) =>
            ctx.bridgeHost!.arbitrateApproval(
              request,
              signal,
              localApproval ? (r, s) => localApproval(r, s) : undefined,
            )
        : localApproval;
      const userInputHandler = ctx.bridgeHost
        ? (
            questions: readonly UserInputQuestion[],
            signal?: AbortSignal,
            callId?: string,
          ) =>
            ctx.bridgeHost!.arbitrateUserInput(
              questions,
              signal,
              localUserInput ? (q, s) => localUserInput(q, s) : undefined,
              callId,
            )
        : localUserInput;
      const flow =
        !planning &&
        !ctx.sshSession &&
        (!scheduledPrompt || activeWorktree(runSession))
          ? createMainWorktreeControls(ctx, runSession, runJobs, {
              signal: controller.signal,
              requestUserInput: userInputHandler,
            })
          : undefined;
      const client = ctx.scheduleClient;
      const canProposeSchedule =
        client &&
        ctx.scheduleSessionId === runSession.header.id &&
        !automatic &&
        !planning &&
        (prompt !== null || retry);
      const result = await runOnePrompt(
        ctx.agent,
        runSession,
        prompt,
        ctx.webAccess,
        controller.signal,
        runMailbox,
        (line) => ctx.liveOutput.write(`${line}\n`),
        approvalHandler,
        userInputHandler,
        ctx.createRecoveryCallback(runSession),
        retry,
        () => ctx.terminating,
        skill,
        {
          scheduledPrompt,
          planning,
          flow,
          ...(canProposeSchedule
            ? {
                additionalTools: [
                  createProposeScheduleTool(async (spec, requestId, signal) => {
                    const turn = runSession.getRecoverableTurn(ctx.model);
                    if (!turn)
                      return {
                        status: "unavailable",
                        reason: "The proposal has no active session turn.",
                      };
                    // A provider can reuse its call IDs after the user rewinds a conversation.
                    const proposalId = createHash("sha256")
                      .update(turn.request.id)
                      .update("\0")
                      .update(requestId)
                      .digest("hex");
                    const res = await client.propose(
                      runSession.header.id,
                      spec,
                      proposalId,
                      signal,
                    );
                    if (res.status === "created") runSession.retainOnClose();
                    return res;
                  }, ctx.permission),
                ],
              }
            : {}),
          ...(planning
            ? {
                onToolOutputCommitted: async (name, res) => {
                  if (name !== "update_sketch" || res.isError) return;
                  const graph = readSketchGraph(runSession);
                  if (!graph.revision) return;
                  ctx.bridgeHost?.publishSketch({
                    active: ctx.planningMode,
                    graph,
                  });
                  ctx.liveOutput.write(
                    `${DIM}Sketch graph · r${graph.revision} · ${graph.changes.addedNodes.length} new · ${graph.changes.updatedNodes.length} updated · ${graph.changes.linksChanged} links changed · F4${RESET}\n`,
                  );
                  if (graph.summary)
                    ctx.liveOutput.write(
                      `  ${terminalLabel(graph.summary, 180)}\n`,
                    );
                  const changed = new Set([
                    ...graph.changes.addedNodes,
                    ...graph.changes.updatedNodes,
                  ]);
                  for (const node of graph.nodes
                    .filter((entry) => changed.has(entry.id))
                    .slice(0, 6)) {
                    const label =
                      node.status === "needs_review"
                        ? "Review"
                        : graph.changes.addedNodes.includes(node.id)
                          ? "Added"
                          : "Updated";
                    ctx.liveOutput.write(
                      `  ${label} · ${terminalLabel(node.title, 120)}\n`,
                    );
                  }
                  await ctx.refreshSketchDiagram(runSession, graph);
                },
              }
            : {}),
          ...(runJobs && !planning
            ? {
                nextInternalNotice: () => runJobs.nextNotice(),
                onToolOutputCommitted: (name, res) => {
                  if (name === "exec_wait") runJobs.acknowledgeResult(res);
                },
              }
            : {}),
        },
      );
      scheduleOutcome =
        result.stopReason === "final_answer" ||
        result.stopReason === "terminating_tool"
          ? "succeeded"
          : result.stopReason === "cancelled"
            ? "cancelled"
            : "failed";
      if (scheduleOutcome !== "succeeded") scheduleReason = result.stopReason;
      ctx.recordPipedOutcome(result.stopReason);
      if (ctx.bridgeHost)
        failure = formatBridgeRunFailure(result, emptyResponseMessage);
      if (
        result.stopReason === "cancelled" ||
        result.stopReason === "provider_error"
      ) {
        ctx.clearPendingSendNotice();
        if (result.stopReason === "cancelled")
          restoredDraft = await restoreUnansweredPrompt();
        if (!restoredDraft) showSavedPromptHint();
      }
    } catch (error) {
      ctx.autoContinue = false;
      scheduleOutcome = controller.signal.aborted ? "cancelled" : "failed";
      scheduleReason = controller.signal.aborted ? "cancelled" : "run_error";
      if (!controller.signal.aborted)
        failure = formatBridgeUnexpectedFailure(error);
      ctx.recordPipedOutcome(controller.signal.aborted ? "cancelled" : "error");
      ctx.clearPendingSendNotice();
      showSavedPromptHint();
      if (!controller.signal.aborted) {
        ctx.liveOutput.write(
          `${RED}Error: ${error instanceof Error ? error.message : String(error)}${RESET}\n`,
        );
      }
    } finally {
      if (scheduledPrompt) {
        await finishScheduledPrompt(
          ctx,
          runSession.header.id,
          scheduledPrompt.id,
          scheduleOutcome,
          scheduleReason,
        );
        ctx.activeScheduledPrompt = undefined;
      }
      if (submissionId !== undefined && !restoredDraft)
        ctx.remoteTerminal()?.finishDraft(submissionId, false);
      if (ctx.runState.activeAbort === controller)
        ctx.runState.activeAbort = null;
      ctx.retryingPlanningTurn = false;
      ctx.bridgeHost?.setRunning(false, failure);
      ctx.runStatus.finish();
      ctx.liveOutput.updateResponsePreview("");
      ctx.liveOutput.requestRender();
    }
  })();

  ctx.activeRun = task;
  void task.then(() => {
    if (ctx.activeRun !== task) return;
    ctx.activeRun = null;
    if (ctx.agentOutdated) {
      ctx.agentOutdated = false;
      ctx.replaceAgent();
    }
    ctx.flushSpecs();
    continueIdleWork(ctx);
  });
}

export function startQueuedPrompt(ctx: MainContext): void {
  const next = ctx.mailbox.takeOneEntry();
  if (next) {
    startRun(ctx, next.content, {
      submission: next.metadata?.draft,
      queuedPlanning: next.metadata?.planning,
    });
  }
}

export function continueIdleWork(ctx: MainContext): void {
  if (
    ctx.closing ||
    ctx.changingRoot ||
    ctx.saving ||
    ctx.activeRun ||
    ctx.scheduleDispatch
  )
    return;
  if (ctx.autoContinue && ctx.mailbox.size) {
    if (!ctx.interactive)
      ctx.liveOutput.write(`${DIM}[continuing with queued message]${RESET}\n`);
    startQueuedPrompt(ctx);
    return;
  }
  const client = ctx.scheduleClient;
  if (
    client &&
    ctx.scheduleDue &&
    ctx.scheduleSessionId === ctx.session.header.id &&
    !ctx.sessionCommandRunning &&
    !ctx.mailbox.size &&
    !ctx.session.getRecoverableTurn(ctx.model) &&
    !ctx.session.getPendingUserInputCalls().length
  ) {
    ctx.scheduleDue = false;
    const owner = ctx.session;
    ctx.scheduleDispatch = client
      .request(owner.header.id, { kind: "claim" })
      .then(async ({ run }) => {
        if (!run) return;
        const { prompt, ...origin } = run;
        if (ctx.closing || ctx.changingRoot || owner !== ctx.session) {
          await finishScheduledPrompt(
            ctx,
            owner.header.id,
            run.id,
            "cancelled",
            "session_changed",
          );
          return;
        }
        ctx.scheduleDue = true;
        ctx.recordBridgePrompt(prompt);
        ctx.showUserMessage(prompt, origin);
        startRun(ctx, prompt, { automatic: true, scheduledPrompt: origin });
      })
      .catch((error) => reportScheduleError(ctx, error))
      .finally(() => {
        ctx.scheduleDispatch = undefined;
        continueIdleWork(ctx);
      });
    return;
  }
  startGraphNoticeRun(ctx);
}

/** Wake the idle root with pending graph or command events. */
export function startGraphNoticeRun(ctx: MainContext): void {
  if (
    ctx.oneShotRunning ||
    ctx.activeRun ||
    ctx.scheduleDispatch ||
    ctx.changingRoot ||
    ctx.closing ||
    ctx.saving ||
    !ctx.autoContinue
  )
    return;
  const notices = ctx.graphNotify ? ctx.graphNotices() : undefined;
  const hasGraphNotice = Boolean(
    notices?.finished.length || notices?.blockers.length,
  );
  const hasCommandNotice = Boolean(ctx.commandJobs?.nextNotice());
  if (!hasGraphNotice && !hasCommandNotice) return;
  if (ctx.automaticGraphRuns >= taskGraphDefaults.maxAutomaticRuns) {
    const subject = hasCommandNotice ? "task and command" : "graph";
    ctx.liveOutput.write(
      `${YELLOW}[automatic ${subject} follow-ups are paused. Send a message to continue.]${RESET}\n`,
    );
    return;
  }
  ctx.automaticGraphRuns++;
  if (notices && hasGraphNotice) ctx.appendGraphNotices(notices);
  startRun(ctx, null, { automatic: true });
}

export function submitPrompt(
  ctx: MainContext,
  prompt: InputContent,
  draft?: PromptDraft,
  remote?: RemotePrompt,
  skill?: string,
): void {
  if (ctx.changingRoot || ctx.closing)
    throw new Error(
      "Wait for the session change to finish before sending a message.",
    );
  if (
    skill !== undefined &&
    (ctx.activeRun || ctx.scheduleDispatch || ctx.mailbox.size)
  ) {
    throw new Error(
      "Wait for the current run and its queued messages before selecting a skill.",
    );
  }
  const queued =
    ctx.activeRun || ctx.scheduleDispatch || ctx.mailbox.size > 0
      ? ctx.mailbox.enqueue(prompt, {
          draft,
          remote,
          planning: ctx.planningMode,
        })
      : undefined;
  if (!queued) {
    validateContent(prompt);
    ctx.recordBridgePrompt(prompt, remote);
  }
  ctx.showUserMessage(prompt);
  if (!queued) {
    startRun(ctx, prompt, { submission: draft, skill });
    return;
  }
  if (ctx.activeRun || ctx.scheduleDispatch) {
    if (!remote && !ctx.interactive)
      ctx.liveOutput.write(
        `${DIM}[queued for next turn: ${ctx.mailbox.size}]${RESET}\n`,
      );
    return;
  }
  // Messages queued before a stopped run were shown first; send them first, in order.
  if (!remote && !ctx.interactive)
    ctx.liveOutput.write(
      `${DIM}[sending ${ctx.mailbox.size - 1} earlier queued message(s) first]${RESET}\n`,
    );
  startQueuedPrompt(ctx);
}

export function deliverQueuedNow(ctx: MainContext): {
  delivered: boolean;
  reason?: string;
} {
  if (ctx.changingRoot || ctx.closing)
    return {
      delivered: false,
      reason:
        "Wait for the session change to finish before sending queued messages.",
    };
  const count = ctx.mailbox.size;
  if (count === 0)
    return { delivered: false, reason: "No queued messages to send." };
  if (ctx.activeScheduledPrompt || ctx.scheduleDispatch)
    return {
      delivered: false,
      reason: "Queued messages will send after the scheduled run.",
    };
  if (ctx.activeRun && !ctx.activeRunAcceptsQueue)
    return {
      delivered: false,
      reason: "Queued messages will send after the current run.",
    };
  const detail = ctx.activeRun ? "; running tools finish first." : ".";
  ctx.sendingNotice = {
    text: `Sending ${count} queued message${count === 1 ? "" : "s"} now${detail}`,
    remaining: count,
    expiresAt: Infinity,
  };
  // Messages left queued after a stopped run start a new run right away.
  if (ctx.activeRun) ctx.mailbox.deliverNow();
  else startQueuedPrompt(ctx);
  ctx.liveOutput.requestRender();
  return { delivered: true };
}
