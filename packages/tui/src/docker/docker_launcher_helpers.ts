import { execFile } from "node:child_process";
import { addAbortListener } from "node:events";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { PermissionMode } from "@axiom/core";
import { SessionStore } from "@axiom/harness";
import {
  dockerDefaults,
  providerDefaults,
  resolveModelApiKey,
  sessionDefaults,
  withoutModelApiKeys,
} from "@axiom/settings";
import { dockerGateway } from "./docker_model.ts";

const { imageTag, guestStateDir: guestState } = dockerDefaults;
const exec = promisify(execFile);

export interface DockerRemoteAttachment {
  interactive: boolean;
  signal: AbortSignal;
  attach: (connection: {
    output: Readable;
    errors: Readable;
    input: Writable;
    primary: string;
    translate: (line: string) => Promise<string>;
    resetMounts: () => Promise<void>;
  }) => () => void;
}

export interface DockerOptions {
  args: readonly string[];
  directories?: readonly string[];
  sessionsDir?: string;
  apiKey?: string;
  baseUrl?: string;
  modelTransport: "http" | "websocket";
  permission: PermissionMode;
  disableSudo?: boolean;
  allowPortForward?: boolean;
  portForwardLanAddress?: string;
  remote?: DockerRemoteAttachment;
}

export interface ProtectionMount {
  source: string;
  relative: string;
  readOnly: boolean;
}

