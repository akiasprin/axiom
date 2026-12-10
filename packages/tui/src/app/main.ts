/**
 * Minimal interactive & one-shot CLI for Axiom.
 *
 * Examples:
 *   npm run axiom
 *   npm run axiom -- --permission read-only -p "Summarize packages/"
 *   npm run axiom -- --resume
 */

import { homedir } from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import {
  type ModelConfig,
  type ReasoningEffort,
  type ResponseStreamTransport,
  type ServiceTier,
  createResponsesWebSocket,
  isWritablePermission,
  resolvePermissions,
} from "@axiom/core";
import {
  agentDefaults,
  cliDefaults,
  providerDefaults,
  resolveConnectedDirs,
  resolveModelApiKey,
  taskGraphDefaults,
  terminalColors,
} from "@axiom/settings";
import {
  ExtensionHost,
  SessionStore,
  activeWorktree,
  createImageGenerationExtension,
  createSembleExtension,
  extensionIdsFromHistory,
  extensionStateItem,
  portableModelProjection,
  prepareWorktreeEntry,
  readUserPreferences,
  resolveWorktreeDir,
} from "@axiom/harness";
import { dockerSudoInstructions } from "@axiom/harness/prompts";
import {
  CommandOutputCache,
  WebAccess,
  createUniversalTools,
} from "@axiom/harness/tools";
import { DockerGuestTerminal } from "../docker/docker_terminal.ts";
import { LiveOutput } from "../terminal/interactive_input.ts";
import { ModelPerformanceHistory } from "../terminal/model_performance.ts";
import { selectSession } from "../terminal/session_ui.ts";
import { terminalText } from "../terminal/tool_activity.ts";
import {
  isReasoningEffort,
  isServiceTier,
  optionalTokenLimit,
  reasoningEfforts,
  serviceTiers,
} from "./args.ts";
import { tryAttachResume } from "./attach_resume.ts";
import {
  checkScheduleDirectory,
  validateAndPrepareLaunch,
  validateTokenLimits,
} from "./main_launch.ts";
import { runOneShotMode } from "./main_oneshot.ts";
import { runInteractiveRepl } from "./main_repl.ts";
import { createMainRuntime } from "./main_runtime.ts";
import {
  browserId,
  browserSkillId,
  type CliResource,
  type MainContext,
  type SshSandbox,
} from "./main_types.ts";
import { openOrCreateSession } from "./session.ts";

const { YELLOW, RESET } = terminalColors;

export async function main(
  argv = process.argv.slice(2),
  sshSandbox?: SshSandbox,
): Promise<void> {
  const resources: CliResource[] = [];
  try {
    await runMain(
      argv,
      (resource) => {
        resources.push(resource);
        return resource;
      },
      sshSandbox,
    );
  } finally {
    for (const resource of resources) await resource.close();
  }
}

