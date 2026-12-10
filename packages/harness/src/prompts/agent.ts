/** Model-facing reminders supplied by the harness to the generic Agent loop. */

export const doomLoopReminder =
  "You repeated the same tool call without gaining new information. Change approach or finish if you already have enough evidence.";

export const commentaryContinuationReminder =
  "Your previous message was a commentary update without tool calls. Continue executing the task now, or provide your final answer if the work is complete.";

export const incompleteContinuationReminder =
  "Your previous response stopped at the output token limit (max_output_tokens). Continue directly from where you stopped without repeating completed text.";
