import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  BridgeInteraction,
  BridgeUserInputQuestion,
} from "../../types.ts";
import { submitInteraction } from "../../api/sync.ts";
import { copyReplyText, MAX_CUSTOM_ANSWER_CHARS } from "../../lib/format.ts";
import {
  formatCommand,
  renderCommand,
  type ShellPart,
} from "../../lib/tool_preview.ts";
import { getActionSessionId, useBridgeStore } from "../../store/bridgeStore.ts";
import { useComposerStore } from "../../store/composerStore.ts";
import { useUiStore } from "../../store/uiStore.ts";

type AnsweredQuestionResult = Extract<
  Extract<BridgeInteraction, { kind: "question" }>["result"],
  { status: "answered" }
>;

/** The host requires one answer per question, in question order. */
type QuestionAnswer = AnsweredQuestionResult["answers"][number];

const ApprovalCommand = memo(function ApprovalCommand({
  command,
}: {
  command: string;
}) {
  const codeRef = useRef<HTMLElement | null>(null);
  const [formatted, setFormatted] = useState<ShellPart[] | null>(null);
  const [showingFormatted, setShowingFormatted] = useState(false);

  useEffect(() => {
    let active = true;
    setFormatted(null);
    setShowingFormatted(false);
    void formatCommand(command).then((parts) => {
      if (!active || !parts) return;
      setFormatted(parts);
      setShowingFormatted(true);
    });
    return () => {
      active = false;
    };
  }, [command]);

  useLayoutEffect(() => {
    const code = codeRef.current;
    if (!code) return;
    code.replaceChildren();
    renderCommand(
      code,
      command,
      showingFormatted && formatted ? formatted : undefined,
    );
  }, [command, formatted, showingFormatted]);

  const label = showingFormatted
    ? "Formatted preview"
    : formatted
      ? "Original command"
      : "Command";

  return (
    <div className="approval-command">
      <div className="tool-diff-head">
        <span>{label}</span>
        <div className="approval-command-actions">
          <button
            type="button"
            className="tool-diff-copy"
            hidden={!formatted}
            onClick={() => setShowingFormatted((v) => !v)}
          >
            {showingFormatted ? "View original" : "View formatted"}
          </button>
          <button
            type="button"
            className="tool-diff-copy"
            onClick={() =>
              void copyReplyText(
                command,
                "Command copied",
                useUiStore.getState().showToast,
              )
            }
          >
            Copy command
          </button>
        </div>
      </div>
      <pre className="cmd-block" tabIndex={0} aria-label="Command source">
        <code ref={codeRef} />
      </pre>
    </div>
  );
});

interface QuestionChoicesProps {
  interaction: Extract<BridgeInteraction, { kind: "question" }>;
  sessionId: string;
  canAct: boolean;
}

/**
 * Renders every asked question plus one shared action row. The row lives here
 * so all answers travel together: the host validates that the answer list
 * matches the question list one-to-one and in order, so a partial submit is
 * rejected with "One answer is required per question."
 */