async function runMain(
  argv: string[],
  track: <T extends CliResource>(resource: T) => T,
  sshSandbox?: SshSandbox,
): Promise<void> {
  const launch = await validateAndPrepareLaunch(argv, sshSandbox);
  if (!launch) return;

  const {
    values,
    chooseResume,
    oneShotTokens,
    startWorktree,
    worktreeBaseHint,
    allowBrowserScripts,
    ignoreBrowserHttpsErrors,
    browserMode,
    browserOrigins,
    skills,
    selectedSkill,
    requestedPermission,
    launchPermission,
    modelTransport,
    canAutoAttach,
    preselectedLocalSession,
    collectAttachIgnoredFlags,
  } = launch;

  const virtualized =
    !sshSandbox &&
    Boolean(values.virtualized || process.env.AXIOM_VIRTUALIZED === "1");
  let connectedDirs = resolveConnectedDirs(values.connect);
  const dockerTransport = Boolean(virtualized && values["docker-transport"]);
  const sshContainer = values["ssh-container"] === true;
  if (sshContainer && !dockerTransport)
    throw new Error(
      "The SSH Docker worker requires an attached virtualized Docker runtime.",
    );
  const sshSession = !!sshSandbox || sshContainer;
  sshSandbox?.signal.throwIfAborted();
  for (const directory of connectedDirs)
    sshSandbox?.validateDirectory(directory);
  const runtimeInstructions =
    dockerTransport && process.env.AXIOM_DOCKER_SUDO === "1"
      ? dockerSudoInstructions
      : undefined;
  const bundledBrowserDir = dockerTransport
    ? process.env.AXIOM_BROWSER_INSTALL_DIR
    : undefined;

  let ctx!: MainContext;
  const closeBrowser = async () => {
    try {
      await ctx?.browser?.close();
    } catch (error) {
      process.stderr.write(
        `Browser cleanup failed: ${terminalText(error instanceof Error ? error.message : String(error))}\n`,
      );
    }
  };
  track({ close: closeBrowser });

  const dockerConnection =
    sshSandbox ||
    (virtualized && (values["docker-terminal"] || dockerTransport))
      ? track(new DockerGuestTerminal(sshSandbox?.input))
      : null;
  const dockerTerminal =
    sshSandbox?.interactive || values["docker-terminal"]
      ? dockerConnection
      : null;
  const requestPort =
    dockerTransport && values["docker-port-forward"]
      ? dockerConnection?.requestPort
      : undefined;
  if (values["docker-port-forward"] && !requestPort)
    throw new Error("Docker port forwarding requires a launcher connection.");
  const plainInput =
    (sshSandbox || dockerTransport) && dockerConnection
      ? dockerConnection.plainInput
      : process.stdin;

  const subagentSlots =
    values["agent-slots"] === undefined
      ? agentDefaults.subagentSlots
      : Number(values["agent-slots"]);
  const { minSlots, maxSlots } = taskGraphDefaults;
  if (
    !Number.isSafeInteger(subagentSlots) ||
    subagentSlots < minSlots ||
    subagentSlots > maxSlots
  ) {
    throw new Error(
      `--agent-slots must be an integer from ${minSlots} to ${maxSlots}.`,
    );
  }
  const graphNotify = !values["no-graph-notify"];
  const savedModelId = readUserPreferences(values["sessions-dir"]).lastModelId;
  const modelId =
    values.model ??
    savedModelId ??
    process.env.AXIOM_MODEL ??
    cliDefaults.modelId;
  let resumeArg = values.resume;
  // An explicit permission changes a resumed session; SSH must name the saved one.
  const selectedPermission = sshSession
    ? launchPermission
    : requestedPermission;
  if (preselectedLocalSession) {
    if (preselectedLocalSession.connectedDirs.length > 0)
      connectedDirs = preselectedLocalSession.connectedDirs;
    resumeArg = preselectedLocalSession.filePath || preselectedLocalSession.id;
  } else if (chooseResume) {
    if (sshSession && !dockerTerminal)
      throw new Error(
        "Use --resume with a session ID without an interactive terminal.",
      );
    const sessions = SessionStore.list(values["sessions-dir"]).filter(
      (item) =>
        (!values.model || item.modelId === values.model) &&
        (!sshSession || item.permission === selectedPermission) &&
        (!values.connect?.length ||
          JSON.stringify(item.connectedDirs) === JSON.stringify(connectedDirs)),
    );
    let selected: string | null;
    if (dockerTerminal) {
      selected = await selectSession(
        sessions,
        (prompt) => dockerTerminal.choose(prompt),
        (line) => dockerTerminal.output.write(`${line}\n`),
      );
    } else {
      const input = readline.createInterface({
        input: plainInput,
        output: process.stdout,
      });
      try {
        selected = await selectSession(sessions, (prompt) =>
          input.question(prompt),
        );
      } finally {
        input.close();
      }
    }
    if (!selected) {
      dockerTerminal?.close();
      return;
    }
    const summary = sessions.find((item) => item.filePath === selected)!;
    if (canAutoAttach) {
      const attached = await tryAttachResume({
        resumeArg: summary.id,
        permission: selectedPermission,
        sessionsDir: values["sessions-dir"],
        ignoredFlags: collectAttachIgnoredFlags(),
      });
      if (attached.attached) {
        dockerTerminal?.close();
        return;
      }
    }
    connectedDirs = summary.connectedDirs;
    resumeArg = selected;
  }

  const transport =
    sshSandbox || dockerTransport
      ? dockerConnection?.modelTransport
      : undefined;
  const baseUrlOverride =
    transport && process.env.AXIOM_DOCKER_BASE_FROM_ENV === "1"
      ? undefined
      : values["base-url"];
  const baseUrl =
    values["base-url"] ??
    (transport ? undefined : process.env.AXIOM_BASE_URL) ??
    providerDefaults.baseUrl;
  const apiKey = transport ? "" : resolveModelApiKey(values["api-key"]);
  if (!apiKey && !transport) {
    throw new Error(
      "Missing API key. Pass --api-key or set AXIOM_API_KEY / OPENAI_API_KEY.",
    );
  }
  const configuredEffortRaw = values.effort ?? process.env.AXIOM_EFFORT;
  if (
    configuredEffortRaw !== undefined &&
    !isReasoningEffort(configuredEffortRaw)
  ) {
    throw new Error(
      `Invalid reasoning effort '${configuredEffortRaw}'. Expected ${reasoningEfforts.join(" | ")}.`,
    );
  }
  const configuredEffort = configuredEffortRaw as ReasoningEffort | undefined;
  const configuredServiceTierRaw =
    values["service-tier"] ?? process.env.AXIOM_SERVICE_TIER;
  if (
    configuredServiceTierRaw !== undefined &&
    !isServiceTier(configuredServiceTierRaw)
  ) {
    throw new Error(
      `Invalid service tier '${configuredServiceTierRaw}'. Expected ${serviceTiers.join(" | ")}.`,
    );
  }
  const serviceTier: ServiceTier =
    configuredServiceTierRaw ?? cliDefaults.serviceTier;
  const explicitContextWindow =
    values["context-window"] ?? process.env.AXIOM_CONTEXT_WINDOW;
  const explicitMaxInput =
    values["max-input-tokens"] ?? process.env.AXIOM_MAX_INPUT_TOKENS;
  const explicitMaxOutput =
    values["max-output-tokens"] ?? process.env.AXIOM_MAX_OUTPUT_TOKENS;
  const contextWindowTokens = optionalTokenLimit(
    explicitContextWindow,
    "Context window",
  );
  const maxInputTokens = optionalTokenLimit(
    explicitMaxInput,
    "Max input tokens",
  );
  const maxOutputTokens = optionalTokenLimit(
    explicitMaxOutput,
    "Max output tokens",
    cliDefaults.minOutputTokens,
  );
  const hasManualLimits =
    contextWindowTokens !== undefined ||
    maxInputTokens !== undefined ||
    maxOutputTokens !== undefined;
  validateTokenLimits(contextWindowTokens, maxInputTokens, maxOutputTokens);

  const modelPerformance = new ModelPerformanceHistory();
  const model: ModelConfig = {
    id: modelId,
    baseUrl,
    apiKey,
    transport,
    onResponsePerformance: (sample) =>
      modelPerformance.record(
        sample.usesTransportOverride ? "websocket" : "http",
        sample,
      ),
    reasoningEffort: configuredEffort ?? providerDefaults.reasoningEffort,
    serviceTier,
    supportsImages: values["no-images"] ? false : undefined,
    contextWindowTokens,
    maxInputTokens,
    maxOutputTokens,
    supportsServerCompaction: values["no-server-compaction"]
      ? false
      : undefined,
  };

  let nativeSocket:
    | { baseUrl: string; client: ReturnType<typeof createResponsesWebSocket> }
    | undefined;
  const closeNativeSocket = () => {
    const socket = nativeSocket;
    nativeSocket = undefined;
    socket?.client.close();
  };
  let responseTransportForSession:
    ((sessionId: string) => ResponseStreamTransport) | undefined;
  if (modelTransport === "websocket") {
    if (transport) {
      responseTransportForSession = (sessionId) => (body, signal, observe) =>
        transport(
          { route: "responses", body, websocket: true, sessionId },
          signal,
          observe,
        );
    } else {
      track({ close: closeNativeSocket });
      responseTransportForSession =
        (sessionId) => async (body, signal, observe) => {
          const { baseUrl: currentBaseUrl } = model;
          if (nativeSocket?.baseUrl !== currentBaseUrl) {
            closeNativeSocket();
            nativeSocket = {
              baseUrl: currentBaseUrl,
              client: createResponsesWebSocket(currentBaseUrl, apiKey),
            };
          }
          return nativeSocket.client.request(body, signal, sessionId, observe);
        };
    }
  }
  const createChildResponseTransport =
    modelTransport === "websocket"
      ? (sessionId: string, childModel: ModelConfig) => {
          if (transport && dockerConnection && responseTransportForSession) {
            return {
              request: responseTransportForSession(sessionId),
              close: () => dockerConnection.closeModelSession(sessionId),
            };
          }
          const client = createResponsesWebSocket(
            childModel.baseUrl,
            childModel.apiKey,
          );
          const request: ResponseStreamTransport = (body, signal, observe) =>
            client.request(body, signal, sessionId, observe);
          return { request, close: client.close };
        }
      : undefined;

  const closeBroadcast = () => {
    const current = ctx?.broadcast;
    const coord = ctx?.coordBroadcast;
    if (ctx) {
      ctx.broadcast = undefined;
      ctx.coordBroadcast = undefined;
      ctx.worktreeCoordinator = undefined;
      ctx.worktreeCoordinatorSession = undefined;
    }
    for (const service of [current, coord]) {
      if (!service) continue;
      try {
        service.close();
      } catch (error) {
        process.stderr.write(
          `Broadcast cleanup failed: ${terminalText((error as Error).message)}\n`,
        );
      }
    }
  };
  track({ close: closeBroadcast });

  sshSandbox?.signal.throwIfAborted();
  const bridgeHeadless = Boolean(values["bridge-headless"]);
  const bridgeEnabled = Boolean(values.bridge || bridgeHeadless);
  const canAskUser =
    oneShotTokens.length === 0 &&
    Boolean(
      dockerTerminal ||
      bridgeEnabled ||
      (process.stdin.isTTY && process.stdout.isTTY),
    );
  const initialWorktreeBase =
    startWorktree &&
    canAskUser &&
    !sshSession &&
    isWritablePermission(launchPermission)
      ? (worktreeBaseHint ?? "")
      : undefined;
  const session = track(
    openOrCreateSession(
      connectedDirs,
      model.id,
      selectedPermission,
      resumeArg,
      values["sessions-dir"],
      sshSession,
      initialWorktreeBase,
    ),
  );
  const initialPermission = session.header.permission;
  if (resumeArg) connectedDirs = [...session.header.connectedDirs];
  await requestPort?.(session.header.id, { op: "scope" });
  for (const warning of session.warnings)
    process.stderr.write(`${YELLOW}[warning] ${warning}${RESET}\n`);
  if (values["service-tier"] === undefined) {
    const savedTier = session.getServiceTier();
    model.serviceTier =
      savedTier && isServiceTier(savedTier) ? savedTier : serviceTier;
  }
  if (resumeArg && values.model === undefined)
    model.id = session.getCurrentModelId();
  const { autoApprove, bypassSandbox } = resolvePermissions(initialPermission);
  const dockerLaunchPermission =
    dockerConnection && !sshSandbox ? initialPermission : undefined;
  const virtualizedAccess = virtualized
    ? resolvePermissions(initialPermission).fileAccess
    : undefined;
  const webAccess = new WebAccess(values["allow-origin"]);
  const semble = createSembleExtension();
  const imageGeneration = createImageGenerationExtension({
    model,
    getSession: () => ctx.session,
    imageModel: values["image-model"],
  });
  const skillsWithoutBrowser = new Map(skills);
  skillsWithoutBrowser.delete(browserSkillId);
  const configuredWorktreeDir =
    values["worktree-dir"] ??
    (process.env.AXIOM_WORKTREE_DIR?.trim() || undefined);
  const liveOutput =
    dockerTerminal?.output ?? new LiveOutput(() => ctx.session.connectedDirs);
  if (bridgeHeadless && !dockerTerminal) liveOutput.setSilent(true);

  const ensureBrowser = async () => {
    if (!ctx.browser) {
      const installDir =
        bundledBrowserDir || path.resolve(homedir(), ".axiom", browserId);
      if (!path.isAbsolute(installDir))
        throw new Error("AXIOM_BROWSER_INSTALL_DIR must be an absolute path.");
      const { createBrowserExtension } = await import("@axiom/harness/browser");
      const enforceNetworkAllowlists = webAccess.forPermission(
        ctx.permission,
      ).enforceNetworkAllowlists;
      ctx.browser = createBrowserExtension({
        installDir,
        origins: browserOrigins,
        enforceNetworkAllowlists,
        allowScripts: allowBrowserScripts,
        ignoreHTTPSErrors: ignoreBrowserHttpsErrors,
        getSessionId: () => ctx.session.header.id,
        imagesEnabled: () => model.supportsImages !== false,
        actionsAllowed: () => isWritablePermission(ctx.permission),
      });
      ctx.browserEnforcesAllowlists = enforceNetworkAllowlists;
    }
    await ctx.browser.extension.check?.();
  };

  const commandOutputCache = new CommandOutputCache();
  const baseTools = createUniversalTools({
    permission: initialPermission,
    webAccess,
    imagesEnabled: model.supportsImages !== false,
    virtualized,
    virtualizedBoundary: isWritablePermission(initialPermission)
      ? undefined
      : virtualizedAccess,
    sandboxOnly: !!sshSandbox && !bypassSandbox,
    commandOutputCache,
  });
  const extensionHost = new ExtensionHost(
    [
      semble,
      imageGeneration,
      {
        id: browserId,
        description: "Browse web pages and local previews with Camoucat",
        defaultEnabled: Boolean(bundledBrowserDir),
        get instructions() {
          return ctx?.browser?.extension.instructions ?? "";
        },
        tools: () => ctx?.browser?.extension.tools() ?? [],
        check: ensureBrowser,
      },
    ],
    baseTools,
  );

  const browserEnabled = () => extensionHost.enabledIds().includes(browserId);
  const withBrowserSelection = (ids: readonly string[]) => {
    if (browserMode === "off") return ids.filter((id) => id !== browserId);
    if (browserMode === "camoucat" && !ids.includes(browserId))
      return [...ids, browserId];
    return ids;
  };
  const requireSkillAvailable = (id: string | undefined) => {
    if (id === browserSkillId && !browserEnabled()) {
      throw new Error(
        `Skill '${id}' requires the browser extension. Start Axiom with --browser camoucat to enable it.`,
      );
    }
  };
  const availableSkills = () =>
    browserEnabled() ? skills : skillsWithoutBrowser;

  const applyWorktreeDir = (target: SessionStore, input: string): string => {
    const resolved = resolveWorktreeDir(target, input);
    sshSandbox?.validateDirectory(resolved);
    if (!dockerTerminal) checkScheduleDirectory(resolved);
    target.setWorktreeDir(resolved);
    return resolved;
  };

  const savedModel = session.getCurrentModelSettings();
  const savedBaseUrl = resumeArg ? savedModel?.baseUrl : undefined;
  if (!baseUrlOverride && savedBaseUrl) {
    if (
      transport &&
      savedBaseUrl.replace(/\/+$/, "") !== baseUrl.replace(/\/+$/, "")
    ) {
      throw new Error(
        "The Docker launcher gateway differs from the saved session. Pass --base-url to select the gateway explicitly.",
      );
    }
    if (!transport) model.baseUrl = savedBaseUrl;
  }
  if (
    configuredWorktreeDir !== undefined &&
    (values["worktree-dir"] !== undefined || !resumeArg)
  ) {
    applyWorktreeDir(session, configuredWorktreeDir);
  }
  const pendingEntry =
    typeof session.header.initialWorktreeBase === "string" &&
    !session
      .getFlowJournal()
      .list()
      .some((snapshot) => snapshot.definition === "worktree");
  if (!sshSession && (pendingEntry || (startWorktree && canAskUser))) {
    prepareWorktreeEntry(
      session,
      startWorktree ? worktreeBaseHint : session.header.initialWorktreeBase,
    );
  }
  const startupWorktree = activeWorktree(session);
  const restoringWorktree = Boolean(
    startupWorktree && resumeArg && !sshSession,
  );
  const savedContext = session.getContextSettings(model);
  if (savedContext) {
    if (
      explicitContextWindow === undefined &&
      savedContext.source !== "fallback"
    )
      model.contextWindowTokens = savedContext.contextWindowTokens;
    if (explicitMaxInput === undefined)
      model.maxInputTokens = savedContext.maxInputTokens;
    if (explicitMaxOutput === undefined)
      model.maxOutputTokens = savedContext.maxOutputTokens;
    if (!values["no-server-compaction"])
      model.supportsServerCompaction = savedContext.supportsServerCompaction;
  }
  validateTokenLimits(
    model.contextWindowTokens,
    model.maxInputTokens,
    model.maxOutputTokens,
  );
  if (session.getCurrentModelId() !== model.id)
    session.appendModelChange(model.id);
  session.discardIncompatibleTurn(model);
  const contextSettingsChanged =
    !savedContext ||
    savedModel?.modelKey !== savedContext.modelKey ||
    savedContext.contextWindowTokens !== model.contextWindowTokens ||
    savedContext.maxInputTokens !== model.maxInputTokens ||
    savedContext.maxOutputTokens !== model.maxOutputTokens ||
    savedContext.supportsServerCompaction !== model.supportsServerCompaction;
  if (contextSettingsChanged)
    session.appendContextSettings(
      model,
      hasManualLimits ? "manual" : (savedContext?.source ?? "fallback"),
    );

  const runtime = createMainRuntime({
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
  });
  ctx = runtime.ctx;

  // Enable requested extensions, restore effort/checkpoint, and initialize scheduler + agent.
  const requestedExtensions = withBrowserSelection(
    values.extension ??
      extensionIdsFromHistory(session.getItems()) ??
      session.initialExtensionIds ??
      extensionHost.defaultIds(),
  );
  for (const id of requestedExtensions) {
    try {
      await extensionHost.setEnabled(id, true);
    } catch (error) {
      if (id === browserId && browserMode === "camoucat") {
        throw new Error(
          `Could not enable --browser camoucat: ${terminalText((error as Error).message)}`,
          { cause: error },
        );
      }
      if (values.extension) throw error;
      const flag =
        id === browserId ? "--browser camoucat" : `--extension ${id}`;
      process.stderr.write(
        `${YELLOW}[warning] Extension '${id}' is unavailable and was disabled: ${(error as Error).message}. After fixing it, enable it with /extension on ${id} or ${flag}.${RESET}\n`,
      );
    }
  }
  requireSkillAvailable(selectedSkill);
  if (bridgeHeadless && !session.getItems().length)
    session.saveInitialExtensionIds(extensionHost.enabledIds());
  if (
    session.getItems().length &&
    JSON.stringify(extensionIdsFromHistory(session.getItems())) !==
      JSON.stringify(extensionHost.enabledIds())
  ) {
    session.closeInterruptedToolCalls({ preserveUserInput: true });
    const { instructions } = extensionHost.snapshot();
    const state = extensionStateItem(extensionHost.enabledIds(), instructions);
    if (session.getPendingUserInputCalls().length)
      ctx.deferredExtensionState = state;
    else
      session.appendItems([{ role: "developer", content: state }], "internal");
  }
  const savedEffort = session.getReasoningEffort();
  const selectedEffort: ReasoningEffort = values.effort
    ? configuredEffort!
    : (savedEffort ?? configuredEffort ?? providerDefaults.reasoningEffort);
  model.reasoningEffort = selectedEffort;
  if (savedEffort !== selectedEffort)
    session.appendReasoningEffort(selectedEffort);
  if (
    session.hasSwitchedModels() &&
    session.getItems().length > 0 &&
    !session.getContextCheckpoint(model) &&
    !session.getRecoverableTurn(model) &&
    session.getPendingUserInputCalls().length === 0
  ) {
    session.closeInterruptedToolCalls({ preserveUserInput: true });
    session.appendContextCheckpoint(
      model,
      "client",
      session.getItems().length,
      portableModelProjection(session.getItems()),
    );
  }

  await runtime.initializeAgentAndSubscriptions();

  if (oneShotTokens.length > 0) {
    await runOneShotMode(ctx);
    return;
  }
  await runInteractiveRepl(ctx);
}
