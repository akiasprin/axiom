# Agent-controlled Docker port forwarding

Axiom can publish a running container service through a host-owned TCP or UDP forward. The launcher owns the listeners and relays. The current conversation can use its forwards from the root session and DAG children. Peer discovery and publication are a separate design follow-up. [Host manager](../packages/tui/src/docker/docker_ports.ts) · [Shared broadcast](./shared-status-broadcast-design.md)

## Current implementation

Build the runtime and start a Docker session with `npm run axiom -- --docker --allow-port-forward`. Add `--port-forward-lan-address=<host IPv4>` to authorize one exact LAN address on the host. For Docker sessions started by the gateway, pass the same flags to `npm run axiom:bridge --`. [Launcher](../packages/tui/src/docker/docker_launcher.ts) · [Bridge CLI](../packages/bridge/src/cli.ts)

```text
/forward tcp 4173 lan
/forward udp 7777 7777 lan
/forward
/forward lan <forward-id> off
/unforward <forward-id>
```

Every forward first listens on host `127.0.0.1`. LAN access adds a listener on the authorized IPv4 address and the same port. It is independent of the Bridge HTTP bind address and of `--broadcast`. The LAN listener accepts traffic from the selected interface's subnet. An unavailable LAN address or bind failure is reported as `lan_error` with the local forward still active. The launcher prunes the LAN listener when it detects that the address or subnet no longer matches. Enable LAN again after the configured address becomes available. [LAN permission and state](../packages/tui/src/docker/docker_ports.ts)

## Tool contract

| Tool | Arguments | Result |
| --- | --- | --- |
| `forward_port` | Required `container_port` from 1 through 65535 and `protocol` of `tcp` or `udp`. Optional `listen` of `localhost` or `lan`, default `localhost`. | An active binding with `forward_id`, `protocol`, `container_port`, `host_address`, `host_port`, and optional `lan_address` or `lan_error`. Matching active tool requests reuse their binding. |
| `list_port_forwards` | Empty object | Bindings owned by the current conversation and whether its configured LAN address is available. |
| `set_port_forward_lan` | `forward_id`, `enabled` | Update the LAN listener while keeping the local listener open. |
| `close_port_forward` | `forward_id` | Return `closed` after removal, or `not_active` if the current scope has no matching binding. |

`forward_port` obtains an OS-assigned host port. The manual form `/forward tcp\|udp <container-port> [host-port] [lan]` also accepts a fixed host port. `active` means the forwarding machinery is ready. The service still needs to listen on that port inside the container. The relay targets container `127.0.0.1`. [Tools and slash commands](../packages/tui/src/app/port_tools.ts) · [Guest relay](../packages/tui/src/docker/docker_port_relay.ts)

## Host ownership and lifecycle

| Event | Forwarding behavior |
| --- | --- |
| Later turn, compaction, model switch or rewind within the same conversation | Keep the same scope and bindings. |
| `/new` in the same container | The guest waits for the active run and DAG children to settle and closes its browser. It then asks the host to detach dynamic workspace mounts. After the host confirms removal, the guest requests a port scope change and activates the new session. The host closes old bindings before returning the new, empty scope. |
| Resume in a new launcher process | Start with an empty scope. Historical endpoints remain in the transcript for reference. |
| Guest exit or transport shutdown | Close local and LAN listeners, clients and relay processes owned by the launcher. |

Port scope changes and local binds are serialized by the host manager. If mount removal fails, the launcher attempts to restore earlier removals and the guest reports the error in the previous session. Piped input waits for the guest to finish `/new` before translating a following `/connect`. [Host manager](../packages/tui/src/docker/docker_ports.ts) · [CLI session lifecycle](../packages/tui/src/app/main.ts) · [Attach transport](../packages/tui/src/docker/docker_terminal.ts)

## Data plane

| Protocol | Relay behavior |
| --- | --- |
| TCP | One non-TTY `docker exec` relay per connection. Data, write-end and close frames preserve backpressure and half-close. |
| UDP | One binary relay per binding. Host clients map to peer IDs. The guest uses a UDP socket per peer and tags replies for delivery to the original host address and port. Idle peers expire and pending data is bounded. |

The framed stream carries binary data independently of the model and terminal messages. Both modes use bounded relay frames, and the manager closes relays when their owners exit. [Listeners](../packages/tui/src/docker/docker_port_listeners.ts) · [Relay codec](../packages/tui/src/docker/docker_port_wire.ts) · [Guest relay](../packages/tui/src/docker/docker_port_relay.ts)

## Status and verification

The host forwarding manager, TCP and UDP relays, tool and slash-command entry points, and conversation-owned lifecycle cleanup are implemented. Optional cross-conversation peer visibility can build on [Shared broadcast](./shared-status-broadcast-design.md#future-scope) using the same [audience rules](./shared-status-broadcast-design.md#ownership-and-audience).

- `npm test` exercises scope replacement, TCP and UDP listeners, and LAN toggles. [Host-side tests](../packages/tui/test/docker_ports.test.ts)
- On a Docker host, run `npm run docker:build` followed by `npm run test:docker-live` to verify live relays, container reuse across `/new`, and launcher cleanup. [Live port fixture](../packages/tui/test/docker_ports.local.ts) · [Test scripts](../package.json)
- For LAN validation, test from a second host on the configured subnet to confirm local-only bindings stay unreachable, LAN toggles preserve the host port, and interface changes prune the LAN listener while keeping loopback active.
