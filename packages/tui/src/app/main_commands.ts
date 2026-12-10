import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  comparePermissions,
  isPermissionMode,
  resolvePermissions,
  type PermissionMode,
} from "@axiom/core";
import {
  activeWorktree,
  extensionStateItem,
  readSketchGraph,
  taskPermission,
  worktreeTaskScope,
} from "@axiom/harness";
import {
  cliDefaults,
  providerDefaults,
  taskGraphDefaults,
  terminalColors,
} from "@axiom/settings";
import { graphDetailLines } from "../terminal/graph_display.ts";
import { ImageDraft } from "../terminal/image_input.ts";
import { isFastTier } from "../terminal/run_status.ts";
import { terminalLabel, terminalText } from "../terminal/tool_activity.ts";
import type { BridgeSlashCommandResult } from "../../../bridge/src/protocol.ts";
import { isReasoningEffort, reasoningEfforts } from "./args.ts";
import { publishBridgeGraphs } from "./main_agent_factory.ts";
import { continueIdleWork, reportScheduleError, startRun } from "./main_run.ts";
import {
  handleModelsCommand,
  handleRewindCommand,
} from "./main_session_ops.ts";
import { browserId, type MainContext } from "./main_types.ts";
import { formatWorktreeStatusLine } from "./main_worktree.ts";
import { handleBridgeCommand } from "./main_bridge_command.ts";
import { handleWorktreeCommand } from "./main_worktree_commands.ts";
import { parsePortCommand } from "./port_tools.ts";
import { handleScheduleCommand } from "./schedule_commands.ts";

const { DIM, YELLOW, RED, RESET } = terminalColors;
const permissionQueues = new WeakMap<MainContext, Promise<unknown>>();

export function writeSessionStatus(
  ctx: MainContext,
  write: (text: string) => void,
): void {
  const s = ctx.session.getStats();
  const checkpoint = ctx.session.getContextCheckpoint(ctx.model);
  const plan = ctx.session.getPlan();
  const completed =
    plan?.plan.filter((step) => step.status === "completed").length ?? 0;
  write(
    `Session: ${ctx.session.filePath}\nModel: ${ctx.model.id} | Effort: ${ctx.model.reasoningEffort} | Turns: ${s.turns} | Items: ${s.items} | Images: ${s.images} (${s.imageBytes} bytes) | Billed: ${s.billedTokens} tok | Cache hit: ${s.cacheHitRate}%\nRequested service tier: ${terminalLabel(ctx.model.serviceTier ?? cliDefaults.serviceTier)}\nContext: ${ctx.contextWindowLabel()} | Active items: ${ctx.session.getRequestProjection(ctx.model).length} | Checkpoint: ${checkpoint?.mode ?? "none"}\nPlan: ${plan?.plan.length ? `${completed}/${plan.plan.length}${plan.promptNumber < ctx.session.getUserPromptCount() ? " (previous)" : ""}` : "none"} | Graphs: ${ctx.taskScheduler.list().length} | Inflight tools: ${ctx.runStatus.activeCalls().length}\n`,
  );
  write(`Permission: ${ctx.permissionLabel()}\n`);
  const cwd = activeWorktree(ctx.session)
    ? (worktreeTaskScope(ctx.session) ?? "(worktree pending or unavailable)")
    : ctx.session.connectedDirs[0];
  if (cwd) write(`PWD: ${terminalText(cwd).replaceAll("\n", "\\n")}\n`);
  write(`${formatWorktreeStatusLine(ctx.session, true)}\n`);
  write(
    `${ctx.modelPerformance.statusLines(ctx.launch.modelTransport).join("\n")}\n`,
  );
}

/**
 * The only route that changes the permission: /permission from the TUI or WebUI.
 * The tool set is rebuilt at once; a running turn adopts it for its next model
 * request and for calls not yet started. Lowering also stops work already running
 * with more permission, so the new level holds for everything still active.
 */
