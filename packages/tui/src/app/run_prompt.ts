import type {
  InputContent,
  ToolApprovalRequest,
  UserInputQuestion,
  UserInputResult,
} from "@axiom/core";
import type {
  Agent,
  AgentRunOptions,
  AgentRunResult,
  SessionStore,
} from "@axiom/harness";
import { validateUserInputResult, type WebAccess } from "@axiom/harness/tools";
import { terminalColors } from "@axiom/settings";
import { terminalOutput } from "../terminal/tool_activity.ts";

const { YELLOW, RESET } = terminalColors;

export const emptyResponseMessage = "The model returned an empty final answer.";

function contentText(content: InputContent): string {
  return typeof content === "string"
    ? content
    : content
        .filter((part) => part.kind === "text")
        .map((part) => part.text)
        .join(" ");
}

export async function runOnePrompt(
  agent: Agent,
  session: SessionStore,
  prompt: InputContent | null,
  webAccess: WebAccess,
  signal?: AbortSignal,
  mailbox?: AgentRunOptions["mailbox"],
  print: (line: string) => void = console.log,
  requestApproval?: (
    request: ToolApprovalRequest,
    signal?: AbortSignal,
  ) => Promise<boolean>,
  requestUserInput?: (
    questions: readonly UserInputQuestion[],
    signal?: AbortSignal,
  ) => Promise<UserInputResult>,
  afterRecovery?: () => void | Promise<void>,
  retry = false,
  retainOnAbort?: () => boolean,
  skill?: string,
  runOptions?: Pick<
    AgentRunOptions,
    | "fileState"
    | "nextInternalNotice"
    | "onToolOutputCommitted"
    | "scheduledPrompt"
    | "additionalTools"
    | "planning"
    | "flow"
  >,
): Promise<AgentRunResult> {
  if (prompt !== null) webAccess.authorizeUserMessage(contentText(prompt));
  try {
    if (!retry) {
      const interruptedTurnCalls = session.abandonModelTurn({
        preserveUserInput: true,
      });
      for (const pending of session.getPendingUserInputCalls()) {
        const raw: UserInputResult = pending.planning
          ? {
              status: "cancelled",
              reason: "A new prompt replaced the interrupted Sketch question.",
            }
          : requestUserInput
            ? await requestUserInput(pending.questions, signal)
            : {
                status: "unavailable",
                reason: "Interactive input is unavailable.",
              };
        const result = validateUserInputResult(pending.questions, raw);
        session.appendItems([
          {
            type: "function_call_output",
            call_id: pending.callId,
            output: JSON.stringify(result),
          },
        ]);
      }
      const interruptedCalls =
        interruptedTurnCalls + session.closeInterruptedToolCalls();
      if (interruptedCalls > 0) {
        print(
          `${YELLOW}[warning] Closed ${interruptedCalls} interrupted tool call(s); inspect their effects before retrying.${RESET}`,
        );
      }
      await afterRecovery?.();
    }
    const result = await agent.run(prompt, {
      recovery: { session, retry, retainOnAbort },
      skill,
      nameSession: true,
      signal,
      requestApproval,
      requestUserInput,
      mailbox,
      ...runOptions,
      onMailboxMessages: (messages) =>
        webAccess.addUserMessages(messages.map(contentText)),
      contextUsage: session.getContextUsage(agent.model),
      contextCheckpoint: session.getContextCheckpoint(agent.model),
      persistContextCheckpoint: (mode, throughItem, window) => {
        session.appendContextCheckpoint(agent.model, mode, throughItem, window);
      },
    });
    if (
      session.getContextSettings(agent.model)?.supportsServerCompaction !==
      agent.model.supportsServerCompaction
    ) {
      session.appendContextSettings(
        agent.model,
        session.getContextSettings(agent.model)?.source ?? "fallback",
      );
    }
    if (result.hitMaxTurns) {
      print(
        `${YELLOW}[warning] Reached maxTurns limit before completing.${RESET}`,
      );
    } else if (result.stopReason === "verification_failed") {
      print(
        `${YELLOW}[warning] Verification rejected the answer; the task did not complete.${RESET}`,
      );
    } else if (result.stopReason === "empty_response") {
      print(emptyResponseMessage);
    } else if (
      result.stopReason === "provider_error" ||
      result.stopReason === "cancelled"
    ) {
      print(
        `${YELLOW}[warning] Run ${result.stopReason}: ${terminalOutput(result.error ?? "unknown error")}${RESET}`,
      );
      if (!mailbox && session.getRecoverableTurn(agent.model)) {
        print(
          `Reopen session ${session.header.id} with --resume, then use /retry.`,
        );
      }
    }
    return result;
  } finally {
    webAccess.clearUserMessage();
  }
}
