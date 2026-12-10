import { existsSync } from "node:fs";
import { mkdtemp, rm, stat, statfs } from "node:fs/promises";
import {
  commandNotStarted,
  startCapturedCommand,
  type CommandHandle,
  type CommandRunOptions,
} from "./command_runner.ts";

const helper = "/usr/local/bin/axiom-readonly-exec";
const scratchParent = "/tmp";
const tmpfsType = 0x01021994;

export async function startDockerReadOnlyCommand(
  options: CommandRunOptions,
  connectedDirs: readonly string[],
  watchProgress = false,
): Promise<CommandHandle> {
  let scratch: string | undefined;
  const cleanup = async () => {
    if (scratch)
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    await options.cleanup?.();
  };
  const unavailable = async (detail: string) => {
    await cleanup();
    return commandNotStarted({
      content: `READ_ONLY_SANDBOX_UNAVAILABLE: ${detail}`,
      isError: true,
    });
  };
  if (process.platform !== "linux" || !existsSync(helper)) {
    return unavailable(
      "This Docker image needs the read-only command helper. Rebuild the image to use this option.",
    );
  }
  if (options.signal?.aborted) {
    await cleanup();
    return commandNotStarted({
      content: "ERROR: command was cancelled before execution.",
      isError: true,
    });
  }

  try {
    // A different filesystem keeps workspace files from being hard-linked into writable scratch.
    const scratchInfo = await stat(scratchParent);
    if (
      (await statfs(scratchParent)).type !== tmpfsType ||
      (await Promise.all(connectedDirs.map((dir) => stat(dir)))).some(
        (dir) => dir.dev === scratchInfo.dev,
      )
    ) {
      return unavailable(
        "The container must provide a separate /tmp tmpfs for command scratch space.",
      );
    }
    scratch = await mkdtemp(`${scratchParent}/axiom-readonly-`);
    return startCapturedCommand({
      ...options,
      cleanup,
      progressScratch: watchProgress ? scratch : undefined,
      executable: helper,
      label: `${options.label}; command-scoped $TMPDIR`,
      args: [scratch, options.executable, ...options.args],
      env: {
        ...options.env,
        HOME: scratch,
        TMPDIR: scratch,
        TMP: scratch,
        TEMP: scratch,
        PAGER: "cat",
        GIT_PAGER: "cat",
        AXIOM_SANDBOX_NETWORK_DISABLED: "1",
      },
    });
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  }
}
