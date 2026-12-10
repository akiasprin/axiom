/**
 * Browser-safe Bridge protocol types and command catalog.
 * Zero `node:*` dependencies so `@axiom/bridge-web` can import directly.
 */

export const BRIDGE_PROTOCOL_VERSION = 4 as const;

export type MessageOrigin = "tui" | "mobile" | "desktop";

export type BridgePermissionMode =
  "read-only" | "read-write" | "bypass-permissions";

export type BridgeReasoningEffort =
  "none" | "low" | "medium" | "high" | "xhigh" | "max";

export type BridgeServiceTier =
  "none" | "auto" | "default" | "flex" | "fast" | "priority" | "ultrafast";

export type BridgeImageMime =
  "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export type BridgeToolApprovalRequest =
  | {
      kind: "host_command";
      command: string;
      cwd: string;
      justification: string;
      timeoutMs: number;
      callId?: string;
    }
  | {
      kind: "connect_directory";
      directory: string;
      permission: BridgePermissionMode;
      justification: string;
      callId?: string;
    }
  | {
      kind: "worktree_subscription";
      target: string;
      targetLabel: string;
      justification: string;
      timeoutMs: number;
      deadlineAt: number;
      callId?: string;
    };

export interface BridgeUserInputQuestion {
  id: string;
  header: string;
  question: string;
  options: Array<{
    id: string;
    label: string;
    description: string;
    recommended?: boolean;
  }>;
  multiSelect?: boolean;
  presentation?: {
    details?: string;
    actionButtons?: boolean;
    requireSelection?: boolean;
    customLabel?: string;
    cancelLabel?: string;
  };
}

export type BridgeUserInputResult =
  | {
      status: "answered";
      answers: Array<{ id: string; selected: string[]; customText?: string }>;
    }
  | { status: "cancelled" | "unavailable"; reason: string };

export type BridgeSketchNodeKind =
  "outcome" | "fact" | "constraint" | "decision" | "question";

export type BridgeSketchNodeState =
  "confirmed" | "tentative" | "open" | "needs_review" | "superseded";

export type BridgeSketchLinkKind =
  "supports" | "conflicts_with" | "affects" | "depends_on";

export interface BridgeSketchSource {
  item: number;
  kind: "message" | "choice";
  text: string;
}

export interface BridgeSketchNode {
  id: string;
  kind: BridgeSketchNodeKind;
  title: string;
  detail: string;
  status: BridgeSketchNodeState;
  priority?: number;
  sources: BridgeSketchSource[];
}

export interface BridgeSketchLink {
  from: string;
  to: string;
  kind: BridgeSketchLinkKind;
  reason: string;
}

export interface BridgeSketchGraph {
  revision: number;
  summary: string;
  reviewed?: BridgeSketchSource;
  nodes: BridgeSketchNode[];
  links: BridgeSketchLink[];
  changes: {
    addedNodes: string[];
    updatedNodes: string[];
    linksChanged: number;
  };
}

export interface BridgeWorktreeCoordSummary {
  role: "main" | "worktree";
  behindMain?: number;
  mergeStatus?: "up_to_date" | "clean" | "conflict";
  previewError?: string;
  conflictFiles?: string[];
  dirtyOverlap?: string[];
  pathOverlaps: number;
  pendingReadyForMain: number;
  pendingTotal: number;
  subscribedCount: number;
  declinedCount: number;
  subscriptions: string[];
  declined: string[];
}

export interface BridgeWorktreePresentation {
  id: string;
  revision: number;
  stage: "setup" | "work" | "exit";
  status: "active" | "checking" | "waiting" | "paused" | "blocked";
  summary: string;
  repository: string;
  directory: string;
  customDirectory: boolean;
  checkout?: string;
  branch?: string;
  base?: string;
  baseCommit?: string;
  question?: string;
  primaryAction: {
    id: "ready" | "resume" | "finish" | "review" | "status" | "busy";
    label: string;
  };
  actions: ("status" | "changes" | "discard")[];
  blockedReason?: string;
  changes?: {
    files: number;
    added: number;
    removed: number;
    localCommits?: number;
  };
  coordination?: BridgeWorktreeCoordSummary;
}