async function applyPermission(
  ctx: MainContext,
  next: PermissionMode,
  bridgeRequestId?: string,
): Promise<string> {
  if (ctx.closing || ctx.changingRoot)
    throw new Error("Wait for the current session change to finish.");
  const previous = ctx.permission;
  if (next === previous) return `Permission: ${ctx.permissionLabel()}.`;
  if (ctx.dockerLaunchPermission === "read-only")
    throw new Error(
      `Docker mounted the workspace read-only. Resume with --permission ${next} to use writable mounts.`,
    );
  let releaseBypass: (() => void) | undefined;
  if (
    ctx.dockerLaunchPermission === "read-write" &&
    next === "bypass-permissions"
  ) {
    releaseBypass =
      await ctx.dockerConnection!.checkBypassCommand(bridgeRequestId);
  }
  try {
    if (ctx.closing || ctx.changingRoot)
      throw new Error("Wait for the current session change to finish.");
    ctx.session.setPermission(next);
    ctx.permission = next;
    ({ autoApprove: ctx.autoApprove, bypassSandbox: ctx.bypassSandbox } =
      resolvePermissions(next));
    ctx.rebuildTools();
    ctx.dockerConnection?.setPermission(next);
    releaseBypass = undefined;
  } finally {
    releaseBypass?.();
  }
  ctx.bridgeHost?.publishSessionSettings();
  const stopped: string[] = [];
  const lowered = comparePermissions(next, previous) < 0;
  if (lowered) {
    // Calls already in flight started with the previous tools.
    if (
      ctx.activeRun &&
      ctx.runStatus.activeCalls().length > 0 &&
      ctx.interruptRun("permission change")
    )
      stopped.push("the current run");
    for (const graph of ctx.taskScheduler.list()) {
      if (
        graph.status === "running" &&
        graph.tasks.some(
          (task) =>
            task.status === "running" &&
            comparePermissions(
              taskPermission(previous, task),
              taskPermission(next, task),
            ) > 0,
        )
      ) {
        ctx.taskScheduler.cancel(graph.id);
        stopped.push(`task graph ${graph.id}`);
      }
    }
    const jobs = (await ctx.commandJobs?.stopExceeding(next)) ?? 0;
    if (jobs)
      stopped.push(`${jobs} background command${jobs === 1 ? "" : "s"}`);
  }
  const restarted = await ctx.refreshBrowser();
  // The new browser instance brings new tools.
  if (restarted) ctx.rebuildTools();
  return [
    `Permission: ${ctx.permissionLabel()}. Applies from the next model request.`,
    stopped.length
      ? `Stopped ${stopped.join(", ")}, which ran with more permission.`
      : "",
    restarted?.note ?? "",
  ]
    .filter(Boolean)
    .join(" ");
}

function changePermission(
  ctx: MainContext,
  next: PermissionMode,
  bridgeRequestId?: string,
): Promise<string> {
  const prev = permissionQueues.get(ctx) ?? Promise.resolve();
  const result = prev.then(() => applyPermission(ctx, next, bridgeRequestId));
  permissionQueues.set(
    ctx,
    result.catch(() => {}),
  );
  return result;
}

