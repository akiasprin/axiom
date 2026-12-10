# Axiom Documentation

Architecture guides, subsystem contracts, and lightweight future proposals for Axiom.

## Architecture and documentation map

```mermaid
flowchart TB
    subgraph Surfaces["User Surfaces"]
        TUI["@axiom/tui — CLI · TUI · SSH · Docker Launcher"]
        Bridge["@axiom/bridge + WebUI — HTTP/SSE Gateway · React SPA"]
    end

    subgraph Runtime["Agent Runtime"]
        Harness["@axiom/harness — Agent.run · Sessions · Tools · Flow · Task DAG · Broadcast · Extensions · Skills"]
        Core["@axiom/core — Responses Client · ToolRegistry · Content & Permission Contracts"]
        Settings["@axiom/settings — Limits · Defaults · Path & Protocol Rules"]
    end

    subgraph Plugins["Optional Plugins"]
        Browser["plugins/browser-camoucat — Camoucat Driver · Network Broker · Sandbox"]
    end

    TUI --> Harness
    Bridge <-->|"Local Unix Socket IPC (v4)"| TUI
    Harness --> Core
    Harness --> Settings
    Core --> Settings
    TUI --> Settings
    Bridge --> Settings
    Harness -.->|"Optional ExtensionHost"| Browser
```

### Quick reading order

1. New to Axiom? Start with the categorized user guides in [docs/guidance/](./guidance/README.md).
2. Dive into [Agent harness architecture](./agent-harness.md) and [Agent loop](./agent-loop.md) to understand the package layout, turn lifecycle, recovery, and permission boundaries.
3. Check [Runtime limits](./runtime-limits.md) whenever tuning budgets, payload caps, or timeouts.
4. Jump to the subsystem table below for tools, workflows, Bridge/Docker, extensions, or future proposals.

## Documentation index

### 0. User guides (`docs/guidance/`)

| Guide | Category | Scope |
| --- | --- | --- |
| [User guides index](./guidance/README.md) | Overview | Categorized navigation hub for all Axiom getting-started guides. |
| [Getting started & core sessions](./guidance/getting-started.md) | Core | Installation, permissions, `--connect`, models/effort, `--resume`/`/rewind`/`/retry`, TUI shortcuts, and command sandboxing. |
| [Sketch mode guide](./guidance/sketch-mode-guide.md) | Planning | `/sketch`, `F4` decision graph navigation, `decision-graph.md` export, and WebUI sync. |
| [Plans & parallel task graphs](./guidance/plans-and-task-graphs.md) | Orchestration | `/tasks` checklists, parallel child-agent DAGs, concurrency limits, and `F2`/`F3` inspection. |
| [Worktree guide](./guidance/worktree-guide.md) | Git Workflow | Detached `/worktree` isolation, `F5` diffs, deterministic sync, atomic `main` integration, and 35s subscription approvals. |
| [Broadcast & scheduled tasks](./guidance/broadcast-and-schedules.md) | Automation | Cross-session `--broadcast` / `/inbox` messaging and session-owned `/schedule` triggers. |
| [Execution environments](./guidance/environments-guide.md) | Runtime | Native sandboxes, `--docker` live mounts & `/forward` port forwarding, and `--ssh` remote Linux devboxes. |
| [Bridge & WebUI guide](./guidance/bridge-webui-guide.md) | Multi-device | Local/LAN `axiom:bridge`, pairing, `--bridge` sync, WebUI Inspector, and safe file previews. |
| [Extensions, Skills, media & browser](./guidance/extensions-skills-media.md) | Tooling | `/extension`, Semble search, image input/generation, built-in `/skills`, and Camoucat browser automation. |

### 1. Core runtime and loop

| Document | Status | Scope |
| --- | --- | --- |
| [Agent harness architecture](./agent-harness.md) | Implemented | Package responsibilities, file editing, sandboxes, permission changes, SSH devboxes, and Docker directory mounts. |
| [Agent loop](./agent-loop.md) | Implemented | Turn sequence, context compaction, retries and interrupted streams, recovery, and `MessageMailbox` input handling. |
| [Runtime limits](./runtime-limits.md) | Reference | Code defaults in `@axiom/settings` across provider, context, tools, task graphs, Docker, TUI, and Bridge. |

### 2. Tools, workspace state, and media

| Document | Status | Scope |
| --- | --- | --- |
| [File state tracker](./file-state-tracker-design.md) | Implemented | Session-scoped `InMemoryFileStateTracker` replacing `edit.expected_hash`, full-read `write` guards, command sync, and compaction revalidation. |
| [Exec command supervision and events](./exec-command-supervision-design.md) | Implemented | Shared `exec_command` supervisor (`foreground`, `auto`, `managed`), `exec_status`/`exec_wait`/`exec_cancel`, and opt-in `AXIOM_EXEC_PROGRESS_FILE` watchdogs. |
| [Asking the user to choose](./user-input-design.md) | Implemented | `request_user_input` structured single-choice and custom-answer flow with turn barrier and resume recovery. |
| [Image support and future media work](./media-capabilities.md) | Implemented / Proposed | Multimodal input/tool image contracts, `image-generation` extension (`generate_image`), and lightweight future media notes. |

### 3. Planning, flows, and multi-session coordination

