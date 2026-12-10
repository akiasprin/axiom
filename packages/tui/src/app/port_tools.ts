import type { AgentTool } from "@axiom/core";
import type { PortOperation } from "../docker/docker_ports.ts";

type Request = (
  request: Exclude<PortOperation, { op: "scope" }>,
  signal?: AbortSignal,
) => Promise<object>;
type ToolArgs = Record<string, unknown>;

export function createPortTools(request: Request): AgentTool<any>[] {
  function make<Args extends ToolArgs>(
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    operation: (args: Args) => Exclude<PortOperation, { op: "scope" }>,
  ): AgentTool<Args> {
    return {
      name,
      description,
      parameters: {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      },
      async execute(args, context) {
        const response = await request(operation(args), context.signal);
        return { content: JSON.stringify(response) };
      },
    };
  }
  const forwardId = { type: "string", pattern: "^pf_[a-f0-9-]{36}$" };
  return [
    make<Omit<Extract<PortOperation, { op: "open" }>, "op" | "host_port">>(
      "forward_port",
      "Publish a TCP or UDP port from this running Docker container on an automatically assigned Mac-local port. Request listen=lan to also open the same port on the host-authorized LAN address.",
      {
        container_port: { type: "integer", minimum: 1, maximum: 65_535 },
        protocol: { type: "string", enum: ["tcp", "udp"] },
        listen: { type: "string", enum: ["localhost", "lan"] },
      },
      ["container_port", "protocol"],
      (args) => ({ op: "open", ...args }),
    ),
    make(
      "list_port_forwards",
      "List the active forwards owned by this Docker session.",
      {},
      [],
      () => ({ op: "list" }),
    ),
    make<{ forward_id: string; enabled: boolean }>(
      "set_port_forward_lan",
      "Enable or disable LAN access for a port forward while keeping its Mac-local listener open.",
      { forward_id: forwardId, enabled: { type: "boolean" } },
      ["forward_id", "enabled"],
      (args) => ({ op: "lan", ...args }),
    ),
    make<{ forward_id: string }>(
      "close_port_forward",
      "Close a Docker port forward and its connections. The original container service keeps running.",
      { forward_id: forwardId },
      ["forward_id"],
      (args) => ({ op: "close", ...args }),
    ),
  ];
}

export function parsePortCommand(command: string): Parameters<Request>[0] {
  const [action, mode, target, option, scope, ...extra] = command.split(/\s+/);
  if (action === "/unforward" && mode && target === undefined)
    return { op: "close", forward_id: mode };
  if (action === "/forward" && !mode) return { op: "list" };
  if (
    action === "/forward" &&
    mode === "lan" &&
    target &&
    (option === "on" || option === "off") &&
    !scope
  )
    return { op: "lan", forward_id: target, enabled: option === "on" };
  if (
    action === "/forward" &&
    (mode === "tcp" || mode === "udp") &&
    target &&
    /^\d+$/.test(target) &&
    !extra.length &&
    (option === undefined || option === "lan" || /^\d+$/.test(option)) &&
    (scope === undefined || (scope === "lan" && option !== "lan"))
  )
    return {
      op: "open",
      protocol: mode,
      container_port: Number(target),
      ...(option && option !== "lan" ? { host_port: Number(option) } : {}),
      ...(option === "lan" || scope === "lan" ? { listen: "lan" } : {}),
    };
  throw new Error(
    "Usage: /forward [tcp|udp <container-port> [host-port] [lan]], /forward lan <id> <on|off>, or /unforward <id>.",
  );
}