function QuestionChoices({
  interaction,
  sessionId,
  canAct,
}: QuestionChoicesProps) {
  const questions = interaction.questions;
  const drafts = useComposerStore((s) => s.questionDrafts);
  const setQuestionDraft = useComposerStore((s) => s.setQuestionDraft);

  const draftKeyFor = (question: BridgeUserInputQuestion) =>
    JSON.stringify([sessionId, interaction.callId, question.id]);

  const setDraft = (
    question: BridgeUserInputQuestion,
    patch: { optionId?: string | null; customText?: string },
  ) => {
    if (getActionSessionId(useBridgeStore.getState()) !== sessionId) return;
    setQuestionDraft(draftKeyFor(question), patch);
  };

  const answerFor = (question: BridgeUserInputQuestion) => {
    const { actionButtons, customLabel } = question.presentation ?? {};
    const allowOther =
      !question.multiSelect && (!actionButtons || Boolean(customLabel));
    const draft = drafts[draftKeyFor(question)];
    const selectedOptionId = draft?.optionId;
    if (allowOther && selectedOptionId === null) {
      const trimmed = (draft?.customText ?? "").trim();
      if (
        trimmed &&
        trimmed.length <= MAX_CUSTOM_ANSWER_CHARS &&
        !/[\x00-\x1f\x7f-\x9f]/.test(trimmed)
      ) {
        return {
          id: question.id,
          selected: [] as string[],
          customText: trimmed,
        };
      }
      return undefined;
    }
    if (
      typeof selectedOptionId === "string" &&
      question.options.some((option) => option.id === selectedOptionId)
    ) {
      return { id: question.id, selected: [selectedOptionId] };
    }
    return undefined;
  };

  const missing = questions.some((question) => !answerFor(question));

  const flow = interaction.callId.startsWith("flow_");
  const last = questions[questions.length - 1]!;
  const { cancelLabel, actionButtons } = last.presentation ?? {};
  const lastOptionId = drafts[draftKeyFor(last)]?.optionId;
  const lastOption = last.options.find((option) => option.id === lastOptionId);
  let submitClassName = "btn primary";
  let submitText = questions.length > 1 ? "Submit answers" : "Submit answer";
  if (flow) {
    const remove =
      last.id === "discard_worktree" && lastOption?.id === "discard";
    submitClassName = remove ? "btn confirm-delete" : "btn primary";
    submitText = remove
      ? "Delete worktree"
      : lastOption?.id === "approve"
        ? lastOption.label
        : lastOptionId === null &&
            ["workspace_and_base", "merge_target"].includes(last.id)
          ? "Search"
          : "Continue";
  }

  const submit = () => {
    if (getActionSessionId(useBridgeStore.getState()) !== sessionId) return;
    const answers: QuestionAnswer[] = [];
    for (const question of questions) {
      const answer = answerFor(question);
      if (!answer) return;
      answers.push(answer);
    }
    void submitInteraction(sessionId, interaction, {
      result: { status: "answered", answers },
    });
  };

  const cancel = () => {
    if (getActionSessionId(useBridgeStore.getState()) !== sessionId) return;
    void submitInteraction(sessionId, interaction, {
      result: { status: "cancelled", reason: "Cancelled by user" },
    });
  };

  return (
    <>
      {questions.map((question, index) => (
        <QuestionBlock
          key={question.id}
          question={question}
          index={index}
          total={questions.length}
          canAct={canAct}
          draft={drafts[draftKeyFor(question)]}
          setDraft={setDraft}
        />
      ))}

      <div className="card-actions">
        <button
          type="button"
          className="btn"
          disabled={!canAct}
          data-session-action=""
          onClick={cancel}
        >
          {cancelLabel || (actionButtons ? "Pause" : "Cancel")}
        </button>
        <button
          type="button"
          className={submitClassName}
          disabled={!canAct || missing}
          data-session-action=""
          data-requires-choice={missing ? "" : undefined}
          onClick={submit}
        >
          {submitText}
        </button>
      </div>
    </>
  );
}

interface QuestionBlockProps {
  question: BridgeUserInputQuestion;
  index: number;
  total: number;
  canAct: boolean;
  draft?: { optionId?: string | null; customText?: string };
  setDraft: (
    question: BridgeUserInputQuestion,
    patch: { optionId?: string | null; customText?: string },
  ) => void;
}

/**
 * One question's options and custom-answer field. In a multi-question card it
 * also carries its step marker, prompt, and details; a single-question card
 * renders those itself. The action row belongs to the caller so a card cannot
 * be submitted until every question it asks has an answer.
 */