| Document | Status | Scope |
| --- | --- | --- |
| [Session plans and task graphs](./task-progress-plan.md) | Implemented | `update_plan`/`get_plan` session checklists and parallel child-agent DAG execution (`submit_graph`, `wait_graph`, checks, blockers). |
| [Flow and Worktree Flow](./flow.md) | Implemented | Versioned Flow state machines and detached, commit-anchored Git worktrees with cross-session `main` integration. |
| [Sketch mode](./sketch-mode.md) | Implemented | Guided `/sketch` decision graphs, incremental review, Mermaid export (`decision-graph.md`), and TUI/WebUI navigation. |
| [Scheduled tasks](./scheduled-tasks.md) | Implemented | Session-owned recurring and one-time prompt schedules (`/schedule`, `propose_schedule`) in native and Docker sessions. |
| [Shared broadcast across conversations](./shared-status-broadcast-design.md) | Implemented / Partial | Daemonless Unix-socket `SharedBroadcast` and durable `SharedInbox` powering `--broadcast` (`session_status`) and Worktree Flow (`worktree_coord`). |

### 4. Bridge, WebUI, and container runtime

| Document | Status | Scope |
| --- | --- | --- |
| [Axiom Bridge and WebUI](./mobile-sync-chat-design.md) | Implemented | Local/LAN HTTP & SSE gateway, device pairing, IPC v4, and React + Vite + Zustand WebUI with floating Inspector. |
| [Reliable file links in Bridge](./reliable-file-links.md) | Implemented | Provenance-pinned file/image links (`replyWorkspace`), rendered Markdown previews, and host-side read-only verification for offline Docker history. |
| [Agent-controlled Docker port forwarding](./docker-port-forwarding-design.md) | Implemented | Host-owned TCP/UDP relays (`forward_port`, `/forward`), loopback and optional LAN listeners, and scope cleanup across `/new`. |

### 5. Extensions, skills, and browser automation

| Document | Status | Scope |
| --- | --- | --- |
| [Harness extensions](./extensions.md) | Implemented | `ExtensionHost` lifecycle and built-in integrations (`semble`, `image-generation`, and optional `browser`). |
| [Agent Skills](./skills-design.md) | Implemented / Proposed | Built-in `SKILL.md` workflows (`browser-camoucat`, `codebase-format`, `frontend-design`, `release-notes`) and a minimal Phase 2 local external-skill proposal. |
| [Browser automation with Camoucat](./browser-camoucat.md) | Implemented | Docker and native Linux setup, browser tools, presets, checks, Playwright `browser_run_code`, and network allowlist mode. |
| [Browser agent architecture and status](./browser-agent-plan.md) | Implemented | Actual browser directory layout, design trade-offs, and local/gateway verification status. |
| [Browser agent contract](./browser-agent-spec.md) | Implemented / Proposed | Core session invariants, model-visible tool contract, error codes, and deferred optional extensions. |
| [Camoucat configuration reference](./camoucat-configuration.md) | Reference | Ranked reference of Camoucat launch options, raw `config` properties, and Axiom's pinned driver defaults. |
| [Cloudflare clearance pipeline](./cloudflare-clearance.md) | Reference | Standalone `scripts/cloudflare_clearance.py` flow for Turnstile-guarded pages. |

### 6. Lightweight future proposals

| Document | Status | Scope |
| --- | --- | --- |
| [Turn-level atomic rewind](./atomic-rewind-design.md) | Proposed | Opt-in Git tree-snapshot rollback paired with `/rewind` without mutating user Git history or adding heavy conflict UIs. |
| [Network access and local approval design](./network-approval-design.md) | Implemented / Proposed | Current sandbox/allowlist permissions plus opt-in loopback command proxy and local web-read reviewer proposals. |

## Design principles

Future changes and design docs should preserve Axiom's lightweight core:

- **Single loop, zero default daemons:** Keep orchestration inside `Agent.run()` and local host processes; avoid background services unless strictly opt-in.
- **Minimal, role-scoped tool surface:** Prefer a small number of composable tools over overlapping wrappers or bloated prompt instructions.
- **Ephemeral runtime state first:** Keep transient state (like `FileStateTracker`, mailbox queues, and live peer status) in memory and keep JSONL journals append-only and portable.
- **Fail-closed host boundaries:** Permissions, network grants, path scopes, and Git protections live in host code and validate every request independently of model text.
- **Incremental opt-in scope:** Land the smallest slice that solves a real workflow; defer complex UIs, multi-phase migration layers, and speculative abstractions until proven necessary.

## Roadmap

Lightweight, opt-in follow-ups under consideration (in rough priority order):

1. **Restricted command proxy (`--allow-exec-host`)** — narrow loopback `CONNECT` proxy for sandboxed package installs without blanket host escalation. [Network design](./network-approval-design.md#proposed-restricted-command-proxy)
2. **Turn-level atomic rewind** — opt-in Git tree-snapshot restore for `/rewind` reusing Worktree Flow's temporary-index primitives. [Atomic rewind](./atomic-rewind-design.md)
3. **Local external skills (Phase 2)** — opt-in discovery from `~/.axiom/skills/` and `.agents/skills/` with session-scoped SHA-256 revision approval. [Agent Skills](./skills-design.md#proposed-phase-2-local-external-skills-lightweight)
4. **Docker peer broadcast & port visibility** — forward authorized `session_status` / `port_forward` views across the existing Docker attach channel when needed. [Shared broadcast](./shared-status-broadcast-design.md#future-scope) · [Docker port forwarding](./docker-port-forwarding-design.md)
5. **Small runtime polish** — aggregate run budgets (tokens/tool calls/wall time), unified native TUI picker input, and cropped browser/image observation coordinates as concrete needs arise. [Agent loop](./agent-loop.md#limits-and-runtime-configuration) · [Media capabilities](./media-capabilities.md#proposed-media-work)
