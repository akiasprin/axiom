import type { AgentTool, ToolRegistry } from "@axiom/core";
import { taskGraphDefaults, toolDefaults } from "@axiom/settings";
import type { WorkspaceChanges } from "../../changes/workspace_changes.ts";
import { toolPrompts } from "../../prompts/tools.ts";
import type { SessionStore } from "../../session/session.ts";
import {
  isTerminalTaskState,
  TaskGraphScheduler,
  type TaskBlockerNotice,
  type TaskDefinition,
  type TaskGraphSnapshot,
  type TaskNode,
  type TaskVerifier,
  type TaskWaitMode,
} from "../../tasks/task_graph.ts";
import {
  blockerWaitDetails,
  graphResult,
  isTerminalGraph,
  selectedWaitResult,
  taskDetailResult,
  wholeGraphWaitDetails,
} from "./task_graph_format.ts";

const string = (maxLength: number = taskGraphDefaults.maxTaskTextChars) => ({
  type: "string",
  minLength: 1,
  maxLength,
});
const strings = ({
  minItems,
  maxItems,
  maxItemChars = taskGraphDefaults.maxListItemChars,
}: {
  minItems: number;
  maxItems: number;
  maxItemChars?: number;
}) => ({
  type: "array",
  minItems,
  maxItems,
  items: string(maxItemChars),
});
const idSchema = {
  type: "string",
  pattern: taskGraphDefaults.graphIdPattern.source,
};
const taskIdSchema = {
  type: "string",
  pattern: taskGraphDefaults.taskIdPattern.source,
};
const confirmRepairTool = "confirm_graph_repair";

interface GraphRepairConfirmation {
  graphId: string;
  repairGraphId: string;
  tasks: Array<Pick<TaskNode, "id" | "retryId">>;
}

export function createConfirmGraphRepairTool(
  scheduler: TaskGraphScheduler,
  registry: ToolRegistry,
  changes?: WorkspaceChanges,
):
  | AgentTool<{
      graphId: string;
      repairGraphId: string;
      taskIds: string[];
      integrationCheck: Record<string, unknown>;
    }>
  | undefined {
  const shell = registry
    .getDefinitions()
    .find(({ name }) => name === "exec_command");
  if (!shell) return undefined;
  const properties = shell.parameters.properties;
  const hasProperties = typeof properties === "object" && properties !== null;
  const supportsMode = hasProperties && Object.hasOwn(properties, "mode");
  // The exec_command tool already describes these arguments. Keep its validation rules.
  const integrationCheckSchema = hasProperties
    ? {
        ...shell.parameters,
        properties: Object.fromEntries(
          Object.entries(properties).map(
            ([key, { description, ...schema }]) => [key, schema],
          ),
        ),
      }
    : shell.parameters;
  return {
    name: confirmRepairTool,
    description: toolPrompts.taskGraph.confirmRepair,
    parameters: {
      type: "object",
      properties: {
        graphId: idSchema,
        repairGraphId: idSchema,
        taskIds: {
          type: "array",
          ...taskGraphDefaults.tasks,
          items: taskIdSchema,
        },
        integrationCheck: integrationCheckSchema,
      },
      required: ["graphId", "repairGraphId", "taskIds", "integrationCheck"],
      additionalProperties: false,
    },
    async execute({ graphId, repairGraphId, taskIds, integrationCheck }, ctx) {
      const source = scheduler.get(graphId);
      const repair = scheduler.get(repairGraphId);
      if (
        source.status !== "failed" ||
        source.persistenceError ||
        !source.tasks.every(({ status }) => isTerminalTaskState(status))
      )
        throw new Error("The original graph must be settled and failed.");
      if (repair.id === source.id || repair.status !== "completed")
        throw new Error("A separate completed repair graph is required.");
      const tasks = [...new Set(taskIds)].map((id) => {
        const task = source.tasks.find((entry) => entry.id === id);
        if (task?.status !== "failed")
          throw new Error(`Task ${id} is not failed in graph ${graphId}.`);
        return { id, retryId: task.retryId };
      });
      const check = { ...integrationCheck };
      if (supportsMode) {
        check.mode = "foreground";
        delete check.yield_after_ms;
        delete check.watch_progress;
      }
      const { args, result } = await registry.execute(
        "exec_command",
        JSON.stringify(check),
        ctx,
      );
      await changes?.record("exec_command", args, result);
      if (result.isError || result.meta?.exitCode !== 0)
        return { ...result, isError: true };
      ctx.signal?.throwIfAborted();
      const current = scheduler.get(graphId);
      if (
        current.status !== "failed" ||
        current.persistenceError ||
        tasks.some(
          ({ id, retryId }) =>
            !current.tasks.some(
              (task) =>
                task.id === id &&
                task.retryId === retryId &&
                task.status === "failed",
            ),
        )
      ) {
        return {
          content: `ERROR: The integration check ran and passed (exit_code=0), but repair confirmation was NOT recorded because the original failure changed during integration verification. Inspect both graphs with get_graph before rerunning the command.\n${result.content}`,
          isError: true,
          truncated: result.truncated,
        };
      }
      const confirmation: GraphRepairConfirmation = {
        graphId,
        repairGraphId,
        tasks,
      };
      return {
        content: `${JSON.stringify(confirmation)}\n${result.content}`,
        truncated: result.truncated,
      };
    },
  };
}

