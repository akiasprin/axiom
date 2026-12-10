import { randomBytes } from "node:crypto";
import type { ModelResponse } from "@axiom/core";
import {
  generatedImageToolName,
  type AgentEvent,
  type SessionStore,
} from "@axiom/harness";
import type {
  BridgeEntry,
  BridgePlanSnapshot,
  BridgeTelemetry,
  BridgeToolCallItem,
  SyncEnvelopePayload,
} from "../../../bridge/src/protocol.ts";
import {
  formatBridgePlan,
  makeBridgeGeneratedImageEntry,
} from "../../../bridge/src/session_history.ts";
import { formatToolTarget } from "../terminal/tool_activity.ts";
import {
  buildStartPreview,
  formatToolsSummary,
  type BridgeToolsEntry,
} from "./bridge_host_helpers.ts";
import type { BridgeHostMedia } from "./bridge_host_media.ts";

export interface ActiveToolStart {
  turn: number;
  startedAt: number;
  name: string;
  args: Record<string, unknown>;
}

export interface BridgeAgentEventContext {
  readonly session: SessionStore;
  readonly entries: BridgeEntry[];
  readonly activeToolStarts: Map<string, ActiveToolStart>;
  readonly media: BridgeHostMedia;
  getActiveAgentEntryId(): string | null;
  setActiveAgentEntryId(id: string | null): void;
  getActiveToolsEntryId(): string | null;
  setActiveToolsEntryId(id: string | null): void;
  hasActiveReasoning(): boolean;
  getTelemetry(): BridgeTelemetry | undefined;
  setTelemetry(telemetry: BridgeTelemetry): void;
  setPlan(plan: BridgePlanSnapshot): void;
  touchActivity(): void;
  addAgentEntry(text: string, streaming: boolean, requestId?: string): string;
  interruptAgentEntry(): void;
  appendReasoning(ev: Extract<AgentEvent, { type: "reasoning_delta" }>): void;
  finishReasoning(response?: ModelResponse): void;
  finishToolPreviews(): void;
  findToolEntry(callId: string): BridgeToolsEntry | undefined;
  emit(payload: SyncEnvelopePayload): void;
}

function settleActiveAgentEntry(ctx: BridgeAgentEventContext): void {
  const activeId = ctx.getActiveAgentEntryId();
  if (!activeId) return;
  const entry = ctx.entries.find((item) => item.id === activeId);
  if (entry?.kind === "agent" && entry.requestId) {
    // A persisted response already has its final text; finalize it rather than
    // leaving it stuck in `streaming: true` if tools aborted before `turn_end`.
    ctx.setActiveAgentEntryId(null);
    if (entry.streaming) {
      entry.streaming = false;
      ctx.emit({ type: "entry", entry: structuredClone(entry) });
    }
    return;
  }
  ctx.interruptAgentEntry();
}