function QuestionBlock({
  question,
  index,
  total,
  canAct,
  draft,
  setDraft,
}: QuestionBlockProps) {
  const customRef = useRef<HTMLInputElement | null>(null);
  const { actionButtons, customLabel } = question.presentation ?? {};
  const allowOther =
    !question.multiSelect && (!actionButtons || Boolean(customLabel));

  const options: Array<{
    id: string | null;
    label: string;
    description?: string;
    recommended?: boolean;
  }> = [...question.options];
  if (allowOther) {
    options.push({
      id: null,
      label: customLabel || "Other (custom answer)",
    });
  }

  const selectedOptionId = draft?.optionId;
  const customTextValue = draft?.customText ?? "";

  return (
    <>
      {total > 1 ? (
        <QuestionPrompt question={question} index={index} total={total} />
      ) : null}

      {total > 1 && question.presentation?.details ? (
        <QuestionDetails
          details={question.presentation.details}
          initialOpen={false}
        />
      ) : null}

      <div className="choice-list">
        {options.map((opt) => {
          const tone = actionButtons && opt.id === "discard" ? " danger" : "";
          const selected = selectedOptionId === opt.id;
          return (
            <button
              key={opt.id ?? "__other__"}
              type="button"
              className={`choice-btn${tone}${selected ? " active" : ""}`}
              disabled={!canAct}
              data-session-action=""
              aria-pressed={selected}
              onClick={() => {
                setDraft(question, { optionId: opt.id });
                if (opt.id === null) {
                  queueMicrotask(() => customRef.current?.focus());
                }
              }}
            >
              <strong>
                {opt.label}
                {opt.recommended && !opt.label.endsWith(" (recommended)") ? (
                  <span className="choice-recommended"> · Recommended</span>
                ) : null}
              </strong>
              {opt.description ? <small>{opt.description}</small> : null}
            </button>
          );
        })}
      </div>

      {allowOther ? (
        <input
          ref={customRef}
          type="text"
          className="question-custom-input"
          maxLength={MAX_CUSTOM_ANSWER_CHARS}
          placeholder={customLabel || "Enter a custom answer"}
          aria-label={customLabel || "Custom answer"}
          data-session-action=""
          disabled={!canAct}
          hidden={selectedOptionId !== null}
          value={customTextValue}
          onChange={(e) => setDraft(question, { customText: e.target.value })}
        />
      ) : null}
    </>
  );
}

interface QuestionPromptProps {
  question: BridgeUserInputQuestion;
  index: number;
  total: number;
}

/** Step marker and prompt for one question of a multi-question card. */
function QuestionPrompt({ question, index, total }: QuestionPromptProps) {
  return (
    <>
      <div className="question-step">
        <span>
          {`Question ${index + 1} of ${total}`}
          {question.header ? ` · ${question.header}` : ""}
        </span>
      </div>
      {question.question !== question.header ? (
        <div className="card-title">{question.question}</div>
      ) : null}
    </>
  );
}

interface QuestionDetailsProps {
  details: string;
  initialOpen: boolean;
}

function QuestionDetails({ details, initialOpen }: QuestionDetailsProps) {
  const detailsRef = useRef<HTMLDetailsElement | null>(null);

  useLayoutEffect(() => {
    if (detailsRef.current && initialOpen) detailsRef.current.open = true;
  }, [initialOpen]);

  return (
    <details ref={detailsRef} className="question-details">
      <summary>Details</summary>
      <pre className="cmd-block" tabIndex={0} aria-label="Question details">
        {details}
      </pre>
    </details>
  );
}

interface SubscriptionApprovalCardProps {
  interaction: Extract<BridgeInteraction, { kind: "approval" }>;
  request: Extract<
    Extract<BridgeInteraction, { kind: "approval" }>["request"],
    { kind: "worktree_subscription" }
  >;
  sessionId: string;
  canAct: boolean;
}

