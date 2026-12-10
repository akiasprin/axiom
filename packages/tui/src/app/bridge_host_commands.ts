import type { Socket } from "node:net";
import path from "node:path";
import type { PermissionMode, ServiceTier } from "@axiom/core";
import {
  worktreeRepositoryRoot,
  type SessionStore,
  type WorktreeChanges,
} from "@axiom/harness";
import { validateUserInputResult } from "@axiom/harness/tools";
import { bridgeDefaults } from "@axiom/settings";
import {
  BRIDGE_PROTOCOL_VERSION,
  encodeBridgeFrame,
  readBridgeFrames,
  type BridgeEntry,
  type BridgeImagePayload,
  type BridgeInteraction,
  type BridgeIpcMessage,
  type BridgeIpcRequest,
  type BridgePlanSnapshot,
  type BridgeQueuedMessage,
  type BridgeRunFailure,
  type BridgeSessionRecord,
  type BridgeSnapshot,
  type BridgeTaskGraphSnapshot,
  type BridgeTelemetry,
  type SyncEnvelope,
} from "../../../bridge/src/protocol.ts";
import {
  buildInputContent,
  type BridgeHostCallbacks,
  type PendingApprovalEntry,
  type PendingQuestionEntry,
} from "./bridge_host_helpers.ts";
import type { BridgeHostMedia } from "./bridge_host_media.ts";

export interface BridgeRequestContext extends BridgeCommandContext {
  isClosed: () => boolean;
  getSessionId: () => string;
  getSeq: () => number;
  ring: readonly SyncEnvelope[];
  media: BridgeHostMedia;
  getSnapshot: () => BridgeSnapshot;
}

export interface BridgeWorktreeContext {
  isClosed: () => boolean;
  getSessionId: () => string;
  getChangesGeneration: () => number;
  worktreeChanges: { current?: WorktreeChanges };
  callbacks: BridgeHostCallbacks;
}

export interface BridgeCommandContext {
  callbacks: BridgeHostCallbacks;
  acceptedMsgIds: Set<string>;
  interactions: readonly BridgeInteraction[];
  pendingApprovals: ReadonlyMap<string, PendingApprovalEntry>;
  pendingQuestions: ReadonlyMap<string, PendingQuestionEntry>;
  touchActivity: () => void;
  clearImagePreviews: (publish: boolean) => void;
  replyWorktreeChanges: (
    replyFn: (reply: Extract<BridgeIpcMessage, { type: "reply" }>) => void,
    id: string,
    file?: { snapshot: string; index: number },
  ) => Promise<void>;
}

function resolvePendingInteraction<TResult>(
  interactions: readonly BridgeInteraction[],
  replyFn: (reply: Extract<BridgeIpcMessage, { type: "reply" }>) => void,
  reqId: string,
  callId: string,
  label: string,
  pending:
    | {
        interaction: BridgeInteraction;
        resolve: (r: TResult, actor: string) => void;
      }
    | undefined,
  value: TResult,
  actor: string,
): void {
  if (!pending) {
    const resolved = interactions.find((i) => i.callId === callId);
    replyFn({
      type: "reply",
      id: reqId,
      ok: false,
      status: resolved ? 409 : 404,
      error: resolved ? `${label} already resolved.` : `${label} not found.`,
      resolution: resolved,
    });
    return;
  }
  pending.resolve(value, actor);
  replyFn({
    type: "reply",
    id: reqId,
    ok: true,
    status: 200,
    data: { interaction: pending.interaction },
  });
}