export function inside(parent: string, entry: string): boolean {
  const relative = path.relative(parent, entry);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export function overlaps(first: string, second: string): boolean {
  return inside(first, second) || inside(second, first);
}

export function validateDockerScheduleScope(
  storage: string,
  sessionId: string,
  filePath: string,
): void {
  const invalid = () =>
    new Error("Schedule scope must match a Docker session transcript.");
  if (
    path.posix.dirname(filePath) !== guestState ||
    !filePath.endsWith(sessionDefaults.fileExt)
  )
    throw invalid();
  const hostFile = path.join(storage, path.posix.basename(filePath));
  try {
    const entry = lstatSync(hostFile);
    if (!entry.isFile() || entry.nlink !== 1) throw invalid();
    const fd = openSync(
      hostFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = fstatSync(fd);
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.dev !== entry.dev ||
        info.ino !== entry.ino
      )
        throw invalid();
      const headerBytes = Buffer.alloc(64 * 1024);
      let length = 0;
      while (length < headerBytes.length) {
        const read = readSync(
          fd,
          headerBytes,
          length,
          headerBytes.length - length,
          null,
        );
        if (read === 0) break;
        const newline = headerBytes
          .subarray(length, length + read)
          .indexOf(0x0a);
        if (newline >= 0) {
          const header = JSON.parse(
            headerBytes.toString("utf8", 0, length + newline),
          );
          if (
            header?.type === "session_header" &&
            header.version === sessionDefaults.version &&
            header.id === sessionId
          )
            return;
          break;
        }
        length += read;
      }
      throw invalid();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw invalid();
  }
}

export function resolveHostPath(base: string, input: string): string {
  const controls = /[\x00-\x1f\x7f-\x9f]|\p{Cf}/u;
  if (controls.test(input))
    throw new Error("The host path must contain only visible characters.");
  const expanded =
    input === "~"
      ? os.homedir()
      : input.startsWith("~/")
        ? path.join(os.homedir(), input.slice(2))
        : input;
  const resolved = realpathSync.native(path.resolve(base, expanded));
  if (controls.test(resolved))
    throw new Error("The host path must contain only visible characters.");
  return resolved;
}

export function bind(host: string, guest: string, readOnly = false): string[] {
  const fields = [
    "type=bind",
    `source=${host}`,
    `target=${guest}`,
    "bind-recursive=disabled",
  ];
  if (readOnly) fields.push("readonly");
  return [
    "--mount",
    fields.map((field) => `"${field.replaceAll('"', '""')}"`).join(","),
  ];
}

export function protectionMounts(
  plan: readonly ProtectionMount[] | undefined,
  guest: string,
): string[] {
  return (plan ?? []).flatMap(({ source, relative, readOnly }) =>
    bind(source, path.posix.join(guest, ...relative.split(path.sep)), readOnly),
  );
}

export async function dockerClient(signal?: AbortSignal) {
  const env = withoutModelApiKeys(process.env);
  const killSignal = signal ? "SIGKILL" : "SIGTERM";
  let endpoint = process.env.DOCKER_HOST;
  if (!endpoint || process.env.DOCKER_CONTEXT) {
    const { stdout } = await exec(
      "docker",
      ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
      {
        env,
        signal,
        killSignal,
        timeout: dockerDefaults.contextInspectTimeoutMs,
      },
    );
    endpoint = stdout.trim();
  }
  if (!endpoint.startsWith("unix://"))
    throw new Error(
      "Docker live mounts require a local Unix-socket Docker context.",
    );
  const socket = realpathSync.native(endpoint.slice("unix://".length));
  if (!statSync(socket).isSocket())
    throw new Error("The Docker context must point to a Unix socket.");
  const prefix = ["--host", endpoint];
  delete env.DOCKER_CONTEXT;
  delete env.DOCKER_HOST;
  return {
    prefix,
    env,
    socket,
    call: (args: string[], commandSignal?: AbortSignal) =>
      exec("docker", [...prefix, ...args], {
        env,
        signal: commandSignal,
        killSignal,
        timeout: dockerDefaults.commandTimeoutMs,
      }),
  };
}

export type DockerClient = Awaited<ReturnType<typeof dockerClient>>;

export async function inspectDockerImage(
  docker: DockerClient,
  options: {
    sudo: boolean;
    allowPortForward: boolean;
    remote?: DockerRemoteAttachment;
  },
): Promise<string> {
  const { sudo, allowPortForward, remote } = options;
  const imageFields = [
    "{{.Id}}",
    ...[
      "docker-terminal",
      "git-protection",
      "session-writer-lock",
      "docker-sudo",
      "docker-port-forward",
      ...(remote ? ["ssh-worker"] : []),
    ].map((label) => `{{index .Config.Labels "io.axiom.${label}"}}`),
  ];
  let metadata: string;
  try {
    metadata = (
      await docker.call(
        ["image", "inspect", "--format", imageFields.join(" "), imageTag],
        remote?.signal,
      )
    ).stdout.trim();
  } catch (error) {
    remote?.signal.throwIfAborted();
    throw new Error(
      `Docker image ${imageTag} is unavailable. Run npm run docker:build.`,
      { cause: error },
    );
  }
  const [
    image,
    terminalVersion,
    gitProtectionVersion,
    sessionLockVersion,
    sudoVersion,
    portForwardVersion,
    sshWorkerVersion,
  ] = metadata.split(" ");
  if (!image) throw new Error("Docker did not return a runtime image ID.");
  if (!/^sha256:[a-f0-9]{64}$/.test(image))
    throw new Error("Docker returned an invalid runtime image ID.");
  // An older mount helper would attach /connect directories without their Git protection.
  if (gitProtectionVersion !== "1")
    throw new Error(
      "The Docker image predates Git hook protection. Run npm run docker:build.",
    );
  if (terminalVersion !== dockerDefaults.terminal.protocolVersion) {
    throw new Error(
      "The Docker image uses an older terminal protocol. Run npm run docker:build.",
    );
  }
  if (sessionLockVersion !== "1")
    throw new Error(
      "The Docker image uses an older session lock. Run npm run docker:build.",
    );
  if (sudo && sudoVersion !== "1")
    throw new Error(
      "The Docker image does not support passwordless sudo. Run npm run docker:build.",
    );
  if (allowPortForward && portForwardVersion !== "1")
    throw new Error(
      "The Docker image does not support port forwarding. Run npm run docker:build.",
    );
  if (remote && sshWorkerVersion !== "1")
    throw new Error(
      "The Docker image does not support SSH attachment. Run npm run docker:build on the devbox.",
    );
  return image;
}

export function preflightRemoteResume(
  args: string[],
  storage: string,
  roots: readonly string[],
  permission: PermissionMode,
): string[] {
  const index = args.findLastIndex(
    (arg) => arg === "--resume" || arg.startsWith("--resume="),
  );
  if (index === -1) return args;
  const picker = args[index] === "--resume";
  const requested = args[index]!.slice("--resume=".length);
  if (!picker && (!requested || path.basename(requested) !== requested))
    throw new Error("SSH Docker resume requires a session ID or file name.");

  const model = args
    .findLast((arg) => arg.startsWith("--model="))
    ?.slice("--model=".length);
  const matching = SessionStore.list(storage, {
    includeDockerHistory: true,
  }).find(
    (session) =>
      session.permission === permission &&
      (model === undefined || session.modelId === model) &&
      session.connectedDirs.length === roots.length &&
      roots.every((root, i) => session.connectedDirs[i] === root) &&
      (picker ||
        session.id === requested ||
        path.basename(session.filePath) === requested),
  );
  if (!matching)
    throw new Error(
      "No saved Docker session matches the requested resume scope, including the connected directories, permission, and any explicit model.",
    );
  if (picker) return args;

  return args.with(index, `--resume=${path.basename(matching.filePath)}`);
}

export function localModelCredentials(apiKeyOption?: string, baseUrl?: string) {
  const apiKey = resolveModelApiKey(apiKeyOption);
  if (!apiKey)
    throw new Error(
      "Missing API key. Pass --api-key or set AXIOM_API_KEY / OPENAI_API_KEY.",
    );
  return {
    apiKey,
    gateway: dockerGateway(baseUrl ?? providerDefaults.baseUrl),
  };
}

export async function attachRemoteDocker(
  remote: DockerRemoteAttachment,
  connection: Parameters<DockerRemoteAttachment["attach"]>[0],
  closed: Promise<number>,
  stop: AbortController,
  terminate: (signal: AbortSignal) => Promise<unknown>,
): Promise<number> {
  let resolveAbort!: () => void;
  const aborted = new Promise<void>((resolve) => {
    resolveAbort = resolve;
  });
  const abortListener = addAbortListener(remote.signal, resolveAbort);
  let detach: (() => void) | undefined;
  try {
    remote.signal.throwIfAborted();
    detach = remote.attach(connection);
    await Promise.race([closed, aborted]);
    remote.signal.throwIfAborted();
    return await closed;
  } finally {
    abortListener[Symbol.dispose]();
    stop.abort();
    try {
      if (remote.signal.aborted) {
        const grace = dockerDefaults.startTimeoutMs;
        await Promise.race([
          Promise.allSettled([terminate(AbortSignal.timeout(grace)), closed]),
          delay(grace, undefined, { ref: false }),
        ]);
      }
    } finally {
      detach?.();
    }
  }
}
