import { spawn } from "node:child_process";
import { constants } from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import { resolvePermissions } from "@axiom/core";
import {
  providerDefaults,
  resolveModelApiKey,
  withoutModelApiKeys,
} from "@axiom/settings";
import {
  createDockerModelHost,
  dockerGateway,
} from "../docker/docker_model.ts";
import {
  connectDockerPipe,
  connectDockerTerminal,
} from "../docker/docker_terminal.ts";
import {
  readStartupLine,
  SSH_HEARTBEAT,
  SSH_HEARTBEAT_INTERVAL_MS,
  SSH_PROTOCOL_VERSION,
  SSH_READY_TIMEOUT_MS,
  sshDisplayText,
  sshWorkerSettings,
  type SshLaunchRequest,
} from "./protocol.ts";

type SshOptions = {
  args: string[];
  directories: readonly string[] | undefined;
  sessionsDir?: string;
  apiKey?: string;
  baseUrl?: string;
  modelTransport: "http" | "websocket";
  permission: SshLaunchRequest["permission"];
  docker?: boolean;
  disableSudo?: boolean;
};

const sshOptions = [
  "-T",
  "-a",
  "-x",
  "-S",
  "none",
  ...[
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    "NoHostAuthenticationForLocalhost=no",
    "VerifyHostKeyDNS=no",
    "ClearAllForwardings=yes",
    "Tunnel=no",
    "GSSAPIDelegateCredentials=no",
    "PermitLocalCommand=no",
    "RemoteCommand=none",
    "EscapeChar=none",
    "SessionType=default",
    "StdinNull=no",
    "ForkAfterAuthentication=no",
    "ServerAliveInterval=15",
    "ServerAliveCountMax=3",
  ].flatMap((option) => ["-o", option]),
];

function absoluteDirectory(directory: string): boolean {
  return (
    path.posix.isAbsolute(directory) &&
    !/[\x00-\x1f\x7f-\x9f]|\p{Cf}/u.test(directory)
  );
}

function readyWorkspace(line: string, request: SshLaunchRequest): string {
  let ready: {
    version?: number;
    mode?: string;
    permission?: string;
    workspace?: string;
  } | null;
  try {
    ready = JSON.parse(line);
  } catch {
    throw new Error("Invalid SSH worker readiness message.");
  }
  if (
    ready?.version !== SSH_PROTOCOL_VERSION ||
    ready.mode !== request.mode ||
    typeof ready.workspace !== "string" ||
    ready.workspace.length === 0
  ) {
    throw new Error(
      "SSH worker readiness does not match the requested protocol version or mode.",
    );
  }
  // Legacy workers did not echo the permission and only supported the original two modes.
  if (
    (ready.permission !== undefined ||
      resolvePermissions(request.permission).bypassSandbox) &&
    ready.permission !== request.permission
  )
    throw new Error(
      "SSH worker readiness does not match the requested permission.",
    );
  return sshDisplayText(ready.workspace).replace(/[\n\t]/g, " ");
}

function displayPlain(source: Readable, destination: Writable) {
  let waiting = false;
  const resume = () => {
    waiting = false;
    source.resume();
  };
  return {
    write(text: string): boolean {
      const safe = sshDisplayText(text);
      if (!safe || destination.write(safe)) return true;
      if (!waiting) {
        waiting = true;
        source.pause();
        destination.once("drain", resume);
      }
      return false;
    },
    close() {
      destination.off("drain", resume);
    },
  };
}

