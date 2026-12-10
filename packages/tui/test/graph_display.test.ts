import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { TaskGraphSnapshot, TaskNode } from "@axiom/harness";
import {
  graphChangeLines,
  graphDetailLines,
  graphFooterLines,
  taskTitle,
} from "../src/terminal/graph_display.ts";

const task = (
  id: string,
  goal: string,
  status: TaskNode["status"],
  dependsOn: string[] = [],
): TaskNode => ({
  id,
  goal,
  status,
  dependsOn,
  inputs: [],
  deliverable: "Review findings",
  writeScope: [],
  acceptance: ["Review findings"],
  verification: ["Inspect result"],
});
const graph = (
  tasks: TaskNode[],
  status: TaskGraphSnapshot["status"] = "running",
): TaskGraphSnapshot => ({
  id: "a99a667d08ca9768",
  callId: "submit",
  revision: 1,
  definitionRevision: 1,
  promptNumber: 1,
  createdAt: "2026-12-05T00:00:00.000Z",
  status,
  tasks,
});

test("footer shows parallel work by readable goals within narrow terminal widths", () => {
  const current = graph([
    task("provider", "审查模型协议与配置子系统：请求与响应", "completed"),
    task("agentloop", "审查 Agent 运行循环、消息邮箱与工具调用", "running"),
    task("sessions", "审查会话持久化与上下文压缩", "running"),
    task("filetools", "审查文件操作与命令安全边界", "running"),
    task("webmedia", "审查网页授权与图像工具", "running"),
    task("graph", "审查 DAG 子任务调度", "ready"),
    task("tui", "审查终端交互与显示", "ready"),
  ]);
  for (const width of [40, 80]) {
    const lines = graphFooterLines([current], width);
    assert.equal(lines.length, 2);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    const plain = lines.map(stripTerminalSequences).join("\n");
    assert.match(plain, /Task graph · 1\/7 done · 4 running/);
    assert.doesNotMatch(plain, /provider|agentloop|a99a667d/);
    assert.match(plain, /Agent 运行循环/);
  }
  const detail = graphDetailLines(current, 80)
    .map(stripTerminalSequences)
    .join("\n");
  assert.match(detail, /Parallel roots · No dependency edges/);
  assert.match(detail, /审查模型协议与配置子系统/);
  assert.doesNotMatch(detail, /←/);
  assert.deepEqual(
    graphFooterLines([graph(current.tasks, "completed")], 80),
    [],
  );
});

test("a cancelled graph shows an unanswered blocker while its child is cleaning up", () => {
  const worker = {
    ...task("worker", "Inspect fixture", "running"),
    blocker: { id: "0123456789abcdef", question: "Which fixture?" },
  };
  const render = (status: TaskGraphSnapshot["status"]) =>
    graphDetailLines(graph([worker], status), 80)
      .map(stripTerminalSequences)
      .join("\n");
  assert.match(render("running"), /Needs reply · Which fixture\?/);
  const cancelled = render("cancelled");
  assert.match(cancelled, /Unanswered · Which fixture\?/);
  assert.doesNotMatch(cancelled, /Needs reply/);
});

test("detail view shows topological layers and every incoming dependency", () => {
  const before = graph([
    task("provider", "审查模型协议", "completed"),
    task("sessions", "审查会话持久化", "running"),
    task("merge", "综合验证两个子系统", "blocked", ["provider", "sessions"]),
  ]);
  const detail = graphDetailLines(before, 100)
    .map(stripTerminalSequences)
    .join("\n");
  assert.match(detail, /Layer 1 · Roots/);
  assert.match(detail, /Layer 2/);
  assert.match(detail, /综合验证两个子系统 · Dependencies 1\/2/);
  assert.match(detail, /← 审查模型协议 ✓ · 审查会话持久化 ●/);

  const after = graph([
    task("provider", "审查模型协议", "completed"),
    task("sessions", "审查会话持久化", "completed"),
    task("merge", "综合验证两个子系统", "running", ["provider", "sessions"]),
  ]);
  const change = graphChangeLines(before, after).join("\n");
  assert.match(change, /审查会话持久化/);
  assert.match(change, /"综合验证两个子系统" unblocked/);
  assert.match(change, /"综合验证两个子系统" started/);
});

test("multiple graphs remain visible until their last running task finishes", () => {
  const older = graph([task("review", "检查项目整体状态", "running")]);
  const newer = graph(
    [task("done", "整理已完成的审查", "completed")],
    "completed",
  );
  const lines = graphFooterLines([older, newer], 80)
    .map(stripTerminalSequences)
    .join("\n");
  assert.match(lines, /^Task graph · 0\/1 done · 1 running\n/);
  assert.match(lines, /检查项目整体状态/);
  assert.doesNotMatch(lines, /整理已完成的审查/);
  assert.match(
    graphFooterLines([newer], 80, graphChangeLines(older, newer)[0])[0]!,
    /Task graph completed/,
  );
  assert.match(
    graphDetailLines(older, 80, "review")[0]!,
    /0\/1 done · 1 running · 0 ready$/,
  );
});

test("task titles preserve their original colon style", () => {
  assert.equal(
    taskTitle(task("review", "Review: active graphs", "running")),
    "Review: active graphs",
  );
  assert.equal(
    taskTitle(task("review", "审查：活动图", "running")),
    "审查：活动图",
  );
});
