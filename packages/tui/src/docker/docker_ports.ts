import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { dockerDefaults } from "@axiom/settings";
import {
  createTcpPortRelay,
  createUdpPortRelay,
  type PortListener,
  type PortProtocol,
  type PortRelay,
  type StartPortRelay,
} from "./docker_port_listeners.ts";

const limits = dockerDefaults.portForwards;
const localAddress = "127.0.0.1";

export type PortOperation =
  | { op: "scope"; previous?: string }
  | {
      op: "open";
      container_port: number;
      protocol: PortProtocol;
      listen?: "localhost" | "lan";
      host_port?: number;
    }
  | { op: "list" }
  | { op: "lan"; forward_id: string; enabled: boolean }
  | { op: "close"; forward_id: string };

export type PortToHost =
  | {
      type: "port_request";
      id: number;
      sessionId: string;
      request: PortOperation;
    }
  | { type: "port_cancel"; id: number };

export type PortToGuest =
  | { type: "port_reply"; id: number; value: object }
  | { type: "port_reply"; id: number; error: string };

function ipv4Number(address: string): number {
  return address
    .split(".")
    .reduce((number, part) => (number << 8) | Number(part), 0);
}

function localLan(address: string) {
  if (
    !isIPv4(address) ||
    address === "0.0.0.0" ||
    address.startsWith("127.") ||
    Number(address.split(".", 1)[0]) >= 224
  )
    return undefined;
  const candidates = Object.values(networkInterfaces()).flat();
  const network = candidates.find(
    (item) =>
      item &&
      item.family === "IPv4" &&
      !item.internal &&
      item.address === address &&
      item.cidr,
  );
  if (!network?.cidr) return undefined;
  const mask = ipv4Number(network.netmask);
  if (mask === 0) return undefined;
  const subnet = ipv4Number(address) & mask;
  return {
    address,
    cidr: network.cidr,
    allows: (source: string) =>
      isIPv4(source) && (ipv4Number(source) & mask) === subnet,
  };
}

export function validatePortLanAddress(address: string): void {
  if (!localLan(address))
    throw new Error(
      "--port-forward-lan-address must be an IPv4 address assigned to a non-loopback host interface.",
    );
}

const validPort = (port: unknown): port is number =>
  typeof port === "number" &&
  Number.isInteger(port) &&
  port >= 1 &&
  port <= 65_535;
const validSessionId = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const validForwardId = (id: unknown): id is string =>
  typeof id === "string" && /^pf_[a-f0-9-]{36}$/.test(id);

function validOperation(
  request: PortOperation | undefined,
): request is PortOperation {
  switch (request?.op) {
    case "scope":
      return request.previous === undefined || validSessionId(request.previous);
    case "open":
      return (
        validPort(request.container_port) &&
        (request.protocol === "tcp" || request.protocol === "udp") &&
        (request.listen === undefined ||
          request.listen === "localhost" ||
          request.listen === "lan") &&
        (request.host_port === undefined || validPort(request.host_port))
      );
    case "lan":
      return (
        validForwardId(request.forward_id) &&
        typeof request.enabled === "boolean"
      );
    case "close":
      return validForwardId(request.forward_id);
    case "list":
      return true;
    default:
      return false;
  }
}

interface PortBinding {
  id: string;
  protocol: PortProtocol;
  containerPort: number;
  hostPort: number;
  relay: PortRelay;
  local: PortListener;
  lan?: { listener: PortListener; cidr: string };
}

interface PortScope {
  id: string;
  closing: boolean;
  bindings: Map<string, PortBinding>;
}

