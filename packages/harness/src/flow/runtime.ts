import { randomUUID } from "node:crypto";
import type { UserInputQuestion, UserInputResult } from "@axiom/core";
import {
  createRequestUserInputTool,
  validateUserInputQuestions,
} from "../tools/control/request_user_input.ts";
import {
  flowDefinitionDigest,
  validateFlowDefinition,
  type FlowCommand,
  type FlowDefinition,
  type FlowState,
} from "./definition.ts";
import {
  flowValueAt,
  copyFlowData,
  type FlowData,
  type FlowQuestion,
  type FlowSnapshot,
  type FlowStore,
  type FlowTransition,
} from "./state.ts";

export interface FlowContext {
  snapshot: FlowSnapshot;
  state: FlowState;
  /** Distinguish resumed work and external decisions from automatic transitions. */
  checkpoint?: "start" | "answer";
  signal?: AbortSignal;
}

type MaybePromise<T> = T | Promise<T>;

export interface FlowAction {
  run(context: FlowContext, operationId: string): MaybePromise<FlowTransition>;
  /** Reconcile or safely retry an effect with an uncertain result. */
  resume?(
    context: FlowContext,
    operationId: string,
  ): MaybePromise<FlowTransition | "retry">;
}

export interface FlowCommandInvocation {
  argv: readonly string[];
  cwd: string;
  timeoutMs?: number;
}

export interface FlowCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface FlowBindings {
  actions: Readonly<Record<string, FlowAction>>;
  requirements: Readonly<
    Record<
      string,
      (
        context: FlowContext,
      ) => MaybePromise<true | { event?: string; detail: string }>
    >
  >;
  /** Adapt a saved prompt for current clients without changing its issued choices. */
  presentQuestion?: (
    prompt: FlowQuestion,
    snapshot: FlowSnapshot,
  ) => UserInputQuestion;
  questions: Readonly<
    Record<string, (context: FlowContext) => MaybePromise<FlowQuestion>>
  >;
  commandScopes: Readonly<
    Record<
      string,
      (
        command: FlowCommandInvocation,
        context: FlowContext,
      ) => MaybePromise<FlowCommandResult>
    >
  >;
  decoders: Readonly<
    Record<
      string,
      (
        result: FlowCommandResult,
        event: string,
        context: FlowContext,
      ) => MaybePromise<FlowData | undefined>
    >
  >;
}

export interface FlowInteractions {
  signal?: AbortSignal;
  requestUserInput?: (
    questions: readonly UserInputQuestion[],
    signal?: AbortSignal,
    callId?: string,
  ) => Promise<UserInputResult>;
  onState?: (snapshot: FlowSnapshot) => void;
}

export type FlowRunResult =
  | {
      status: "agent";
      snapshot: FlowSnapshot;
      handler: string;
      scope: string;
    }
  | { status: "ended"; snapshot: FlowSnapshot; outcome: string }
  | {
      status: "waiting" | "blocked" | "cancelled";
      snapshot: FlowSnapshot;
      reason: string;
    };

type RequirementResult = true | { event?: string; detail: string };
const pendingRuns = new WeakMap<FlowStore, Set<string>>();

