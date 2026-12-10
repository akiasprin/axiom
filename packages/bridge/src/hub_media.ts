import { createHash, randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { readGeneratedImageBytesAsync, SessionStore } from "@axiom/harness";
import { bridgeDefaults, imageDefaults } from "@axiom/settings";
import {
  collectSessionFiles,
  parseLegacyArtifactsPayload,
  parseSessionFilesPayload,
} from "./session_files.ts";
import {
  parseDocumentRef,
  parseEntryFileLink,
  parsePreviewAssetRef,
  readLinkedFile,
  type SavedFileAccess,
} from "./entry_file.ts";
import {
  ALLOWED_IMAGE_MIMES,
  SAVED_IMAGE_INDEX_CACHE_LIMIT,
  decodeBridgeImage,
  declaresMarkdownTarget,
  isCanonicalBase64,
  markdownImagePath,
  type HostConnection,
  type SavedImageIndex,
  type StoredAttachment,
} from "./hub_helpers.ts";
import type {
  BridgeAttachmentMeta,
  BridgeAttachmentPayload,
  BridgeImagePayload,
  BridgeIpcMessage,
  BridgeIpcRequest,
  BridgeMediaRequest,
  BridgeRuntime,
  BridgeSessionFilesPayload,
} from "./protocol.ts";
import {
  isGeneratedImageAttachmentId,
  readBridgeSessionHistory,
} from "./session_history.ts";

// The read-only SessionStore is a point-in-time projection. Do not serve it if
// rewind, cleanup or a change to the authorized worktree directories raced us.
function journalStamp(file: string) {
  return [
    file,
    `${file}.flow-journal`,
    file.replace(/\.jsonl$/, "") + ".context.json",
  ]
    .map((name) => {
      const info = lstatSync(name, { bigint: true, throwIfNoEntry: false });
      return info
        ? `${info.dev}:${info.ino}:${info.ctimeNs}:${info.size}`
        : "-";
    })
    .join("/");
}

export interface HubMediaDeps {
  isClosed: () => boolean;
  scanSessions: () => void;
  waitForLiveHost: (sessionId: string) => Promise<HostConnection | undefined>;
  getLiveHost: (sessionId: string) => HostConnection | undefined;
  sendRpc: (
    conn: HostConnection,
    req: BridgeIpcRequest,
    timeoutMs?: number,
  ) => Promise<Extract<BridgeIpcMessage, { type: "reply" }>>;
  savedSessionDirectories: () => Array<[string, BridgeRuntime]>;
  resolveDockerHostWorkspace: (guestDir: string) => string | undefined;
  isWorkspaceAllowed: (dir: string) => boolean;
}

export class HubMediaStore {
  private readonly attachments = new Map<string, StoredAttachment>();
  private readonly savedImageIndexCache = new Map<string, SavedImageIndex>();
  private readonly savedImageIndexInflight = new Map<
    string,
    Promise<SavedImageIndex | undefined>
  >();
  private readonly deps: HubMediaDeps;

  constructor(deps: HubMediaDeps) {
    this.deps = deps;
  }

  clear(): void {
    this.attachments.clear();
    this.savedImageIndexCache.clear();
    this.savedImageIndexInflight.clear();
  }

  storeAttachment(
    sessionId: string,
    name: string,
    mimeType: string,
    buffer: Buffer,
    width?: number,
    height?: number,
  ): BridgeAttachmentMeta {
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
      throw new Error(`Unsupported image MIME type: ${mimeType}`);
    }
    if (buffer.length === 0 || buffer.length > imageDefaults.maxImageBytes) {
      throw new Error(
        `Image exceeds max size of ${imageDefaults.maxImageBytes} bytes.`,
      );
    }
    const id = `att_${randomBytes(8).toString("hex")}`;
    const safeName = (name.trim() || "image.png")
      .replace(/[^\w.\-\u4e00-\u9fa5]/g, "_")
      .slice(0, bridgeDefaults.attachments.maxNameChars);
    const item: StoredAttachment = {
      id,
      sessionId,
      name: safeName,
      mimeType: mimeType as StoredAttachment["mimeType"],
      bytes: buffer.length,
      width,
      height,
      buffer,
      createdAt: Date.now(),
    };
    this.attachments.set(id, item);
    if (this.attachments.size > bridgeDefaults.attachments.maxStored) {
      const oldestKey = this.attachments.keys().next().value;
      if (oldestKey) this.attachments.delete(oldestKey);
    }
    return {
      id: item.id,
      name: item.name,
      mimeType: item.mimeType,
      bytes: item.bytes,
      width,
      height,
    };
  }

  getAttachment(
    sessionId: string,
    attachmentId: string,
  ): StoredAttachment | undefined {
    const item = this.attachments.get(attachmentId);
    if (!item || item.sessionId !== sessionId) return undefined;
    return item;
  }

  async readAttachment(
    sessionId: string,
    attachmentId: string,
  ): Promise<Pick<StoredAttachment, "mimeType" | "buffer"> | undefined> {
    const upload = this.getAttachment(sessionId, attachmentId);
    if (upload) return upload;
    const generated = isGeneratedImageAttachmentId(attachmentId);
    if (!generated && !/^(?:att|preview)_[a-f0-9]{16}$/.test(attachmentId))
      return undefined;
    const conn = await this.deps.waitForLiveHost(sessionId);
    if (conn) {
      const image = await this.readHostImage(conn, {
        id: randomBytes(8).toString("hex"),
        type: "attachment",
        sessionId,
        attachmentId,
      });
      if (image) return image;
    }
    if (generated) return this.readSavedGeneratedImage(sessionId, attachmentId);
  }

  private async readSavedGeneratedImage(
    sessionId: string,
    attachmentId: string,
  ): Promise<Pick<StoredAttachment, "mimeType" | "buffer"> | undefined> {
    const index = await this.getSavedImageIndex(sessionId);
    if (!index) return undefined;
    const match = index.images.get(attachmentId);
    if (!match) return undefined;
    const [result, reference] = match;
    const buffer = await readGeneratedImageBytesAsync(
      index.filePath,
      result,
      reference,
    );
    return buffer && { mimeType: reference.mimeType, buffer };
  }

  private async getSavedImageIndex(
    sessionId: string,
  ): Promise<SavedImageIndex | undefined> {
    const cached = this.savedImageIndexCache.get(sessionId);
    if (cached) {
      try {
        const info = await stat(cached.filePath);
        if (
          info.isFile() &&
          info.mtimeMs === cached.mtimeMs &&
          info.size === cached.size
        ) {
          const allowed =
            this.deps.resolveDockerHostWorkspace(cached.primaryDir) ||
            this.deps.isWorkspaceAllowed(cached.primaryDir);
          if (allowed) {
            this.savedImageIndexCache.delete(sessionId);
            this.savedImageIndexCache.set(sessionId, cached);
            return cached;
          }
          this.savedImageIndexCache.delete(sessionId);
          return undefined;
        }
      } catch {
        // The saved session journal was removed or became unreadable.
      }
      this.savedImageIndexCache.delete(sessionId);
    }
    const pending = this.savedImageIndexInflight.get(sessionId);
    if (pending) return pending;
    const load = this.loadSavedImageIndex(sessionId).finally(() => {
      this.savedImageIndexInflight.delete(sessionId);
    });
    this.savedImageIndexInflight.set(sessionId, load);
    return load;
  }

  private async loadSavedImageIndex(
    sessionId: string,
  ): Promise<SavedImageIndex | undefined> {
    for (const [sessionsDir] of this.deps.savedSessionDirectories()) {
      try {
        const file = await SessionStore.findFileByIdAsync(
          sessionId,
          sessionsDir,
        );
        if (!file) continue;
        const info = await stat(file);
        if (!info.isFile()) continue;
        const session = await SessionStore.openReadOnlyAsync(file, {
          sessionsDir,
          includeDockerHistory: true,
        });
        try {
          const primaryDir = session.header.connectedDirs[0];
          if (
            session.header.id !== sessionId ||
            !primaryDir ||
            (!this.deps.resolveDockerHostWorkspace(primaryDir) &&
              !this.deps.isWorkspaceAllowed(primaryDir))
          )
            continue;
          const index: SavedImageIndex = {
            filePath: file,
            mtimeMs: info.mtimeMs,
            size: info.size,
            primaryDir,
            images: session.getGeneratedImageEntries(),
          };
          if (!this.deps.isClosed()) {
            this.savedImageIndexCache.delete(sessionId);
            this.savedImageIndexCache.set(sessionId, index);
            if (
              this.savedImageIndexCache.size > SAVED_IMAGE_INDEX_CACHE_LIMIT
            ) {
              const oldest = this.savedImageIndexCache.keys().next().value;
              if (oldest !== undefined)
                this.savedImageIndexCache.delete(oldest);
            }
          }
          return index;
        } finally {
          session.close();
        }
      } catch {
        // A saved session may have been removed or become unreadable.
      }
    }
    return undefined;
  }

  async readEntryMedia(
    sessionId: string,
    entryId: string,
    src: string,
    ref?: string,
  ): Promise<Pick<StoredAttachment, "mimeType" | "buffer"> | undefined> {
    const filePath =
      ref === undefined ? markdownImagePath(src) : parseDocumentRef(src, ref);
    if (!filePath) return;
    const result = await this.readLink(
      sessionId,
      entryId,
      src,
      filePath,
      true,
      ref,
    );
    if (result?.mimeType)
      return { buffer: result.buffer, mimeType: result.mimeType };
  }

  async readEntryFile(
    sessionId: string,
    entryId: string,
    src: string,
    ref?: string,
    htmlAsset = false,
  ) {
    const link = ref === undefined ? parseEntryFileLink(src) : undefined;
    const filePath =
      ref === undefined
        ? link?.filePath
        : htmlAsset
          ? parsePreviewAssetRef(src, ref)
          : parseDocumentRef(src, ref);
    if (!filePath) return;
    const result = await this.readLink(
      sessionId,
      entryId,
      src,
      filePath,
      false,
      ref,
      htmlAsset,
    );
    if (result)
      return {
        buffer: result.buffer,
        download: link?.download ?? false,
        name: path.basename(filePath),
      };
  }

  private async readLink(
    sessionId: string,
    entryId: string,
    src: string,
    filePath: string,
    image: boolean,
    ref?: string,
    htmlAsset = false,
  ) {
    const conn = await this.deps.waitForLiveHost(sessionId);
    // With `ref`, the reply links to the Markdown file that contains the path.
    const kind = image && ref === undefined ? "image" : "link";
    if (conn) {
      const snapshot = conn.snapshot;
      if (snapshot?.sessionId !== sessionId) return;
      const entry = snapshot.entries.find((item) => item.id === entryId);
      if (
        entry?.kind !== "agent" ||
        entry.streaming ||
        entry.interrupted ||
        !declaresMarkdownTarget(entry.text, src, kind)
      )
        return;
      const text = entry.text;
      const request = {
        id: randomBytes(8).toString("hex"),
        sessionId,
        entryId,
        src,
        textHash: createHash("sha256").update(text).digest("hex"),
      };
      const result =
        ref !== undefined
          ? image
            ? await this.readHostImage(conn, {
                ...request,
                type: "entry_ref",
                ref,
                image,
                ...(htmlAsset ? { htmlAsset: true } : {}),
              })
            : await this.readHostFile(conn, {
                ...request,
                type: "entry_ref",
                ref,
                image,
                ...(htmlAsset ? { htmlAsset: true } : {}),
              })
          : image
            ? await this.readHostImage(conn, {
                ...request,
                type: "entry_media",
              })
            : await this.readHostFile(conn, { ...request, type: "entry_file" });
      if (
        conn.snapshot !== snapshot ||
        !snapshot.entries.includes(entry) ||
        entry.text !== text ||
        entry.interrupted ||
        entry.streaming
      )
        return;
      return Buffer.isBuffer(result)
        ? { buffer: result, mimeType: undefined }
        : result;
    }
    return this.withSavedSession(sessionId, async (session, access) => {
      const entry = readBridgeSessionHistory(session).entries.find(
        (item) => item.id === entryId,
      );
      if (
        entry?.kind !== "agent" ||
        entry.streaming ||
        entry.interrupted ||
        !declaresMarkdownTarget(entry.text, src, kind)
      )
        return;
      return readLinkedFile(session, entry, filePath, image, access);
    });
  }

  private async listFilesFromHost(
    conn: HostConnection,
    sessionId: string,
  ): Promise<BridgeSessionFilesPayload | undefined> {
    if (conn.snapshot?.sessionId !== sessionId) return;
    try {
      const reply = await this.deps.sendRpc(conn, {
        id: randomBytes(8).toString("hex"),
        type: conn.supportsEntryFiles ? "entry_files" : "entry_artifacts",
        sessionId,
      });
      if (!reply.ok || conn !== this.deps.getLiveHost(sessionId)) return;
      return conn.supportsEntryFiles
        ? parseSessionFilesPayload(reply.data)
        : parseLegacyArtifactsPayload(reply.data);
    } catch {
      // An older or disconnecting host could not answer this request.
      return undefined;
    }
  }

  /** The files the session's replies link to, for the WebUI Files panel. */
  async listFiles(
    sessionId: string,
  ): Promise<BridgeSessionFilesPayload | undefined> {
    if (!this.deps.getLiveHost(sessionId)) this.deps.scanSessions();
    const conn = await this.deps.waitForLiveHost(sessionId);
    if (conn) {
      const live = await this.listFilesFromHost(conn, sessionId);
      if (live) return live;
      // If the host is still live, do not mask an invalid/unsupported reply with disk history.
      if (this.deps.getLiveHost(sessionId)) return undefined;
    }
    const saved = await this.withSavedSession(sessionId, (session, access) =>
      collectSessionFiles(
        session,
        readBridgeSessionHistory(session).entries,
        access,
      ),
    );
    if (saved) return saved;
    // A live host may have finished connecting while the saved journal was being read.
    const liveNow = await this.deps.waitForLiveHost(sessionId);
    if (liveNow && liveNow !== conn) {
      return this.listFilesFromHost(liveNow, sessionId);
    }
    return undefined;
  }

  /**
   * Open just this saved journal read-only. An image-heavy history view must
   * not parse every conversation on disk once per inline image.
   */
  private async withSavedSession<T>(
    sessionId: string,
    read: (
      session: SessionStore,
      access: SavedFileAccess,
    ) => Promise<T | undefined>,
  ): Promise<T | undefined> {
    for (const [sessionsDir, runtime] of this.deps.savedSessionDirectories()) {
      const journal = await SessionStore.findFileByIdAsync(
        sessionId,
        sessionsDir,
      );
      if (!journal) continue;
      const result = await this.readSavedSession(
        sessionId,
        sessionsDir,
        runtime,
        journal,
        read,
      );
      if (result !== undefined) return result;
    }
  }

  private async readSavedSession<T>(
    sessionId: string,
    sessionsDir: string,
    runtime: BridgeRuntime,
    journal: string,
    read: (
      session: SessionStore,
      access: SavedFileAccess,
    ) => Promise<T | undefined>,
  ): Promise<T | undefined> {
    let session: SessionStore | undefined;
    try {
      const stamp = journalStamp(journal);
      session = await SessionStore.openReadOnlyAsync(journal, {
        sessionsDir,
        includeDockerHistory: true,
      });
      const { id, connectedDirs } = session.header;
      const primary = connectedDirs[0];
      if (
        id !== sessionId ||
        !primary ||
        session.filePath !==
          path.join(realpathSync.native(sessionsDir), path.basename(journal))
      )
        return;
      const docker =
        runtime === "docker" || !!this.deps.resolveDockerHostWorkspace(primary);
      const workspace = (dir: string) => {
        const host = docker ? this.deps.resolveDockerHostWorkspace(dir) : dir;
        return host && this.deps.isWorkspaceAllowed(host) ? host : undefined;
      };
      const hostWorkspace = workspace(primary);
      if (!hostWorkspace) return;
      const current = () =>
        !this.deps.isClosed() &&
        !this.deps.getLiveHost(id) &&
        workspace(primary) === hostWorkspace &&
        journalStamp(journal) === stamp;
      const result = await read(session, { docker, workspace });
      if (result && current()) return result;
    } catch {
      // A removed or invalid journal cannot authorize a read.
      return undefined;
    } finally {
      session?.close();
    }
  }

  private async readHostFile(
    conn: HostConnection,
    request: Extract<BridgeIpcRequest, { type: "entry_file" | "entry_ref" }>,
  ): Promise<Buffer | undefined> {
    try {
      const reply = await this.deps.sendRpc(conn, request);
      if (!reply.ok || conn !== this.deps.getLiveHost(request.sessionId))
        return undefined;
      const data = reply.data as
        { base64?: unknown; bytes?: unknown } | undefined;
      if (
        typeof data?.base64 !== "string" ||
        typeof data.bytes !== "number" ||
        !Number.isSafeInteger(data.bytes) ||
        data.bytes < 0 ||
        data.bytes > bridgeDefaults.files.maxBytes ||
        !isCanonicalBase64(data.base64, data.bytes)
      )
        return undefined;
      const buffer = Buffer.from(data.base64, "base64");
      if (buffer.length === data.bytes) return buffer;
    } catch {
      return undefined;
    }
    return undefined;
  }

  private async readHostImage(
    conn: HostConnection,
    request:
      BridgeMediaRequest | Extract<BridgeIpcRequest, { type: "entry_ref" }>,
    linkedPath?: string,
  ): Promise<Pick<StoredAttachment, "mimeType" | "buffer"> | undefined> {
    try {
      const reply = await this.deps.sendRpc(conn, request);
      if (!reply.ok || conn !== this.deps.getLiveHost(request.sessionId))
        return undefined;
      const image = reply.data as Partial<BridgeImagePayload> | undefined;
      if (linkedPath !== undefined && image?.filePath !== linkedPath)
        return undefined;
      return decodeBridgeImage(
        image,
        request.type === "attachment"
          ? imageDefaults.maxAttachmentImageBytes
          : imageDefaults.maxImageBytes,
      );
    } catch {
      return undefined;
    }
  }

  resolveAttachmentPayloads(
    sessionId: string,
    ids: readonly string[],
  ): BridgeAttachmentPayload[] {
    const out: BridgeAttachmentPayload[] = [];
    for (const id of ids) {
      const item = this.getAttachment(sessionId, id);
      if (!item) continue;
      out.push({
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        base64: item.buffer.toString("base64"),
        bytes: item.bytes,
        width: item.width,
        height: item.height,
      });
    }
    return out;
  }
}
