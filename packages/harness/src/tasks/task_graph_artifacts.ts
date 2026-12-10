import { taskGraphDefaults } from "@axiom/settings";
import { resolveSafePath, type FileScope } from "../tools/files/fs_utils.ts";
import {
  readRequiredArtifactRevision,
  readRequiredArtifactState,
  type ArtifactFileState,
} from "./task_acceptance.ts";
import {
  errorMessage,
  type TaskArtifactInput,
  type TaskGraphSnapshot,
  type TaskNode,
  type TaskOutcome,
} from "./task_graph_types.ts";

export async function verifyUpstreamArtifacts(
  scope: FileScope,
  graph: TaskGraphSnapshot,
  consumers: readonly TaskNode[],
  signal?: AbortSignal,
): Promise<void> {
  const byId = new Map(graph.tasks.map((task) => [task.id, task]));
  const verified = new Set<string>();
  for (const consumer of consumers) {
    const visited = new Set<string>();
    const latest = new Map<string, { producer: TaskNode; file: string }>();
    const visit = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      const producer = byId.get(id)!;
      for (const dependency of producer.dependsOn) visit(dependency);
      if (producer.status !== "completed") return;
      for (const file of producer.requiredArtifacts ?? []) {
        signal?.throwIfAborted();
        try {
          const { canonicalPath } = resolveSafePath(scope, file);
          // Overlapping producers are dependency-ordered. A later accepted version replaces an earlier one.
          latest.set(canonicalPath, { producer, file });
        } catch (error) {
          throw new Error(
            `Cannot reuse task ${producer.id}: ${errorMessage(error)}`,
          );
        }
      }
    };
    for (const dependency of consumer.dependsOn) visit(dependency);
    for (const { producer, file } of latest.values()) {
      const key = `${producer.id}\0${file}`;
      if (verified.has(key)) continue;
      let revision: string;
      try {
        revision = await readRequiredArtifactRevision(
          scope,
          producer,
          file,
          signal,
        );
      } catch (error) {
        signal?.throwIfAborted();
        throw new Error(
          `Cannot reuse task ${producer.id}: ${errorMessage(error)}`,
        );
      }
      if (
        !producer.evidence?.artifacts.some(
          (record) => record.path === file && record.revision === revision,
        )
      ) {
        throw new Error(
          `Cannot reuse task ${producer.id}: artifact ${JSON.stringify(file)} differs from its accepted revision.`,
        );
      }
      verified.add(key);
    }
  }
}

export async function verifyArtifactInputs(
  scope: FileScope,
  graphs: ReadonlyMap<string, TaskGraphSnapshot>,
  graphId: string,
  inputs: readonly TaskArtifactInput[],
  signal: AbortSignal,
): Promise<Map<string, ArtifactFileState>> {
  const verified = new Map<string, ArtifactFileState>();
  for (const input of inputs) {
    signal.throwIfAborted();
    const producer = graphs
      .get(input.graphId)
      ?.tasks.find(({ id }) => id === input.taskId);
    const source = `${input.graphId}/${input.taskId}`;
    const accepted = producer?.evidence?.artifacts.find(
      ({ path }) => path === input.path,
    );
    if (
      input.graphId === graphId ||
      producer?.status !== "completed" ||
      !accepted
    )
      throw new Error(
        `Artifact input has no accepted result in another graph: ${JSON.stringify(input.path)} from ${source}.`,
      );
    if (accepted.revision !== input.revision)
      throw new Error(
        `Artifact input revision was not accepted: ${JSON.stringify(input.path)} from ${source}. Requested ${input.revision}, accepted ${accepted.revision}.`,
      );
    let state: ArtifactFileState;
    try {
      state = await readRequiredArtifactState(
        scope,
        producer,
        input.path,
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(
        `Artifact input could not be verified from ${source}. ${errorMessage(error)}`,
      );
    }
    if (state.revision !== input.revision)
      throw new Error(
        `Artifact input version changed: expected ${input.revision}, found ${state.revision} in ${JSON.stringify(input.path)} from ${source}.`,
      );
    verified.set(input.path, state);
  }
  return verified;
}

export function taskResultPrefix(result: string, limit: number): string {
  return result.length <= limit
    ? result
    : result.slice(0, limit).replace(/[\ud800-\udbff]$/, "");
}

export function buildCompletedTask(
  scope: FileScope,
  task: TaskNode,
  outcome: TaskOutcome,
): TaskNode {
  const { sessionPath, evidence, result } = outcome;
  if (
    (task.requiredArtifacts ?? []).some(
      (file) =>
        !evidence?.artifacts.some(
          (item) => item.path === file && item.revision,
        ),
    ) ||
    (task.requiredChecks ?? []).some(
      (check) =>
        !evidence?.checks.some(
          (item) =>
            item.command === check.command &&
            item.cwd === (check.cwd ?? scope.connectedDirs[0]) &&
            item.callId &&
            item.exitCode === 0,
        ),
    )
  )
    return {
      ...task,
      sessionPath,
      status: "failed",
      error:
        "Child completion is missing required artifact or command evidence.",
    };
  return {
    ...task,
    sessionPath,
    status: "completed",
    result: taskResultPrefix(result, taskGraphDefaults.maxStoredResultChars),
    ...(result.length > taskGraphDefaults.maxStoredResultChars && {
      resultTruncated: true,
    }),
    ...(evidence && { evidence: structuredClone(evidence) }),
  };
}
