import path from "node:path";
import readline from "node:readline/promises";
import {
  isPermissionMode,
  permissionModes,
  type ServerToolDefinition,
} from "@axiom/core";
import { loadBuiltinSkills, resolveSkill } from "@axiom/harness";
import { resolveConnectedDirs, toolDefaults } from "@axiom/settings";
import { runDocker } from "../docker/docker_launcher.ts";
import { selectSession } from "../terminal/session_ui.ts";
import { terminalText } from "../terminal/tool_activity.ts";
import { dockerGuestArgs, parseCliArgs, printHelp } from "./args.ts";
import {
  formatResumableSessionBadge,
  listResumableSessions,
  resolveColdDockerResume,
  resolveDockerSessionHostDirs,
  tryAttachResume,
  type ResumableSessionItem,
} from "./attach_resume.ts";
import {
  canonicalStoragePath,
  scheduleStorageDirectory,
} from "./schedule_host.ts";
import type { LaunchConfig, SshSandbox } from "./main_types.ts";

/** Validate that input/output token limits do not exceed the context window. */
export function validateTokenLimits(
  contextWindowTokens: number | undefined,
  maxInputTokens: number | undefined,
  maxOutputTokens: number | undefined,
): void {
  if (
    contextWindowTokens &&
    maxInputTokens &&
    maxInputTokens > contextWindowTokens
  ) {
    throw new Error("Max input tokens exceed the context window.");
  }
  if (
    contextWindowTokens &&
    maxOutputTokens &&
    maxOutputTokens >= contextWindowTokens
  ) {
    throw new Error("Max output tokens must be less than the context window.");
  }
}

/** Reject directories that overlap Axiom's private schedule storage directory. */
export function checkScheduleDirectory(directory: string): void {
  const storage = canonicalStoragePath(scheduleStorageDirectory());
  const overlaps = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative))
    );
  };
  if (overlaps(directory, storage) || overlaps(storage, directory)) {
    throw new Error(
      "The connected directory overlaps Axiom's private schedule storage.",
    );
  }
}

/**
 * Parse and validate CLI flags, and handle early-exit launch paths (--help,
 * --ssh, auto-attach resume, cold/interactive Docker resume, and --docker).
 * Returns `null` when launch has already completed and the caller should exit.
 */