export function handleBridgeCommand(
  ctx: BridgeCommandContext,
  replyFn: (reply: Extract<BridgeIpcMessage, { type: "reply" }>) => void,
  reqId: string,
  cmd: Extract<BridgeIpcRequest, { type: "command" }>["command"],
): void {
  ctx.touchActivity();
  if (!cmd || typeof cmd.op !== "string") {
    replyFn({
      type: "reply",
      id: reqId,
      ok: false,
      status: 400,
      error: "Invalid Bridge command.",
    });
    return;
  }
  if (cmd.op === "send") {
    if (typeof cmd.clientMsgId !== "string" || !cmd.clientMsgId.trim()) {
      replyFn({
        type: "reply",
        id: reqId,
        ok: false,
        status: 400,
        error: "A client message ID is required.",
      });
      return;
    }
    if (ctx.acceptedMsgIds.has(cmd.clientMsgId)) {
      replyFn({
        type: "reply",
        id: reqId,
        ok: true,
        status: 200,
        data: { deduplicated: true },
      });
      return;
    }
    if (
      typeof cmd.text !== "string" ||
      (cmd.origin !== "tui" &&
        cmd.origin !== "mobile" &&
        cmd.origin !== "desktop") ||
      (cmd.attachments !== undefined && !Array.isArray(cmd.attachments)) ||
      (!cmd.text.trim() && !cmd.attachments?.length)
    ) {
      replyFn({
        type: "reply",
        id: reqId,
        ok: false,
        status: 400,
        error: "Invalid message text, origin, or attachments.",
      });
      return;
    }
    try {
      const content = buildInputContent(cmd.text, cmd.attachments);
      const metas = cmd.attachments?.map(
        ({ id, name, mimeType, bytes, width, height }) => ({
          id,
          name,
          mimeType,
          bytes,
          width,
          height,
        }),
      );
      ctx.callbacks.onRemotePrompt(content, cmd.origin, {
        clientMsgId: cmd.clientMsgId,
        text: cmd.text,
        attachments: metas,
      });
    } catch (error) {
      const full =
        error instanceof Error && error.message.startsWith("MAILBOX_FULL:");
      replyFn({
        type: "reply",
        id: reqId,
        ok: false,
        status: full ? 409 : 400,
        error: full
          ? "The message queue is full."
          : "Invalid message text or attachments.",
      });
      return;
    }
    ctx.acceptedMsgIds.add(cmd.clientMsgId);
    if (ctx.acceptedMsgIds.size > bridgeDefaults.maxAcceptedMessageIds) {
      const oldest = ctx.acceptedMsgIds.values().next().value;
      if (oldest) ctx.acceptedMsgIds.delete(oldest);
    }
    replyFn({
      type: "reply",
      id: reqId,
      ok: true,
      status: 201,
      data: { accepted: true },
    });
    return;
  }
  if (cmd.op === "slash") {
    const runCommand = ctx.callbacks.onSlashCommand;
    if (!runCommand || typeof cmd.text !== "string") {
      replyFn({
        type: "reply",
        id: reqId,
        ok: false,
        status: 400,
        error: "Slash command unavailable.",
      });
      return;
    }
    void runCommand(cmd.text, reqId).then(
      (data) =>
        replyFn({ type: "reply", id: reqId, ok: true, status: 200, data }),
      (error) =>
        replyFn({
          type: "reply",
          id: reqId,
          ok: false,
          status: 400,
          error: error instanceof Error ? error.message : String(error),
        }),
    );
    return;
  }
  if (cmd.op === "withdraw") {
    const removed = ctx.callbacks.onWithdrawQueued?.(cmd.msgId) ?? false;
    replyFn({
      type: "reply",
      id: reqId,
      ok: removed,
      status: removed ? 200 : 404,
      error: removed ? undefined : "Queued message not found.",
    });
    return;
  }
  if (cmd.op === "deliver_now") {
    if (!ctx.callbacks.onDeliverQueuedNow) {
      replyFn({
        type: "reply",
        id: reqId,
        ok: false,
        status: 501,
        error: "Immediate delivery is unavailable in this host.",
      });
      return;
    }
    const result = ctx.callbacks.onDeliverQueuedNow();
    if (result && !result.delivered) {
      replyFn({
        type: "reply",
        id: reqId,
        ok: false,
        status: 409,
        error:
          result.reason || "Queued messages cannot be delivered right now.",
      });
      return;
    }
    replyFn({
      type: "reply",
      id: reqId,
      ok: true,
      status: 200,
      data: { delivered: true },
    });
    return;
  }
  if (cmd.op === "stop") {
    const stopped = ctx.callbacks.onStopRun();
    if (stopped) ctx.clearImagePreviews(true);
    replyFn({
      type: "reply",
      id: reqId,
      ok: true,
      status: 200,
      data: { stopped },
    });
    return;
  }
  if (cmd.op === "get_worktree_changes") {
    void ctx.replyWorktreeChanges(replyFn, reqId, cmd.file);
    return;
  }
  if (cmd.op === "answer_approval") {
    resolvePendingInteraction(
      ctx.interactions,
      replyFn,
      reqId,
      cmd.callId,
      "Approval",
      ctx.pendingApprovals.get(cmd.callId),
      cmd.decision === "allow",
      cmd.actor,
    );
    return;
  }
  if (cmd.op === "answer_question") {
    const pending = ctx.pendingQuestions.get(cmd.callId);
    if (pending) {
      const { questions } = pending.interaction;
      try {
        const result = validateUserInputResult([...questions], cmd.result);
        if (
          result.status === "answered" &&
          result.answers.some(
            (answer, index) =>
              answer.customText &&
              questions[index]?.presentation?.actionButtons &&
              !questions[index]?.presentation?.customLabel,
          )
        )
          throw new Error("Choose one of the available actions.");
      } catch (error) {
        replyFn({
          type: "reply",
          id: reqId,
          ok: false,
          status: 400,
          error: error instanceof Error ? error.message : "Invalid answer.",
        });
        return;
      }
    }
    resolvePendingInteraction(
      ctx.interactions,
      replyFn,
      reqId,
      cmd.callId,
      "Question",
      pending,
      cmd.result,
      cmd.actor,
    );
    return;
  }
  replyFn({
    type: "reply",
    id: reqId,
    ok: false,
    status: 501,
    error: "Unsupported Bridge command.",
  });
}

