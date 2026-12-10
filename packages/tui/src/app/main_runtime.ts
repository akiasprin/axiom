import path from "node:path";
import readline from "node:readline/promises";
import type { Readable } from "node:stream";
import {
  fetchGatewayModelSpecs,
  permissionModes,
  type GatewayModelSpecs,
  type InputContent,
  type ModelConfig,
  type PermissionMode,
  type ResponseStreamTransport,
  type ServiceTier,
  type ToolApprovalRequest,
  type UserInputQuestion,
} from "@axiom/core";
import {
  MessageMailbox,
  WorktreeCoordinator,
  childTaskSessionPath,
  portableModelProjection,
  readSketchGraph,
  worktreeRepositoryRoot,
  type Agent,
  type AgentRunResult,
  type ConversationHistoryEntry,
  type ConversationToolActivity,
  type ExtensionHost,
  type SessionStore,
  type TaskGraphScheduler,
  type activeWorktree,
  type createImageGenerationExtension,
  type createSembleExtension,
} from "@axiom/harness";
import { SharedBroadcast, type BroadcastEvent } from "@axiom/harness/broadcast";
import type { ScheduledPromptOrigin } from "@axiom/harness/schedules";
import {
  CommandJobs,
  CommandOutputCache,
  type WebAccess,
  type createUniversalTools,
} from "@axiom/harness/tools";
import { cliDefaults, terminalColors, terminalDefaults } from "@axiom/settings";
import type { DockerGuestTerminal } from "../docker/docker_terminal.ts";
import type { attachConsoleSubscriber } from "../terminal/console_subscriber.ts";
import {
  createChildTranscriptReader,
  focusToolLabel,
  type FocusTranscript,
} from "../terminal/focus_transcript.ts";
import { ImageDraft } from "../terminal/image_input.ts";
import type {
  InteractiveTerminal,
  LiveOutput,
} from "../terminal/interactive_input.ts";
import type { ModelPerformanceHistory } from "../terminal/model_performance.ts";
import { RunStatus } from "../terminal/run_status.ts";
import {
  appendConversationEntry,
  formatConversationEntry,
  formatUserContent,
  writeConversationHistory as replayConversationHistory,
} from "../terminal/session_ui.ts";
import { terminalText } from "../terminal/tool_activity.ts";
import { formatToolDetail } from "../terminal/tool_detail.ts";
import type { BridgeQueuedMessage } from "../../../bridge/src/protocol.ts";
import { formatBroadcastEvent } from "./broadcast_commands.ts";
import { publishWorktreeState } from "./main_worktree.ts";
import {
  createAgentFactories,
  createGraphTracker,
  publishBridgeGraphs,
} from "./main_agent_factory.ts";
import type {
  CliResource,
  LaunchConfig,
  MainContext,
  PromptDraft,
  RemotePrompt,
  SshSandbox,
} from "./main_types.ts";
import { saveSketchDiagram } from "./planning.ts";
import { AttachTerminalHost } from "./tui_attach.ts";

const { YELLOW, RESET } = terminalColors;

