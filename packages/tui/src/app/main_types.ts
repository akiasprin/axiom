import type readline from "node:readline/promises";
import type { Readable } from "node:stream";
import type {
  GatewayModelSpecs,
  InputContent,
  ModelConfig,
  PermissionMode,
  ServerToolDefinition,
  ServiceTier,
  UserInputQuestion,
} from "@axiom/core";
import type {
  Agent,
  AgentRunResult,
  ConversationHistoryEntry,
  ConversationToolActivity,
  ExtensionHost,
  MessageMailbox,
  SessionStore,
  TaskGraphScheduler,
  TaskGraphSnapshot,
  WorktreeCoordinator,
  activeWorktree,
  createImageGenerationExtension,
  createSembleExtension,
  loadBuiltinSkills,
  readSketchGraph,
} from "@axiom/harness";
import type { SharedBroadcast } from "@axiom/harness/broadcast";
import type {
  ScheduleClient,
  ScheduledPromptOrigin,
} from "@axiom/harness/schedules";
import type {
  CommandJobs,
  CommandOutputCache,
  WebAccess,
  createUniversalTools,
} from "@axiom/harness/tools";
import type { DockerGuestTerminal } from "../docker/docker_terminal.ts";
import type { attachConsoleSubscriber } from "../terminal/console_subscriber.ts";
import type {
  FocusTranscript,
  createChildTranscriptReader,
} from "../terminal/focus_transcript.ts";
import type { DraftSubmission, ImageDraft } from "../terminal/image_input.ts";
import type {
  InteractiveInputOptions,
  InteractiveTerminal,
  LiveOutput,
} from "../terminal/interactive_input.ts";
import type { ModelPerformanceHistory } from "../terminal/model_performance.ts";
import type { RunStatus } from "../terminal/run_status.ts";
import type { BridgeQueuedMessage } from "../../../bridge/src/protocol.ts";
import type { parseCliArgs } from "./args.ts";
import type { ResumableSessionItem } from "./attach_resume.ts";
import type { BridgeHost } from "./bridge_host.ts";
import type { AttachTerminalHost } from "./tui_attach.ts";

/** Every interactive command name; used to tell a typo or bad arguments from a prompt. */
export const slashCommandNames = new Set([
  "exit",
  "quit",
  "help",
  "connect",
  "status",
  "tasks",
  "plan",
  "sketch",
  "graph",
  "graphs",
  "models",
  "effort",
  "permission",
  "fast",
  "extension",
  "skills",
  "sessions",
  "rename",
  "retry",
  "worktree",
  "bridge",
  "rewind",
  "new",
  "broadcast",
  "inbox",
  "schedule",
]);

export const browserId = "browser-camoucat";
export const browserSkillId = `builtin/${browserId}`;

export type CliResource = { close(): void | Promise<void> };

export interface SshSandbox {
  input: Readable;
  interactive: boolean;
  signal: AbortSignal;
  validateDirectory: (directory: string) => void;
}

export type PromptDraft = DraftSubmission | { submissionId: number };

export type RemotePrompt = Pick<
  BridgeQueuedMessage,
  "clientMsgId" | "text" | "origin" | "attachments"
>;

export type ParsedCliArgs = ReturnType<typeof parseCliArgs>;

export interface LaunchConfig {
  values: ParsedCliArgs["values"];
  tokens: ParsedCliArgs["tokens"];
  chooseResume: boolean;
  chooseWorktree: boolean;
  oneShotTokens: ParsedCliArgs["oneShotTokens"];
  startWorktree: boolean;
  worktreeBaseHint: string | undefined;
  allowBrowserScripts: boolean;
  ignoreBrowserHttpsErrors: boolean;
  browserMode: "camoucat" | "off" | undefined;
  browserOrigins: string[] | undefined;
  skills: ReturnType<typeof loadBuiltinSkills>;
  selectedSkill: string | undefined;
  serverTools: ServerToolDefinition[];
  requestedPermission: PermissionMode | undefined;
  launchPermission: PermissionMode;
  modelTransport: "http" | "websocket";
  isHostCli: boolean;
  canAutoAttach: boolean;
  preselectedLocalSession: ResumableSessionItem | undefined;
  collectAttachIgnoredFlags: () => string[];
}

export type BrowserExtensionInstance = ReturnType<
  typeof import("@axiom/harness/browser").createBrowserExtension
>;

export interface PlainInputState {
  rl: ReturnType<typeof readline.createInterface> | null;
  eof: boolean;
  lines: string[];
  waiters: Array<(line: string | null) => void>;
}

