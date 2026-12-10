# Axiom

English | [简体中文](./README.zh-CN.md)

Axiom is a sandboxed AI coding agent, harness, terminal UI, and LAN WebUI bridge built around the OpenAI Responses API (`/v1/responses`). It combines atomic, kernel-locked file editing, OS-level command sandboxing, parallel subagent task graphs, isolated Git worktree workflows, and multi-environment execution (Native, Docker, and remote SSH devboxes) in a single TypeScript monorepo.

## Highlights

- **Single Responses Loop & Context Management**: Streams via WebSocket (default) or HTTP SSE with automatic retries, multimodal image inputs (`Ctrl+V` / `--image`), server or client context compaction, append-only JSONL session journals, `--resume`, `/retry`, and `/rewind`.
- **Sandboxed Execution & Git Protection**: Enforces explicit `--connect` directory boundaries, atomic file edits with `BLAKE2s` revision checks and kernel locks (`lockf`/`flock`), OS command sandboxing (macOS Seatbelt / Linux Bubblewrap), and read-only Git config/hook protection with host-approved `request_git_change`.
- **Parallel Task Graphs (DAG)**: Delegates up to 16 tasks across configurable concurrent child slots (`--agent-slots`, 1–32) with cycle and write-scope conflict checks, per-task verification gates, and live inspection (`F3` / `/graphs`).
- **Structured Workflows**: Built-in **Worktree Flow** (`-w` / `/worktree`, `F5` diff review, guided Closeout) for isolated Git worktree development, plus **Sketch Mode** (`/sketch`, `F4`) to turn ideas into grounded, reviewable plans.
- **Native, Docker & SSH Devbox Execution**: Run locally, inside a Docker runtime with live `/connect` directory mounting and session-owned port forwarding (`--docker`), or against remote Linux devboxes (`--ssh <alias>`).
- **Axiom Bridge & WebUI**: Local and LAN HTTP/SSE gateway (`axiom:bridge`) with pairing-code authentication, desktop/mobile WebUI, and real-time sync with terminal sessions (`--bridge`).
- **Extensible Tooling**: Built-in extensions (`semble` semantic code search, `camoucat` browser automation, image generation), built-in skills (`/skills`), scheduled prompts (`/schedule`), and workspace peer broadcast/inbox (`--broadcast`).

## Requirements

- **Node.js 26+** (runs TypeScript directly via `--experimental-strip-types`)
- An **OpenAI Responses API**-compatible endpoint and API key (`AXIOM_API_KEY` or `OPENAI_API_KEY`)
- **Optional**:
  - **Docker** for `--docker` mode
  - **Bubblewrap (`bwrap`)** with user namespaces enabled for native Linux sandboxing
  - **Semble** (`uv tool install semble`) for native semantic code search (pre-installed in the Docker image)

## Quick Start

Install dependencies:

```sh
npm ci
```

Configure your model gateway and API key:

```sh
export AXIOM_API_KEY="your-api-key"
export AXIOM_BASE_URL="https://api.openai.com/v1"   # optional; defaults to OpenAI
export AXIOM_MODEL="gpt-5.4"                        # or your gateway's model ID
```

Start an interactive session in the current directory:

```sh
npm run axiom
```

Common launch patterns:

```sh
# Run a single non-interactive prompt
npm run axiom -- -p "Summarize the architecture of packages/harness"

# Start in read-only mode across specific directories
npm run axiom -- --permission read-only --connect /path/to/repo-a --connect /path/to/repo-b

# Run Bash directly in a trusted environment
npm run axiom -- --permission bypass-permissions

# Resume a saved session (interactive picker, or pass an explicit ID/path)
npm run axiom -- --resume

# Start directly in a managed Git worktree
npm run axiom -- -w
```