export function getGraphRepairConfirmations(
  session: SessionStore,
): GraphRepairConfirmation[] {
  const pending = new Set<string>();
  const confirmations: GraphRepairConfirmation[] = [];
  for (const [index, item] of session.getItems().entries()) {
    if (!("type" in item) || typeof item.call_id !== "string") continue;
    if (item.type === "function_call" && item.name === confirmRepairTool) {
      pending.add(item.call_id);
    } else if (
      item.type === "function_call_output" &&
      pending.delete(item.call_id) &&
      !session.isToolOutputError(index) &&
      typeof item.output === "string"
    ) {
      try {
        confirmations.push(JSON.parse(item.output.split("\n", 1)[0]!));
      } catch {
        // An interrupted call has no confirmation.
      }
    }
  }
  return confirmations;
}

export function graphOutcomeSucceeded(
  graph: TaskGraphSnapshot,
  confirmations: readonly GraphRepairConfirmation[],
): boolean {
  if (graph.status === "completed") return true;
  if (graph.status !== "failed" || graph.persistenceError) return false;
  const confirmed = confirmations.filter(({ graphId }) => graphId === graph.id);
  return graph.tasks.every(
    (task) =>
      task.status === "completed" ||
      (task.status === "failed" &&
        confirmed.some(({ tasks }) =>
          tasks.some(
            ({ id, retryId }) => id === task.id && retryId === task.retryId,
          ),
        )),
  );
}

