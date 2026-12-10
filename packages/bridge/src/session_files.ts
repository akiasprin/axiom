import { createHash } from "node:crypto";
import path from "node:path";
import type { SessionStore } from "@axiom/harness";
import { bridgeDefaults } from "@axiom/settings";
import {
  parseEntryFileLink,
  probeLinkedFile,
  type LinkedFileProbe,
  type SavedFileAccess,
} from "./entry_file.ts";
import { SESSION_FILE_KINDS, sessionFileKind } from "./file_link_target.ts";
import { markdownImagePath, markdownTargets } from "./hub_helpers.ts";
import type {
  BridgeEntry,
  BridgeSessionFile,
  BridgeSessionFileKind,
  BridgeSessionFileReference,
  BridgeSessionFilesPayload,
  BridgeSessionFileStatus,
} from "./protocol.ts";
import { isGeneratedImageAttachmentId } from "./session_history.ts";

export { sessionFileKind };

const MAX_FILE_REFERENCES = 50;
const MAX_LINE_NUMBER = 10_000_000;

// Parsing every reply again on each listing is the main cost of a long session.
const parsedReplies = new Map<string, { links: string[]; images: string[] }>();

function replyTargets(text: string) {
  const key = createHash("sha256").update(text).digest("base64");
  let targets = parsedReplies.get(key);
  if (targets) parsedReplies.delete(key);
  else
    targets = {
      links: markdownTargets(text, "link"),
      images: markdownTargets(text, "image"),
    };
  parsedReplies.set(key, targets);
  if (parsedReplies.size > bridgeDefaults.files.parseCacheEntries)
    parsedReplies.delete(parsedReplies.keys().next().value!);
  return targets;
}

