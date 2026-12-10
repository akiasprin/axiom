import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import type { AgentEvent, SessionStore } from "@axiom/harness";
import { collectSessionFiles } from "../../../bridge/src/session_files.ts";
import {
  parseDocumentRef,
  parseEntryFileLink,
  parsePreviewAssetRef,
  readLinkedFile,
} from "../../../bridge/src/entry_file.ts";
import {
  declaresMarkdownTarget,
  markdownImagePath,
} from "../../../bridge/src/hub_helpers.ts";
import { bridgeDefaults, imageDefaults } from "@axiom/settings";
import type {
  BridgeAttachmentMeta,
  BridgeEntry,
  BridgeImagePayload,
  BridgeIpcRequest,
  BridgeSessionFilesPayload,
  BridgeToolCallItem,
} from "../../../bridge/src/protocol.ts";
import {
  isGeneratedImageAttachmentId,
  readBridgeGeneratedImage,
} from "../../../bridge/src/session_history.ts";
import type { BridgeToolsEntry } from "./bridge_host_helpers.ts";

export interface BridgeHostMediaContext {
  isClosed: () => boolean;
  getSession: () => SessionStore;
  getEntries: () => readonly BridgeEntry[];
  emitEntry: (entry: BridgeEntry) => void;
}

export class BridgeHostMedia {
  private readonly toolAttachments = new Map<string, BridgeImagePayload>();
  private toolAttachmentBytes = 0;
  private readonly imagePreviews = new Map<
    string,
    {
      image: BridgeImagePayload;
      entry: BridgeToolsEntry;
      item: BridgeToolCallItem;
    }
  >();
  private imagePreviewBytes = 0;
  private readonly ctx: BridgeHostMediaContext;

  constructor(ctx: BridgeHostMediaContext) {
    this.ctx = ctx;
  }

  clearAll(publishPreviews: boolean): void {
    this.clearImagePreviews(publishPreviews);
    this.toolAttachments.clear();
    this.toolAttachmentBytes = 0;
  }

  getAttachment(attachmentId: string): BridgeImagePayload | undefined {
    return isGeneratedImageAttachmentId(attachmentId)
      ? readBridgeGeneratedImage(this.ctx.getSession(), attachmentId)
      : (this.imagePreviews.get(attachmentId)?.image ??
          this.toolAttachments.get(attachmentId));
  }

  storeImagePreview(
    entry: BridgeToolsEntry,
    item: BridgeToolCallItem,
    {
      index,
      image,
    }: Extract<AgentEvent, { type: "tool_image_preview" }>["preview"],
  ): void {
    if (item.imagePreview && index <= item.imagePreview.index) return;
    const { mimeType } = image;
    const base64 = image.payload.data;
    const bytes = Buffer.byteLength(base64, "base64");
    if (bytes <= 0 || bytes > imageDefaults.maxAttachmentImageBytes) return;

    this.removeImagePreview(item);
    const id = `preview_${randomBytes(8).toString("hex")}`;
    const name = `preview-${index + 1}.${mimeType.slice("image/".length)}`;
    item.imagePreview = { index, attachment: { id, name, mimeType, bytes } };
    this.imagePreviews.set(id, {
      image: { mimeType, base64, bytes },
      entry,
      item,
    });
    this.imagePreviewBytes += bytes;

    const changed = new Set([entry]);
    while (
      this.imagePreviewBytes > imageDefaults.maxRequestImageBytes ||
      this.imagePreviews.size > bridgeDefaults.attachments.maxToolAttachments
    ) {
      const oldest = this.imagePreviews.values().next().value!;
      this.removeImagePreview(oldest.item);
      changed.add(oldest.entry);
    }
    for (const modified of changed)
      this.ctx.emitEntry(structuredClone(modified));
  }

  removeImagePreview(item: BridgeToolCallItem): void {
    if (!item.imagePreview) return;
    const { id, bytes } = item.imagePreview.attachment;
    this.imagePreviews.delete(id);
    this.imagePreviewBytes -= bytes;
    delete item.imagePreview;
  }

  clearImagePreviews(publish: boolean): void {
    const changed = new Set<BridgeToolsEntry>();
    for (const { entry, item } of this.imagePreviews.values()) {
      this.removeImagePreview(item);
      changed.add(entry);
    }
    if (publish) {
      for (const entry of changed) this.ctx.emitEntry(structuredClone(entry));
    }
  }

