import { mkdtempSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export const tempDefaults = {
  get parentDir() {
    return process.env.AXIOM_TEMP_PARENT_DIR
      ? path.resolve(process.env.AXIOM_TEMP_PARENT_DIR)
      : "/tmp";
  },
  prefix: "axiom-",
} as const;

export function resolveConnectedDirs(dirs?: readonly string[]): string[] {
  const requested = dirs?.length ? dirs : [process.cwd()];
  const resolved = requested.map((dir) => {
    const absolute = realpathSync(path.resolve(dir));
    if (!statSync(absolute).isDirectory())
      throw new Error(`Connected path is not a directory: ${dir}`);
    return absolute;
  });
  return [...new Set(resolved)];
}

export function createTempDir(): string {
  return mkdtempSync(path.join(tempDefaults.parentDir, tempDefaults.prefix));
}