export function dispatchBridgeRequest(
  ctx: BridgeRequestContext,
  req: BridgeIpcRequest,
  replyFn: (reply: Extract<BridgeIpcMessage, { type: "reply" }>) => void,
): void {
  if (ctx.isClosed() || !req || typeof req.id !== "string") return;
  const reqId = req.id;
  if (req.type === "attachment" || req.type === "entry_media") {
    const reply = (image?: BridgeImagePayload) => {
      replyFn(
        image
          ? { type: "reply", id: req.id, ok: true, status: 200, data: image }
          : {
              type: "reply",
              id: req.id,
              ok: false,
              status: 404,
              error: "Image not found.",
            },
      );
    };
    if (req.sessionId !== ctx.getSessionId()) reply();
    else if (req.type === "attachment")
      reply(ctx.media.getAttachment(req.attachmentId));
    else void ctx.media.readEntryMedia(req).then(reply);
    return;
  }
  if (req.type === "entry_files" || req.type === "entry_artifacts") {
    void ctx.media
      .listFiles(req)
      .catch(() => undefined)
      .then((listing) => {
        replyFn(
          listing
            ? {
                type: "reply",
                id: req.id,
                ok: true,
                status: 200,
                data:
                  req.type === "entry_artifacts"
                    ? {
                        artifacts: listing.files,
                        ...(listing.truncated ? { truncated: true } : {}),
                      }
                    : listing,
              }
            : {
                type: "reply",
                id: req.id,
                ok: false,
                status: 404,
                error: "Session not found.",
              },
        );
      });
    return;
  }
  if (req.type === "entry_file" || req.type === "entry_ref") {
    const read =
      req.type === "entry_ref"
        ? ctx.media.readEntryRef(req)
        : ctx.media.readEntryFile(req);
    void read.then((file) => {
      replyFn(
        file
          ? { type: "reply", id: req.id, ok: true, status: 200, data: file }
          : {
              type: "reply",
              id: req.id,
              ok: false,
              status: 404,
              error: "File not found.",
            },
      );
    });
    return;
  }
  if (req.type === "snapshot") {
    replyFn({
      type: "reply",
      id: req.id,
      ok: true,
      status: 200,
      data: { ...ctx.getSnapshot(), entryFilesRpc: true },
    });
    return;
  }
  if (req.type === "subscribe") {
    const { afterSeq } = req;
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      replyFn({
        type: "reply",
        id: req.id,
        ok: false,
        status: 400,
        error: "afterSeq must be a non-negative integer.",
      });
      return;
    }
    const oldest = ctx.ring[0]?.seq ?? ctx.getSeq() + 1;
    const envelopes = ctx.ring.filter((e) => e.seq > afterSeq);
    const reply = {
      type: "reply" as const,
      id: req.id,
      ok: true,
      status: 200,
      data: { resyncRequired: false, envelopes },
    };
    // Repeated graph snapshots can make a replay exceed the frame limit.
    if (afterSeq < oldest - 1 || !encodeBridgeFrame(reply))
      replyFn({ ...reply, data: { resyncRequired: true, envelopes: [] } });
    else replyFn(reply);
    return;
  }
  if (req.type === "command") {
    if (req.sessionId !== ctx.getSessionId()) {
      replyFn({
        type: "reply",
        id: req.id,
        ok: false,
        status: 409,
        error: "The host is no longer bound to the requested session.",
      });
      return;
    }
    handleBridgeCommand(ctx, replyFn, req.id, req.command);
    return;
  }
  replyFn({
    type: "reply",
    id: reqId,
    ok: false,
    status: 501,
    error: "Unsupported Bridge request.",
  });
}