export async function handleSessionCommand(
  ctx: MainContext,
  trimmed: string,
  remote?: BridgeSlashCommandResult,
  bridgeRequestId?: string,
): Promise<boolean> {
  const { minSlots, maxSlots } = taskGraphDefaults;
  const terminal = remote ? null : ctx.interactive;
  const write = remote
    ? (text: string) => {
        remote.output += stripTerminalSequences(text);
      }
    : (text: string) => ctx.liveOutput.write(text);

  if (/^\/permission(?:\s|$)/.test(trimmed)) {
    if (!remote) ctx.draft = new ImageDraft();
    let next = trimmed.slice("/permission".length).trim();
    if (!next) {
      if (!terminal || ctx.availablePermissions.length === 1) {
        if (remote) remote.permissions = [...ctx.availablePermissions];
        write(
          ctx.availablePermissions.length === 1
            ? "Permission: read-only. Docker mounted the workspace read-only.\n"
            : `Permission: ${ctx.permissionLabel()}. Available: ${ctx.availablePermissions.join(", ")}.\n`,
        );
        return true;
      }
      const selection = await terminal.selectOption(
        "permission",
        ctx.availablePermissions,
        ctx.permission,
      );
      if (ctx.closing || selection === null) return true;
      next = selection;
    }
    try {
      if (!isPermissionMode(next))
        throw new Error(
          `Unknown permission '${terminalText(next)}'. Available: ${ctx.availablePermissions.join(", ")}.`,
        );
      write(`${await changePermission(ctx, next, bridgeRequestId)}\n`);
    } catch (error) {
      const message = `Permission unchanged: ${(error as Error).message}`;
      if (remote) throw new Error(message, { cause: error });
      write(`${RED}${message}${RESET}\n`);
    }
    return true;
  }

  if (/^\/extension(?:\s|$)/.test(trimmed)) {
    if (!remote) ctx.draft = new ImageDraft();
    const [, action = "list", id, extra] = trimmed.split(/\s+/);
    if (action === "list") {
      for (const entry of ctx.extensionHost.list()) {
        write(
          `${entry.id}: ${entry.enabled ? "on" : "off"} — ${entry.description}\n`,
        );
      }
      return true;
    }
    if ((action !== "on" && action !== "off") || !id || extra) {
      if (remote) return false;
      write("Usage: /extension [list | on <id> | off <id>]\n");
      return true;
    }
    if (remote && id !== ctx.imageGeneration.id)
      throw new Error(
        `Bridge can only change the ${ctx.imageGeneration.id} extension.`,
      );
    if (ctx.activeRun || ctx.scheduleDispatch) {
      const message =
        "Wait for the current run to finish before changing extensions.";
      if (remote) throw new Error(message);
      write(`${YELLOW}${message}${RESET}\n`);
      return true;
    }
    const previous = ctx.extensionHost.enabledIds();
    ctx.changingRoot = true;
    try {
      await ctx.extensionHost.setEnabled(id, action === "on");
      const enabled = ctx.extensionHost.enabledIds();
      if (JSON.stringify(previous) !== JSON.stringify(enabled)) {
        const { instructions } = ctx.extensionHost.snapshot();
        if (ctx.session.getItems().length) {
          ctx.session.closeInterruptedToolCalls();
          ctx.session.appendItems(
            [
              {
                role: "developer",
                content: extensionStateItem(enabled, instructions),
              },
            ],
            "internal",
          );
          ctx.deferredExtensionState = null;
        } else if (ctx.bridgeHeadless) {
          ctx.session.saveInitialExtensionIds(enabled);
        }
        ctx.replaceAgent();
        if (previous.includes(browserId) && !ctx.browserEnabled())
          await ctx.closeBrowser();
      }
      write(`${id}: ${action}. Applies to the next run.\n`);
    } catch (error) {
      for (const entry of ctx.extensionHost.list())
        await ctx.extensionHost.setEnabled(
          entry.id,
          previous.includes(entry.id),
        );
      const message = `Extension change failed: ${(error as Error).message}`;
      if (remote) throw new Error(message, { cause: error });
      write(`${RED}${message}${RESET}\n`);
    } finally {
      ctx.changingRoot = false;
      continueIdleWork(ctx);
    }
    return true;
  }

  if (/^\/schedule(?:\s|$)/.test(trimmed)) {
    if (remote)
      throw new Error("Manage schedules from the interactive terminal.");
    try {
      const client = ctx.scheduleClient;
      const owner = ctx.session;
      if (!client || ctx.scheduleSessionId !== owner.header.id)
        throw new Error(
          "Scheduling requires an interactive terminal with private schedule storage.",
        );
      const output = await handleScheduleCommand(trimmed, async (operation) => {
        const reply = await client.request(owner.header.id, operation);
        if (operation.kind === "add") owner.retainOnClose();
        return reply;
      });
      write(`${terminalText(output)}\n`);
    } catch (error) {
      reportScheduleError(ctx, error);
    }
    return true;
  }

  if (/^\/(?:forward|unforward)(?:\s|$)/.test(trimmed)) {
    if (!remote) ctx.draft = new ImageDraft();
    try {
      if (!ctx.requestPort)
        throw new Error(
          "Start the Docker session with --allow-port-forward to use port forwarding.",
        );
      const response = await ctx.requestPort(
        ctx.session.header.id,
        parsePortCommand(trimmed),
      );
      write(`${JSON.stringify(response, null, 2)}\n`);
    } catch (error) {
      if (remote) throw error;
      write(`${RED}${terminalText((error as Error).message)}${RESET}\n`);
    }
    return true;
  }

  if (/^\/worktree(?:\s|$)/.test(trimmed)) {
    const argument = trimmed.slice("/worktree".length).trim();
    return handleWorktreeCommand(ctx, argument, terminal, remote, write);
  }

  if (/^\/bridge(?:\s|$)/.test(trimmed)) {
    const argument = trimmed.slice("/bridge".length).trim();
    return handleBridgeCommand(ctx, argument, remote, write);
  }

  if (trimmed === "/retry") {
    if (ctx.activeRun || ctx.scheduleDispatch)
      write(
        `${YELLOW}Wait for the current run to finish before retrying.${RESET}\n`,
      );
    else if (!ctx.session.getRecoverableTurn(ctx.model))
      write("No interrupted model turn to retry.\n");
    else startRun(ctx, null, { retry: true });
    return true;
  }

  if (trimmed === "/status") {
    writeSessionStatus(ctx, write);
    return true;
  }

  if ((terminal || remote) && /^\/sketch(?:\s|$)/.test(trimmed)) {
    const argument = trimmed.slice("/sketch".length).trim();
    if (argument === "graph") {
      terminal?.openSketchGraph();
      if (remote) {
        const graph = readSketchGraph(ctx.session);
        remote.sketch = { active: ctx.planningMode, graph };
        write(
          graph.revision
            ? `Sketch decision graph · revision ${graph.revision}\n`
            : "No Sketch graph yet.\n",
        );
      }
      return true;
    }
    if (argument && argument !== "off") {
      if (remote) throw new Error("Usage: /sketch [off|graph]");
      write("Usage: /sketch | /sketch off | /sketch graph\n");
      return true;
    }
    const enable = argument !== "off";
    if (
      enable !== ctx.planningMode &&
      (ctx.activeRun || ctx.scheduleDispatch)
    ) {
      if (remote)
        throw new Error(
          "Wait for the current run to finish before changing Sketch mode.",
        );
      write(
        `${YELLOW}Wait for the current run to finish before changing Sketch mode.${RESET}\n`,
      );
      return true;
    }
    if (!remote) ctx.draft = new ImageDraft();
    ctx.planningMode = enable;
    if (ctx.bridgeHost) {
      const sketch = {
        active: ctx.planningMode,
        graph: readSketchGraph(ctx.session),
      };
      if (remote) remote.sketch = sketch;
      ctx.bridgeHost.publishSketch(sketch);
    }
    write(
      enable
        ? "Sketch mode on. Describe the ideal outcome and what matters most. We'll work through choices and trade-offs one at a time. Use /sketch off to exit.\n"
        : "Sketch mode off.\n",
    );
    ctx.liveOutput.requestRender();
    return true;
  }

  if (trimmed === "/tasks" || trimmed === "/plan") {
    if (!remote) ctx.draft = new ImageDraft();
    const plan = ctx.session.getPlan();
    const safe = (value: string) =>
      stripTerminalSequences(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
    if (!plan || plan.plan.length === 0) write("No session plan.\n");
    else {
      const completed = plan.plan.filter(
        (step) => step.status === "completed",
      ).length;
      write(
        `Plan: ${completed}/${plan.plan.length}${plan.promptNumber < ctx.session.getUserPromptCount() ? " (previous)" : ""}\n`,
      );
      for (const [index, step] of plan.plan.entries()) {
        const mark =
          step.status === "completed"
            ? "✓"
            : step.status === "in_progress"
              ? "●"
              : "○";
        write(`  ${mark} ${index + 1}. ${safe(step.step)}\n`);
      }
    }
    const worktreeStatus = formatWorktreeStatusLine(
      ctx.session,
      false,
      ctx.worktreeCoordinator?.getCachedSummary(),
    );
    if (worktreeStatus) write(`${worktreeStatus}\n`);
    for (const line of ctx.graphLines(120)) write(`${line}\n`);
    const calls = ctx.runStatus.activeCalls();
    if (calls.length) {
      write(`Inflight (${calls.length}):\n`);
      for (const call of calls)
        write(`  - ${safe(call.name)} · ${call.elapsedSeconds}s\n`);
    }
    return true;
  }

  if (/^\/graphs?\s+resume\s+/.test(trimmed)) {
    if (!remote) ctx.draft = new ImageDraft();
    try {
      const flow = activeWorktree(ctx.session);
      if (flow && flow.state !== "work")
        throw new Error(
          "Choose a workspace or finish the pending worktree decision before resuming tasks.",
        );
      ctx.taskCheckout(ctx.session);
      const graph = ctx.taskScheduler.resume(
        trimmed.replace(/^\/graphs?\s+resume\s+/, ""),
      );
      write(`Resumed graph ${graph.id}.\n`);
    } catch (error) {
      write(
        `${RED}${error instanceof Error ? error.message : String(error)}${RESET}\n`,
      );
    }
    return true;
  }

  if (/^\/graphs?\s/.test(trimmed)) {
    if (!remote) ctx.draft = new ImageDraft();
    const [, action, count, extra] = trimmed.split(/\s+/);
    try {
      if (action === "set-concurrency" && count && extra === undefined) {
        ctx.taskScheduler.setSlotLimit(
          /^\d+$/.test(count) ? Number(count) : NaN,
        );
        publishBridgeGraphs(ctx);
      } else if (action !== "get-concurrency" || count !== undefined) {
        throw new Error(
          `Usage: /graph get-concurrency | /graph set-concurrency <${minSlots}-${maxSlots}> | /graphs resume <id>`,
        );
      }
      write(`Graph concurrency: ${ctx.taskScheduler.slotLimit}\n`);
    } catch (error) {
      write(`${RED}${(error as Error).message}${RESET}\n`);
    }
    return true;
  }

  if (trimmed === "/graph" || trimmed === "/graphs") {
    if (!remote) ctx.draft = new ImageDraft();
    if (terminal) {
      terminal.openGraphs();
      return true;
    }
    const graphs = ctx.taskScheduler
      .list()
      .sort(
        (a, b) =>
          Number(b.status === "running") - Number(a.status === "running"),
      );
    if (!graphs.length) write("No task graphs.\n");
    for (const graph of graphs) {
      for (const line of graphDetailLines(graph, process.stdout.columns || 100))
        write(`${line}\n`);
      write("\n");
    }
    return true;
  }

  if (/^\/models(?:\s|$)/.test(trimmed)) {
    return handleModelsCommand(ctx, trimmed, terminal, remote, write);
  }

  if (/^\/effort(?:\s|$)/.test(trimmed)) {
    if (!remote) ctx.draft = new ImageDraft();
    let nextEffort = trimmed.slice("/effort".length).trim();
    if (!nextEffort) {
      const currentEffort =
        ctx.model.reasoningEffort ?? providerDefaults.reasoningEffort;
      if (!terminal) {
        write(
          `Reasoning effort: ${currentEffort}. Available: ${reasoningEfforts.join(", ")}.\n`,
        );
        return true;
      }
      const selection = await terminal.selectOption(
        "effort",
        reasoningEfforts,
        currentEffort,
      );
      if (ctx.closing) return true;
      if (selection === null) return true;
      nextEffort = selection;
    }
    if (!isReasoningEffort(nextEffort)) {
      write(
        `${RED}Invalid effort '${nextEffort}'. Available: ${reasoningEfforts.join(", ")}.${RESET}\n`,
      );
    } else {
      if (
        ctx.model.reasoningEffort !== nextEffort ||
        ctx.session.getReasoningEffort() !== nextEffort
      ) {
        ctx.session.appendReasoningEffort(nextEffort);
        ctx.model.reasoningEffort = nextEffort;
        ctx.bridgeHost?.publishSessionSettings();
      }
      write(
        `Reasoning effort: ${nextEffort}. Applies to the next model request.\n`,
      );
    }
    return true;
  }

  if (/^\/fast(?:\s|$)/.test(trimmed)) {
    if (!remote) ctx.draft = new ImageDraft();
    const action = trimmed.slice("/fast".length).trim();
    const fastEnabled = isFastTier(ctx.model.serviceTier);
    if (action === "status") {
      const effectiveTier = ctx.session.getLastResponseServiceTier();
      const effective = effectiveTier
        ? ` Last effective tier: ${terminalLabel(effectiveTier)}.`
        : "";
      write(
        `Fast mode: ${fastEnabled ? "on" : "off"} (requested tier: ${terminalLabel(ctx.model.serviceTier ?? cliDefaults.serviceTier)}).${effective}\n`,
      );
    } else if (
      action === "" ||
      action === "on" ||
      action === "off" ||
      action === "ultra"
    ) {
      const tier =
        action === "ultra"
          ? "ultrafast"
          : action === "on" || (action === "" && !fastEnabled)
            ? "fast"
            : "default";
      try {
        if (
          ctx.model.serviceTier !== tier ||
          ctx.session.getServiceTier() !== tier
        ) {
          ctx.session.appendServiceTier(tier);
          ctx.model.serviceTier = tier;
          ctx.bridgeHost?.publishSessionSettings(ctx.model.id, tier);
        }
        write(
          `Fast mode: ${isFastTier(tier) ? "on" : "off"} (requested tier: ${tier}). Applies to the next model request.\n`,
        );
      } catch (error) {
        if (remote) throw error;
        write(
          `${RED}Could not change Fast mode: ${terminalText((error as Error).message)}${RESET}\n`,
        );
      }
    } else {
      const usage = "Usage: /fast [on|off|ultra|status]";
      if (remote) throw new Error(usage);
      write(`${RED}${usage}${RESET}\n`);
    }
    return true;
  }

  if (/^\/rename(?:\s|$)/.test(trimmed)) {
    if (!remote) ctx.draft = new ImageDraft();
    const title = trimmed.slice("/rename".length).trim();
    if (!title) write("Usage: /rename <title>\n");
    else {
      try {
        if (ctx.session.rename(title)) {
          ctx.liveOutput.requestRender();
          ctx.bridgeHost?.publishSessionSettings();
        }
        write(`Session renamed to ${ctx.session.title}.\n`);
      } catch (error) {
        write(
          `${RED}Rename failed: ${terminalText((error as Error).message)}${RESET}\n`,
        );
      }
    }
    return true;
  }

  if (trimmed === "/rewind" || trimmed.startsWith("/rewind ")) {
    return handleRewindCommand(ctx, trimmed, terminal, remote, write);
  }

  return false;
}

export async function runSessionCommand(
  ctx: MainContext,
  trimmed: string,
  remote?: BridgeSlashCommandResult,
  bridgeRequestId?: string,
): Promise<boolean> {
  if (remote && trimmed === "/worktree status")
    return handleSessionCommand(ctx, trimmed, remote);
  if (
    remote &&
    trimmed === "/worktree resume" &&
    ctx.changingRoot &&
    activeWorktree(ctx.session)
  ) {
    // Reconnecting to a saved session can already have reopened this question.
    return true;
  }
  if (ctx.sessionCommandRunning || ctx.changingRoot || ctx.closing) {
    const message = "Wait for the current session command to finish.";
    if (remote) throw new Error(message);
    ctx.liveOutput.write(`${YELLOW}${message}${RESET}\n`);
    return true;
  }
  ctx.sessionCommandRunning = true;
  let handled = false;
  try {
    handled = await handleSessionCommand(ctx, trimmed, remote, bridgeRequestId);
    return handled;
  } finally {
    ctx.sessionCommandRunning = false;
    if (handled && ctx.scheduleDue) continueIdleWork(ctx);
  }
}
