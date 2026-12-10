# Network access and local approval design

**Status** · Current permissions implemented; restricted command proxy and local web reviewer are lightweight opt-in proposals.

Axiom supports offline sandboxed commands, one-time approval for direct host commands, and opt-in URL and origin grants for `web_fetch`. The first proposed milestone is a locked dependency install inside the macOS sandbox without per-command approval. [Command tool](../packages/harness/src/tools/command/exec_command.ts) · [URL permission](../packages/harness/src/tools/web/web_access.ts) · [Web fetch](../packages/harness/src/tools/web/web_fetch.ts)

## Current permissions

`--permission bypass-permissions` applies to the main session and every child task. Bash runs directly within the selected host, VM or container. Tool permissions are automatically approved. `web_fetch` and browser sessions ignore origin allowlists, including for redirects, without changing `AXIOM_NETWORK_ALLOWLISTS` for other sessions. URL validation and explicit browser script settings still apply.

The following table describes ordinary sandboxed sessions.

| Operation | Current decision |
| --- | --- |
| Local builds and tests | Use `exec_command` with the offline Seatbelt profile on macOS or Bubblewrap on supported Linux hosts when the platform probe passes. |
| Command that needs host network or filesystem access | `require_escalated` requests one interactive approval for the exact command. Approved Bash inherits host access within any outer sandbox. `AXIOM_API_KEY` and `OPENAI_API_KEY` are removed from its environment. |
| Web retrieval | `web_fetch` sends credential-free HTTP(S) GETs. With `AXIOM_NETWORK_ALLOWLISTS=1`, it requires an exact URL from user-authored input or an origin passed via `--allow-origin`. Cross-origin redirects also need a grant in this mode. |
| Additional workspace | The TUI can authorize a new directory for the session. |

Startup flags are evaluated per process, including when resuming a conversation. Proposed tool parameters request the use of a grant. Grants come from user configuration or interactive approval. Page text, repository files, and model output are inputs to the task. [CLI](../packages/tui/src/app/main.ts) · [Directory connection](../packages/harness/src/tools/control/connect_directory.ts)

## Proposed restricted command proxy

A repeatable `--allow-exec-host <host:port>` would authorize destinations at startup. A command would request proxy mode and name a subset of the authorized targets. `registry.npmjs.org:443` is the destination for the current lockfile's package downloads. The example is intended for a disposable workspace with an empty cache, since `npm ci` reinstalls `node_modules`. Install scripts and audit requests are disabled during the download experiment. [Lockfile](../package-lock.json) · [npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci/)

```json
{
  "command": "npm ci --ignore-scripts --no-audit",
  "sandbox_permissions": "use_proxy",
  "network_targets": ["registry.npmjs.org:443"]
}
```

1. Run a loopback-only session proxy on demand. Bind short-lived credentials to the command's call ID, target set, and deadline. Use `runCapturedCommand` for its existing timeout, cancellation, environment, and output handling. Revoke credentials and close tunnels when the command exits or is cancelled. [Command runner](../packages/harness/src/tools/command/command_runner.ts)
2. Restrict Seatbelt egress to the chosen proxy port for the command and its descendants. Supply `HTTPS_PROXY` while retaining normal destination TLS validation. A client that ignores proxy configuration must still be blocked from direct egress. Fail an explicit proxy request before launching the command if the proxy is unavailable. Verify port isolation and npm's proxy authentication on the target macOS version first. [Seatbelt reference](https://github.com/openai/codex/blob/main/codex-rs/sandboxing/src/seatbelt.rs) · [npm proxy configuration](https://docs.npmjs.com/cli/v11/using-npm/config/#https-proxy)
3. Accept authenticated `CONNECT` for exact authorized DNS names on port 443. For each tunnel, resolve the name, reject nonpublic destinations, and connect to an address that was checked. Bound tunnel count and lifetime and distinguish denied destinations from expired credentials.

`CONNECT` grants a connection to a destination. The proxy sees the outer host and port, and the command can send data within the tunnel. Method, path, credential, and request-body constraints belong in a tool that constructs the HTTP request. `git fetch` also writes Git metadata and requires the existing host approval path. `git ls-remote` is a possible read-only proxy test. [HTTP CONNECT](https://www.rfc-editor.org/rfc/rfc9110.html#name-connect) · [git fetch](https://git-scm.com/docs/git-fetch) · [git ls-remote](https://git-scm.com/docs/git-ls-remote)

## Proposed review for web reads

`--review-web-origin <origin>` and `--approval-model <model>` would let users delegate follow-up navigation within a documentation origin. Start with a page authorized under the current URL permission. Register canonical links taken from successfully retrieved pages during the current run. Send only registered, same-origin, query-free HTTPS GETs for review. A new origin needs a user grant. Existing explicit grants keep their current behavior, including user-directed access to local pages. [URL permission](../packages/harness/src/tools/web/web_access.ts) · [Redirect handling](../packages/harness/src/tools/web/web_fetch.ts)

Apply URL and method constraints before considering automatic or manual approval. For a delegated request, check resolved destinations at connection time, connect to a checked IP with TLS verified against the original host, and authorize each redirect separately. The CLI would inject the reviewer, initially a loopback Ollama adapter with structured output. Give it only the action, destination origin, a bounded link description, and a short excerpt of the user's task. Accept `allow`, `deny`, or `ask` with a brief display reason. Compare decisions against human review before enabling automatic approval. [Ollama structured output](https://docs.ollama.com/capabilities/structured-outputs) · [Ollama local mode](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)

An `allow` decision applies once to the tool call, normalized URL, and GET method. A missing reviewer, timeout, invalid output, or `ask` would route to the TUI through a proposed `network_request` approval type. Queue concurrent prompts, preserve call identity, and clear pending approvals on cancellation. Without interaction, return an authorization error. Record the call ID, decision source, destination origin, and result code. Reevaluate permission on resume. [Current approval contract](../packages/core/src/types.ts) · [TUI approval handling](../packages/tui/src/terminal/interactive_input.ts)

## Acceptance gates

| Stage | Evidence required |
| --- | --- |
| 1. macOS egress experiment | The sandbox can reach the intended loopback port. Public direct connections, other loopback ports, and descendant attempts to connect directly are blocked. TLS verification still succeeds. |
| 2. Command proxy | A clean locked install completes with zero manual prompts. Unknown hosts, invalid or expired credentials, nonpublic DNS results, and direct egress are blocked. Cancellation closes tunnels. Offline execution and existing host approval tests pass. |
| 3. Web reviewer | Existing grants still pass. Unregistered links, unauthorized redirects, unsafe DNS results, and approvals after cancellation are rejected. Reviewer failure falls back to the correct prompt, including concurrent calls. |

Stage 2 defines the first deliverable. Compare install results and approval count against the same lockfile. For stage 3, measure approval rate, human fallback, and latency. The unauthorized-request test set must produce zero automatic approvals before enabling them. [Roadmap](./README.md#roadmap)
