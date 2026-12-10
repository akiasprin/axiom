import type {
  ContentPart,
  InputContent,
  PermissionMode,
  ServiceTier,
  ToolApprovalRequest,
  UserInputQuestion,
  UserInputResult,
} from "@axiom/core";
import type {
  Agent,
  AgentRunResult,
  SessionStore,
  WorktreeChanges,
} from "@axiom/harness";
import { bridgeDefaults, toolDefaults } from "@axiom/settings";
import type {
  BridgeAttachmentPayload,
  BridgeDocketSnapshot,
  BridgeEntry,
  BridgeInteraction,
  BridgeIpcMessage,
  BridgeIpcRequest,
  BridgeQueuedMessage,
  BridgeRunFailure,
  BridgeSketchSnapshot,
  BridgeSlashCommandResult,
  BridgeToolCallItem,
  BridgeToolPreview,
  BridgeWorktreeCoordSummary,
  MessageOrigin,
} from "../../../bridge/src/protocol.ts";
import { terminalText } from "../terminal/tool_activity.ts";

export interface BridgeDeliverQueuedResult {
  delivered: boolean;
  reason?: string;
}

export interface BridgeHostCallbacks {
  onRemotePrompt: (
    content: InputContent,
    origin: MessageOrigin,
    meta: Pick<BridgeQueuedMessage, "clientMsgId" | "text" | "attachments">,
  ) => void;
  onSlashCommand?: (
    text: string,
    requestId: string,
  ) => Promise<BridgeSlashCommandResult>;
  onWithdrawQueued?: (msgId: string) => boolean;
  onDeliverQueuedNow?: () => BridgeDeliverQueuedResult | void;
  onStopRun: () => boolean;
  getWorktreeChanges?: () => Promise<WorktreeChanges | undefined>;
  onIdleExit?: () => void;
  getSketch?: () => BridgeSketchSnapshot;
  getDocket?: () => BridgeDocketSnapshot | undefined;
  getCoordination?: () => BridgeWorktreeCoordSummary | undefined;
}

export interface BridgeLocalInteractionHandlers {
  requestApproval?: (
    req: ToolApprovalRequest,
    sig: AbortSignal,
  ) => Promise<boolean>;
  requestUserInput?: (
    qs: readonly UserInputQuestion[],
    sig: AbortSignal,
  ) => Promise<UserInputResult>;
}

export interface BridgeHostOptions {
  session: SessionStore;
  agent: Agent;
  modelId: string;
  serviceTier?: ServiceTier;
  tuiAttached: boolean;
  headless: boolean;
  attachSocketPath?: string;
  idleMs?: number;
  bridgeDir?: string;
  callbacks: BridgeHostCallbacks;
}

export interface PendingInteractionEntry<
  TInteraction extends BridgeInteraction,
  TResult,
  TAsk,
> {
  interaction: TInteraction;
  resolve: (result: TResult, actor: string) => void;
  attachLocal: (localAsk: TAsk) => void;
  detachLocal: () => void;
}

export type PendingApprovalEntry = PendingInteractionEntry<
  Extract<BridgeInteraction, { kind: "approval" }>,
  boolean,
  (req: ToolApprovalRequest, sig: AbortSignal) => Promise<boolean>
>;

export type PendingQuestionEntry = PendingInteractionEntry<
  Extract<BridgeInteraction, { kind: "question" }>,
  UserInputResult,
  (
    qs: readonly UserInputQuestion[],
    sig: AbortSignal,
  ) => Promise<UserInputResult>
>;

export interface BridgeExternalTransport {
  register: (payload: {
    ownerId: string;
    sessionId: string;
    title: string;
    model: string;
    permission: PermissionMode;
    tuiAttached: boolean;
    headless: boolean;
  }) => void;
  setTuiAttached?: (attached: boolean) => void;
  updateSession?: (update: {
    sessionId: string;
    title: string;
    model: string;
    permission?: PermissionMode;
  }) => void;
  send: (message: BridgeIpcMessage, clientId?: string) => void;
  onRequest: (
    handler: (clientId: string, req: BridgeIpcRequest) => void,
  ) => () => void;
}

export type BridgeToolsEntry = Extract<BridgeEntry, { kind: "tools" }>;

export function arbitrateDualDeviceInteraction<
  TInteraction extends BridgeInteraction,
  TResult,
  TAsk extends (signal: AbortSignal) => Promise<TResult>,
