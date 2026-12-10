import type {
  TaskCheck,
  TaskGraphSnapshot,
  TaskNode,
} from "../tasks/task_graph.ts";

export const childTaskInstructions =
  "You are a child agent executing one assigned task. Do not spawn agents. Write workspace files only in your assigned paths. Use your own temp directory for verification scripts and scratch output. Messages from the parent session clarify your task within its assigned write paths and required checks. If required information or a decision is missing and you cannot continue, call report_task_blocker on its own when available. Resume after the parent's answer.";

export const coordinatorRepairInstructions = [
  "## Coordinating repairs after integration failures",
  "- Create a repair task with a fresh ID, narrow write scope, and the failing check and diagnostics. Reference the original graph, task IDs, and accepted artifact revisions. Reuse evidence from passing branches.",
  "- Use revise_graph to append a repair to a running graph when dependencies allow it. Otherwise use wait_graph until it settles, then submit_graph for a separate repair. If an artifact input changed, inspect its producer and restore or replace the accepted input before dispatch.",
  "- If a separate completed repair graph fixed tasks in a failed graph, call confirm_graph_repair with the original integration check arguments to rerun it and record the repair. In other cases, or if that tool is unavailable, rerun the check with exec_command in the parent. Keep failures open if the check fails.",
].join("\n");

export const childTaskVerificationFeedback = {
  missingWrite:
    "No write or edit succeeded in this task's write scope. Complete the file change before reporting success.",
  failedWrite:
    "A write or edit in this task's write scope failed without a later successful retry on that path. Resolve it before reporting success.",
  incompleteCheck: "The command did not complete successfully.",
  changedDuringCheck:
    "The workspace or working directory changed during the check.",
  changedDuringVerification:
    "The workspace changed during final verification. Inspect the current files before submitting again.",
} as const;

export function formatFailedTaskCheck(exitCode: number): string {
  return `The command did not pass (exit code ${exitCode}).`;
}

export function formatRequiredTaskCheckFeedback(
  check: TaskCheck,
  reason: string,
): string {
  return `Required check ${JSON.stringify(check)} did not pass. ${reason}\nFix the cause and submit your result again. Axiom verifies required checks at completion.`;
}

export function formatRequiredArtifactFeedback(file: string): string {
  return `Required artifact ${JSON.stringify(file)} is missing or unreadable. Ensure it exists as a regular file inside the task's write scope.`;
}

