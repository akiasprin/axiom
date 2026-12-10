import type {
  PlanSnapshot,
  SessionStore,
  TaskGraphSnapshot,
  TaskLiveInfo,
} from "@axiom/harness";
import { bridgeDefaults } from "@axiom/settings";
import type {
  BridgeAttachmentMeta,
  BridgeEntry,
  BridgeImagePayload,
  BridgePlanSnapshot,
  BridgeSnapshot,
  BridgeTaskGraphActivity,
  BridgeTaskGraphSnapshot,
} from "./protocol.ts";

/** Runtime data that the session journal does not hold. Every part is optional. */
export interface BridgeTaskGraphLive {
  /** How many tasks the scheduler runs at the same time. */
  slots?: number;
  /** In-memory progress of a task's current attempt. */
  task?: (graphId: string, taskId: string) => TaskLiveInfo | undefined;
  /** When the host first saw a blocker question, as an ISO time. */
  blockerAskedAt?: (blockerId: string) => string | undefined;
}

const maxBridgeActivities = 8;

export function formatBridgePlan(plan: PlanSnapshot): BridgePlanSnapshot {
  return {
    revision: plan.revision,
    steps: plan.plan.map(({ step, status }) => ({ step, status })),
    explanation: plan.explanation,
    updatedAt: plan.updatedAt,
  };
}

function clipBridgeText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function fileName(filePath: string): string {
  return filePath.split(/[\\/]/).at(-1) || filePath;
}

function formatBridgeTaskLive(
  live: TaskLiveInfo | undefined,
): Partial<BridgeTaskGraphSnapshot["nodes"][number]> {
  if (!live) return {};
  const activity = live.activity
    .slice(-maxBridgeActivities)
    .flatMap(({ at, kind, text }): BridgeTaskGraphActivity[] =>
      Number.isFinite(at)
        ? [{ at: new Date(at).toISOString(), kind, text }]
        : [],
    );
  return {
    ...(activity.length ? { activity } : {}),
    toolCalls: live.toolCalls,
    ...(live.modelRequests !== undefined
      ? { modelRequests: live.modelRequests }
      : {}),
    ...(live.turns !== undefined ? { turns: live.turns } : {}),
    ...(live.outputTokens !== undefined
      ? { outputTokens: live.outputTokens }
      : {}),
    ...(live.model ? { model: live.model } : {}),
  };
}

function formatBridgeTaskBlocker(
  graphStatus: TaskGraphSnapshot["status"],
  task: TaskGraphSnapshot["tasks"][number],
  askedAt?: BridgeTaskGraphLive["blockerAskedAt"],
): BridgeTaskGraphSnapshot["nodes"][number]["blocker"] {
  const blocker = task.blocker;
  if (!blocker || blocker.retryId !== task.retryId) return undefined;
  const reply = task.messages?.find(
    (message) => message.id === blocker.replyMessageId,
  );
  const waiting =
    graphStatus === "running" &&
    task.status === "running" &&
    !blocker.replyMessageId;
  const status = waiting
    ? "needs_reply"
    : reply?.status === "delivered"
      ? "answered"
      : reply?.status === "queued"
        ? "queued"
        : reply?.status === "unconfirmed"
          ? "unconfirmed"
          : "unanswered";
  const asked = askedAt?.(blocker.id);
  return {
    id: blocker.id,
    question: blocker.question,
    status,
    ...(asked ? { askedAt: asked } : {}),
  };
}

