/** Invoked only by lockf/flock after the per-path lock has been acquired. */
import { writeSync } from "node:fs";
import type { FileStateSnapshot, ToolContext, ToolResult } from "@axiom/core";
import { abandonPendingReplacements } from "./atomic_file.ts";
import { resolveSafePath } from "./fs_utils.ts";
import { performEdit, type EditFileRequest } from "./edit.ts";
import { performWrite, type WriteArgs } from "./write.ts";

interface Request {
  kind: "edit" | "write";
  args: EditFileRequest | WriteArgs;
  canonicalPath: string;
  expectedState?: FileStateSnapshot;
  ctx: Pick<
    ToolContext,
    | "connectedDirs"
    | "tempDir"
    | "additionalFileRoots"
    | "turn"
    | "trackFileChanges"
  >;
}

async function main(): Promise<void> {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  const request = JSON.parse(raw) as Request;
  const canonicalPath = resolveSafePath(
    request.ctx,
    request.args.path,
  ).canonicalPath;
  if (canonicalPath !== request.canonicalPath) {
    throw new Error(
      "LOCK_PATH_CHANGED: file target changed while waiting for its lock; retry after reading it again.",
    );
  }
  let result: ToolResult;
  if (request.kind === "edit") {
    result = await performEdit(
      request.args as EditFileRequest,
      request.ctx,
      canonicalPath,
      request.expectedState,
    );
  } else if (request.kind === "write") {
    result = await performWrite(
      request.args as WriteArgs,
      request.ctx,
      canonicalPath,
      request.expectedState,
    );
  } else {
    throw new Error("Unknown locked file operation.");
  }
  process.stdout.write(JSON.stringify(result));
}

// The parent sends SIGTERM on cancellation or timeout. Before the rename, remove the temp file
// and report that nothing changed; once the rename has started, finish and report the real result.
process.on("SIGTERM", () => {
  if (!abandonPendingReplacements()) return;
  writeSync(
    1,
    JSON.stringify({
      content: "LOCK_ABORTED",
      isError: true,
      meta: { code: "LOCK_ABORTED" },
    } satisfies ToolResult),
  );
  process.exit(143);
});

main().catch((error) => {
  process.stdout.write(
    JSON.stringify({
      content: `ERROR: ${(error as Error).message}`,
      isError: true,
    } satisfies ToolResult),
  );
});
