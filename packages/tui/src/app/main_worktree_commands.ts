import {
  activeWorktree,
  formatSubscriptionKey,
  parseSubscriptionArg,
  readWorktreeChanges,
  readWorktreeDocket,
  worktreeTaskScope,
  worktreeUnavailableReason,
} from "@axiom/harness";
import { terminalColors } from "@axiom/settings";
import type { BridgeSlashCommandResult } from "../../../bridge/src/protocol.ts";
import { formatWorktreeChanges } from "../terminal/change_display.ts";
import { ImageDraft } from "../terminal/image_input.ts";
import type { InteractiveTerminal } from "../terminal/interactive_input.ts";
import { terminalLabel, terminalText } from "../terminal/tool_activity.ts";
import type { AttachTerminalHost } from "./tui_attach.ts";
import type { DockerGuestTerminal } from "../docker/docker_terminal.ts";
import { continueIdleWork } from "./main_run.ts";
import type { MainContext } from "./main_types.ts";
import {
  createCommandWorktreeControls,
  formatWorktreeStatusLine,
} from "./main_worktree.ts";

const { DIM, YELLOW, RED, RESET } = terminalColors;

const WORKTREE_USAGE =
  "Usage: /worktree [ref | status | changes | sync | ready [--direct] [summary] | sub <main|session-id> | unsub <main|session-id> | inbox | accept [id] | notify <id|*> <text> | branch <name> | undo | dir [path|reset] | discard]";