// Only a live runner can accept a decision. A journal may still contain a
// pending question after a pause, process exit or restart.
export function isFlowRunning(store: FlowStore, id: string): boolean {
  return pendingRuns.get(store)?.has(id) ?? false;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function specified<T>(
  entries: Readonly<Record<string, T>>,
  key: string,
  kind: string,
): T {
  if (!Object.hasOwn(entries, key))
    throw new Error(`Unregistered Flow ${kind} '${key}'.`);
  return entries[key]!;
}

export class FlowRunner {
  private readonly definition: FlowDefinition;
  private readonly digest: string;
  private readonly store: FlowStore;
  private readonly bindings: FlowBindings;
  private readonly compatibleDefinitions: readonly Pick<
    FlowSnapshot,
    "version" | "digest"
  >[];

  constructor(
    definition: FlowDefinition,
    store: FlowStore,
    bindings: FlowBindings,
    compatibleDefinitions: readonly Pick<
      FlowSnapshot,
      "version" | "digest"
    >[] = [],
  ) {
    this.store = store;
    this.bindings = bindings;
    this.compatibleDefinitions = compatibleDefinitions;
    this.definition = structuredClone(validateFlowDefinition(definition));
    this.digest = flowDefinitionDigest(this.definition);
    for (const state of Object.values(this.definition.states)) {
      if (state.type === "end") continue;
      for (const requirement of state.requires ?? [])
        specified(bindings.requirements, requirement, "requirement");
      if (state.type === "action")
        specified(bindings.actions, state.handler, "action");
      if (state.type !== "command") continue;
      if ("tool" in state.command) {
        specified(
          bindings.questions,
          state.command.args.questions.from,
          "question",
        );
      } else {
        specified(bindings.commandScopes, state.scope ?? "", "command scope");
        specified(bindings.decoders, state.command.decode, "decoder");
      }
    }
  }

  start(
    data: FlowData = {},
    id = randomUUID(),
    initialState?: string,
  ): FlowSnapshot {
    const startState = initialState ?? this.definition.initial;
    if (!Object.hasOwn(this.definition.states, startState))
      throw new Error(`Unknown initial Flow state '${startState}'.`);
    const snapshot: FlowSnapshot = {
      id,
      definition: this.definition.id,
      version: this.definition.version,
      digest: this.digest,
      revision: 1,
      state: startState,
      updatedAt: new Date().toISOString(),
      data: copyFlowData(data),
    };
    this.store.save(snapshot);
    return structuredClone(snapshot);
  }

  get(id: string): FlowSnapshot {
    const snapshot = this.store.get(id);
    if (!snapshot) throw new Error(`Unknown Flow instance '${id}'.`);
    const current =
      snapshot.version === this.definition.version &&
      snapshot.digest === this.digest;
    if (
      snapshot.definition !== this.definition.id ||
      (!current &&
        !this.compatibleDefinitions.some(
          ({ version, digest }) =>
            snapshot.version === version && snapshot.digest === digest,
        ))
    )
      throw new Error(
        "The saved Flow needs its original definition and version.",
      );
    if (!Object.hasOwn(this.definition.states, snapshot.state))
      throw new Error(`Unknown saved Flow state '${snapshot.state}'.`);
    return snapshot;
  }

  /** The owning Harness invokes this only for a structured result from the current agent step. */
  async acceptAgentResult(
    id: string,
    revision: number,
    result:
      FlowTransition | ((snapshot: FlowSnapshot) => Promise<FlowTransition>),
    interactions: FlowInteractions = {},
  ): Promise<FlowSnapshot> {
    return this.exclusive(id, async () => {
      const context = this.context(id, interactions.signal);
      if (
        context.snapshot.revision !== revision ||
        context.state.type !== "agent"
      )
        throw new Error(
          "The Flow agent result is stale or the state is not an agent step.",
        );
      interactions.signal?.throwIfAborted();
      const gate = await this.checkRequirements(context);
      interactions.signal?.throwIfAborted();
      if (gate !== true) {
        if (gate.event)
          return this.transition(
            context,
            { event: gate.event, detail: gate.detail },
            interactions,
          );
        throw new Error(gate.detail);
      }
      const transition =
        typeof result === "function" ? await result(context.snapshot) : result;
      interactions.signal?.throwIfAborted();
      return this.transition(context, transition, interactions);
    });
  }

  async run(
    id: string,
    interactions: FlowInteractions = {},
  ): Promise<FlowRunResult> {
    return this.exclusive(id, async () => {
      const { signal } = interactions;
      for (let count = 0; count < 64; count++) {
        const context = this.context(id, signal);
        if (count === 0) context.checkpoint = "start";
        const { snapshot, state } = context;
        if (state.type === "end")
          return { status: "ended", snapshot, outcome: state.outcome };
        if (signal?.aborted)
          return {
            status: "cancelled",
            snapshot,
            reason: "Flow execution cancelled.",
          };
        if (state.type === "action" && snapshot.pending?.kind === "action") {
          const result = await this.reconcileAction(context, interactions);
          if (result) return result;
          continue;
        }
        const gate = await this.checkRequirements(context);
        if (signal?.aborted)
          return {
            status: "cancelled",
            snapshot,
            reason: "Flow execution cancelled.",
          };
        if (gate !== true) {
          if (!gate.event)
            return {
              status: "blocked",
              snapshot: this.note(snapshot, gate.detail, interactions),
              reason: gate.detail,
            };
          this.transition(
            context,
            { event: gate.event, detail: gate.detail },
            interactions,
          );
          continue;
        }
        if (state.type === "agent")
          return {
            status: "agent",
            snapshot,
            handler: state.handler,
            scope: state.scope,
          };
        if (state.type === "command" && "tool" in state.command) {
          const result = await this.ask(context, interactions);
          if (result) return result;
          continue;
        }
        if (state.type === "action") {
          const result = await this.performAction(context, interactions);
          if (result) return result;
          continue;
        }
        if (state.type !== "command" || "tool" in state.command)
          throw new Error("Invalid Flow command.");
        const result = await this.executeCommand(
          state.command,
          state.scope!,
          context,
        );
        if (signal?.aborted)
          return {
            status: "cancelled",
            snapshot,
            reason: "Flow command cancelled.",
          };
        const currentGate = await this.checkRequirements(context);
        if (signal?.aborted)
          return {
            status: "cancelled",
            snapshot,
            reason: "Flow command cancelled.",
          };
        if (currentGate !== true) {
          if (!currentGate.event)
            return {
              status: "blocked",
              snapshot: this.note(snapshot, currentGate.detail, interactions),
              reason: currentGate.detail,
            };
          this.transition(
            context,
            { event: currentGate.event, detail: currentGate.detail },
            interactions,
          );
        } else {
          this.transition(context, result, interactions);
        }
      }
      const reason =
        "Flow reached its automatic transition limit. Resume to continue.";
      return {
        status: "blocked",
        snapshot: this.note(this.get(id), reason, interactions),
        reason,
      };
    });
  }

  private context(id: string, signal?: AbortSignal): FlowContext {
    const snapshot = this.get(id);
    return { snapshot, state: this.definition.states[snapshot.state]!, signal };
  }

  private async exclusive<T>(
    id: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    let running = pendingRuns.get(this.store);
    if (!running) {
      running = new Set();
      pendingRuns.set(this.store, running);
    }
    if (running.has(id))
      throw new Error(`Flow '${id}' already has an active operation.`);
    running.add(id);
    try {
      return await operation();
    } finally {
      running.delete(id);
    }
  }

  private write(
    snapshot: FlowSnapshot,
    update: Partial<FlowSnapshot>,
    interactions: FlowInteractions,
  ): FlowSnapshot {
    const next = {
      ...snapshot,
      ...update,
      revision: snapshot.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    this.store.save(next);
    interactions.onState?.(structuredClone(next));
    return next;
  }

  private note(
    snapshot: FlowSnapshot,
    detail: string,
    interactions: FlowInteractions,
  ): FlowSnapshot {
    return detail === snapshot.detail
      ? snapshot
      : this.write(snapshot, { detail }, interactions);
  }

  private transition(
    context: FlowContext,
    result: FlowTransition,
    interactions: FlowInteractions,
  ): FlowSnapshot {
    const { snapshot, state } = context;
    if (state.type === "end" || !Object.hasOwn(state.on, result.event))
      throw new Error(
        `Flow state '${snapshot.state}' does not accept event '${result.event}'.`,
      );
    const data =
      result.data === undefined
        ? snapshot.data
        : { ...snapshot.data, ...copyFlowData(result.data) };
    return this.write(
      snapshot,
      {
        state: state.on[result.event]!,
        lastEvent: result.event,
        pending: undefined,
        detail: result.detail,
        data,
      },
      interactions,
    );
  }

  private async checkRequirements(
    context: FlowContext,
  ): Promise<RequirementResult> {
    if (context.state.type === "end") return true;
    for (const name of context.state.requires ?? []) {
      try {
        const outcome = await this.bindings.requirements[name]!(context);
        if (outcome !== true) return outcome;
      } catch (error) {
        return { detail: `${name}: ${errorText(error)}` };
      }
    }
    return true;
  }

  private async ask(
    context: FlowContext,
    interactions: FlowInteractions,
  ): Promise<FlowRunResult | undefined> {
    const { state } = context;
    let { snapshot } = context;
    if (state.type !== "command" || !("tool" in state.command))
      throw new Error("Expected a Flow question.");
    const { signal } = context;
    let pending = snapshot.pending;
    if (pending?.kind === "question")
      interactions.onState?.(structuredClone(snapshot));
    if (!pending) {
      const prompt =
        await this.bindings.questions[state.command.args.questions.from]!(
          context,
        );
      validateUserInputQuestions([prompt.question]);
      const validOptions = new Set(prompt.question.options.map(({ id }) => id));
      if (
        Object.keys(prompt.options).length !== validOptions.size ||
        Object.entries(prompt.options).some(
          ([id, result]) =>
            !validOptions.has(id) || !Object.hasOwn(state.on, result.event),
        ) ||
        (prompt.searchKey && !Object.hasOwn(state.on, "browse"))
      )
        throw new Error(
          "Flow question options must bind to this state's transitions.",
        );
      pending = { kind: "question", prompt };
      snapshot = this.write(snapshot, { pending }, interactions);
    }
    if (pending.kind !== "question")
      throw new Error("Invalid saved Flow question.");
    if (signal?.aborted)
      return {
        status: "cancelled",
        snapshot,
        reason: "Flow question cancelled.",
      };
    const { prompt } = pending;
    const question =
      this.bindings.presentQuestion?.(structuredClone(prompt), snapshot) ??
      structuredClone(prompt.question);
    const result = await createRequestUserInputTool().execute(
      { questions: [question] },
      {
        requestUserInput: interactions.requestUserInput,
        callId: `flow_${snapshot.id}_${snapshot.revision}_${randomUUID()}`,
        connectedDirs: [],
        tempDir: "",
        turn: 0,
        signal,
      },
    );
    if (typeof result.content !== "string")
      throw new Error("Invalid Flow user input result.");
    const answer = JSON.parse(result.content) as UserInputResult;
    if (signal?.aborted)
      return {
        status: "cancelled",
        snapshot,
        reason: "Flow question cancelled.",
      };
    if (answer.status !== "answered")
      return { status: "waiting", snapshot, reason: answer.reason };
    const current: FlowContext = { ...context, snapshot, checkpoint: "answer" };
    const gate = await this.checkRequirements(current);
    if (signal?.aborted)
      return {
        status: "cancelled",
        snapshot,
        reason: "Flow question cancelled.",
      };
    if (gate !== true) {
      if (!gate.event)
        return {
          status: "blocked",
          snapshot: this.note(snapshot, gate.detail, interactions),
          reason: gate.detail,
        };
      this.transition(
        current,
        { event: gate.event, detail: gate.detail },
        interactions,
      );
      return;
    }
    const response = answer.answers[0]!;
    const selected = response.selected[0];
    if (selected && Object.hasOwn(prompt.options, selected)) {
      this.transition(current, prompt.options[selected]!, interactions);
      return;
    }
    if (response.customText && prompt.searchKey) {
      this.transition(
        current,
        { event: "browse", data: { [prompt.searchKey]: response.customText } },
        interactions,
      );
      return;
    }
    return {
      status: "waiting",
      snapshot,
      reason: "Select one of the issued options to proceed.",
    };
  }

  private async performAction(
    context: FlowContext,
    interactions: FlowInteractions,
    retryOperationId?: string,
  ): Promise<FlowRunResult | undefined> {
    let { snapshot } = context;
    const { state, signal } = context;
    if (state.type !== "action") throw new Error("Expected a Flow action.");
    const action = this.bindings.actions[state.handler]!;
    if (snapshot.pending && !retryOperationId)
      throw new Error("Invalid pending Flow action.");
    const operationId = retryOperationId ?? randomUUID();
    if (retryOperationId === undefined)
      snapshot = this.write(
        snapshot,
        { pending: { kind: "action", operationId } },
        interactions,
      );
    const current = { ...context, snapshot };
    if (signal?.aborted)
      return {
        status: "cancelled",
        snapshot,
        reason: "Flow action cancelled.",
      };
    let result: FlowTransition;
    try {
      result = await action.run(current, operationId);
    } catch (error) {
      const reason = errorText(error);
      return {
        status: signal?.aborted ? "cancelled" : "blocked",
        snapshot: this.note(snapshot, reason, interactions),
        reason,
      };
    }
    // Persist a completed side effect even when the caller cancelled while it was settling.
    this.transition(current, result, interactions);
  }

  private async reconcileAction(
    context: FlowContext,
    interactions: FlowInteractions,
  ): Promise<FlowRunResult | undefined> {
    const { state, snapshot, signal } = context;
    if (state.type !== "action" || snapshot.pending?.kind !== "action")
      throw new Error("Invalid interrupted Flow action.");
    const resume = this.bindings.actions[state.handler]!.resume;
    let result: FlowTransition | "retry";
    try {
      if (!resume)
        throw new Error(
          `The interrupted action '${state.handler}' needs reconciliation.`,
        );
      result = await resume(context, snapshot.pending.operationId);
    } catch (error) {
      const reason = errorText(error);
      return {
        status: signal?.aborted ? "cancelled" : "blocked",
        snapshot: this.note(snapshot, reason, interactions),
        reason,
      };
    }
    if (result !== "retry") {
      this.transition(context, result, interactions);
      return;
    }
    const gate = await this.checkRequirements(context);
    if (gate === true)
      return this.performAction(
        context,
        interactions,
        snapshot.pending.operationId,
      );
    if (!gate.event)
      return {
        status: "blocked",
        snapshot: this.note(snapshot, gate.detail, interactions),
        reason: gate.detail,
      };
    this.transition(
      context,
      { event: gate.event, detail: gate.detail },
      interactions,
    );
  }

  private async executeCommand(
    command: Extract<FlowCommand, { argv: unknown }>,
    scope: string,
    context: FlowContext,
  ): Promise<FlowTransition> {
    const bind = (from: string) => {
      const value = flowValueAt(context.snapshot.data, from);
      if (typeof value !== "string" || value.includes("\0"))
        throw new Error(`Invalid Flow argument '${from}'.`);
      return value;
    };
    try {
      const result = await this.bindings.commandScopes[scope]!(
        {
          argv: command.argv.map((value) =>
            typeof value === "string" ? value : bind(value.from),
          ),
          cwd: bind(command.cwd.from),
          timeoutMs: command.timeout_ms,
        },
        context,
      );
      const event = Object.hasOwn(command.exits, String(result.exitCode))
        ? command.exits[String(result.exitCode)]!
        : command.otherwise;
      const decoded = await this.bindings.decoders[command.decode]!(
        result,
        event,
        context,
      );
      const data = decoded === undefined ? undefined : copyFlowData(decoded);
      return {
        event,
        data,
        ...(event === command.otherwise
          ? {
              detail: (
                result.stderr || `Command exited with ${result.exitCode}.`
              )
                .trim()
                .slice(0, 1000),
            }
          : {}),
      };
    } catch (error) {
      return { event: command.otherwise, detail: errorText(error) };
    }
  }
}
