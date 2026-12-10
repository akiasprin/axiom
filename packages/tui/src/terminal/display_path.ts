import path from "node:path";

export function displayFilePath(
  filePath: string,
  connectedDirs: readonly string[],
): string {
  if (!path.isAbsolute(filePath)) return filePath;

  let closestDir: string | undefined;
  let relativePath = "";
  for (const dir of connectedDirs) {
    if (closestDir && dir.length <= closestDir.length) continue;
    const relative = path.relative(dir, filePath);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      continue;
    closestDir = dir;
    relativePath = relative;
  }
  if (!closestDir) return filePath;
  if (connectedDirs.length === 1) return relativePath || ".";

  const name = path.basename(closestDir);
  if (
    !name ||
    connectedDirs.some(
      (dir) => dir !== closestDir && path.basename(dir) === name,
    )
  )
    return filePath;
  return relativePath ? path.join(name, relativePath) : name;
}
