# Axiom Bridge and WebUI

`axiom-bridge` is a lightweight local and LAN gateway. Mobile and desktop browsers connect over HTTP and SSE, while native CLI and Docker sessions attach over local Unix sockets. Each live session's CLI host remains the single owner of its Agent loop, message mailbox, pending interactions, and JSONL writer lock; Bridge serves saved history directly and forwards live mutations to the host. [Bridge hub](../packages/bridge/src/hub.ts) · [Session host](../packages/tui/src/app/bridge_host.ts)

## Starting and upgrading

```sh
# Local gateway (set --bind to a private host IPv4 address for LAN access).
npm run axiom:bridge -- --allow-dir ~/Projects/axiom

# Attach a native CLI session to the running gateway.
npm run axiom -- --bridge

# Build and start a Docker session attached to the gateway.
npm run docker:build
npm run axiom -- --docker --bridge
```

Bridge listens on `127.0.0.1:7420` by default. `--bind` allows loopback and private IPv4 addresses and rejects wildcard (`0.0.0.0`) and public addresses. `--allow-dir` is repeatable (defaulting to the gateway's working directory) and controls which workspaces can spawn new WebUI sessions or expose historical journals. Live CLI sessions started elsewhere can still register with `axiom --bridge`. Native history allows a project directory or its parent; Docker history requires authorizing the mounted project directory itself. Set `--bridge-dir` or `AXIOM_BRIDGE_DIR` to pick a shared private IPC directory (default `~/.axiom/bridge/`). [Bridge CLI](../packages/bridge/src/cli.ts) · [Protocol and validation](../packages/bridge/src/protocol.ts)

Current protocol versions: Bridge IPC **v4** and Docker terminal protocol **v12**. When upgrading, stop older session processes, rebuild the Docker image if used, and restart Bridge and sessions together. Resume prior sessions with `--resume <id|path>`. [IPC protocol](../packages/bridge/src/protocol_types.ts) · [Docker settings](../packages/settings/src/docker.ts) · [Docker launcher](../packages/tui/src/docker/docker_launcher.ts)

## Sessions and WebUI

The WebUI is a React + TypeScript + Zustand SPA built with Vite under `packages/bridge/web/src/` and served statically from `packages/bridge/web/dist/`. [App entry](../packages/bridge/web/src/App.tsx) · [Bridge store](../packages/bridge/web/src/store/bridgeStore.ts) · [Inspector drawer](../packages/bridge/web/src/components/subpage/BentoSubpage.tsx)

- **Shared permissions:** Run `/permission` (or `/permission read-only|read-write|bypass-permissions`) from either the WebUI or TUI. Changes synchronize across both clients. Writable Docker containers can switch among all three modes; containers launched with `read-only` keep read-only mounts until resumed with `--permission read-write`. Because `bypass-permissions` disables command sandboxing and approvals, expose Bridge only on trusted networks. [Permission model](./agent-harness.md#changing-the-permission)
- **Session creation and wake-on-message:** Creating a session from the WebUI chooses an authorized workspace and runtime (`local` or `docker`), launches a headless CLI host, and opens the session after handshake. Docker sessions register through the host-side proxy while keeping the launcher control pipe open. The active session ID stays in `?session=`. Historical sessions remain readable after exit and wake on demand when a message is sent; Bridge-launched headless hosts idle out after 30 minutes by default (`--idle-ms`). [Bridge hub](../packages/bridge/src/hub.ts) · [Docker bridge proxy](../packages/tui/src/docker/docker_bridge_proxy.ts)
- **Live transcript and mailbox sync:** Messages sent during an active run queue in the host's `MessageMailbox` and synchronize via `mailbox` events (supporting delivery and withdrawal). Streaming text, readable reasoning blocks, image attachments, collapsed tool cards, interactive approval/question cards (including Worktree subscription countdown prompts), and transient run-failure notices all sync over SSE. Pending approvals and questions are arbitrated by `call_id` on the host: the first decision wins and later contenders receive `409` with the resolved outcome. [Message mailbox](../packages/harness/src/agent/message_mailbox.ts) · [Session host](../packages/tui/src/app/bridge_host.ts) · [Interaction card](../packages/bridge/web/src/components/transcript/InteractionCard.tsx)
- **Inspector drawer (`⌘.`), search (`⌘⇧F`), command palette (`⌘K`), and PWA:** Toggle the floating right-hand Inspector for **Context & Sync** (usage, model, permission, runtime), **Tasks** (a list and detail pane on desktop, a bottom sheet on mobile), **Worktree Changes** (on-demand Git patches with lazy Prism highlighting during Work/Closeout), completed-tool visibility, background attention alerts, and paired **Devices**. Long transcripts enable adaptive virtualization (`@tanstack/react-virtual`), and a minimal Service Worker (`public/sw.js`) caches only content-hashed `/assets/*` bundles and static icons (never `/api/*`, SSE, or HTML). [Inspector](../packages/bridge/web/src/components/subpage/BentoSubpage.tsx) · [Task DAG card](../packages/bridge/web/src/components/subpage/TaskDagCard.tsx) · [Worktree changes card](../packages/bridge/web/src/components/subpage/WorktreeChangesCard.tsx) · [Service Worker](../packages/bridge/web/public/sw.js)

The Tasks tab lists tasks in submission order. Select a status count to move between matching tasks, use the arrow keys in the list, or follow a dependency in the detail pane. Each attempt records start and finish times in the session journal. While the scheduler is available, Bridge also sends the latest eight tool calls, model, completed turns and output token count. The parent agent handles child questions. The panel shows the question and parent messages, and only times questions observed after the host started.

## Local IPC

Bridge validates private ownership on `~/.axiom/bridge/`, reads `sessions/<ownerId>.json`, and connects to each host's Unix socket (under `sockets/`, falling back to a private `/tmp` path when the path would exceed socket limits). Docker sessions proxy IPC frames through the host launcher into the container. [IPC protocol](../packages/bridge/src/protocol.ts) · [Docker bridge proxy](../packages/tui/src/docker/docker_bridge_proxy.ts)

| Frame | Contract |
| --- | --- |
| `snapshot` | Returns transcript entries, mailbox queue, pending interactions, session settings, and current `seq`. |
| `subscribe` | Takes nonnegative integer `afterSeq`; replays events from the 500-event ring buffer or signals resync if expired. |
| `command` | Carries `sessionId`; the host checks it still matches the active conversation to avoid applying stale commands after `/new`. |
| `entry_file` / `entry_media` / `entry_ref` | Sends session ID, entry ID, reply body hash, and raw Markdown link target `src` (plus `ref` for links inside previewed Markdown). The host re-verifies provenance against `replyWorkspace`. |
| `event` / `reply` | Streams ordered state deltas and request-correlated RPC responses or errors. |

## HTTP API

In session routes, `:id` is the conversation ID. When creating a session, `workspace` defaults to the first authorized directory and `runtime` defaults to `local` (`local` or `docker`). [HTTP server](../packages/bridge/src/server.ts) · [Bridge hub](../packages/bridge/src/hub.ts)

| Method and path | Behavior |
| --- | --- |
| `POST /api/pair/exchange` | Exchanges the pairing `code` and optional `deviceName` for an `HttpOnly; SameSite=Strict` device cookie. |
| `GET /api/auth/me`, `GET /api/workspaces` | Checks device authentication and lists authorized workspaces. |
| `GET /api/devices`, `POST /api/pair/code`, `DELETE /api/devices/:deviceId` | Lists paired devices, reveals pairing metadata, or revokes a device (closing its active SSE streams). |
| `GET /api/sessions`, `GET /api/sessions/events`, `POST /api/sessions` | Lists active/historical sessions, streams catalog updates, or creates a new session (`201` with `snapshot`). |
| `GET /api/sessions/:id/snapshot` | Returns the current session snapshot. |
| `GET /api/sessions/:id/events` | Subscribes to SSE updates; resumes via `Last-Event-ID` or `?after=ownerId:seq`. |
| `POST /api/sessions/:id/messages` | Sends text and/or image attachment IDs. Requires nonblank `client_msg_id` for host-side deduplication (`400` if missing). |
| `DELETE /api/sessions/:id/mailbox/:msgId`, `POST /api/sessions/:id/mailbox/deliver` | Withdraws a queued message or injects queued messages immediately. |
| `POST /api/sessions/:id/commands`, `POST /api/sessions/:id/cancel` | Runs a Bridge-supported slash command or cancels the active run. |
| `POST /api/sessions/:id/interactions/:callId` | Submits an approval, user-input answer, or subscription decision. |
| `POST /api/sessions/:id/attachments`, `GET /api/sessions/:id/attachments/:attachmentId` | Uploads or downloads session image attachments. |
| `GET /api/sessions/:id/entries/:entryId/media` | Serves verified local images referenced by a completed assistant reply. |
| `GET /api/sessions/:id/entries/:entryId/file?src=…` | Serves files linked from a completed assistant reply (rendered Markdown preview or sandboxed HTML/SVG; add `download=1` for raw download). For offline Docker sessions, verifies mapped host paths read-only without starting a container. See [Reliable file links](./reliable-file-links.md). |
| `GET /api/sessions/:id/worktree/changes` | Returns the active worktree snapshot ID, changed files, and line counts. |
| `GET /api/sessions/:id/worktree/changes/:snapshot/:index` | Loads a single file's Git patch on demand (`409` if the snapshot expired). |

## Pairing and network boundary

Startup displays the pairing code (`123456`). Five consecutive failed attempts from the same client lock pairing for 2 minutes. Each paired device receives a random bearer token stored in an `HttpOnly; SameSite=Strict` cookie, while Bridge stores only SHA-256 token hashes in private `devices.json` (`0600`). Bridge enforces loopback/private-IPv4 bind restrictions and same-origin checks; restrict LAN access to trusted networks. [Pairing and auth](../packages/bridge/src/auth.ts) · [HTTP boundary](../packages/bridge/src/server.ts)

## Verification

`npm run test:bridge` runs both the Node Bridge suite (pairing, deduplication, approval arbitration, session history, rebinding, SSE replay, and Docker host-side file verification) and the Vitest WebUI suite (`npm run test:bridge-web`). `npm run test:bridge-e2e` builds `dist/` and runs real-browser Playwright end-to-end tests under strict CSP. For Docker deployments, rebuild the image with `npm run docker:build`. Pass `--allow-port-forward` and `--port-forward-lan-address` to `axiom:bridge` to enable Docker port forwarding on gateway-launched containers. [Bridge tests](../packages/bridge/test/bridge.test.ts) · [WebUI tests](../packages/bridge/web/src/__tests__/transcript.test.tsx) · [WebUI E2E](../packages/bridge/web/e2e/bridge.spec.ts) · [Docker port forwarding](./docker-port-forwarding-design.md)
