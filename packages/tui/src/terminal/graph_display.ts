import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { TaskGraphSnapshot, TaskNode } from "@axiom/harness";
import {
  formatChildTaskPrompt,
  formatGraphNotice as formatGraphNoticePrompt,
} from "@axiom/harness/prompts";
import { terminalColors } from "@axiom/settings";
import { renderMarkdownLines } from "./terminal_markdown.ts";
import { terminalText } from "./tool_activity.ts";

const { RESET, DIM, CYAN, GREEN, YELLOW, RED } = terminalColors;
const dim = (text: string) => `${DIM}${text}${RESET}`;
const cyan = (text: string) => `${CYAN}${text}${RESET}`;
const green = (text: string) => `${GREEN}${text}${RESET}`;
const yellow = (text: string) => `${YELLOW}${text}${RESET}`;
const red = (text: string) => `${RED}${text}${RESET}`;

function clean(text: string): string {
  return stripTerminalSequences(text)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fit(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return text;
  if (width === 1) return "…";
  return truncateToWidth(text, width);
}

export function taskPromptLines(
  graph: TaskGraphSnapshot,
  task: TaskNode,
  width: number,
  connectedDirs: readonly string[],
  savedPrompt?: string,
): string[] {
  const prompt =
    savedPrompt ??
    formatChildTaskPrompt(graph, task, {
      hasExecCommand: false,
      hasMultipleConnectedDirs: connectedDirs.length > 1,
    });
  const detail = task.error
    ? `Task error:\n${task.error}\n\n${prompt}`
    : prompt;
  return renderMarkdownLines(
    terminalText(detail, true).split("\n"),
    { fenced: false, connectedDirs },
    width,
  );
}

/** A human label from the task's goal; the machine ID never substitutes for a goal. */
export function taskTitle(task: TaskNode, width = 36): string {
  const goal = clean(task.goal);
  let title = goal.split(/[；;。，]/, 1)[0]?.trim() || goal;
  const colon = title.search(/[：:]/);
  if (colon >= 0) {
    const subject = title.slice(0, colon).trim();
    title =
      visibleWidth(subject) >= 18
        ? subject
        : `${subject}${title[colon]}${title
            .slice(colon + 1)
            .split("、")
            .slice(0, 2)
            .join("、")}`;
  }
  if (visibleWidth(title) > width && title.includes("、")) {
    const parts = title.split("、");
    const firstTwo = parts.slice(0, 2).join("、");
    title = visibleWidth(firstTwo) <= width ? firstTwo : parts[0]!;
  }
  return fit(title, width);
}

function mark(task: TaskNode): string {
  switch (task.status) {
    case "completed":
      return green("✓");
    case "running":
      return cyan("●");
    case "ready":
      return yellow("○");
    case "blocked":
      return dim("◇");
    case "failed":
      return red("✕");
    case "cancelled":
      return dim("×");
  }
}

export function taskStatus(task: TaskNode): string {
  switch (task.status) {
    case "completed":
      return "done";
    case "running":
      return "running";
    case "ready":
      return "ready";
    case "blocked":
      return "waiting for dependencies";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

const messageStatus = {
  queued: yellow("Queued"),
  delivered: green("Delivered"),
  undelivered: red("Undelivered"),
  unconfirmed: yellow("Unconfirmed"),
};

export function taskMessageLines(
  task: TaskNode,
  selectedMessageId?: string,
): string[] {
  if (!task.messages?.length) return [];
  return [
    dim("Parent messages"),
    ...task.messages.toReversed().map((message) => {
      const prefix = message.id === selectedMessageId ? cyan("  › ") : "  ";
      const attempt =
        message.retryId === task.retryId ? "" : dim(" · Previous attempt");
      return `${prefix}${messageStatus[message.status]}${attempt} · ${clean(message.preview ?? "") || clean(message.id)}`;
    }),
    "",
  ];
}

export function taskBlockerLine(
  task: TaskNode,
  graphStatus: TaskGraphSnapshot["status"],
  retryId?: string,
): string | undefined {
  const blocker = task.blocker;
  if (!blocker || blocker.retryId !== retryId) return;
  const reply = task.messages?.find(
    (message) => message.id === blocker.replyMessageId,
  );
  const waiting =
    graphStatus === "running" &&
    task.status === "running" &&
    retryId === task.retryId &&
    !blocker.replyMessageId;
  const status = waiting
    ? yellow("Needs reply")
    : reply?.status === "delivered"
      ? green("Answered")
      : reply?.status === "queued"
        ? yellow("Reply queued")
        : reply?.status === "unconfirmed"
          ? yellow("Reply unconfirmed")
          : dim("Unanswered");
  return `${status} · ${clean(blocker.question)}`;
}

function counts(graphs: readonly TaskGraphSnapshot[]) {
  const tasks = graphs.flatMap((graph) => graph.tasks);
  return {
    total: tasks.length,
    completed: tasks.filter((task) => task.status === "completed").length,
    running: tasks.filter((task) => task.status === "running").length,
    ready: tasks.filter((task) => task.status === "ready").length,
    blocked: tasks.filter((task) => task.status === "blocked").length,
    failed: tasks.filter((task) => task.status === "failed").length,
  };
}

/** At most two fixed-footer rows; finished graphs live in the transcript and /graphs. */
export function graphFooterLines(
  graphs: readonly TaskGraphSnapshot[],
  width: number,
  recentChange = "",
): string[] {
  const active = graphs.filter(
    (graph) => graph.status === "running" || graph.status === "paused",
  );
  if (width < 12) return [];
  if (!active.length) return recentChange ? [fit(recentChange, width)] : [];
  const count = counts(active);
  const paused = active.filter((graph) => graph.status === "paused");
  const heading = [
    active.length > 1 ? `${active.length} task graphs` : "Task graph",
    `${count.completed}/${count.total} done`,
    `${count.running} running`,
    ...(paused.length ? [`${paused.length} paused`] : []),
    ...(count.ready ? [`${count.ready} ready`] : []),
    ...(count.blocked ? [`${count.blocked} blocked`] : []),
    ...(count.failed ? [`${count.failed} failed`] : []),
  ].join(" · ");
  const priority: Record<TaskNode["status"], number> = {
    failed: 0,
    running: 1,
    blocked: 2,
    ready: 3,
    completed: 4,
    cancelled: 5,
  };
  const tasks = active.flatMap((graph) => graph.tasks);
  const important = tasks
    .filter((task) => task.status === "running" || task.status === "failed")
    .sort((a, b) => priority[a.status] - priority[b.status]);
  const candidates = important.length
    ? important
    : tasks
        .filter((task) => task.status === "blocked" || task.status === "ready")
        .sort((a, b) => priority[a.status] - priority[b.status]);
  const maxShown = width < 75 ? 1 : 2;
  const labelWidth = Math.max(
    8,
    Math.min(30, Math.floor((width - 18 - (maxShown - 1) * 3) / maxShown)),
  );
  const pieces = candidates
    .slice(0, maxShown)
    .map((task) => `${mark(task)} ${taskTitle(task, labelWidth - 2)}`);
  const hidden = candidates.length - pieces.length;
  const detail =
    recentChange ||
    [
      pieces.join(" · "),
      hidden > 0 ? `+${hidden} more` : "",
      paused.length === 1 ? `/graphs resume ${paused[0]!.id}` : "/graphs",
    ]
      .filter(Boolean)
      .join(" · ");
  return [fit(heading, width), fit(detail, width)];
}

export function graphTaskLayers(graph: TaskGraphSnapshot): TaskNode[][] {
  const byId = new Map(graph.tasks.map((task) => [task.id, task]));
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (task: TaskNode): number => {
    if (depths.has(task.id)) return depths.get(task.id)!;
    if (visiting.has(task.id)) return 0;
    visiting.add(task.id);
    const level = task.dependsOn.length
      ? Math.max(
          ...task.dependsOn.map((id) => {
            const parent = byId.get(id);
            return parent ? depth(parent) + 1 : 0;
          }),
        )
      : 0;
    visiting.delete(task.id);
    depths.set(task.id, level);
    return level;
  };
  const result: TaskNode[][] = [];
  for (const task of graph.tasks) (result[depth(task)] ??= []).push(task);
  return result;
}

/** Topological rows show each node once and name every incoming dependency edge. */
export function graphDetailLines(
  graph: TaskGraphSnapshot,
  width: number,
  selectedTask?: string,
): string[] {
  const count = counts([graph]);
  const edges = graph.tasks.reduce(
    (total, task) => total + task.dependsOn.length,
    0,
  );
  const lines = [
    `Task graph ${graph.id} · ${graph.status} · ${count.completed}/${count.total} done · ${count.running} running · ${count.ready} ready`,
  ];
  if (count.blocked) lines[0] += ` · ${count.blocked} blocked`;
  if (count.failed) lines[0] += ` · ${count.failed} failed`;
  if (!edges) lines.push(dim("  Parallel roots · No dependency edges"));
  const byId = new Map(graph.tasks.map((task) => [task.id, task]));
  for (const [index, level] of graphTaskLayers(graph).entries()) {
    if (edges)
      lines.push(dim(`  Layer ${index + 1}${index === 0 ? " · Roots" : ""}`));
    for (const task of level) {
      const prefix = `  ${selectedTask === task.id ? cyan("› ") : "  "}${mark(task)} `;
      const doneDeps = task.dependsOn.filter(
        (id) => byId.get(id)?.status === "completed",
      ).length;
      const status =
        task.status === "blocked"
          ? `Dependencies ${doneDeps}/${task.dependsOn.length}`
          : task.status === "ready" && task.dependsOn.length
            ? "Dependencies met · ready"
            : taskStatus(task);
      const suffix = ` · ${status}`;
      lines.push(
        `${prefix}${taskTitle(task, Math.min(36, Math.max(8, width - visibleWidth(prefix) - visibleWidth(suffix))))}${dim(suffix)}`,
      );
      const blocker = taskBlockerLine(task, graph.status, task.retryId);
      if (blocker) lines.push(`      ${fit(blocker, width - 6)}`);
      if (task.messages?.length) {
        const messageCounts = {
          queued: 0,
          delivered: 0,
          undelivered: 0,
          unconfirmed: 0,
        };
        for (const message of task.messages) messageCounts[message.status]++;
        const summary = Object.entries(messageCounts)
          .filter(([, count]) => count > 0)
          .map(([state, count]) => `${count} ${state}`)
          .join(" · ");
        lines.push(dim(`      Parent messages · ${summary}`));
      }
      if (task.dependsOn.length) {
        const parents = task.dependsOn.map((id) => {
          const parent = byId.get(id);
          return parent
            ? `${taskTitle(parent, 28)} ${stripTerminalSequences(mark(parent))}`
            : id;
        });
        lines.push(
          `${selectedTask === undefined ? "      ← " : dim("      ╰─ ← ")}${parents.join(" · ")}`,
        );
      }
      if (task.error)
        lines.push(
          `      ${red(fit(clean(task.error), Math.max(8, width - 6)))}`,
        );
    }
  }
  return lines;
}

/** One compact update after the scheduler's synchronous status changes are coalesced. */
export function graphChangeLines(
  before: TaskGraphSnapshot | undefined,
  after: TaskGraphSnapshot,
): string[] {
  const previous = new Map(
    before?.tasks.map((task) => [task.id, task.status]) ?? [],
  );
  const changed = (status: TaskNode["status"]) =>
    after.tasks.filter(
      (task) => task.status === status && previous.get(task.id) !== status,
    );
  const renderNames = (tasks: TaskNode[]) => {
    const names = tasks
      .slice(0, 2)
      .map((task) => `"${taskTitle(task, 22)}"`)
      .join(", ");
    return `${names}${tasks.length > 2 ? ` (+${tasks.length - 2} more)` : ""}`;
  };
  if (!before) {
    const count = counts([after]);
    return [
      `Task graph started · ${count.running} running · ${count.ready} ready${count.blocked ? ` · ${count.blocked} blocked` : ""}`,
    ];
  }
  const parts: string[] = [];
  const completed = changed("completed");
  const failed = changed("failed");
  const cancelled = changed("cancelled");
  const unlocked = after.tasks.filter(
    (task) =>
      previous.get(task.id) === "blocked" &&
      (task.status === "ready" || task.status === "running"),
  );
  const started = changed("running");
  if (completed.length) parts.push(`${renderNames(completed)} done`);
  if (failed.length) parts.push(`${renderNames(failed)} failed`);
  if (cancelled.length) parts.push(`${renderNames(cancelled)} cancelled`);
  if (unlocked.length) parts.push(`${renderNames(unlocked)} unblocked`);
  if (started.length) parts.push(`${renderNames(started)} started`);
  if (after.status !== before.status) parts.push(`Task graph ${after.status}`);
  return parts.length ? [`Task update · ${parts.join(" → ")}`] : [];
}

export function formatGraphNotice(graph: TaskGraphSnapshot): string {
  return formatGraphNoticePrompt(graph, clean);
}
