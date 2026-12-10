import {
  isWritablePermission,
  type ModelConfig,
  type ResponseStreamTransport,
  type ServerToolDefinition,
} from "@axiom/core";
import {
  Agent,
  TaskGraphScheduler,
  activeWorktree,
  buildSystemPrompt,
  checkWorktreeOverlap,
  createTaskRunner,
  createTaskVerifier,
  doomLoopReminder,
  extensionStateItem,
  worktreeTaskScope,
  type ExtensionHost,
  type SessionStore,
  type TaskGraphSnapshot,
  type createSembleExtension,
} from "@axiom/harness";
import {
  createCommandJobTools,
  createConfirmGraphRepairTool,
  createConnectDirectoryTool,
  createGetPlanTool,
  createGitChangeTool,
  createPlanContinuityGate,
  createRequestUserInputTool,
  createTaskGraphTools,
  createUniversalTools,
  createUpdatePlanTool,
  type CommandJobs,
  type WebAccess,
} from "@axiom/harness/tools";
import { terminalColors, terminalDefaults } from "@axiom/settings";
import type { DockerGuestTerminal } from "../docker/docker_terminal.ts";
import { attachConsoleSubscriber } from "../terminal/console_subscriber.ts";
import {
  formatGraphNotice,
  graphChangeLines,
  graphFooterLines,
} from "../terminal/graph_display.ts";
import { formatModelRetry } from "../terminal/run_status.ts";
import { terminalLabel } from "../terminal/tool_activity.ts";
import { checkScheduleDirectory } from "./main_launch.ts";
import { startGraphNoticeRun } from "./main_run.ts";
import type { LaunchConfig, MainContext, SshSandbox } from "./main_types.ts";
import { createPlanningConfiguration } from "./planning.ts";
import { createPortTools } from "./port_tools.ts";

const { DIM, YELLOW, RESET } = terminalColors;

export interface AgentFactoryDeps {
  getCtx: () => MainContext;
  sshSandbox: SshSandbox | undefined;
  virtualized: boolean;
  sshContainer: boolean;
  sshSession: boolean;
  dockerConnection: DockerGuestTerminal | null;
  dockerTerminal: DockerGuestTerminal | null;
  requestPort: DockerGuestTerminal["requestPort"] | undefined;
  subagentSlots: number;
  model: ModelConfig;
  serverTools: ServerToolDefinition[];
  responseTransportForSession:
    ((sessionId: string) => ResponseStreamTransport) | undefined;
  createChildResponseTransport:
    | ((
        sessionId: string,
        childModel: ModelConfig,
      ) => { request: ResponseStreamTransport; close: () => void })
    | undefined;
  runtimeInstructions: string | undefined;
  canAskUser: boolean;
  oneShotCount: number;
  virtualizedAccess:
    | ReturnType<typeof import("@axiom/core").resolvePermissions>["fileAccess"]
    | undefined;
  webAccess: WebAccess;
  extensionHost: ExtensionHost;
  semble: ReturnType<typeof createSembleExtension>;
  browserEnabled: () => boolean;
  availableSkills: () => LaunchConfig["skills"];
}

