import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Writable } from "node:stream";
import { dockerDefaults, toolDefaults } from "@axiom/settings";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  comparePermissions,
  isPermissionMode,
  isWritablePermission,
  resolvePermissions,
  type PermissionMode,
  type InputContent,
  type ToolApprovalRequest,
  type UserInputQuestion,
  type UserInputResult,
} from "@axiom/core";
import type { SketchGraph, TaskGraphSnapshot } from "@axiom/harness";
import type {
  ScheduleOperation,
  ScheduleProposalResult,
  ScheduleReply,
} from "@axiom/harness/schedules";
import type { GitChangeResult } from "@axiom/harness/tools";
import type {
  BridgeIpcMessage,
  BridgeIpcRequest,
} from "../../../bridge/src/protocol.ts";
import type { ScheduleHost } from "../app/schedule_host.ts";
import {
  DockerBridgeProxy,
  type DockerBridgeRegisterPayload,
} from "./docker_bridge_proxy.ts";
import type {
  GitChangeApproval,
  PreparedGitChange,
} from "./git_change_host.ts";
import type {
  DockerModelHost,
  ModelToGuest,
  ModelToHost,
} from "./docker_model.ts";
import type {
  DockerPortHost,
  PortToGuest,
  PortToHost,
} from "./docker_ports.ts";
import type {
  ChangeViewContent as ViewContent,
  ChangeViewRequest,
} from "../terminal/change_transport.ts";
import type { ChildView } from "../terminal/graph_panel.ts";
import type { DraftSubmission } from "../terminal/image_input.ts";
import type {
  LiveOutputEvent,
  OptionPickerKind,
} from "../terminal/interactive_input.ts";

export const terminalDefaults = dockerDefaults.terminal;
export const framePrefix = "\x1e";
export const { maxFrameChars } = terminalDefaults;
export const interrupted: UserInputResult = {
  status: "cancelled",
  reason: "Run interrupted.",
};

export type Action = "onEscape" | "onCtrlC" | "onExit" | "onSendQueuedNow";
export type EditorRequest =
  | { kind: "read"; prefill: string; images: boolean }
  | { kind: "prepare_draft"; submissionId: number }
  | { kind: "choice"; prompt: string }
  | { kind: OptionPickerKind; ids: readonly string[]; currentId: string }
  | { kind: "retry" }
  | { kind: "approval"; request: ToolApprovalRequest }
  | { kind: "question"; questions: readonly UserInputQuestion[] }
  | { kind: "git_change"; change: unknown }
  | { kind: "schedule"; sessionId: string; spec: unknown; requestId: string };
type PermissionRequest = Extract<
  EditorRequest,
  { kind: "approval" | "git_change" | "schedule" }
>;
export function isPermissionRequest(
  request: EditorRequest,
): request is PermissionRequest {
  return (
    request?.kind === "approval" ||
    request?.kind === "git_change" ||
    request?.kind === "schedule"
  );
}

export type Submitted = DraftSubmission & { submissionId?: number };
export type EditorResult =
  | Submitted
  | string
  | boolean
  | UserInputResult
  | GitChangeResult
  | ScheduleProposalResult
  | null;
export type ChildToolScope = { graph: string; task: string; retryId?: string };
export type ToolDetailRequest = {
  kind: "tool_detail";
  index: number;
  formatted: boolean;
  scope?: ChildToolScope;
};
export type ViewRequest =
  | ChangeViewRequest
  | ToolDetailRequest
  | { kind: "tool_list"; scope?: ChildToolScope }
  | { kind: "tasks" | "graphs"; width: number }
  | {
      kind: "task";
      width: number;
      view: ChildView;
      graph: string;
      task: string;
      messageId?: string;
    };
export type State = {
  header: string;
  sessionTitle?: string;
  planningMode?: boolean;
  status: string;
  queuedMessageCount: number;
  directories: readonly string[];
  graphs: readonly TaskGraphSnapshot[];
  sketchGraph?: SketchGraph;
  slots?: number;
  canSetGraphConcurrency?: boolean;
  worktreeStarting?: boolean;
  canLoadChanges?: boolean;
};
export type HostRequest =
  | { type: "editor"; request: EditorRequest }
  | { type: "reset_mounts" }
  | { type: "check_bypass_command"; bridgeRequestId?: string };