export function handleBridgeAgentEvent(
  ctx: BridgeAgentEventContext,
  ev: AgentEvent,
): void {
  ctx.touchActivity();
  switch (ev.type) {
    case "turn_start":
      settleActiveAgentEntry(ctx);
      ctx.finishReasoning();
      break;
    case "model_retry":
      if (ev.operation === "response") {
        if (ev.afterOutput) ctx.interruptAgentEntry();
        ctx.finishReasoning();
      }
      break;
    case "reasoning_delta":
      ctx.appendReasoning(ev);
      break;
    case "run_end":
      ctx.finishReasoning();
      ctx.finishToolPreviews();
      settleActiveAgentEntry(ctx);
      break;
    case "text_delta": {
      const activeId = ctx.getActiveAgentEntryId();
      if (!activeId) {
        ctx.setActiveAgentEntryId(ctx.addAgentEntry(ev.delta, true));
      } else {
        const target = ctx.entries.find(
          (e) => e.id === activeId && e.kind === "agent",
        );
        if (target && target.kind === "agent") target.text += ev.delta;
        ctx.emit({
          type: "text_delta",
          entryId: activeId,
          delta: ev.delta,
        });
      }
      break;
    }
    case "model_response": {
      ctx.finishReasoning(ev.response);
      const activeId = ctx.getActiveAgentEntryId();
      if (activeId) {
        const entry = ctx.entries.find((item) => item.id === activeId);
        if (entry?.kind === "agent") {
          entry.requestId = ev.requestId;
          // Only the final model output can declare file links.
          if (ev.requestId) entry.text = ev.response.text ?? "";
        }
      } else if (ev.response.text?.trim()) {
        ctx.addAgentEntry(ev.response.text, false, ev.requestId);
      }
      break;
    }
    case "tool_call_start": {
      const target =
        formatToolTarget(ev.call.name, ev.args, ctx.session.connectedDirs) ||
        String(ev.args.command ?? ev.args.path ?? ev.args.pattern ?? "");
      const preview = buildStartPreview(ev.call.name, ev.args);
      const item: BridgeToolCallItem = {
        callId: ev.call.id,
        tool: ev.call.name,
        target,
        status: "running",
        preview,
      };
      ctx.activeToolStarts.set(ev.call.id, {
        turn: ev.turn,
        startedAt: Date.now(),
        name: ev.call.name,
        args: ev.args,
      });
      const lastEntry = ctx.entries[ctx.entries.length - 1];
      const activeToolsId = ctx.getActiveToolsEntryId();
      let toolsEntry =
        lastEntry?.kind === "tools" &&
        (!activeToolsId || lastEntry.id === activeToolsId)
          ? lastEntry
          : undefined;
      if (!toolsEntry) {
        const items = [item];
        toolsEntry = {
          id: `t_${randomBytes(6).toString("hex")}`,
          kind: "tools",
          ts: new Date().toISOString(),
          summary: formatToolsSummary(items),
          items,
        };
        ctx.setActiveToolsEntryId(toolsEntry.id);
        ctx.entries.push(toolsEntry);
      } else {
        ctx.setActiveToolsEntryId(toolsEntry.id);
        toolsEntry.items.push(item);
        toolsEntry.summary = formatToolsSummary(toolsEntry.items);
      }
      ctx.emit({ type: "entry", entry: structuredClone(toolsEntry) });
      break;
    }
    case "tool_image_preview": {
      if (ctx.activeToolStarts.get(ev.call.id)?.turn !== ev.turn) break;
      const entry = ctx.findToolEntry(ev.call.id);
      const item = entry?.items.find((it) => it.callId === ev.call.id);
      if (entry && item?.status === "running")
        ctx.media.storeImagePreview(entry, item, ev.preview);
      break;
    }
    case "tool_call_end": {
      const started = ctx.activeToolStarts.get(ev.call.id);
      ctx.activeToolStarts.delete(ev.call.id);
      const durationMs = started ? Date.now() - started.startedAt : undefined;
      const generated =
        ev.call.name === generatedImageToolName &&
        !ev.summary.isError &&
        ev.images?.length
          ? ctx.session.getGeneratedImagesForCall(ev.call.id)
          : [];
      const toolsEntry = ctx.findToolEntry(ev.call.id);
      if (toolsEntry) {
        const item = toolsEntry.items.find((i) => i.callId === ev.call.id);
        if (item) {
          ctx.media.removeImagePreview(item);
          item.status = ev.summary.isError ? "error" : "ok";
          item.durationMs = durationMs;
          item.meta = ev.summary.isError
            ? ev.summary.errorPreview || "error"
            : `${ev.summary.textChars} chars${durationMs !== undefined ? ` · ${(durationMs / 1000).toFixed(1)}s` : ""}`;
          if (!generated.length && ev.images?.length)
            item.attachments = ctx.media.storeToolImages(
              ev.images,
              started?.args.path,
            );
          const outputText =
            ev.summary.outputPreview ?? ev.summary.errorPreview;
          if (outputText !== undefined || ev.summary.truncated) {
            if (!item.preview) item.preview = { kind: "tool", hunk: item.tool };
            if (outputText !== undefined) item.preview.output = outputText;
            if (ev.summary.truncated) item.preview.outputTruncated = true;
          }
        }
        toolsEntry.summary = formatToolsSummary(toolsEntry.items);
        ctx.emit({ type: "entry", entry: structuredClone(toolsEntry) });
      }
      if (generated.length > 0) {
        const [first, ...rest] = generated;
        const entry = makeBridgeGeneratedImageEntry(
          [first!, ...rest],
          new Date().toISOString(),
        );
        ctx.entries.push(entry);
        ctx.emit({ type: "entry", entry });
      }
      break;
    }
    case "plan_updated": {
      const plan = formatBridgePlan(ev.plan);
      ctx.setPlan(plan);
      ctx.emit({ type: "plan", plan: structuredClone(plan) });
      break;
    }
    case "context_usage": {
      const prev = ctx.getTelemetry();
      const windowTokens =
        prev?.contextWindow ??
        ctx.session.getCurrentModelSettings?.()?.contextWindowTokens;
      const next: BridgeTelemetry = {
        ...prev,
        inputTokens: ev.inputTokens,
        exact: ev.exact,
        ...(windowTokens ? { contextWindow: windowTokens } : {}),
      };
      ctx.setTelemetry(next);
      ctx.emit({ type: "telemetry", telemetry: { ...next } });
      break;
    }
    case "turn_end": {
      if (ctx.hasActiveReasoning()) ctx.finishReasoning(ev.response);
      if (ev.summary.usage.completionTokens > 0 && ev.summary.latencyMs > 0) {
        const outputRate = Math.round(
          (ev.summary.usage.completionTokens / ev.summary.latencyMs) * 1000,
        );
        const next: BridgeTelemetry = { ...ctx.getTelemetry(), outputRate };
        ctx.setTelemetry(next);
        ctx.emit({ type: "telemetry", telemetry: { ...next } });
      }
      const activeId = ctx.getActiveAgentEntryId();
      if (activeId) {
        const target = ctx.entries.find(
          (e) => e.id === activeId && e.kind === "agent",
        );
        if (target && target.kind === "agent") {
          target.streaming = false;
          if (
            ev.response.text &&
            ev.response.text.length > target.text.length
          ) {
            target.text = ev.response.text;
          }
          ctx.emit({ type: "entry", entry: structuredClone(target) });
        }
      }
      ctx.setActiveAgentEntryId(null);
      break;
    }
  }
}
