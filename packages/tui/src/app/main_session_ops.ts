import { fetchGatewayModelIds } from "@axiom/core";
import {
  extensionIdsFromHistory,
  extensionStateItem,
  portableModelProjection,
  readSketchGraph,
  readUserPreferences,
  saveUserPreferences,
} from "@axiom/harness";
import {
  cliDefaults,
  providerDefaults,
  terminalColors,
  toolDefaults,
} from "@axiom/settings";
import { ImageDraft } from "../terminal/image_input.ts";
import { selectRewindPoint } from "../terminal/rewind_ui.ts";
import { terminalLabel, terminalText } from "../terminal/tool_activity.ts";
import type { BridgeSlashCommandResult } from "../../../bridge/src/protocol.ts";
import {
  bindScheduleScope,
  continueIdleWork,
  reportScheduleError,
} from "./main_run.ts";
import type { MainContext } from "./main_types.ts";
import { openOrCreateSession } from "./session.ts";

const { DIM, YELLOW, RED, RESET } = terminalColors;

/**
 * Shared helper to stop in-flight schedule dispatches, active runs, task graphs,
 * and managed command jobs before a root session transition (/models, /rewind, /new).
 */
export async function stopActiveWork(
  ctx: MainContext,
  abortMessage: string,
): Promise<void> {
  await ctx.scheduleDispatch;
  if (ctx.activeRun) {
    ctx.autoContinue = false;
    ctx.runState.activeAbort?.abort(new Error(abortMessage));
    await ctx.activeRun;
  }
  await Promise.all([
    ctx.taskScheduler.cancelAll(),
    ctx.commandJobs?.stopAll(),
  ]);
}

export async function handleModelsCommand(
  ctx: MainContext,
  trimmed: string,
  terminal: MainContext["interactive"],
  remote: BridgeSlashCommandResult | undefined,
  write: (text: string) => void,
): Promise<boolean> {
  if (!remote) ctx.draft = new ImageDraft();
  let nextModelId = trimmed.slice("/models".length).trim();
  if (!nextModelId) {
    let modelIds: string[];
    try {
      modelIds = await fetchGatewayModelIds(
        ctx.model,
        ctx.modelLookupAbort.signal,
      );
    } catch (error) {
      if (ctx.closing) return true;
      write(
        `${RED}Could not list models: ${terminalLabel((error as Error).message, 240)}${RESET}\n`,
      );
      return true;
    }
    if (ctx.closing) return true;
    if (!modelIds.length) {
      write("The gateway returned no available models.\n");
      return true;
    }
    if (!terminal) {
      if (remote) remote.models = modelIds;
      write(
        `Available models:\n${modelIds.map((id) => `  ${id}${id === ctx.model.id ? " (current)" : ""}`).join("\n")}\nUse /models <full-model-id> to switch.\n`,
      );
      return true;
    }
    const savedModelId = readUserPreferences(
      ctx.launch.values["sessions-dir"],
    ).lastModelId;
    const defaultSelection = modelIds.includes(ctx.model.id)
      ? ctx.model.id
      : savedModelId && modelIds.includes(savedModelId)
        ? savedModelId
        : ctx.model.id;
    const selection = await terminal.selectOption(
      "models",
      modelIds,
      defaultSelection,
      ctx.modelLookupAbort.signal,
    );
    if (ctx.closing) return true;
    if (selection === null || !modelIds.includes(selection)) return true;
    nextModelId = selection;
  }
  if (
    /[\s\p{Cc}\p{Cf}]/u.test(nextModelId) ||
    nextModelId.length > cliDefaults.maxModelIdChars
  ) {
    const usage = "Usage: /models [full-model-id]";
    if (remote) throw new Error(usage);
    write(`${RED}${usage}${RESET}\n`);
    return true;
  }
  saveUserPreferences(
    { lastModelId: nextModelId },
    ctx.launch.values["sessions-dir"],
  );
  if (nextModelId === ctx.model.id) {
    // Same model: refresh its specifications without stopping the run or task graphs.
    ++ctx.modelLookupGeneration;
    ctx.pendingSpecs = null;
    ctx.refreshSpecs();
    write(
      `Already using ${ctx.model.id}. Context: ${ctx.contextWindowLabel()}. Refreshing gateway specifications.\n`,
    );
    return true;
  }
  ctx.changingRoot = true;
  try {
    await stopActiveWork(ctx, "Interrupted for model change.");
    if (ctx.closing) return true;
    ctx.session.closeInterruptedToolCalls();
    ++ctx.modelLookupGeneration;
    ctx.pendingSpecs = null;
    ctx.session.appendModelChange(nextModelId);
    ctx.model.id = nextModelId;
    ctx.runStatus.resetContext();
    ctx.model.contextWindowTokens = ctx.contextWindowTokens;
    ctx.model.maxInputTokens = ctx.maxInputTokens;
    ctx.model.maxOutputTokens = ctx.maxOutputTokens;
    ctx.model.supportsServerCompaction = ctx.launch.values[
      "no-server-compaction"
    ]
      ? false
      : undefined;
    ctx.session.appendContextSettings(
      ctx.model,
      ctx.hasManualLimits ? "manual" : "fallback",
    );
    const history = ctx.session.getItems();
    if (history.length > 0)
      ctx.session.appendContextCheckpoint(
        ctx.model,
        "client",
        history.length,
        portableModelProjection(history),
      );
    ctx.replaceAgent();
    // The new model sees shortened tool results, as after compaction: unchanged
    // files stay editable, but a full overwrite needs a fresh read.
    await ctx.agent.fileState.revalidateAfterCompaction(
      toolDefaults.read.maxFileBytes,
    );
    ctx.bridgeHost?.publishSessionSettings(ctx.model.id);
  } finally {
    ctx.changingRoot = false;
  }
  ctx.refreshSpecs();
  write(
    `Model: ${ctx.model.id}. Context: ${ctx.contextWindowLabel()}. Refreshing gateway specifications.\n`,
  );
  return true;
}

