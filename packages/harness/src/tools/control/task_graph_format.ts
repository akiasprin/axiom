import { taskGraphDefaults, toolDefaults } from "@axiom/settings";
import {
  isTerminalTaskState,
  type TaskBlockerNotice,
  type TaskGraphSnapshot,
  type TaskNode,
  type TaskWaitMode,
} from "../../tasks/task_graph.ts";
import { taskResultPrefix } from "../../tasks/task_graph_artifacts.ts";
import type { TaskGraphMetrics } from "../../tasks/task_graph_metrics.ts";
import { sha256 } from "../files/fs_utils.ts";

const { maxOutputChars } = toolDefaults.registry;

export const isTerminalGraph = (graph: TaskGraphSnapshot) =>
  graph.status === "completed" ||
  graph.status === "failed" ||
  graph.status === "cancelled";

export function graphMetadata(graph: TaskGraphSnapshot, bounded = false) {
  const { id, revision, definitionRevision, status, persistenceError } = graph;
  const metadata = { id, revision, definitionRevision, status };
  if (
    bounded &&
    persistenceError &&
    persistenceError.length > taskGraphDefaults.maxErrorPreviewChars
  ) {
    return {
      ...metadata,
      persistenceError: persistenceError.slice(
        0,
        taskGraphDefaults.maxErrorPreviewChars,
      ),
      persistenceErrorTruncated: true,
    };
  }
  return { ...metadata, persistenceError };
}

export function taskStatus({
  id,
  status,
  dependsOn,
  retryId,
  resultTruncated,
}: TaskNode) {
  return { id, status, dependsOn, retryId, resultTruncated };
}

export function taskSummary(
  task: TaskNode,
  detailed: boolean,
  { previewResult = true } = {},
) {
  const result =
    previewResult && task.result
      ? taskResultPrefix(task.result, taskGraphDefaults.maxResultPreviewChars)
      : task.result;
  const resultPreviewTruncated = result !== task.result;
  const notes = [];
  if (resultPreviewTruncated)
    notes.push(
      "Result preview truncated. Call get_graph with graphId and taskId for the stored result.",
    );
  if (task.resultTruncated)
    notes.push(
      task.sessionPath
        ? "Stored result truncated. See the child transcript at sessionPath for the full answer."
        : "Stored result truncated. No child transcript path was provided.",
    );
  return {
    ...taskStatus(task),
    ...(detailed
      ? {
          goal: task.goal,
          inputs: task.inputs,
          artifactInputs: task.artifactInputs,
          deliverable: task.deliverable,
          writeScope: task.writeScope,
          acceptance: task.acceptance,
          verification: task.verification,
          requiredArtifacts: task.requiredArtifacts,
          requiredChecks: task.requiredChecks,
          previousError: task.previousError,
          blocker: task.blocker,
        }
      : {}),
    evidence: task.evidence,
    result,
    resultPreviewTruncated: resultPreviewTruncated || undefined,
    resultNote: notes.join(" ") || undefined,
    error: task.error,
    sessionPath: task.sessionPath || undefined,
  };
}

export function evidenceSummary(task: TaskNode, includePreview: boolean) {
  if (!task.evidence) return undefined;
  const { artifacts, checks } = task.evidence;
  const summary = {
    artifactCount: artifacts.length,
    checkCount: checks.length,
  };
  if (!includePreview) return summary;
  const artifact = artifacts[0];
  const check = checks[0];
  const preview = (text: string) =>
    text.length > 96 ? `${text.slice(0, 95)}…` : text;
  return {
    ...summary,
    artifact: artifact && {
      pathPreview: preview(artifact.path),
      revision: artifact.revision,
    },
    check: check && {
      commandPreview: preview(check.command),
      cwdPreview: preview(check.cwd),
      callId: check.callId,
      exitCode: check.exitCode,
      revision: check.revision,
    },
  };
}