export async function runSsh(
  host: string,
  options: SshOptions,
): Promise<number> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host)) {
    throw new Error("--ssh requires a safe OpenSSH host alias.");
  }
  if (
    !options.directories?.length ||
    !options.directories.every(absoluteDirectory)
  ) {
    throw new Error(
      "--ssh requires explicit absolute Linux directory paths in --connect.",
    );
  }
  if (
    options.sessionsDir !== undefined &&
    !absoluteDirectory(options.sessionsDir)
  ) {
    throw new Error(
      "--sessions-dir must be an absolute Linux directory path in SSH mode.",
    );
  }
  if (options.args.some((arg) => /^--api-key(?:=|$)/.test(arg))) {
    throw new Error("Pass the SSH launcher API key as a local option.");
  }
  const apiKey = resolveModelApiKey(options.apiKey);
  if (!apiKey) {
    throw new Error(
      "Missing API key. Pass --api-key or set AXIOM_API_KEY / OPENAI_API_KEY.",
    );
  }
  const baseUrl = options.baseUrl ?? process.env.AXIOM_BASE_URL;
  const gateway = dockerGateway(baseUrl ?? providerDefaults.baseUrl);
  const env = withoutModelApiKeys(process.env);
  const workerEnv: Record<string, string> = {};
  for (const key of sshWorkerSettings) {
    const value = env[key];
    if (value !== undefined) workerEnv[key] = value;
    delete env[key];
  }
  delete env.AXIOM_BASE_URL;

  const oneShot = options.args.some((arg) =>
    /^(?:--(?:prompt|text|image)(?:=|$)|-p)/.test(arg),
  );
  const interactive =
    Boolean(process.stdin.isTTY && process.stdout.isTTY) && !oneShot;
  const request: SshLaunchRequest = {
    version: SSH_PROTOCOL_VERSION,
    mode: options.docker ? "docker" : "sandbox",
    interactive,
    args: options.args,
    directories: [...options.directories],
    sessionsDir: options.sessionsDir,
    baseUrl,
    modelTransport: options.modelTransport,
    permission: options.permission,
    disableSudo: options.docker ? options.disableSudo : undefined,
    workerEnv,
  };
  const modeLabel =
    request.mode === "docker"
      ? "SSH + Docker"
      : resolvePermissions(request.permission).bypassSandbox
        ? "SSH devbox"
        : "SSH sandbox";

  const child = spawn(
    "ssh",
    [...sshOptions, "--", host, "axiom --ssh-worker"],
    {
      env,
      detached: true,
      windowsHide: true,
      stdio: "pipe",
    },
  );
  const { stdin, stdout, stderr } = child;
  const stop = new AbortController();
  const fail = (error: Error) => stop.abort(error);
  let interrupted: NodeJS.Signals | undefined;
  const signals = (["SIGHUP", "SIGINT", "SIGTERM"] as const).map((signal) => {
    const handler = () => {
      interrupted ??= signal;
      fail(new Error(`SSH session interrupted by ${signal}.`));
    };
    process.on(signal, handler);
    return { signal, handler };
  });
  const closed = new Promise<number>((resolve) => {
    child.once("close", (code, signal) => {
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
  const stopped = new Promise<never>((_resolve, reject) => {
    stop.signal.addEventListener("abort", () => reject(stop.signal.reason), {
      once: true,
    });
  });
  child.on("error", (error) => {
    fail(
      new Error(`Could not start OpenSSH: ${sshDisplayText(error.message)}`, {
        cause: error,
      }),
    );
  });
  stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") fail(error);
  });
  stdout.on("error", fail);
  stderr.on("error", fail);
  process.stdout.on("error", fail);
  process.stderr.on("error", fail);

  const display = displayPlain(stdout, process.stdout);
  const diagnostics = displayPlain(stderr, process.stderr);
  stderr.setEncoding("utf8").on("data", diagnostics.write);
  const heartbeat = setInterval(() => {
    if (!stdin.destroyed && !stdin.writableEnded && !stdin.writableNeedDrain) {
      stdin.write(`${SSH_HEARTBEAT}\n`);
    }
  }, SSH_HEARTBEAT_INTERVAL_MS).unref();
  const readyTimer = setTimeout(() => {
    fail(
      new Error(
        `Timed out waiting for the SSH worker on ${host} to become ready.`,
      ),
    );
  }, SSH_READY_TIMEOUT_MS).unref();

  const model = createDockerModelHost(
    gateway,
    apiKey,
    options.modelTransport === "websocket",
  );
  let ready = false;
  let closeTerminal: (() => void) | undefined;
  let pipe: ReturnType<typeof connectDockerPipe> | undefined;
  let localInput: readline.Interface | undefined;
  let forward: Promise<void> | undefined;
  const run = async () => {
    stdin.write(`${JSON.stringify(request)}\n`);
    let line: string;
    try {
      line = await readStartupLine(stdout, stop.signal);
    } catch (error) {
      if (stop.signal.aborted || !(stdout.readableEnded || stdout.destroyed))
        throw error;
      const code = await closed;
      if (code !== 0) return code;
      throw new Error("SSH worker exited before reporting readiness.");
    }
    const workspace = readyWorkspace(line, request);
    ready = true;
    clearTimeout(readyTimer);
    if (interactive) {
      stderr.off("data", diagnostics.write);
      diagnostics.close();
      closeTerminal = connectDockerTerminal(
        stdout,
        stderr,
        stdin,
        `${host}:${workspace} (${modeLabel})`,
        async (line) => line,
        model,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      );
    } else {
      const connection = connectDockerPipe(
        stdout,
        stdin,
        model,
        display.write,
        undefined,
        undefined,
        undefined,
        true,
      );
      pipe = connection;
      if (oneShot) connection.finishInput();
      else {
        const lines = readline.createInterface({
          input: process.stdin,
          terminal: false,
          crlfDelay: Infinity,
        });
        localInput = lines;
        forward = (async () => {
          for await (const line of lines) {
            if (stop.signal.aborted) return;
            await connection.writeLine(line, stop.signal);
          }
          if (!stop.signal.aborted) connection.finishInput();
        })();
        await Promise.race([closed, forward]);
      }
    }
    return await closed;
  };

  try {
    const code = await Promise.race([run(), stopped]);
    if (code === 255) {
      process.stderr.write(
        `SSH connection to ${host} ${ready ? "was lost" : "failed"} (${modeLabel}, exit 255).\n`,
      );
    }
    return code;
  } catch (error) {
    if (interrupted) return 128 + constants.signals[interrupted];
    throw error;
  } finally {
    clearInterval(heartbeat);
    clearTimeout(readyTimer);
    stop.abort();
    localInput?.close();
    pipe?.close();
    closeTerminal?.();
    model.close();
    stdin.end();
    if (child.pid && child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    const forceClose = setTimeout(() => {
      if (child.pid && child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      stdout.destroy();
      stderr.destroy();
    }, 1_000).unref();
    await closed;
    clearTimeout(forceClose);
    await forward?.catch(() => {});
    display.close();
    diagnostics.close();
    process.stdout.off("error", fail);
    process.stderr.off("error", fail);
    for (const { signal, handler } of signals) process.off(signal, handler);
  }
}
