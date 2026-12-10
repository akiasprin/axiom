// Paths inside a Markdown file that a reply links to. Shared by the standalone
// preview page and the Files panel, which open them through the same routes.

export function dirname(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  return slash < 0 ? "" : filePath.slice(0, slash) || "/";
}

/** Collapse "." and ".." in a "/"-separated path, keeping a leading "/". */
export function normalizePath(filePath: string): string {
  const absolute = filePath.startsWith("/");
  const parts: string[] = [];
  for (const part of filePath.split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
    else if (part !== ".." || !absolute) parts.push(part);
  }
  return (absolute ? "/" : "") + parts.join("/");
}

/**
 * A path relative to the reply's Markdown file, from a document in `directory`
 * (relative to that file's folder). Absolute paths and other schemes stay text.
 */
export function documentPath(
  target: string,
  directory: string,
): string | undefined {
  target = target.split("#", 1)[0]!.split("?", 1)[0]!.trim();
  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep a literal "%" that is not an escape.
  }
  if (
    target.startsWith("/") ||
    /^[a-z][a-z\d+.-]*:/i.test(target) ||
    /[\\\x00-\x1f\x7f]/.test(target) ||
    // A directory has nothing to open.
    ["", ".", ".."].includes(target.split("/").at(-1) ?? "")
  )
    return;
  return normalizePath(directory ? `${directory}/${target}` : target);
}

/** GitHub-style heading anchors, so in-document links such as [Usage](#usage) work. */
export function headingSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/** Give each heading under `root` a unique slug, as GitHub numbers repeats. */
export function assignHeadingSlugs(
  root: ParentNode,
  assign: (heading: HTMLElement, slug: string) => void,
): void {
  const used = new Map<string, number>();
  for (const heading of root.querySelectorAll<HTMLElement>(
    "h1, h2, h3, h4, h5, h6",
  )) {
    // The footnote label already has an id that references point to.
    if (heading.id) continue;
    const base = headingSlug(heading.textContent ?? "") || "section";
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    assign(heading, count ? `${base}-${count}` : base);
  }
}