export function formatChildTaskPrompt(
  graph: TaskGraphSnapshot,
  task: TaskNode,
  options: {
    hasExecCommand: boolean;
    bypassSandbox?: boolean;
    hasMultipleConnectedDirs: boolean;
    artifactInputPaths?: readonly string[];
  },
): string {
  const upstream = graph.tasks
    .filter((other) => task.dependsOn.includes(other.id))
    .map(
      (other) =>
        `${other.id}: ${other.result ?? "No result."}${other.resultTruncated ? "… [Stored result truncated. Check the child transcript for the full response.]" : ""} (${other.sessionPath ?? "no transcript"})`,
    )
    .join("\n");
  const requiredChecks = task.requiredChecks ?? [];
  const checkExecution = options.bypassSandbox
    ? "Required checks run directly in Bash without a command sandbox or approval."
    : "Local checks use the read-only command sandbox. Virtualized checks run directly inside the virtualized environment.";
  return [
    `Task ${task.id}: ${task.goal}`,
    `Inputs:\n${task.inputs.join("\n") || "None"}`,
    ...(task.artifactInputs?.length
      ? [
          `Cross-graph artifact inputs:\n${task.artifactInputs
            .map(({ graphId, taskId, path, revision }, index) => {
              const executionPath = options.artifactInputPaths?.[index] ?? path;
              const variable = options.hasExecCommand
                ? ` · shell: "$AXIOM_ARTIFACT_INPUT_${index + 1}"`
                : "";
              return `${executionPath} · ${revision} · ${graphId}/${taskId}${variable}`;
            })
            .join("\n")}`,
        ]
      : []),
    `Completed dependencies:\n${upstream || "None"}`,
    ...(task.previousError
      ? [
          `Previous attempt failed:\n${task.previousError}\nInspect the current files before repairing or repeating work.`,
        ]
      : []),
    `Deliverable: ${task.deliverable}`,
    `Allowed workspace write paths: ${task.writeScope.join(", ") || "No workspace writes"}`,
    ...(options.bypassSandbox && options.hasExecCommand
      ? [
          "The write and edit tools enforce the assigned paths and allow your own scratch directory. Bash runs directly and can write outside that scope.",
        ]
      : []),
    ...(options.hasExecCommand
      ? [
          "Use $TMPDIR for temporary shell output. For read-only commands it is private to that command and removed on exit. Keep workspace changes within the assigned paths.",
        ]
      : []),
    ...(options.hasMultipleConnectedDirs
      ? [
          "Use absolute paths for file tools because multiple directories are connected.",
        ]
      : []),
    `Acceptance criteria:\n${task.acceptance.join("\n")}`,
    `Verification:\n${task.verification.join("\n")}`,
    ...(task.requiredArtifacts?.length
      ? [
          `These regular files must exist at completion.\n${task.requiredArtifacts.join("\n")}`,
        ]
      : []),
    ...(requiredChecks.length
      ? [
          `Axiom runs these required checks when you submit your final response. ${checkExecution} Put temporary outputs in scratch. A passing check you already ran with exec_command is reused if its inputs and workspace revision still match. Focus on completing the work, then report the changes and any checks you actually ran.\n${JSON.stringify(requiredChecks)}`,
        ]
      : []),
    "Complete this bounded task. Report changed files, checks actually performed, and unmet criteria. Do not claim unrun checks passed. The parent agent runs integration checks after all children finish.",
  ].join("\n\n");
}

/** Internal prompt text used to wake the root after a graph finishes unobserved. */
export function formatGraphNotice(
  graph: TaskGraphSnapshot,
  cleanText: (text: string) => string,
): string {
  const tasks = graph.tasks
    .map((task) => {
      const detail = task.status === "completed" ? task.result : task.error;
      const text = detail ? cleanText(detail) : "";
      const suffix = task.resultTruncated
        ? "… [Stored result truncated. See child transcript.]"
        : text.length > 240
          ? "… [Preview. Use get_graph with taskId.]"
          : "";
      const preview = text.slice(0, 240) + suffix;
      const goal = cleanText(task.goal).slice(0, 80);
      const line = `- ${task.id} (${goal}): ${task.status}${preview ? ` — ${preview}` : ""}`;
      if (!task.evidence || task.status !== "completed") return line;
      const { artifacts, checks } = task.evidence;
      const names = (text: string, limit: number) => {
        const cleaned = cleanText(text);
        return cleaned.length > limit
          ? `${cleaned.slice(0, limit - 1)}…`
          : cleaned;
      };
      const summary = [
        ...artifacts
          .slice(0, 3)
          .map(
            ({ path, revision }) =>
              `    Artifact ${names(path, 160)} · ${revision}`,
          ),
        ...checks
          .slice(0, 3)
          .map(
            ({ command, cwd, callId }) =>
              `    Passed ${names(command, 160)} · cwd ${names(cwd, 120)} · call ${names(callId, 64)}`,
          ),
      ];
      const omitted =
        Math.max(0, artifacts.length - 3) + Math.max(0, checks.length - 3);
      if (omitted)
        summary.push(
          `    ${omitted} more evidence item(s) in get_graph for ${task.id}`,
        );
      return [line, ...summary].join("\n");
    })
    .join("\n");
  return (
    `[internal] Task graph ${graph.id} finished with status "${graph.status}".\n` +
    (graph.persistenceError ? `${cleanText(graph.persistenceError)}\n` : "") +
    `${tasks}\n` +
    `This is a harness notification, not a user request. Call get_graph with graphId "${graph.id}" ` +
    "if you need more detail. Passed checks describe the recorded task state. Use verify_task to refresh evidence after relevant changes."
  );
}
