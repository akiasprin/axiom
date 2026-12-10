import { createHash } from "node:crypto";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { formatRequiredArtifactFeedback } from "../prompts/tasks.ts";
import {
  isAncestor,
  resolveSafePath,
  type FileScope,
} from "../tools/files/fs_utils.ts";
import type {
  TaskAcceptanceEvidence,
  TaskCheck,
  TaskDefinition,
} from "./task_graph.ts";

function fileStamp(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export interface ArtifactFileState {
  canonicalPath: string;
  stamp: string;
  revision: string;
}

export interface TaskArtifactAccess {
  sourceScope: FileScope;
  copies: ReadonlyMap<string, string>;
}

export async function readArtifactFileState(
  scope: FileScope,
  file: string,
  signal?: AbortSignal,
  {
    copyPath,
    writeScope,
  }: {
    copyPath?: string;
    writeScope?: readonly string[];
  } = {},
): Promise<ArtifactFileState> {
  signal?.throwIfAborted();
  const { absPath, canonicalPath } = resolveSafePath(scope, file);
  if (
    writeScope &&
    !writeScope.some((allowed) => isAncestor(allowed, canonicalPath))
  )
    throw new Error("path is outside the declared write scope");
  const entry = await lstat(absPath, { bigint: true });
  if (!entry.isFile()) throw new Error("path is not a regular file");
  // Open the validated target and check that it still matches the declared regular file.
  const handle = await open(
    canonicalPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat({ bigint: true });
    const stamp = fileStamp(before);
    if (!before.isFile() || stamp !== fileStamp(entry))
      throw new Error("file changed before reading its revision");
    const hash = createHash("sha256");
    const copy = copyPath ? await open(copyPath, "wx", 0o400) : undefined;
    try {
      for await (const chunk of handle.createReadStream({
        autoClose: false,
        signal,
      })) {
        hash.update(chunk);
        if (copy) await copy.writeFile(chunk);
      }
    } finally {
      await copy?.close();
    }
    const state = { canonicalPath, stamp, revision: hash.digest("hex") };
    if (!artifactFileStillMatches(scope, file, state)) {
      throw new Error("file changed while reading its revision");
    }
    return state;
  } finally {
    await handle.close();
  }
}

export function artifactFileStillMatches(
  scope: FileScope,
  file: string,
  state: ArtifactFileState,
): boolean {
  try {
    const { absPath, canonicalPath } = resolveSafePath(scope, file);
    return (
      canonicalPath === state.canonicalPath &&
      fileStamp(lstatSync(absPath, { bigint: true })) === state.stamp
    );
  } catch {
    return false;
  }
}

export async function readRequiredArtifactState(
  scope: FileScope,
  task: TaskDefinition,
  file: string,
  signal?: AbortSignal,
): Promise<ArtifactFileState> {
  try {
    signal?.throwIfAborted();
    return await readArtifactFileState(scope, file, signal, {
      writeScope: task.writeScope,
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error(formatRequiredArtifactFeedback(file));
  }
}

export async function readRequiredArtifactRevision(
  scope: FileScope,
  task: TaskDefinition,
  file: string,
  signal?: AbortSignal,
): Promise<string> {
  return (await readRequiredArtifactState(scope, task, file, signal)).revision;
}

export async function readRequiredArtifacts(
  scope: FileScope,
  task: TaskDefinition,
  signal?: AbortSignal,
): Promise<TaskAcceptanceEvidence["artifacts"]> {
  const artifacts: TaskAcceptanceEvidence["artifacts"] = [];
  for (const file of task.requiredArtifacts ?? []) {
    artifacts.push({
      path: file,
      revision: await readRequiredArtifactRevision(scope, task, file, signal),
    });
  }
  return artifacts;
}

async function statIfPresent(file: string) {
  return lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

async function checkInputStamp(
  scope: FileScope,
  input: string,
): Promise<string> {
  const { canonicalPath } = resolveSafePath(scope, input);
  const stat = await statIfPresent(canonicalPath);
  if (stat?.isDirectory())
    throw new Error(`Check input ${JSON.stringify(input)} must be a file.`);
  return JSON.stringify([input, canonicalPath, stat ? fileStamp(stat) : null]);
}

/** Compare other files in the task's write scope as well, including changes made by shell tools. */
async function taskWorkspaceRevision(
  scope: FileScope,
  task: TaskDefinition,
  excluded: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  const visit = async (file: string): Promise<void> => {
    signal?.throwIfAborted();
    if (excluded.has(file)) return;
    const stat = await statIfPresent(file);
    if (!stat) {
      hash.update(JSON.stringify([file, null]));
    } else if (stat.isDirectory()) {
      // Directory entry names are recorded by their own visits. Ignore directory timestamps so
      // changes confined to excluded session bookkeeping do not invalidate a check.
      hash.update(
        JSON.stringify([file, `${stat.dev}:${stat.ino}:${stat.mode}`]),
      );
      const names = await readdir(file);
      const after = await lstat(file, { bigint: true });
      if (
        !after.isDirectory() ||
        after.dev !== stat.dev ||
        after.ino !== stat.ino
      ) {
        throw new Error(
          `Write scope directory ${JSON.stringify(file)} changed during verification.`,
        );
      }
      for (const name of names.sort()) await visit(path.join(file, name));
    } else {
      hash.update(JSON.stringify([file, fileStamp(stat)]));
    }
  };
  for (const target of task.writeScope) {
    if (resolveSafePath(scope, target).canonicalPath !== target) {
      throw new Error(
        `Write scope path ${JSON.stringify(target)} changed. Restore it before running the required checks.`,
      );
    }
    await visit(target);
  }
  return hash.digest("hex");
}

/** Checks share the task's write scope and artifacts. Each can declare additional inputs. */
export async function captureTaskAcceptance(
  scope: FileScope,
  task: TaskDefinition,
  excluded: ReadonlySet<string>,
  checks: readonly TaskCheck[],
  virtualized: boolean,
  signal?: AbortSignal,
  artifactAccess?: TaskArtifactAccess,
) {
  signal?.throwIfAborted();
  const artifacts = await readRequiredArtifacts(scope, task, signal);
  const revisions = new Map<TaskCheck, string>();
  const errors = new Map<TaskCheck, string>();
  if (!checks.length) return { artifacts, revisions, errors };
  const workspace = await taskWorkspaceRevision(scope, task, excluded, signal);
  const scratch = await lstat(scope.tempDir, { bigint: true });
  const artifactStamps = new Map<string, string>();
  try {
    for (const input of task.artifactInputs ?? []) {
      signal?.throwIfAborted();
      const copy = artifactAccess?.copies.get(input.path);
      if (artifactAccess && copy) {
        const source = await readArtifactFileState(
          artifactAccess.sourceScope,
          input.path,
          signal,
        );
        if (source.revision !== input.revision)
          throw new Error(
            `Artifact input version changed: expected ${input.revision}, found ${source.revision} in ${JSON.stringify(input.path)}.`,
          );
        const staged = await readArtifactFileState(scope, copy, signal);
        if (staged.revision !== input.revision)
          throw new Error(
            `The staged copy of artifact input ${JSON.stringify(input.path)} changed.`,
          );
        artifactStamps.set(input.path, JSON.stringify([source, staged]));
      } else {
        artifactStamps.set(
          input.path,
          await checkInputStamp(scope, input.path),
        );
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    for (const check of checks) errors.set(check, message);
    return { artifacts, revisions, errors };
  }
  const base = JSON.stringify([
    [virtualized, process.platform, process.arch, process.version],
    scope.connectedDirs,
    `${scratch.dev}:${scratch.ino}:${scratch.birthtimeNs}`,
    artifacts,
    workspace,
    ...(artifactStamps.size ? [[...artifactStamps]] : []),
  ]);
  const inputStamps = new Map<string, string>();
  for (const check of checks) {
    signal?.throwIfAborted();
    try {
      const cwd = check.cwd ?? scope.connectedDirs[0]!;
      const resolvedCwd = resolveSafePath(scope, cwd).canonicalPath;
      if (resolvedCwd !== cwd)
        throw new Error(`Working directory '${cwd}' changed.`);
      const cwdStat = await statIfPresent(cwd);
      if (!cwdStat?.isDirectory())
        throw new Error(`Working directory '${cwd}' is unavailable.`);
      const hash = createHash("sha256");
      hash.update(base);
      hash.update(
        JSON.stringify([
          check.command,
          cwd,
          `${cwdStat.dev}:${cwdStat.ino}:${cwdStat.mode}`,
        ]),
      );
      for (const input of check.inputs ?? []) {
        if (artifactStamps.has(input)) continue;
        let stamp = inputStamps.get(input);
        if (stamp === undefined) {
          signal?.throwIfAborted();
          stamp = await checkInputStamp(scope, input);
          inputStamps.set(input, stamp);
        }
        hash.update(stamp);
      }
      revisions.set(check, hash.digest("hex"));
    } catch (error) {
      signal?.throwIfAborted();
      errors.set(check, error instanceof Error ? error.message : String(error));
    }
  }
  return { artifacts, revisions, errors };
}