export async function handleWorktreeCommand(
  ctx: MainContext,
  argument: string,
  terminal:
    InteractiveTerminal | DockerGuestTerminal | AttachTerminalHost | null,
  remote: BridgeSlashCommandResult | undefined,
  write: (text: string) => void,
): Promise<boolean> {
  if (!remote) ctx.draft = new ImageDraft();

  const failCmd = (message: string): boolean => {
    if (remote) throw new Error(message);
    write(`${RED}${terminalText(message)}${RESET}\n`);
    return true;
  };

  // 1. /worktree changes
  if (argument === "changes") {
    try {
      if (!worktreeTaskScope(ctx.session))
        throw new Error("No active worktree.");
      if (terminal && !remote) terminal.openChanges();
      else {
        const owner = ctx.session;
        const changes = await readWorktreeChanges(owner);
        if (ctx.session !== owner || !changes)
          throw new Error("No active worktree.");
        write(formatWorktreeChanges(changes));
      }
    } catch (error) {
      if (remote) throw error;
      write(`${terminalText((error as Error).message)}\n`);
    }
    return true;
  }

  // 2. /worktree status (workspace + live coordination radar)
  if (argument === "status") {
    const coord = await ctx.ensureWorktreeCoordinator(ctx.session);
    const refreshed = coord
      ? await coord.refresh().catch(() => undefined)
      : undefined;
    const summary = coord?.getCachedSummary();
    const workspace = readWorktreeDocket(ctx.session, summary)?.presentation;
    write(`${formatWorktreeStatusLine(ctx.session, true, summary)}\n`);
    if (summary?.previewError)
      write(`  ${terminalLabel(summary.previewError, 600)}\n`);
    const configuredDir = ctx.session.getWorktreeDir();
    write(
      `  Worktree directory: ${terminalText(configuredDir ?? `${ctx.session.filePath}.flow-data`)} (${configuredDir ? "custom" : "default"})\n`,
    );
    if (workspace) {
      write(`  Repository: ${terminalText(workspace.repository)}\n`);
      if (workspace.base) write(`  Base: ${terminalText(workspace.base)}\n`);
      if (workspace.branch)
        write(`  Branch: ${terminalText(workspace.branch)}\n`);
      if (workspace.checkout)
        write(`  Checkout: ${terminalText(workspace.checkout)}\n`);
      if (workspace.blockedReason)
        write(`  ${terminalLabel(workspace.blockedReason, 600)}\n`);
      if (workspace.status === "paused") write("  Paused · /worktree resume\n");
    }
    if (refreshed) {
      const { preview, analysis } = refreshed;
      const subs = coord!.listSubscriptions().map(formatSubscriptionKey);
      const declined = coord!.listDeclined();
      write(
        `  Subscriptions: ${subs.length ? subs.join(", ") : "none (optimistic; /worktree sub <target> to opt in)"}\n`,
      );
      if (declined.length) {
        write(
          `  ${DIM}Muted (unsubscribed): ${declined.join(", ")} (use /worktree sub <target> to subscribe later)${RESET}\n`,
        );
      }
      if (preview) {
        const drift =
          preview.mergeStatus === "conflict"
            ? `CONFLICT with ${preview.targetRef.replace(/^refs\/heads\//, "")} (${preview.conflictFiles.join(", ")})`
            : preview.behindMain > 0
              ? `${preview.behindMain} commit(s) behind ${preview.targetRef.replace(/^refs\/heads\//, "")} (clean merge preview)`
              : `up to date with ${preview.targetRef.replace(/^refs\/heads\//, "")}`;
        write(`  Main radar: ${drift}\n`);
        if (preview.dirtyOverlap.length) {
          write(
            `  ${YELLOW}Main dirty overlap (paths only): ${preview.dirtyOverlap.join(", ")}${RESET}\n`,
          );
        }
      }
      if (analysis.pathOverlaps.length) {
        write(
          `  ${YELLOW}Path overlaps (${analysis.pathOverlaps.length}):${RESET}\n`,
        );
        for (const o of analysis.pathOverlaps.slice(0, 4)) {
          write(
            `    - [${o.kind}] ${o.peerRole} ${o.peerId}: ${o.paths.join(", ")}\n`,
          );
        }
      }
      if (analysis.subscribedPeers.length) {
        write(
          `  Subscribed peers (${analysis.subscribedPeers.length}): ${analysis.subscribedPeers.map((p) => `${p.status?.role ?? "peer"}:${p.conversationId}`).join(", ")}\n`,
        );
      }
      if (analysis.pendingDeliveries.length) {
        write(
          `  Pending notifications: ${analysis.pendingDeliveries.length} (use /worktree inbox)\n`,
        );
      }
    }
    return true;
  }

  // 3. /worktree dir [path|reset]
  if (argument === "dir" || /^dir\s/.test(argument)) {
    if (ctx.sshSession) {
      return failCmd("Worktree commands are unavailable in SSH sessions.");
    }
    const dirArg = argument.slice("dir".length).trim();
    if (!dirArg) {
      const customDir = ctx.session.getWorktreeDir();
      const effectiveDir = customDir ?? `${ctx.session.filePath}.flow-data`;
      write(
        `Worktree directory: ${terminalText(effectiveDir)} (${customDir ? "custom" : "default"})\n`,
      );
      const checkout = activeWorktree(ctx.session)?.data.checkout;
      if (typeof checkout === "string" && checkout)
        write(`  Active worktree checkout: ${terminalText(checkout)}\n`);
    } else if (ctx.activeRun || ctx.scheduleDispatch) {
      const message =
        "Wait for the current run to finish before changing the worktree directory.";
      if (remote) throw new Error(message);
      write(`${YELLOW}${message}${RESET}\n`);
    } else if (dirArg === "reset") {
      ctx.session.setWorktreeDir(null);
      write(
        `Worktree directory reset to default: ${terminalText(`${ctx.session.filePath}.flow-data`)}\n`,
      );
      if (activeWorktree(ctx.session))
        write(
          `${DIM}The active worktree stays where it is; the default applies to the next worktree.${RESET}\n`,
        );
    } else {
      const dirPath = dirArg.replace(/^(["'])([\s\S]*)\1$/, "$2");
      try {
        const resolved = ctx.applyWorktreeDir(ctx.session, dirPath);
        write(`Worktree directory: ${terminalText(resolved)}\n`);
        if (activeWorktree(ctx.session))
          write(
            `${DIM}The active worktree stays where it is; the new directory applies to the next worktree.${RESET}\n`,
          );
      } catch (error) {
        if (remote) throw error;
        write(`${RED}${terminalText((error as Error).message)}${RESET}\n`);
      }
    }
    if (dirArg) ctx.bridgeHost?.publishDocket();
    return true;
  }

  // 4. /worktree sub <target> & /worktree unsub <target>
  if (
    argument === "sub" ||
    /^sub\s/.test(argument) ||
    argument === "unsub" ||
    /^unsub\s/.test(argument)
  ) {
    const isSub = argument === "sub" || /^sub\s/.test(argument);
    const targetRaw = argument.slice(isSub ? 3 : 5).trim();
    const coord = await ctx.ensureWorktreeCoordinator(ctx.session);
    if (!coord) return failCmd(worktreeUnavailableReason(ctx.session));
    if (!targetRaw) {
      const subs = coord.listSubscriptions().map(formatSubscriptionKey);
      const declined = coord.listDeclined();
      write(
        `Subscriptions: ${subs.length ? subs.join(", ") : "none"}\n` +
          (declined.length
            ? `${DIM}Muted (unsubscribed): ${declined.join(", ")}${RESET}\n`
            : "") +
          `Usage: /worktree ${isSub ? "sub" : "unsub"} <main | session-id>\n`,
      );
      return true;
    }
    const parsed = parseSubscriptionArg(targetRaw);
    if (!parsed) {
      return failCmd(
        "Invalid subscription target. Use 'main' or a session conversation ID.",
      );
    }
    const changed = isSub ? coord.subscribe(parsed) : coord.unsubscribe(parsed);
    await coord.refresh().catch(() => {});
    const key = formatSubscriptionKey(parsed);
    write(
      isSub
        ? changed
          ? `Subscribed to ${key} (following future notices).\n`
          : `Already subscribed to ${key}.\n`
        : changed
          ? `Unsubscribed from ${key} (muted; future notices ignored until /worktree sub ${key}).\n`
          : `Muted ${key} (was not subscribed; future notices will be ignored until /worktree sub ${key}).\n`,
    );
    return true;
  }

  // 5. /worktree inbox
  if (argument === "inbox") {
    const coord = await ctx.ensureWorktreeCoordinator(ctx.session);
    if (!coord) return failCmd(worktreeUnavailableReason(ctx.session));
    const { analysis } = await coord.refresh();
    if (!analysis.pendingDeliveries.length) {
      write("No pending worktree coordination notifications.\n");
    } else {
      write(
        `Pending worktree coordination notifications (${analysis.pendingDeliveries.length}):\n`,
      );
      for (const entry of analysis.pendingDeliveries) {
        const shortId = entry.deliveryId.slice(0, 14);
        write(
          `  ${shortId}  [${entry.payload.kind}] from ${entry.senderId}: ${terminalText(entry.summary)}\n`,
        );
        if (entry.payload.kind === "ready_for_main") {
          write(
            `    commit ${entry.payload.commit.slice(0, 12)} · ${entry.payload.changedPaths.length} file(s)` +
              (entry.payload.verification
                ? ` · ${terminalText(entry.payload.verification)}`
                : "") +
              `\n`,
          );
        }
      }
    }
    if (analysis.subscribedPeers.length) {
      write(`Online subscribed peers (${analysis.subscribedPeers.length}):\n`);
      for (const peer of analysis.subscribedPeers) {
        const st = peer.status;
        write(
          `  ${peer.conversationId} (${st?.role ?? "unavailable"})${st?.stage ? ` · ${st.stage}` : ""}${st?.summary ? ` · ${terminalText(st.summary)}` : ""}\n`,
        );
      }
    }
    return true;
  }

  // 6. /worktree sync
  if (argument === "sync") {
    if (ctx.activeRun || ctx.scheduleDispatch) {
      return failCmd("Wait for the current run to finish before syncing.");
    }
    const coord = await ctx.ensureWorktreeCoordinator(ctx.session);
    if (!coord) return failCmd(worktreeUnavailableReason(ctx.session));
    try {
      const res = await coord.syncFromMain();
      if (res.status === "up_to_date") {
        write(
          `Worktree is already up to date (${res.mainHead.slice(0, 12)}).\n`,
        );
      } else if (res.status === "synced") {
        write(
          `Synced worktree base ${res.prevBase.slice(0, 10)} → ${res.newBase.slice(0, 10)} (${res.updatedPaths.length} path(s) updated, undo ref saved).\n`,
        );
      } else {
        write(
          `${YELLOW}Sync conflict with main@${res.mainHead.slice(0, 10)} (worktree left untouched):${RESET}\n` +
            `  Conflicting files: ${res.conflictFiles.join(", ")}\n` +
            (res.mainLog.length
              ? `  Main commits:\n${res.mainLog.map((l) => `    ${l}`).join("\n")}\n`
              : ""),
        );
      }
    } catch (error) {
      return failCmd((error as Error).message);
    }
    return true;
  }

  // 7. /worktree ready [--direct] [summary]
  if (argument === "ready" || /^ready\s/.test(argument)) {
    if (ctx.activeRun || ctx.scheduleDispatch) {
      return failCmd("Wait for the current run to finish before submitting.");
    }
    const coord = await ctx.ensureWorktreeCoordinator(ctx.session);
    if (!coord) return failCmd(worktreeUnavailableReason(ctx.session));
    let rest = argument.slice("ready".length).trim();
    let directFallback = false;
    if (rest === "--direct" || rest.startsWith("--direct ")) {
      directFallback = true;
      rest = rest.slice("--direct".length).trim();
    }
    try {
      const res = await coord.submitReadyForMain({
        summary: rest || undefined,
        directFallback,
      });
      if (res.mode === "notified_main") {
        write(
          `Packaged commit ${res.commit.slice(0, 12)} (${res.changedPaths.length} file(s)) and notified ${res.recipients} session(s)` +
            (res.onlineMainIds.length
              ? ` (online main: ${res.onlineMainIds.join(", ")})`
              : " (stored in durable inbox for main)") +
            `.\n`,
        );
      } else if (res.integration.ok) {
        write(
          `No online main session; integrated commit ${res.integration.mainCommit.slice(0, 12)} directly into ${res.integration.targetRef.replace(/^refs\/heads\//, "")} (${res.integration.changedPaths.length} file(s))` +
            (res.cleaned
              ? " and returned to main.\n"
              : ". Worktree kept open because extra uncommitted changes remain.\n"),
        );
      } else {
        return failCmd(res.integration.message);
      }
    } catch (error) {
      return failCmd((error as Error).message);
    }
    return true;
  }

  // 8. /worktree accept [id]
  if (argument === "accept" || /^accept\s/.test(argument)) {
    if (ctx.activeRun || ctx.scheduleDispatch) {
      return failCmd(
        "Wait for the current run to finish before integrating into main.",
      );
    }
    const coord = await ctx.ensureWorktreeCoordinator(ctx.session);
    if (!coord) return failCmd(worktreeUnavailableReason(ctx.session));
    const targetId = argument.slice("accept".length).trim();
    try {
      const { entry, result, warnings } =
        await coord.integrateDelivery(targetId);
      if (result.ok) {
        write(
          result.alreadyIntegrated
            ? `Delivery ${entry.deliveryId.slice(0, 14)} was already integrated into ${result.targetRef.replace(/^refs\/heads\//, "")}.\n`
            : `Integrated ${entry.senderId} into ${result.targetRef.replace(/^refs\/heads\//, "")} at ${result.mainCommit.slice(0, 12)} (${result.changedPaths.length} file(s)${result.workingTreeUpdated ? ", working tree updated" : ", primary checkout on another branch"}).\n`,
        );
        for (const warning of warnings ?? []) write(`Warning: ${warning}\n`);
      } else {
        return failCmd(result.message);
      }
    } catch (error) {
      return failCmd((error as Error).message);
    }
    return true;
  }

  // 9. /worktree notify <id|*> <text>
  if (argument === "notify" || /^notify\s/.test(argument)) {
    const coord = await ctx.ensureWorktreeCoordinator(ctx.session);
    if (!coord) return failCmd(worktreeUnavailableReason(ctx.session));
    const match = /^notify\s+(\S+)\s+([\s\S]+)$/.exec(argument);
    if (!match) {
      return failCmd("Usage: /worktree notify <session-id|*> <message>");
    }
    try {
      const res = await coord.sendNotice({
        recipients: match[1]!,
        text: match[2]!,
      });
      write(`Sent notice to ${res.recipients} session(s).\n`);
    } catch (error) {
      return failCmd((error as Error).message);
    }
    return true;
  }

  // 10. /worktree branch <name>
  if (argument === "branch" || /^branch\s/.test(argument)) {
    const coord = await ctx.ensureWorktreeCoordinator(ctx.session);
    if (!coord) return failCmd(worktreeUnavailableReason(ctx.session));
    const branchName = argument.slice("branch".length).trim();
    if (!branchName) {
      return failCmd("Usage: /worktree branch <branch-name>");
    }
    try {
      const res = coord.promoteToBranch(branchName);
      write(
        `Promoted worktree commit ${res.commit.slice(0, 12)} to branch ${res.branch.replace(/^refs\/heads\//, "")}.\n`,
      );
    } catch (error) {
      return failCmd((error as Error).message);
    }
    return true;
  }

  // 11. /worktree undo
  if (argument === "undo") {
    if (ctx.activeRun || ctx.scheduleDispatch) {
      return failCmd("Wait for the current run to finish before undoing.");
    }
    const coord = await ctx.ensureWorktreeCoordinator(ctx.session);
    if (!coord) return failCmd(worktreeUnavailableReason(ctx.session));
    try {
      const res = await coord.undoLastIntegration();
      if (res.ok) {
        write(
          `Reverted ${res.targetRef.replace(/^refs\/heads\//, "")} back to ${res.mainCommit.slice(0, 12)}.\n`,
        );
      } else {
        return failCmd(res.message);
      }
    } catch (error) {
      return failCmd((error as Error).message);
    }
    return true;
  }

  // 12. Flow actions: instant detached enter (`/worktree [ref]`), discard, and resume
  const flowAction =
    argument === "resume" || argument === "discard" ? argument : undefined;
  const isHelp = argument === "help" || argument === "--help";
  if (isHelp || (!flowAction && /\s/.test(argument))) {
    if (remote) throw new Error(WORKTREE_USAGE);
    write(`${WORKTREE_USAGE}\n`);
    return true;
  }
  const baseHint = !flowAction && argument ? argument : undefined;

  if ((!terminal && !ctx.bridgeHost) || ctx.sshSession) {
    const message = ctx.sshSession
      ? "Worktree commands are unavailable in SSH sessions."
      : "Worktree commands require a supported interactive terminal or Bridge.";
    if (remote) throw new Error(message);
    write(`${message}\n`);
    return true;
  }
  if (ctx.activeRun || ctx.scheduleDispatch) {
    const message =
      "Wait for the current run to finish before changing worktrees.";
    if (remote) throw new Error(message);
    write(`${YELLOW}${message}${RESET}\n`);
    return true;
  }
  if (flowAction === "resume" && !activeWorktree(ctx.session)) {
    const message = "No paused workspace. Use /worktree to enter one.";
    if (remote) throw new Error(message);
    write(`${message}\n`);
    return true;
  }

  await ctx.ensureWorktreeCoordinator(ctx.session);
  const action = flowAction ?? "enter";

  let acknowledge!: () => void;
  const accepted = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  const flow = createCommandWorktreeControls(
    ctx,
    remote ? acknowledge : undefined,
  );
  if (!flow) {
    return failCmd(worktreeUnavailableReason(ctx.session));
  }
  ctx.changingRoot = true;
  const runPromise = flow.runCommand(action, baseHint).finally(() => {
    ctx.worktreeCommand = undefined;
    ctx.changingRoot = false;
    void ctx.worktreeCoordinator
      ?.refresh()
      .then(() => {
        if (
          action === "enter" &&
          !ctx.closing &&
          activeWorktree(ctx.session)?.state === "work"
        ) {
          return ctx.worktreeCoordinator?.offerMainSubscriptionIfOnline();
        }
      })
      .catch(() => {});
    continueIdleWork(ctx);
  });
  ctx.worktreeCommand = runPromise;
  if (remote) {
    const outcome = await Promise.race([
      accepted.then(() => "accepted" as const),
      runPromise.then(() => "done" as const),
    ]);
    if (outcome === "accepted") {
      void runPromise.catch((error) => {
        if (ctx.closing) return;
        const message = terminalLabel(
          error instanceof Error ? error.message : String(error),
          500,
        );
        ctx.liveOutput.write(`${RED}${message}${RESET}\n`);
        ctx.bridgeHost?.addNoticeEntry({
          kicker: "Worktree",
          label: "Needs attention",
          title: message,
          tone: "denied",
        });
      });
    } else if (!remote.output.trim()) {
      write(
        `${formatWorktreeStatusLine(ctx.session, true, ctx.worktreeCoordinator?.getCachedSummary())}\n`,
      );
    }
  } else {
    try {
      await runPromise;
    } catch (error) {
      write(`${RED}${terminalText((error as Error).message)}${RESET}\n`);
    }
  }
  return true;
}
