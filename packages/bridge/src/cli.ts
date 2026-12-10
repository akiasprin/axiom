#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { bridgeDefaults } from "@axiom/settings";
import { BRIDGE_PAIRING_CODE } from "./auth.ts";
import { BridgeServer } from "./server.ts";

function newestMtimeMs(target: string): number {
  if (!existsSync(target)) return 0;
  const stat = statSync(target);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = 0;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const mtime = newestMtimeMs(path.join(target, entry.name));
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

function isWebDistStale(bridgeDir: string, webDir: string): boolean {
  const outputs = [
    path.join(webDir, "dist", "index.html"),
    path.join(webDir, "dist", "markdown_view.js"),
    path.join(webDir, "dist", "tool_formatter_worker.js"),
  ];
  let oldestOutput = Infinity;
  for (const output of outputs) {
    if (!existsSync(output)) return true;
    const mtime = statSync(output).mtimeMs;
    if (mtime < oldestOutput) oldestOutput = mtime;
  }
  const inputs = [
    path.join(webDir, "index.html"),
    path.join(webDir, "package.json"),
    path.join(webDir, "vite.config.ts"),
    path.join(webDir, "public"),
    path.join(webDir, "src"),
    path.join(bridgeDir, "src", "file_link_target.ts"),
    path.join(bridgeDir, "src", "protocol_types.ts"),
    path.join(bridgeDir, "src", "qr_code.ts"),
    path.join(bridgeDir, "src", "recent_snapshot.ts"),
  ];
  return inputs.some((input) => newestMtimeMs(input) > oldestOutput);
}

function ensureWebDistBuilt(): void {
  if (process.env.AXIOM_BRIDGE_NO_AUTO_BUILD === "1") return;
  const currentFile = fileURLToPath(import.meta.url);
  const bridgeDir = path.resolve(path.dirname(currentFile), "..");
  const webDir = path.join(bridgeDir, "web");
  if (!existsSync(path.join(webDir, "package.json"))) return;
  if (!isWebDistStale(bridgeDir, webDir)) return;
  console.log("Bridge WebUI dist/ is missing or outdated; building with Vite…");
  const result = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["run", "build"],
    { cwd: webDir, stdio: "inherit" },
  );
  if (result.status !== 0) {
    console.warn(
      'Bridge WebUI auto-build failed. Run "npm run build:bridge-web" manually.',
    );
  }
}

export async function runBridgeCli(
  argv = process.argv.slice(2),
): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      bind: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "7420" },
      "allow-dir": { type: "string", multiple: true },
      "bridge-dir": { type: "string" },
      "sessions-dir": { type: "string" },
      "idle-ms": { type: "string" },
      extension: { type: "string", multiple: true },
      "image-model": { type: "string" },
      "allow-port-forward": { type: "boolean" },
      "port-forward-lan-address": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });

  if (values.help) {
    console.log(`Usage: npm run axiom:bridge -- [options]

Options:
  --bind <ipv4>        Loopback or private LAN IPv4 (default: 127.0.0.1; 0.0.0.0 forbidden)
  --port <port>        HTTP port (default: 7420)
  --allow-dir <path>   Authorized workspace directory (repeatable; default: cwd)
  --bridge-dir <path>  Private Unix Socket & devices directory (default: ~/.axiom/bridge)
  --sessions-dir <dir> SessionStore directory override
  --idle-ms <ms>       Idle timeout for headless spawned sessions (default: ${bridgeDefaults.headless.idleTimeoutMs})
  --extension <id>     Select enabled extensions for Bridge-started sessions (repeatable)
  --image-model <id>   Image model for the image-generation extension (default: gpt-image-2)
  --allow-port-forward  Enable port forwarding for Docker sessions started by this gateway
  --port-forward-lan-address <ipv4>  Authorize an exact LAN address for those Docker sessions
  -h, --help           Show help`);
    return;
  }

  ensureWebDistBuilt();
  const port = Number(values.port);
  const spawnIdleMs = values["idle-ms"] ? Number(values["idle-ms"]) : undefined;
  const server = new BridgeServer({
    bind: values.bind,
    port,
    allowedDirs: values["allow-dir"],
    bridgeDir: values["bridge-dir"],
    sessionsDir: values["sessions-dir"],
    spawnIdleMs,
    extensions: values.extension,
    imageModel: values["image-model"],
    allowPortForward: values["allow-port-forward"],
    portForwardLanAddress: values["port-forward-lan-address"],
  });

  const info = await server.start();

  console.log(`Axiom Bridge listening on ${info.url}`);
  console.log(`Authorized workspaces: ${server.hub.allowedDirs.join(", ")}`);
  console.log(`LAN pairing password: ${BRIDGE_PAIRING_CODE}`);
  console.log(`Connect a Mac TUI session with: npm run axiom -- --bridge`);

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.once("SIGINT", () => {
    void shutdown();
  });
  process.once("SIGTERM", () => {
    void shutdown();
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runBridgeCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
