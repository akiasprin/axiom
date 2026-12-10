/** Tool contracts shared by the provider-facing core and harness runtime. */

import type { PermissionMode } from "./permissions.ts";
import type {
  ContentPart,
  ImagePayload,
  InputContent,
} from "./provider_contract.ts";

export type ToolApprovalRequest =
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
      permission: PermissionMode;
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

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  options: Array<{
    id: string;
    label: string;
    description: string;
    recommended?: boolean;
  }>;
  /** Reserved for the multi-select UI; the current tool rejects true. */
  multiSelect?: boolean;
  /** Optional presentation for trusted harness questions. */
  presentation?: {
    details?: string;
    actionButtons?: boolean;
    /** Start without a selection and ignore Enter until an option is chosen. */
    requireSelection?: boolean;
    customLabel?: string;
    cancelLabel?: string;
  };
}

export type UserInputResult =
  | {
      status: "answered";
      answers: Array<{ id: string; selected: string[]; customText?: string }>;
    }
  | { status: "cancelled" | "unavailable"; reason: string };

export interface ToolImagePreview {
  /** Zero-based index within this tool invocation. */
  index: number;
  image: Extract<ContentPart, { kind: "image" }> & {
    payload: Extract<ImagePayload, { kind: "inline" }>;
  };
}

export type FileObservationSource = "read" | "edit" | "write" | "command";

export interface FileStatFingerprint {
  mtimeMs: number;
  size: number;
  /** Decimal string representation of BigInt inode for cross-process JSON serialization. */
  ino: string;
}

export interface TrackedFileState extends FileStatFingerprint {
  hash: string;
  source: FileObservationSource;
  canOverwrite: boolean;
}

export interface FileStateSnapshot {
  readonly hash: string;
  readonly source: FileObservationSource;
  readonly canOverwrite: boolean;
}

export interface FileStateView {
  get(canonicalPath: string): FileStateSnapshot | undefined;
}

export interface FileStateTracker extends FileStateView {
  record(canonicalPath: string, state: TrackedFileState): void;
  delete(canonicalPath: string): void;
  snapshot(): FileStateView;
  clear(): void;
  syncAfterCommand(maxFileBytes: number): Promise<string[]>;
  revalidateAfterCompaction(maxFileBytes: number): Promise<void>;
}

export interface ToolContext {
  connectedDirs: readonly string[];
  tempDir: string;
  /** Canonical managed checkout selected by the harness for Worktree Flow commands. */
  flowWorkspaceRoot?: string;
  /** Worktree Flow permits inspection only in the foreground outside its Work stage. */
  flowForegroundOnly?: boolean;
  /** Additional canonical file roots that do not affect relative path resolution. */
  additionalFileRoots?: readonly string[];
  /** Session images and documents follow native command access without changing cwd. */
  sessionArtifactDirs?: readonly string[];
  turn: number;
  /** Identifier of the current tool invocation. */
  callId?: string;
  /** Canonical targets approved by this invocation's file-write guard. */
  fileWriteTargets?: ReadonlyMap<string, string>;
  /** Session-scoped mutable file state tracker updated by completed file tools and commands. */
  fileState?: FileStateTracker;
  /** Read-only file state snapshot frozen before executing the current model response's tool calls. */
  fileStateView?: FileStateView;
  /** Include actual workspace file versions in successful edits and writes. */
  trackFileChanges?: boolean;
  signal?: AbortSignal;
  /** Aborts when queued user input should preempt a blocking wait. This is not run cancellation. */
  interruptSignal?: AbortSignal;
  /** Deliver a transient image to subscribers without recording it as tool output. */
  publishImagePreview?: (preview: ToolImagePreview) => void;
  /** Approval is bound to this exact tool invocation; absence means deny. */
  requestApproval?: (
    request: ToolApprovalRequest,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  requestUserInput?: (
    questions: readonly UserInputQuestion[],
    signal?: AbortSignal,
    callId?: string,
  ) => Promise<UserInputResult>;
}

export interface ToolResult {
  content: InputContent;
  /** Images delivered to the user and journaled with the result, outside model context. */
  attachments?: Extract<ContentPart, { kind: "image" }>[];
  isError?: boolean;
  truncated?: boolean;
  /** When true, signals the harness loop to finish after optional verification. */
  terminate?: boolean;
  meta?: Record<string, unknown>;
}

export interface ToolResultSummary {
  isError: boolean;
  truncated: boolean;
  textChars: number;
  /** Execution time reported by the tool, in milliseconds. */
  elapsedMs?: number;
  /** Bounded diagnostic text for a failed tool, suitable for a transcript preview. */
  errorPreview?: string;
  /** Bounded text output of the tool call for UI inspection. */
  outputPreview?: string;
  imageCount: number;
  imageBytes: number;
  mimeTypes: string[];
}

export interface AgentTool<TArgs = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Pure compatibility mapping for previous calls. The result is validated before execution. */
  normalizeArguments?(args: Record<string, unknown>): Record<string, unknown>;
  /** Opt in only when concurrent execution has no shared-state side effects. */
  parallelSafe?: boolean;
  /** Max characters returned to the model; defaults to toolDefaults.registry.maxOutputChars. */
  maxOutputChars?: number;
  execute(args: TArgs, ctx: ToolContext): Promise<ToolResult> | ToolResult;
}
