import { randomBytes } from "node:crypto";
import { constants, unlinkSync } from "node:fs";
import { link, open, rename, rm } from "node:fs/promises";
import path from "node:path";

/** Staged files in this process, and whether publication has started. */
const inFlight = new Map<string, "writing" | "publishing">();
let committed = false;

/**
 * On termination, remove staged files only if no link or rename has started.
 * Once publication starts, let the operation finish and report its real outcome.
 */
export function abandonPendingReplacements(): boolean {
  if (committed || [...inFlight.values()].includes("publishing")) return false;
  for (const temp of inFlight.keys()) {
    try {
      unlinkSync(temp);
    } catch {
      /* Already removed. */
    }
  }
  inFlight.clear();
  return true;
}

/** Publish complete bytes atomically on the target filesystem. */
export async function atomicReplaceFile(
  target: string,
  content: string,
  options: {
    mode?: number;
    createOnly?: boolean;
    beforeCommit?: () => Promise<void>;
  } = {},
): Promise<void> {
  const dir = path.dirname(target);
  const temp = path.join(dir, `.axiom-${randomBytes(8).toString("hex")}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  inFlight.set(temp, "writing");
  try {
    handle = await open(
      temp,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      options.mode ?? 0o666,
    );
    await handle.writeFile(content, "utf8");
    if (options.mode !== undefined) await handle.chmod(options.mode);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await options.beforeCommit?.();
    inFlight.set(temp, "publishing");
    // link checks absence and publishes in one operation, even for writers outside our lock.
    if (options.createOnly) await link(temp, target);
    else await rename(temp, target);
    committed = true;
  } finally {
    inFlight.delete(temp);
    await handle?.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
  }
}
