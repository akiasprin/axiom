import {
  createWorktreeAgentControls,
  readWorktreeDocket,
  type FlowInteractions,
  type SessionStore,
} from "@axiom/harness";
import type { CommandJobs } from "@axiom/harness/tools";
import { terminalColors } from "@axiom/settings";
import { terminalLabel } from "../terminal/tool_activity.ts";
import type { MainContext } from "./main_types.ts";

const { DIM, YELLOW, RESET } = terminalColors;

export function formatWorktreeStatusLine(
  session: SessionStore,
  includeStage = false,
  coordination?: ReturnType<
    NonNullable<MainContext["worktreeCoordinator"]>["getCachedSummary"]
  >,
): string {
  const docket = readWorktreeDocket(session, coordination);
  if (!docket) {
    if (!includeStage && coordination?.pendingReadyForMain) {
      return `Worktree · ${coordination.pendingReadyForMain} ready for main (/worktree inbox)`;
    }
    return includeStage ? "Worktree state: Inactive" : "";
  }
  const detail = docket.detail
    ?.replace(/^refs\/heads\//, "")
    .replace(/^refs\/tags\//, "tag ");
  const showStatus = docket.presentation.status !== "active";
  const coordNote = coordination?.previewError
    ? "merge preview unknown"
    : coordination?.mergeStatus === "conflict"
      ? `conflict (${coordination.conflictFiles?.length ?? 1})`
      : coordination?.behindMain
        ? `↓${coordination.behindMain} behind main`
        : coordination?.pathOverlaps
          ? `${coordination.pathOverlaps} overlap`
          : undefined;
  const status = terminalLabel(
    [
      includeStage
        ? { setup: "Setup", work: "Work", exit: "Exit" }[
            docket.presentation.stage
          ]
        : "Worktree",
      showStatus ? docket.status : undefined,
      detail,
      coordNote,
    ]
      .filter(Boolean)
      .join(" · "),
    210,
  );
  return includeStage ? `Worktree state: ${status}` : status;
}

export function publishWorktreeState(
  ctx: MainContext,
  owner: SessionStore,
): void {
  if (owner !== ctx.session) return;
  const coordination = ctx.worktreeCoordinator?.getCachedSummary();
  const docket = readWorktreeDocket(owner, coordination);
  const view = docket?.presentation;
  ctx.worktreeProgress = view?.status === "checking" ? view.summary : undefined;
  ctx.liveOutput.requestRender();
  ctx.bridgeHost?.publishDocket(docket);
  ctx.bridgeHost?.publishCoordination(coordination);
}

export function createMainWorktreeControls(
  ctx: MainContext,
  owner: SessionStore,
  jobs: CommandJobs | undefined,
  interactions: FlowInteractions & { onAccepted?: () => void },
) {
  return createWorktreeAgentControls(owner, {
    ...interactions,
    coordinator:
      ctx.worktreeCoordinatorSession === owner
        ? ctx.worktreeCoordinator
        : undefined,
    writersBusy: () => ctx.worktreeWritersBusy(jobs),
    onState: () => {
      publishWorktreeState(ctx, owner);
      void ctx.worktreeCoordinator?.refresh().catch(() => {});
    },
    onResult: (result, source) => {
      const { snapshot } = result;
      if (result.status === "ended") {
        ctx.enteredWorktreeIds.delete(snapshot.id);
        if (owner === ctx.session) {
          if (snapshot.state === "merged") {
            const branch =
              typeof snapshot.data.branch === "string"
                ? snapshot.data.branch.replace(/^refs\/heads\//, "")
                : "";
            ctx.bridgeHost?.addNoticeEntry({
              kicker: "Worktree exited",
              label: ["Merged", branch].filter(Boolean).join(" · "),
              title: snapshot.detail || "Worktree marked as merged.",
              meta: "Returned to main workspace",
              tone: "resolved",
            });
          } else if (snapshot.state === "retained") {
            ctx.bridgeHost?.addNoticeEntry({
              kicker: "Worktree exited",
              label: "Kept on disk",
              title:
                snapshot.detail ||
                "Returned to the original workspace without merging.",
              meta: "Your isolated files and Git history are preserved",
              tone: "neutral",
            });
          } else if (snapshot.state === "abandoned") {
            const incomplete = Boolean(snapshot.data.cleanup_error);
            ctx.bridgeHost?.addNoticeEntry({
              kicker: "Worktree exited",
              label: incomplete ? "Cleanup incomplete" : "Discarded",
              title: snapshot.detail || "Worktree discarded without merging.",
              meta: incomplete
                ? "Some files may remain on disk"
                : "Worktree removed · Returned to main workspace",
              tone: "denied",
            });
          } else if (snapshot.state === "current_checkout") {
            ctx.bridgeHost?.addNoticeEntry({
              kicker: "Worktree exited",
              label: "Current checkout",
              title: snapshot.detail || "Continuing in current checkout.",
              meta: "No isolated worktree created",
              tone: "neutral",
            });
          }
        }
        if (snapshot.detail) {
          ctx.liveOutput.write(`${terminalLabel(snapshot.detail, 260)}\n`);
        }
        return;
      }
      if (result.status === "blocked") {
        const message = terminalLabel(result.reason, 260);
        ctx.liveOutput.write(
          `${YELLOW}${message} Use /worktree resume to retry.${RESET}\n`,
        );
        ctx.bridgeHost?.addNoticeEntry({
          kicker: "Worktree",
          label: "Needs attention",
          title: message,
          meta: "Resume to retry",
          tone: "denied",
        });
        return;
      }
      if (result.status === "waiting") {
        ctx.liveOutput.write(
          `${DIM}[Worktree] ${readWorktreeDocket(owner)?.presentation.summary ?? "Paused"}. Use /worktree resume or ask the assistant to continue.${RESET}\n`,
        );
        return;
      }
      if (result.status === "agent") {
        if (
          owner === ctx.session &&
          snapshot.state === "work" &&
          !ctx.enteredWorktreeIds.has(snapshot.id)
        ) {
          ctx.enteredWorktreeIds.add(snapshot.id);
          const baseRef =
            typeof snapshot.data.base_ref === "string"
              ? snapshot.data.base_ref.replace(/^refs\/heads\//, "")
              : "";
          const baseCommit =
            typeof snapshot.data.base === "string"
              ? snapshot.data.base.slice(0, 12)
              : "";
          ctx.bridgeHost?.addNoticeEntry({
            kicker: "Worktree entered",
            label: baseRef || "Worktree",
            title: baseRef
              ? `Isolated worktree active from ${baseRef}`
              : "Isolated worktree active",
            meta: [baseCommit, "Find the checkout path in Status"]
              .filter(Boolean)
              .join(" · "),
            tone: "resolved",
          });
        }
        if (snapshot.detail) {
          ctx.liveOutput.write(
            `${DIM}[Worktree] ${terminalLabel(snapshot.detail, 260)}${RESET}\n`,
          );
        } else if (
          (source === "command" || source === "resume") &&
          snapshot.state === "work"
        ) {
          const base =
            typeof snapshot.data.base_ref === "string"
              ? snapshot.data.base_ref.replace(/^refs\/heads\//, "")
              : "";
          ctx.liveOutput.write(
            `${DIM}[Worktree] Active${base ? ` on ${terminalLabel(base, 120)}` : ""}.${RESET}\n`,
          );
        }
      }
    },
  });
}

// Startup recovery and explicit commands use the same local/remote arbitration.
export function createCommandWorktreeControls(
  ctx: MainContext,
  onAccepted?: () => void,
) {
  return createMainWorktreeControls(ctx, ctx.session, ctx.commandJobs, {
    onAccepted,
    signal: ctx.worktreeExit.signal,
    requestUserInput: (questions, signal, callId) => {
      const localTerminal = ctx.interactive;
      return ctx.bridgeHost
        ? ctx.bridgeHost.arbitrateUserInput(
            questions,
            signal,
            localTerminal && !ctx.bridgeHeadless
              ? (qs, sig) =>
                  ctx.requestTerminalUserInput(localTerminal, qs, sig)
              : undefined,
            callId,
          )
        : ctx.requestTerminalUserInput(localTerminal!, questions, signal);
    },
  });
}