`read-write` remains the default. With `--permission bypass-permissions`, the main session and **all child tasks** run Bash without a command sandbox or approval. Commands use the local or SSH user's permissions, subject to any outer VM or container boundary. They can write outside `--connect` and task `writeScope`, even with an empty scope or `workspace_access=read_only`. File tools and command starting directories remain scoped. Resuming a session restores its saved permission. `/permission` (TUI or WebUI) or `--permission` on resume changes it; see [Changing the permission](docs/agent-harness.md#changing-the-permission).

**Use bypass only in trusted environments.** Valid directory connections, Docker Git configuration and hook changes, and schedule proposals are approved automatically wherever these tools are available. Git may later execute those hooks on the host. `web_fetch` and browser tools can follow cross-origin redirects and access any valid HTTP(S) origin even with `AXIOM_NETWORK_ALLOWLISTS=1`. User questions and workflow choices still require input.

## Execution Modes

### Docker Mode

Build the bundled runtime image (includes Node.js 26, ripgrep, Semble, Camoucat, and live-mount helpers):

```sh
npm run docker:build
npm run axiom -- --docker --connect /path/to/project
```

- API keys stay on the host; model requests flow over the authenticated Docker attach channel.
- Add more host directories mid-session with `/connect "/path/to/another project"`.
- Use `--permission read-only` or `--no-docker-sudo` to drop container capabilities and disable passwordless `sudo`.
- Pass `--allow-port-forward` to expose container TCP/UDP ports via `/forward`.

### Remote Linux Devbox (SSH)

Install Node.js 26 and the matching Axiom checkout (`npm ci`) on the devbox, put `axiom` on the non-interactive SSH `PATH`, and launch from your local machine:

```sh
# Remote Bubblewrap sandbox
npm run axiom -- --ssh devbox --connect /home/me/project

# Remote Docker runtime
npm run axiom -- --ssh devbox --docker --connect /home/me/project
```

The local CLI renders the TUI and sends model requests using local credentials, while agent tools, files, and session journals stay on the devbox.

### Axiom Bridge & WebUI

Start the local or LAN gateway to access sessions from a browser or mobile device:

```sh
npm run axiom:bridge -- --allow-dir /path/to/project
```

To sync an interactive terminal session with the running Bridge:

```sh
npm run axiom -- --bridge
```

Use `--bind <private-lan-ipv4>` and `--port <port>` (default `127.0.0.1:7420`; `0.0.0.0` is disallowed) when accessing from another device on your LAN.

## Interactive Commands & Shortcuts

Run `npm run axiom -- --help` for the full CLI reference. Inside the TUI:

| Command / Key | Description |
| --- | --- |
| `/connect [dir]` | List connected directories or grant access to a new directory |
| `/worktree`, `F5` | Open worktree picker, check status, review diffs (`F5`), or run Closeout (`/worktree exit`) |
| `/sketch`, `F4` | Enter/exit Sketch mode or browse the decision graph (`F4`) |
| `/tasks`, `/graphs`, `F3` | Inspect execution checklist, task graph DAG, and child transcripts (`F3`) |
| `F2` | Open tool call history and inspect individual calls |
| `/models`, `/effort`, `/fast` | Switch model, reasoning effort (`none`–`max`, default `xhigh`), or service tier |
| `/permission [mode]` | Show or change the session permission (`read-only`, `read-write`, `bypass-permissions`) |
| `/extension`, `/skills` | Toggle extensions (`semble`, `browser`, `image-generation`) or invoke built-in skills |
| `/schedule` | Create, list, pause, resume, or remove timed prompts in the current session |
| `/broadcast`, `/inbox` | Share live status or send durable notifications to peer workspace sessions |
| `/sessions`, `/rewind`, `/retry` | Browse sessions, rewind before a prior user turn, or retry an interrupted turn |
| `/status`, `/new`, `/exit` | Show session usage/latency, start a fresh session, or save and exit |
| `Ctrl+V` / `Ctrl+R` / `Ctrl+C` | Paste clipboard image / search input history / clear draft (press twice to exit) |

