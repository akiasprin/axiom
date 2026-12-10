import { homedir } from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { fileURLToPath } from "node:url";
import { isPermissionMode, resolvePermissions } from "@axiom/core";
import { supportsSandboxedCommands } from "@axiom/harness/tools";
import {
  cliDefaults,
  dockerDefaults,
  resolveConnectedDirs,
} from "@axiom/settings";
import { parseCliArgs } from "../app/args.ts";
import { main } from "../app/main.ts";
import { canonicalStoragePath } from "../app/schedule_host.ts";
import { runDocker } from "../docker/docker_launcher.ts";
import { dockerGateway } from "../docker/docker_model.ts";
import { relayDocker } from "./docker_relay.ts";
import {
  readStartupLine,
  SSH_HEARTBEAT,
  SSH_HEARTBEAT_INTERVAL_MS,
  SSH_PROTOCOL_VERSION,
  SSH_READY_TIMEOUT_MS,
  sshWorkerSettings,
  type SshLaunchRequest,
} from "./protocol.ts";

const maxFrameBytes = dockerDefaults.terminal.maxFrameChars * 4;
const hidden = /[\x00-\x1f\x7f-\x9f]|\p{Cf}/u;
const isDirectoryPath = (value: unknown): value is string =>
  typeof value === "string" &&
  path.posix.isAbsolute(value) &&
  !hidden.test(value);
const guestOptions = new Set([
  "prompt",
  "text",
  "skill",
  "allow-origin",
  "web-search",
  "browser",
  "browser-origin",
  "browser-allow-scripts",
  "no-browser-allow-scripts",
  "browser-ignore-https-errors",
  "extension",
  "image-model",
  "model",
  "no-images",
  "effort",
  "service-tier",
  "context-window",
  "max-input-tokens",
  "max-output-tokens",
  "no-server-compaction",
  "resume",
  "agent-slots",
  "no-graph-notify",
]);

function parseLaunch(line: string): SshLaunchRequest {
  const request = JSON.parse(line) as Partial<SshLaunchRequest> | null;
  if (request?.version !== SSH_PROTOCOL_VERSION)
    throw new Error(
      "Incompatible Axiom SSH protocol. Install matching client and devbox builds.",
    );
  if (
    (request.mode !== "sandbox" && request.mode !== "docker") ||
    typeof request.interactive !== "boolean" ||
    !isPermissionMode(request.permission) ||
    (request.modelTransport !== "http" &&
      request.modelTransport !== "websocket") ||
    (request.disableSudo !== undefined &&
      (request.mode !== "docker" ||
        typeof request.disableSudo !== "boolean")) ||
    !Array.isArray(request.args) ||
    request.args.some((arg) => typeof arg !== "string") ||
    !Array.isArray(request.directories) ||
    !request.directories.length ||
    !request.directories.every(isDirectoryPath) ||
    (request.sessionsDir !== undefined &&
      !isDirectoryPath(request.sessionsDir)) ||
    !request.workerEnv ||
    typeof request.workerEnv !== "object" ||
    Object.entries(request.workerEnv).some(
      ([key, value]) =>
        !sshWorkerSettings.includes(key) ||
        typeof value !== "string" ||
        value.includes("\x00"),
    )
  )
    throw new Error("Invalid SSH devbox launch request.");

  const { values, tokens, chooseResume, oneShotTokens } = parseCliArgs(
    request.args,
  );
  if (
    tokens.some(
      (token) => token.kind !== "option" || !guestOptions.has(token.name),
    )
  )
    throw new Error("Invalid option in the SSH devbox launch request.");
  if (
    values.resume !== undefined &&
    !chooseResume &&
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(values.resume)
  )
    throw new Error(
      "Use --resume with a session ID or file name on the devbox.",
    );
  if (chooseResume && (!request.interactive || oneShotTokens.length))
    throw new Error(
      "Use --resume with a session ID without an interactive terminal.",
    );
  if (request.baseUrl !== undefined) dockerGateway(request.baseUrl);
  return request as SshLaunchRequest;
}

function sshInput(onHeartbeat: () => void): Transform {
  const heartbeat = Buffer.from(SSH_HEARTBEAT);
  let fragments: Buffer[] = [];
  let length = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(
          start,
          newline === -1 ? chunk.length : newline,
        );
        length += part.length;
        if (length > maxFrameBytes) {
          done(new Error("SSH terminal input exceeded the frame size limit."));
          return;
        }
        fragments.push(part);
        if (newline === -1) break;
        const line = Buffer.concat(fragments, length);
        fragments = [];
        length = 0;
        if (line.equals(heartbeat)) onHeartbeat();
        else {
          this.push(line);
          this.push("\n");
        }
        start = newline + 1;
      }
      done();
    },
  });
}

