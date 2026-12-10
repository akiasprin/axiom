# Asking the user to choose

**Status** · Implemented (`request_user_input` single-choice and custom-answer flow with recovery).

`request_user_input` asks a consequential question when the answer cannot be inferred from the task or available sources. Use the host command approval flow for execution permission. [User input tool](../packages/harness/src/tools/control/request_user_input.ts) · [Command approval](./network-approval-design.md#current-permissions)

## Interaction

The model should ask concise questions, with 1–3 questions per call. Each question offers 2–12 mutually exclusive options and explains their effects. An optional recommendation is visible to the user, who must submit a choice. The terminal always offers a custom answer. For example, the agent could ask where to store session state and offer the existing JSONL log, a separate JSON file, or a user-supplied alternative. [System prompt](../packages/harness/src/prompts/system.ts) · [Terminal input](../packages/tui/src/terminal/interactive_input.ts)

The terminal shows questions one at a time and submits their answers together. Arrow keys select an option and Enter confirms it. Custom text can be edited, and the ordinary input draft is retained while the question has focus. The current status indicates that the agent is waiting for a user choice. Esc and Ctrl+C can cancel the run during a question. [Terminal input](../packages/tui/src/terminal/interactive_input.ts) · [Terminal tests](../packages/tui/test/terminal_layout.test.ts)

## Tool contract

| Field | Validation |
| --- | --- |
| `questions` | 1–3 questions with unique `id` values. |
| `id` | A lowercase identifier matching `^[a-z][a-z0-9_-]{0,39}$`. Option IDs are unique within their own question. |
| `header` and `question` | Nonblank text, up to 80 and 600 characters respectively. |
| `options` | 2–12 options, with a `label` up to 120 characters, a `description` up to 400, and at most one `recommended: true`. |
| `multiSelect` | Reserved. Omit it or pass `false`. |

```ts
type Answer = { id: string; selected: string[]; customText?: string };
type UserInputResult =
  | { status: "answered"; answers: Answer[] }
  | { status: "cancelled" | "unavailable"; reason: string };
```

The tool returns JSON under the original call ID. Answers appear in question order. A selected answer contains exactly one offered option ID. A custom answer contains an empty `selected` array and nonblank `customText` up to 10,000 characters. The validator rejects terminal control characters in prompts and answers. Cancellation or unavailable interaction yields the corresponding status. Neither status implies selection. [Core types](../packages/core/src/types.ts) · [Tool validation](../packages/harness/src/tools/control/request_user_input.ts)

## Execution and recovery

- The CLI registers the tool only for a root run with TTY input and output and no one-shot prompt. Child agents report any required choice to the root. The CLI injects a callback through `AgentRunOptions`, which the agent forwards through `ToolContext`. A direct tool invocation without that callback returns `unavailable`. [CLI](../packages/tui/src/app/main.ts) · [Child runner](../packages/harness/src/tasks/task_runner.ts) · [Tool](../packages/harness/src/tools/control/request_user_input.ts)
- The agent appends the completed model response before running tools. Tools before the question can finish. Calls that follow it in the same response receive skipped results, so the next model request can use the answer before issuing new calls. The answer is a `function_call_output`, and the question interaction itself does not create a user message or spend a separate model turn. [Agent](../packages/harness/src/agent/agent.ts)
- An interrupted session can still contain a valid unanswered call. On interactive resume, the CLI presents that question again, saves an answer or cancellation under its original `call_id`, and can continue without a new user prompt. Headless continuation records `unavailable` and handles other interrupted calls through existing recovery. The saved conversation can render a question and its selected label, custom text, or cancellation status. [Session store](../packages/harness/src/session/session.ts) · [CLI](../packages/tui/src/app/main.ts)

Tests cover validation, custom answers, cancellation, draft preservation, skipping later tool calls, and headless recovery. Multi-select remains a small optional follow-up if needed. [Harness tests](../packages/harness/test/request_user_input.test.ts) · [Terminal tests](../packages/tui/test/terminal_layout.test.ts) · [Resume tests](../packages/tui/test/session_cli.test.ts) · [Roadmap](./README.md#roadmap)

## Design references

Codex's public protocol uses stable question IDs and structured replies. Claude Code's question tool illustrates the custom-answer and multi-select options. Antigravity documents how host configuration controls the availability of interactive questions and provides a separate IDE plan-review flow. [Codex protocol](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/request_user_input.rs) · [Codex tool spec](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/request_user_input_spec.rs) · [Claude Code interactive commands](https://github.com/anthropics/claude-code/blob/main/plugins/plugin-dev/skills/command-development/references/interactive-commands.md) · [Antigravity SDK tools](https://antigravity.google/docs/sdk/tools/) · [Antigravity IDE tutorial](https://codelabs.developers.google.com/getting-started-agy-ide)
