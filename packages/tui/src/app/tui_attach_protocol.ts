import type { Socket } from "node:net";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";
import type {
  InputContent,
  UserInputQuestion,
  UserInputResult,
} from "@axiom/core";
import type { SketchGraph, TaskGraphSnapshot } from "@axiom/harness";
import { BRIDGE_MAX_FRAME_BYTES } from "../../../bridge/src/protocol.ts";
import type {
  ChangeViewContent,
  ChangeViewRequest,
} from "../terminal/change_transport.ts";
import type { ChildView } from "../terminal/graph_panel.ts";
import type { DraftSubmission } from "../terminal/image_input.ts";
import type {
  ApprovalRequest,
  InteractiveInputOptions,
  LiveOutputEvent,
  OptionPickerKind,
} from "../terminal/interactive_input.ts";

export type AttachAction = "onEscape" | "onCtrlC" | "onSendQueuedNow";

export type AttachEditorRequest =
  | { kind: "read"; prefill: string; images: boolean }
  | { kind: "prepare_draft"; submissionId: number }
  | { kind: "choice"; prompt: string }
  | { kind: OptionPickerKind; ids: readonly string[]; currentId: string }
  | { kind: "retry" }
  | { kind: "approval"; request: ApprovalRequest }
  | { kind: "question"; questions: readonly UserInputQuestion[] };

export type AttachSubmitted = DraftSubmission & { submissionId?: number };

export type AttachEditorResult =
  AttachSubmitted | string | boolean | UserInputResult | null;

export type AttachChangeViewRequest = ChangeViewRequest;
export type AttachViewContent = ChangeViewContent;

export type AttachChildToolScope = {
  graph: string;
  task: string;
  retryId?: string;
};

export type AttachToolDetailRequest = {
  kind: "tool_detail";
  index: number;
  formatted: boolean;
  scope?: AttachChildToolScope;
};

export type AttachViewRequest =
  | AttachChangeViewRequest
  | AttachToolDetailRequest
  | { kind: "tool_list"; scope?: AttachChildToolScope }
  | { kind: "tasks" | "graphs"; width: number }
  | {
      kind: "task";
      width: number;
      view: ChildView;
      graph: string;
      task: string;
      messageId?: string;
    };

export type AttachState = {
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

export type AttachToClient =
  | {
      type: "attach_ok";
      sessionId: string;
      runtime: "local" | "docker";
      workspaceLabel?: string;
    }
  | { type: "attach_busy"; message: string }
  | { type: "output"; event: LiveOutputEvent }
  | { type: "state"; state: AttachState }
  | ({ type: "view"; id: number } & AttachViewContent)
  | { type: "editor"; id: number; request: AttachEditorRequest }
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
  | { type: "close"; reason?: string };

export type AttachToHost =
  | { type: "answer"; id: number; result: AttachEditorResult }
  | { type: "view"; id: number; request: AttachViewRequest }
  | { type: "graph_concurrency"; slots: number }
  | { type: "action"; action: AttachAction }
  | { type: "detach" };

export type AttachErrorCode =
  | "ALREADY_ATTACHED"
  | "CONNECT_FAILED"
  | "HANDSHAKE_TIMEOUT"
  | "PROTOCOL_ERROR";

export class AttachError extends Error {
  readonly code: AttachErrorCode;

  constructor(code: AttachErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AttachError";
    this.code = code;
  }
}

export interface AttachDisconnectResult {
  reason: "detached" | "host_closed";
  sessionId?: string;
  runtime?: "local" | "docker";
  message?: string;
}

export interface AttachTerminalHostOptions {
  socketPath: string;
  sessionId: string;
  runtime: "local" | "docker";
  workspaceLabel?: string;
  options: InteractiveInputOptions;
  directories: () => readonly string[];
  onAttach?: () => void;
  onDetach?: () => void;
}

export interface ConnectAttachedTerminalOptions {
  terminalDevice?: Terminal;
  connectTimeoutMs?: number;
  signal?: AbortSignal;
}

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

export function encodeAttachFrame(
  message: AttachToClient | AttachToHost,
): string | null {
  const payload = JSON.stringify(message);
  if (Buffer.byteLength(payload, "utf8") > BRIDGE_MAX_FRAME_BYTES) return null;
  return `${payload}\n`;
}

export function writeFrame(
  socket: Socket,
  message: AttachToClient | AttachToHost,
): void {
  if (socket.destroyed || socket.writableEnded) return;
  const frame = encodeAttachFrame(message);
  if (frame) socket.write(frame);
}

export function sanitizeAttachState(raw: AttachState): AttachState {
  return {
    header: displayLabel(raw.header),
    status: displayText(raw.status),
    planningMode: raw.planningMode === true,
    directories: raw.directories.map(displayLabel),
    sessionTitle:
      typeof raw.sessionTitle === "string"
        ? displayLabel(raw.sessionTitle)
        : undefined,
    queuedMessageCount:
      Number.isSafeInteger(raw.queuedMessageCount) && raw.queuedMessageCount > 0
        ? raw.queuedMessageCount
        : 0,
    slots: Number.isSafeInteger(raw.slots) ? raw.slots : undefined,
    canSetGraphConcurrency: raw.canSetGraphConcurrency === true,
    worktreeStarting: raw.worktreeStarting === true,
    canLoadChanges: raw.canLoadChanges === true,
    sketchGraph: raw.sketchGraph,
    graphs: raw.graphs.map((graph) => ({
      ...graph,
      id: displayLabel(graph.id),
      status: displayLabel(graph.status) as TaskGraphSnapshot["status"],
      tasks: graph.tasks.map((task) => ({
        ...task,
        id: displayLabel(task.id),
        goal: displayLabel(task.goal),
        dependsOn: task.dependsOn.map(displayLabel),
      })),
    })),
  };
}
