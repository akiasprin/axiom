import { type ChildProcess, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { resolvePermissions } from "@axiom/core";
import { resolveSessionsDir, syncPreferredModelToDir } from "@axiom/harness";
import {
  dockerDefaults,
  dockerWorkspaceAlias,
  networkAllowlistsEnv,
} from "@axiom/settings";
import {
  canonicalStoragePath,
  ScheduleHost,
  scheduleStorageDirectory,
} from "../app/schedule_host.ts";
import {
  ensureBridgeDirectories,
  rememberDockerWorkspace,
} from "../../../bridge/src/protocol.ts";
import {
  connectDockerAttachHost,
  connectDockerPipe,
  connectDockerTerminal,
} from "./docker_terminal.ts";
import { createDockerModelHost } from "./docker_model.ts";
import {
  createDockerPortHost,
  validatePortLanAddress,
} from "./docker_ports.ts";
import {
  containerGitConfig,
  planGitProtection,
  projectedGitPointer,
} from "./git_protection.ts";
import { prepareGitChange } from "./git_change_host.ts";
import {
  attachRemoteDocker,
  bind,
  dockerClient,
  inside,
  inspectDockerImage,
  localModelCredentials,
  overlaps,
  preflightRemoteResume,
  protectionMounts,
  resolveHostPath,
  validateDockerScheduleScope,
  type DockerOptions,
  type ProtectionMount,
} from "./docker_launcher_helpers.ts";

export {
  validateDockerScheduleScope,
  type DockerOptions,
  type DockerRemoteAttachment,
} from "./docker_launcher_helpers.ts";

const { guestStateDir: guestState } = dockerDefaults;
const liveRoot = "/axiom-connected";
const forwardedEnv = [
  "AXIOM_MODEL",
  "AXIOM_EFFORT",
  "AXIOM_SERVICE_TIER",
  "AXIOM_CONTEXT_WINDOW",
  "AXIOM_MAX_INPUT_TOKENS",
  "AXIOM_MAX_OUTPUT_TOKENS",
  networkAllowlistsEnv,
];

export async function runDocker(options: DockerOptions): Promise<number> {
  let pointerDirectory: string | undefined;
  const projectedFiles = new Map<string, string>();
  try {
    return await launchDocker(
      options,
      () => pointerDirectory,
      (storage, contents) => {
        const existing = projectedFiles.get(contents);
        if (existing) return existing;
        // Keep guest copies outside both the workspace and the writable session storage mount.
        pointerDirectory ??= mkdtempSync(
          path.join(path.dirname(storage), ".axiom-git-pointers-"),
        );
        const file = path.join(pointerDirectory, String(projectedFiles.size));
        writeFileSync(file, contents, { flag: "wx", mode: 0o644 });
        projectedFiles.set(contents, file);
        return file;
      },
    );
  } finally {
    if (pointerDirectory)
      rmSync(pointerDirectory, { recursive: true, force: true });
  }
}

async function launchDocker(
  options: DockerOptions,
  pointerDirectory: () => string | undefined,
  writePointer: (storage: string, contents: string) => string,
): Promise<number> {
  const remote = options.remote;
  remote?.signal.throwIfAborted();
  const { fileAccess } = resolvePermissions(options.permission);
  const sudo = fileAccess === "read-write" && !options.disableSudo;
  const allowPortForward = Boolean(!remote && options.allowPortForward);
  if (!remote && options.portForwardLanAddress !== undefined) {
    if (!allowPortForward)
      throw new Error(
        "--port-forward-lan-address requires --allow-port-forward.",
      );
    validatePortLanAddress(options.portForwardLanAddress);
  }
  const bridgeHeadless = !remote && options.args.includes("--bridge-headless");
  const interactive =
    remote?.interactive ??
    (!bridgeHeadless &&
      Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
      !options.args.some((arg) => /^--(?:prompt|text|image)=/.test(arg)));
  const showMountNotices = !remote && !interactive && !bridgeHeadless;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!uid || gid === undefined)
    throw new Error(
      "Start Docker mode from a non-root macOS or Linux account.",
    );
  const configuredBase =
    options.baseUrl ?? (remote ? undefined : process.env.AXIOM_BASE_URL);
  const attachment = remote
    ? { remote }
    : { model: localModelCredentials(options.apiKey, configuredBase) };
  const docker = await dockerClient(remote?.signal);
  remote?.signal.throwIfAborted();
  const image = await inspectDockerImage(docker, {
    sudo,
    allowPortForward,
    remote,
  });

  const defaultState = path.join(os.homedir(), dockerDefaults.hostSessionsDir);
  const state = path.resolve(options.sessionsDir ?? defaultState);
  const storage = canonicalStoragePath(state);
  const reservedPaths = [storage, docker.socket];
  if (remote) {
    const nativeStorage = canonicalStoragePath(resolveSessionsDir());
    if (overlaps(storage, nativeStorage))
      throw new Error(
        "Docker session storage overlaps native session storage.",
      );
    reservedPaths.push(
      nativeStorage,
      canonicalStoragePath(defaultState),
      canonicalStoragePath(path.join(os.homedir(), ".axiom")),
    );
  }
  const scheduleDirectory = canonicalStoragePath(scheduleStorageDirectory());
  if (overlaps(storage, scheduleDirectory))
    throw new Error("Docker session storage overlaps host schedule storage.");
  mkdirSync(storage, { mode: 0o700, recursive: true });
  const scratch = path.join(storage, ".scratch");
  mkdirSync(scratch, { mode: 0o700, recursive: true });
  if (realpathSync.native(scratch) !== scratch)
    throw new Error(
      "Docker scratch storage must be a directory inside session storage.",
    );
  const requested = options.directories?.length
    ? options.directories
    : [process.cwd()];
  const checkDirectory = (base: string, input: string) => {
    const host = resolveHostPath(base, input);
    if (!statSync(host).isDirectory())
      throw new Error("The host path must be a directory.");
    if (
      [...reservedPaths, pointerDirectory()].some(
        (reserved) => reserved && overlaps(host, reserved),
      )
    ) {
      throw new Error(
        "The directory overlaps Docker control or Axiom session storage.",
      );
    }
    if (overlaps(host, scheduleDirectory))
      throw new Error("The directory overlaps host schedule storage.");
    return host;
  };
  const initial = new Map(
    requested.map((input) => {
      const host = checkDirectory(process.cwd(), input);
      return [
        host,
        `${dockerDefaults.guestWorkspaceRoot}/${dockerWorkspaceAlias(host)}`,
      ];
    }),
  );
  if (!remote) {
    try {
      const bridgeDirs = ensureBridgeDirectories();
      for (const host of initial.keys())
        rememberDockerWorkspace(bridgeDirs, host);
    } catch {
      /* Best-effort workspace alias mapping for host-side --resume. */
    }
  }
  const [primary, guestCwd] = initial.entries().next().value!;
  let guestArgs = options.args.map((arg) => {
    if (!remote && arg.startsWith("--resume=")) {
      const session = arg.slice("--resume=".length);
      if (path.isAbsolute(session)) {
        try {
          if (realpathSync.native(path.dirname(session)) === storage)
            return `--resume=${path.basename(session)}`;
        } catch {
          // An absolute guest path need not exist on the host.
        }
      }
    }
    if (!arg.startsWith("--image=")) return arg;
    const imagePath = resolveHostPath(primary, arg.slice("--image=".length));
    for (const [host, guest] of initial)
      if (inside(host, imagePath))
        return `--image=${path.posix.join(guest, path.relative(host, imagePath))}`;
    throw new Error("Prompt images must be inside a connected host directory.");
  });
  if (remote)
    guestArgs = preflightRemoteResume(
      guestArgs,
      storage,
      [...initial.values()],
      options.permission,
    );
  const env = docker.env;
  const planProtection = (connections: ReadonlyMap<string, string>) => {
    const mounts = new Map<string, ProtectionMount[]>();
    if (fileAccess === "read-only") return mounts;
    const { plans, created, pointers } = planGitProtection([
      ...connections.keys(),
    ]);
    if (showMountNotices)
      for (const entry of created)
        process.stderr.write(
          `Created ${entry} so Docker mode can keep it read-only.\n`,
        );
    for (const [host, plan] of plans) {
      const writable = plan.pinned.map((entry) => ({
        source: entry,
        relative: path.relative(host, entry),
        readOnly: false,
      }));
      const readonly = plan.readOnly.map((entry) => {
        const pointer = pointers.get(entry);
        const projected =
          pointer && projectedGitPointer(entry, pointer, host, connections);
        return {
          source:
            projected === undefined ? entry : writePointer(storage, projected),
          relative: path.relative(host, entry),
          readOnly: true,
        };
      });
      // Parents before children, so each nested mount lands inside the one above it.
      mounts.set(
        host,
        [...writable, ...readonly].sort(
          (a, b) =>
            a.relative.split(path.sep).length -
              b.relative.split(path.sep).length ||
            a.relative.localeCompare(b.relative),
        ),
      );
    }
    return mounts;
  };
  const installedProtection = planProtection(initial);
  if (!remote && !options.sessionsDir) {
    syncPreferredModelToDir(storage);
  }
  // Identity for commits in the container; read by Git as its system-level configuration.
  writeFileSync(
    path.join(storage, ".docker-gitconfig"),
    containerGitConfig(primary),
    { mode: 0o644 },
  );
  const create = [
    "create",
    "--interactive",
    "--init",
    ...(fileAccess === "read-only" ? ["--read-only"] : []),
    "--user",
    sudo ? "0:0" : `${uid}:${gid}`,
    ...(sudo ? [] : ["--cap-drop", "ALL"]),
    "--security-opt",
    sudo ? "no-new-privileges=false" : "no-new-privileges",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,exec,mode=1777",
    "--tmpfs",
    `${liveRoot}:rw,nosuid,nodev,mode=0755`,
    ...[...initial].flatMap(([host, guest]) => [
      ...bind(host, guest, fileAccess === "read-only"),
      ...protectionMounts(installedProtection.get(host), guest),
    ]),
    ...bind(storage, guestState),
    "--workdir",
    guestCwd,
    "--env",
    "HOME=/tmp",
    "--env",
    `AXIOM_TEMP_PARENT_DIR=${guestState}/.scratch`,
    "--env",
    `HF_HOME=${guestState}/.huggingface`,
    "--env",
    `GIT_CONFIG_SYSTEM=${guestState}/.docker-gitconfig`,
    ...forwardedEnv
      .filter((key) => env[key] !== undefined)
      .flatMap((key) => ["--env", key]),
    ...(options.baseUrl === undefined && configuredBase !== undefined
      ? ["--env", "AXIOM_DOCKER_BASE_FROM_ENV=1"]
      : []),
    // SIGUSR1 would open the inspector, which any command running as the same user could signal and then
    // use to read the terminal channel's key from the agent process.
    "--entrypoint",
    sudo ? "/usr/local/bin/axiom-sudo-entrypoint" : "node",
    image,
    ...(sudo ? [String(uid), String(gid), "node"] : []),
    "--disable-sigusr1",
    "--experimental-strip-types",
    "/opt/axiom/packages/tui/src/cli.ts",
    "--docker-transport",
    ...(remote ? ["--ssh-container"] : []),
    ...(allowPortForward ? ["--docker-port-forward"] : []),
    `--model-transport=${options.modelTransport}`,
    ...(interactive || bridgeHeadless ? ["--docker-terminal"] : []),
    ...(configuredBase === undefined ? [] : [`--base-url=${configuredBase}`]),
    `--sessions-dir=${guestState}`,
    `--permission=${options.permission}`,
    ...[...initial.values()].map((guest) => `--connect=${guest}`),
    ...guestArgs,
  ];
  remote?.signal.throwIfAborted();
  // Collect the owned container ID even if the SSH lease ends during create.
  const { stdout } = await docker.call(create);
  const id = stdout.trim();
  if (!/^[a-f0-9]{64}$/.test(id))
    throw new Error("Docker returned an invalid container ID.");

  const stop = new AbortController();
  const mounted = new Map<string, string>();
  const helper = [
    "run",
    "--rm",
    "--pull",
    "never",
    "--network",
    "none",
    "--read-only",
    "--user",
    "0:0",
    "--cap-drop",
    "ALL",
    "--cap-add",
    "SYS_ADMIN",
    "--cap-add",
    "SYS_CHROOT",
    "--cap-add",
    "SYS_PTRACE",
    "--security-opt",
    "no-new-privileges",
    `--pid=container:${id}`,
  ];
  const changeMount = (
    alias: string,
    source?: string,
    plan?: readonly ProtectionMount[],
  ) =>
    docker.call(
      [
        ...helper,
        ...(source === undefined
          ? []
          : [
              ...bind(source, "/source", fileAccess === "read-only"),
              ...protectionMounts(plan, "/source"),
            ]),
        "--entrypoint",
        "/usr/local/bin/axiom-live-mount",
        image,
        source === undefined ? "detach" : fileAccess,
        alias,
      ],
      stop.signal,
    );

  let started = false;
  const waitForStart = async () => {
    if (started) return;
    const deadline = Date.now() + dockerDefaults.startTimeoutMs;
    while (Date.now() < deadline) {
      const state = (
        await docker.call(
          ["inspect", "--format", "{{.State.Running}}", id],
          stop.signal,
        )
      ).stdout.trim();
      if (state === "true") {
        started = true;
        return;
      }
      await delay(dockerDefaults.startPollIntervalMs, undefined, {
        signal: stop.signal,
      });
    }
    throw new Error("The Axiom Docker container is not running.");
  };

  const resetMounts = async () => {
    const detached: Array<[string, string]> = [];
    try {
      for (const [host, alias] of mounted) {
        await changeMount(alias);
        detached.push([host, alias]);
        mounted.delete(host);
      }
    } catch (error) {
      const repaired = await Promise.allSettled(
        detached.map(async ([host, alias]) => {
          await changeMount(alias, host, installedProtection.get(host));
          mounted.set(host, alias);
        }),
      );
      if (repaired.some(({ status }) => status === "rejected")) {
        throw new Error(
          "Could not restore all previous mounts after detaching failed. Use /connect to restore the missing directories.",
          { cause: error },
        );
      }
      throw error;
    }
    for (const [host] of detached) installedProtection.delete(host);
  };

  // Only attachment input may authorize a host path for a new mount.
  const translate = async (line: string): Promise<string> => {
    const input = line.trim();
    const command = /^\/connect\s+(.+)$/.exec(input);
    if (!command) return line;
    const host = checkDirectory(
      primary,
      command[1]!.replace(/^(["'])([\s\S]*)\1$/, "$2"),
    );
    const existing = initial.get(host);
    if (existing) return `/connect ${existing}`;
    const alias = dockerWorkspaceAlias(host);
    const guest = `${liveRoot}/${alias}`;
    if (!mounted.has(host)) {
      await waitForStart();
      const connections = new Map(initial);
      for (const [source, mountedAlias] of mounted)
        connections.set(source, `${liveRoot}/${mountedAlias}`);
      const nextProtection = planProtection(
        new Map([...connections, [host, guest]]),
      );
      for (const source of connections.keys()) {
        const installed = new Set(
          (installedProtection.get(source) ?? []).map((mount) =>
            JSON.stringify(mount),
          ),
        );
        if (
          nextProtection
            .get(source)
            ?.some((mount) => !installed.has(JSON.stringify(mount)))
        ) {
          throw new Error(
            `Connecting ${host} requires new Git protection in ${source}, which is already mounted. Restart Docker mode with both directories connected.`,
          );
        }
      }
      const plan = nextProtection.get(host);
      await changeMount(alias, host, plan);
      if (plan) installedProtection.set(host, plan);
      mounted.set(host, alias);
    }
    if (showMountNotices) process.stderr.write(`Mounted ${host} at ${guest}\n`);
    return `/connect ${guest}`;
  };

  const attachLocal = async (
    child: ChildProcess,
    closed: Promise<number>,
    { apiKey, gateway }: ReturnType<typeof localModelCredentials>,
  ) => {
    const stdin = child.stdin!;
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    const handlers = signals.map(
      (signal) =>
        [
          signal,
          () => {
            void docker
              .call(["kill", `--signal=${signal}`, id])
              .catch(() => {});
          },
        ] as const,
    );
    for (const [signal, handler] of handlers) process.on(signal, handler);
    const input =
      interactive || bridgeHeadless
        ? undefined
        : readline.createInterface({
            input: process.stdin,
            terminal: false,
            crlfDelay: Infinity,
          });
    const model = createDockerModelHost(
      gateway,
      apiKey,
      options.modelTransport === "websocket",
    );
    const ports = allowPortForward
      ? createDockerPortHost(
          (protocol, port) =>
            spawn(
              "docker",
              [
                ...docker.prefix,
                "exec",
                "-i",
                "--user",
                `${uid}:${gid}`,
                id,
                "node",
                "--disable-sigusr1",
                "--experimental-strip-types",
                "/opt/axiom/packages/tui/src/docker/docker_port_relay.ts",
                protocol,
                String(port),
              ],
              { env: docker.env, stdio: "pipe" },
            ),
          options.portForwardLanAddress,
        )
      : undefined;
    const prepareHostGitChange = (change: unknown) =>
      prepareGitChange(
        change,
        [
          ...initial,
          ...[...mounted].map(
            ([host, alias]) => [host, `${liveRoot}/${alias}`] as const,
          ),
        ],
        fileAccess,
      );
    const createHostSchedules = (onDue: (sessionId: string) => void) =>
      new ScheduleHost({
        directory: scheduleDirectory,
        validateScope: (sessionId, filePath) =>
          validateDockerScheduleScope(storage, sessionId, filePath),
        onDue,
        onError: (error) =>
          process.stderr.write(`Scheduling error: ${String(error)}\n`),
      });
    const hostWorkspace = {
      directory: primary,
      permission: options.permission,
    };
    const closeTerminal = interactive
      ? connectDockerTerminal(
          child.stdout!,
          child.stderr!,
          stdin,
          path.basename(primary) || primary,
          translate,
          model,
          prepareHostGitChange,
          undefined,
          hostWorkspace,
          ports,
          resetMounts,
          createHostSchedules,
        )
      : bridgeHeadless
        ? connectDockerAttachHost(
            child.stdout!,
            child.stderr!,
            stdin,
            path.basename(primary) || primary,
            translate,
            model,
            prepareHostGitChange,
            hostWorkspace,
            ports,
            resetMounts,
            createHostSchedules,
          )
        : undefined;
    const pipe =
      interactive || bridgeHeadless
        ? undefined
        : connectDockerPipe(
            child.stdout!,
            stdin,
            model,
            undefined,
            { ...hostWorkspace, prepareGitChange: prepareHostGitChange },
            ports,
            resetMounts,
          );
    let inputFailed = false;
    const forward =
      input && pipe
        ? (async () => {
            try {
              for await (const line of input) {
                if (stop.signal.aborted) break;
                let output: string;
                try {
                  output = await translate(line);
                } catch (error) {
                  if (stop.signal.aborted) break;
                  const err = error as Error & { stderr?: string };
                  process.stderr.write(
                    `Docker connection failed: ${err.stderr?.trim() || err.message}\n`,
                  );
                  inputFailed = true;
                  break;
                }
                await pipe.writeLine(output, stop.signal);
              }
            } finally {
              if (!stop.signal.aborted) pipe.finishInput();
            }
          })()
        : undefined;
    try {
      if (forward) await Promise.race([closed, forward]);
      const code = await closed;
      return code || (inputFailed ? 1 : 0);
    } finally {
      stop.abort();
      closeTerminal?.();
      pipe?.close();
      input?.close();
      stdin.end();
      await ports?.close();
      await forward?.catch(() => {});
      for (const [signal, handler] of handlers) process.off(signal, handler);
    }
  };

  let child: ChildProcess | undefined;
  try {
    remote?.signal.throwIfAborted();
    const attached = spawn(
      "docker",
      [...docker.prefix, "start", "--attach", "--interactive", id],
      {
        env,
        stdio: [
          "pipe",
          "pipe",
          remote || interactive || bridgeHeadless ? "pipe" : "inherit",
        ],
        detached: true,
      },
    );
    child = attached;
    const stdin = attached.stdin!;
    stdin.on("error", () => {});
    const closed = new Promise<number>((resolve, reject) => {
      attached.once("error", reject);
      attached.once("close", (code) => resolve(code ?? 1));
    });
    // Attachment setup can fail before it starts waiting for the child.
    void closed.catch(() => {});
    if (attachment.remote) {
      return await attachRemoteDocker(
        attachment.remote,
        {
          output: attached.stdout!,
          errors: attached.stderr!,
          input: stdin,
          primary,
          translate,
          resetMounts,
        },
        closed,
        stop,
        (signal) => docker.call(["kill", "--signal=SIGTERM", id], signal),
      );
    }
    return await attachLocal(attached, closed, attachment.model);
  } finally {
    stop.abort();
    await docker.call(["rm", "--force", id]).catch(() => {});
    if (remote && child?.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  }
}