function sessionFileId(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

function locationLabel(
  session: SessionStore,
  probe: Exclude<LinkedFileProbe, { status: "unavailable" }>,
): string {
  switch (probe.area) {
    case "docs":
      return "Session files";
    case "images":
      return "Session images";
    case "scratch":
      return "Scratch";
    case "worktree": {
      let branch: unknown;
      try {
        branch = session.getFlowJournal().get(probe.worktree!.flowId)
          ?.data.branch;
      } catch {
        // The label is optional.
      }
      const name =
        typeof branch === "string" ? branch.replace(/^refs\/heads\//, "") : "";
      return name ? `Worktree · ${name}` : "Worktree";
    }
    case "workspace": {
      const name = path.basename(probe.root);
      // A Docker mount name is a hash of the host directory.
      return !name || /^[a-f0-9]{24}$/.test(name) ? "Workspace" : name;
    }
  }
}

function posixFolder(relative: string): string {
  const folder = path.dirname(relative);
  return folder === "." ? "" : folder.split(path.sep).join("/");
}

function normalizeUnavailableKey(filePath: string): string {
  const normalized = path.posix.normalize(filePath);
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

/**
 * Every file the completed replies link to or show, once per resolved file,
 * most recently mentioned first. Each link resolves exactly as a click on it
 * would; nothing is read, and nothing outside the replies' declared links is
 * listed.
 */
export async function collectSessionFiles(
  session: SessionStore,
  entries: readonly BridgeEntry[],
  saved?: SavedFileAccess,
): Promise<BridgeSessionFilesPayload> {
  const found = new Map<string, BridgeSessionFile & { order: number }>();
  const verified = new Map<string, Promise<boolean>>();
  const probes = new Map<string, Promise<LinkedFileProbe>>();

  const add = (
    key: string,
    order: number,
    entry: Extract<BridgeEntry, { kind: "agent" }>,
    item: Omit<
      BridgeSessionFile,
      "id" | "entryId" | "ts" | "mentions" | "references"
    >,
    target?: { line?: number; endLine?: number; fragment?: string },
  ) => {
    const previous = found.get(key);
    // Count each reply once, and open the file through its latest reply.
    const mentions =
      (previous?.mentions ?? 0) + (previous?.entryId === entry.id ? 0 : 1);
    const ref: BridgeSessionFileReference = {
      entryId: entry.id,
      src: item.src,
      ts: entry.ts,
      ...(target?.line === undefined ? {} : { line: target.line }),
      ...(target?.line !== undefined &&
      target.endLine !== undefined &&
      target.endLine > target.line
        ? { endLine: target.endLine }
        : {}),
      ...(target?.fragment === undefined ? {} : { fragment: target.fragment }),
    };
    const references = [
      ref,
      ...(previous?.references ?? []).filter(
        (existing) =>
          !(existing.entryId === ref.entryId && existing.src === ref.src),
      ),
    ].slice(0, MAX_FILE_REFERENCES);
    found.delete(key);
    found.set(key, {
      ...item,
      id: sessionFileId(key),
      entryId: entry.id,
      ts: entry.ts,
      mentions,
      references,
      order,
    });
  };

  for (const [order, entry] of [...entries].entries()) {
    if (entry.kind !== "agent" || entry.streaming || entry.interrupted)
      continue;
    for (const attachment of entry.attachments ?? []) {
      if (!isGeneratedImageAttachmentId(attachment.id)) continue;
      add(`attachment\0${attachment.id}`, order, entry, {
        name: attachment.name,
        folder: "",
        location: "Generated images",
        kind: "image",
        status: "available",
        bytes: attachment.bytes,
        src: attachment.id,
        via: "attachment",
      });
    }
    if (!entry.text) continue;
    const { links, images } = replyTargets(entry.text);
    // A link opens any file type, so it wins over an image of the same reply.
    const targets = [
      ...images.map((src) => [src, true] as const),
      ...links.map((src) => [src, false] as const),
    ];
    for (const [src, image] of targets) {
      const parsedLink = image ? undefined : parseEntryFileLink(src);
      const filePath = image ? markdownImagePath(src) : parsedLink?.filePath;
      // A folder has nothing to open.
      if (
        !filePath ||
        /(?:^|\/)\.{0,2}$/.test(filePath) ||
        filePath.endsWith("/")
      )
        continue;
      const probeKey = `${entry.requestId ?? ""}\0${image}\0${filePath}`;
      let probe = probes.get(probeKey);
      if (!probe) {
        probe = probeLinkedFile(
          session,
          entry,
          filePath,
          image,
          saved,
          verified,
        );
        probes.set(probeKey, probe);
      }
      const result = await probe;
      const via = image ? "media" : "file";
      const refTarget = parsedLink
        ? {
            line: parsedLink.line,
            endLine: parsedLink.endLine,
            fragment: parsedLink.fragment,
          }
        : undefined;
      if (result.status === "unavailable") {
        if (result.directory) continue;
        const normalizedPath = normalizeUnavailableKey(filePath);
        const name = path.posix.basename(normalizedPath);
        add(
          `?\0${normalizedPath}`,
          order,
          entry,
          {
            name,
            folder: posixFolder(normalizedPath),
            location: "",
            kind: sessionFileKind(name),
            status: "unavailable",
            src,
            via,
          },
          refTarget,
        );
        continue;
      }
      const name = path.basename(result.relative);
      const status: BridgeSessionFileStatus = result.status;
      add(
        result.key,
        order,
        entry,
        {
          name,
          folder: posixFolder(result.relative),
          location: locationLabel(session, result),
          kind: sessionFileKind(name),
          status,
          ...(result.bytes === undefined ? {} : { bytes: result.bytes }),
          src,
          via,
        },
        refTarget,
      );
    }
  }

  const sorted = [...found.values()].sort((a, b) => b.order - a.order);
  const { maxItems } = bridgeDefaults.files;
  return {
    files: sorted.slice(0, maxItems).map(({ order: _order, ...file }) => file),
    ...(sorted.length > maxItems ? { truncated: true as const } : {}),
  };
}

const STATUSES = new Set<string>([
  "available",
  "missing",
  "too_large",
  "unavailable",
]);
const VIAS = new Set<string>(["file", "media", "attachment"]);

function text(value: unknown, max: number, empty = false): value is string {
  return typeof value === "string" && value.length <= max && (empty || !!value);
}

function lineNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_LINE_NUMBER
  );
}

function parseFileReferences(
  value: unknown,
): BridgeSessionFileReference[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_FILE_REFERENCES) return;
  const parsed: BridgeSessionFileReference[] = [];
  for (const entry of value as unknown[]) {
    if (!entry || typeof entry !== "object") return;
    const ref = entry as Record<string, unknown>;
    if (
      !text(ref.entryId, 512) ||
      !text(ref.src, 16_384) ||
      !text(ref.ts, 64) ||
      (ref.line !== undefined && !lineNumber(ref.line)) ||
      (ref.endLine !== undefined &&
        (!lineNumber(ref.endLine) ||
          ref.line === undefined ||
          ref.endLine < ref.line)) ||
      (ref.fragment !== undefined && !text(ref.fragment, 1024))
    )
      return;
    parsed.push({
      entryId: ref.entryId,
      src: ref.src,
      ts: ref.ts,
      ...(ref.line === undefined ? {} : { line: ref.line }),
      ...(ref.endLine === undefined ? {} : { endLine: ref.endLine }),
      ...(ref.fragment === undefined ? {} : { fragment: ref.fragment }),
    });
  }
  return parsed;
}

