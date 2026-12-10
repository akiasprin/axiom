import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  SessionStore,
  activeWorktree,
  checkWorktreeOverlap,
  resolveSkill,
  worktreeTaskScope,
  worktreeUnavailableReason,
} from "@axiom/harness";
import { terminalColors, terminalDefaults } from "@axiom/settings";
import { ImageDraft } from "../terminal/image_input.ts";
import { InteractiveTerminal } from "../terminal/interactive_input.ts";
import { terminalLabel, terminalText } from "../terminal/tool_activity.ts";
import { printHelp } from "./args.ts";
import {
  formatResumableSessionBadge,
  listResumableSessions,
} from "./attach_resume.ts";
import {
  runBroadcastCommand,
  runInboxCommand,
  writeInboxReminder,
} from "./broadcast_commands.ts";
import { runSessionCommand, writeSessionStatus } from "./main_commands.ts";
import { checkScheduleDirectory } from "./main_launch.ts";
import {
  bindScheduleScope,
  continueIdleWork,
  startRun,
  submitPrompt,
} from "./main_run.ts";
import { handleNewSessionCommand } from "./main_session_ops.ts";
import {
  setupBridgeAndAttach,
  setupInteractiveAndSchedules,
} from "./main_terminal.ts";
import {
  slashCommandNames,
  type MainContext,
  type PromptDraft,
} from "./main_types.ts";
import {
  createCommandWorktreeControls,
  formatWorktreeStatusLine,
} from "./main_worktree.ts";

const { DIM, CYAN, YELLOW, RED, RESET } = terminalColors;

