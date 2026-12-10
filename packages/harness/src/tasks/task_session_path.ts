import path from "node:path";
import { taskGraphDefaults } from "@axiom/settings";
import type { SessionStore } from "../session/session.ts";

/** Stable location available as soon as the worker starts writing its session. */
export function childTaskSessionPath(
  parent: Pick<SessionStore, "filePath" | "header">,
  graphId: string,
  taskId: string,
  retryId?: string,
): string {
  if (
    (retryId !== undefined &&
      !taskGraphDefaults.graphIdPattern.test(retryId)) ||
    [parent.header.id, graphId, taskId].some(
      (part) =>
        !part || part === "." || part === ".." || /[/\\\x00-\x1f]/.test(part),
    )
  ) {
    throw new Error("Invalid child session identifier.");
  }
  return path.join(
    path.dirname(parent.filePath),
    ".agents",
    parent.header.id,
    `${graphId}-${taskId}${retryId ? `.retry-${retryId}` : ""}.jsonl`,
  );
}
