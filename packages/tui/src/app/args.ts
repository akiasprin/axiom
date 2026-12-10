import { parseArgs } from "node:util";
import {
  permissionModes,
  type ReasoningEffort,
  type ServiceTier,
} from "@axiom/core";
import {
  agentDefaults,
  cliDefaults,
  providerDefaults,
  sessionDefaults,
} from "@axiom/settings";

const defaultModelTransport = "websocket";

export function parseCliArgs(argv: readonly string[]) {
  // parseArgs requires a value for string options. A bare --resume or -w/--worktree opens the picker.
  const normalizedArgv = [...argv];
  let chooseResume = false;
  let chooseWorktree = false;
  for (const [index, arg] of normalizedArgv.entries()) {
    if (
      arg === "--resume" &&
      (index === normalizedArgv.length - 1 ||
        normalizedArgv[index + 1]!.startsWith("-"))
    ) {
      normalizedArgv[index] = "--resume=__choose__";
      chooseResume = true;
    } else if (
      (arg === "--worktree" || arg === "-w") &&
      (index === normalizedArgv.length - 1 ||
        normalizedArgv[index + 1]!.startsWith("-"))
    ) {
      normalizedArgv[index] = "--worktree=__choose__";
      chooseWorktree = true;
    }
  }
  const { values, tokens } = parseArgs({
    args: normalizedArgv,
    options: {
      prompt: { type: "string", short: "p" },
      instructions: { type: "string" },
      skill: { type: "string" },
      text: { type: "string", multiple: true },
      image: { type: "string", multiple: true },
      connect: { type: "string", multiple: true },
      "allow-origin": { type: "string", multiple: true },
      "web-search": { type: "string", default: cliDefaults.webSearch },
      browser: { type: "string" },
      "browser-origin": { type: "string", multiple: true },
      "browser-allow-scripts": { type: "boolean" },
      "no-browser-allow-scripts": { type: "boolean" },
      "browser-ignore-https-errors": { type: "boolean" },
      permission: { type: "string" },
      virtualized: { type: "boolean" },
      docker: { type: "boolean" },
      ssh: { type: "string" },
      "ssh-container": { type: "boolean" },
      "no-docker-sudo": { type: "boolean" },
      "docker-terminal": { type: "boolean" },
      "docker-transport": { type: "boolean" },
      "allow-port-forward": { type: "boolean" },
      "port-forward-lan-address": { type: "string" },
      "docker-port-forward": { type: "boolean" },
      broadcast: { type: "boolean" },
      bridge: { type: "boolean" },
      "bridge-headless": { type: "boolean" },
      "bridge-idle-ms": { type: "string" },
      extension: { type: "string", multiple: true },
      "image-model": { type: "string" },
      model: { type: "string" },
      "no-images": { type: "boolean" },
      "base-url": { type: "string" },
      "api-key": { type: "string" },
      "model-transport": { type: "string", default: defaultModelTransport },
      effort: { type: "string" },
      "service-tier": { type: "string" },
      "context-window": { type: "string" },
      "max-input-tokens": { type: "string" },
      "max-output-tokens": { type: "string" },
      "no-server-compaction": { type: "boolean" },
      resume: { type: "string" },
      "sessions-dir": { type: "string" },
      worktree: { type: "string", short: "w" },
      "worktree-dir": { type: "string" },
      "agent-slots": { type: "string" },
      "no-graph-notify": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    tokens: true,
  });
  if (values.resume?.trim() === "latest") {
    throw new Error(
      "--resume latest is no longer supported. Use --resume to choose a session or pass an explicit session ID or path.",
    );
  }
  const oneShotTokens = tokens.filter(
    (token) =>
      token.kind === "option" &&
      ["prompt", "text", "image"].includes(token.name),
  );
  return { values, tokens, chooseResume, chooseWorktree, oneShotTokens };
}

type CliToken = ReturnType<typeof parseCliArgs>["tokens"][number];

export function dockerGuestArgs(
  tokens: readonly CliToken[],
  chooseResume: boolean,
  chooseWorktree = false,
): string[] {
  const launcherOptions = new Set([
    "docker",
    "no-docker-sudo",
    "docker-terminal",
    "docker-transport",
    "ssh",
    "ssh-container",
    "allow-port-forward",
    "port-forward-lan-address",
    "docker-port-forward",
    "virtualized",
    "connect",
    "permission",
    "sessions-dir",
    "worktree-dir",
    "api-key",
    "base-url",
    "model-transport",
  ]);
  const args: string[] = [];
  for (const token of tokens) {
    if (token.kind !== "option" || launcherOptions.has(token.name)) continue;
    if (
      token.value === undefined ||
      (token.name === "resume" && chooseResume) ||
      (token.name === "worktree" && chooseWorktree)
    )
      args.push(`--${token.name}`);
    else args.push(`--${token.name}=${token.value}`);
  }
  return args;
}

export const reasoningEfforts = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export const isReasoningEffort = (value: string): value is ReasoningEffort =>
  reasoningEfforts.some((effort) => effort === value);

export const serviceTiers = [
  "none",
  "auto",
  "default",
  "flex",
  "fast",
  "priority",
  "ultrafast",
] as const satisfies readonly ServiceTier[];
export const isServiceTier = (value: string): value is ServiceTier =>
  serviceTiers.some((tier) => tier === value);

export function optionalTokenLimit(
  value: string | undefined,
  name: string,
  minimum: number = cliDefaults.minContextOrInputTokens,
): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum)
    throw new Error(
      `${name} must be an integer of at least ${minimum} tokens.`,
    );
  return number;
}