export async function replyBridgeWorktreeChanges(
  ctx: BridgeWorktreeContext,
  replyFn: (reply: Extract<BridgeIpcMessage, { type: "reply" }>) => void,
  id: string,
  file?: { snapshot: string; index: number },
): Promise<void> {
  const fail = (status: number, error: string) =>
    replyFn({ type: "reply", id, ok: false, status, error });
  const expired = () =>
    fail(409, "Worktree snapshot expired. Refresh to see the latest changes.");
  const stage = ctx.callbacks.getDocket?.()?.stage;
  if (stage !== "Work" && stage !== "Exit")
    return fail(404, "No active worktree.");
  const sessionId = ctx.getSessionId();
  const generation = ctx.getChangesGeneration();
  const stale = () =>
    ctx.isClosed() || generation !== ctx.getChangesGeneration();
  try {
    if (!file) {
      const changes = await ctx.callbacks.getWorktreeChanges?.();
      if (stale()) return expired();
      if (!changes) {
        ctx.worktreeChanges.current = undefined;
        return fail(404, "No active worktree.");
      }
      const report = {
        type: "reply" as const,
        id,
        ok: true,
        status: 200,
        data: {
          sessionId,
          snapshot: changes.id,
          files: changes.files,
        },
      };
      if (!encodeBridgeFrame(report)) {
        ctx.worktreeChanges.current = undefined;
        return fail(
          413,
          "The worktree file list exceeds the Bridge frame limit.",
        );
      }
      ctx.worktreeChanges.current = changes;
      return replyFn(report);
    }
    const changes = ctx.worktreeChanges.current;
    const { snapshot, index } = file;
    if (!changes || changes.id !== snapshot) return expired();
    if (!Number.isSafeInteger(index) || !changes.files[index])
      return fail(404, "File not found in this worktree snapshot.");
    const limit = bridgeDefaults.previews.worktreePatchChars;
    const { patch, truncated } = await changes.patch(index, limit);
    if (stale() || ctx.worktreeChanges.current?.id !== snapshot)
      return expired();
    replyFn({
      type: "reply",
      id,
      ok: true,
      status: 200,
      data: {
        sessionId,
        snapshot,
        index,
        patch: patch.slice(0, limit),
        truncated: truncated || patch.length > limit,
      },
    });
  } catch {
    if (stale()) return expired();
    if (!file) ctx.worktreeChanges.current = undefined;
    fail(500, "Could not read the worktree diff. Refresh to retry.");
  }
}

