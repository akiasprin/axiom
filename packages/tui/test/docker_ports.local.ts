import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

test(
  "live Docker publishes TCP and UDP to localhost and LAN without recreating the container",
  { timeout: 40_000 },
  async (t) => {
    const root = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), "axiom-live-ports-")),
    );
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    writeFileSync(
      path.join(workspace, "service.mjs"),
      `
    import { createServer } from "node:http";
    import { createSocket } from "node:dgram";
    import { createHash } from "node:crypto";
    import { once } from "node:events";
    import { writeFileSync } from "node:fs";
    const http = createServer((_request, response) => response.end("container-preview"));
    http.on("upgrade", (request, socket) => {
      const accept = createHash("sha1")
        .update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
      socket.write(Buffer.from([0x81, 4, 112, 111, 114, 116]));
      socket.on("error", () => {});
    });
    const udp = createSocket("udp4");
    udp.on("message", (data, source) => udp.send(data, source.port, source.address));
    http.listen(4173, "127.0.0.1");
    udp.bind(4173, "127.0.0.1");
    await Promise.all([once(http, "listening"), once(udp, "listening")]);
    writeFileSync(".ready", "ready");
  `,
    );
    const startService = [
      `node -e 'require("node:child_process").spawn(process.execPath, ["service.mjs"], { detached: true, stdio: "ignore" }).unref()'`,
      `for attempt in {1..40}; do test -f .ready && exit 0; sleep 0.1; done; exit 1`,
    ].join("\n");
    const provider = createServer(async (req, res) => {
      if (req.method === "GET") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "port-fixture", context_window: 65_536 }));
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      const { input } = JSON.parse(body);
      const result = (
        input as { call_id?: string; type?: string; output?: string }[]
      ).find(
        (item) =>
          item.type === "function_call_output" && item.call_id === "start",
      );
      const output = result
        ? [
            {
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "output_text",
                  text: result.output?.includes("exit_code=0")
                    ? "fixture started"
                    : "fixture start failed",
                },
              ],
            },
          ]
        : [
            {
              type: "function_call",
              name: "exec_command",
              call_id: "start",
              arguments: JSON.stringify({ command: startService }),
            },
          ];
      res.setHeader("Content-Type", "text/event-stream");
      res.end(
        `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output } })}\n\n`,
      );
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const lan = Object.values(os.networkInterfaces())
      .flat()
      .find(
        (item) =>
          item &&
          item.family === "IPv4" &&
          !item.internal &&
          item.cidr &&
          !item.address.startsWith("169.254."),
      )?.address;
    if (!lan)
      t.diagnostic("No IPv4 LAN interface available. Checking localhost only.");
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "packages/tui/src/cli.ts",
        "--docker",
        "--allow-port-forward",
        ...(lan ? [`--port-forward-lan-address=${lan}`] : []),
        `--connect=${workspace}`,
        `--sessions-dir=${path.join(root, "sessions")}`,
        "--model=port-fixture",
        "--model-transport=http",
        "--api-key=fixture",
        `--base-url=http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
        "--browser=off",
      ],
      {
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) => !/^(AXIOM_|OPENAI_)/.test(name),
          ),
        ),
      },
    );
    const done = once(child, "close");
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (data) => {
      output += data;
    });
    child.stderr.setEncoding("utf8").on("data", (data) => {
      errors += data;
    });
    t.after(async () => {
      if (child.exitCode === null) child.kill("SIGTERM");
      await done;
      provider.closeAllConnections();
      provider.close();
      rmSync(root, { recursive: true, force: true });
    });
    async function command(line: string, match: RegExp): Promise<string> {
      const offset = output.length;
      child.stdin.write(`${line}\n`);
      for (let tries = 0; tries < 240; tries++) {
        const current = output.slice(offset);
        if (match.test(current)) return current;
        if (child.exitCode !== null) break;
        await delay(50);
      }
      assert.fail(`No response to ${line}\n${output}\n${errors}`);
    }
    async function udpRoundTrip(address: string, port: number, data: Buffer) {
      const socket = createSocket("udp4");
      try {
        const reply = once(socket, "message", {
          signal: AbortSignal.timeout(4_000),
        });
        socket.send(data, port, address);
        assert.deepEqual((await reply)[0], data);
      } finally {
        socket.close();
      }
    }

    await command("Start the fixture", /^[ \t]*fixture started\r?$/m);
    const opened = await command(
      `/forward tcp 4173${lan ? " lan" : ""}`,
      /"status": "active"/,
    );
    const tcpId = /"forward_id": "([^"]+)"/.exec(opened)?.[1];
    const port = Number(/"host_port": (\d+)/.exec(opened)?.[1]);
    assert.ok(tcpId && port, opened);
    const preview = (address: string) =>
      fetch(`http://${address}:${port}/`, {
        signal: AbortSignal.timeout(4_000),
      });
    assert.equal(
      await (await preview("127.0.0.1")).text(),
      "container-preview",
    );
    if (lan)
      assert.equal(await (await preview(lan)).text(), "container-preview");
    const websocket = new WebSocket(`ws://127.0.0.1:${port}/`);
    websocket.on("error", () => {});
    t.after(() => websocket.terminate());
    const websocketClosed = new Promise<void>((resolve) => {
      websocket.once("close", () => resolve());
    });
    const [message] = await once(websocket, "message", {
      signal: AbortSignal.timeout(4_000),
    });
    assert.equal(String(message), "port");
    await command(
      `/forward udp 4173 ${port}${lan ? " lan" : ""}`,
      /"status": "active"/,
    );
    await Promise.all([
      udpRoundTrip("127.0.0.1", port, Buffer.from([1, 0, 255])),
      udpRoundTrip(lan ?? "127.0.0.1", port, Buffer.alloc(0)),
    ]);
    if (lan) {
      const off = await command(
        `/forward lan ${tcpId} off`,
        /"status": "active"/,
      );
      assert.doesNotMatch(off, /lan_address/);
      await assert.rejects(preview(lan));
      assert.equal(
        await (await preview("127.0.0.1")).text(),
        "container-preview",
      );
      assert.equal(websocket.readyState, WebSocket.OPEN);
    }
    await command("/new", /Started new session:/);
    await websocketClosed;
    await command("/forward", /"forwards": \[\]/);
    await assert.rejects(preview("127.0.0.1"));
    const udp = createSocket("udp4");
    try {
      udp.bind(port, "127.0.0.1");
      await once(udp, "listening");
    } finally {
      udp.close();
    }
    await command(`/forward tcp 4173 ${port}`, /"status": "active"/);
    assert.equal(
      await (await preview("127.0.0.1")).text(),
      "container-preview",
    );
    child.stdin.end();
    assert.equal((await done)[0], 0, `${output}\n${errors}`);
  },
);
