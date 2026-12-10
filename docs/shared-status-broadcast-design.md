# Shared broadcast across conversations

**Status** · Implemented for native CLI sessions (`session_status` and `worktree_coord` topics); Docker cross-conversation publication remains optional future work.

Axiom host processes exchange lightweight notifications directly over local Unix sockets—no background daemon or broker server required. Online-only messages travel over the socket; durable messages commit a single immutable JSON file with per-recipient acknowledgement markers. Live state always stays with the host process that owns it. [Broadcast service](../packages/harness/src/broadcast/shared_broadcast.ts) · [Inbox storage](../packages/harness/src/broadcast/shared_inbox.ts) · [Worktree coordination](../packages/harness/src/broadcast/worktree_coord.ts)

## Topics

| Topic | Activation | Purpose |
| --- | --- | --- |
| `session_status` | Opt-in via `--broadcast` | Manual cross-session status sharing and persistent inbox notifications (`/broadcast`, `/inbox`) within the canonical primary workspace group. |
| `worktree_coord` | Automatic for Worktree Flow & `main` sessions in the same Git repo | Lightweight worktree coordination (`ready_for_main`, `integrated`, `main_advanced`, `note`, read-only path overlap, and 35s opt-in subscription prompts). See [Worktree Flow](./flow.md#worktree-flow). |

## Native CLI usage

Start native CLI sessions with `npm run axiom -- --broadcast --connect /path/to/workspace`. Sessions join the group derived from the canonical path of their primary workspace (the first connected directory). Set `AXIOM_BROADCAST_DIR` to override the default private directory (`~/.axiom/broadcast/`). [CLI adapter](../packages/tui/src/app/broadcast_commands.ts)

| Command | Behavior |
| --- | --- |
| `/broadcast status` | Show conversation and owner IDs, published status, and visible peer snapshots. |
| `/broadcast set <ids\|*> <text>` | Update live `session_status` text and audience (comma-separated conversation IDs or `*` for the workspace group). |
| `/broadcast notify <ids\|*> <text>` | Send a live notification and report delivered, offline, and unavailable recipients. |
| `/broadcast notify --persist [--id <id>] <ids\|*> <text>` | Commit a durable inbox message for selected conversations (including offline ones). Reusing `--id` with the same normalized payload is idempotent. |
| `/broadcast clear` | Clear live status and prompt earlier viewers to refresh. |
| `/inbox [page]` | List pending durable messages for this conversation (20 per page, newest first). |
| `/inbox ack <delivery_id>` | Acknowledge one delivery independently of other recipients. |

Notifications display when the receiving CLI is idle. `/new` opens a fresh inbox and clears live status; `--resume` keeps the conversation ID, assigns a fresh owner ID, and reports pending inbox entries. Status text and messages accept one line up to 1,024 UTF-8 bytes (`worktree_coord` payloads are capped at 16 KiB). [Broadcast settings](../packages/settings/src/broadcast.ts)

## Ownership and audience

| Identity | Lifetime and role |
| --- | --- |
| Conversation ID | Saved `SessionHeader.id`; persists across `--resume`, replaced by `/new`. Addresses notifications and durable inbox deliveries. |
| Owner ID | Per-activation ID issued by the host; changes on `--resume` and `/new` so stale socket replies are rejected. |
| Group ID | Derived from the canonical primary workspace path (or repository root for `worktree_coord`); constrains peer discovery and audience checks. |

The host keeps canonical transcript paths, conversation IDs, and group membership in private records outside Docker workspace and session mounts.

## Direct host transport and durable inbox

```mermaid
flowchart LR
    A[Host process A] -->|Unix socket notify / get_status| B[Host process B]
    A -->|Atomic JSON envelope| M[messages/ durable file]
    M -->|Read on hint or --resume| B
    B -->|Atomic ack marker| R[acks/ per-recipient file]
```

- **Discovery and RPC:** Each active host binds a private Unix socket (falling back to a short private runtime path when needed) and writes one discovery record containing group, conversation ID, owner ID, and socket path. Protocol v1 frames (`notify` and `get_status`) use bounded connection timeouts so a stalled peer never blocks the CLI; closed sockets are ignored and cleaned up on normal exit.
- **Audience filtering:** Publishers store latest records, audience, and per-topic revision in memory. Every `get_status` reply is filtered for the requesting conversation ID, and audience narrowing sends a refresh hint to former viewers.
- **Atomic durable delivery & 7-day retention:** Persistent sends stage and `fsync` a single immutable file under `messages/` keyed by `(group_id, sender_conversation_id, message_id)` containing the validated payload, resolved recipient list, and per-recipient delivery IDs. Acknowledgements create independent markers under `acks/` keyed by delivery ID, so recipients acknowledge concurrently without mutating the message file. Durable messages and their acknowledgements expire after **7 days** (`broadcastDefaults.inboxRetentionMs`) and are lazily pruned on startup and inbox reads.
- **Live vs. durable separation:** Durable inbox files stay separate from conversation JSONL logs and live status views; live state always comes from querying the current owner.

## Future scope

Keep extensions incremental and opt-in:

- **Docker peer forwarding:** Route authorized `session_status` / `port_forward` views over the existing Docker attach channel while keeping discovery sockets host-only. [Docker port forwarding](./docker-port-forwarding-design.md)
- **Model-visible status snapshots:** Only inject bounded live peer snapshots into model context when a topic explicitly needs model awareness (as `worktree_coord` already does via role-scoped tools).

## Verification

Covered by [shared_broadcast.test.ts](../packages/tui/test/shared_broadcast.test.ts) and [worktree_coord.test.ts](../packages/harness/test/worktree_coord.test.ts).
