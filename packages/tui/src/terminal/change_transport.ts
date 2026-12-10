import type { WorktreeDiffView } from "./change_display.ts";
import type { GraphPanelOptions } from "./graph_panel.ts";
import { terminalLabel } from "./tool_activity.ts";

export type ChangeViewRequest =
  | { kind: "worktree_changes" }
  | { kind: "worktree_change_file"; snapshot: number; index: number };

export type ChangeViewContent = {
  lines: readonly string[];
  files?: WorktreeDiffView["files"];
  // The Docker attach relay rewrites request IDs. Keep the guest's snapshot ID intact.
  snapshot?: number;
};

/** Keep one file list per attached terminal and discard late replies after a reset. */
export class WorktreeChangeViews {
  private snapshot?: { id: number; view?: WorktreeDiffView };

  reset(): void {
    this.snapshot = undefined;
  }

  async query(
    panel: GraphPanelOptions | undefined,
    id: number,
    request: ChangeViewRequest,
  ): Promise<ChangeViewContent> {
    const load = panel?.loadChanges;
    if (!load) {
      this.reset();
      return { lines: ["No active worktree."] };
    }
    if (request.kind === "worktree_changes") this.snapshot = { id };
    const snapshot = this.snapshot;
    if (
      !snapshot ||
      (request.kind === "worktree_change_file" &&
        snapshot.id !== request.snapshot)
    )
      return { lines: ["Reopen Changes to refresh the file list."] };
    let result: ChangeViewContent;
    try {
      if (request.kind === "worktree_changes") {
        const view = await load();
        snapshot.view = view;
        result = { lines: view.summary, files: view.files, snapshot: id };
      } else {
        const { index } = request;
        const { view } = snapshot;
        if (
          !view ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          index >= view.files.length
        )
          return { lines: [] };
        result = { lines: await view.fileDiff(index) };
      }
    } catch (error) {
      const message = terminalLabel(
        error instanceof Error ? error.message : String(error),
        240,
      );
      result = { lines: [`Could not load worktree changes: ${message}`] };
    }
    if (!panel.loadChanges) this.reset();
    return snapshot === this.snapshot ? result : { lines: [] };
  }
}

export async function loadRemoteChanges(
  query: (request: ChangeViewRequest) => Promise<ChangeViewContent>,
): Promise<WorktreeDiffView> {
  const { lines, files, snapshot } = await query({ kind: "worktree_changes" });
  return {
    summary: lines,
    files: files ?? [],
    fileDiff: async (index) =>
      snapshot === undefined
        ? []
        : (await query({ kind: "worktree_change_file", snapshot, index }))
            .lines,
  };
}
