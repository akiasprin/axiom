import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { changeDefaults, toolDefaults } from "@axiom/settings";
import {
  fileRevision,
  isProbablyBinary,
  resolveSafePath,
  sha256,
} from "../tools/files/fs_utils.ts";
import { readScopedFile } from "../tools/files/scoped_read.ts";

const ignored = new Set<string>([
  ...toolDefaults.listDir.ignoredDirs,
  ".axiom",
  ".hg",
  ".svn",
  ".ds_store",
  "coverage",
  ".ssh",
  ".aws",
  ".gnupg",
]);
const { maxEntries, maxFileBytes, maxTextBytes } = changeDefaults.snapshot;

export interface SnapshotFile {
  stamp: string;
  revision: string;
  text?: string;
}
export interface WorkspaceSnapshot {
  version: 1;
  at: string;
  files: Record<string, SnapshotFile>;
  omitted: number;
  incomplete: boolean;
}

export function isWithin(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
}

function shouldIgnore(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    ignored.has(lower) ||
    lower === ".env" ||
    (lower.startsWith(".env.") && !lower.endsWith(".example")) ||
    lower.endsWith(".tsbuildinfo") ||
    (lower.startsWith(".axiom-") && lower.endsWith(".tmp"))
  );
}

export async function scanWorkspace(
  root: string,
  excluded: readonly string[],
  cache?: WorkspaceSnapshot,
): Promise<WorkspaceSnapshot> {
  const scope = { connectedDirs: [root], tempDir: root };
  const files = Object.create(null) as Record<string, SnapshotFile>;
  const snapshot: WorkspaceSnapshot = {
    version: 1,
    at: new Date().toISOString(),
    files,
    omitted: 0,
    incomplete: false,
  };
  let entries = 0;
  let textBytes = 0;
  const stack = [root];
  while (stack.length && !snapshot.incomplete) {
    const directory = stack.pop()!;
    try {
      if (resolveSafePath(scope, directory).canonicalPath !== directory) {
        snapshot.omitted++;
        snapshot.incomplete = true;
        continue;
      }
      const children = await readdir(directory, { withFileTypes: true });
      children.sort((first, second) => first.name.localeCompare(second.name));
      for (const entry of children) {
        if (shouldIgnore(entry.name)) continue;
        const file = path.join(directory, entry.name);
        if (excluded.some((directory) => isWithin(directory, file))) continue;
        if (++entries > maxEntries) {
          snapshot.incomplete = true;
          break;
        }
        if (entry.isDirectory()) {
          stack.push(file);
          continue;
        }
        if (!entry.isFile()) continue;
        const relative = path.relative(root, file);
        try {
          const info = await lstat(file, { bigint: true });
          if (!info.isFile()) continue;
          const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
          const cached =
            cache && Object.hasOwn(cache.files, relative)
              ? cache.files[relative]
              : undefined;
          let saved: SnapshotFile;
          if (cached?.stamp === stamp) {
            saved = cached;
          } else {
            const target = resolveSafePath(scope, file);
            if (target.canonicalPath !== file)
              throw new Error("File path changed during the scan.");
            const loaded = await readScopedFile(scope, target, maxFileBytes);
            if (loaded.kind === "file") {
              const text = loaded.buffer.toString("utf8");
              saved = {
                stamp,
                revision: fileRevision(loaded.buffer),
                ...(!isProbablyBinary(loaded.buffer) &&
                Buffer.from(text).equals(loaded.buffer)
                  ? { text }
                  : {}),
              };
            } else {
              saved = { stamp, revision: `unavailable:${stamp}` };
            }
          }
          if (saved.text !== undefined) {
            const bytes = Buffer.byteLength(saved.text);
            if (textBytes + bytes <= maxTextBytes) textBytes += bytes;
            else saved = { stamp: "", revision: saved.revision };
          }
          if (saved.text === undefined) snapshot.omitted++;
          files[relative] = saved;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            snapshot.omitted++;
            files[relative] = { stamp: "", revision: "unavailable" };
          }
        }
      }
    } catch (error) {
      if (directory === root) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        snapshot.omitted++;
        snapshot.incomplete = true;
      }
    }
  }
  return snapshot;
}

export async function loadWorkspaceBaseline(
  root: string,
  storage: string,
  excluded: readonly string[],
  create: boolean,
): Promise<WorkspaceSnapshot | undefined> {
  const file = path.join(storage, sha256(root), "baseline.json");
  const read = async () => {
    const saved = JSON.parse(await readFile(file, "utf8")) as WorkspaceSnapshot;
    if (saved.version !== 1 || !saved.files || typeof saved.at !== "string")
      throw new Error("Invalid workspace change baseline.");
    return saved;
  };
  try {
    return await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (!create) return undefined;
  const captured = await scanWorkspace(root, excluded);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const candidate = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(candidate, JSON.stringify(captured), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    // Publish a single baseline even when two sessions begin at the same time.
    try {
      await link(candidate, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        return await read();
      throw error;
    }
    return captured;
  } finally {
    await rm(candidate, { force: true });
  }
}