export function createAgentFactories(deps: AgentFactoryDeps) {
  const {
    getCtx,
    sshSandbox,
    virtualized,
    sshContainer,
    sshSession,
    dockerConnection,
    dockerTerminal,
    requestPort,
    subagentSlots,
    model,
    serverTools,
    responseTransportForSession,
    createChildResponseTransport,
    runtimeInstructions,
    canAskUser,
    oneShotCount,
    virtualizedAccess,
    webAccess,
    extensionHost,
    semble,
    browserEnabled,
    availableSkills,
  } = deps;

  const commandBoundary = () =>
    isWritablePermission(getCtx().permission) ? undefined : virtualizedAccess;

  const createBaseTools = (commandJobs?: CommandJobs) => {
    const ctx = getCtx();
    return createUniversalTools({
      permission: ctx.permission,
      webAccess,
      imagesEnabled: model.supportsImages !== false,
      virtualized,
      virtualizedBoundary: commandBoundary(),
      sandboxOnly: !!sshSandbox && !ctx.bypassSandbox,
      commandJobs,
      commandOutputCache: ctx.commandOutputCache,
    });
  };

  const taskCheckout = (current: SessionStore) => {
    const checkout = worktreeTaskScope(current);
    if (!checkout && activeWorktree(current))
      throw new Error(
        "The managed worktree is unavailable. Restore it before running graph work.",
      );
    return checkout;
  };

  const makeScheduler = (current: SessionStore, slots = subagentSlots) =>
    new TaskGraphScheduler(
      current,
      {
        get connectedDirs() {
          const checkout = taskCheckout(current);
          return checkout ? [checkout] : current.connectedDirs;
        },
        tempDir: current.header.tempDir,
      },
      slots,
      (graph, task, signal, report, mailbox, reportBlocker) => {
        const ctx = getCtx();
        const searchEnabled = extensionHost.enabledIds().includes(semble.id);
        return createTaskRunner({
          parent: current,
          flowWorkspaceRoot: taskCheckout(current),
          model: () => ({ ...model }),
          createResponseTransport: createChildResponseTransport,
          serverTools,
          tools: {
            webAccess,
            imagesEnabled: model.supportsImages !== false,
            virtualized,
            virtualizedBoundary: commandBoundary(),
            sandboxOnly: !!sshSandbox && !ctx.bypassSandbox,
          },
          runtimeInstructions,
          readOnlyTools: searchEnabled ? semble.tools() : undefined,
          controlTools: requestPort
            ? createPortTools((request, sig) =>
                requestPort(current.header.id, request, sig),
              )
            : undefined,
          readOnlyToolInstructions: searchEnabled
            ? semble.instructions
            : undefined,
          createBrowser: (child, childModel) =>
            browserEnabled()
              ? ctx.browser?.forSession({
                  getSessionId: () => child.header.id,
                  imagesEnabled: () => childModel.supportsImages !== false,
                  actionsAllowed: () =>
                    isWritablePermission(child.header.permission),
                })
              : undefined,
          skills: availableSkills(),
        })(graph, task, signal, report, mailbox, reportBlocker);
      },
    );

  const makeRegistry = (current: SessionStore) => {
    const ctx = getCtx();
    const { registry, instructions } = extensionHost.snapshot(ctx.rootTools);
    if (ctx.commandJobs)
      for (const tool of createCommandJobTools(ctx.commandJobs))
        registry.register(tool);
    registry.register(createUpdatePlanTool(current));
    registry.register(createGetPlanTool(current));
    if (requestPort)
      for (const tool of createPortTools((request, signal) =>
        requestPort(current.header.id, request, signal),
      ))
        registry.register(tool);
    if ((canAskUser || ctx.autoApprove) && !sshContainer)
      registry.register(
        createConnectDirectoryTool(current, (directory) => {
          sshSandbox?.validateDirectory(directory);
          if (!dockerTerminal && ctx.scheduleSessionId === current.header.id)
            checkScheduleDirectory(directory);
          checkWorktreeOverlap(current, directory);
        }),
      );
    if (canAskUser) registry.register(createRequestUserInputTool());
    if (isWritablePermission(ctx.permission)) {
      for (const tool of createTaskGraphTools(
        ctx.taskScheduler,
        createTaskVerifier({
          parent: current,
          virtualized,
          virtualizedBoundary: commandBoundary(),
          getFlowWorkspaceRoot: () => taskCheckout(current),
        }),
      ))
        registry.register(tool);
      const confirmRepair = createConfirmGraphRepairTool(
        ctx.taskScheduler,
        registry,
      );
      if (confirmRepair) registry.register(confirmRepair);
    }
    const gitHost = ctx.autoApprove ? dockerConnection : dockerTerminal;
    if (gitHost && !sshSession && isWritablePermission(ctx.permission)) {
      registry.register(
        createGitChangeTool(
          (change, signal) => gitHost.requestGitChange(change, signal),
          ctx.permission,
        ),
      );
    }
    return { registry, instructions };
  };

  const makeAgent = (current: SessionStore) => {
    const ctx = getCtx();
    const { registry, instructions } = makeRegistry(current);
    const toolNames = registry.getDefinitions().map((tool) => tool.name);
    return new Agent(
      {
        model,
        responseTransport: responseTransportForSession?.(current.header.id),
        serverTools,
        planning: createPlanningConfiguration(current, canAskUser),
        skills: availableSkills(),
        instructions: ctx.customInstructions,
        runtimeInstructions:
          isWritablePermission(ctx.permission) && registry.has("exec_command")
            ? runtimeInstructions
            : undefined,
        systemPrompt: buildSystemPrompt({
          connectedDirs: current.connectedDirs,
          tempDir: current.header.tempDir,
          permission: ctx.permission,
          toolNames,
          includeConnectedDirectoryList: false,
          childShellAccess: registry.has("exec_command")
            ? virtualized || ctx.bypassSandbox
              ? "direct"
              : "read-only"
            : undefined,
          extraInstructions: extensionStateItem(
            extensionHost.enabledIds(),
            instructions,
          ),
        }),
        connectedDirs: current.connectedDirs,
        getConnectedDirs: () => {
          const checkout = worktreeTaskScope(current);
          return checkout
            ? [checkout]
            : activeWorktree(current)
              ? []
              : current.connectedDirs;
        },
        tempDir: current.header.tempDir,
        doomLoopReminder,
        verificationGate: createPlanContinuityGate(current),
      },
      registry,
    );
  };

  const subscribeConsole = () => {
    const ctx = getCtx();
    return attachConsoleSubscriber(
      ctx.agent,
      (text) => ctx.liveOutput.write(text),
      oneShotCount === 0,
      (text) => ctx.liveOutput.writeMarkdown(text),
      () => ctx.liveOutput.beginConversationEntry(),
      canAskUser
        ? (text, kind) => ctx.liveOutput.updateResponsePreview(text, kind)
        : undefined,
      () => ctx.session.connectedDirs,
      ctx.permission,
    );
  };

  const subscribeStatus = () => {
    const ctx = getCtx();
    return ctx.agent.subscribe((event) => {
      if (
        event.type === "tool_image_preview" &&
        (!ctx.interactive || ctx.runState.activeAbort?.signal.aborted)
      )
        return;
      if (!canAskUser && event.type === "model_retry")
        process.stderr.write(`${formatModelRetry(event)}\n`);
      ctx.runStatus.observe(event);
      ctx.liveOutput.requestRender();
    });
  };

  const subscribeCommands = () => {
    const ctx = getCtx();
    const unsubscribe = ctx.commandJobs?.subscribe(() => {
      ctx.liveOutput.requestRender();
      if (ctx.commandJobs?.nextNotice())
        queueMicrotask(() => startGraphNoticeRun(ctx));
    });
    const unsubscribeActivity = ctx.commandJobs?.subscribeActivity(() =>
      ctx.liveOutput.requestRender(),
    );
    return () => {
      unsubscribe?.();
      unsubscribeActivity?.();
    };
  };

  return {
    createBaseTools,
    taskCheckout,
    makeScheduler,
    makeRegistry,
    makeAgent,
    subscribeConsole,
    subscribeStatus,
    subscribeCommands,
  };
}

