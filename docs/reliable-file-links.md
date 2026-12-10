# Reliable file links in Bridge

When the assistant writes `docs/report.md` inside worktree A and replies with ``[View report](./docs/report.md)``, clicking that link continues to read the current file at that path in worktree A—even after the session switches back to the main repository or opens worktree B. If the file was deleted, the original workspace can no longer be verified, or read permission no longer applies, Bridge refuses the request instead of falling back to another directory with the same filename.

## Supported link formats

| Location | Example Markdown target | Resolution rule |
| --- | --- | --- |
| Single workspace | `./docs/report.md` | Resolved relative to the workspace active when the reply was generated (including Sketch mode). |
| Multiple connected dirs | `/project-a/docs/report.md` | Must be an explicit absolute path within the original request's authorized scope that remains authorized. |
| Worktree | `./report.md` or absolute path inside the original checkout | Allowed only for the verified originating worktree, including retained checkouts after integration. |
| Session docs | `sandbox:/axiom-state/<session-id>.docs/report.md` | Use the full path returned by the write tool (example shows Docker guest path; native uses the host path). |
| Session scratch | `sandbox:/axiom-state/.scratch/<temp-dir>/report.md` | Must point to a file still present in this session's scratch directory; unavailable after cleanup. |
| Local images | ``![Chart](./plot.png)`` | Shares the same directory scope checks as file links, plus image format and byte-size validation. |

File links support `file:`, `sandbox:`, line suffixes (`:42`), fragments (`#section`), and `?download=1`. Special characters such as spaces should be URL-encoded.

In the WebUI, `.md` and `.markdown` links open in a rendered preview with a toggle to inspect raw source, scrolled to the link's `#fragment`. A file of unknown type that is not UTF-8 text downloads instead of showing as plain text. Relative links and images inside a previewed Markdown document resolve against that document's directory under the same safety rules without needing to be repeated in the chat reply; absolute paths, `file:`, and `sandbox:` inside a document render as plain text. Session-adjacent image directories allow only explicit paths owned by the same session. `attachment:` links continue to use the attachment endpoint.

## Files panel

The Inspector's **Files** tab lists every file the conversation's completed replies link to or show, plus generated images, most recently mentioned first. `GET /api/sessions/<id>/files` builds the list on the session host (live) or from the read-only journal (history), so it covers the whole conversation even when the WebUI has loaded only recent turns.

- Each declared link resolves exactly as a click on it would ([`probeLinkedFile`](../packages/bridge/src/entry_file.ts)), without reading the file. Links that reach the same file are one entry; the same relative path in two worktrees is two entries.
- Each entry reports `available`, `missing`, `too_large` or `unavailable` (the original workspace can no longer be verified), and opens through the latest reply that declares it, using the routes above. Nothing outside the replies' declared links is listed or readable; files that tools wrote without a link in a reply are not listed.
- The panel previews Markdown (relative links and images resolve as in the standalone preview), code and text with line numbers, and images. Other types open in a new tab. Each entry can scroll the conversation to its reply, loading earlier messages first.
- The list reloads when a reply completes, a run finishes, or the connection recovers while the tab is open, or on Refresh. [`collectSessionFiles`](../packages/bridge/src/session_files.ts) caches parsed reply text; the listing keeps the 500 most recent files.

## Provenance and authorization

- [Agent](../packages/harness/src/agent/agent.ts) records the active directory for each request in `turn_request.replyWorkspace`. Ordinary local directories and Docker mounts use canonical-path-derived aliases (never persisting volatile `dev`/`ino` numbers); worktrees record the source repository, `flowId`, and checkout path. Session journals do not copy target file contents.
- Live replies bind to their request ID. [Session history](../packages/bridge/src/session_history.ts) disambiguates multiple messages from the same request by request ID and output index. After `/rewind`, new replies do not reuse retracted IDs; reopen links from the restored history entry rather than stale live URLs.
- [Bridge media handling](../packages/bridge/src/hub_media.ts) requires a paired device, a completed (uninterrupted) reply, and a link target declared in that reply's Markdown. Live hosts re-verify the body hash and target; historical reads open only the journal without recreating scratch directories or mutating logs.
- [Entry file resolution](../packages/bridge/src/entry_file.ts) passes only the single verified directory to bounded scoped reads and rejects path traversal or symlinks escaping that root. [Reply workspace verification](../packages/harness/src/session/reply_workspace.ts) validates worktree checkouts using the session's Flow journal, authorized storage path, repository identity, and bidirectional Git pointers. Reads never switch branches, activate Flows, or create worktrees.

## Offline Docker history

Live Docker sessions serve files through the in-container host. When a Docker session is offline, verified workspace mounts, session-owned directories, and worktree files/images are all served over standard `GET` routes: Bridge maps `/workspace/<alias>` and `/axiom-state` back to their host paths and runs [host-side read-only verification](../packages/harness/src/session/reply_workspace.ts) (checking repository records, bidirectional Git pointers, and the recorded base commit) without starting a container or requiring the Docker daemon to be running.

Read-only verification never resumes the model, schedules, pending prompts, or Flow state. Requests fail closed if the original mount is no longer authorized, Git metadata falls outside the approved scope, or a worktree lives outside mappable session storage.

## Protocol and verification

File IPC sends the raw Markdown target `src`; relative references inside a previewed Markdown document use `entry_ref` with `ref`. Keep the Bridge gateway and session host on matching versions, and run `npm run docker:build` after upgrading Docker runtime code.

- `npm run test:bridge` covers [originating worktree vs. same-name files and the Files listing](../packages/bridge/test/entry_workspace.test.ts), [WebUI link clicks](../packages/bridge/web/src/__tests__/transcript.test.tsx), [the Files panel](../packages/bridge/web/src/__tests__/files_panel.test.tsx), and [host-side Docker read-only verification](../packages/bridge/test/docker_file_check.test.ts).
- `npm run test:harness` covers `replyWorkspace` persistence, replay, rewind, worktree retention/cleanup, and Git identity mismatch rejection.
- Tests verify file body contents rather than HTTP status alone, since matching filenames in the main repo and a worktree can both return `200`.
