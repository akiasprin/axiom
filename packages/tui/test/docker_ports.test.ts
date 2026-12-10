import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createConnection, createServer, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createDockerPortClient,
  createDockerPortHost,
} from "../src/docker/docker_ports.ts";

const localhost = "127.0.0.1";
const relay = fileURLToPath(
  new URL("../src/docker/docker_port_relay.ts", import.meta.url),
);
function portsFor(address?: string) {
  const host = createDockerPortHost(
    (protocol, port) =>
      spawn(
        process.execPath,
        ["--experimental-strip-types", relay, protocol, String(port)],
        { stdio: "pipe" },
      ),
    address,
  );
  const client = createDockerPortClient((frame) => {
    void host.handle(frame, (reply) => client.receive(reply));
  });
  return { host, client };
}

async function tcpRoundTrip(port: number, address = localhost) {
  const connection = createConnection({
    host: address,
    port,
    allowHalfOpen: true,
  });
  const chunks: Buffer[] = [];
  connection.on("data", (chunk) =>
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
  );
  try {
    await once(connection, "connect");
    connection.end("request");
    await once(connection, "end");
    return Buffer.concat(chunks).toString();
  } finally {
    connection.destroy();
  }
}

async function udpRoundTrip(port: number, bytes: Buffer, address = localhost) {
  const sender = createSocket("udp4");
  try {
    const response = once(sender, "message", {
      signal: AbortSignal.timeout(4_000),
    });
    sender.send(bytes, port, address);
    const [received] = await response;
    assert.deepEqual(received, bytes);
  } finally {
    sender.close();
  }
}

test(
  "Docker forwards TCP and UDP on the same port and removes both on scope replacement",
  { timeout: 12_000 },
  async (t) => {
    const tcp = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => {});
      socket.on("data", (data) => socket.write(data));
      socket.on("end", () => socket.end(" complete"));
    });
    tcp.listen({ host: localhost, port: 0 });
    await once(tcp, "listening");
    const target = (tcp.address() as AddressInfo).port;
    const udp = createSocket("udp4");
    udp.on("message", (data, sender) =>
      udp.send(data, sender.port, sender.address),
    );
    udp.bind(target, localhost);
    await once(udp, "listening");
    const { host, client } = portsFor();
    t.after(async () => {
      await host.close();
      client.close();
      tcp.close();
      udp.close();
    });
    await client.request("first", { op: "scope" });
    const open = {
      op: "open",
      protocol: "tcp",
      container_port: target,
    } as const;
    const local = (await client.request("first", open)) as {
      forward_id: string;
      host_port: number;
    };
    assert.deepEqual(await client.request("first", open), local);
    await assert.rejects(
      client.request("other", { op: "close", forward_id: local.forward_id }),
      /session changed/,
    );
    const refusal = (await client.request("first", {
      ...open,
      listen: "lan",
    })) as { lan_error: string; host_port: number };
    assert.match(refusal.lan_error, /requires an active host/);
    assert.equal(refusal.host_port, local.host_port);
    assert.equal(await tcpRoundTrip(local.host_port), "request complete");

    const packet = (await client.request("first", {
      op: "open",
      protocol: "udp",
      container_port: target,
      host_port: local.host_port,
    })) as { host_port: number };
    assert.equal(packet.host_port, local.host_port);
    await Promise.all([
      udpRoundTrip(packet.host_port, Buffer.from([0, 1, 255])),
      udpRoundTrip(packet.host_port, Buffer.alloc(0)),
    ]);
    await client.request("second", { op: "scope", previous: "first" });
    assert.deepEqual(await client.request("second", { op: "list" }), {
      forwards: [],
      lan_available: false,
    });
    await assert.rejects(tcpRoundTrip(local.host_port), /ECONNREFUSED/);
    assert.equal(await tcpRoundTrip(target), "request complete");
    const rebound = createSocket("udp4");
    try {
      rebound.bind(packet.host_port, localhost);
      await once(rebound, "listening");
    } finally {
      rebound.close();
    }
  },
);

const lan = Object.values(networkInterfaces())
  .flat()
  .find(
    (item) => item && item.family === "IPv4" && !item.internal && item.cidr,
  )?.address;

test(
  "LAN toggling on the same host port leaves the loopback listener in place",
  { timeout: 12_000, skip: !lan },
  async (t) => {
    const target = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => {});
      socket.on("data", (data) => socket.write(data));
      socket.on("end", () => socket.end(" complete"));
    });
    target.listen({ host: localhost, port: 0 });
    await once(target, "listening");
    const containerPort = (target.address() as AddressInfo).port;
    const udp = createSocket("udp4");
    udp.on("message", (data, source) =>
      udp.send(data, source.port, source.address),
    );
    udp.bind(containerPort, localhost);
    await once(udp, "listening");
    const { host, client } = portsFor(lan);
    t.after(async () => {
      await host.close();
      client.close();
      target.close();
      udp.close();
    });
    await client.request("scope", { op: "scope" });
    const binding = (await client.request("scope", {
      op: "open",
      protocol: "tcp",
      container_port: containerPort,
      listen: "lan",
    })) as { forward_id: string; host_port: number; lan_address: string };
    assert.equal(binding.lan_address, lan);
    const bound = (address: string) => tcpRoundTrip(binding.host_port, address);
    assert.equal(await bound(lan!), "request complete");
    await client.request("scope", {
      op: "lan",
      forward_id: binding.forward_id,
      enabled: false,
    });
    await assert.rejects(bound(lan!), /ECONNREFUSED/);
    assert.equal(await bound(localhost), "request complete");
    await client.request("scope", {
      op: "lan",
      forward_id: binding.forward_id,
      enabled: true,
    });
    assert.equal(await bound(lan!), "request complete");
    const udpBinding = (await client.request("scope", {
      op: "open",
      protocol: "udp",
      container_port: containerPort,
      listen: "lan",
      host_port: binding.host_port,
    })) as { forward_id: string; host_port: number; lan_address: string };
    assert.equal(udpBinding.lan_address, lan);
    await Promise.all([
      udpRoundTrip(udpBinding.host_port, Buffer.from("local")),
      udpRoundTrip(udpBinding.host_port, Buffer.from("lan"), lan),
    ]);
    await client.request("scope", {
      op: "lan",
      forward_id: udpBinding.forward_id,
      enabled: false,
    });
    await udpRoundTrip(udpBinding.host_port, Buffer.from("still local"));
    const rebound = createSocket("udp4");
    try {
      rebound.bind(udpBinding.host_port, lan);
      await once(rebound, "listening");
    } finally {
      rebound.close();
    }
  },
);