export type ScheduleResponse = { result: ScheduleReply } | { error: string };
export type ToHost =
  | {
      type: "schedule_request";
      id: number;
      sessionId: string;
      operation: ScheduleOperation;
    }
  | ModelToHost
  | PortToHost
  | { type: "output"; event: LiveOutputEvent }
  | { type: "state"; state: State }
  | ({ type: "view"; id: number } & ViewContent)
  | (HostRequest & { id: number })
  | { type: "new_session_done" }
  | { type: "cancel"; id: number }
  | { type: "notice"; text: string; interrupted?: boolean }
  | {
      type: "history";
      reset: boolean;
      prompts: string[];
      keepWithdrawnDrafts?: boolean;
    }
  | { type: "draft"; submissionId: number; restore: boolean }
  | { type: "graphs" }
  | { type: "sketch_graph" }
  | { type: "worktree_changes" }
  | { type: "bridge_register"; payload: DockerBridgeRegisterPayload }
  | { type: "bridge_tui_attached"; tuiAttached: boolean }
  /** A committed permission report alone cannot enable bypass above the launch mode. */
  | { type: "permission"; permission: PermissionMode }
  | {
      type: "bridge_session_update";
      sessionId: string;
      title: string;
      model: string;
      permission?: PermissionMode;
    }
  | { type: "bridge_msg"; clientId?: string; message: BridgeIpcMessage }
  | { type: "close" };
export type ToGuest =
  | ({ type: "schedule_reply"; id: number } & ScheduleResponse)
  | { type: "schedule_due"; sessionId: string }
  | ModelToGuest
  | PortToGuest
  | { type: "input_line"; line: string }
  | { type: "input_eof" }
  | { type: "answer"; id: number; result: EditorResult }
  | { type: "view"; id: number; request: ViewRequest }
  | { type: "graph_concurrency"; slots: number }
  | { type: "action"; action: Action }
  | { type: "ui_attach" }
  | { type: "ui_detach" }
  | { type: "bridge_req"; clientId: string; req: BridgeIpcRequest };

const keyPrefix = `${framePrefix}key.`;
type Direction = "host-to-guest" | "guest-to-host";

/**
 * Authenticated frames over the container's stdio. Commands in the container run as the agent's
 * user and may be able to write to the agent process's stdout or stdin pipes, so a frame counts only
 * with an HMAC under a key the host sends as the first stdin line, before any command can run. Each
 * direction has its own label and an increasing sequence number, so frames cannot be reflected,
 * replayed or reordered. A frame stolen from a pipe reveals no key and cannot be altered.
 */
export class FrameChannel {
  private key?: Buffer;
  private sent = 0;
  private received = 0;
  private readonly outgoing: Direction;
  private readonly incoming: Direction;

  constructor(outgoing: Direction, key?: Buffer) {
    this.outgoing = outgoing;
    this.incoming =
      outgoing === "host-to-guest" ? "guest-to-host" : "host-to-guest";
    this.key = key;
  }

  get ready(): boolean {
    return this.key !== undefined;
  }

  /** The guest accepts only the first key line; later ones are ignored. */
  acceptKey(line: string): boolean {
    if (this.key || !line.startsWith(keyPrefix)) return false;
    const key = Buffer.from(line.slice(keyPrefix.length).trim(), "base64url");
    if (key.length !== 32) return false;
    this.key = key;
    return true;
  }

  private mac(direction: Direction, sequence: number, body: string): string {
    return createHmac("sha256", this.key!)
      .update(`${direction}\n${sequence}\n${body}`)
      .digest("base64url");
  }

  encode(message: ToHost | ToGuest): string {
    if (!this.key) throw new Error("The terminal channel has no key yet.");
    const body = JSON.stringify(message);
    const sequence = ++this.sent;
    return `${framePrefix}${sequence}.${this.mac(this.outgoing, sequence, body)}.${body}\n`;
  }