/** Trailing delay that batches child activity into one Bridge graph update. */
export const bridgeGraphLiveDelayMs = 700;

/** Publish the tracked graphs with the scheduler's slots and live task info. */
export function publishBridgeGraphs(
  ctx: Pick<MainContext, "bridgeHost" | "graphSnapshots" | "taskScheduler">,
): void {
  const scheduler = ctx.taskScheduler;
  ctx.bridgeHost?.setGraphs([...ctx.graphSnapshots.values()], {
    slots: scheduler.slotLimit,
    task: (graphId, taskId) => scheduler.getLiveInfo(graphId, taskId),
  });
}

export function createGraphTracker(
  getCtx: () => MainContext,
  graphNotify: boolean,
  makeScheduler: (current: SessionStore, slots?: number) => TaskGraphScheduler,
) {
  const graphSnapshots = new Map<string, TaskGraphSnapshot>();
  let liveScheduler: TaskGraphScheduler | undefined;
  let unsubscribeLive: (() => void) | undefined;
  let liveTimer: NodeJS.Timeout | undefined;

  const cancelLivePush = () => {
    clearTimeout(liveTimer);
    liveTimer = undefined;
  };
  const pushBridgeGraphs = () => {
    cancelLivePush();
    const ctx = getCtx();
    publishBridgeGraphs({
      bridgeHost: ctx.bridgeHost,
      graphSnapshots,
      taskScheduler: ctx.taskScheduler,
    });
  };
  const onLiveChange = () => {
    if (liveTimer || !getCtx().bridgeHost) return;
    liveTimer = setTimeout(pushBridgeGraphs, bridgeGraphLiveDelayMs);
    liveTimer.unref?.();
  };
  const stopLive = () => {
    unsubscribeLive?.();
    unsubscribeLive = undefined;
    liveScheduler = undefined;
    cancelLivePush();
  };
  // Graph changes come from the current scheduler; follow it for live activity.
  const watchLive = (scheduler: TaskGraphScheduler) => {
    if (liveScheduler === scheduler) return;
    stopLive();
    liveScheduler = scheduler;
    unsubscribeLive = scheduler.onLiveChange(onLiveChange);
  };
  const pendingGraphChanges = new Map<
    string,
    { before?: TaskGraphSnapshot; after: TaskGraphSnapshot }
  >();
  let graphChangeScheduled = false;
  let graphGeneration = 0;
  let recentGraphChange = "";
  let recentGraphChangeUntil = 0;
  const pendingGraphNotices = new Map<string, string>();
  const reportedBlockers = new Set<string>();

  const onGraphChange = (graph: TaskGraphSnapshot) => {
    const ctx = getCtx();
    watchLive(ctx.taskScheduler);
    const previous = graphSnapshots.get(graph.id);
    if (previous?.status === "failed" && graph.status === "running")
      pendingGraphNotices.delete(graph.id);
    graphSnapshots.set(graph.id, graph);
    const pending = pendingGraphChanges.get(graph.id);
    if (pending) pending.after = graph;
    else pendingGraphChanges.set(graph.id, { before: previous, after: graph });
    if (graphChangeScheduled) return;
    graphChangeScheduled = true;
    const generation = graphGeneration;
    queueMicrotask(() => {
      if (generation !== graphGeneration) return;
      graphChangeScheduled = false;
      const lines = [...pendingGraphChanges.values()].flatMap(
        ({ before, after }) => graphChangeLines(before, after),
      );
      pendingGraphChanges.clear();
      if (lines.length) {
        recentGraphChange = lines.join(" · ");
        recentGraphChangeUntil =
          Date.now() + terminalDefaults.graphChangeLifetimeMs;
      }
      pushBridgeGraphs();
      ctx.liveOutput.requestRender();
      if (
        ctx.taskScheduler
          .pendingBlockers()
          .some(({ blockerId }) => !reportedBlockers.has(blockerId))
      )
        startGraphNoticeRun(ctx);
    });
  };

  const onGraphSettled = (graph: TaskGraphSnapshot) => {
    const ctx = getCtx();
    if (!graphNotify || ctx.taskScheduler.isObserved(graph.id)) return;
    if (graph.status !== "completed" && graph.status !== "failed") return;
    pendingGraphNotices.set(graph.id, formatGraphNotice(graph));
    if (ctx.oneShotRunning || ctx.closing || ctx.saving) return;
    if (ctx.activeRun) {
      ctx.liveOutput.write(
        `${DIM}[graph ${graph.id} finished; will report after this turn]${RESET}\n`,
      );
      return;
    }
    if (!ctx.autoContinue) {
      ctx.liveOutput.write(
        `${YELLOW}[graph ${graph.id} finished; queued for the next run]${RESET}\n`,
      );
      return;
    }
    startGraphNoticeRun(ctx);
  };

  const graphNotices = () => {
    const ctx = getCtx();
    for (const id of pendingGraphNotices.keys()) {
      if (ctx.taskScheduler.isObserved(id)) pendingGraphNotices.delete(id);
    }
    return {
      finished: [...pendingGraphNotices.entries()],
      blockers: ctx.taskScheduler
        .pendingBlockers()
        .filter(({ blockerId }) => !reportedBlockers.has(blockerId)),
    };
  };

  const appendGraphNotices = ({
    finished,
    blockers,
  }: ReturnType<typeof graphNotices>) => {
    const ctx = getCtx();
    const notices = finished.map(([, text]) => text);
    if (blockers.length)
      notices.push(
        `The following tasks need a reply to continue. Use message_task with graphId, taskId, blockerId and message. Ask the user if their decision is needed.\n${JSON.stringify(blockers)}`,
      );
    ctx.session.appendItems(
      [{ role: "user", content: notices.join("\n\n") }],
      "internal",
    );
    for (const [id] of finished) pendingGraphNotices.delete(id);
    for (const { blockerId } of blockers) reportedBlockers.add(blockerId);
    if (finished.length)
      ctx.liveOutput.write(
        `${DIM}[graph ${finished.map(([id]) => id).join(", ")} finished; continuing]${RESET}\n`,
      );
  };

  const replaceScheduler = () => {
    const ctx = getCtx();
    ctx.unsubscribeGraphs();
    ctx.unsubscribeSettled();
    stopLive();
    graphGeneration++;
    graphChangeScheduled = false;
    pendingGraphChanges.clear();
    graphSnapshots.clear();
    pendingGraphNotices.clear();
    reportedBlockers.clear();
    ctx.automaticGraphRuns = 0;
    recentGraphChange = "";
    recentGraphChangeUntil = 0;
    ctx.taskScheduler = makeScheduler(ctx.session, ctx.taskScheduler.slotLimit);
    for (const graph of ctx.taskScheduler.list())
      graphSnapshots.set(graph.id, graph);
    // Publish after the Bridge host is rebound to this session in replaceAgent.
    watchLive(ctx.taskScheduler);
    ctx.unsubscribeGraphs = ctx.taskScheduler.subscribe(onGraphChange);
    ctx.unsubscribeSettled = ctx.taskScheduler.onSettled(onGraphSettled);
  };

  const graphLines = (width: number): string[] => {
    const ctx = getCtx();
    const lines = graphFooterLines(
      ctx.taskScheduler.list(),
      width,
      Date.now() < recentGraphChangeUntil ? recentGraphChange : "",
    );
    const jobs = ctx.commandJobs?.activeCount ?? 0;
    if (jobs) {
      const status = `Commands running: ${jobs}`;
      const output = ctx.commandJobs
        ?.activity()
        ?.outputTail.trimEnd()
        .split(/\r?\n/)
        .at(-1);
      const available = width - status.length - 3;
      const preview =
        output && available > 0 ? terminalLabel(output, available) : "";
      lines.push(preview ? `${status} · ${preview}` : status);
    }
    return lines;
  };

  return {
    graphSnapshots,
    onGraphChange,
    onGraphSettled,
    graphNotices,
    appendGraphNotices,
    replaceScheduler,
    graphLines,
  };
}
