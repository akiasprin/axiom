import path from "node:path";
import {
  readSketchGraph,
  readWorktreeChanges,
  readWorktreeDocket,
  worktreeTaskScope,
} from "@axiom/harness";
import { terminalColors, toolDefaults } from "@axiom/settings";
import { createWorktreeDiffView } from "../terminal/change_display.ts";
import { taskPromptLines } from "../terminal/graph_display.ts";
import {
  InteractiveTerminal,
  LiveOutput,
  type InteractiveInputOptions,
} from "../terminal/interactive_input.ts";
import {
  formatUserContent,
  writeConversationHistory as replayConversationHistory,
} from "../terminal/session_ui.ts";
import { terminalLabel } from "../terminal/tool_activity.ts";
import {
  bridgeSlashCommands,
  ensureBridgeDirectories,
  type BridgeSlashCommandResult,
} from "../../../bridge/src/protocol.ts";
import { BridgeHost, type BridgeHostOptions } from "./bridge_host.ts";
import { publishBridgeGraphs } from "./main_agent_factory.ts";
import { runSessionCommand } from "./main_commands.ts";
import {
  deliverQueuedNow,
  onScheduleDue,
  reportScheduleError,
  submitPrompt,
} from "./main_run.ts";
import type { MainContext } from "./main_types.ts";
import { ScheduleHost } from "./schedule_host.ts";
import { AttachTerminalHost } from "./tui_attach.ts";

const { DIM, RED, RESET } = terminalColors;