export interface MainRuntimeInit {
  launch: LaunchConfig;
  sshSandbox: SshSandbox | undefined;
  track: <T extends CliResource>(resource: T) => T;
  virtualized: boolean;
  dockerTransport: boolean;
  sshContainer: boolean;
  sshSession: boolean;
  dockerConnection: DockerGuestTerminal | null;
  dockerTerminal: DockerGuestTerminal | null;
  requestPort: DockerGuestTerminal["requestPort"] | undefined;
  plainInput: Readable;
  subagentSlots: number;
  graphNotify: boolean;
  transport: DockerGuestTerminal["modelTransport"] | undefined;
  baseUrl: string;
  baseUrlOverride: string | undefined;
  serviceTier: ServiceTier;
  explicitContextWindow: string | undefined;
  explicitMaxInput: string | undefined;
  explicitMaxOutput: string | undefined;
  contextWindowTokens: number | undefined;
  maxInputTokens: number | undefined;
  maxOutputTokens: number | undefined;
  hasManualLimits: boolean;
  modelPerformance: ModelPerformanceHistory;
  model: ModelConfig;
  responseTransportForSession:
    ((sessionId: string) => ResponseStreamTransport) | undefined;
  createChildResponseTransport:
    | ((
        sessionId: string,
        childModel: ModelConfig,
      ) => { request: ResponseStreamTransport; close: () => void })
    | undefined;
  runtimeInstructions: string | undefined;
  bridgeHeadless: boolean;
  bridgeEnabled: boolean;
  canAskUser: boolean;
  dockerLaunchPermission: PermissionMode | undefined;
  virtualizedAccess:
    | ReturnType<typeof import("@axiom/core").resolvePermissions>["fileAccess"]
    | undefined;
  webAccess: WebAccess;
  extensionHost: ExtensionHost;
  semble: ReturnType<typeof createSembleExtension>;
  imageGeneration: ReturnType<typeof createImageGenerationExtension>;
  baseTools: ReturnType<typeof createUniversalTools>;
  commandOutputCache: CommandOutputCache;
  configuredWorktreeDir: string | undefined;
  startupWorktree: ReturnType<typeof activeWorktree>;
  restoringWorktree: boolean;
  pendingEntry: boolean;
  resumeArg: string | undefined;
  liveOutput: LiveOutput;
  connectedDirs: string[];
  session: SessionStore;
  initialPermission: PermissionMode;
  autoApprove: boolean;
  bypassSandbox: boolean;
  closeBrowser: () => Promise<void>;
  closeNativeSocket: () => void;
  closeBroadcast: () => void;
  ensureBrowser: () => Promise<void>;
  browserEnabled: () => boolean;
  withBrowserSelection: (ids: readonly string[]) => readonly string[];
  requireSkillAvailable: (id: string | undefined) => void;
  availableSkills: () => LaunchConfig["skills"];
  applyWorktreeDir: (target: SessionStore, input: string) => string;
}