export async function handleRewindCommand(
  ctx: MainContext,
  trimmed: string,
  terminal: MainContext["interactive"],
  remote: BridgeSlashCommandResult | undefined,
  write: (text: string) => void,
): Promise<boolean> {
  if (!remote) ctx.draft = new ImageDraft();
  const argument = trimmed.slice("/rewind".length).trim();
  if (remote && !argument) throw new Error("Usage: /rewind <number|last>");
  const points = ctx.session.getRewindPoints().length;
  // Validate before stopping anything: a typo or a cancelled picker must not cost the running work.
  if (argument && argument !== "last" && !/^\d+$/.test(argument)) {
    write(`${RED}Usage: /rewind [number|last]${RESET}\n`);
    return true;
  }
  if (
    points === 0 ||
    (argument &&
      argument !== "last" &&
      (Number(argument) < 1 || Number(argument) > points))
  ) {
    write(
      `${RED}${points ? `Choose a user message from 1 to ${points}.` : "Nothing to rewind yet."}${RESET}\n`,
    );
    return true;
  }
  const graphsRunning = ctx.taskScheduler
    .list()
    .filter(
      (graph) =>
        graph.status === "running" ||
        graph.tasks.some((task) => task.status === "running"),
    ).length;
  const commandsRunning = ctx.commandJobs?.activeCount ?? 0;
  if (!argument && (ctx.activeRun || graphsRunning || commandsRunning)) {
    const work = [
      ctx.activeRun ? "the active run" : "",
      graphsRunning ? `${graphsRunning} running task graph(s)` : "",
      commandsRunning ? `${commandsRunning} managed command(s)` : "",
    ]
      .filter(Boolean)
      .join(" and ");
    write(
      `${YELLOW}Rewinding stops ${work}. Use /rewind <number|last> to stop and rewind directly, or stop them first and run /rewind to choose.${RESET}\n`,
    );
    return true;
  }
  ctx.changingRoot = true;
  try {
    await stopActiveWork(ctx, "Interrupted for rewind.");
    if (ctx.closing) return true;
    if (!argument) terminal?.suspend();
    const number = argument
      ? argument === "last"
        ? points
        : Number(argument)
      : await selectRewindPoint(
          ctx.session.getRewindHistory(),
          async (prompt) =>
            ctx.remoteTerminal()
              ? ctx.remoteTerminal()!.choose(prompt)
              : ((await ctx.askPlain(prompt)) ?? ""),
          (line) => write(`${line}\n`),
        );
    if (!remote && ctx.plain.rl && process.stdin.isTTY) {
      ctx.plain.rl.close();
      ctx.plain.rl = null;
    }
    if (ctx.closing) return true;
    if (number === null) return true;
    const previousSketchRevision = readSketchGraph(ctx.session).revision;
    const result = ctx.session.rewindToUserMessage(number);
    if (readSketchGraph(ctx.session).revision !== previousSketchRevision)
      await ctx.refreshSketchDiagram(ctx.session);
    ctx.scheduleDue = false;
    if (ctx.scheduleSessionId === ctx.session.header.id) {
      try {
        await ctx.scheduleClient?.request(ctx.session.header.id, {
          kind: "clear",
        });
      } catch (error) {
        ctx.scheduleSessionId = undefined;
        reportScheduleError(ctx, error);
      }
    }
    await ctx.closeBrowser();
    ctx.deferredExtensionState = null;
    ctx.interactive?.resetPromptHistory(ctx.session.getUserPrompts());
    ++ctx.modelLookupGeneration;
    ctx.pendingSpecs = null;
    ctx.restoreModel();
    ctx.runStatus.resetContext();
    ctx.model.reasoningEffort =
      ctx.session.getReasoningEffort() ?? providerDefaults.reasoningEffort;
    ctx.model.serviceTier = ctx.session.getServiceTier() ?? ctx.serviceTier;
    const recorded = extensionIdsFromHistory(ctx.session.getItems());
    const restored = ctx.withBrowserSelection(
      recorded ??
        ctx.session.initialExtensionIds ??
        ctx.extensionHost.defaultIds(),
    );
    for (const entry of ctx.extensionHost.list()) {
      try {
        await ctx.extensionHost.setEnabled(
          entry.id,
          restored.includes(entry.id),
        );
      } catch (error) {
        write(
          `${YELLOW}[warning] Extension '${entry.id}' is unavailable: ${(error as Error).message}${RESET}\n`,
        );
      }
    }
    if (
      ctx.session.getItems().length &&
      JSON.stringify(recorded) !==
        JSON.stringify(ctx.extensionHost.enabledIds())
    ) {
      const { instructions } = ctx.extensionHost.snapshot();
      ctx.session.appendItems(
        [
          {
            role: "developer",
            content: extensionStateItem(
              ctx.extensionHost.enabledIds(),
              instructions,
            ),
          },
        ],
        "internal",
      );
    }
    if (
      ctx.session.hasSwitchedModels() &&
      ctx.session.getItems().length > 0 &&
      !ctx.session.getContextCheckpoint(ctx.model)
    ) {
      ctx.session.closeInterruptedToolCalls();
      ctx.session.appendContextCheckpoint(
        ctx.model,
        "client",
        ctx.session.getItems().length,
        portableModelProjection(ctx.session.getItems()),
      );
    }
    ctx.replaceScheduler();
    await ctx.replaceCommandJobs();
    ctx.replaceAgent(true);
    ctx.refreshSpecs();
    ctx.liveOutput.clear();
    const history = ctx.conversationHistory();
    if (history.length > 0) {
      ctx.writeConversationHistory(history);
      ctx.liveOutput.write("\n");
    }
    write(
      `${DIM}Rewound session: removed ${result.removedItems} items and ${result.removedTurns} turns. Effort: ${ctx.model.reasoningEffort}. File edits are not undone.${RESET}\n`,
    );
    ctx.reportDroppedQueue(
      "they referred to the conversation before the rewind",
    );
  } catch (error) {
    write(`${RED}Rewind failed: ${(error as Error).message}${RESET}\n`);
  } finally {
    ctx.changingRoot = false;
  }
  return true;
}