function SubscriptionApprovalCard({
  interaction,
  request,
  sessionId,
  canAct,
}: SubscriptionApprovalCardProps) {
  const pending = interaction.status === "pending";
  const [remaining, setRemaining] = useState(() =>
    Math.max(0, Math.ceil((request.deadlineAt - Date.now()) / 1000)),
  );

  useEffect(() => {
    if (!pending) return;
    const update = () => {
      setRemaining(
        Math.max(0, Math.ceil((request.deadlineAt - Date.now()) / 1000)),
      );
    };
    update();
    const timer = window.setInterval(update, 500);
    return () => window.clearInterval(timer);
  }, [pending, request.deadlineAt]);

  const cls =
    interaction.status === "approved"
      ? "resolved"
      : interaction.status === "denied"
        ? "denied"
        : "";

  return (
    <div
      className={`action-card ${cls}`}
      data-interaction-call-id={interaction.callId}
    >
      <div className="card-kicker">
        <span>
          {pending
            ? `Worktree subscription (${remaining}s)`
            : interaction.status === "approved"
              ? "Subscribed"
              : "Not subscribed"}
        </span>
        <span>{interaction.callId}</span>
      </div>

      <div className="cmd-block">{`Subscribe to ${request.targetLabel}`}</div>

      <div className="card-meta">{request.justification || ""}</div>

      {pending ? (
        <>
          <div className="card-meta">
            {`Confirm to follow future notices; decline or wait ${remaining}s to stay muted (opt in later via /worktree sub ${request.target}).`}
          </div>
          <div className="card-actions">
            <button
              type="button"
              className="btn danger"
              disabled={!canAct}
              data-session-action=""
              onClick={() =>
                void submitInteraction(sessionId, interaction, {
                  decision: "deny",
                })
              }
            >
              {`✕ Don't subscribe (${remaining}s)`}
            </button>
            <button
              type="button"
              className="btn approve"
              disabled={!canAct}
              data-session-action=""
              onClick={() =>
                void submitInteraction(sessionId, interaction, {
                  decision: "allow",
                })
              }
            >
              ✓ Subscribe
            </button>
          </div>
        </>
      ) : (
        <div className="card-meta">
          {interaction.status === "approved"
            ? `Following future notices · resolved by ${interaction.resolvedBy || "the host"}`
            : `Muted (use /worktree sub ${request.target} later) · resolved by ${interaction.resolvedBy || "the host"}`}
        </div>
      )}
    </div>
  );
}

interface InteractionCardProps {
  interaction: BridgeInteraction;
  sessionId: string;
}