export interface MainContext {
  readonly launch: LaunchConfig;
  readonly sshSandbox: SshSandbox | undefined;
  readonly track: <T extends CliResource>(resource: T) => T;
  readonly virtualized: boolean;
  readonly dockerTransport: boolean;
  readonly sshContainer: boolean;
  readonly sshSession: boolean;
  readonly dockerConnection: DockerGuestTerminal | null;
  readonly dockerTerminal: DockerGuestTerminal | null;
  readonly requestPort: DockerGuestTerminal["requestPort"] | undefined;
  readonly plainInput: Readable;
  readonly subagentSlots: number;
  readonly graphNotify: boolean;
  readonly transport: DockerGuestTerminal["modelTransport"] | undefined;
  readonly baseUrl: string;
  readonly baseUrlOverride: string | undefined;
  readonly serviceTier: ServiceTier;
  readonly contextWindowTokens: number | undefined;
  readonly maxInputTokens: number | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly hasManualLimits: boolean;
  readonly modelPerformance: ModelPerformanceHistory;
  readonly model: ModelConfig;
  readonly modelLookupAbort: AbortController;
  readonly bridgeHeadless: boolean;
  bridgeEnabled: boolean;
  readonly bridgeIdleMs: number | undefined;
  readonly canAskUser: boolean;
  readonly dockerLaunchPermission: PermissionMode | undefined;
  readonly availablePermissions: readonly string[];
  readonly webAccess: WebAccess;
  readonly extensionHost: ExtensionHost;
  readonly semble: ReturnType<typeof createSembleExtension>;
  readonly imageGeneration: ReturnType<typeof createImageGenerationExtension>;
  readonly managedExecEnabled: boolean;
  readonly configuredWorktreeDir: string | undefined;
  readonly startWorktree: boolean;
  readonly worktreeBaseHint: string | undefined;
  readonly startupWorktree: ReturnType<typeof activeWorktree>;
  readonly restoringWorktree: boolean;
  readonly resumeArg: string | undefined;
  readonly liveOutput: LiveOutput;
  readonly runStatus: RunStatus;
  readonly runState: { activeAbort: AbortController | null };
  readonly exitRequested: Promise<void>;
  readonly escInterruption: Error;
  readonly mailbox: MessageMailbox<{
    draft?: PromptDraft;
    remote?: RemotePrompt;
    planning: boolean;
  }>;
  readonly worktreeExit: AbortController;
  readonly piped: { outcome: "ok" | "failed" | "cancelled" };
  readonly enteredWorktreeIds: Set<string>;
  readonly graphSnapshots: Map<string, TaskGraphSnapshot>;
  readonly readChildTranscript: ReturnType<typeof createChildTranscriptReader>;
  readonly readMainTranscript: ReturnType<typeof createChildTranscriptReader>;
  readonly plain: PlainInputState;

  // Mutable runtime state
  connectedDirs: string[];
  session: SessionStore;
  permission: PermissionMode;
  autoApprove: boolean;
  bypassSandbox: boolean;
  browser: BrowserExtensionInstance | undefined;
  browserEnforcesAllowlists: boolean | undefined;
  deferredExtensionState: string | null;
  taskScheduler: TaskGraphScheduler;
  bridgeHost: BridgeHost | undefined;
  bridgeMailboxWired?: boolean;
  commandJobs: CommandJobs | undefined;
  commandOutputCache: CommandOutputCache;
  rootTools: ReturnType<typeof createUniversalTools>;
  customInstructions: string | undefined;
  agent: Agent;
  broadcast: SharedBroadcast | undefined;
  coordBroadcast: SharedBroadcast | undefined;
  worktreeCoordinator: WorktreeCoordinator | undefined;
  worktreeCoordinatorSession: SessionStore | undefined;
  childConversation:
    { record: FocusTranscript; output: LiveOutput } | undefined;
  interactive:
    InteractiveTerminal | DockerGuestTerminal | AttachTerminalHost | null;
  attachHost: AttachTerminalHost | null;
  interactiveOptions: InteractiveInputOptions | undefined;
  notifyAttachChange: (() => void) | null;
  consoleSubscriber: ReturnType<typeof attachConsoleSubscriber>;
  unsubscribeStatus: () => void;
  unsubscribeGraphs: () => void;
  unsubscribeSettled: () => void;
  unsubscribeCommands: () => void;
  unsubscribeSchedules: (() => void) | undefined;
  agentOutdated: boolean;
  activeRun: Promise<void> | null;
  activeRunAcceptsQueue: boolean;
  planningMode: boolean;
  retryingPlanningTurn: boolean;
  activeScheduledPrompt: ScheduledPromptOrigin | undefined;
  scheduleClient: ScheduleClient | undefined;
  scheduleSessionId: string | undefined;
  scheduleDue: boolean;
  scheduleDispatch: Promise<void> | undefined;
  worktreeCommand: Promise<void> | undefined;
  worktreeProgress: string | undefined;
  worktreeStarting: boolean;
  changingRoot: boolean;
  oneShotRunning: boolean;
  saving: boolean;
  closing: boolean;
  terminating: boolean;
  gracefulInputEnd: boolean;
  autoContinue: boolean;
  sessionCommandRunning: boolean;
  draft: ImageDraft;
  prefill: string;
  sendingNotice:
    { text: string; remaining: number; expiresAt: number } | undefined;
  automaticGraphRuns: number;
  modelLookupGeneration: number;
  pendingSpecs: {
    id: string;
    baseUrl: string;
    specs: GatewayModelSpecs;
  } | null;