/**
 * Handles `/new` in the interactive REPL. Returns `true` if the REPL loop should
 * break (because the session is closing).
 */
export async function handleNewSessionCommand(
  ctx: MainContext,
): Promise<boolean> {
  ctx.changingRoot = true;
  try {
    await stopActiveWork(ctx, "Interrupted for new session.");
    await ctx.closeBrowser();
    if (ctx.closing) return true;
    const priorSource =
      ctx.session.getContextSettings(ctx.model)?.source ?? "fallback";
    const previousSession = ctx.session;
    const nextSession = ctx.track(
      openOrCreateSession(
        ctx.connectedDirs,
        ctx.model.id,
        ctx.permission,
        undefined,
        ctx.launch.values["sessions-dir"],
      ),
    );
    try {
      if (ctx.dockerTransport) await ctx.dockerConnection?.resetHostMounts();
    } catch (error) {
      nextSession.close();
      if (ctx.closing) return true;
      ctx.recordPipedOutcome("error");
      ctx.liveOutput.write(
        `${RED}Could not start a new Docker session: ${terminalText((error as Error).message)}${RESET}\n`,
      );
      return false;
    }
    if (ctx.closing) return true;
    await ctx.requestPort?.(nextSession.header.id, {
      op: "scope",
      previous: previousSession.header.id,
    });
    if (ctx.closing) return true;
    ctx.session = nextSession;
    ctx.attachHost?.updateSessionId(ctx.session.header.id);
    ctx.planningMode = false;
    await bindScheduleScope(ctx);
    ctx.deferredExtensionState = null;
    const defaults = ctx.withBrowserSelection(ctx.extensionHost.defaultIds());
    for (const entry of ctx.extensionHost.list()) {
      try {
        await ctx.extensionHost.setEnabled(
          entry.id,
          defaults.includes(entry.id),
        );
      } catch (error) {
        ctx.liveOutput.write(
          `${YELLOW}[warning] Extension '${entry.id}' is unavailable: ${(error as Error).message}${RESET}\n`,
        );
      }
    }
    ctx.model.serviceTier = ctx.serviceTier;
    ctx.closeBroadcast();
    if (ctx.transport && ctx.launch.modelTransport === "websocket")
      ctx.dockerConnection?.closeModelSession(previousSession.header.id);
    previousSession.close();
    ctx.interactive?.resetPromptHistory([]);
    ctx.runStatus.resetContext();
    ctx.replaceScheduler();
    await ctx.replaceCommandJobs();
    ctx.session.appendContextSettings(ctx.model, priorSource);
    ctx.refreshSpecs();
    ctx.session.appendReasoningEffort(
      ctx.model.reasoningEffort ?? providerDefaults.reasoningEffort,
    );
    if (ctx.configuredWorktreeDir !== undefined) {
      try {
        ctx.applyWorktreeDir(ctx.session, ctx.configuredWorktreeDir);
      } catch (error) {
        ctx.liveOutput.write(
          `${YELLOW}[warning] Could not apply configured worktree directory: ${terminalText((error as Error).message)}${RESET}\n`,
        );
      }
    }
    ctx.replaceAgent(true);
    ctx.liveOutput.clear();
    if (ctx.launch.values.broadcast && !ctx.closing) {
      try {
        ctx.broadcast = await ctx.openBroadcast(ctx.session);
        if (ctx.closing) ctx.closeBroadcast();
      } catch (error) {
        ctx.liveOutput.write(
          `${YELLOW}Broadcast unavailable: ${terminalText((error as Error).message)}${RESET}\n`,
        );
      }
    }
    if (!ctx.closing && !ctx.sshSession && !ctx.virtualized) {
      void ctx
        .ensureWorktreeCoordinator(ctx.session)
        .then((coord) => coord?.refresh())
        .catch(() => {});
    }
    ctx.liveOutput.write(
      `${DIM}Started new session: ${ctx.session.filePath}${RESET}\n`,
    );
    ctx.reportDroppedQueue("they belonged to the previous session");
    ctx.draft = new ImageDraft();
    return false;
  } finally {
    ctx.changingRoot = false;
    if (ctx.dockerTransport || ctx.sshSandbox)
      ctx.dockerConnection?.finishNewSession();
    if (ctx.scheduleDue) continueIdleWork(ctx);
  }
}