/** Without live data the output only reflects the saved graph state. */
export function formatBridgeTaskGraphs(
  graphs?: readonly TaskGraphSnapshot[],
  live?: BridgeTaskGraphLive,
): BridgeTaskGraphSnapshot[] | undefined {
  if (!graphs?.length) return undefined;
  const { taskLabelChars } = bridgeDefaults.previews;
  return graphs.map((graph) => ({
    id: graph.id,
    status: graph.status,
    ...(graph.createdAt ? { createdAt: graph.createdAt } : {}),
    ...(typeof graph.revision === "number" ? { revision: graph.revision } : {}),
    ...(graph.persistenceError
      ? { persistenceError: graph.persistenceError }
      : {}),
    ...(live?.slots !== undefined ? { slots: live.slots } : {}),
    nodes: graph.tasks.map((task) => {
      const blocker = formatBridgeTaskBlocker(
        graph.status,
        task,
        live?.blockerAskedAt,
      );
      const messages = task.messages?.length
        ? [...task.messages].reverse().map((message) => ({
            id: message.id,
            status: message.status,
            ...(message.preview ? { preview: message.preview } : {}),
            ...(message.replyTo
              ? {
                  replyTo: {
                    id: message.replyTo.id,
                    question: message.replyTo.question,
                  },
                }
              : {}),
            ...(message.retryId !== task.retryId
              ? { previousAttempt: true }
              : {}),
          }))
        : undefined;
      const evidence =
        task.evidence &&
        (task.evidence.artifacts.length || task.evidence.checks.length)
          ? {
              artifacts: task.evidence.artifacts.map(({ path, revision }) => ({
                path,
                revision,
              })),
              checks: task.evidence.checks.map(
                ({ command, cwd, exitCode }) => ({
                  command,
                  cwd,
                  exitCode,
                }),
              ),
            }
          : undefined;
      return {
        id: task.id,
        label: clipBridgeText(task.goal, taskLabelChars),
        ...(task.goal.length > taskLabelChars ? { goal: task.goal } : {}),
        status: task.status,
        dependsOn: [...task.dependsOn],
        ...(task.deliverable ? { deliverable: task.deliverable } : {}),
        ...(task.inputs?.length ? { inputs: [...task.inputs] } : {}),
        ...(task.writeScope?.length
          ? { writeScope: [...task.writeScope] }
          : {}),
        ...(task.acceptance?.length
          ? { acceptance: [...task.acceptance] }
          : {}),
        ...(task.verification?.length
          ? { verification: [...task.verification] }
          : {}),
        ...(task.requiredArtifacts?.length
          ? { requiredArtifacts: [...task.requiredArtifacts] }
          : {}),
        ...(task.requiredChecks?.length
          ? {
              requiredChecks: task.requiredChecks.map(({ command, cwd }) => ({
                command,
                ...(cwd ? { cwd } : {}),
              })),
            }
          : {}),
        ...(task.retryId ? { retryId: task.retryId } : {}),
        ...(task.previousError ? { previousError: task.previousError } : {}),
        ...(blocker ? { blocker } : {}),
        ...(messages ? { messages } : {}),
        ...(evidence ? { evidence } : {}),
        ...(task.result !== undefined ? { summary: task.result } : {}),
        ...(task.resultTruncated ? { resultTruncated: true } : {}),
        ...(task.error !== undefined ? { error: task.error } : {}),
        ...(task.startedAt ? { startedAt: task.startedAt } : {}),
        ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
        ...(task.sessionPath ? { transcript: fileName(task.sessionPath) } : {}),
        ...formatBridgeTaskLive(live?.task?.(graph.id, task.id)),
      };
    }),
  }));
}

export function makeBridgeGeneratedImageEntry(
  images: readonly [BridgeAttachmentMeta, ...BridgeAttachmentMeta[]],
  ts: string,
): Extract<BridgeEntry, { kind: "agent" }> {
  return {
    id: images[0].id,
    kind: "agent",
    ts,
    text: "",
    attachments: images.map(({ id, name, mimeType, bytes }) => ({
      id,
      name,
      mimeType,
      bytes,
    })),
  };
}

export function isGeneratedImageAttachmentId(id: unknown): boolean {
  return typeof id === "string" && /^img_[a-f0-9]{24}$/.test(id);
}

export function readBridgeGeneratedImage(
  session: Pick<SessionStore, "getGeneratedImage">,
  id: string,
): BridgeImagePayload | undefined {
  const generated = session.getGeneratedImage(id);
  if (generated?.image.payload.kind !== "inline") return undefined;
  return {
    mimeType: generated.image.mimeType,
    base64: generated.image.payload.data,
    bytes: generated.bytes,
    filePath: generated.path,
  };
}

export function readBridgeSessionHistory(
  session: Pick<SessionStore, "header" | "getConversationHistory"> &
    Partial<Pick<SessionStore, "getPlan" | "getTaskGraphs">>,
): Pick<BridgeSnapshot, "entries" | "plan" | "graphs"> {
  const entries: BridgeEntry[] = [];
  let messageIndex = 0;
  let reasoningIndex = 0;
  for (const {
    role,
    reasoningKind,
    text,
    ts,
    generatedImages,
    requestId,
    outputIndex,
  } of session.getConversationHistory()) {
    const timestamp = ts ?? session.header.createdAt;
    if (role === "reasoning" && reasoningKind && text) {
      entries.push({
        id: `reasoning_${reasoningIndex++}`,
        kind: "reasoning",
        reasoningKind,
        ts: timestamp,
        text,
      });
      continue;
    }
    if (role !== "user" && role !== "assistant") continue;
    if (role === "assistant" && generatedImages?.length) {
      const [first, ...rest] = generatedImages;
      entries.push(makeBridgeGeneratedImageEntry([first!, ...rest], timestamp));
      continue;
    }
    // A rewind can reuse a transcript position. Bind new replies to the
    // saved response and its output slot, preserving legacy numbering.
    const legacyId = `hist_${messageIndex++}`;
    const id = requestId ? `hist_${requestId}_${outputIndex}` : legacyId;
    entries.push(
      role === "user"
        ? { id, kind: "user", origin: "tui", ts: timestamp, text }
        : {
            id,
            kind: "agent",
            ts: timestamp,
            text,
            ...(requestId ? { requestId } : {}),
          },
    );
  }

  const savedPlan = session.getPlan?.();
  const savedGraphs = session.getTaskGraphs?.();
  return {
    entries,
    plan: savedPlan ? formatBridgePlan(savedPlan) : undefined,
    graphs: formatBridgeTaskGraphs(savedGraphs),
  };
}