function parseSessionFileList(
  rawList: unknown,
  truncated: unknown,
): BridgeSessionFilesPayload | undefined {
  if (!Array.isArray(rawList) || rawList.length > bridgeDefaults.files.maxItems)
    return;
  const parsed: BridgeSessionFile[] = [];
  for (const value of rawList as unknown[]) {
    if (!value || typeof value !== "object") return;
    const item = value as Record<string, unknown>;
    const { bytes, mentions } = item;
    if (
      !text(item.id, 64) ||
      !text(item.name, 1024) ||
      !text(item.folder, 4096, true) ||
      !text(item.location, 1024, true) ||
      !SESSION_FILE_KINDS.has(item.kind as string) ||
      !STATUSES.has(item.status as string) ||
      (bytes !== undefined &&
        (typeof bytes !== "number" ||
          !Number.isSafeInteger(bytes) ||
          bytes < 0)) ||
      !text(item.entryId, 512) ||
      !text(item.src, 16_384) ||
      !VIAS.has(item.via as string) ||
      !text(item.ts, 64) ||
      typeof mentions !== "number" ||
      !Number.isSafeInteger(mentions) ||
      mentions < 1
    )
      return;
    let references: BridgeSessionFileReference[] | undefined;
    if (item.references !== undefined) {
      references = parseFileReferences(item.references);
      if (!references) return;
    }
    parsed.push({
      id: item.id,
      name: item.name,
      folder: item.folder,
      location: item.location,
      kind: item.kind as BridgeSessionFileKind,
      status: item.status as BridgeSessionFileStatus,
      ...(bytes === undefined ? {} : { bytes: bytes as number }),
      entryId: item.entryId,
      src: item.src,
      via: item.via as BridgeSessionFile["via"],
      ts: item.ts,
      mentions,
      ...(references === undefined ? {} : { references }),
    });
  }
  return { files: parsed, ...(truncated === true ? { truncated } : {}) };
}

/** Accept a host's listing only in the shape Bridge produces. */
export function parseSessionFilesPayload(
  data: unknown,
): BridgeSessionFilesPayload | undefined {
  if (!data || typeof data !== "object") return;
  const { files, truncated } = data as Record<string, unknown>;
  return parseSessionFileList(files, truncated);
}

/** Adapt an older live host's legacy `{ artifacts }` listing into `{ files }`. */
export function parseLegacyArtifactsPayload(
  data: unknown,
): BridgeSessionFilesPayload | undefined {
  if (!data || typeof data !== "object") return;
  const { artifacts, truncated } = data as Record<string, unknown>;
  return parseSessionFileList(artifacts, truncated);
}