>(params: {
  callId: string;
  interaction: TInteraction;
  pendingMap: Map<string, PendingInteractionEntry<TInteraction, TResult, TAsk>>;
  signal: AbortSignal | undefined;
  cancelledResult: TResult;
  effectiveLocalAsk: TAsk | undefined;
  applyResolution: (
    interaction: TInteraction,
    result: TResult,
    actor: string,
  ) => void;
  onStart: () => void;
  onFinish: (interaction: TInteraction) => void;
}): Promise<TResult> {
  params.onStart();
  let currentLocalAbort: AbortController | null = null;
  const detachLocal = () => {
    const controller = currentLocalAbort;
    currentLocalAbort = null;
    controller?.abort(new Error("TUI detached"));
  };

  return new Promise<TResult>((resolve) => {
    const onOuterAbort = () => finish(params.cancelledResult, "Cancelled");
    const finish = (result: TResult, actor: string) => {
      if (!params.pendingMap.has(params.callId)) return;
      params.pendingMap.delete(params.callId);
      params.signal?.removeEventListener("abort", onOuterAbort);
      detachLocal();
      params.applyResolution(params.interaction, result, actor);
      params.onFinish(params.interaction);
      resolve(result);
    };

    const attachLocal = (ask: TAsk) => {
      detachLocal();
      const localAbort = new AbortController();
      currentLocalAbort = localAbort;
      void ask(localAbort.signal).then(
        (result) => {
          if (!localAbort.signal.aborted) finish(result, "Mac TUI");
        },
        () => {
          // Do not silently swallow local TUI error as user cancel if remote can still answer.
          if (params.signal?.aborted)
            finish(params.cancelledResult, "Cancelled");
        },
      );
    };

    params.pendingMap.set(params.callId, {
      interaction: params.interaction,
      resolve: finish,
      attachLocal,
      detachLocal,
    });

    if (params.signal?.aborted) {
      finish(params.cancelledResult, "Cancelled");
      return;
    }
    params.signal?.addEventListener("abort", onOuterAbort, { once: true });

    if (params.effectiveLocalAsk) attachLocal(params.effectiveLocalAsk);
  });
}

export function buildInputContent(
  text: string,
  attachments?: BridgeAttachmentPayload[],
): InputContent {
  if (!attachments?.length) return text;
  const parts: ContentPart[] = [];
  if (text.trim()) parts.push({ kind: "text", text });
  for (const att of attachments) {
    parts.push({
      kind: "image",
      mimeType: att.mimeType,
      payload: { kind: "inline", encoding: "base64", data: att.base64 },
      detail: "auto",
    });
  }
  return parts;
}

export function formatToolsSummary(
  items: readonly BridgeToolCallItem[],
): string {
  const total = items.length;
  const running = items.filter((i) => i.status === "running").length;
  const errors = items.filter((i) => i.status === "error").length;
  if (running > 0) {
    if (total === 1) return `Running ${items[0]!.tool}...`;
    return `Running tools (${total - running}/${total})`;
  }
  const completed = `Completed ${total} tool call${total === 1 ? "" : "s"}`;
  return errors > 0 ? `${completed} (${errors} failed)` : completed;
}

