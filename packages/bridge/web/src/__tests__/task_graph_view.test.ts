import { describe, expect, it } from "vitest";
import {
  describeTaskError,
  firstLine,
  formatDuration,
  formatTimer,
  graphElapsed,
  taskElapsed,
} from "../lib/task_graph_view.ts";

describe("task graph view helpers", () => {
  it("turns provider payloads into a title and one readable line", () => {
    const nested = describeTaskError(
      'Child git_merge ended with provider_error: Responses stream error: {"error":{"type":"usage_limit_reached","message":"ChatGPT: The usage limit has been reached"}}. Transcript: x.jsonl',
    );
    expect(nested.title).toBe("Usage limit reached");
    expect(nested.message).toBe("ChatGPT: The usage limit has been reached");

    const other = describeTaskError(
      'Child a ended with provider_error: Responses stream error: {"type":"server_error","message":"Upstream timed out"}',
    );
    expect(other).toMatchObject({
      title: "Provider error",
      message: "Upstream timed out",
    });

    const plain = describeTaskError(
      "Required check failed: npm test\n2 failed · 14 passed",
    );
    expect(plain).toMatchObject({
      title: "Task failed",
      message: "Required check failed: npm test",
    });
    expect(plain.raw).toContain("2 failed");
  });

  it("reads the first line of a Markdown report and formats times", () => {
    expect(firstLine("# 会话分析报告\n\n**结论：** 9 项完成")).toBe(
      "会话分析报告",
    );
    expect(firstLine("| a | b |\n|---|---|\n- `read.ts` fixed")).toBe(
      "read.ts fixed",
    );
    expect(formatTimer(247_000)).toBe("4:07");
    expect(formatTimer(3_729_000)).toBe("1:02:09");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(716_000)).toBe("11m 56s");
    expect(formatDuration(3_720_000)).toBe("1h 02m");
  });

  it("does not keep counting after a process exit with no recorded finish", () => {
    const task = {
      id: "worker",
      label: "Work",
      dependsOn: [],
      startedAt: "2026-12-15T12:00:00Z",
      status: "failed" as const,
    };
    expect(taskElapsed(task, Date.now())).toBeUndefined();
    expect(
      taskElapsed(
        { ...task, status: "running" },
        Date.parse("2026-12-15T12:01:05Z"),
      ),
    ).toBe(65000);
  });

  it("stops the graph clock at the last finished task once settled", () => {
    const graph = {
      id: "g",
      status: "failed" as const,
      createdAt: "2026-12-15T12:44:29.000Z",
      nodes: [
        {
          id: "a",
          label: "a",
          status: "completed" as const,
          dependsOn: [],
          finishedAt: "2026-12-15T12:52:11.000Z",
        },
        {
          id: "b",
          label: "b",
          status: "failed" as const,
          dependsOn: [],
          finishedAt: "2026-12-15T12:55:10.000Z",
        },
      ],
    };
    expect(graphElapsed(graph, Date.now())).toBe(641_000);
    expect(graphElapsed({ ...graph, createdAt: undefined }, 0)).toBeUndefined();
  });
});
