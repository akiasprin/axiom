import {
  normalizeStrictToolArguments,
  validateToolArguments,
  type AgentTool,
  type UserInputQuestion,
  type UserInputResult,
} from "@axiom/core";
import { userInputLimits } from "@axiom/settings";
import { toolPrompts } from "../../prompts/tools.ts";

const control = userInputLimits.controlCharacterPattern;

export function validateUserInputQuestions(
  value: unknown,
): UserInputQuestion[] {
  const { minItems: minQuestions, maxItems: maxQuestions } =
    userInputLimits.questions;
  if (
    !Array.isArray(value) ||
    value.length < minQuestions ||
    value.length > maxQuestions
  ) {
    throw new Error(`Ask ${minQuestions} to ${maxQuestions} questions.`);
  }
  const { minItems: minOptions, maxItems: maxOptions } =
    userInputLimits.options;
  const ids = new Set<string>();
  return value.map((raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error("Invalid question.");
    const question = raw as UserInputQuestion;
    if (!userInputLimits.idPattern.test(question.id) || ids.has(question.id))
      throw new Error(
        "Question IDs must be unique lowercase identifiers (letters, digits, underscores, or hyphens, starting with a letter).",
      );
    ids.add(question.id);
    for (const [name, text, max] of [
      ["header", question.header, userInputLimits.headerChars],
      ["question", question.question, userInputLimits.questionChars],
    ] as const) {
      if (
        typeof text !== "string" ||
        !text.trim() ||
        text.length > max ||
        control.test(text)
      )
        throw new Error(`Invalid ${name}.`);
    }
    if (question.multiSelect === true)
      throw new Error(
        "Multi-select is not supported yet. Ask a single-choice question.",
      );
    if (question.multiSelect !== undefined && question.multiSelect !== false)
      throw new Error("Invalid multiSelect value.");
    if (
      !Array.isArray(question.options) ||
      question.options.length < minOptions ||
      question.options.length > maxOptions
    ) {
      throw new Error(
        `Each question needs ${minOptions} to ${maxOptions} options.`,
      );
    }
    const optionIds = new Set<string>();
    let recommendations = 0;
    for (const option of question.options) {
      if (
        !option ||
        !userInputLimits.idPattern.test(option.id) ||
        optionIds.has(option.id)
      )
        throw new Error(
          "Option IDs must be unique lowercase identifiers (letters, digits, underscores, or hyphens, starting with a letter).",
        );
      optionIds.add(option.id);
      for (const [name, text, max] of [
        ["label", option.label, userInputLimits.labelChars],
        ["description", option.description, userInputLimits.descriptionChars],
      ] as const) {
        if (
          typeof text !== "string" ||
          !text.trim() ||
          text.length > max ||
          control.test(text)
        )
          throw new Error(`Invalid option ${name}.`);
      }
      if (
        option.recommended !== undefined &&
        typeof option.recommended !== "boolean"
      )
        throw new Error("Invalid recommendation.");
      if (option.recommended) recommendations++;
    }
    if (recommendations > 1)
      throw new Error("Only one option may be recommended.");
    return question;
  });
}

export function validateUserInputResult(
  questions: readonly UserInputQuestion[],
  value: UserInputResult,
): UserInputResult {
  if (!value || typeof value !== "object")
    throw new Error("Missing user input result.");
  if (value.status === "cancelled" || value.status === "unavailable") {
    if (
      typeof value.reason !== "string" ||
      !value.reason.trim() ||
      value.reason.length > userInputLimits.maxReasonChars ||
      control.test(value.reason)
    )
      throw new Error("Invalid cancellation reason.");
    return value;
  }
  if (
    value.status !== "answered" ||
    !Array.isArray(value.answers) ||
    value.answers.length !== questions.length
  ) {
    throw new Error("One answer is required per question.");
  }
  value.answers.forEach((answer, index) => {
    const question = questions[index]!;
    if (!answer || answer.id !== question.id || !Array.isArray(answer.selected))
      throw new Error("Answers must match question IDs in order.");
    if (answer.customText !== undefined) {
      if (
        answer.selected.length ||
        typeof answer.customText !== "string" ||
        !answer.customText.trim() ||
        answer.customText.length > userInputLimits.maxCustomAnswerChars ||
        control.test(answer.customText)
      )
        throw new Error("Invalid custom answer.");
    } else if (
      answer.selected.length !== 1 ||
      !question.options.some((option) => option.id === answer.selected[0])
    ) {
      throw new Error("Select one offered option.");
    }
  });
  return value;
}

export function formatUserInputInteraction(
  questions: readonly UserInputQuestion[],
  result: UserInputResult,
): string {
  if (result.status !== "answered")
    return `Question ${result.status}: ${result.reason}`;
  return questions
    .map((question, index) => {
      const answer = result.answers[index];
      const selected = question.options.find(
        (option) => option.id === answer?.selected?.[0],
      );
      return `${question.question} → ${answer?.customText ?? selected?.label ?? "(no selection)"}`;
    })
    .join("\n");
}

const requestUserInputSchema = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      ...userInputLimits.questions,
      items: {
        type: "object",
        properties: {
          id: { type: "string", pattern: userInputLimits.idPattern.source },
          header: {
            type: "string",
            minLength: 1,
            maxLength: userInputLimits.headerChars,
          },
          question: {
            type: "string",
            minLength: 1,
            maxLength: userInputLimits.questionChars,
          },
          multiSelect: { type: "boolean" },
          options: {
            type: "array",
            ...userInputLimits.options,
            items: {
              type: "object",
              properties: {
                id: {
                  type: "string",
                  pattern: userInputLimits.idPattern.source,
                },
                label: {
                  type: "string",
                  minLength: 1,
                  maxLength: userInputLimits.labelChars,
                },
                description: {
                  type: "string",
                  minLength: 1,
                  maxLength: userInputLimits.descriptionChars,
                },
                recommended: { type: "boolean" },
              },
              required: ["id", "label", "description"],
              additionalProperties: false,
            },
          },
        },
        required: ["id", "header", "question", "options"],
        additionalProperties: false,
      },
    },
  },
  required: ["questions"],
  additionalProperties: false,
};

export function readUserInputCallQuestions(
  rawArgsJson: string,
): UserInputQuestion[] {
  const args = normalizeStrictToolArguments(
    JSON.parse(rawArgsJson),
    requestUserInputSchema,
  );
  const error = validateToolArguments(args, requestUserInputSchema);
  if (error) throw new Error(error);
  return validateUserInputQuestions(args.questions);
}

export function createRequestUserInputTool(): AgentTool<{
  questions: UserInputQuestion[];
}> {
  return {
    name: "request_user_input",
    description: toolPrompts.requestUserInput.description,
    parameters: requestUserInputSchema,
    async execute(args, ctx) {
      const questions = validateUserInputQuestions(args.questions);
      if (!ctx.requestUserInput)
        return {
          content: JSON.stringify({
            status: "unavailable",
            reason: "Interactive input is unavailable.",
          }),
        };
      const result = await ctx.requestUserInput(
        questions,
        ctx.signal,
        ctx.callId,
      );
      return {
        content: JSON.stringify(validateUserInputResult(questions, result)),
      };
    },
  };
}