export interface BridgeSlashCommandSpec {
  name: string;
  usage: string;
  description: string;
}

export const bridgeSlashCommands: BridgeSlashCommandSpec[] = [
  { name: "status", usage: "/status", description: "Show session status" },
  {
    name: "fast",
    usage: "/fast [on|off|ultra|status]",
    description: "Set or check the service tier",
  },
  {
    name: "effort",
    usage: "/effort [level]",
    description: "Set or check reasoning effort",
  },
  {
    name: "permission",
    usage: "/permission [read-only|read-write|bypass-permissions]",
    description: "Show or change the session permission",
  },
  {
    name: "models",
    usage: "/models [full-model-id]",
    description: "Choose a model or switch by full ID",
  },
  {
    name: "extension",
    usage: "/extension [list | on image-generation | off image-generation]",
    description: "List extensions or toggle image generation",
  },
  {
    name: "tasks",
    usage: "/tasks",
    description: "Show the plan, graphs, and active tools",
  },
  { name: "plan", usage: "/plan", description: "Show the session plan" },
  {
    name: "sketch",
    usage: "/sketch [off|graph]",
    description: "Enter or exit Sketch mode, or browse the decision graph",
  },
  {
    name: "graphs",
    usage: "/graphs [resume <id>]",
    description: "Show or resume task graphs",
  },
  {
    name: "rename",
    usage: "/rename <title>",
    description: "Rename the session",
  },
  {
    name: "retry",
    usage: "/retry",
    description: "Retry an interrupted turn",
  },
  {
    name: "worktree",
    usage:
      "/worktree [ref | status | changes | sync | ready [summary] | sub <target> | unsub <target> | inbox | accept [id] | notify <id|*> <text> | branch <name> | undo | dir [path|reset] | discard]",
    description:
      "Enter an isolated worktree and coordinate designs, sync, and integration with main and peer sessions",
  },
  {
    name: "forward",
    usage: "/forward [tcp|udp <container-port> [host-port] [lan]]",
    description:
      "List Docker port forwards or open one. Use /forward lan <id> on|off to toggle LAN.",
  },
  {
    name: "unforward",
    usage: "/unforward <id>",
    description: "Close a Docker port forward",
  },
  {
    name: "rewind",
    usage: "/rewind <number|last>",
    description: "Rewind to a user message",
  },
  { name: "new", usage: "/new", description: "Open the new session form" },
  {
    name: "sessions",
    usage: "/sessions",
    description: "Open the session list",
  },
  { name: "help", usage: "/help", description: "Show Bridge commands" },
];

export interface BridgeSlashCommandResult {
  output: string;
  permissions?: readonly string[];
  models?: string[];
  sketch?: BridgeSketchSnapshot;
}

export interface BridgeAttachmentMeta {
  id: string;
  name: string;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
}

export interface BridgeToolPreview {
  kind: "diff" | "read" | "exec" | "tool";
  hunk?: string;
  add?: number;
  del?: number;
  lines?: Array<{
    kind: "ctx" | "add" | "del";
    lineNumber?: number;
    text: string;
  }>;
  text?: string;
  input?: string;
  output?: string;
  outputTruncated?: boolean;
}

export interface BridgeToolCallItem {
  callId: string;
  tool: string;
  target: string;
  status: "running" | "ok" | "error";
  meta?: string;
  durationMs?: number;
  preview?: BridgeToolPreview;
  imagePreview?: { index: number; attachment: BridgeAttachmentMeta };
  attachments?: BridgeAttachmentMeta[];
}