export async function runInteractiveRepl(ctx: MainContext): Promise<void> {
  const { values, skills } = ctx.launch;
  if (!ctx.canAskUser) {
    const title = ctx.resumeArg ? ctx.session.title : undefined;
    const label = title
      ? `「${terminalLabel(title)}」 | ${ctx.sessionPath()}`
      : ctx.sessionPath();
    ctx.liveOutput.write(
      `${CYAN}Axiom${RESET} ${DIM}(model=${ctx.model.id}, permission=${ctx.permission})${RESET}\n`,
    );
    ctx.liveOutput.write(
      `${DIM}Connected: ${ctx.startupWorktree ? (worktreeTaskScope(ctx.session) ?? "Worktree pending or unavailable") : ctx.session.connectedDirs.join(", ")} | Temp: ${ctx.session.header.tempDir}${RESET}\n`,
    );
    ctx.liveOutput.write(
      `${DIM}Session: ${label} (${ctx.session.getItems().length} items loaded). Type /help or /exit.${RESET}\n`,
    );
  }
  if (ctx.resumeArg) {
    if (ctx.session.rememberedDirectories.length) {
      ctx.liveOutput.write(
        "Previously connected directories are available to reconnect. Use /connect to list them.\n",
      );
    }
    const history = ctx.conversationHistory();
    if (history.length > 0) {
      const messages = history.filter((entry) => "role" in entry).length;
      ctx.liveOutput.write(
        `${DIM}Restored conversation (${messages} messages):${RESET}\n`,
      );
      ctx.writeConversationHistory(history);
      ctx.liveOutput.write("\n");
    }
    const pausedGraphs = ctx.taskScheduler
      .list()
      .filter((graph) => graph.status === "paused");
    if (pausedGraphs.length)
      ctx.liveOutput.write(
        `${YELLOW}${pausedGraphs.length} task graph(s) waiting. Review with /graphs; continue with /graphs resume <id>.${RESET}\n`,
      );
  }

  ctx.mailbox.onTake(ctx.updateSendingNotice);
  process.on("SIGINT", ctx.onSigInt);
  process.on("SIGTERM", ctx.onTerminate);
  process.on("SIGHUP", ctx.onTerminate);

  setupInteractiveAndSchedules(ctx);
  await setupBridgeAndAttach(ctx);

  const disconnect = () => ctx.onTerminate("SIGHUP");
  if (ctx.sshSandbox?.signal.aborted) disconnect();
  else
    ctx.sshSandbox?.signal.addEventListener("abort", disconnect, {
      once: true,
    });

  try {
    ctx.interactive?.resetPromptHistory(ctx.session.getUserPrompts());
    await bindScheduleScope(ctx);
    if (ctx.resumeArg && ctx.broadcast)
      writeInboxReminder(ctx.broadcast, ctx.liveOutput);
    let startupWorktreeBlocked = false;
    if (ctx.changingRoot && !ctx.closing) {
      if (ctx.sshSession) {
        ctx.liveOutput.write(
          `${YELLOW}Worktree commands are unavailable in SSH sessions.${RESET}\n`,
        );
      } else if (!ctx.interactive && !ctx.bridgeHost) {
        ctx.liveOutput.write(
          `${YELLOW}${ctx.startupWorktree ? formatWorktreeStatusLine(ctx.session, true) : "Worktree commands require a supported interactive terminal or Bridge."}${RESET}\n`,
        );
      } else {
        try {
          const flow = createCommandWorktreeControls(ctx);
          if (!flow) {
            ctx.liveOutput.write(
              `${YELLOW}${terminalText(worktreeUnavailableReason(ctx.session))}${RESET}\n`,
            );
          } else {
            if (ctx.restoringWorktree)
              ctx.liveOutput.write(
                `${DIM}[Worktree] ${formatWorktreeStatusLine(ctx.session, true)}${RESET}\n`,
              );
            await flow.runCommand(
              ctx.startupWorktree ? "resume" : "enter",
              ctx.worktreeBaseHint,
            );
          }
        } catch (error) {
          startupWorktreeBlocked = true;
          ctx.liveOutput.write(
            `${RED}${terminalText((error as Error).message)}${RESET}\n`,
          );
        }
      }
    }
    ctx.changingRoot = false;
    if (ctx.worktreeStarting) {
      ctx.worktreeStarting = false;
      ctx.liveOutput.requestRender();
    }
    const postStartupWorktree = activeWorktree(ctx.session);
    if (postStartupWorktree && postStartupWorktree.state !== "work")
      startupWorktreeBlocked = true;
    // Finish workspace recovery before offering a model retry or dispatching a schedule.
    if (
      !ctx.closing &&
      !startupWorktreeBlocked &&
      ctx.session.getRecoverableTurn(ctx.model) &&
      !ctx.bridgeHeadless
    ) {
      const retry = await ctx.interactive?.confirmRetry();
      if (!ctx.closing) {
        if (retry) startRun(ctx, null, { retry: true });
        else
          ctx.liveOutput.write(
            `${YELLOW}Use /retry to continue the interrupted model turn.${RESET}\n`,
          );
      }
    } else if (
      !ctx.closing &&
      !startupWorktreeBlocked &&
      ctx.session.getPendingUserInputCalls().some((call) => !call.planning)
    ) {
      startRun(ctx, null);
    }
    if (!ctx.closing && (ctx.scheduleDue || ctx.mailbox.size > 0)) {
      continueIdleWork(ctx);
    }

    while (!ctx.closing) {
      if (ctx.bridgeHeadless && !ctx.interactive) {
        await Promise.race([ctx.exitRequested, ctx.waitForAttachChange()]);
        continue;
      }
      let line: string;
      const isPlainInput = ctx.interactive === null;
      try {
        const answer = isPlainInput
          ? await ctx.askPlain(`${CYAN}axiom>${RESET} `)
          : await ctx.interactive!.read(
              ctx.draft,
              ctx.prefill,
              ctx.model.supportsImages !== false,
            );
        ctx.prefill = "";
        if (ctx.closing) break;
        if (answer === null) {
          if (ctx.bridgeHeadless) continue;
          if (isPlainInput) ctx.gracefulInputEnd = true;
          else {
            ctx.closing = true;
            ctx.runState.activeAbort?.abort(new Error("Input closed."));
          }
          break;
        }
        line = answer;
      } catch (error) {
        const code =
          error instanceof Error && "code" in error
            ? (error as NodeJS.ErrnoException).code
            : undefined;
        if (
          isPlainInput &&
          (code === "ERR_USE_AFTER_CLOSE" || code === "ABORT_ERR")
        )
          break;
        throw new Error(
          `Input failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }

      const trimmed = line.trim();
      if (!trimmed) {
        ctx.draft = new ImageDraft();
        continue;
      }

      if (trimmed === "/exit" || trimmed === "/quit") {
        if (ctx.bridgeHeadless) continue;
        ctx.requestExit();
        break;
      }
      if (trimmed === "/help") {
        ctx.draft = new ImageDraft();
        printHelp((text) => ctx.liveOutput.write(`${text}\n`));
        continue;
      }
      if (trimmed === "/status") {
        ctx.draft = new ImageDraft();
        writeSessionStatus(ctx, (text) => ctx.liveOutput.write(text));
        continue;
      }
      if (/^\/instructions(?:\s|$)/.test(trimmed)) {
        ctx.draft = new ImageDraft();
        const argument = trimmed.slice("/instructions".length).trim();
        const text = /^set\s+([\s\S]+)$/.exec(argument)?.[1];
        if (!argument) {
          ctx.liveOutput.write(
            ctx.customInstructions
              ? "Custom instructions are set.\n"
              : "Custom instructions are unset.\n",
          );
        } else if (argument !== "clear" && !text) {
          ctx.liveOutput.write("Usage: /instructions [set <text>|clear]\n");
        } else if (
          ctx.activeRun ||
          ctx.scheduleDispatch ||
          ctx.changingRoot ||
          ctx.sessionCommandRunning
        ) {
          ctx.liveOutput.write(
            "Wait for the current run or session command to finish before changing instructions.\n",
          );
        } else {
          ctx.customInstructions = text;
          ctx.replaceAgent();
          ctx.liveOutput.write(
            text
              ? "Custom instructions set for the next run.\n"
              : "Custom instructions cleared.\n",
          );
        }
        continue;
      }
      if (/^\/[a-z]/.test(trimmed) && (await runSessionCommand(ctx, trimmed))) {
        if (trimmed === "/new" && (ctx.dockerTransport || ctx.sshSandbox))
          ctx.dockerConnection?.finishNewSession();
        continue;
      }
      if (/^\/connect(?:\s|$)/.test(trimmed)) {
        ctx.draft = new ImageDraft();
        const argument = trimmed.slice("/connect".length).trim();
        if (!argument) {
          ctx.liveOutput.write(
            `Connected directories (${ctx.permission}):\n${ctx.session.connectedDirs.map((dir) => `  ${dir}`).join("\n")}\n`,
          );
          const remembered = ctx.session.rememberedDirectories;
          if (remembered.length)
            ctx.liveOutput.write(
              `Previously connected (use /connect <path> to reconnect):\n${remembered.map((dir) => `  ${dir}`).join("\n")}\n`,
            );
        } else {
          const directory = argument.replace(/^(["'])([\s\S]*)\1$/, "$2");
          try {
            const resolved = ctx.session.resolveDirectory(directory);
            ctx.sshSandbox?.validateDirectory(resolved);
            if (
              !ctx.dockerTerminal &&
              ctx.scheduleSessionId === ctx.session.header.id
            )
              checkScheduleDirectory(resolved);
            checkWorktreeOverlap(ctx.session, resolved);
            const connected = ctx.session.connectDirectory(directory, resolved);
            ctx.liveOutput.write(
              `Connected (${ctx.permission}): ${connected}\n`,
            );
          } catch (error) {
            ctx.liveOutput.write(
              `${RED}Connection failed: ${stripTerminalSequences((error as Error).message)}${RESET}\n`,
            );
          }
        }
        continue;
      }
      if (/^\/broadcast(?:\s|$)/.test(trimmed)) {
        await runBroadcastCommand(
          trimmed.slice("/broadcast".length).trim(),
          ctx.broadcast,
          values.broadcast,
          ctx.liveOutput,
        );
        continue;
      }
      if (/^\/inbox(?:\s|$)/.test(trimmed)) {
        runInboxCommand(
          trimmed.slice("/inbox".length).trim(),
          ctx.broadcast,
          values.broadcast,
          ctx.liveOutput,
        );
        continue;
      }
      if (trimmed === "/sessions") {
        ctx.draft = new ImageDraft();
        const entries =
          !ctx.virtualized && !ctx.sshSession
            ? listResumableSessions({
                sessionsDir: values["sessions-dir"],
              })
                .slice(0, terminalDefaults.recentSessionsLimit)
                .map((item) => ({
                  item,
                  badge: formatResumableSessionBadge(item),
                }))
            : SessionStore.list(values["sessions-dir"])
                .slice(0, terminalDefaults.recentSessionsLimit)
                .map((item) => ({ item, badge: "" }));
        if (entries.length === 0) {
          ctx.liveOutput.write("No saved sessions found.\n");
        } else {
          for (const { item, badge } of entries) {
            const prefix = badge ? `${badge} ` : "";
            const label = item.title ? `${item.title} | ${item.id}` : item.id;
            ctx.liveOutput.write(
              `- ${prefix}${label} (${item.itemCount} items, ${item.imageCount} images, ${item.modelId}) -> ${item.filePath}\n`,
            );
          }
        }
        continue;
      }
      if (trimmed === "/new") {
        if (await handleNewSessionCommand(ctx)) break;
        continue;
      }

      let explicitSkill: string | undefined;
      const submittedLine = line;
      if (/^\/skills(?:\s|$)/.test(trimmed)) {
        const args = trimmed.slice("/skills".length).trim();
        if (!args || args === "list") {
          for (const { id, description } of skills.values())
            ctx.liveOutput.write(`${id}  ${terminalText(description)}\n`);
          continue;
        }
        const show = /^show\s+(\S+)$/.exec(args);
        const use = /^use\s+(\S+)\s+([\s\S]+)$/.exec(args);
        if (!show && !use) {
          ctx.prefill = line;
          ctx.liveOutput.write(
            "Usage: /skills [list | show <id> | use <id> <task>]\n",
          );
          continue;
        }
        try {
          const skill = resolveSkill(skills, (show ?? use)![1]!);
          if (show) {
            const resources = [...skill.resources.keys()]
              .map((resource) => `  ${resource}`)
              .join("\n");
            ctx.liveOutput.write(
              `${skill.id} @ ${skill.revision}\n${terminalText(skill.description)}\n\n${terminalText(skill.instructions)}\n\nResources\n${resources}\n`,
            );
            continue;
          }
          if (ctx.planningMode)
            throw new Error(
              "Exit Sketch mode with /sketch off before selecting a skill.",
            );
          ctx.requireSkillAvailable(skill.id);
          if (ctx.activeRun || ctx.mailbox.size)
            throw new Error(
              "Wait for the current run and its queued messages before selecting a skill.",
            );
          explicitSkill = skill.id;
          line = use![2]!;
        } catch (error) {
          ctx.prefill = line;
          if (use) ctx.recordPipedOutcome("error");
          ctx.liveOutput.write(
            `${RED}${terminalText((error as Error).message)}${RESET}\n`,
          );
          continue;
        }
      }

      // Unhandled slash commands are local input errors. "//text" sends "/text" literally.
      const commandName =
        explicitSkill === undefined
          ? /^\/([A-Za-z][\w-]*)(?:\s|$)/.exec(trimmed)?.[1]
          : undefined;
      if (commandName !== undefined) {
        ctx.prefill = line;
        ctx.liveOutput.write(
          slashCommandNames.has(commandName.toLowerCase())
            ? `${RED}/${commandName}: unexpected arguments. Type /help for usage.${RESET}\n`
            : `${RED}Unknown command /${commandName}. Type /help for commands; start with // to send text that begins with /.${RESET}\n`,
        );
        continue;
      }
      const submissionId = ctx.remoteTerminal()?.lastSubmissionId;
      if (trimmed.startsWith("//")) line = line.replace(/^(\s*)\//, "$1");

      try {
        const prompt = await ctx.draft.compose(line);
        const submission: PromptDraft | undefined =
          submissionId !== undefined
            ? { submissionId }
            : ctx.interactive instanceof InteractiveTerminal
              ? {
                  line: submittedLine,
                  attachments: await ctx.draft.attachments(submittedLine),
                }
              : undefined;
        if (ctx.closing) break;
        submitPrompt(ctx, prompt, submission, undefined, explicitSkill);
        ctx.draft = new ImageDraft();
      } catch (error) {
        if (submissionId !== undefined)
          ctx.remoteTerminal()?.finishDraft(submissionId, false);
        ctx.prefill = ctx.draft.removeFailedMarkers(submittedLine);
        if (explicitSkill !== undefined) ctx.recordPipedOutcome("error");
        ctx.liveOutput.write(
          `${RED}Error: ${terminalText(error instanceof Error ? error.message : String(error))}${RESET}\n`,
        );
      }
    }
  } finally {
    try {
      if (ctx.gracefulInputEnd && !ctx.closing) {
        // A run can submit a task graph, and a finished graph can start a follow-up run that reports
        // its results. Wait until neither is active, or that run would continue after the session closes.
        while (!ctx.closing) {
          while (ctx.activeRun) await ctx.activeRun;
          if (ctx.closing) break;
          await ctx.waitForGraphs();
          await new Promise((resolve) => setImmediate(resolve));
          if (ctx.closing || ctx.activeRun) continue;
          if (ctx.taskScheduler.pendingBlockers().length) {
            process.stderr.write("Tasks ended with unanswered blockers.\n");
            if (ctx.piped.outcome === "ok") ctx.piped.outcome = "failed";
            break;
          }
          if (!ctx.taskScheduler.hasActiveGraphs()) break;
        }
      } else {
        ctx.closing = true;
        ctx.runState.activeAbort?.abort(new Error("Input closed."));
        await ctx.scheduleDispatch;
        if (ctx.activeRun) await ctx.activeRun;
      }
      ctx.closing = true;
      ctx.worktreeExit.abort();
      if (ctx.worktreeCommand) await Promise.allSettled([ctx.worktreeCommand]);
      await Promise.all([
        ctx.taskScheduler.cancelAll(),
        ctx.commandJobs?.dispose(),
      ]);
      if (ctx.mailbox.size) {
        // Queued input is sent only after a run finishes normally; never drop it without saying so.
        process.stderr.write(
          `${ctx.mailbox.size} queued message(s) were not sent${ctx.piped.outcome !== "ok" ? " because an earlier run did not finish" : ""} and were discarded at exit.\n`,
        );
        if (!ctx.interactive && ctx.piped.outcome === "ok")
          ctx.piped.outcome = "failed";
      }
      if (!ctx.interactive && ctx.piped.outcome !== "ok" && !process.exitCode)
        process.exitCode = ctx.piped.outcome === "cancelled" ? 130 : 1;
      if (ctx.saving) await ctx.finishSaving();
    } finally {
      ctx.commandOutputCache.dispose();
      if (ctx.session.willDiscardOnClose) ctx.stopModelLookup();
      ctx.unsubscribeGraphs();
      ctx.unsubscribeSettled();
      ctx.unsubscribeCommands();
      ctx.unsubscribeSchedules?.();
      process.off("SIGINT", ctx.onSigInt);
      process.off("SIGTERM", ctx.onTerminate);
      process.off("SIGHUP", ctx.onTerminate);
      ctx.sshSandbox?.signal.removeEventListener("abort", disconnect);
      ctx.interactive?.close();
      ctx.consoleSubscriber.unsubscribe();
      ctx.unsubscribeStatus();
      ctx.closeBroadcast();
      ctx.plain.rl?.close();
    }
  }
}