export function buildBridgeSessionRecord(params: {
  ownerId: string;
  session: SessionStore;
  modelId: string;
  permission: PermissionMode;
  tuiAttached: boolean;
  headless: boolean;
  socketPath: string;
  attachSocketPath?: string;
  startedAt: string;
}): BridgeSessionRecord {
  const repository = worktreeRepositoryRoot(params.session);
  return {
    version: BRIDGE_PROTOCOL_VERSION,
    ownerId: params.ownerId,
    sessionId: params.session.header.id,
    title: params.session.title ?? "",
    workspace: params.session.connectedDirs[0] ?? process.cwd(),
    ...(repository ? { repository } : {}),
    runtime: "local",
    model: params.modelId,
    permission: params.permission,
    tuiAttached: params.tuiAttached,
    headless: params.headless,
    pid: process.pid,
    socketPath: params.socketPath,
    ...(params.attachSocketPath
      ? { attachSocketPath: params.attachSocketPath }
      : {}),
    startedAt: params.startedAt,
  };
}

export function buildBridgeSnapshot(params: {
  ownerId: string;
  session: SessionStore;
  modelId: string;
  serviceTier?: ServiceTier;
  permission: PermissionMode;
  tuiAttached: boolean;
  running: boolean;
  failure?: BridgeRunFailure;
  plan?: BridgePlanSnapshot;
  telemetry?: BridgeTelemetry;
  graphs?: BridgeTaskGraphSnapshot[];
  callbacks: BridgeHostCallbacks;
  seq: number;
  entries: readonly BridgeEntry[];
  interactions: readonly BridgeInteraction[];
  queued: readonly BridgeQueuedMessage[];
}): BridgeSnapshot {
  const workspace = params.session.connectedDirs[0] ?? process.cwd();
  const docket = params.callbacks.getDocket?.();
  const repository =
    docket?.presentation?.repository ?? worktreeRepositoryRoot(params.session);
  const worktreeRole = docket ? "worktree" : repository ? "main" : undefined;
  const coordination =
    params.callbacks.getCoordination?.() ?? docket?.presentation?.coordination;
  return {
    version: BRIDGE_PROTOCOL_VERSION,
    ownerId: params.ownerId,
    sessionId: params.session.header.id,
    title: params.session.title ?? "",
    workspace: path.basename(workspace) || workspace,
    ...(repository ? { repository } : {}),
    ...(worktreeRole ? { worktreeRole } : {}),
    model: params.modelId,
    serviceTier: params.serviceTier,
    reasoningEffort: params.session.getReasoningEffort?.(),
    permission: params.permission,
    tuiAttached: params.tuiAttached,
    running: params.running,
    failure: structuredClone(params.failure),
    plan: structuredClone(params.plan),
    telemetry: structuredClone(params.telemetry),
    graphs: structuredClone(params.graphs),
    sketch: params.callbacks.getSketch?.(),
    docket,
    ...(coordination ? { coordination: structuredClone(coordination) } : {}),
    seq: params.seq,
    entries: structuredClone(params.entries) as BridgeEntry[],
    interactions: structuredClone(params.interactions) as BridgeInteraction[],
    queued: structuredClone(params.queued) as BridgeQueuedMessage[],
  };
}

export function attachBridgeSocketClient(
  socket: Socket,
  clients: Set<Socket>,
  isClosed: () => boolean,
  dispatch: (
    req: BridgeIpcRequest,
    replyFn: (reply: Extract<BridgeIpcMessage, { type: "reply" }>) => void,
  ) => void,
): void {
  if (isClosed()) {
    socket.destroy();
    return;
  }
  clients.add(socket);
  readBridgeFrames(socket, (line) => {
    let req: BridgeIpcRequest;
    try {
      req = JSON.parse(line) as BridgeIpcRequest;
    } catch {
      return;
    }
    dispatch(req, (reply) => {
      if (socket.destroyed) return;
      const frame = encodeBridgeFrame(reply);
      if (frame) socket.write(frame);
      else socket.destroy();
    });
  });
  socket.on("close", () => clients.delete(socket));
  socket.on("error", () => clients.delete(socket));
}