export function createMainRuntime(init: MainRuntimeInit): {
  ctx: MainContext;
  initializeAgentAndSubscriptions: () => Promise<void>;
} {
  const {
    launch,
    sshSandbox,
    track,
    virtualized,
    dockerTransport,
    sshContainer,
    sshSession,
    dockerConnection,
    dockerTerminal,
    requestPort,
    plainInput,
    subagentSlots,
    graphNotify,
    transport,
    baseUrl,
    baseUrlOverride,
    serviceTier,
    explicitContextWindow,
    explicitMaxInput,
    explicitMaxOutput,
    contextWindowTokens,
    maxInputTokens,
    maxOutputTokens,
    hasManualLimits,
    modelPerformance,
    model,
    responseTransportForSession,
    createChildResponseTransport,
    runtimeInstructions,
    bridgeHeadless,
    bridgeEnabled,
    canAskUser,
    dockerLaunchPermission,
    virtualizedAccess,
    webAccess,
    extensionHost,
    semble,
    imageGeneration,
    baseTools,
    commandOutputCache,
    configuredWorktreeDir,
    startupWorktree,
    restoringWorktree,
    pendingEntry,
    resumeArg,
    liveOutput,
    connectedDirs,
    session,
    initialPermission,
    autoApprove,
    bypassSandbox,
    closeBrowser,
    closeNativeSocket,
    closeBroadcast,
    ensureBrowser,
    browserEnabled,
    withBrowserSelection,
    requireSkillAvailable,
    availableSkills,
    applyWorktreeDir,
  } = init;

  const {
    values,
    oneShotTokens,
    startWorktree,
    worktreeBaseHint,
    serverTools,
  } = launch;

  let signalExit!: () => void;
  const exitRequested = new Promise<void>((resolve) => {
    signalExit = resolve;
  });

  const {
    createBaseTools,
    taskCheckout,
    makeScheduler,
    makeRegistry,
    makeAgent,
    subscribeConsole,
    subscribeStatus,
    subscribeCommands,
  } = createAgentFactories({
    getCtx: () => ctx,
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
    oneShotCount: oneShotTokens.length,
    virtualizedAccess,
    webAccess,
    extensionHost,
    semble,
    browserEnabled,
    availableSkills,
  });

  const managedExecEnabled =
    oneShotTokens.length === 0 &&
    Boolean(
      dockerTerminal ||
      (!bridgeHeadless && process.stdin.isTTY && process.stdout.isTTY),
    ) &&
    baseTools.some((tool) => tool.name === "exec_command");
  const initialCommandJobs = managedExecEnabled ? new CommandJobs() : undefined;
  const runStatus = new RunStatus();
  runStatus.setPlanHistory(session.getPlanHistory());
  const readChildTranscript = createChildTranscriptReader();
  const readMainTranscript = createChildTranscriptReader();

  const {
    graphSnapshots,
    onGraphChange,
    onGraphSettled,
    graphNotices,
    appendGraphNotices,
    replaceScheduler,
    graphLines,
  } = createGraphTracker(() => ctx, graphNotify, makeScheduler);

  const applySpecs = (
    id: string,
    gatewayUrl: string,
    specs: GatewayModelSpecs,
  ) => {
    if (
      model.id !== id ||
      model.baseUrl !== gatewayUrl ||
      ctx.session.getCurrentModelId() !== id
    )
      return;
    if (
      explicitContextWindow === undefined &&
      specs.contextWindowTokens !== undefined
    )
      model.contextWindowTokens = specs.contextWindowTokens;
    if (explicitMaxInput === undefined)
      model.maxInputTokens = specs.maxInputTokens;
    if (explicitMaxOutput === undefined)
      model.maxOutputTokens = specs.maxOutputTokens;
    if (
      model.maxInputTokens &&
      model.contextWindowTokens &&
      model.maxInputTokens > model.contextWindowTokens
    )
      model.maxInputTokens = undefined;
    if (
      model.maxOutputTokens &&
      model.contextWindowTokens &&
      model.maxOutputTokens >= model.contextWindowTokens
    )
      model.maxOutputTokens = undefined;
    ctx.session.appendContextSettings(
      model,
      hasManualLimits ? "manual" : "gateway",
    );
  };

  const forceProcessExit = (code: number) => {
    try {
      ctx.interactive?.close();
    } catch {
      /* The terminal may already be gone. */
    }
    try {
      ctx.session.close();
    } catch {
      /* Best-effort lock release on forced exit. */
    }
    closeNativeSocket();
    process.exit(code);
  };

  let coordInit:
    | {
        session: SessionStore;
        promise: Promise<WorktreeCoordinator | undefined>;
      }
    | undefined;

  const requestCoordApproval = (
    request: ToolApprovalRequest,
    signal?: AbortSignal,
  ): Promise<boolean | "defer"> => {
    if (ctx.closing) return Promise.resolve("defer");
    if (signal?.aborted) return Promise.resolve(false);
    const localTerminal =
      ctx.interactive && !ctx.bridgeHeadless ? ctx.interactive : undefined;
    const localBusy = localTerminal
      ? "isPromptBusy" in localTerminal
        ? localTerminal.isPromptBusy()
        : "isAttached" in localTerminal
          ? !localTerminal.isAttached
          : false
      : false;
    if (ctx.bridgeHost) {
      if (localTerminal && localBusy && !ctx.bridgeHost.hasClients()) {
        return Promise.resolve("defer");
      }
      return ctx.bridgeHost.arbitrateApproval(
        request,
        signal,
        localTerminal && !localBusy
          ? (req, sig) => localTerminal.requestApproval(req, sig)
          : undefined,
      );
    }
    if (!localTerminal || localBusy) {
      return Promise.resolve("defer");
    }
    return localTerminal.requestApproval(request, signal);
  };

  const handleBroadcastEvent = (event: BroadcastEvent): void => {
    if (
      event.type === "coord_notification" ||
      event.type === "coord_inbox_delivery"
    ) {
      void (
        ctx.worktreeCoordinator
          ? Promise.resolve(ctx.worktreeCoordinator)
          : ctx.ensureWorktreeCoordinator(ctx.session)
      )
        .then((coord) => coord?.handleIncomingEvent(event))
        .then((res) => {
          if (res?.action === "notify") {
            liveOutput.write(`\n${res.line}\n`);
            void ctx.worktreeCoordinator?.refresh().catch(() => {});
          }
        })
        .catch(() => {});
      return;
    }
    const line = formatBroadcastEvent(event);
    if (line) liveOutput.write(`\n${line}\n`);
  };

  const ctx: MainContext = {
    launch,
    sshSandbox,
    track,
    virtualized,
    dockerTransport,
    sshContainer,
    sshSession,
    dockerConnection,
    dockerTerminal,
    requestPort,
    plainInput,
    subagentSlots,
    graphNotify,
    transport,
    baseUrl,
    baseUrlOverride,
    serviceTier,
    contextWindowTokens,
    maxInputTokens,
    maxOutputTokens,
    hasManualLimits,
    modelPerformance,
    model,
    modelLookupAbort: new AbortController(),
    bridgeHeadless,
    bridgeEnabled,
    bridgeIdleMs: values["bridge-idle-ms"]
      ? Number(values["bridge-idle-ms"])
      : undefined,
    canAskUser,
    dockerLaunchPermission,
    availablePermissions:
      dockerLaunchPermission === "read-only"
        ? (["read-only"] as const)
        : permissionModes,
    webAccess,
    extensionHost,
    semble,
    imageGeneration,
    managedExecEnabled,
    configuredWorktreeDir,
    startWorktree,
    worktreeBaseHint,
    startupWorktree,
    restoringWorktree,
    resumeArg,
    liveOutput,
    runStatus,
    runState: { activeAbort: null },
    exitRequested,
    escInterruption: new Error("Interrupted by user (Esc)."),
    mailbox: new MessageMailbox<{
      draft?: PromptDraft;
      remote?: RemotePrompt;
      planning: boolean;
    }>(),
    worktreeExit: new AbortController(),
    piped: { outcome: "ok" },
    enteredWorktreeIds: new Set<string>(),
    graphSnapshots,
    readChildTranscript,
    readMainTranscript,
    plain: { rl: null, eof: false, lines: [], waiters: [] },

    connectedDirs,
    session,
    permission: initialPermission,
    autoApprove,
    bypassSandbox,
    browser: undefined,
    browserEnforcesAllowlists: undefined,
    deferredExtensionState: null,
    taskScheduler: undefined as unknown as TaskGraphScheduler,
    bridgeHost: undefined,
    commandJobs: initialCommandJobs,
    commandOutputCache,
    rootTools: baseTools,
    customInstructions: values.instructions?.trim() || undefined,
    agent: undefined as unknown as Agent,
    broadcast: undefined,
    coordBroadcast: undefined,
    worktreeCoordinator: undefined,
    worktreeCoordinatorSession: undefined,
    childConversation: undefined,
    interactive: null,
    attachHost: null,
    interactiveOptions: undefined,
    notifyAttachChange: null,
    consoleSubscriber: undefined as unknown as ReturnType<
      typeof attachConsoleSubscriber
    >,
    unsubscribeStatus: () => {},
    unsubscribeGraphs: () => {},
    unsubscribeSettled: () => {},
    unsubscribeCommands: () => {},
    unsubscribeSchedules: undefined,
    agentOutdated: false,
    activeRun: null,
    activeRunAcceptsQueue: false,
    planningMode: false,
    retryingPlanningTurn: false,
    activeScheduledPrompt: undefined,
    scheduleClient: undefined,
    scheduleSessionId: undefined,
    scheduleDue: false,
    scheduleDispatch: undefined,
    worktreeCommand: undefined,
    worktreeProgress: undefined,
    worktreeStarting: Boolean(
      startupWorktree && !startupWorktree.data.checkout,
    ),
    changingRoot: startWorktree || restoringWorktree || pendingEntry,
    oneShotRunning: false,
    saving: false,
    closing: false,
    terminating: false,
    gracefulInputEnd: false,
    autoContinue: true,
    sessionCommandRunning: false,
    draft: new ImageDraft(),
    prefill: "",
    sendingNotice: undefined,
    automaticGraphRuns: 0,
    modelLookupGeneration: 0,
    pendingSpecs: null,

    closeBrowser,
    closeNativeSocket,
    closeBroadcast,
    createBaseTools,
    ensureBrowser,
    browserEnabled,
    withBrowserSelection,
    requireSkillAvailable,
    availableSkills,
    applyWorktreeDir,
    taskCheckout,
    worktreeWritersBusy: (jobs?: CommandJobs) =>
      Boolean(jobs?.activeCount) ||
      ctx.taskScheduler.hasActiveGraphs() ||
      ctx.taskScheduler.hasRunningWriter(),
    makeRegistry,
    refreshSketchDiagram: async (
      owner: SessionStore,
      graph = readSketchGraph(owner),
    ) => {
      try {
        await saveSketchDiagram(owner, graph);
      } catch (error) {
        liveOutput.write(
          `${YELLOW}[Sketch] Could not save the diagram: ${terminalText((error as Error).message)}${RESET}\n`,
        );
      }
    },
    createRecoveryCallback: (owner: SessionStore) => {
      const previousSketchRevision = readSketchGraph(owner).revision;
      return async () => {
        if (ctx.deferredExtensionState) {
          owner.appendItems(
            [{ role: "developer", content: ctx.deferredExtensionState }],
            "internal",
          );
          ctx.deferredExtensionState = null;
        }
        if (
          owner.hasSwitchedModels() &&
          owner.getItems().length > 0 &&
          !owner.getContextCheckpoint(model)
        ) {
          owner.appendContextCheckpoint(
            model,
            "client",
            owner.getItems().length,
            portableModelProjection(owner.getItems()),
          );
        }
        const graph = readSketchGraph(owner);
        if (graph.revision !== previousSketchRevision) {
          ctx.bridgeHost?.publishSketch({ active: ctx.planningMode, graph });
          await ctx.refreshSketchDiagram(owner, graph);
        }
      };
    },
    openBroadcast: async (current: SessionStore) => {
      const service = await SharedBroadcast.open({
        conversationId: current.header.id,
        transcript: current.filePath,
        primaryWorkspace:
          worktreeRepositoryRoot(current) ?? current.header.connectedDirs[0]!,
        directory: process.env.AXIOM_BROADCAST_DIR,
        onEvent: handleBroadcastEvent,
      });
      current.retainOnClose();
      return service;
    },
    ensureWorktreeCoordinator: async (current: SessionStore = ctx.session) => {
      const repo = worktreeRepositoryRoot(current);
      if (!repo || ctx.closing) return undefined;
      if (
        ctx.worktreeCoordinator &&
        ctx.worktreeCoordinatorSession === current &&
        ctx.worktreeCoordinator.repositoryRoot === repo
      ) {
        return ctx.worktreeCoordinator;
      }
      if (coordInit && coordInit.session === current) {
        return coordInit.promise;
      }
      const promise = (async () => {
        if (
          !ctx.broadcast &&
          !ctx.coordBroadcast &&
          !sshSession &&
          !virtualized &&
          !ctx.closing
        ) {
          try {
            const coordService = await SharedBroadcast.open({
              conversationId: current.header.id,
              transcript: current.filePath,
              primaryWorkspace: repo,
              directory: process.env.AXIOM_BROADCAST_DIR,
              onEvent: handleBroadcastEvent,
            });
            if (ctx.closing || ctx.session !== current || ctx.coordBroadcast) {
              coordService.close();
            } else {
              ctx.coordBroadcast = coordService;
            }
          } catch {
            // Cross-session coordination socket is best-effort when unavailable.
          }
        }
        if (ctx.closing || ctx.session !== current) return undefined;
        const coordinator = new WorktreeCoordinator({
          session: current,
          repositoryRoot: repo,
          getBroadcast: () => ctx.broadcast ?? ctx.coordBroadcast,
          onChange: () => publishWorktreeState(ctx, current),
          writersBusy: () => ctx.worktreeWritersBusy(ctx.commandJobs),
          requestApproval: requestCoordApproval,
        });
        ctx.worktreeCoordinator = coordinator;
        ctx.worktreeCoordinatorSession = current;
        return coordinator;
      })().finally(() => {
        if (coordInit?.promise === promise) coordInit = undefined;
      });
      coordInit = { session: current, promise };
      return promise;
    },
    childTranscript: (graphId: string, taskId: string, retryId?: string) => {
      try {
        return readChildTranscript(
          childTaskSessionPath(ctx.session, graphId, taskId, retryId),
          path.dirname(ctx.session.filePath),
        );
      } catch {
        return undefined;
      }
    },
    toolHistory: (transcript: () => FocusTranscript | undefined) => ({
      list: () => transcript()?.tools.map(focusToolLabel) ?? [],
      detail: async (index: number, formatted: boolean) => {
        const tool = transcript()?.tools[index];
        return tool
          ? formatToolDetail(tool, formatted)
          : ["This tool call is unavailable."];
      },
    }),
    conversationHistory: () =>
      ctx.session.getConversationHistory({ terminal: true }),
    writeConversationEntry: (entry: ConversationHistoryEntry) => {
      if (!canAskUser) {
        liveOutput.write(
          formatConversationEntry(entry, ctx.session.connectedDirs),
        );
        return;
      }
      appendConversationEntry(liveOutput, entry);
    },
    writeConversationHistory: (
      history: readonly (ConversationHistoryEntry | ConversationToolActivity)[],
    ) =>
      replayConversationHistory(
        liveOutput,
        history,
        ctx.session.connectedDirs,
        canAskUser,
        ctx.permission,
      ),
    waitForAttachChange: () =>
      new Promise<void>((resolve) => {
        ctx.notifyAttachChange = () => {
          ctx.notifyAttachChange = null;
          resolve();
        };
      }),
    remoteTerminal: () =>
      dockerTerminal ??
      (ctx.interactive instanceof AttachTerminalHost ? ctx.interactive : null),
    graphNotices,
    appendGraphNotices,
    replaceScheduler,
    graphLines,
    replaceAgent: (rebindSession = false) => {
      const next = makeAgent(ctx.session);
      // The conversation continues, so files read earlier stay editable.
      if (!rebindSession && ctx.agent)
        next.fileState.copyFrom(ctx.agent.fileState);
      runStatus.setPlanHistory(ctx.session.getPlanHistory());
      ctx.consoleSubscriber.unsubscribe();
      ctx.unsubscribeStatus();
      ctx.agent = next;
      ctx.consoleSubscriber = subscribeConsole();
      ctx.unsubscribeStatus = subscribeStatus();
      if (rebindSession) {
        ctx.bridgeHost?.rebindSession(
          ctx.session,
          ctx.agent,
          model.id,
          model.serviceTier,
        );
        publishBridgeGraphs(ctx);
      } else ctx.bridgeHost?.attachAgent(ctx.agent);
    },
    replaceCommandJobs: async () => {
      ctx.unsubscribeCommands();
      await ctx.commandJobs?.dispose();
      ctx.commandOutputCache.dispose();
      ctx.commandOutputCache = new CommandOutputCache();
      ctx.commandJobs = managedExecEnabled ? new CommandJobs() : undefined;
      ctx.rootTools = createBaseTools(ctx.commandJobs);
      ctx.unsubscribeCommands = subscribeCommands();
    },
    sessionPath: () =>
      terminalText(ctx.session.filePath).replaceAll("\n", "\\n"),
    stopModelLookup: () => {
      ++ctx.modelLookupGeneration;
      ctx.modelLookupAbort.abort();
      ctx.pendingSpecs = null;
    },
    beginSaving: () => {
      ctx.saving = true;
      ctx.stopModelLookup();
      signalExit();
    },
    waitForGraphs: async () => {
      while (!ctx.saving && ctx.taskScheduler.hasActiveGraphs()) {
        await Promise.race([
          ctx.taskScheduler.waitAll({ returnOnBlocker: true }),
          exitRequested,
        ]);
        if (ctx.taskScheduler.pendingBlockers().length) break;
      }
    },
    finishSaving: async () => {
      if (ctx.session.willDiscardOnClose) {
        ctx.session.close();
        return;
      }
      process.stderr.write("\nSaving conversation… ");
      try {
        await ctx.session.sync();
        ctx.session.close();
      } catch (error) {
        process.stderr.write("\n");
        throw new Error(
          `Could not finish saving the conversation at ${ctx.sessionPath()}: ${(error as Error).message}`,
          { cause: error },
        );
      }
      process.stderr.write(`Conversation saved.\n  ${ctx.sessionPath()}\n`);
    },
    flushSpecs: () => {
      if (
        ctx.saving ||
        ctx.activeRun ||
        ctx.oneShotRunning ||
        !ctx.pendingSpecs
      )
        return;
      const pending = ctx.pendingSpecs;
      ctx.pendingSpecs = null;
      applySpecs(pending.id, pending.baseUrl, pending.specs);
    },
    refreshSpecs: () => {
      const generation = ++ctx.modelLookupGeneration;
      const snapshot = {
        id: model.id,
        baseUrl: model.baseUrl,
        apiKey: model.apiKey,
        transport: model.transport,
      };
      void fetchGatewayModelSpecs(snapshot, ctx.modelLookupAbort.signal)
        .then((specs) => {
          if (
            !specs ||
            generation !== ctx.modelLookupGeneration ||
            model.id !== snapshot.id ||
            model.baseUrl !== snapshot.baseUrl
          )
            return;
          ctx.pendingSpecs = {
            id: snapshot.id,
            baseUrl: snapshot.baseUrl,
            specs,
          };
          ctx.flushSpecs();
        })
        .catch(() => {
          /* Keep any saved or manually configured capacity. */
        });
    },
    restoreModel: () => {
      model.id = ctx.session.getCurrentModelId();
      const saved = ctx.session.getCurrentModelSettings();
      model.baseUrl = transport
        ? baseUrl
        : (baseUrlOverride ?? saved?.baseUrl ?? baseUrl);
      const limits = ctx.session.getContextSettings(model);
      model.contextWindowTokens =
        contextWindowTokens ??
        (limits?.source === "fallback"
          ? undefined
          : limits?.contextWindowTokens);
      model.maxInputTokens = maxInputTokens ?? limits?.maxInputTokens;
      model.maxOutputTokens = maxOutputTokens ?? limits?.maxOutputTokens;
      model.supportsServerCompaction = values["no-server-compaction"]
        ? false
        : limits?.supportsServerCompaction;
    },
    contextWindowLabel: () =>
      model.contextWindowTokens === undefined
        ? "unknown"
        : `${model.contextWindowTokens} tok (${ctx.session.getContextSettings(model)?.source ?? "configured"})`,
    permissionLabel: () =>
      dockerLaunchPermission && dockerLaunchPermission !== ctx.permission
        ? `${ctx.permission} (container started with ${dockerLaunchPermission})`
        : ctx.permission,
    refreshBrowser: async () => {
      const enforce = webAccess.forPermission(
        ctx.permission,
      ).enforceNetworkAllowlists;
      if (!ctx.browser || ctx.browserEnforcesAllowlists === enforce) return;
      await closeBrowser();
      ctx.browser = undefined;
      ctx.browserEnforcesAllowlists = undefined;
      if (!browserEnabled()) return {};
      try {
        await ensureBrowser();
        return {};
      } catch (error) {
        return {
          note: `The browser is unavailable with ${ctx.permission}: ${terminalText((error as Error).message)}`,
        };
      }
    },
    rebuildTools: () => {
      ctx.rootTools = createBaseTools(ctx.commandJobs);
      if (ctx.activeRun) {
        ctx.agent.replaceTools(makeRegistry(ctx.session).registry);
        ctx.agentOutdated = true;
      } else ctx.replaceAgent();
    },
    updateSendingNotice: (count: number) => {
      if (ctx.sendingNotice?.remaining) {
        ctx.sendingNotice.remaining = Math.max(
          0,
          ctx.sendingNotice.remaining - count,
        );
        if (ctx.sendingNotice.remaining === 0)
          ctx.sendingNotice.expiresAt =
            Date.now() + terminalDefaults.sendingNoticeLifetimeMs;
      }
      liveOutput.requestRender();
    },
    clearPendingSendNotice: () => {
      if (ctx.sendingNotice?.remaining) ctx.sendingNotice = undefined;
    },
    askPlain: (prompt: string): Promise<string | null> => {
      if (ctx.plain.eof && ctx.plain.lines.length === 0)
        return Promise.resolve(null);
      if (!ctx.plain.rl) {
        ctx.plain.rl = readline.createInterface({
          input: plainInput,
          output: process.stdout,
        });
        ctx.plain.rl.on("line", (line) => {
          const waiter = ctx.plain.waiters.shift();
          if (waiter) waiter(line);
          else ctx.plain.lines.push(line);
        });
        ctx.plain.rl.on("close", () => {
          if (!process.stdin.isTTY) ctx.plain.eof = true;
          for (const waiter of ctx.plain.waiters.splice(0)) waiter(null);
        });
        ctx.plain.rl.on("SIGINT", ctx.onSigInt);
      }
      process.stdout.write(prompt);
      const queued = ctx.plain.lines.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      if (ctx.plain.eof) return Promise.resolve(null);
      return new Promise((resolve) => ctx.plain.waiters.push(resolve));
    },
    interruptRun: (source = "Ctrl+C") => {
      const controller = ctx.runState.activeAbort;
      if (!controller || controller.signal.aborted) return false;
      ctx.autoContinue = false;
      ctx.clearPendingSendNotice();
      controller.abort(
        source === "Esc"
          ? ctx.escInterruption
          : new Error(`Interrupted by user (${source}).`),
      );
      return true;
    },
    requestExit: () => {
      if (ctx.closing) return;
      ctx.closing = true;
      ctx.worktreeExit.abort();
      ctx.autoContinue = false;
      closeBroadcast();
      ctx.interactive?.close();
      ctx.plain.rl?.close();
      ctx.beginSaving();
      ctx.runState.activeAbort?.abort(new Error("Exited by user."));
    },
    onSigInt: () => {
      if (ctx.closing) return forceProcessExit(130);
      if (ctx.interruptRun())
        liveOutput.write(
          `\n${YELLOW}[aborted current turn]${RESET} Press Ctrl+C again to save and exit.\n`,
        );
      else ctx.requestExit();
    },
    onTerminate: (signal: NodeJS.Signals) => {
      if (ctx.terminating) return;
      ctx.terminating = true;
      ctx.closing = true;
      ctx.worktreeExit.abort();
      ctx.autoContinue = false;
      closeBroadcast();
      ctx.runState.activeAbort?.abort(new Error(`Terminated by ${signal}.`));
      const finish = () => forceProcessExit(signal === "SIGHUP" ? 129 : 143);
      setTimeout(finish, cliDefaults.shutdownGraceMs).unref();
      void Promise.allSettled([
        ctx.activeRun,
        ctx.worktreeCommand,
        ctx.scheduleDispatch,
        ctx.taskScheduler.cancelAll(),
        ctx.commandJobs?.dispose(),
      ])
        .then(closeBrowser)
        .then(async () => {
          if (sshSession && !ctx.session.willDiscardOnClose)
            await ctx.session.sync();
        })
        .finally(finish)
        .catch(() => {});
    },
    showUserMessage: (
      content: InputContent,
      scheduledPrompt?: ScheduledPromptOrigin,
    ) => {
      ctx.interactive?.rememberPrompt(content);
      ctx.consoleSubscriber.breakText();
      liveOutput.beginConversationEntry();
      ctx.writeConversationEntry({
        role: "user",
        text: formatUserContent(content),
        ts: new Date().toISOString(),
        ...(scheduledPrompt ? { scheduledPrompt } : {}),
      });
      if (!ctx.interactive) liveOutput.write("\n");
    },
    reportDroppedQueue: (reason: string) => {
      const dropped = ctx.mailbox.size;
      ctx.mailbox.clear();
      ctx.sendingNotice = undefined;
      liveOutput.requestRender();
      if (dropped)
        liveOutput.write(
          `${YELLOW}Discarded ${dropped} queued message(s): ${reason}.${RESET}\n`,
        );
    },
    recordPipedOutcome: (
      stopReason: AgentRunResult["stopReason"] | "error",
    ) => {
      if (ctx.interactive) return;
      ctx.piped.outcome =
        stopReason === "final_answer" || stopReason === "terminating_tool"
          ? "ok"
          : stopReason === "cancelled"
            ? "cancelled"
            : "failed";
    },
    recordBridgePrompt: (
      prompt: InputContent,
      remote?: RemotePrompt,
      queued?: Pick<BridgeQueuedMessage, "id" | "ts">,
    ) => {
      ctx.bridgeHost?.recordUserMessage(
        remote?.text ?? formatUserContent(prompt),
        remote?.origin ?? "tui",
        remote?.attachments,
        queued,
        remote?.clientMsgId,
      );
    },
    requestTerminalUserInput: async (
      terminal: Pick<InteractiveTerminal, "requestUserInput">,
      questions: readonly UserInputQuestion[],
      signal?: AbortSignal,
    ) => {
      runStatus.setWaitingForUser(true);
      liveOutput.requestRender();
      try {
        return await terminal.requestUserInput(questions, signal);
      } finally {
        runStatus.setWaitingForUser(false);
        liveOutput.requestRender();
      }
    },
  };

  const initializeAgentAndSubscriptions = async () => {
    ctx.taskScheduler = makeScheduler(session);
    for (const graph of ctx.taskScheduler.list())
      graphSnapshots.set(graph.id, graph);
    if (initialCommandJobs) ctx.rootTools = createBaseTools(initialCommandJobs);
    ctx.agent = makeAgent(session);
    if (resumeArg) await ctx.refreshSketchDiagram(session);
    if (values.broadcast) ctx.broadcast = await ctx.openBroadcast(session);
    if (
      oneShotTokens.length === 0 &&
      !sshSession &&
      !virtualized &&
      canAskUser
    ) {
      void ctx
        .ensureWorktreeCoordinator(session)
        .then((coord) => coord?.refresh())
        .catch(() => {});
    }
    ctx.unsubscribeGraphs = ctx.taskScheduler.subscribe(onGraphChange);
    ctx.unsubscribeSettled = ctx.taskScheduler.onSettled(onGraphSettled);
    ctx.consoleSubscriber = subscribeConsole();
    ctx.unsubscribeStatus = subscribeStatus();
    ctx.unsubscribeCommands = subscribeCommands();
    if (managedExecEnabled && !dockerTerminal) {
      // A render can fail asynchronously before SIGHUP or while jobs are
      // stopping. Let the normal hangup path finish disposing their groups.
      const onTerminalError = (error: NodeJS.ErrnoException) => {
        if (error.code !== "EIO" || error.syscall !== "write") throw error;
        ctx.onTerminate("SIGHUP");
      };
      process.stdout.on("error", onTerminalError);
      track({
        close() {
          process.stdout.off("error", onTerminalError);
        },
      });
    }
    ctx.refreshSpecs();
  };

  return { ctx, initializeAgentAndSubscriptions };
}