export function createDockerPortHost(
  start: StartPortRelay,
  lanAddress?: string,
) {
  let scope: PortScope | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  let countTcp = 0;
  let queue = Promise.resolve();
  const pending = new Map<number, AbortController>();
  const schedule = <T>(operation: () => Promise<T>) => {
    const result = queue.then(operation);
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  const describe = (binding: PortBinding) => ({
    forward_id: binding.id,
    protocol: binding.protocol,
    container_port: binding.containerPort,
    host_address: localAddress,
    host_port: binding.hostPort,
    ...(binding.lan?.listener.active ? { lan_address: lanAddress } : {}),
    status: "active",
  });
  const closeBinding = async (current: PortScope, binding: PortBinding) => {
    current.bindings.delete(binding.id);
    await binding.relay.close();
  };
  const closeLan = async (binding: PortBinding) => {
    const lan = binding.lan;
    binding.lan = undefined;
    await lan?.listener.close();
  };
  const prune = async (current: PortScope) => {
    const network = lanAddress && localLan(lanAddress);
    for (const binding of current.bindings.values()) {
      if (!binding.local.active) await closeBinding(current, binding);
      else if (
        binding.lan &&
        (!network ||
          network.cidr !== binding.lan.cidr ||
          !binding.lan.listener.active)
      )
        await closeLan(binding);
    }
  };
  const sweep = lanAddress
    ? setInterval(() => {
        const current = scope;
        if (
          current &&
          !current.closing &&
          [...current.bindings.values()].some((binding) => binding.lan)
        )
          void schedule(() => prune(current)).catch(() => {});
      }, 1_000)
    : undefined;
  sweep?.unref();

  function assertScope(current: PortScope, signal: AbortSignal) {
    signal.throwIfAborted();
    if (closed || current !== scope || current.closing)
      throw new Error("The Docker port forwarding session has closed.");
  }
  async function enableLan(
    binding: PortBinding,
    current: PortScope,
    signal: AbortSignal,
  ) {
    if (binding.lan?.listener.active) return;
    const network = lanAddress && localLan(lanAddress);
    if (!network)
      return "LAN forwarding requires an active host --port-forward-lan-address.";
    try {
      const listener = await binding.relay.listen(
        network.address,
        binding.hostPort,
        network.allows,
      );
      try {
        assertScope(current, signal);
        if (localLan(network.address)?.cidr !== network.cidr)
          throw new Error("The configured LAN address changed.");
        binding.lan = { listener, cidr: network.cidr };
      } catch (error) {
        await listener.close();
        throw error;
      }
    } catch (error) {
      assertScope(current, signal);
      return (error as NodeJS.ErrnoException).code === "EADDRINUSE"
        ? "The LAN port is already in use. The Mac-only forward remains active."
        : "Unable to listen on the configured LAN address. The Mac-only forward remains active.";
    }
  }

  async function operate(
    current: PortScope,
    request: Exclude<PortOperation, { op: "scope" }>,
    signal: AbortSignal,
  ): Promise<object> {
    assertScope(current, signal);
    await prune(current);
    assertScope(current, signal);
    if (request.op === "list")
      return {
        forwards: [...current.bindings.values()].map(describe),
        lan_available: Boolean(lanAddress && localLan(lanAddress)),
      };
    if (request.op === "close" || request.op === "lan") {
      const binding = current.bindings.get(request.forward_id);
      if (!binding)
        return { forward_id: request.forward_id, status: "not_active" };
      if (request.op === "close") {
        await closeBinding(current, binding);
        return { forward_id: binding.id, status: "closed" };
      }
      if (!request.enabled) {
        await closeLan(binding);
        return describe(binding);
      }
      const error = await enableLan(binding, current, signal);
      return { ...describe(binding), ...(error ? { lan_error: error } : {}) };
    }
    let binding = [...current.bindings.values()].find(
      (item) =>
        item.protocol === request.protocol &&
        item.containerPort === request.container_port &&
        (request.host_port === undefined ||
          item.hostPort === request.host_port),
    );
    const created = !binding;
    if (!binding) {
      if (current.bindings.size >= limits.maxBindings)
        throw new Error("Too many active port forwards.");
      const relay =
        request.protocol === "tcp"
          ? createTcpPortRelay(() => {
              if (countTcp >= limits.maxTcpConnections) return undefined;
              const child = start("tcp", request.container_port);
              countTcp++;
              child.once("close", () => countTcp--);
              return child;
            })
          : await createUdpPortRelay(() =>
              start("udp", request.container_port),
            );
      try {
        assertScope(current, signal);
        const local = await relay.listen(
          localAddress,
          request.host_port ?? 0,
          (source) => source === localAddress,
        );
        assertScope(current, signal);
        binding = {
          id: `pf_${randomUUID()}`,
          protocol: request.protocol,
          containerPort: request.container_port,
          hostPort: local.port,
          relay,
          local,
        };
        current.bindings.set(binding.id, binding);
      } catch (error) {
        await relay.close();
        if ((error as NodeJS.ErrnoException).code === "EADDRINUSE")
          throw new Error(
            "The requested Mac localhost port is already in use.",
          );
        throw error;
      }
    }
    try {
      const error =
        request.listen === "lan"
          ? await enableLan(binding, current, signal)
          : undefined;
      return { ...describe(binding), ...(error ? { lan_error: error } : {}) };
    } catch (error) {
      if (created) await closeBinding(current, binding);
      throw error;
    }
  }

  return {
    async handle(message: PortToHost, send: (reply: PortToGuest) => void) {
      const { id } = message;
      if (closed || !Number.isSafeInteger(id) || id < 1) return;
      if (message.type === "port_cancel") {
        pending.get(id)?.abort();
        return;
      }
      const { request, sessionId } = message;
      if (pending.has(id)) return;
      if (
        pending.size >= limits.maxBindings * 2 ||
        !validSessionId(sessionId) ||
        !validOperation(request)
      ) {
        send({
          type: "port_reply",
          id,
          error: "Invalid or excess port forwarding request.",
        });
        return;
      }
      const controller = new AbortController();
      pending.set(id, controller);
      try {
        const previous = scope;
        let value: object;
        if (request.op === "scope") {
          if (previous?.closing || previous?.id !== request.previous)
            throw new Error("The Docker port forwarding session changed.");
          if (previous) previous.closing = true;
          value = await schedule(async () => {
            if (previous)
              await Promise.all(
                [...previous.bindings.values()].map((binding) =>
                  closeBinding(previous, binding),
                ),
              );
            if (closed)
              throw new Error("The Docker port forwarding session closed.");
            scope = { id: sessionId, closing: false, bindings: new Map() };
            return { active: true };
          });
        } else {
          if (previous?.id !== sessionId || previous.closing)
            throw new Error("The Docker port forwarding session changed.");
          value = await schedule(() =>
            operate(previous, request, controller.signal),
          );
        }
        send({ type: "port_reply", id, value });
      } catch (error) {
        send({ type: "port_reply", id, error: (error as Error).message });
      } finally {
        pending.delete(id);
      }
    },
    close() {
      return (closing ??= (async () => {
        closed = true;
        clearInterval(sweep);
        for (const controller of pending.values()) controller.abort();
        const previous = scope;
        if (!previous) return;
        previous.closing = true;
        await schedule(async () => {
          await Promise.all(
            [...previous.bindings.values()].map((binding) =>
              closeBinding(previous, binding),
            ),
          );
        });
      })());
    },
  };
}

export type DockerPortHost = ReturnType<typeof createDockerPortHost>;

export function createDockerPortClient(send: (message: PortToHost) => void) {
  const pending = new Map<number, (result: PortToGuest) => void>();
  let nextId = 0;
  let closed = false;
  return {
    request(
      sessionId: string,
      request: PortOperation,
      signal?: AbortSignal,
    ): Promise<object> {
      if (closed)
        return Promise.reject(
          new Error("The Docker port forwarding channel closed."),
        );
      if (signal?.aborted) return Promise.reject(signal.reason);
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          pending.delete(id);
        };
        const cancel = (error: unknown) => {
          cleanup();
          send({ type: "port_cancel", id });
          reject(error);
        };
        const abort = () => cancel(signal?.reason);
        const timer = setTimeout(
          () => cancel(new Error("Docker port forwarding request timed out.")),
          limits.controlTimeoutMs,
        );
        pending.set(id, (reply) => {
          cleanup();
          if ("error" in reply) reject(new Error(reply.error));
          else resolve(reply.value);
        });
        signal?.addEventListener("abort", abort, { once: true });
        send({ type: "port_request", id, sessionId, request });
      });
    },
    receive(reply: PortToGuest) {
      pending.get(reply.id)?.(reply);
    },
    close() {
      closed = true;
      for (const [id, resolve] of pending)
        resolve({
          type: "port_reply",
          id,
          error: "The Docker port forwarding channel closed.",
        });
    },
  };
}
