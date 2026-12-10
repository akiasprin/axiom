import {
  summarizeContent,
  validateContent,
  type ContentPart,
  type InputContent,
} from "@axiom/core";
import { createWorktreeAgentControls } from "@axiom/harness";
import {
  getGraphRepairConfirmations,
  graphOutcomeSucceeded,
  loadImageFromFile,
} from "@axiom/harness/tools";
import {
  cliDefaults,
  taskGraphDefaults,
  terminalColors,
} from "@axiom/settings";
import { runOnePrompt } from "./run_prompt.ts";
import type { MainContext } from "./main_types.ts";

const { YELLOW, RESET } = terminalColors;

export async function runOneShotMode(ctx: MainContext): Promise<void> {
  const { oneShotTokens, selectedSkill } = ctx.launch;
  ctx.oneShotRunning = true;
  const controller = new AbortController();
  const signalExitCodes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
  const signals = Object.keys(signalExitCodes) as Array<
    keyof typeof signalExitCodes
  >;
  let exitCode: number | undefined;
  let forceExitTimer: ReturnType<typeof setTimeout> | undefined;
  const forceExit = () => {
    try {
      ctx.session.close();
    } catch {
      /* Best-effort lock release on forced exit. */
    }
    ctx.closeNativeSocket();
    process.exit(exitCode);
  };
  const interrupt = (signal: keyof typeof signalExitCodes) => {
    if (exitCode !== undefined) return forceExit();
    exitCode = signalExitCodes[signal];
    ctx.beginSaving();
    controller.abort(new Error(`Interrupted by ${signal}.`));
    if (signal !== "SIGINT")
      forceExitTimer = setTimeout(
        forceExit,
        cliDefaults.shutdownGraceMs,
      ).unref();
  };
  for (const signal of signals) process.on(signal, interrupt);
  const disconnect = () => interrupt("SIGHUP");
  ctx.sshSandbox?.signal.addEventListener("abort", disconnect, { once: true });
  try {
    ctx.sshSandbox?.signal.throwIfAborted();
    const parts: ContentPart[] = [];
    for (const token of oneShotTokens) {
      if (token.kind !== "option" || typeof token.value !== "string") continue;
      if (token.name === "image") {
        const loaded = await loadImageFromFile(
          {
            connectedDirs: ctx.session.connectedDirs,
            tempDir: ctx.session.header.tempDir,
          },
          token.value,
        );
        if (ctx.saving) return;
        parts.push(loaded.part);
      } else {
        parts.push({ kind: "text", text: token.value });
      }
    }
    const prompt: InputContent =
      parts.length === 1 && parts[0]?.kind === "text" ? parts[0].text : parts;
    validateContent(prompt);
    if (
      ctx.model.supportsImages === false &&
      summarizeContent(prompt).imageCount > 0
    ) {
      throw new Error(
        "IMAGE_INPUT_UNSUPPORTED: this model is configured without image input support.",
      );
    }
    const existingGraphs = new Set(
      ctx.taskScheduler.list().map((graph) => graph.id),
    );
    const makeFlow = () => ({
      flow: createWorktreeAgentControls(ctx.session, {
        signal: controller.signal,
        writersBusy: () => ctx.worktreeWritersBusy(ctx.commandJobs),
      }),
    });
    let result = await runOnePrompt(
      ctx.agent,
      ctx.session,
      prompt,
      ctx.webAccess,
      controller.signal,
      undefined,
      console.log,
      undefined,
      undefined,
      ctx.createRecoveryCallback(ctx.session),
      false,
      undefined,
      selectedSkill,
      makeFlow(),
    );
    await ctx.waitForGraphs();
    if (ctx.saving) return;
    let runFailed =
      result.stopReason !== "final_answer" &&
      result.stopReason !== "terminating_tool";
    let graphFollowUps = 0;
    while (
      ctx.graphNotify &&
      result.stopReason !== "cancelled" &&
      result.stopReason !== "provider_error"
    ) {
      const notices = ctx.graphNotices();
      if (!notices.finished.length && !notices.blockers.length) break;
      if (graphFollowUps >= taskGraphDefaults.maxAutomaticRuns) {
        ctx.liveOutput.write(
          `${YELLOW}[automatic graph follow-ups are paused]${RESET}\n`,
        );
        runFailed = true;
        break;
      }
      graphFollowUps++;
      ctx.appendGraphNotices(notices);
      result = await runOnePrompt(
        ctx.agent,
        ctx.session,
        null,
        ctx.webAccess,
        controller.signal,
        undefined,
        console.log,
        undefined,
        undefined,
        ctx.createRecoveryCallback(ctx.session),
        false,
        undefined,
        undefined,
        makeFlow(),
      );
      runFailed ||=
        result.stopReason !== "final_answer" &&
        result.stopReason !== "terminating_tool";
      await ctx.waitForGraphs();
      if (ctx.saving) return;
    }
    if (ctx.taskScheduler.pendingBlockers().length) {
      ctx.liveOutput.write(
        `${YELLOW}[tasks ended with unanswered blockers]${RESET}\n`,
      );
      await ctx.taskScheduler.cancelAll();
      runFailed = true;
    }
    const graphs = ctx.taskScheduler
      .list()
      .filter((graph) => !existingGraphs.has(graph.id));
    const repairs = getGraphRepairConfirmations(ctx.session);
    for (const graph of graphs) {
      const succeeded = graphOutcomeSucceeded(graph, repairs);
      const confirmation =
        graph.status === "failed" && succeeded ? " (repair confirmed)" : "";
      ctx.liveOutput.write(
        `Graph ${graph.id}: ${graph.status}${confirmation}\n`,
      );
      runFailed ||= !succeeded;
    }
    if (runFailed) process.exitCode = 1;
  } finally {
    ctx.oneShotRunning = false;
    try {
      if (ctx.saving) {
        await Promise.all([ctx.taskScheduler.cancelAll(), ctx.closeBrowser()]);
        await ctx.finishSaving();
        process.exitCode = exitCode;
      } else ctx.flushSpecs();
    } finally {
      ctx.commandOutputCache.dispose();
      if (ctx.session.willDiscardOnClose) ctx.stopModelLookup();
      clearTimeout(forceExitTimer);
      for (const signal of signals) process.off(signal, interrupt);
      ctx.sshSandbox?.signal.removeEventListener("abort", disconnect);
      ctx.unsubscribeGraphs();
      ctx.unsubscribeSettled();
      ctx.consoleSubscriber.unsubscribe();
      ctx.unsubscribeStatus();
    }
  }
}
