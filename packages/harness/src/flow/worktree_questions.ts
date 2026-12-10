import type { FlowBindings } from "./runtime.ts";
import type { FlowData, FlowQuestion, FlowSnapshot } from "./state.ts";
import {
  errorMessage,
  line,
  question,
  shortBranch,
  text,
  type Choice,
} from "./worktree_helpers.ts";

function worktreeDetails(data: FlowData): string {
  const base = text(data, "base");
  const ref = shortBranch(text(data, "base_ref"));
  const branch = shortBranch(text(data, "branch"));
  return [
    `Repository   ${line(text(data, "repository"), 4096)}`,
    `Checkout     ${line(text(data, "checkout"), 4096)}`,
    ...(branch ? [`Branch       ${line(branch, 2000)}`] : []),
    `Base         ${ref && ref !== base ? `${line(ref, 2000)} · ` : ""}${base.slice(0, 12)}`,
  ].join("\n");
}

function changeCounts(stats: {
  files: number;
  added: number;
  removed: number;
}): string {
  return `${stats.files} changed file${stats.files === 1 ? "" : "s"} · +${stats.added} / −${stats.removed} lines`;
}

export type DiscardReview = {
  discard_approval: string;
  discard_summary: {
    files: number;
    added: number;
    removed: number;
    binary: number;
    local_commits: number;
  };
};

async function buildDiscardQuestion(
  snapshot: FlowSnapshot,
  review: (snapshot: FlowSnapshot) => Promise<DiscardReview>,
): Promise<FlowQuestion> {
  const { data } = snapshot;
  const keep: Choice = {
    id: "keep",
    label: "Keep worktree",
    description: "Continue working in this worktree.",
    result: { event: "revise" },
  };
  const presentation = { actionButtons: true, cancelLabel: "Decide later" };
  let reviewed: DiscardReview;
  try {
    reviewed = await review(snapshot);
  } catch (error) {
    return question(
      "discard_worktree",
      "Deletion blocked",
      `Could not check what would be deleted. No files were removed. ${errorMessage(error)}`,
      [
        keep,
        {
          id: "retry",
          label: "Retry review",
          description:
            "Check the worktree again before deciding whether to delete it.",
          result: { event: "refresh" },
        },
      ],
      undefined,
      presentation,
    );
  }
  const stats = reviewed.discard_summary;
  const localCommits = `${stats.local_commits} local commit${stats.local_commits === 1 ? "" : "s"}`;
  const counts = `${changeCounts(stats)} · ${localCommits}`;
  const warning =
    "Untracked ignored files are also deleted. They aren’t included in these counts.";
  const hasBranch = Boolean(shortBranch(text(data, "branch")));
  const scopeNote = hasBranch
    ? "This removes the linked worktree directory and its temporary worktree branch. Other branches and the main checkout stay unchanged."
    : "This removes the isolated worktree directory and its internal refs. Main and other branches stay unchanged.";
  const details = [
    worktreeDetails(data),
    `Changes      ${counts}`,
    ...(stats.binary
      ? [
          `Line counts exclude ${stats.binary} binary file${stats.binary === 1 ? "" : "s"}.`,
        ]
      : []),
    warning,
    scopeNote,
  ].join("\n");
  return question(
    "discard_worktree",
    "Delete worktree?",
    `${snapshot.detail ? `${snapshot.detail} ` : ""}Permanently delete this worktree? ${counts}. ${warning}`,
    [
      keep,
      {
        id: "discard",
        label: "Delete worktree",
        description: hasBranch
          ? "Delete this checkout, including ignored files and its temporary worktree branch. This cannot be undone."
          : "Delete this isolated checkout, including ignored files. This cannot be undone.",
        result: { event: "discard", data: reviewed },
      },
    ],
    undefined,
    { ...presentation, details },
  );
}

export function buildWorktreeQuestions(
  discardReview: (snapshot: FlowSnapshot) => Promise<DiscardReview>,
): FlowBindings["questions"] {
  return {
    "questions.discard_confirmation": ({ snapshot }) =>
      buildDiscardQuestion(snapshot, discardReview),
  };
}
