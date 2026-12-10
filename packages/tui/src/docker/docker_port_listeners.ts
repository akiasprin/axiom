import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createSocket, type RemoteInfo } from "node:dgram";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { dockerDefaults } from "@axiom/settings";
import {
  encodePortFrame,
  encodePortPeer,
  portFrame,
  readPortFrames,
  relayTcp,
} from "./docker_port_wire.ts";

export type PortProtocol = "tcp" | "udp";
export type StartPortRelay = (
  protocol: PortProtocol,
  port: number,
) => ChildProcessWithoutNullStreams;
export interface PortListener {
  readonly port: number;
  readonly active: boolean;
  close(): Promise<void>;
}
export interface PortRelay {
  listen(
    address: string,
    port: number,
    allow: (address: string) => boolean,
  ): Promise<PortListener>;
  close(): Promise<void>;
}

const limits = dockerDefaults.portForwards;

function trackRelay(child: ChildProcessWithoutNullStreams) {
  child.stderr.resume();
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  child.on("error", () => {});
  const done = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  let stopping: Promise<void> | undefined;
  return {
    stop() {
      return (stopping ??= (async () => {
        child.stdin.destroy();
        const interrupt = setTimeout(() => child.kill("SIGTERM"), 500);
        const kill = setTimeout(() => child.kill("SIGKILL"), 2_000);
        try {
          await done;
        } finally {
          clearTimeout(interrupt);
          clearTimeout(kill);
          child.stdout.destroy();
        }
      })());
    },
  };
}

export function createTcpPortRelay(
  start: () => ChildProcessWithoutNullStreams | undefined,
): PortRelay {
  const listeners = new Set<PortListener>();
  return {
    async listen(address, port, allow) {
      const clients = new Map<Socket, ReturnType<typeof trackRelay>>();
      let closing: Promise<void> | undefined;
      const server = createServer({ allowHalfOpen: true }, (socket) => {
        socket.on("error", () => {});
        if (closing || !socket.remoteAddress || !allow(socket.remoteAddress)) {
          socket.destroy();
          return;
        }
        const child = start();
        if (!child) {
          socket.destroy();
          return;
        }
        const relay = trackRelay(child);
        clients.set(socket, relay);
        socket.once("close", () => {
          // Let a normal half-closed stream deliver its final relay frame.
          if (!socket.readableEnded || !socket.writableFinished)
            void relay.stop();
        });
        void relayTcp(socket, child.stdout, child.stdin)
          .catch(() => {})
          .finally(async () => {
            socket.destroy();
            await relay.stop();
            clients.delete(socket);
          });
      });
      const listener: PortListener = {
        get port() {
          const bound = server.address();
          if (!bound || typeof bound === "string")
            throw new Error("TCP listener is closed.");
          return bound.port;
        },
        get active() {
          return !closing && server.listening;
        },
        close() {
          return (closing ??= (async () => {
            listeners.delete(listener);
            const stopped = new Promise<void>((resolve) =>
              server.close(() => resolve()),
            );
            const pending = [...clients].map(([socket, client]) => {
              socket.destroy();
              return client.stop();
            });
            await Promise.all([stopped, ...pending]);
          })());
        },
      };
      try {
        server.listen({ host: address, port, exclusive: true });
        await once(server, "listening");
      } catch (error) {
        await listener.close();
        throw error;
      }
      server.on("error", () => void listener.close());
      listeners.add(listener);
      return listener;
    },
    async close() {
      await Promise.all([...listeners].map((listener) => listener.close()));
    },
  };
}

export async function createUdpPortRelay(
  start: () => ChildProcessWithoutNullStreams,
): Promise<PortRelay> {
  const child = start();
  const relay = trackRelay(child);
  const sockets = new Set<PortListener>();
  type Peer = {
    id: number;
    key: string;
    listener: PortListener;
    lastSeen: number;
    reply(data: Buffer): void;
  };
  const ids = new Map<number, Peer>();
  const keys = new Map<string, Peer>();
  let nextId = 0;
  let ready!: () => void;
  let fail!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => {
    ready = resolve;
    fail = reject;
  });
  const drop = (peer: Peer) => {
    ids.delete(peer.id);
    keys.delete(peer.key);
    if (!child.stdin.destroyed)
      child.stdin.write(
        encodePortFrame(portFrame.drop, encodePortPeer(peer.id)),
      );
  };
  const sweep = setInterval(() => {
    const cutoff = Date.now() - limits.udpIdleMs;
    for (const peer of ids.values()) if (peer.lastSeen < cutoff) drop(peer);
  }, limits.udpIdleMs);
  sweep.unref();
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      clearInterval(sweep);
      await Promise.all([
        ...[...sockets].map((listener) => listener.close()),
        relay.stop(),
      ]);
      ids.clear();
      keys.clear();
    })());
  const reader = async () => {
    let running = false;
    for await (const { kind, data } of readPortFrames(child.stdout)) {
      if (!running && kind === portFrame.ready && data.length === 0) {
        running = true;
        ready();
        continue;
      }
      if (
        !running ||
        kind !== portFrame.datagram ||
        data.length < 4 ||
        data.length > 65_511
      )
        throw new Error("Invalid UDP relay response.");
      const peer = ids.get(data.readUInt32BE());
      if (peer) {
        peer.lastSeen = Date.now();
        peer.reply(data.subarray(4));
      }
    }
    throw new Error("UDP relay disconnected.");
  };
  void reader().catch((error: Error) => {
    fail(error);
    void close();
  });
  const startup = setTimeout(
    () => fail(new Error("UDP relay did not start.")),
    limits.relayTimeoutMs,
  );
  try {
    await started;
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(startup);
  }

  return {
    async listen(address, port, allow) {
      if (closing) throw new Error("UDP relay disconnected.");
      const socket = createSocket("udp4");
      let bound: number;
      let stopping: Promise<void> | undefined;
      const listener: PortListener = {
        get port() {
          return bound;
        },
        get active() {
          return !closing && !stopping;
        },
        close() {
          return (stopping ??= (async () => {
            sockets.delete(listener);
            for (const peer of ids.values())
              if (peer.listener === listener) drop(peer);
            await new Promise<void>((resolve) => {
              try {
                socket.close(resolve);
              } catch {
                resolve();
              }
            });
          })());
        },
      };
      const receive = (packet: Buffer, source: RemoteInfo) => {
        if (
          !listener.active ||
          !allow(source.address) ||
          child.stdin.destroyed ||
          child.stdin.writableLength >= limits.maxUdpBufferedBytes
        )
          return;
        const key = `${address}:${source.address}:${source.port}`;
        let peer = keys.get(key);
        if (!peer) {
          if (ids.size >= limits.maxUdpPeers) return;
          do {
            nextId = (nextId + 1) >>> 0;
          } while (ids.has(nextId));
          peer = {
            id: nextId,
            key,
            listener,
            lastSeen: Date.now(),
            reply: (data) =>
              socket.send(data, source.port, source.address, () => {}),
          };
          keys.set(key, peer);
          ids.set(peer.id, peer);
        }
        peer.lastSeen = Date.now();
        child.stdin.write(
          encodePortFrame(portFrame.datagram, encodePortPeer(peer.id, packet)),
        );
      };
      try {
        socket.bind({ address, port, exclusive: true });
        await once(socket, "listening");
        bound = socket.address().port;
        if (closing) throw new Error("UDP relay disconnected.");
      } catch (error) {
        await listener.close();
        throw error;
      }
      socket.on("error", () => void listener.close());
      socket.on("message", receive);
      sockets.add(listener);
      return listener;
    },
    close,
  };
}