export function createTerminalOptions(
  ctx: MainContext,
): InteractiveInputOptions {
  return {
    header: () =>
      `${path.basename(process.cwd()) || process.cwd()} · ${ctx.model.id} · ${ctx.session.header.id.slice(0, 8)}${ctx.permission === toolDefaults.universal.permission ? "" : ` · ${ctx.permission}`}`,
    sessionTitle: () => ctx.session.title,
    planningMode: () => ctx.planningMode,
    sketchGraph: () => readSketchGraph(ctx.session),
    worktreeStarting: () => ctx.worktreeStarting,
    status: (showImagePreview) =>
      [
        ctx.worktreeProgress ? `Worktree · ${ctx.worktreeProgress}…` : "",
        ctx.runStatus.text(
          ctx.model.contextWindowTokens,
          ctx.model.serviceTier,
          showImagePreview,
        ),
        ctx.retryingPlanningTurn ? "Retrying in Sketch mode" : "",
        ctx.sendingNotice && Date.now() < ctx.sendingNotice.expiresAt
          ? ctx.sendingNotice.text
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    imagePreview: () => ctx.runStatus.imagePreview,
    queuedMessageCount: () => ctx.mailbox.size,
    tasks: (width) =>
      ctx.runStatus.planLines(width, ctx.session.getUserPromptCount()),
    graphStatus: ctx.graphLines,
    graphPanel: {
      graphs: () => [...ctx.graphSnapshots.values()],
      get slotLimit() {
        return ctx.taskScheduler.slotLimit;
      },
      setSlotLimit: (slots) => {
        ctx.taskScheduler.setSlotLimit(slots);
        publishBridgeGraphs(ctx);
      },
      childLines: (graph, task, width, view, messageId) => {
        const message = task.messages?.find((entry) => entry.id === messageId);
        if (messageId !== undefined && !message)
          return ["No saved parent message."];
        const retryId = message ? message.retryId : task.retryId;
        const historical = retryId !== task.retryId;
        const waiting =
          !historical && (task.status === "ready" || task.status === "blocked");
        const record = waiting
          ? undefined
          : ctx.childTranscript(graph.id, task.id, retryId);
        if (view === "prompt") {
          const prompt = record?.history.find(
            (entry) => "role" in entry && entry.role === "user",
          );
          return taskPromptLines(
            graph,
            task,
            width,
            record?.connectedDirs ?? ctx.session.connectedDirs,
            prompt && "role" in prompt ? prompt.text : undefined,
          );
        }
        if (waiting) return ["This task has not started yet."];
        const error =
          !historical && task.error
            ? terminalLabel(task.error, task.error.length)
            : "";
        if (!record) {
          return [
            error
              ? `${RED}${error}${RESET}`
              : !historical && task.status === "running"
                ? "Waiting for the child session…"
                : "No saved child conversation.",
          ];
        }
        if (ctx.childConversation?.record !== record) {
          const output = new LiveOutput(() => record.connectedDirs);
          output.attach(() => {});
          replayConversationHistory(
            output,
            record.history,
            record.connectedDirs,
            true,
          );
          ctx.childConversation = { record, output };
        }
        const lines = ctx.childConversation.output.render(width);
        if (error) return [...lines, "", `${RED}${error}${RESET}`];
        return lines.length ? lines : ["Waiting for the first saved message…"];
      },
      get loadChanges() {
        if (!worktreeTaskScope(ctx.session)) return undefined;
        return async () => {
          const owner = ctx.session;
          const changes = await readWorktreeChanges(owner);
          if (ctx.session !== owner || !changes)
            throw new Error("No active worktree.");
          return createWorktreeDiffView(changes);
        };
      },
      toolHistory: ctx.toolHistory(() =>
        ctx.readMainTranscript(
          ctx.session.filePath,
          path.dirname(ctx.session.filePath),
        ),
      ),
      childToolHistory: (graph, task, retryId) =>
        ctx.toolHistory(() => ctx.childTranscript(graph.id, task.id, retryId)),
    },
    onEscape: () => {
      const runningGraphs = ctx.taskScheduler
        .list()
        .some(
          (graph) =>
            graph.status === "running" ||
            graph.tasks.some((task) => task.status === "running"),
        );
      const stoppedRun = ctx.interruptRun("Esc");
      const runningCommands = Boolean(ctx.commandJobs?.activeCount);
      if (!stoppedRun && !runningGraphs && !runningCommands) return undefined;
      ctx.autoContinue = false;
      void Promise.all([
        ctx.taskScheduler.cancelAll(),
        ctx.commandJobs?.stopAll(),
      ]).catch((error) => {
        ctx.liveOutput.write(
          `${RED}Cancellation failed: ${error instanceof Error ? error.message : String(error)}${RESET}\n`,
        );
      });
      const stopping = [
        stoppedRun && "the active run",
        runningGraphs && "task graphs",
        runningCommands && "managed commands",
      ].filter(Boolean);
      return `Stopping ${stopping.join(" and ")}.`;
    },
    onCtrlC: () => {
      if (!ctx.interruptRun()) return null;
      return ctx.mailbox.size
        ? `Stopped the active run. ${ctx.mailbox.size} queued message(s) kept.`
        : "Stopped the active run.";
    },
    onExit: ctx.requestExit,
    onSendQueuedNow: () => {
      const result = deliverQueuedNow(ctx);
      return result.delivered ? "" : (result.reason ?? "");
    },
  };
}

export function setupInteractiveAndSchedules(ctx: MainContext): void {
  try {
    const terminalOptions = createTerminalOptions(ctx);
    ctx.interactiveOptions = terminalOptions;
    ctx.dockerConnection?.setPermission(ctx.permission);
    if (ctx.dockerTerminal) {
      if (ctx.bridgeHeadless) ctx.dockerTerminal.setHeadlessUiMode(true);
      ctx.dockerTerminal.configure(
        terminalOptions,
        () => ctx.session.connectedDirs,
      );
      if (!ctx.bridgeHeadless) ctx.interactive = ctx.dockerTerminal;
    } else if (
      ctx.canAskUser &&
      !ctx.bridgeHeadless &&
      process.stdin.isTTY &&
      process.stdout.isTTY
    ) {
      ctx.interactive = new InteractiveTerminal(
        ctx.liveOutput,
        terminalOptions,
      );
    }
  } catch (error) {
    ctx.stopModelLookup();
    process.off("SIGINT", ctx.onSigInt);
    process.off("SIGTERM", ctx.onTerminate);
    process.off("SIGHUP", ctx.onTerminate);
    ctx.consoleSubscriber.unsubscribe();
    ctx.unsubscribeStatus();
    throw error;
  }

  if (ctx.dockerTerminal && !ctx.sshSession) {
    ctx.scheduleClient = ctx.dockerTerminal.schedules;
  } else if (
    ctx.interactive instanceof InteractiveTerminal ||
    (ctx.autoApprove &&
      ctx.bridgeHeadless &&
      !ctx.sshSession &&
      !ctx.dockerConnection)
  ) {
    const terminal = ctx.interactive;
    const listeners = new Set<(id: string) => void>();
    const host = ctx.track(
      new ScheduleHost({
        onDue: (id) => {
          for (const listener of listeners) listener(id);
        },
        onError: (error) => reportScheduleError(ctx, error),
      }),
    );
    ctx.scheduleClient = {
      request: async (id, operation) => host.request(id, operation),
      propose: (id, spec, requestId, signal) =>
        host.propose(
          id,
          spec,
          requestId,
          async (review, reviewSignal) =>
            ctx.autoApprove ||
            (terminal instanceof InteractiveTerminal &&
              terminal.requestApproval(review, reviewSignal)),
          signal,
        ),
      onDue: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  }
  ctx.unsubscribeSchedules = ctx.scheduleClient?.onDue((id) =>
    onScheduleDue(ctx, id),
  );
}

/**
 * Shared attach/detach handler wiring used by both local AttachTerminalHost
 * and DockerGuestTerminal in headless Bridge mode.
 */
function createUiAttachmentHandlers(
  ctx: MainContext,
  getTerminal: () => NonNullable<MainContext["interactive"]> | null,
  relay?: {
    onAttach?: () => void;
    onDetach?: () => void;
  },
) {
  return {
    onAttach: () => {
      const terminal = getTerminal();
      if (!terminal) return;
      ctx.interactive = terminal;
      relay?.onAttach?.();
      ctx.liveOutput.clear();
      const history = ctx.conversationHistory();
      if (history.length > 0) {
        ctx.writeConversationHistory(history);
        ctx.liveOutput.write("\n");
      }
      ctx.consoleSubscriber.replayInFlight();
      for (const queued of ctx.mailbox.peekAll()) ctx.showUserMessage(queued);
      terminal.resetPromptHistory(ctx.session.getUserPrompts());
      ctx.bridgeHost?.setTuiAttached(true);
      ctx.bridgeHost?.setLocalInteractionHandlers({
        requestApproval: (req, sig) => terminal.requestApproval(req, sig),
        requestUserInput: (qs, sig) =>
          ctx.requestTerminalUserInput(terminal, qs, sig),
      });
      ctx.notifyAttachChange?.();
    },
    onDetach: () => {
      const terminal = getTerminal();
      if (terminal && ctx.interactive === terminal) ctx.interactive = null;
      relay?.onDetach?.();
      ctx.bridgeHost?.setLocalInteractionHandlers(null);
      ctx.bridgeHost?.setTuiAttached(false);
      ctx.notifyAttachChange?.();
    },
  };
}

export async function setupBridgeAndAttach(ctx: MainContext): Promise<void> {
  if (!ctx.bridgeEnabled || ctx.bridgeHost) return;
  const syncBridgeMailbox = () => {
    ctx.bridgeHost?.setQueuedMessages(
      ctx.mailbox.peekEntries().map(({ id, ts, content, metadata }) => ({
        id,
        ts,
        clientMsgId: metadata?.remote?.clientMsgId,
        text: formatUserContent(content),
        origin: metadata?.remote?.origin ?? "tui",
        attachments: metadata?.remote?.attachments,
      })),
    );
  };
  if (!ctx.bridgeMailboxWired) {
    ctx.bridgeMailboxWired = true;
    ctx.mailbox.onChange(syncBridgeMailbox);
    ctx.mailbox.onTake((_count, entries) => {
      for (const entry of entries)
        ctx.recordBridgePrompt(entry.content, entry.metadata?.remote, entry);
    });
  }

  const bridgeOptions: BridgeHostOptions = {
    session: ctx.session,
    agent: ctx.agent,
    modelId: ctx.model.id,
    serviceTier: ctx.model.serviceTier,
    tuiAttached: Boolean(ctx.interactive),
    headless: ctx.bridgeHeadless,
    idleMs: Number.isFinite(ctx.bridgeIdleMs) ? ctx.bridgeIdleMs : undefined,
    callbacks: {
      getDocket: () =>
        readWorktreeDocket(
          ctx.session,
          ctx.worktreeCoordinator?.getCachedSummary(),
        ),
      getCoordination: () => ctx.worktreeCoordinator?.getCachedSummary(),
      getSketch: () => ({
        active: ctx.planningMode,
        graph: readSketchGraph(ctx.session),
      }),
      onRemotePrompt: (content, origin, meta) =>
        submitPrompt(ctx, content, undefined, { ...meta, origin }),
      onSlashCommand: async (trimmed, requestId) => {
        if (trimmed === "/help")
          return {
            output:
              bridgeSlashCommands
                .map(({ usage, description }) => `${usage}  ${description}`)
                .join("\n") +
              "\n\nStart a message with // to send a literal slash.",
          };
        const name = /^\/([a-z][\w-]*)(?:\s|$)/.exec(trimmed)?.[1];
        const command = bridgeSlashCommands.find((cmd) => cmd.name === name);
        if (!command || name === "new" || name === "sessions")
          throw new Error(
            "Command unavailable in Bridge. Type /help for commands, or start with // to send a literal slash.",
          );
        const result: BridgeSlashCommandResult = { output: "" };
        if (!(await runSessionCommand(ctx, trimmed, result, requestId)))
          throw new Error(`Usage: ${command.usage}`);
        result.output = result.output.trimEnd();
        return result;
      },
      onWithdrawQueued: (msgId) => {
        const removed = ctx.mailbox.removeById(msgId);
        if (removed === undefined) return false;
        ctx.updateSendingNotice(1);
        const preview = terminalLabel(formatUserContent(removed), 160);
        ctx.liveOutput.write(
          `${DIM}[withdrawn queued message] ${preview}${RESET}\n`,
        );
        ctx.liveOutput.requestRender();
        return true;
      },
      onDeliverQueuedNow: () => deliverQueuedNow(ctx),
      onStopRun: () => ctx.interruptRun("Bridge"),
      getWorktreeChanges: () => readWorktreeChanges(ctx.session),
      onIdleExit: () => ctx.requestExit(),
    },
  };
  ctx.bridgeHost = ctx.track(
    ctx.dockerConnection
      ? BridgeHost.openOverTransport(
          bridgeOptions,
          ctx.dockerConnection.bridgeTransport,
        )
      : await BridgeHost.open(bridgeOptions),
  );
  ctx.session.retainOnClose();
  if (ctx.interactive && !ctx.bridgeHeadless) {
    const localTerminal = ctx.interactive;
    ctx.bridgeHost.setLocalInteractionHandlers({
      requestApproval: (req, sig) => localTerminal.requestApproval(req, sig),
      requestUserInput: (qs, sig) =>
        ctx.requestTerminalUserInput(localTerminal, qs, sig),
    });
  }
  syncBridgeMailbox();
  if (ctx.graphSnapshots.size) publishBridgeGraphs(ctx);

  if (ctx.bridgeHeadless && !ctx.dockerConnection && ctx.interactiveOptions) {
    const dirs = ensureBridgeDirectories();
    const attachSocketPath = path.join(
      dirs.socketsDir,
      `${ctx.bridgeHost.ownerId}.attach.sock`,
    );
    const handlers = createUiAttachmentHandlers(ctx, () => ctx.attachHost, {
      onAttach: () =>
        ctx.liveOutput.setRelay((event) => ctx.attachHost?.sendOutput(event)),
      onDetach: () => ctx.liveOutput.setRelay(undefined),
    });
    ctx.attachHost = ctx.track(
      await AttachTerminalHost.open({
        socketPath: attachSocketPath,
        sessionId: ctx.session.header.id,
        runtime: "local",
        options: ctx.interactiveOptions,
        directories: () => ctx.session.connectedDirs,
        ...handlers,
      }),
    );
    ctx.bridgeHost.setAttachSocketPath(attachSocketPath);
  } else if (ctx.bridgeHeadless && ctx.dockerTerminal) {
    const dockerTerm = ctx.dockerTerminal;
    ctx.dockerTerminal.setUiAttachmentHandlers(
      createUiAttachmentHandlers(ctx, () => dockerTerm),
    );
  }
}