export type BridgeEntry =
  | {
      id: string;
      kind: "user";
      clientMsgId?: string;
      origin: MessageOrigin;
      ts: string;
      text: string;
      attachments?: BridgeAttachmentMeta[];
    }
  | {
      id: string;
      kind: "agent";
      ts: string;
      text: string;
      attachments?: BridgeAttachmentMeta[];
      /** Journal request identity, never a client-provided workspace path. */
      requestId?: string;
      streaming?: boolean;
      interrupted?: boolean;
    }
  | {
      id: string;
      kind: "reasoning";
      reasoningKind: "text" | "summary";
      ts: string;
      text: string;
      streaming?: boolean;
      interrupted?: boolean;
    }
  | {
      id: string;
      kind: "tools";
      ts: string;
      summary: string;
      items: BridgeToolCallItem[];
    }
  | {
      id: string;
      kind: "notice";
      ts: string;
      kicker: string;
      label?: string;
      title: string;
      meta?: string;
      tone?: "resolved" | "denied" | "neutral";
    };

export type BridgeInteraction = {
  /** Last transcript entry when requested, or null if the transcript was empty. */
  afterEntryId?: string | null;
} & (
  | {
      kind: "approval";
      callId: string;
      ts: string;
      request: BridgeToolApprovalRequest;
      status: "pending" | "approved" | "denied";
      resolvedBy?: string;
      resolvedAt?: string;
    }
  | {
      kind: "question";
      callId: string;
      ts: string;
      questions: readonly BridgeUserInputQuestion[];
      status: "pending" | "answered" | "cancelled";
      result?: BridgeUserInputResult;
      resolvedBy?: string;
      resolvedAt?: string;
    }
);

export interface BridgeQueuedMessage {
  id: string;
  clientMsgId?: string;
  text: string;
  origin: MessageOrigin;
  ts: string;
  attachments?: BridgeAttachmentMeta[];
}

export type BridgeRuntime = "local" | "docker";

export interface BridgeSessionRecord {
  version: typeof BRIDGE_PROTOCOL_VERSION;
  ownerId: string;
  sessionId: string;
  title: string;
  workspace: string;
  repository?: string;
  runtime: BridgeRuntime;
  branch?: string;
  model: string;
  permission: BridgePermissionMode;
  tuiAttached: boolean;
  headless: boolean;
  pid: number;
  socketPath: string;
  attachSocketPath?: string;
  startedAt: string;
}

export interface BridgeSessionSummary {
  id: string;
  ownerId?: string;
  title: string;
  workspace: string;
  repository?: string;
  worktreeRole?: "main" | "worktree";
  runtime: BridgeRuntime;
  branch?: string;
  docket?: BridgeDocketSnapshot;
  coordination?: BridgeWorktreeCoordSummary;
  model: string;
  permission: BridgePermissionMode;
  live: boolean;
  tuiAttached: boolean;
  running: boolean;
  pendingCount: number;
  preview: string;
  updatedAt: string;
}

export interface BridgeRunFailure {
  reason:
    | "provider_error"
    | "empty_response"
    | "verification_failed"
    | "max_turns"
    | "error";
  message: string;
}

export interface BridgePlanStep {
  step: string;
  status: "pending" | "in_progress" | "completed";
}

export interface BridgePlanSnapshot {
  revision: number;
  steps: BridgePlanStep[];
  explanation?: string;
  updatedAt: string;
}

export interface BridgeTelemetry {
  inputTokens?: number;
  contextWindow?: number;
  exact?: boolean;
  outputRate?: number;
  /** Older hosts send transient summaries instead of reasoning entries. */
  reasoningSummary?: string;
}

export interface BridgeTaskGraphBlocker {
  id: string;
  question: string;
  status: "needs_reply" | "answered" | "queued" | "unconfirmed" | "unanswered";
  /** When the host first saw this question. Absent for questions that were already open when the host started. */
  askedAt?: string;
}