## Configuration

| Environment Variable | CLI Flag | Description |
| --- | --- | --- |
| `AXIOM_API_KEY` / `OPENAI_API_KEY` | `--api-key` | API key for the Responses endpoint |
| `AXIOM_BASE_URL` | `--base-url` | Responses API base URL (default: `https://api.openai.com/v1`) |
| `AXIOM_MODEL` | `--model` | Active model ID |
| `AXIOM_MAX_INPUT_TOKENS` | `--max-input-tokens` | Optional model input token cap override |
| `AXIOM_MAX_OUTPUT_TOKENS` | `--max-output-tokens` | Optional model output token cap for context planning |
| `AXIOM_WORKTREE_DIR` | `--worktree-dir` | Default directory for managed Git worktrees |
| `AXIOM_VIRTUALIZED=1` | `--virtualized` | Run Bash directly inside a VM/container you control |
| `AXIOM_NETWORK_ALLOWLISTS=1` | `--allow-origin`, `--browser-origin` | Require explicit URL/origin grants for `web_fetch` and browser |
| `AXIOM_TEMP_PARENT_DIR` | — | Parent directory for session scratch space and file locks (default: `/tmp`) |
| `AXIOM_DEBUG_LOG` | — | File path to append streamed request timing and retry logs |

## Architecture

Axiom is organized as an npm workspace monorepo under `packages/`:

| Package | Responsibility |
| --- | --- |
| `@axiom/core` | Stateless Responses client (WebSocket & SSE), provider retries, content types, JSON Schema argument validation, and `ToolRegistry`. |
| `@axiom/harness` | `Agent.run()` loop, context projection & compaction, JSONL session storage & recovery, DAG task scheduler, built-in tools, Flow engine, extension host, skills, schedules, and shared broadcast/inbox. |
| `@axiom/tui` | `axiom` CLI executable, terminal editor & status rendering, approval prompts, Docker launcher & attach transport, and SSH worker/client. |
| `@axiom/bridge` | `axiom-bridge` HTTP/SSE gateway, device pairing, desktop/mobile WebUI, and Unix socket routing to native and Docker sessions. |
| `@axiom/settings` | Centralized runtime defaults, limits, validation rules, and directory resolution across subsystems. |

Optional plugins live under `plugins/` (such as `plugins/browser-camoucat`), and Docker C helpers (`live_mount.c`, `read_only_exec.c`) live under `docker/`.

## Development & Testing

```sh
# Full verification suite (formatting, typecheck, unit tests, and tool smoke tests)
npm test

# Individual checks
npm run format:check
npm run format
npm run typecheck
npm run test:core
npm run test:harness
npm run test:tui
npm run test:bridge
```

Targeted environment & live tests:

```sh
npm run smoke:sandbox      # macOS Seatbelt sandbox check
npm run test:web-local     # Local HTTP & Responses web_fetch fixtures
npm run test:browser-local # Local Camoucat browser integration
npm run test:docker-live   # Live Docker mount, Git protection, and port-forward tests
```

## Documentation

Detailed design and architecture documentation lives in [`docs/README.md`](./docs/README.md):

- [Agent Harness Architecture](./docs/agent-harness.md)
- [Agent Loop](./docs/agent-loop.md)
- [Runtime Limits](./docs/runtime-limits.md)
- [Session Plans & Task Graphs](./docs/task-progress-plan.md)
- [Flow & Worktree Flow](./docs/flow.md)
- [Sketch Mode](./docs/sketch-mode.md)
- [Axiom Bridge & WebUI](./docs/mobile-sync-chat-design.md)
- [Harness Extensions](./docs/extensions.md) & [Built-in Skills](./docs/skills-design.md)
- [Camoucat Browser Skill](./docs/browser-camoucat.md) & [Docker Port Forwarding](./docs/docker-port-forwarding-design.md)