export const InteractionCard = memo(function InteractionCard({
  interaction,
  sessionId,
}: InteractionCardProps) {
  const canAct = useBridgeStore((s) => getActionSessionId(s) === sessionId);

  const isQuestion = interaction.kind === "question";
  const questions = isQuestion ? interaction.questions : [];
  const draftKeys = isQuestion
    ? questions.map((question) =>
        JSON.stringify([sessionId, interaction.callId, question.id]),
      )
    : [];
  const pending = interaction.status === "pending";
  const flow = interaction.callId.startsWith("flow_");
  const paused =
    isQuestion &&
    flow &&
    interaction.result?.status === "cancelled" &&
    ["Cancelled by user", "User cancelled the question."].includes(
      interaction.result.reason,
    );

  useEffect(() => {
    if (!isQuestion || pending || paused) return;
    for (const key of draftKeys)
      useComposerStore.getState().deleteQuestionDraft(key);
  }, [isQuestion, pending, paused, draftKeys.join("|")]);

  if (isQuestion) {
    if (!questions.length) return null;
    const answered = interaction.status === "answered";
    const result = interaction.result;
    const answerText = (question: BridgeUserInputQuestion) => {
      const answer =
        result?.status === "answered"
          ? result.answers.find(({ id }) => id === question.id)
          : undefined;
      const labels = answer?.selected
        .map((id) => question.options.find((choice) => choice.id === id)?.label)
        .filter(Boolean);
      return answer?.customText || labels?.join(", ") || "";
    };
    const multi = questions.length > 1;
    // A single-question card keeps its original layout; only a card with
    // several questions switches to per-question steps and summaries.
    const q = questions[0]!;
    const choice = answerText(q);
    const summarize =
      !multi && answered && flow && Boolean(q.header) && Boolean(choice);
    const status = pending
      ? "Awaiting your choice"
      : answered
        ? undefined
        : result?.status === "unavailable"
          ? "Unavailable"
          : paused
            ? "Paused"
            : "Cancelled";

    return (
      <div
        className={`action-card question-card${pending || answered ? "" : " neutral"}`}
        tabIndex={flow && pending ? -1 : undefined}
        data-interaction-call-id={interaction.callId}
      >
        {multi || q.header || status ? (
          <div className="question-heading">
            {multi ? (
              <span className="question-count">
                {`${questions.length} questions`}
              </span>
            ) : q.header ? (
              <span className="question-label">{q.header}</span>
            ) : null}
            {status ? <span className="question-status">{status}</span> : null}
            {summarize ? (
              <span className="question-answer">
                {choice || "Answer details unavailable"}
              </span>
            ) : null}
          </div>
        ) : null}

        {!multi &&
        (pending || !flow || !q.header) &&
        q.question !== q.header ? (
          <div className="card-title">{q.question}</div>
        ) : null}

        {!multi && answered && !summarize ? (
          <span className="question-answer">
            {choice || "Answer details unavailable"}
          </span>
        ) : null}

        {!pending && result?.status === "unavailable" ? (
          <div className="card-meta">{result.reason}</div>
        ) : null}

        {!multi && q.presentation?.details ? (
          <QuestionDetails
            details={q.presentation.details}
            initialOpen={pending && flow && q.id === "discard_worktree"}
          />
        ) : null}

        {/*
          While a multi-question card is pending, QuestionChoices renders each
          step; once resolved, these rows summarize each question instead.
        */}
        {multi && !pending
          ? questions.map((question, index) => (
              <div className="question-summary" key={question.id}>
                <QuestionPrompt
                  question={question}
                  index={index}
                  total={questions.length}
                />
                {answered ? (
                  <span className="question-answer">
                    {answerText(question) || "Answer details unavailable"}
                  </span>
                ) : null}
                {question.presentation?.details ? (
                  <QuestionDetails
                    details={question.presentation.details}
                    initialOpen={false}
                  />
                ) : null}
              </div>
            ))
          : null}

        {pending ? (
          <QuestionChoices
            interaction={interaction}
            sessionId={sessionId}
            canAct={canAct}
          />
        ) : null}
      </div>
    );
  }

  // Approval card
  if (interaction.request.kind === "worktree_subscription") {
    return (
      <SubscriptionApprovalCard
        interaction={interaction}
        request={interaction.request}
        sessionId={sessionId}
        canAct={canAct}
      />
    );
  }

  const cls =
    interaction.status === "approved"
      ? "resolved"
      : interaction.status === "denied"
        ? "denied"
        : "";
  return (
    <div
      className={`action-card ${cls}`}
      data-interaction-call-id={interaction.callId}
    >
      <div className="card-kicker">
        <span>
          {interaction.status === "pending"
            ? "Approval required"
            : interaction.status === "approved"
              ? "Approved"
              : "Denied"}
        </span>
        <span>{interaction.callId}</span>
      </div>

      {interaction.request.kind === "host_command" ? (
        <ApprovalCommand command={interaction.request.command} />
      ) : (
        <div className="cmd-block">
          {`Connect directory · ${interaction.request.directory} (${interaction.request.permission})`}
        </div>
      )}

      <div className="card-meta">{interaction.request.justification || ""}</div>

      {interaction.status === "pending" ? (
        <div className="card-actions">
          <button
            type="button"
            className="btn danger"
            disabled={!canAct}
            data-session-action=""
            onClick={() =>
              void submitInteraction(sessionId, interaction, {
                decision: "deny",
              })
            }
          >
            ✕ Deny
          </button>
          <button
            type="button"
            className="btn approve"
            disabled={!canAct}
            data-session-action=""
            onClick={() =>
              void submitInteraction(sessionId, interaction, {
                decision: "allow",
              })
            }
          >
            ✓ Allow once
          </button>
        </div>
      ) : (
        <div className="card-meta">
          {`Resolved by ${interaction.resolvedBy || "the host"} · synced`}
        </div>
      )}
    </div>
  );
});