export function clipPreviewText(
  text: string,
  maxChars: number = bridgeDefaults.previews.toolChars,
): string {
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}\n… [truncated ${text.length - maxChars} chars]`
    : text;
}

export function buildStartPreview(
  tool: string,
  args: Record<string, unknown>,
): BridgeToolPreview {
  if (tool === "edit") {
    const fileRequests = Array.isArray(args.files) ? args.files : [args];
    const isBatch = fileRequests.length > 1;
    const {
      editFiles,
      batchEditsPerFile,
      singleFileEdits,
      batchEditLines,
      singleFileEditLines,
    } = bridgeDefaults.previews;
    const files: Array<Record<string, unknown>> = fileRequests
      .slice(0, editFiles)
      .filter((file) => file && typeof file === "object");
    const lines: Array<{ kind: "ctx" | "add" | "del"; text: string }> = [];
    let add = 0;
    let del = 0;
    for (const file of files) {
      if (isBatch && typeof file.path === "string")
        lines.push({ kind: "ctx", text: file.path });
      const edits = Array.isArray(file.edits) ? file.edits : [file];
      for (const edit of edits.slice(
        0,
        isBatch ? batchEditsPerFile : singleFileEdits,
      )) {
        if (typeof edit?.old_text === "string") {
          for (const text of edit.old_text
            .split("\n")
            .slice(0, isBatch ? batchEditLines : singleFileEditLines)) {
            lines.push({ kind: "del", text });
            del++;
          }
        }
        if (typeof edit?.new_text === "string") {
          for (const text of edit.new_text
            .split("\n")
            .slice(0, isBatch ? batchEditLines : singleFileEditLines)) {
            lines.push({ kind: "add", text });
            add++;
          }
        }
      }
    }
    const hunk = isBatch
      ? `${files.length} files`
      : typeof files[0]?.path === "string"
        ? files[0].path
        : "edit";
    return { kind: "diff", hunk, add, del, lines };
  }
  if (tool === "read") {
    if (Array.isArray(args.files)) {
      const files = args.files.filter((f): f is Record<string, unknown> =>
        Boolean(f && typeof f === "object"),
      );
      const list = files.map(
        (f) =>
          `${String(f.path ?? "")} (offset=${f.offset ?? 1}, limit=${f.limit ?? "default"})`,
      );
      const input = list.join("\n") || JSON.stringify(args, null, 2);
      const hunk =
        files.length === 1 && typeof files[0]?.path === "string"
          ? files[0].path
          : `${files.length} files`;
      return { kind: "read", hunk, input, text: input };
    }
    const pathText = typeof args.path === "string" ? args.path : "read";
    const input = `${pathText}\noffset=${args.offset ?? 1}, limit=${args.limit ?? "default"}`;
    return { kind: "read", hunk: pathText, input, text: input };
  }
  if (tool === "write") {
    const pathText = typeof args.path === "string" ? args.path : "write";
    const content =
      typeof args.content === "string"
        ? clipPreviewText(
            args.content,
            bridgeDefaults.previews.writeContentChars,
          )
        : "";
    const input = content
      ? `path: ${pathText}\n\n${content}`
      : `path: ${pathText}`;
    return { kind: "tool", hunk: pathText, input, text: input };
  }
  if (tool === "grep") {
    const lines: string[] = [];
    const paths = Array.isArray(args.paths) ? args.paths : [];
    if (Array.isArray(args.patterns))
      lines.push(`patterns: ${JSON.stringify(args.patterns)}`);
    else if (typeof args.pattern === "string")
      lines.push(`pattern: ${args.pattern}`);
    if (paths.length) lines.push(`paths: ${JSON.stringify(paths)}`);
    else if (typeof args.path === "string") lines.push(`path: ${args.path}`);
    if (typeof args.glob === "string") lines.push(`glob: ${args.glob}`);
    if (args.regex === true) lines.push("regex: true");
    if (args.case_insensitive === true) lines.push("case_insensitive: true");
    if (typeof args.context_lines === "number")
      lines.push(`context_lines: ${args.context_lines}`);
    if (typeof args.max_results === "number")
      lines.push(`max_results: ${args.max_results}`);
    const input = lines.join("\n") || JSON.stringify(args, null, 2);
    const pathHunk = typeof args.path === "string" ? args.path : "grep";
    const hunk =
      paths.length === 1 && typeof paths[0] === "string"
        ? paths[0]
        : paths.length > 1
          ? `${paths.length} paths`
          : pathHunk;
    return { kind: "tool", hunk, input, text: input };
  }
  if (tool === "exec_command") {
    const command = typeof args.command === "string" ? args.command : "";
    const cwd = typeof args.cwd === "string" ? args.cwd : "";
    const purpose =
      args.workspace_access === "read_only" && typeof args.purpose === "string"
        ? args.purpose
            .slice(0, toolDefaults.execCommand.maxPurposeChars)
            .replace(/[\x00-\x1f\x7f-\x9f]|\p{Cf}/gu, " ")
        : "";
    const inputParts = [
      cwd ? `cwd: ${cwd}` : "",
      purpose ? `purpose: ${purpose}` : "",
      command,
    ].filter(Boolean);
    const input = clipPreviewText(inputParts.join("\n"));
    return {
      kind: "exec",
      hunk: cwd || "exec_command",
      input,
      text: input,
    };
  }
  const input = clipPreviewText(JSON.stringify(args, null, 2));
  return {
    kind: "tool",
    hunk: typeof args.path === "string" ? args.path : tool,
    input,
    text: input,
  };
}

const MAX_BRIDGE_FAILURE_MESSAGE_CHARS = 1_200;

function redactBridgeFailureSecrets(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(
      /([?&](?:api_?key|key|token|access_token|auth|secret)=)[^&\s"'<>]+/gi,
      "$1[redacted]",
    )
    .replace(
      /\b((?:api_?key|access_token|auth_token|secret)\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi,
      "$1[redacted]",
    )
    .replace(
      /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[po]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
      "[redacted]",
    );
}

function sanitizeBridgeFailureDetail(raw: unknown): string | undefined {
  const text =
    raw instanceof Error
      ? raw.message
      : typeof raw === "string"
        ? raw
        : raw == null
          ? ""
          : String(raw);
  const cleaned = redactBridgeFailureSecrets(terminalText(text).trim());
  if (!cleaned) return undefined;
  if (cleaned.length <= MAX_BRIDGE_FAILURE_MESSAGE_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_BRIDGE_FAILURE_MESSAGE_CHARS - 1)}…`;
}

export function formatBridgeRunFailure(
  { stopReason, error }: Pick<AgentRunResult, "stopReason" | "error">,
  emptyResponseMessage: string,
): BridgeRunFailure | undefined {
  const detail = sanitizeBridgeFailureDetail(error);
  switch (stopReason) {
    case "provider_error":
      return {
        reason: stopReason,
        message: detail ?? "The model provider request failed.",
      };
    case "empty_response":
      return {
        reason: stopReason,
        message: detail ?? emptyResponseMessage,
      };
    case "verification_failed":
      return {
        reason: stopReason,
        message: detail ?? "Verification rejected the answer.",
      };
    case "max_turns":
      return {
        reason: stopReason,
        message: detail ?? "The run reached its turn limit before completing.",
      };
    case "final_answer":
    case "terminating_tool":
    case "cancelled":
      return undefined;
  }
}

export function formatBridgeUnexpectedFailure(
  error: unknown,
): BridgeRunFailure {
  return {
    reason: "error",
    message:
      sanitizeBridgeFailureDetail(error) ?? "The run failed unexpectedly.",
  };
}