  storeToolImages(
    images: NonNullable<
      Extract<AgentEvent, { type: "tool_call_end" }>["images"]
    >,
    filePath: unknown,
  ): BridgeAttachmentMeta[] {
    const attachments: BridgeAttachmentMeta[] = [];
    const fileName =
      typeof filePath === "string"
        ? path
            .basename(filePath)
            .slice(0, bridgeDefaults.attachments.maxNameChars)
        : "";
    for (const image of images) {
      if (image.payload.kind !== "inline") continue;
      const base64 = image.payload.data;
      const bytes = Buffer.byteLength(base64, "base64");
      if (bytes <= 0 || bytes > imageDefaults.maxAttachmentImageBytes) continue;
      const id = `att_${randomBytes(8).toString("hex")}`;
      const name =
        fileName ||
        `image-${attachments.length + 1}.${image.mimeType.slice("image/".length)}`;
      this.toolAttachments.set(id, { mimeType: image.mimeType, base64, bytes });
      this.toolAttachmentBytes += bytes;
      attachments.push({ id, name, mimeType: image.mimeType, bytes });
    }
    while (
      this.toolAttachmentBytes > imageDefaults.maxRequestImageBytes ||
      this.toolAttachments.size > bridgeDefaults.attachments.maxToolAttachments
    ) {
      const [id, image] = this.toolAttachments.entries().next().value!;
      this.toolAttachments.delete(id);
      this.toolAttachmentBytes -= image.bytes;
    }
    return attachments;
  }

  private async readLink(
    req: Extract<
      BridgeIpcRequest,
      { type: "entry_file" | "entry_media" | "entry_ref" }
    >,
  ) {
    const session = this.ctx.getSession();
    const entry = this.ctx.getEntries().find((item) => item.id === req.entryId);
    const inDocument = req.type === "entry_ref";
    const image = inDocument ? req.image === true : req.type === "entry_media";
    if (
      req.sessionId !== session.header.id ||
      typeof req.src !== "string" ||
      entry?.kind !== "agent" ||
      entry.streaming ||
      entry.interrupted ||
      createHash("sha256").update(entry.text).digest("hex") !== req.textHash ||
      // With `ref`, the reply links to the Markdown file that contains the path.
      !declaresMarkdownTarget(
        entry.text,
        req.src,
        image && !inDocument ? "image" : "link",
      )
    )
      return;
    const filePath = inDocument
      ? req.htmlAsset
        ? parsePreviewAssetRef(req.src, req.ref)
        : parseDocumentRef(req.src, req.ref)
      : image
        ? markdownImagePath(req.src)
        : parseEntryFileLink(req.src)?.filePath;
    if (!filePath) return;
    const { text, requestId } = entry;
    const file = await readLinkedFile(session, entry, filePath, image);
    if (
      !file ||
      this.ctx.isClosed() ||
      session !== this.ctx.getSession() ||
      !this.ctx.getEntries().includes(entry) ||
      entry.text !== text ||
      entry.requestId !== requestId ||
      entry.streaming ||
      entry.interrupted
    )
      return;
    return {
      base64: file.buffer.toString("base64"),
      bytes: file.buffer.length,
      mimeType: file.mimeType,
    };
  }

  async readEntryMedia(
    req: Extract<BridgeIpcRequest, { type: "entry_media" }>,
  ): Promise<BridgeImagePayload | undefined> {
    const file = await this.readLink(req);
    if (file?.mimeType) return { ...file, mimeType: file.mimeType };
  }

  async readEntryFile(req: Extract<BridgeIpcRequest, { type: "entry_file" }>) {
    return this.readLink(req);
  }

  /** A relative file or image inside a Markdown file the reply links to. */
  async readEntryRef(req: Extract<BridgeIpcRequest, { type: "entry_ref" }>) {
    const file = await this.readLink(req);
    if (file && (!req.image || file.mimeType)) return file;
  }

  /** The files the session's replies link to, for the WebUI Files panel. */
  async listFiles(
    req: Extract<BridgeIpcRequest, { type: "entry_files" | "entry_artifacts" }>,
  ): Promise<BridgeSessionFilesPayload | undefined> {
    const session = this.ctx.getSession();
    if (req.sessionId !== session.header.id) return;
    const listing = await collectSessionFiles(session, this.ctx.getEntries());
    if (!this.ctx.isClosed() && session === this.ctx.getSession())
      return listing;
  }
}