export interface WaitResult {
  completed: boolean;
  elapsedMs: number;
  taskIds?: readonly string[];
  waitFor?: "any";
  remainingTaskIds?: string[];
  succeeded?: boolean;
  missingTaskIds?: string[];
  interruptedBy?: "user_message" | "task_blocker";
  blockers?: TaskBlockerNotice[];
  resolvedBlockerIds?: string[];
  note?: string;
}

export type BlockerWaitDetails = Pick<
  WaitResult,
  "interruptedBy" | "blockers" | "resolvedBlockerIds" | "note"
>;

export function blockerWaitDetails(
  captured: TaskBlockerNotice[],
  pending: TaskBlockerNotice[],
): BlockerWaitDetails {
  const pendingIds = new Set(pending.map(({ blockerId }) => blockerId));
  const blockers = captured.filter(({ blockerId }) =>
    pendingIds.has(blockerId),
  );
  const resolved = captured
    .filter(({ blockerId }) => !pendingIds.has(blockerId))
    .map(({ blockerId }) => blockerId);
  return {
    interruptedBy: "task_blocker",
    blockers,
    resolvedBlockerIds: resolved.length ? resolved : undefined,
    note: blockers.length
      ? "A task needs a reply. Use message_task with its graphId, taskId, blockerId and message. To keep waiting for independent tasks, pass the blocker IDs you have already seen as seenBlockerIds."
      : "The blockers were resolved while the wait was returning. Continue waiting if you still need the result.",
  };
}

export function pausedWaitNote(graphId: string, interrupted: boolean): string {
  const queued = interrupted
    ? "A user message is queued. Answer it first. "
    : "";
  return `${queued}The graph is paused. Ask the user to run /graphs resume ${graphId} before waiting again.`;
}

export function wholeGraphWaitDetails(
  graph: TaskGraphSnapshot,
  elapsedMs: number,
  interrupted: boolean,
  blocked?: BlockerWaitDetails,
): WaitResult | undefined {
  if (graph.status === "paused") {
    return {
      completed: false,
      elapsedMs,
      interruptedBy: interrupted ? "user_message" : undefined,
      note: pausedWaitNote(graph.id, interrupted),
    };
  }
  if (blocked)
    return {
      completed: false,
      elapsedMs,
      ...blocked,
    };
  if (!interrupted) return undefined;
  const finished =
    graph.status !== "running" &&
    !graph.tasks.some((task) => task.status === "running");
  return {
    completed: finished,
    interruptedBy: "user_message",
    elapsedMs,
    note: finished
      ? "The graph finished as the user message arrived. Use these results, then answer the user."
      : "The graph is still running. A user message is queued; answer it, then call wait_graph again if you still need the result.",
  };
}

export function selectedWaitResult(
  graph: TaskGraphSnapshot,
  taskIds: readonly string[],
  waitFor: TaskWaitMode,
  elapsedMs: number,
  interrupted: boolean,
  blockerDetails?: BlockerWaitDetails,
) {
  const byId = new Map(graph.tasks.map((task) => [task.id, task]));
  const tasks: TaskNode[] = [];
  const missingTaskIds: string[] = [];
  for (const id of taskIds) {
    const task = byId.get(id);
    if (task) tasks.push(task);
    else missingTaskIds.push(id);
  }
  const finished = tasks.filter(({ status }) => isTerminalTaskState(status));
  const completed =
    waitFor === "any"
      ? finished.length > 0
      : missingTaskIds.length === 0 && finished.length === tasks.length;
  const blocked = completed ? undefined : blockerDetails;
  return graphResult(
    { ...graph, tasks },
    {
      wait: {
        taskIds,
        ...(waitFor === "any"
          ? {
              waitFor,
              remainingTaskIds: tasks
                .filter(({ status }) => !isTerminalTaskState(status))
                .map(({ id }) => id),
            }
          : {}),
        completed,
        elapsedMs,
        succeeded: completed
          ? finished.every(({ status }) => status === "completed")
          : undefined,
        missingTaskIds: missingTaskIds.length > 0 ? missingTaskIds : undefined,
        interruptedBy: interrupted ? "user_message" : blocked?.interruptedBy,
        blockers: blocked?.blockers,
        resolvedBlockerIds: blocked?.resolvedBlockerIds,
        note:
          graph.status === "paused"
            ? pausedWaitNote(graph.id, interrupted)
            : interrupted
              ? "A user message is queued. Answer it, then call wait_graph again if you still need the selected task results."
              : blocked?.note,
      },
    },
  );
}