  /** The message of a valid frame; undefined for any other line, including forged or replayed frames. */
  decode<T>(line: string): T | undefined {
    if (
      !this.key ||
      line.length > maxFrameChars ||
      !line.startsWith(framePrefix)
    )
      return undefined;
    const match = /^(\d{1,15})\.([A-Za-z0-9_-]{43})\.(.*)$/s.exec(
      line.slice(framePrefix.length),
    );
    if (!match) return undefined;
    const sequence = Number(match[1]);
    if (!Number.isSafeInteger(sequence) || sequence <= this.received)
      return undefined;
    const expected = Buffer.from(
      this.mac(this.incoming, sequence, match[3]!),
      "base64url",
    );
    const actual = Buffer.from(match[2]!, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      return undefined;
    this.received = sequence;
    try {
      return JSON.parse(match[3]!) ?? undefined;
    } catch {
      return undefined;
    }
  }
}

export function send(
  stream: Writable,
  channel: FrameChannel,
  message: ToHost | ToGuest,
): boolean {
  return (
    stream.destroyed ||
    stream.writableEnded ||
    stream.write(channel.encode(message))
  );
}

export function hostChannel(input: Writable): FrameChannel {
  const key = randomBytes(32);
  // First line on the guest's stdin, written before the guest can start any command.
  if (!input.destroyed && !input.writableEnded)
    input.write(`${keyPrefix}${key.toString("base64url")}\n`);
  return new FrameChannel("host-to-guest", key);
}

export function scheduleUnavailable(
  reason = "Scheduling requires an interactive Docker terminal.",
): ScheduleProposalResult {
  return { status: "unavailable", reason };
}

export async function runApprovedGitChange(
  change: unknown,
  signal: AbortSignal,
  prepareGitChange: ((change: unknown) => PreparedGitChange) | undefined,
  requestApproval: (
    approval: GitChangeApproval,
    signal: AbortSignal,
  ) => Promise<boolean>,
): Promise<GitChangeResult> {
  if (!prepareGitChange)
    return {
      applied: false,
      message: "Git changes are unavailable in this session.",
    };
  let prepared: PreparedGitChange;
  try {
    prepared = prepareGitChange(change);
  } catch (error) {
    return { applied: false, message: (error as Error).message };
  }
  const approved = await requestApproval(prepared.approval, signal);
  if (!approved || signal.aborted) {
    return {
      applied: false,
      message: "The user declined this Git change. Nothing was changed.",
    };
  }
  try {
    return prepared.apply();
  } catch (error) {
    const failure = error as Error & { stderr?: Buffer | string };
    return {
      applied: false,
      message: `The change failed on the host: ${String(failure.stderr ?? "").trim() || failure.message}`,
    };
  }
}

export interface DockerHostWorkspace {
  readonly directory: string;
  readonly permission: PermissionMode;
  readonly prepareGitChange?: (change: unknown) => PreparedGitChange;
}

export function createDockerHostServices(
  input: Writable,
  channel: FrameChannel,
  model: DockerModelHost,
  workspace: DockerHostWorkspace = {
    directory: process.cwd(),
    permission: toolDefaults.universal.permission,
  },
  ports?: DockerPortHost,
  resetMounts?: () => Promise<void>,
  newSessionDone?: () => void,
  schedules?: ScheduleHost,
  allowBridge = true,
  onBridgeError?: (error: unknown) => void,
  onBridgeRegister?: (
    payload: DockerBridgeRegisterPayload,
  ) => Promise<string | undefined>,
  bridgeDir?: string,
  onBridgeSessionUpdate?: (update: {
    sessionId: string;
    title: string;
    model: string;
    permission?: PermissionMode;
  }) => void,
) {
  // Only host input can authorize bypass in a read-write container. Check the command
  // before the journal changes, then enable automatic approval on the committed report.
  let effective = workspace.permission;
  const bypassCommand = /^\/permission\s+bypass-permissions$/;
  let terminalCommand: "picker" | "bypass" | undefined;
  const bridgeCommands = new Map<string, string>(); // request ID -> Bridge client
  let verified: { id: number; bridgeRequestId?: string } | undefined;
  const resetTerminalCommand = () => {
    terminalCommand = undefined;
    if (verified?.bridgeRequestId === undefined) verified = undefined;
  };
  const resetBridgeCommands = () => {
    bridgeCommands.clear();
    if (verified?.bridgeRequestId !== undefined) verified = undefined;
  };
  const dropBridgeClient = (clientId: string) => {
    for (const [requestId, owner] of bridgeCommands) {
      if (owner !== clientId) continue;
      bridgeCommands.delete(requestId);
      if (verified?.bridgeRequestId === requestId) verified = undefined;
    }
  };
  const approvals = new Map<number, AbortController>();
  const approve = async () => true;
  const authorize = async (
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<EditorResult> => {
    switch (request.kind) {
      case "approval":
        return !signal.aborted;
      case "git_change":
        return runApprovedGitChange(
          request.change,
          signal,
          workspace.prepareGitChange,
          approve,
        );
      case "schedule":
        return (
          schedules?.propose(
            request.sessionId,
            request.spec,
            request.requestId,
            approve,
            signal,
          ) ?? scheduleUnavailable()
        );
    }
  };
  let bridgeProxy: DockerBridgeProxy | undefined;
  let bridgeRegistration = Promise.resolve();
  let requestedBridge: DockerBridgeRegisterPayload | undefined;
  let closed = false;
  const reply = (message: ToGuest) => {
    if (!closed) send(input, channel, message);
  };

  return {
    answerEditor(id: number, request: EditorRequest, result: EditorResult) {
      if (request.kind === "read") {
        resetTerminalCommand();
        if (result && typeof result === "object" && "line" in result) {
          const text = result.line.trim();
          if (text === "/permission") terminalCommand = "picker";
          else if (bypassCommand.test(text)) terminalCommand = "bypass";
        }
      } else if (request.kind === "permission") {
        terminalCommand =
          terminalCommand === "picker" && result === "bypass-permissions"
            ? "bypass"
            : undefined;
      }
      reply({ type: "answer", id, result });
    },
    handle(message: ToHost): boolean {
      if (closed) return true;
      switch (message.type) {
        case "model_request":
        case "model_pull":
        case "model_cancel":
        case "model_close_session":
          void model.handle(message, reply).catch(() => {});
          return true;
        case "port_request":
        case "port_cancel":
          void ports?.handle(message, reply).catch(() => {});
          return true;
        case "schedule_request": {
          const { id, sessionId, operation } = message;
          if (!Number.isSafeInteger(id) || id <= 0) return true;
          try {
            if (!schedules)
              throw new Error(
                "Scheduling requires an interactive Docker terminal.",
              );
            reply({
              type: "schedule_reply",
              id,
              result: schedules.request(sessionId, operation),
            });
          } catch (error) {
            reply({
              type: "schedule_reply",
              id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          return true;
        }
        case "cancel": {
          if (verified?.id === message.id) verified = undefined;
          const controller = approvals.get(message.id);
          controller?.abort();
          return controller !== undefined;
        }
        case "check_bypass_command": {
          const { id, bridgeRequestId } = message;
          const allowed =
            workspace.permission === "read-write" &&
            !verified &&
            (bridgeRequestId === undefined
              ? terminalCommand === "bypass"
              : bridgeCommands.has(bridgeRequestId));
          if (allowed) {
            verified = { id, bridgeRequestId };
            if (bridgeRequestId === undefined) terminalCommand = undefined;
          }
          reply({ type: "answer", id, result: allowed });
          return true;
        }
        case "permission":
          if (
            isPermissionMode(message.permission) &&
            (verified ||
              comparePermissions(message.permission, workspace.permission) <= 0)
          )
            effective = message.permission;
          if (verified?.bridgeRequestId !== undefined)
            bridgeCommands.delete(verified.bridgeRequestId);
          verified = undefined;
          return true;
        case "editor":
          if (message.request?.kind === "read") resetTerminalCommand();
          if (
            message.request?.kind === "git_change" &&
            !isWritablePermission(effective)
          ) {
            reply({
              type: "answer",
              id: message.id,
              result: {
                applied: false,
                message: "The session permission is read-only.",
              },
            });
            return true;
          }
          if (
            resolvePermissions(effective).autoApprove &&
            isPermissionRequest(message.request)
          ) {
            const { id, request } = message;
            if (!Number.isSafeInteger(id) || id <= 0 || approvals.has(id))
              return true;
            const controller = new AbortController();
            approvals.set(id, controller);
            void authorize(request, controller.signal)
              .catch(() => null)
              .then((result) => reply({ type: "answer", id, result }))
              .finally(() => approvals.delete(id));
            return true;
          }
          if (!schedules && message.request?.kind === "schedule") {
            reply({
              type: "answer",
              id: message.id,
              result: scheduleUnavailable(),
            });
            return true;
          }
          return false;
        case "reset_mounts": {
          const { id } = message;
          const reset =
            resetMounts?.() ??
            Promise.reject(new Error("Docker mount reset is unavailable."));
          void reset.then(
            () => reply({ type: "answer", id, result: true }),
            (error: unknown) =>
              reply({
                type: "answer",
                id,
                result: error instanceof Error ? error.message : String(error),
              }),
          );
          return true;
        }
        case "new_session_done":
          newSessionDone?.();
          return true;
        case "bridge_register": {
          if (!allowBridge) return true;
          const { payload } = message;
          if (!isPermissionMode(payload?.permission)) {
            onBridgeError?.(new Error("Invalid permission."));
            return true;
          }
          if (comparePermissions(payload.permission, effective) > 0) {
            onBridgeError?.(
              new Error(
                "Bridge permission exceeds the active Docker permission.",
              ),
            );
            return true;
          }
          resetBridgeCommands();
          effective = payload.permission;
          requestedBridge = payload;
          bridgeProxy?.close();
          bridgeProxy = undefined;
          // Release any pending proxy before opening its replacement at the same socket path.
          bridgeRegistration = bridgeRegistration
            .then(async () => {
              if (requestedBridge !== payload) return;
              const attachSocketPath = await onBridgeRegister?.(payload);
              if (requestedBridge !== payload) return;
              const proxy = await DockerBridgeProxy.open(
                payload,
                workspace.directory,
                (clientId, req) => {
                  if (requestedBridge !== payload) return;
                  if (
                    req?.type === "command" &&
                    req.sessionId === payload.sessionId &&
                    req.command?.op === "slash" &&
                    typeof req.command.text === "string" &&
                    typeof req.id === "string" &&
                    bypassCommand.test(req.command.text.trim())
                  )
                    bridgeCommands.set(req.id, clientId);
                  reply({ type: "bridge_req", clientId, req });
                },
                bridgeDir,
                attachSocketPath,
                (clientId) => {
                  if (requestedBridge === payload) dropBridgeClient(clientId);
                },
              );
              if (requestedBridge === payload) bridgeProxy = proxy;
              else proxy.close();
            })
            .catch((error: unknown) => {
              if (!closed && requestedBridge === payload)
                onBridgeError?.(error);
            });
          return true;
        }
        case "bridge_tui_attached":
          bridgeProxy?.setTuiAttached(message.tuiAttached);
          return true;
        case "bridge_session_update": {
          const { permission, ...update } = message;
          if (requestedBridge && update.sessionId !== requestedBridge.sessionId)
            resetBridgeCommands();
          const shown =
            isPermissionMode(permission) &&
            comparePermissions(permission, effective) <= 0
              ? { ...update, permission }
              : update;
          bridgeProxy?.updateSession(shown);
          onBridgeSessionUpdate?.(shown);
          return true;
        }
        case "bridge_msg":
          if (
            message.message?.type === "reply" &&
            message.clientId &&
            bridgeCommands.get(message.message.id) === message.clientId
          ) {
            bridgeCommands.delete(message.message.id);
            if (verified?.bridgeRequestId === message.message.id)
              verified = undefined;
          }
          bridgeProxy?.deliverFromGuest(message.message, message.clientId);
          return true;
        default:
          return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      requestedBridge = undefined;
      bridgeProxy?.close();
      bridgeProxy = undefined;
      for (const controller of approvals.values()) controller.abort();
      approvals.clear();
      schedules?.close();
      model.close();
      void ports?.close().catch(() => {});
    },
  };
}

/** A guest can supply display text, including colors. Terminal control stays on the host. */
export function displayText(text: string): string {
  return text.replace(
    /\x1b\[[0-9;:]*m|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
    (part) => (part.length > 1 ? part : ""),
  );
}

export function displayLabel(text: string): string {
  return stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

export function promptText(content: InputContent): string {
  return typeof content === "string"
    ? content
    : content
        .flatMap((part) => (part.kind === "text" ? [part.text] : []))
        .join("");
}