/** One tool call by a running child, summarized for display. */
export interface BridgeTaskGraphActivity {
  /** ISO time the child started the call. */
  at: string;
  kind: "exec" | "read" | "edit" | "search" | "check" | "ask" | "other";
  /** One line, such as the `exec_command` purpose or the files read. */
  text: string;
}

export interface BridgeTaskGraphMessage {
  id: string;
  status: "queued" | "delivered" | "undelivered" | "unconfirmed";
  preview?: string;
  replyTo?: Pick<BridgeTaskGraphBlocker, "id" | "question">;
  previousAttempt?: boolean;
}

export interface BridgeTaskGraphEvidence {
  artifacts: Array<{ path: string; revision: string }>;
  checks: Array<{ command: string; cwd: string; exitCode: number }>;
}

export interface BridgeTaskGraphNode {
  id: string;
  label: string;
  goal?: string;
  status:
    "blocked" | "ready" | "running" | "completed" | "failed" | "cancelled";
  dependsOn: string[];
  deliverable?: string;
  inputs?: string[];
  writeScope?: string[];
  acceptance?: string[];
  verification?: string[];
  requiredArtifacts?: string[];
  requiredChecks?: Array<{ command: string; cwd?: string }>;
  retryId?: string;
  previousError?: string;
  blocker?: BridgeTaskGraphBlocker;
  messages?: BridgeTaskGraphMessage[];
  evidence?: BridgeTaskGraphEvidence;
  summary?: string;
  /** The stored summary omits the end of the child's answer. */
  resultTruncated?: boolean;
  error?: string;
  /** ISO time the current attempt started running. */
  startedAt?: string;
  /** ISO time the current attempt settled. */
  finishedAt?: string;
  /** File name of the child transcript for the current attempt. */
  transcript?: string;
  /** Live only: the latest tool calls of the current attempt, oldest first. */
  activity?: BridgeTaskGraphActivity[];
  /** Live only: tool calls made by the current attempt. */
  toolCalls?: number;
  /** Live only: model requests made by the current attempt. */
  modelRequests?: number;
  /** Completed child turns and their output token count for this attempt. */
  turns?: number;
  outputTokens?: number;
  /** Live only: the model the child runs on. */
  model?: string;
}

export interface BridgeTaskGraphSnapshot {
  id: string;
  status: "running" | "paused" | "completed" | "failed" | "cancelled";
  createdAt?: string;
  revision?: number;
  persistenceError?: string;
  /** How many tasks the scheduler runs at the same time. */
  slots?: number;
  nodes: BridgeTaskGraphNode[];
}

export interface BridgeSessionSettings {
  title: string;
  model: string;
  serviceTier?: BridgeServiceTier;
  reasoningEffort?: BridgeReasoningEffort;
  /** Optional when receiving settings from an older host. */
  permission?: BridgePermissionMode;
}

export interface BridgeSketchSnapshot {
  active: boolean;
  graph: BridgeSketchGraph;
}

export interface BridgeDocketSnapshot {
  /** Hosts predating structured worktree actions only supply the text fields. */
  presentation?: BridgeWorktreePresentation;
  title: string;
  stage: string;
  status: string;
  detail?: string;
}

export interface BridgeSnapshot extends BridgeSessionSettings {
  version: typeof BRIDGE_PROTOCOL_VERSION;
  ownerId: string;
  sessionId: string;
  workspace: string;
  repository?: string;
  worktreeRole?: "main" | "worktree";
  /** Added by the gateway for live and historical sessions. */
  runtime?: BridgeRuntime;
  branch?: string;
  permission: BridgePermissionMode;
  tuiAttached: boolean;
  running: boolean;
  failure?: BridgeRunFailure;
  plan?: BridgePlanSnapshot;
  telemetry?: BridgeTelemetry;
  graphs?: BridgeTaskGraphSnapshot[];
  sketch?: BridgeSketchSnapshot;
  docket?: BridgeDocketSnapshot;
  coordination?: BridgeWorktreeCoordSummary;
  seq: number;
  entries: BridgeEntry[];
  /** Set by the HTTP snapshot endpoint when it omits earlier entries. */
  hasEarlierEntries?: true;
  interactions: BridgeInteraction[];
  queued: BridgeQueuedMessage[];
}