function guardDevboxDirectory(
  sessionsDir: string,
): (directory: string) => void {
  const runtime = fileURLToPath(new URL("../../../../", import.meta.url));
  const protectedPaths = [
    runtime,
    sessionsDir,
    path.join(homedir(), ".axiom"),
    path.join(homedir(), ".ssh"),
  ].map(canonicalStoragePath);
  const inside = (root: string, file: string) => {
    const relative = path.relative(root, file);
    return (
      relative === "" ||
      (relative !== ".." &&
        !relative.startsWith("../") &&
        !path.isAbsolute(relative))
    );
  };
  return (directory) => {
    if (!isDirectoryPath(directory))
      throw new Error(
        "Remote project directories must use visible absolute paths.",
      );
    if (
      protectedPaths.some(
        (file) => inside(directory, file) || inside(file, directory),
      )
    )
      throw new Error(
        "The remote project directory overlaps the devbox runtime, SSH configuration, or private session storage.",
      );
  };
}

export async function runSshWorker(): Promise<void> {
  if (process.platform !== "linux")
    throw new Error("Axiom SSH requires a Linux devbox.");
  const request = parseLaunch(
    await readStartupLine(
      process.stdin,
      AbortSignal.timeout(SSH_READY_TIMEOUT_MS),
    ),
  );
  delete process.env.AXIOM_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.AXIOM_BASE_URL;
  Object.assign(process.env, request.workerEnv);

  const sessionsDir = canonicalStoragePath(
    request.sessionsDir ??
      path.join(homedir(), ".axiom", "ssh", request.mode, "sessions"),
  );
  const validateDirectory = guardDevboxDirectory(sessionsDir);
  const directories = resolveConnectedDirs(request.directories);
  for (const directory of directories) validateDirectory(directory);
  const controller = new AbortController();
  const { signal } = controller;
  let lease: NodeJS.Timeout | undefined;
  let forceExit: NodeJS.Timeout | undefined;
  const disconnect = () => {
    if (signal.aborted) return;
    if (request.mode === "sandbox") {
      forceExit = setTimeout(
        () => process.exit(129),
        cliDefaults.shutdownGraceMs + 2_000,
      ).unref();
    }
    controller.abort(new Error("SSH connection lost."));
  };
  const renew = () => {
    clearTimeout(lease);
    lease = setTimeout(disconnect, SSH_HEARTBEAT_INTERVAL_MS * 5);
  };
  const input = sshInput(renew);
  const signals = ["SIGHUP", "SIGTERM", "SIGINT"] as const;
  for (const name of signals) process.on(name, disconnect);
  process.stdin.once("end", disconnect).once("error", disconnect);
  process.stdout.on("error", disconnect);
  process.stderr.on("error", disconnect);
  input.once("error", disconnect);
  process.stdin.pipe(input);
  renew();
  const ready = (workspace: string) => {
    signal.throwIfAborted();
    process.stdout.write(
      JSON.stringify({
        version: SSH_PROTOCOL_VERSION,
        mode: request.mode,
        permission: request.permission,
        workspace,
      }) + "\n",
    );
  };

  try {
    if (request.mode === "docker") {
      let pipedMountFailed = false;
      const code = await runDocker({
        ...request,
        directories,
        sessionsDir,
        remote: {
          interactive: request.interactive,
          signal,
          attach: (connection) => {
            ready(connection.primary);
            return relayDocker(input, connection, signal, validateDirectory, {
              onPipedMountFailure: () => {
                pipedMountFailed = true;
              },
            });
          },
        },
      });
      if (signal.aborted) process.exitCode = 129;
      else if (code !== 0 || pipedMountFailed) process.exitCode = code || 1;
      return;
    }
    if (
      !resolvePermissions(request.permission).bypassSandbox &&
      !supportsSandboxedCommands()
    )
      throw new Error(
        "The devbox Bubblewrap sandbox is unavailable. Install bubblewrap and enable its required user namespaces.",
      );
    process.chdir(directories[0]!);
    ready(directories[0]!);
    await main(
      [
        ...request.args,
        ...directories.map((directory) => `--connect=${directory}`),
        `--sessions-dir=${sessionsDir}`,
        `--permission=${request.permission}`,
        `--model-transport=${request.modelTransport}`,
        ...(request.baseUrl === undefined
          ? []
          : [`--base-url=${request.baseUrl}`]),
      ],
      { input, interactive: request.interactive, signal, validateDirectory },
    );
    if (signal.aborted) process.exitCode = 129;
  } catch (error) {
    if (!signal.aborted) throw error;
    process.exitCode = 129;
  } finally {
    clearTimeout(lease);
    clearTimeout(forceExit);
    for (const name of signals) process.off(name, disconnect);
    process.stdin.unpipe(input).pause();
    process.stdin.off("end", disconnect).off("error", disconnect);
    process.stdout.off("error", disconnect);
    process.stderr.off("error", disconnect);
    input.destroy();
  }
}
