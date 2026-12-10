/**
 * Harness Agent runtime loop.
 *
 * Key properties:
 *   1. Prefix-stable input (systemPrompt + tools frozen for KV-Cache hits)
 *   2. Streaming event bus (feeds CLI/TUI and Benchmark traces identically)
 *   3. Parallel or sequential tool execution
 *   4. Consecutive identical-call doom-loop detection
 *   5. First-class VerificationGate before terminating
 */

import {
  imageDefaults,
  resolveAgentSettings,
  toolDefaults,
} from "@axiom/settings";
import {
  resolvePermissions,
  prepareResponsePayload,
  type ToolApprovalRequest,
  summarizeContent,
  ToolRegistry,
  type InputContent,
  type ModelResponse,
  type ResponseItem,
} from "@axiom/core";
import type {
  AgentEvent,
  AgentOptions,
  AgentRunOptions,
  AgentRunResult,
  AgentSubscriber,
  TurnSummary,
} from "./agent_types.ts";
import {
  abortErrorMessage,
  addUsage,
  assertWithinImageBudget,
  countProjectedImageBytes,
  emptyUsage,
  errorMessageOf,
  waitUntilResumedOrCancel,
  withUniqueCallIds,
} from "./agent_helpers.ts";
import {
  consumeTurnResponseStream,
  validateQueuedMessages,
} from "./agent_stream.ts";
import { executeTurnTools, sessionFileReaders } from "./agent_tools.ts";
import {
  ContextManager,
  isContextOverflow,
  isRequestBodyOverflow,
  reportedContextLimit,
} from "./context_manager.ts";
import {
  commentaryContinuationReminder,
  incompleteContinuationReminder,
} from "../prompts/agent.ts";
import {
  connectedDirectoryInstructions,
  permissionChangeInstructions,
  sessionFileInstructions,
} from "../prompts/system.ts";
import { ResponseReasoning } from "../session/response_reasoning.ts";
import { SessionTitleResponse } from "../session/session_title.ts";
import { SkillRun } from "../skills/run.ts";
import { InMemoryFileStateTracker } from "../tools/files/file_state.ts";

export { withUniqueCallIds } from "./agent_helpers.ts";

const automaticApproval = async (
  _request: ToolApprovalRequest,
  signal?: AbortSignal,
) => !signal?.aborted;

export class Agent {
  private tools: ToolRegistry;
  readonly fileState = new InMemoryFileStateTracker();
  private readonly opts: AgentOptions;
  private readonly settings: ReturnType<typeof resolveAgentSettings>;
  private readonly subscribers = new Set<AgentSubscriber>();

  get model() {
    return this.opts.model;
  }

  constructor(opts: AgentOptions, registry = new ToolRegistry()) {
    this.opts = opts;
    this.settings = resolveAgentSettings(opts);
    this.tools = registry;
  }

  get registry(): ToolRegistry {
    return this.tools;
  }

  /**
   * Swap the tool set after a permission change. A running turn adopts it for
   * its next model request and for every tool call that has not started.
   */
  replaceTools(registry: ToolRegistry): void {
    this.tools = registry;
  }

  subscribe(fn: AgentSubscriber): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  private emit(ev: AgentEvent): void {
    for (const fn of this.subscribers) {
      fn(ev);
    }
  }