export type SyncEnvelopePayload =
  | { type: "entry"; entry: BridgeEntry; beforeEntryId?: string }
  | { type: "text_delta"; entryId: string; delta: string }
  | { type: "reply_interrupted"; entryId: string }
  | { type: "interaction"; interaction: BridgeInteraction }
  | { type: "mailbox"; queued: BridgeQueuedMessage[] }
  | { type: "plan"; plan: BridgePlanSnapshot | null }
  | { type: "telemetry"; telemetry: BridgeTelemetry }
  | { type: "graphs"; graphs: BridgeTaskGraphSnapshot[] }
  | { type: "sketch"; sketch: BridgeSketchSnapshot }
  | { type: "docket"; docket: BridgeDocketSnapshot | null }
  | { type: "coordination"; coordination: BridgeWorktreeCoordSummary | null }
  | { type: "session_settings"; settings: BridgeSessionSettings }
  | {
      type: "run";
      running: boolean;
      title?: string;
      failure?: BridgeRunFailure;
    }
  | { type: "tui_attached"; tuiAttached: boolean }
  | { type: "resync_required"; reason: string; sessionId?: string };

export type SyncEnvelope = SyncEnvelopePayload & {
  seq: number;
  ownerId: string;
};

export interface BridgeWorktreeChangedFile {
  path: string;
  kind: "created" | "modified" | "deleted";
  added: number | null;
  removed: number | null;
}

export interface BridgeWorktreeChangesPayload {
  snapshot: string;
  files: BridgeWorktreeChangedFile[];
}

export interface BridgeWorktreePatchPayload {
  patch: string;
  truncated: boolean;
}

export type BridgeSessionFileKind =
  "markdown" | "code" | "text" | "image" | "html" | "pdf" | "media" | "other";

/**
 * `missing`: the reply's location resolves, but no file is there now.
 * `too_large`: over Bridge's size limit for this kind of link.
 * `unavailable`: the original workspace can no longer be verified or read.
 */
export type BridgeSessionFileStatus =
  "available" | "missing" | "too_large" | "unavailable";

/** A single reply's link to a file, with optional line range or section anchor. */
export interface BridgeSessionFileReference {
  entryId: string;
  src: string;
  ts: string;
  /** 1-based starting line when the link targets lines (`:42`, `:42-50`, `#L42`). */
  line?: number;
  /** 1-based inclusive ending line when the link targets a multi-line range. */
  endLine?: number;
  /** Markdown heading or anchor fragment when the link targets a section. */
  fragment?: string;
}

/** A file the conversation's replies link to or show, once per resolved file. */
export interface BridgeSessionFile {
  /** Stable for the same file within a session. */
  id: string;
  name: string;
  /** The folder inside `location`, or "" at its top. */
  folder: string;
  /** The workspace, worktree or session folder that holds the file. */
  location: string;
  kind: BridgeSessionFileKind;
  status: BridgeSessionFileStatus;
  bytes?: number;
  /**
   * The latest reply that declares it. Open it through that reply:
   * `file` and `media` use `src` with the entry routes, `attachment` is an
   * attachment id.
   */
  entryId: string;
  src: string;
  via: "file" | "media" | "attachment";
  ts: string;
  /** How many replies declare it. */
  mentions: number;
  /** Distinct references across replies (most recent first) for bidirectional jump. */
  references?: BridgeSessionFileReference[];
}

export interface BridgeSessionFilesPayload {
  /** Most recently mentioned first. */
  files: BridgeSessionFile[];
  /** Older files were left out. */
  truncated?: true;
}
