/** The Docker launcher starts this entry point inside its own container. */
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { once } from "node:events";
import { createConnection } from "node:net";
import { dockerDefaults } from "@axiom/settings";
import {
  encodePortFrame,
  encodePortPeer,
  portFrame,
  readPortFrames,
  relayTcp,
  writePortBytes,
} from "./docker_port_wire.ts";

const limits = dockerDefaults.portForwards;
const target = "127.0.0.1";

async function runTcp(port: number): Promise<void> {
  const socket = createConnection({ host: target, port, allowHalfOpen: true });
  // Keep a connection error observable while both relay directions are shutting down.
  socket.on("error", () => {});
  try {
    await once(socket, "connect", {
      signal: AbortSignal.timeout(limits.relayTimeoutMs),
    });
    await relayTcp(socket, process.stdin, process.stdout);
  } finally {
    socket.destroy();
  }
}

async function runUdp(port: number): Promise<void> {
  const peers = new Map<number, UdpSocket>();
  const drop = (id: number) => {
    const socket = peers.get(id);
    peers.delete(id);
    if (socket) {
      try {
        socket.close();
      } catch {
        // A socket that failed to bind can already be closed.
      }
    }
  };
  await writePortBytes(process.stdout, encodePortFrame(portFrame.ready));
  try {
    for await (const { kind, data } of readPortFrames(process.stdin)) {
      if (data.length < 4) throw new Error("Invalid UDP relay frame.");
      const id = data.readUInt32BE();
      if (kind === portFrame.drop && data.length === 4) {
        drop(id);
        continue;
      }
      if (kind !== portFrame.datagram || data.length > 4 + 65_507)
        throw new Error("Invalid UDP relay frame.");
      let socket = peers.get(id);
      if (!socket) {
        if (peers.size >= limits.maxUdpPeers) continue;
        const client = createSocket("udp4");
        peers.set(id, client);
        client.on("message", (packet) => {
          if (process.stdout.writableLength < limits.maxUdpBufferedBytes)
            process.stdout.write(
              encodePortFrame(portFrame.datagram, encodePortPeer(id, packet)),
            );
        });
        client.on("error", () => {
          if (peers.get(id) !== client) return;
          drop(id);
        });
        try {
          client.connect(port, target);
          await once(client, "connect", {
            signal: AbortSignal.timeout(limits.relayTimeoutMs),
          });
        } catch {
          drop(id);
          continue;
        }
        socket = client;
      }
      socket.send(data.subarray(4), () => {});
    }
  } finally {
    for (const id of peers.keys()) drop(id);
  }
}

const [protocol, portArg] = process.argv.slice(2);
const port = Number(portArg);
if (
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65_535 ||
  (protocol !== "tcp" && protocol !== "udp")
) {
  process.stderr.write("Invalid Docker port relay arguments.\n");
  process.exitCode = 1;
} else {
  process.stdout.on("error", () => process.stdin.destroy());
  try {
    await (protocol === "tcp" ? runTcp(port) : runUdp(port));
  } catch {
    process.exitCode = 1;
  } finally {
    process.stdin.destroy();
  }
}