export async function validateAndPrepareLaunch(
  argv: string[],
  sshSandbox?: SshSandbox,
): Promise<LaunchConfig | null> {
  const { values, tokens, chooseResume, chooseWorktree, oneShotTokens } =
    parseCliArgs(argv);
  const startWorktree = chooseWorktree || values.worktree !== undefined;
  const worktreeBaseHint =
    !chooseWorktree && values.worktree !== undefined
      ? values.worktree.trim() || undefined
      : undefined;

  if (values.help) {
    printHelp();
    return null;
  }

  if (values.skill !== undefined && !oneShotTokens.length)
    throw new Error("--skill requires a one-shot prompt.");
  if (startWorktree && oneShotTokens.length > 0)
    throw new Error("--worktree requires an interactive session.");
  const allowBrowserScripts = values["no-browser-allow-scripts"] !== true;
  const requestedBrowserScripts =
    allowBrowserScripts && values["browser-allow-scripts"] === true;
  const ignoreBrowserHttpsErrors =
    values["browser-ignore-https-errors"] === true;
  const browserMode =
    values.browser ??
    (requestedBrowserScripts || ignoreBrowserHttpsErrors
      ? "camoucat"
      : undefined);
  if (
    browserMode !== undefined &&
    browserMode !== "camoucat" &&
    browserMode !== "off"
  ) {
    throw new Error(
      `Invalid --browser '${terminalText(browserMode)}'. Expected 'camoucat' or 'off'.`,
    );
  }
  if (requestedBrowserScripts && browserMode === "off") {
    throw new Error("--browser-allow-scripts requires the browser extension.");
  }
  if (ignoreBrowserHttpsErrors && browserMode === "off") {
    throw new Error(
      "--browser-ignore-https-errors requires the browser extension.",
    );
  }
  const browserOrigins = values["browser-origin"]?.map((origin) => {
    const url = URL.parse(origin);
    if (
      !url ||
      !/^https?:\/\/[^/?#\\\s@*]+\/?$/i.test(origin) ||
      url.hostname.includes("*")
    ) {
      throw new Error(
        "Invalid --browser-origin. Use an exact HTTP(S) scheme, host, and optional port.",
      );
    }
    return url.origin;
  });
  const skills = loadBuiltinSkills();
  const selectedSkill =
    values.skill === undefined
      ? undefined
      : resolveSkill(skills, values.skill).id;

  if (
    values.broadcast &&
    (values.docker || values["docker-terminal"] || values["docker-transport"])
  ) {
    throw new Error("--broadcast is available in the native CLI.");
  }
  if (values.broadcast && oneShotTokens.length)
    throw new Error("--broadcast requires interactive or piped commands.");
  const webSearch = values["web-search"];
  if (webSearch !== "server" && webSearch !== "off") {
    throw new Error(
      `Invalid --web-search '${webSearch}'. Expected 'server' or 'off'.`,
    );
  }
  const serverTools: ServerToolDefinition[] =
    webSearch === "server" ? [{ type: "web_search" }] : [];
  const requestedPermission = values.permission;
  if (
    requestedPermission !== undefined &&
    !isPermissionMode(requestedPermission)
  ) {
    throw new Error(
      `Invalid --permission '${terminalText(requestedPermission)}'. Expected ${permissionModes.join(" | ")}.`,
    );
  }
  const launchPermission =
    requestedPermission ?? toolDefaults.universal.permission;
  const modelTransport = values["model-transport"];
  if (modelTransport !== "http" && modelTransport !== "websocket") {
    throw new Error(
      `Invalid --model-transport '${terminalText(modelTransport)}'. Expected 'http' or 'websocket'.`,
    );
  }
  if (values["no-docker-sudo"] && !values.docker)
    throw new Error("--no-docker-sudo requires --docker.");
  if (
    (values["allow-port-forward"] ||
      values["port-forward-lan-address"] !== undefined) &&
    !values.docker
  )
    throw new Error("Port forwarding options require --docker.");

  if (values.ssh !== undefined) {
    const unavailable = tokens.find(
      (token) =>
        token.kind === "option" &&
        [
          "virtualized",
          "docker-transport",
          "docker-terminal",
          "ssh-container",
          "docker-port-forward",
          "allow-port-forward",
          "port-forward-lan-address",
          "broadcast",
          "bridge",
          "bridge-headless",
          "bridge-idle-ms",
          "image",
          "worktree",
          "worktree-dir",
        ].includes(token.name),
    );
    if (unavailable?.kind === "option")
      throw new Error(`--${unavailable.name} is unavailable with --ssh.`);
    const { runSsh } = await import("../ssh/client.ts");
    const code = await runSsh(values.ssh, {
      args: dockerGuestArgs(tokens, chooseResume),
      directories: values.connect,
      sessionsDir: values["sessions-dir"],
      apiKey: values["api-key"],
      baseUrl: values["base-url"],
      modelTransport,
      permission: launchPermission,
      docker: values.docker,
      disableSudo: values["no-docker-sudo"],
    });
    if (code !== 0) process.exitCode = code;
    return null;
  }

  const collectAttachIgnoredFlags = () => {
    const flags: string[] = [];
    if (values.model !== undefined) flags.push("--model");
    if (values.connect?.length) flags.push("--connect");
    if (values.effort !== undefined) flags.push("--effort");
    if (values.extension?.length) flags.push("--extension");
    if (values.browser !== undefined) flags.push("--browser");
    if (values["base-url"] !== undefined) flags.push("--base-url");
    if (startWorktree) flags.push("--worktree");
    if (values["worktree-dir"] !== undefined) flags.push("--worktree-dir");
    return flags;
  };
  const isHostCli =
    !sshSandbox &&
    values.ssh === undefined &&
    !values.virtualized &&
    process.env.AXIOM_VIRTUALIZED !== "1";
  const canAutoAttach =
    isHostCli &&
    !values["bridge-headless"] &&
    oneShotTokens.length === 0 &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY);

  const launchDockerResume = async (
    saved: Pick<ResumableSessionItem, "id" | "filePath" | "permission">,
    directories: readonly string[],
  ) => {
    if (values["worktree-dir"] !== undefined)
      throw new Error("--worktree-dir is unavailable with Docker sessions.");
    const guestArgs = dockerGuestArgs(
      tokens,
      chooseResume,
      chooseWorktree,
    ).filter((arg) => arg !== "--resume" && !arg.startsWith("--resume="));
    guestArgs.push(`--resume=${path.basename(saved.filePath)}`);
    const code = await runDocker({
      args: guestArgs,
      directories: [...directories],
      sessionsDir: values["sessions-dir"],
      apiKey: values["api-key"],
      baseUrl: values["base-url"],
      modelTransport,
      permission: requestedPermission ?? saved.permission,
      disableSudo: values["no-docker-sudo"],
      allowPortForward: values["allow-port-forward"],
      portForwardLanAddress: values["port-forward-lan-address"],
    });
    if (code !== 0) process.exitCode = code;
  };

  if (canAutoAttach && values.resume !== undefined && !chooseResume) {
    const attached = await tryAttachResume({
      resumeArg: values.resume,
      sessionsDir: values["sessions-dir"],
      runtimePreference: values.docker ? "docker" : undefined,
      permission: requestedPermission,
      ignoredFlags: collectAttachIgnoredFlags(),
    });
    if (attached.attached) return null;
  }
  if (
    (isHostCli || values.docker) &&
    values.resume !== undefined &&
    !chooseResume
  ) {
    const coldDocker = resolveColdDockerResume({
      dockerOnly: values.docker,
      resumeArg: values.resume,
      sessionsDir: values["sessions-dir"],
      explicitConnect: values.connect,
    });
    if (coldDocker) {
      await launchDockerResume(coldDocker.summary, coldDocker.hostDirectories);
      return null;
    }
  }

  let preselectedLocalSession: ResumableSessionItem | undefined;
  if (
    (isHostCli || values.docker) &&
    !values["bridge-headless"] &&
    chooseResume
  ) {
    const sessions = listResumableSessions({
      sessionsDir: values["sessions-dir"],
      runtimeFilter: values.docker ? "docker" : undefined,
      model: values.model,
      connectedDirs: values.connect?.length
        ? resolveConnectedDirs(values.connect)
        : undefined,
    });
    const input = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    let selected: string | null;
    try {
      selected = await selectSession(
        sessions,
        (prompt) => input.question(prompt),
        undefined,
        formatResumableSessionBadge,
      );
    } finally {
      input.close();
    }
    if (!selected) return null;
    const chosen = sessions.find(
      (item) => item.filePath === selected || item.id === selected,
    )!;
    if (canAutoAttach) {
      const attached = await tryAttachResume({
        resumeArg: chosen.id,
        sessionsDir: values["sessions-dir"],
        runtimePreference: chosen.runtime,
        permission: requestedPermission,
        ignoredFlags: collectAttachIgnoredFlags(),
      });
      if (attached.attached) return null;
    }
    if (chosen.runtime === "docker") {
      const hostDirs = resolveDockerSessionHostDirs(chosen.connectedDirs, {
        sessionId: chosen.id,
        explicitConnect: values.connect,
      });
      await launchDockerResume(chosen, hostDirs);
      return null;
    }
    preselectedLocalSession = chosen;
  }

  if (values.docker) {
    if (values["worktree-dir"] !== undefined)
      throw new Error("--worktree-dir is unavailable with --docker.");
    const code = await runDocker({
      args: dockerGuestArgs(tokens, chooseResume, chooseWorktree),
      directories: values.connect,
      sessionsDir: values["sessions-dir"],
      apiKey: values["api-key"],
      baseUrl: values["base-url"],
      modelTransport,
      permission: launchPermission,
      disableSudo: values["no-docker-sudo"],
      allowPortForward: values["allow-port-forward"],
      portForwardLanAddress: values["port-forward-lan-address"],
    });
    if (code !== 0) process.exitCode = code;
    return null;
  }

  return {
    values,
    tokens,
    chooseResume,
    chooseWorktree,
    oneShotTokens,
    startWorktree,
    worktreeBaseHint,
    allowBrowserScripts,
    ignoreBrowserHttpsErrors,
    browserMode,
    browserOrigins,
    skills,
    selectedSkill,
    serverTools,
    requestedPermission,
    launchPermission,
    modelTransport,
    isHostCli,
    canAutoAttach,
    preselectedLocalSession,
    collectAttachIgnoredFlags,
  };
}