  // Core helper callbacks
  closeBrowser: () => Promise<void>;
  closeNativeSocket: () => void;
  closeBroadcast: () => void;
  createBaseTools: (
    commandJobs?: CommandJobs,
  ) => ReturnType<typeof createUniversalTools>;
  ensureBrowser: () => Promise<void>;
  browserEnabled: () => boolean;
  withBrowserSelection: (ids: readonly string[]) => readonly string[];
  requireSkillAvailable: (id: string | undefined) => void;
  availableSkills: () => ReturnType<typeof loadBuiltinSkills>;
  applyWorktreeDir: (target: SessionStore, input: string) => string;
  taskCheckout: (current: SessionStore) => string | undefined;
  worktreeWritersBusy: (jobs?: CommandJobs) => boolean;
  makeRegistry: (current: SessionStore) => {
    registry: ReturnType<ExtensionHost["snapshot"]>["registry"];
    instructions: string;
  };
  refreshSketchDiagram: (
    owner: SessionStore,
    graph?: ReturnType<typeof readSketchGraph>,
  ) => Promise<void>;
  createRecoveryCallback: (owner: SessionStore) => () => Promise<void>;
  openBroadcast: (current: SessionStore) => Promise<SharedBroadcast>;
  ensureWorktreeCoordinator: (
    current?: SessionStore,
  ) => Promise<WorktreeCoordinator | undefined>;
  childTranscript: (
    graphId: string,
    taskId: string,
    retryId?: string,
  ) => FocusTranscript | undefined;
  toolHistory: (transcript: () => FocusTranscript | undefined) => {
    list: () => string[];
    detail: (index: number, formatted: boolean) => Promise<string[]>;
  };
  conversationHistory: () => ReturnType<SessionStore["getConversationHistory"]>;
  writeConversationEntry: (entry: ConversationHistoryEntry) => void;
  writeConversationHistory: (
    history: readonly (ConversationHistoryEntry | ConversationToolActivity)[],
  ) => void;
  waitForAttachChange: () => Promise<void>;
  remoteTerminal: () => DockerGuestTerminal | AttachTerminalHost | null;
  graphNotices: () => {
    finished: Array<[string, string]>;
    blockers: ReturnType<TaskGraphScheduler["pendingBlockers"]>;
  };
  appendGraphNotices: (
    notices: ReturnType<MainContext["graphNotices"]>,
  ) => void;
  replaceScheduler: () => void;
  graphLines: (width: number) => string[];
  replaceAgent: (rebindSession?: boolean) => void;
  replaceCommandJobs: () => Promise<void>;
  sessionPath: () => string;
  stopModelLookup: () => void;
  beginSaving: () => void;
  waitForGraphs: () => Promise<void>;
  finishSaving: () => Promise<void>;
  flushSpecs: () => void;
  refreshSpecs: () => void;
  restoreModel: () => void;
  contextWindowLabel: () => string;
  permissionLabel: () => string;
  refreshBrowser: () => Promise<{ note?: string } | undefined>;
  rebuildTools: () => void;
  updateSendingNotice: (count: number) => void;
  clearPendingSendNotice: () => void;
  askPlain: (prompt: string) => Promise<string | null>;
  interruptRun: (source?: string) => boolean;
  requestExit: () => void;
  onSigInt: () => void;
  onTerminate: (signal: NodeJS.Signals) => void;
  showUserMessage: (
    content: InputContent,
    scheduledPrompt?: ScheduledPromptOrigin,
  ) => void;
  reportDroppedQueue: (reason: string) => void;
  recordPipedOutcome: (
    stopReason: AgentRunResult["stopReason"] | "error",
  ) => void;
  recordBridgePrompt: (
    prompt: InputContent,
    remote?: RemotePrompt,
    queued?: Pick<BridgeQueuedMessage, "id" | "ts">,
  ) => void;
  requestTerminalUserInput: (
    terminal: Pick<InteractiveTerminal, "requestUserInput">,
    questions: readonly UserInputQuestion[],
    signal?: AbortSignal,
  ) => ReturnType<InteractiveTerminal["requestUserInput"]>;
}