export function printHelp(print: (line: string) => void = console.log): void {
  print(`Usage: axiom [options]
       npm run axiom -- [options]

Options:
  -p, --prompt <text>       Run a single prompt non-interactively and exit
  --instructions <text>    Set custom model instructions for this TUI launch
  --skill <id>              Select a built-in skill for a one-shot prompt
  --text <text>             Add text to a one-shot message (repeatable, ordered)
  --image <path>            Add an image to a one-shot message (repeatable, ordered)
  --connect <dir>           Connect a directory (repeatable; default: current directory)
  --allow-origin <url>      Grant a web_fetch origin when AXIOM_NETWORK_ALLOWLISTS=1 (repeatable)
  --web-search <mode>       Web search mode: server | off (default: ${cliDefaults.webSearch})
  --browser <mode>          Browser mode: camoucat | off (default: on in bundled Docker, off natively)
  --browser-origin <url>    Grant a browser origin when AXIOM_NETWORK_ALLOWLISTS=1 (repeatable)
  --browser-allow-scripts   Enable the browser with Playwright code execution (defaults on in read-write browser sessions)
  --no-browser-allow-scripts  Disable Playwright code execution for this session
  --browser-ignore-https-errors  Accept untrusted HTTPS certificates with network allowlists off
  --permission <mode>           Permission: ${permissionModes.join(" | ")} (default: read-write)
                            bypass-permissions runs writable Bash directly without sandboxing or command approval
                            Commands use the local or SSH user's access, or the current VM/container's permissions
                            All child tasks inherit bypass. Valid directory, Docker Git and schedule requests are auto-approved
                            web_fetch and browser origin allowlists are disabled for this permission
  --virtualized             Run Bash with the enclosing VM or container's permissions
  --docker                  Use Docker on the selected host and mount /connect paths live
  --ssh <alias>             Run on a Linux devbox using the selected permission or --docker
  --no-docker-sudo          Disable passwordless sudo (enabled by default in read-write Docker sessions)
  --allow-port-forward      Enable session-owned TCP and UDP forwards in Docker
  --port-forward-lan-address <ipv4>  Authorize an exact host address for optional LAN access
  --broadcast               Enable live sharing and the inbox in the primary workspace
  --bridge                  Connect this session to the local axiom-bridge LAN gateway
  --extension <id>          Select enabled extensions (repeatable; default: semble, plus browser in bundled Docker)
  --model <id>              Model ID (env: AXIOM_MODEL)
  --image-model <id>        Image model for the image-generation extension (default: gpt-image-2)
  --no-images               Disable image input and visual tools for this model
  --base-url <url>          Responses API base URL (env: AXIOM_BASE_URL)
  --api-key <key>           API key (env: AXIOM_API_KEY / OPENAI_API_KEY)
  --model-transport <http|websocket>  Model generation transport (default: ${defaultModelTransport})
  --effort <level>          Reasoning effort: none|low|medium|high|xhigh|max (default: ${providerDefaults.reasoningEffort})
  --service-tier <tier>     Service tier: none|auto|default|flex|fast|priority|ultrafast
  --context-window <tokens> Override the gateway-reported model context window
  --max-input-tokens <n>    Model input cap, if distinct (env: AXIOM_MAX_INPUT_TOKENS)
  --max-output-tokens <n>   Model output cap for context planning (env: AXIOM_MAX_OUTPUT_TOKENS)
  --no-server-compaction    Use client summarization for context management
  --resume [id|path]        Resume a saved session; omit value to choose from history
  --sessions-dir <dir>      Session storage (default: ~/${sessionDefaults.dirName})
  -w, --worktree [base]     Start directly in a managed Git worktree (optional base ref)
  --worktree-dir <dir>      Default worktree directory for this session (env: AXIOM_WORKTREE_DIR)
  --agent-slots <n>         Max running subagents per session (default: ${agentDefaults.subagentSlots})
  --no-graph-notify         Do not start a follow-up run when a task graph finishes
  -h, --help                Show this help message

Interactive commands:
  /connect [dir]            List connected directories or add one to this session
  /forward [tcp|udp <container-port> [host-port] [lan]]  List or create a Docker forward
  /forward lan <id> <on|off> Toggle LAN access without closing the Mac-local listener
  /unforward <id>           Close a Docker port forward
  /status                   Show session settings, usage, and model performance
  /broadcast [status]       Show your live status and available peer conversations
  /broadcast set <ids|*> <text>     Share a status with comma-separated IDs or the workspace
  /broadcast notify <ids|*> <text>  Send a live notification to those conversations
  /broadcast notify --persist [--id <id>] <ids|*> <text>  Send to their durable inboxes
  /broadcast clear          Remove your published status
  /inbox [page]             List pending messages in this conversation
  /inbox ack <delivery-id>  Acknowledge one inbox message
  /schedule                 Show usage for scheduling prompts in this session
  /schedule add <trigger> -- <prompt>       Create a schedule
  /schedule edit <id> <trigger> -- <prompt>  Replace a schedule's trigger and prompt
  /schedule list                            List this session's schedules
  /schedule <show|pause|resume|remove> <id>  Inspect or manage a schedule
  /sketch                   Enter Sketch mode to turn an idea into an actionable plan
  /sketch off               Exit Sketch mode
  /sketch graph, F4         Browse the decision graph and its sources
  /tasks, /plan             Show the execution checklist, task graphs and active tool calls
  /graphs                   Browse task dependencies and child conversations
  /graph get-concurrency    Show the current subagent concurrency limit
  /graph set-concurrency <n>  Set the subagent concurrency limit for this running CLI
  F2                        Open tool history, then select a call and press Enter for details
  F3                        Open or close the task graph view (press c there to set concurrency)
  /graphs resume <id>       Continue a paused graph from a restored session
  /models [full-model-id]   Choose a model from the active gateway or switch by full ID
  /effort [level]           Choose reasoning effort or set it by name
  /permission [mode]        Show or change the session permission; lowering it stops work above the new level
  /fast [on|off|ultra|status]  Toggle Fast mode, select a tier, or check it
  /extension [list|on|off]  List or toggle extensions between runs
  /instructions [set <text>|clear]  Check or change custom model instructions
  /skills                   List built-in skills
  /skills show <id>         Show a built-in skill and its resources
  /skills use <id> <task>   Start a task with the selected skill
  /sessions                 List recent sessions
  /rename <title>            Rename the current session
  /retry                    Retry the interrupted model turn
  /worktree [ref]           Enter an isolated detached worktree anchored on main HEAD (or ref)
  /worktree status          Show workspace, coordination radar, subscriptions, and peers
  /worktree changes, F5     Review workspace changes against base
  /worktree sync            Align worktree deterministically with latest committed main HEAD
  /worktree ready [summary] Package an immutable commit and notify the main session (--direct for single-session fallback)
  /worktree sub <target>    Subscribe (or opt in later) to main or a session ID
  /worktree unsub <target>  Unsubscribe and mute future notices from that target
  /worktree inbox           List pending cross-session deliveries and notices
  /worktree accept [id]     Main session: atomically Fast-Forward integrate a ready worktree commit into main
  /worktree notify <id|*> <text>  Send a brief cross-session notice
  /worktree branch <name>   Promote the worktree commit to a named Git branch
  /worktree undo            Main session: safely undo the most recent main integration
  /worktree dir [path|reset]  Show, set, or reset this session's worktree directory
  /worktree discard         Discard the active worktree checkout without integrating
  /bridge [local|<ipv4>|status|off]  Hot-start Bridge WebUI and print a QR code for instant mobile takeover
  /rewind                   Open conversation history and choose where to rewind
  /rewind <number|last>     Directly rewind before a user message
  ↑/↓                       Browse message history from the edge of the draft
  Ctrl+R                    Search backward through message history
  Ctrl+V                    Paste a clipboard image into the message as [Image N]
  macOS paste               Insert one image file path or file:// URL as [Image N]
  Ctrl+C                    Clear the message draft. Press again to save and exit the TUI
  /                         Show commands above the input; arrows to choose, Tab to complete
  Esc                       Close the open prompt, panel or menu; otherwise stop the run and task graphs
  Cmd+X then Cmd+S          Send queued messages now (terminals that forward Cmd keys)
  Host approval             y allows one exact host command; n/Enter/Esc denies; Ctrl+C denies and stops the run
  Schedule approval         y approves the displayed schedule; n/Enter/Esc denies; ↑/↓ scrolls the prompt
  /new                      Start a fresh session
  /help                     Show interactive commands
  /exit, /quit              Save the session and exit the CLI`);
}