  async run(
    userPrompt: InputContent | null,
    runOpts?: AbortSignal | AgentRunOptions,
  ): Promise<AgentRunResult> {
    const {
      tempDir,
      maxTurns,
      executionMode,
      doomLoopThreshold: doomThreshold,
      maxVerifyRetries,
      maxCommentaryContinuations,
      maxIncompleteContinuations,
      cancelGraceMs,
    } = this.settings;
    const options =
      runOpts instanceof AbortSignal ? { signal: runOpts } : runOpts;
    const {
      signal,
      requestApproval: reviewPermission,
      requestUserInput,
      history,
      persistItems,
      persistTurnStats,
      mailbox: userMailbox,
      taskMailbox,
      nextInternalNotice,
      onToolOutputCommitted,
      onMailboxMessages,
      onModelRequest,
      additionalTools,
      scheduledPrompt,
      contextCheckpoint,
      persistContextCheckpoint,
      recovery,
      fileState: injectedFileState,
    } = options ?? {};
    const fileState = injectedFileState ?? this.fileState;
    const mailbox = taskMailbox ?? userMailbox;
    const session = recovery?.session;
    // Read at each call: the user can change the permission while the run continues.
    const requestApproval = (): AgentRunOptions["requestApproval"] =>
      session && resolvePermissions(session.header.permission).autoApprove
        ? automaticApproval
        : reviewPermission;
    let resumeTurn = recovery?.retry
      ? session?.getRecoverableTurn(this.opts.model)
      : undefined;
    if (recovery?.retry && (!resumeTurn || userPrompt !== null))
      throw new Error("No interrupted model turn is available to retry.");
    if (session && !recovery?.retry) {
      session.closeInterruptedToolCalls({ reason: "superseded" });
    }
    if (resumeTurn && resumeTurn.request.turn > maxTurns)
      throw new Error(
        "The interrupted turn exceeds the configured turn limit.",
      );
    const planning = resumeTurn
      ? resumeTurn.request.planning === true
      : options?.planning === true;
    const plan = planning ? this.opts.planning : undefined;
    const flow = planning ? undefined : options?.flow;
    const getRoots =
      flow?.connectedDirs ??
      this.opts.getConnectedDirs ??
      (() => this.settings.connectedDirs);
    if (planning && !plan)
      throw new Error(
        "This agent needs a planning configuration for this run.",
      );
    if (plan && options?.skill !== undefined)
      throw new Error("Exit guided planning before selecting a skill.");
    if (
      options?.skill !== undefined &&
      (!this.opts.skills || userPrompt === null)
    ) {
      throw new Error(
        "Explicit skill selection requires a new prompt and a skill catalog.",
      );
    }
    const skillState = resumeTurn?.request.skills;
    if (skillState && !this.opts.skills)
      throw new Error("The interrupted turn needs its original skill catalog.");
    const skills =
      !plan && this.opts.skills && (skillState || !resumeTurn)
        ? new SkillRun(this.opts.skills, {
            selection: options?.skill,
            recovered: skillState,
            retained:
              !resumeTurn && userPrompt !== null && !scheduledPrompt
                ? session?.getActiveBuiltinSkills()
                : undefined,
          })
        : undefined;
    if (resumeTurn?.response && skills) {
      for (const call of resumeTurn.response.toolCalls) {
        const saved =
          resumeTurn.outputs.get(call.id) ?? resumeTurn.results.get(call.id);
        if (saved) skills.restoreToolResult(call.name, saved);
      }
    }
    const runTools = plan
      ? (plan.tools ?? [])
      : [
          ...(additionalTools ?? []),
          ...(skills?.tools() ?? []),
          ...(flow?.tools ?? []),
        ];
    const deriveRegistry = (base: ToolRegistry) => {
      const restricted = plan ? base.restrictTo(plan.toolNames) : base;
      return runTools.length > 0 ? restricted.withTools(runTools) : restricted;
    };
    const definitionsOf = (current: ToolRegistry) => [
      ...current.getDefinitions(),
      ...(plan ? [] : (this.opts.serverTools ?? [])),
    ];
    let toolBase = this.tools;
    let registry = deriveRegistry(toolBase);
    let toolDefs = definitionsOf(registry);
    // Adopt a tool set swapped by a permission change before the next request or call.
    const currentRegistry = () => {
      if (this.tools !== toolBase) {
        toolBase = this.tools;
        registry = deriveRegistry(toolBase);
        toolDefs = definitionsOf(registry);
      }
      return registry;
    };
    let turnState = resumeTurn;
    const developerItem: ResponseItem = {
      role: "developer",
      content: this.opts.systemPrompt,
    };
    const priorItems = session?.getItems() ?? history ?? [];
    const hasHistory = priorItems.length > 0;
    const needsDeveloperPrefix =
      hasHistory &&
      !("role" in priorItems[0] && priorItems[0].role === "developer");
    const input: ResponseItem[] = needsDeveloperPrefix
      ? [developerItem, ...priorItems]
      : [...priorItems];
    // Track new internal prompts locally and recover existing ones from the journal by raw index.
    const internalItems = new Set<number>();
    const priorOffset = Number(needsDeveloperPrefix);
    let activityTurn = 1;
    const changes = this.opts.workspaceChanges;
    const liveConnectedDirs = Boolean(flow || this.opts.getConnectedDirs);
    const runtimeInstructions = () =>
      [
        liveConnectedDirs && connectedDirectoryInstructions(getRoots()),
        session &&
          (sessionFileReaders.some((name) => registry.has(name)) ||
            registry.has("write") ||
            registry.has("edit") ||
            registry.has("exec_command")) &&
          sessionFileInstructions(
            session.filePath,
            registry,
            plan ? "read-only" : session.header.permission,
          ),
        session?.hasPermissionChanges() &&
          permissionChangeInstructions(session.header.permission),
        plan?.instructions ?? this.opts.runtimeInstructions,
        flow?.instructions(),
      ]
        .filter(Boolean)
        .join("\n") || undefined;
    const usage = options?.contextUsage;
    const context = new ContextManager(
      this.opts.model,
      {
        checkpoint: contextCheckpoint && {
          ...contextCheckpoint,
          throughItem: contextCheckpoint.throughItem + priorOffset,
        },
        usage: usage && {
          ...usage,
          throughItem: usage.throughItem + priorOffset,
        },
        save:
          persistContextCheckpoint &&
          ((mode, throughItem, window) =>
            persistContextCheckpoint(mode, throughItem - priorOffset, window)),
        isInternal: (index) =>
          session
            ? session.getItemSource(index - priorOffset) === "internal"
            : internalItems.has(index),
      },
      this.opts.systemPrompt,
      (activity) => {
        if (activity.kind === "compaction" && activity.status === "completed") {
          pendingCompactionRevalidate = true;
        }
        this.emit({ type: "context_activity", turn: activityTurn, activity });
      },
      {
        instructions: this.opts.instructions,
        runtimeInstructions,
        liveConnectedDirs,
      },
      (event) =>
        this.emit({ ...event, turn: activityTurn, operation: "compaction" }),
      () => skills?.context,
      (auxiliaryUsage) => addUsage(totalUsage, auxiliaryUsage),
    );
    const appendHistoryItems = async (
      items: readonly ResponseItem[],
      source?: "user_prompt" | "sketch_prompt" | "internal",
      taskMessageIds?: readonly string[],
      origin?: AgentRunOptions["scheduledPrompt"],
    ) => {
      if (items.length === 0) return;
      if (session) session.appendItems(items, source, taskMessageIds, origin);
      else
        await persistItems?.(
          items,
          source === "sketch_prompt" ? "user_prompt" : source,
        );
      if (!session && source === "internal") {
        for (let index = 0; index < items.length; index++)
          internalItems.add(input.length + index);
      }
      input.push(...items);
    };
    const saveTurnStats = async (summary: TurnSummary) => {
      if (session && turnState)
        session.appendTurnStats(summary, turnState.request.id);
      else await persistTurnStats?.(summary);
    };

    const turns: TurnSummary[] = [];
    const totalUsage = emptyUsage();
    const t0 = performance.now();

    let lastSignature = "";
    let repeatCount = 0;
    let verifyRetries = 0;
    let commentaryContinuations = 0;
    let pendingContinuation: { text: string; count: number } | undefined;
    let finalText: string | null = null;
    let deliveredAttachment =
      resumeTurn?.request.turn !== undefined &&
      resumeTurn.request.turn > 1 &&
      session?.hasDeliveredAttachmentSinceLatestUser() === true;
    let terminatingTool: AgentRunResult["terminatingTool"];
    let stopReason: AgentRunResult["stopReason"] = "max_turns";
    let errorMessage: string | undefined;
    let finalTurnReminderApplied = resumeTurn?.request.turn === maxTurns;
    let retryingPausedRequest = false;
    let pendingCompactionRevalidate = false;
    const flushCompactionFileState = async () => {
      if (!pendingCompactionRevalidate) return;
      pendingCompactionRevalidate = false;
      await fileState.revalidateAfterCompaction(toolDefaults.read.maxFileBytes);
    };

    const finishRun = async (): Promise<AgentRunResult> => {
      const interruptedByShutdown =
        stopReason === "cancelled" && recovery?.retainOnAbort?.();
      if (
        turnState &&
        session &&
        !interruptedByShutdown &&
        // Retrying a saved, truncated response would just replay the same limit.
        (stopReason !== "provider_error" ||
          turnState.response?.incompleteReason === "max_output_tokens")
      ) {
        const closeDetails = { reason: stopReason, error: errorMessage };
        if (stopReason === "cancelled")
          session.closeInterruptedToolCalls({
            preserveUserInput: true,
            ...closeDetails,
          });
        else session.closeModelTurn(turnState.request.id, closeDetails);
      }
      await context.captureServerOutput(input);
      const result: AgentRunResult = {
        stopReason,
        ...(errorMessage ? { error: errorMessage } : {}),
        finalText,
        terminatingTool,
        input,
        turns,
        hitMaxTurns: stopReason === "max_turns",
        totalUsage,
        wallTimeMs: Math.round(performance.now() - t0),
      };
      this.emit({
        type: "run_end",
        summary: {
          wallTimeMs: result.wallTimeMs,
          turns: result.turns.length,
          hitMaxTurns: result.hitMaxTurns,
          stopReason,
          ...(errorMessage ? { error: errorMessage } : {}),
        },
      });
      return result;
    };
    const activeImageBytes = () =>
      countProjectedImageBytes(context.project(input));

    this.emit({
      type: "run_start",
      modelId: this.opts.model.id,
      connectedDirs: getRoots(),
      tempDir,
    });
    if (userPrompt === null && !hasHistory)
      throw new Error("Cannot continue a session without history.");
    const userItems: ResponseItem[] =
      userPrompt === null
        ? []
        : [
            ...(!hasHistory ? [developerItem] : []),
            { role: "user", content: userPrompt },
          ];
    // Reject invalid images or an oversized replay before adding a durable user record.
    try {
      if (!resumeTurn?.response) {
        const initial =
          userPrompt === null ? context.project(input) : userItems;
        prepareResponsePayload(this.opts.model, {
          input: context.withTransientContext(initial),
          instructions: this.opts.instructions,
          tools: toolDefs,
        });
      }
      const newImageBytes =
        userPrompt === null ? 0 : summarizeContent(userPrompt).imageBytes;
      if (newImageBytes) {
        assertWithinImageBudget(
          activeImageBytes() + newImageBytes,
          imageDefaults.maxRequestImageBytes,
        );
      }
    } catch (error) {
      stopReason = "provider_error";
      errorMessage = errorMessageOf(error);
      return finishRun();
    }
    const appendPendingNotice = async () => {
      const notice = nextInternalNotice?.();
      if (!notice) return;
      await appendHistoryItems(
        [{ role: "user", content: notice.content }],
        "internal",
      );
      notice.acknowledge();
    };
    if (!hasHistory) await appendHistoryItems([developerItem]);
    let awaitingInitialResponse = userItems.length > 0;
    if (awaitingInitialResponse) {
      // Keep session notices before the new draft so Esc can retract the draft alone.
      if (nextInternalNotice) await appendPendingNotice();
      await appendHistoryItems(
        userItems.slice(-1),
        plan ? "sketch_prompt" : "user_prompt",
        undefined,
        scheduledPrompt,
      );
    }
    let nameUserMessage =
      userItems.length > 0 || Boolean(resumeTurn && !resumeTurn.response);
    let retriedOverflow = false;

    for (let turn = resumeTurn?.request.turn ?? 1; turn <= maxTurns; turn++) {
      activityTurn = turn;
      currentRegistry();
      if (signal?.aborted) {
        stopReason = "cancelled";
        errorMessage = abortErrorMessage(signal);
        break;
      }
      const resumed = await waitUntilResumedOrCancel(mailbox, signal);
      if (resumed.cancelled) {
        stopReason = "cancelled";
        errorMessage = resumed.error;
        break;
      }
      const takeQueued =
        !resumeTurn &&
        (turn > 1 || retryingPausedRequest || taskMailbox !== undefined);
      const taskEntries = takeQueued
        ? taskMailbox?.peekEntries().slice()
        : undefined;
      const queued = takeQueued
        ? (taskEntries?.map(({ content }) => content) ??
          mailbox?.peekAll() ??
          [])
        : [];
      retryingPausedRequest = false;
      if (queued.length > 0) {
        const validated = validateQueuedMessages({
          model: this.opts.model,
          queued,
          toolDefs,
          activeImageBytes: activeImageBytes(),
        });
        if (!validated.ok) {
          errorMessage = validated.error;
          mailbox?.removeAt(validated.rejectedIndex);
          stopReason = "provider_error";
          break;
        }
        await appendHistoryItems(
          validated.items,
          plan ? "sketch_prompt" : "user_prompt",
          taskEntries?.map(({ id }) => id),
        );
        deliveredAttachment = false;
        nameUserMessage = true;
        commentaryContinuations = 0;
        pendingContinuation = undefined;
        mailbox?.takeFirst(queued.length);
        onMailboxMessages?.(queued);
      }
      const isFinalTurn = turn === maxTurns;
      if (
        isFinalTurn &&
        !resumeTurn &&
        !finalTurnReminderApplied &&
        this.opts.finalTurnReminder
      ) {
        await appendHistoryItems(
          [{ role: "user", content: this.opts.finalTurnReminder }],
          "internal",
        );
        finalTurnReminderApplied = true;
      }
      // Preserve the recorded recovery boundary and the initial draft until a response is saved.
      if (nextInternalNotice && !resumeTurn && !awaitingInitialResponse)
        await appendPendingNotice();

      this.emit({ type: "turn_start", turn });

      const recoveredResponse = resumeTurn?.response;
      let response: ModelResponse | null = recoveredResponse ?? null;
      turnState =
        resumeTurn ??
        session?.beginModelTurn(
          this.opts.model,
          turn,
          skills?.snapshot(),
          planning,
          getRoots(),
        );
      resumeTurn = undefined;
      const needsPlanningReview = plan?.hasPendingReview?.() === true;
      const responsePauseVersion = mailbox?.pauseVersion ?? 0;
      const requestAbort = new AbortController();
      const onRunAbort = () => requestAbort.abort(signal?.reason);
      signal?.addEventListener("abort", onRunAbort, { once: true });
      if (signal?.aborted) onRunAbort();
      let interruptedByPause = false;
      let requestedResponse = false;
      let streamedOutput = false;
      let reasoning = new ResponseReasoning();
      let suggestedTitle: string | undefined;
      let nameResponse =
        options?.nameSession &&
        !needsPlanningReview &&
        session &&
        nameUserMessage &&
        !session.hasSavedTitle
          ? new SessionTitleResponse()
          : undefined;
      const offPause = mailbox?.onPause(() => {
        interruptedByPause = true;
        requestAbort.abort(new Error("Paused by user."));
      });
      try {
        if (!response) {
          const projectedInput = await context.prepare(
            input,
            toolDefs,
            requestAbort.signal,
            !this.opts.contextTransform && !retriedOverflow,
          );
          await flushCompactionFileState();
          const requestInput = this.opts.contextTransform
            ? await this.opts.contextTransform(projectedInput, turn)
            : projectedInput;
          this.emit({
            type: "context_usage",
            turn,
            inputTokens: context.lastInputTokens,
            basedOnUsage:
              context.inputBasedOnUsage && !this.opts.contextTransform,
            exact: context.inputTokensExact && !this.opts.contextTransform,
          });
          requestedResponse = true;
          const streamResult = await consumeTurnResponseStream({
            model: this.opts.model,
            turn,
            isFinalTurn,
            requestInput,
            context,
            instructions: this.opts.instructions,
            responseTransport: this.opts.responseTransport,
            toolDefs,
            finalTurnToolChoice: this.opts.finalTurnToolChoice,
            temperature: this.opts.temperature,
            signal: requestAbort.signal,
            session,
            needsPlanningReview,
            nameResponse,
            onModelRequest,
            onOutputStreamed: () => {
              streamedOutput = true;
            },
            emit: (ev) => this.emit(ev),
          });
          response = streamResult.response;
          reasoning = streamResult.reasoning;
          suggestedTitle = streamResult.suggestedTitle;
        }
      } catch (error) {
        if (interruptedByPause && !signal?.aborted) {
          const pauseResumed = await waitUntilResumedOrCancel(mailbox, signal);
          if (pauseResumed.cancelled) {
            stopReason = "cancelled";
            errorMessage = pauseResumed.error;
            break;
          }
          retryingPausedRequest = true;
          turn--;
          continue;
        }
        if (
          requestedResponse &&
          !signal?.aborted &&
          context.serverRejected(error)
        ) {
          context.disableServer();
          turn--;
          continue;
        }
        if (
          requestedResponse &&
          !streamedOutput &&
          !signal?.aborted &&
          !retriedOverflow &&
          (isContextOverflow(error) || isRequestBodyOverflow(error))
        ) {
          try {
            const limit = this.opts.contextTransform
              ? undefined
              : reportedContextLimit(error);
            await context.compactClient(input, limit, signal, toolDefs);
            await flushCompactionFileState();
            retriedOverflow = true;
            turn--;
            continue;
          } catch (compactError) {
            error = compactError;
          }
        }
        stopReason = signal?.aborted ? "cancelled" : "provider_error";
        errorMessage = errorMessageOf(error);
        break;
      } finally {
        offPause?.();
        signal?.removeEventListener("abort", onRunAbort);
      }

      if (!response) {
        stopReason = "provider_error";
        errorMessage = `Turn ${turn} ended without a model response.`;
        break;
      }
      awaitingInitialResponse = false;
      if (!needsPlanningReview) nameUserMessage = false;
      const journal = turnState;
      if (needsPlanningReview) {
        response = {
          ...response,
          text: null,
          output: response.output.filter((item) => item.role !== "assistant"),
        };
      }
      if (!recoveredResponse) {
        if (response.output.some((item) => item.type === "compaction")) {
          await fileState.revalidateAfterCompaction(
            toolDefaults.read.maxFileBytes,
          );
          if (skills?.context) {
            response = {
              ...response,
              output: response.output.filter(
                (item) => item.type !== "compaction",
              ),
            };
          }
        }
        response = withUniqueCallIds(response, input);
        if (session && journal) {
          session.saveModelResponse(
            journal.request.id,
            response,
            reasoning.fallback(response),
          );
          input.push(...response.output);
        } else {
          await appendHistoryItems(response.output);
        }
        if (suggestedTitle !== undefined && !signal?.aborted) {
          try {
            session?.rename(suggestedTitle, { automatic: true });
          } catch {
            /* An invalid or unsavable title should not interrupt the conversation. */
          }
        }
        this.emit({
          type: "model_response",
          turn,
          response,
          ...(journal?.request.replyWorkspace !== undefined
            ? { requestId: journal.request.id }
            : {}),
        });
      }
      retriedOverflow = false;
      addUsage(totalUsage, response.usage);
      if (!this.opts.contextTransform && response.usage.rawPromptTokens > 0) {
        const responseEnd = input.length - (journal?.outputs.size ?? 0);
        context.observeUsage(
          response.usage.rawPromptTokens + response.usage.completionTokens,
          responseEnd,
        );
      }

      const calls = response.toolCalls;
      const turnSummary: TurnSummary = {
        turn,
        usage: response.usage,
        latencyMs: response.latencyMs,
        performance: response.performance,
        toolCalls: [],
      };
      const endTurn = async () => {
        await saveTurnStats(turnSummary);
        turns.push(turnSummary);
        this.emit({
          type: "turn_end",
          summary: turnSummary,
          response: response!,
          ...(recoveredResponse ? { recoveredResponse: true } : {}),
        });
      };
      if (signal?.aborted && calls.length === 0) {
        await endTurn();
        stopReason = "cancelled";
        errorMessage = abortErrorMessage(signal);
        break;
      }

      // Consume the prefix once. Only another truncated answer can carry it
      // forward across a turn boundary, never tools, notices or gate retries.
      const continuation = pendingContinuation;
      pendingContinuation = undefined;
      const prefix =
        response.phase === "commentary" ? "" : (continuation?.text ?? "");
      const candidateText =
        calls.length === 0 && prefix && response.text
          ? prefix + response.text
          : response.text;
      const verificationGate =
        plan?.verificationGate ?? this.opts.verificationGate;
      const verifyCandidate = async (
        candidateTool?: AgentRunResult["terminatingTool"],
      ): Promise<"accepted" | "retry" | "rejected"> => {
        const candidate = {
          turn,
          input,
          finalText: candidateText,
          terminatingTool: candidateTool,
        };
        const check = verificationGate
          ? await verificationGate(candidate)
          : { ok: true };
        if (check.ok && !signal?.aborted)
          await flow?.onAcceptedCompletion?.(candidate);
        if (signal?.aborted) {
          stopReason = "cancelled";
          errorMessage = abortErrorMessage(signal);
          return "rejected";
        }
        if (check.ok) return "accepted";
        const feedback =
          "feedback" in check ? check.feedback?.trim() : undefined;
        this.emit({
          type: "verification_failed",
          turn,
          feedback: feedback || "Verification gate rejected the answer.",
        });
        if (feedback && verifyRetries < maxVerifyRetries && !isFinalTurn) {
          verifyRetries++;
          await appendHistoryItems(
            [{ role: "user", content: feedback }],
            "internal",
          );
          return "retry";
        }
        stopReason = "verification_failed";
        return "rejected";
      };

      // Case 1: Model finished with plain text (no tool calls)
      if (calls.length === 0) {
        await endTurn();
        if (mailbox?.isPaused) {
          const pauseResumed = await waitUntilResumedOrCancel(mailbox, signal);
          if (pauseResumed.cancelled) {
            stopReason = "cancelled";
            errorMessage = pauseResumed.error;
            break;
          }
        }
        if (mailbox?.size && (!taskMailbox || !isFinalTurn)) continue;
        if (!isFinalTurn && nextInternalNotice?.()) continue;

        if (
          response.incompleteReason === "max_output_tokens" &&
          !needsPlanningReview
        ) {
          const count = continuation?.count ?? 0;
          if (isFinalTurn || count >= maxIncompleteContinuations) {
            stopReason = isFinalTurn ? "max_turns" : "provider_error";
            errorMessage = `Response incomplete at max_output_tokens. Reached the ${isFinalTurn ? "turn" : "continuation"} limit.`;
            break;
          }
          pendingContinuation = {
            count: count + 1,
            text:
              response.phase === "commentary"
                ? ""
                : prefix + (response.text ?? ""),
          };
          await appendHistoryItems(
            [
              {
                role: "user",
                content:
                  this.opts.incompleteContinuationReminder ??
                  incompleteContinuationReminder,
              },
            ],
            "internal",
          );
          continue;
        }

        if (
          response.phase === "commentary" &&
          !needsPlanningReview &&
          !isFinalTurn &&
          commentaryContinuations < maxCommentaryContinuations
        ) {
          commentaryContinuations++;
          await appendHistoryItems(
            [
              {
                role: "user",
                content:
                  this.opts.commentaryContinuationReminder ??
                  commentaryContinuationReminder,
              },
            ],
            "internal",
          );
          continue;
        }

        const verdict =
          needsPlanningReview || response.text?.trim() || deliveredAttachment
            ? await verifyCandidate()
            : "accepted";
        if (verdict === "retry") continue;
        if (verdict === "rejected") break;
        if (!response.text?.trim() && !deliveredAttachment) {
          stopReason = "empty_response";
          break;
        }
        if (taskMailbox?.size && !isFinalTurn) continue;
        finalText = candidateText;
        stopReason = "final_answer";
        break;
      }

      commentaryContinuations = 0;

      // Case 2: Run adjacent safe calls concurrently; side-effecting calls preserve order.
      const toolOutcome = await executeTurnTools({
        turn,
        calls,
        executionMode,
        tempDir,
        cancelGraceMs,
        registry: currentRegistry,
        fileState,
        input,
        turnSummary,
        recoveredResponse,
        responsePauseVersion,
        journal,
        session,
        recovery,
        signal,
        mailbox,
        taskMailbox,
        flow,
        plan,
        changes,
        defaultChangeGoal: this.opts.defaultChangeGoal,
        onWorkspaceWrite: options?.onWorkspaceWrite,
        onToolOutputCommitted,
        requestApproval,
        requestUserInput,
        getRoots,
        activeImageBytes,
        appendHistoryItems,
        emit: (ev) => this.emit(ev),
      });
      deliveredAttachment ||= toolOutcome.deliveredAttachment;
      const termHit = toolOutcome.terminatingTool;

      await endTurn();
      if (signal?.aborted) {
        stopReason = "cancelled";
        errorMessage = abortErrorMessage(signal);
        break;
      }
      if (mailbox?.isPaused) {
        const pauseResumed = await waitUntilResumedOrCancel(mailbox, signal);
        if (pauseResumed.cancelled) {
          stopReason = "cancelled";
          errorMessage = pauseResumed.error;
          break;
        }
      }
      if (mailbox?.size && (!taskMailbox || !isFinalTurn)) continue;

      // Check terminating tool + VerificationGate
      if (termHit) {
        const verdict = await verifyCandidate(termHit);
        if (verdict === "retry") continue;
        if (verdict === "rejected") break;
        if (taskMailbox?.size && !isFinalTurn) continue;
        terminatingTool = termHit;
        finalText = response.text;
        stopReason = "terminating_tool";
        break;
      }

      // Doom-loop detection (identical call signature repeated consecutively)
      const sig = calls.map((c) => `${c.name}:${c.argumentsJson}`).join("|");
      if (sig === lastSignature) {
        repeatCount++;
        if (repeatCount >= doomThreshold) {
          this.emit({
            type: "doom_loop_detected",
            turn,
            signature: sig,
            count: repeatCount,
          });
          if (this.opts.doomLoopReminder) {
            await appendHistoryItems(
              [{ role: "user", content: this.opts.doomLoopReminder }],
              "internal",
            );
          }
          repeatCount = 0;
        }
      } else {
        lastSignature = sig;
        repeatCount = 1;
      }
    }

    return finishRun();
  }
}