export function graphResult(
  graph: TaskGraphSnapshot,
  {
    detailed = false,
    wait,
    metrics,
  }: {
    detailed?: boolean;
    wait?: WaitResult;
    metrics?: TaskGraphMetrics | null;
  } = {},
) {
  const content = JSON.stringify({
    ...graphMetadata(graph),
    tasks: graph.tasks.map((task) => taskSummary(task, detailed)),
    wait,
    metrics,
  });
  if (content.length <= maxOutputChars) return { content };

  const compact = JSON.stringify({
    ...graphMetadata(graph, true),
    tasks: graph.tasks.map((task) => ({
      ...taskStatus(task),
      evidence: task.evidence,
    })),
    detailsOmitted: true,
    wait,
    metrics,
  });
  if (compact.length <= maxOutputChars) return { content: compact };
  const summarized = (includePreview: boolean) =>
    JSON.stringify({
      ...graphMetadata(graph, true),
      tasks: graph.tasks.map((task) => ({
        ...taskStatus(task),
        evidenceSummary: evidenceSummary(task, includePreview),
      })),
      detailsOmitted: true,
      evidenceOmitted: graph.tasks.some((task) => task.evidence) || undefined,
      wait,
      metrics,
    });
  const previews = summarized(true);
  return {
    content: previews.length <= maxOutputChars ? previews : summarized(false),
  };
}

export function taskDetailResult(
  graph: TaskGraphSnapshot,
  taskId: string,
  continuation?: string,
  metrics?: TaskGraphMetrics | null,
) {
  const task = graph.tasks.find(({ id }) => id === taskId);
  if (!task) throw new Error(`Unknown task ${taskId} in graph ${graph.id}.`);
  const detail = taskSummary(task, true, { previewResult: false });
  if (continuation === undefined) {
    const content = JSON.stringify({
      ...graphMetadata(graph),
      tasks: [detail],
      metrics,
    });
    if (content.length <= maxOutputChars) return { content };
  }

  const taskJson = JSON.stringify(detail);
  // Bind the continuation to the task contents so changes elsewhere in the graph do not invalidate it.
  const fingerprint = sha256(`${graph.id}/${taskJson}`);
  let start = 0;
  if (continuation !== undefined) {
    const [offset, expectedFingerprint] = continuation.split(":");
    start = Number(offset);
    const code = taskJson.charCodeAt(start);
    if (
      expectedFingerprint !== fingerprint ||
      start >= taskJson.length ||
      (code >= 0xdc00 && code <= 0xdfff)
    ) {
      throw new Error(
        "Task detail continuation is stale or invalid. Call get_graph again with taskId and no continuation.",
      );
    }
  }

  const page = { ...graphMetadata(graph, true), taskId, metrics };
  const envelope = JSON.stringify({
    ...page,
    taskJsonChunk: "",
    nextContinuation: `${taskJson.length}:${fingerprint}`,
  });
  let budget = maxOutputChars - envelope.length;
  let end = start;
  // JSON.stringify already escaped control characters and lone surrogates.
  // In the enclosing string, quotes and backslashes take two characters each.
  for (const char of taskJson.slice(start, start + budget + 1)) {
    budget -= char === '"' || char === "\\" ? 2 : char.length;
    if (budget < 0) break;
    end += char.length;
  }
  return {
    content: JSON.stringify({
      ...page,
      taskJsonChunk: taskJson.slice(start, end),
      nextContinuation:
        end < taskJson.length ? `${end}:${fingerprint}` : undefined,
    }),
  };
}