const nodeSchema = {
  type: "object",
  properties: {
    id: taskIdSchema,
    goal: string(),
    dependsOn: {
      ...strings(taskGraphDefaults.dependsOn),
      description:
        "Prerequisite task IDs. On revision, omit to keep or pass [] to clear.",
    },
    inputs: {
      ...strings(taskGraphDefaults.inputs),
      description: toolPrompts.taskGraph.inputs,
    },
    artifactInputs: {
      type: "array",
      ...taskGraphDefaults.artifactInputs,
      description: toolPrompts.taskGraph.artifactInputs,
      items: {
        type: "object",
        properties: {
          graphId: idSchema,
          taskId: taskIdSchema,
          path: string(taskGraphDefaults.artifactInputPathChars),
          revision: {
            type: "string",
            pattern: taskGraphDefaults.artifactRevisionPattern.source,
          },
        },
        required: ["graphId", "taskId", "path", "revision"],
        additionalProperties: false,
      },
    },
    deliverable: {
      ...string(taskGraphDefaults.maxDeliverableChars),
      description: toolPrompts.taskGraph.deliverable,
    },
    writeScope: {
      type: "array",
      items: string(taskGraphDefaults.maxListItemChars),
    },
    acceptance: strings(taskGraphDefaults.acceptance),
    verification: strings(taskGraphDefaults.verification),
    requiredArtifacts: {
      ...strings(taskGraphDefaults.requiredArtifacts),
      description: toolPrompts.taskGraph.requiredArtifacts,
    },
    requiredChecks: {
      type: "array",
      ...taskGraphDefaults.requiredChecks,
      description: toolPrompts.taskGraph.requiredChecks,
      items: {
        type: "object",
        properties: {
          command: string(taskGraphDefaults.maxCheckCommandChars),
          cwd: {
            ...string(taskGraphDefaults.maxListItemChars),
            description: toolPrompts.taskGraph.cwd,
          },
          inputs: {
            ...strings(taskGraphDefaults.checkInputs),
            description: toolPrompts.taskGraph.checkInputs,
          },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
  required: [
    "id",
    "goal",
    "inputs",
    "deliverable",
    "writeScope",
    "acceptance",
    "verification",
  ],
  additionalProperties: false,
};

function cancelGraphOnAbort(
  scheduler: TaskGraphScheduler,
  graph: TaskGraphSnapshot,
  signal?: AbortSignal,
): void {
  if (!signal || graph.status !== "running") return;
  const cancel = () => scheduler.cancel(graph.id);
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  void scheduler
    .wait(graph.id)
    .then(() => signal.removeEventListener("abort", cancel));
}

export function createTaskGraphTools(
  scheduler: TaskGraphScheduler,
  verifier?: TaskVerifier,
): AgentTool<any>[] {
  return [
    {
      name: "submit_graph",
      description: toolPrompts.taskGraph.submit,
      parameters: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            ...taskGraphDefaults.tasks,
            items: nodeSchema,
          },
        },
        required: ["tasks"],
        additionalProperties: false,
      },
      execute({ tasks }: { tasks: TaskDefinition[] }, ctx) {
        const graph = scheduler.submit(tasks, ctx.callId ?? "");
        cancelGraphOnAbort(scheduler, graph, ctx.signal);
        return graphResult(graph);
      },
    },
    {
      name: "get_graph",
      description: toolPrompts.taskGraph.get,
      parallelSafe: true,
      parameters: {
        type: "object",
        properties: {
          graphId: idSchema,
          taskId: {
            ...taskIdSchema,
            description: toolPrompts.taskGraph.taskId,
          },
          continuation: {
            type: "string",
            pattern: "^[1-9][0-9]{0,15}:[a-f0-9]{64}$",
            description: toolPrompts.taskGraph.continuation,
          },
          includeMetrics: {
            type: "boolean",
            description: toolPrompts.taskGraph.includeMetrics,
          },
        },
        required: ["graphId"],
        additionalProperties: false,
      },
      execute({
        graphId,
        taskId,
        continuation,
        includeMetrics,
      }: {
        graphId: string;
        taskId?: string;
        continuation?: string;
        includeMetrics?: boolean;
      }) {
        if (continuation !== undefined && taskId === undefined) {
          throw new Error("get_graph requires taskId with continuation.");
        }
        const graph = scheduler.get(graphId);
        const metrics = includeMetrics
          ? (scheduler.getMetrics(graphId) ?? null)
          : undefined;
        if (taskId !== undefined)
          return taskDetailResult(graph, taskId, continuation, metrics);
        const result = graphResult(graph, { detailed: true, metrics });
        if (isTerminalGraph(graph)) scheduler.markObserved(graphId);
        return result;
      },
    },
    ...(verifier
      ? [
          {
            name: "verify_task",
            description: toolPrompts.taskGraph.verify,
            parameters: {
              type: "object",
              properties: { graphId: idSchema, taskId: taskIdSchema },
              required: ["graphId", "taskId"],
              additionalProperties: false,
            },
            async execute({ graphId, taskId }, { signal, turn }) {
              const result = await scheduler.verifyTask(
                graphId,
                taskId,
                verifier,
                turn,
                signal,
              );
              return {
                content: JSON.stringify(result),
                isError: result.checks.some(
                  ({ status }) => status === "failed" || status === "deferred",
                ),
              };
            },
          } satisfies AgentTool<{ graphId: string; taskId: string }>,
        ]
      : []),
    {
      name: "revise_graph",
      description: toolPrompts.taskGraph.revise,
      parameters: {
        type: "object",
        properties: {
          graphId: idSchema,
          expectedRevision: {
            type: "integer",
            minimum: 1,
            description: "Use the graph's definitionRevision from get_graph.",
          },
          tasks: {
            type: "array",
            ...taskGraphDefaults.tasks,
            items: nodeSchema,
          },
        },
        required: ["graphId", "expectedRevision", "tasks"],
        additionalProperties: false,
      },
      execute({
        graphId,
        expectedRevision,
        tasks,
      }: {
        graphId: string;
        expectedRevision: number;
        tasks: TaskDefinition[];
      }) {
        return graphResult(scheduler.revise(graphId, tasks, expectedRevision));
      },
    },
    {
      name: "retry_graph",
      description: toolPrompts.taskGraph.retry,
      parameters: {
        type: "object",
        properties: {
          graphId: idSchema,
          expectedRevision: {
            type: "integer",
            minimum: 1,
            description:
              "Use the failed graph's runtime revision from get_graph.",
          },
        },
        required: ["graphId", "expectedRevision"],
        additionalProperties: false,
      },
      async execute(
        {
          graphId,
          expectedRevision,
        }: { graphId: string; expectedRevision: number },
        { signal, callId },
      ) {
        const graph = await scheduler.retry(graphId, expectedRevision, {
          signal,
          callId,
        });
        cancelGraphOnAbort(scheduler, graph, signal);
        return graphResult(graph);
      },
    },
    {
      name: "message_task",
      description: toolPrompts.taskGraph.message,
      parameters: {
        type: "object",
        properties: {
          graphId: idSchema,
          taskId: taskIdSchema,
          message: {
            ...string(taskGraphDefaults.maxMessageChars),
            description: "Text clarification for the current running task.",
          },
          messageId: {
            ...string(64),
            description:
              "A message ID returned by a previous message_task call.",
          },
          blockerId: {
            ...idSchema,
            description:
              "Blocker ID to answer from wait_graph. Use with message.",
          },
        },
        required: ["graphId", "taskId"],
        additionalProperties: false,
      },
      execute(
        {
          graphId,
          taskId,
          message,
          messageId,
          blockerId,
        }: {
          graphId: string;
          taskId: string;
          message?: string;
          messageId?: string;
          blockerId?: string;
        },
        { callId, signal },
      ) {
        signal?.throwIfAborted();
        if ((message === undefined) === (messageId === undefined))
          throw new Error(
            "Provide either message to send or messageId to check delivery.",
          );
        if (blockerId !== undefined && message === undefined)
          throw new Error("Replying to a blocker requires message.");
        const entry =
          messageId === undefined
            ? scheduler.sendMessage(
                graphId,
                taskId,
                message!,
                callId ?? "",
                blockerId,
              )
            : scheduler.getMessage(graphId, taskId, messageId);
        return {
          content: JSON.stringify({
            graphId,
            taskId,
            messageId: entry.id,
            status: entry.status,
            retryId: entry.retryId,
            blockerId,
          }),
        };
      },
    },
    {
      name: "wait_graph",
      description: toolPrompts.taskGraph.wait,
      parameters: {
        type: "object",
        properties: {
          graphId: idSchema,
          taskIds: {
            type: "array",
            ...taskGraphDefaults.tasks,
            items: taskIdSchema,
            description: toolPrompts.taskGraph.waitTaskIds,
          },
          waitFor: {
            type: "string",
            enum: ["all", "any"],
            description: toolPrompts.taskGraph.waitFor,
          },
          seenBlockerIds: {
            type: "array",
            maxItems: taskGraphDefaults.maxSlots,
            items: idSchema,
            description:
              "IDs of blockers you have already seen and intentionally left pending while waiting for independent tasks.",
          },
        },
        required: ["graphId"],
        additionalProperties: false,
      },
      async execute(
        {
          graphId,
          taskIds,
          waitFor = "all",
          seenBlockerIds,
        }: {
          graphId: string;
          taskIds?: string[];
          waitFor?: TaskWaitMode;
          seenBlockerIds?: string[];
        },
        ctx,
      ) {
        const { signal, interruptSignal } = ctx;
        const interruption = interruptSignal && new AbortController();
        // Match a private abort reason so validation errors stay visible when a user message arrives.
        const userMessage = new Error("A user message is queued.");
        const interrupt = () => interruption?.abort(userMessage);
        if (interruptSignal?.aborted) interrupt();
        else
          interruptSignal?.addEventListener("abort", interrupt, { once: true });
        const waitSignal =
          signal && interruption
            ? AbortSignal.any([signal, interruption.signal])
            : (signal ?? interruption?.signal);
        const startedAt = performance.now();
        let snapshot: TaskGraphSnapshot;
        let blockers: TaskBlockerNotice[] = [];
        let elapsedMs: number;
        let interrupted = false;
        try {
          ({ graph: snapshot, blockers } = await scheduler.waitWithReason(
            graphId,
            waitSignal,
            taskIds,
            {
              measureParentWait: true,
              waitFor,
              returnOnBlocker: true,
              seenBlockerIds,
            },
          ));
        } catch (error) {
          if (signal?.aborted || error !== userMessage) throw error;
          interrupted = true;
          snapshot = scheduler.get(graphId);
        } finally {
          elapsedMs = Math.round(performance.now() - startedAt);
          interruptSignal?.removeEventListener("abort", interrupt);
        }
        const blocked = blockers.length
          ? blockerWaitDetails(blockers, scheduler.pendingBlockers())
          : undefined;
        if (taskIds !== undefined)
          return selectedWaitResult(
            snapshot,
            taskIds,
            waitFor,
            elapsedMs,
            interrupted,
            blocked,
          );
        if (isTerminalGraph(snapshot)) scheduler.markObserved(graphId);
        return graphResult(snapshot, {
          wait: wholeGraphWaitDetails(
            snapshot,
            elapsedMs,
            interrupted,
            blocked,
          ),
        });
      },
    },
    {
      name: "cancel_graph",
      description: toolPrompts.taskGraph.cancel,
      parameters: {
        type: "object",
        properties: { graphId: idSchema },
        required: ["graphId"],
        additionalProperties: false,
      },
      async execute({ graphId }: { graphId: string }) {
        scheduler.cancel(graphId);
        const graph = await scheduler.wait(graphId);
        scheduler.markObserved(graphId);
        return graphResult(graph);
      },
    },
  ];
}
