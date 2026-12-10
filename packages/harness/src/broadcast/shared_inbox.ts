import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { broadcastDefaults } from "@axiom/settings";
import {
  validateCoordPayload,
  type CoordInboxEntry,
  type WorktreeCoordPayload,
} from "./worktree_coord.ts";

const {
  deliveryIdPattern,
  deliveryIdSuffixChars,
  idPattern,
  inboxKeyPattern,
  inboxRecordVersion,
  inboxRetentionMs: defaultRetentionMs,
  maxBroadcastTextBytes,
  maxIdChars,
  maxInboxRecordBytes: maxRecordBytes,
  topic: broadcastTopic,
  worktreeCoordTopic,
} = broadcastDefaults;

const managedMessageFilePattern = /^([a-f0-9]{64})\.([a-f0-9]{64})\.json$/;
const managedAckFilePattern =
  /^([a-f0-9]{64})\.([a-f0-9]{64})\.[a-f0-9]{24}\.ack$/;

type Send = {
  messageId: string;
  audience: string[] | null;
  text: string;
  topic?: typeof broadcastTopic | typeof worktreeCoordTopic;
  payload?: WorktreeCoordPayload;
};
type Delivery = { conversationId: string; deliveryId: string };
type Message = {
  version: typeof inboxRecordVersion;
  topic: typeof broadcastTopic | typeof worktreeCoordTopic;
  messageId: string;
  audience: string[] | null;
  text: string;
  payload?: WorktreeCoordPayload;
  senderId: string;
  group: string;
  createdAt: number;
  deliveries: Delivery[];
};
export type InboxEntry = {
  deliveryId: string;
  senderId: string;
  text: string;
  createdAt: number;
};

export function validBroadcastText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.trim().length > 0 &&
    Buffer.byteLength(text) <= maxBroadcastTextBytes &&
    !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(text)
  );
}

function hash(parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function deliveryId(key: string, recipient: string): string {
  return `${key}.${hash([key, recipient]).slice(0, deliveryIdSuffixChars)}`;
}

function syncDirectory(directory: string): void {
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function confirmCommit(directory: string): void {
  syncDirectory(directory);
  syncDirectory(path.dirname(directory));
}

/** Publish only complete, synced files. A concurrent writer can win the name once. */
function commit(file: string, contents: string): boolean {
  const staged = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(staged, "wx", 0o600);
  let created = false;
  try {
    try {
      writeFileSync(fd, contents, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(staged, file);
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    rmSync(staged, { force: true });
  }
  confirmCommit(path.dirname(file));
  return created;
}

function statIfPresent(file: string) {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function safeRemoveFile(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // Best-effort lazy cleanup; never fail foreground broadcast operations.
  }
}

export class SharedInbox {
  private readonly group: string;
  private readonly conversationId: string;
  private readonly messages: string;
  private readonly acks: string;
  private readonly retentionMs: number;
  private readonly now: () => number;

  constructor(options: {
    group: string;
    conversationId: string;
    messages: string;
    acks: string;
    retentionMs?: number;
    now?: () => number;
  }) {
    this.group = options.group;
    this.conversationId = options.conversationId;
    this.messages = options.messages;
    this.acks = options.acks;
    this.retentionMs = Math.max(
      1,
      Math.floor(options.retentionMs ?? defaultRetentionMs),
    );
    this.now = options.now ?? (() => Date.now());
  }

  private messageFile(key: string): string {
    return path.join(this.messages, `${this.group}.${key}.json`);
  }
  private ackFile(id: string): string {
    return path.join(this.acks, `${this.group}.${id}.ack`);
  }

  private isExpired(createdAt: number): boolean {
    return this.now() - createdAt >= this.retentionMs;
  }

  private removeExpiredMessage(key: string, message: Message): void {
    for (const delivery of message.deliveries) {
      safeRemoveFile(this.ackFile(delivery.deliveryId));
    }
    safeRemoveFile(this.messageFile(key));
  }

  private read(key: string): Message | undefined {
    const file = this.messageFile(key);
    const stat = statIfPresent(file);
    if (!stat?.isFile() || stat.size > maxRecordBytes) return undefined;
    let message: Message;
    try {
      message = JSON.parse(readFileSync(file, "utf8")) as Message;
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        return undefined;
      throw error;
    }
    const expectedKey =
      message?.topic === worktreeCoordTopic
        ? hash([
            this.group,
            message.senderId,
            worktreeCoordTopic,
            message.messageId,
          ])
        : hash([this.group, message?.senderId ?? "", message?.messageId ?? ""]);
    const validTopic =
      message?.topic === broadcastTopic ||
      message?.topic === worktreeCoordTopic;
    const validatedPayload =
      message?.topic === worktreeCoordTopic
        ? validateCoordPayload(message.payload)
        : undefined;
    if (
      message?.version !== inboxRecordVersion ||
      !validTopic ||
      message.group !== this.group ||
      typeof message.messageId !== "string" ||
      !idPattern.test(message.messageId) ||
      typeof message.senderId !== "string" ||
      !idPattern.test(message.senderId) ||
      expectedKey !== key ||
      !validBroadcastText(message.text) ||
      (message.topic === worktreeCoordTopic && !validatedPayload) ||
      !Number.isSafeInteger(message.createdAt) ||
      !Array.isArray(message.deliveries) ||
      !message.deliveries.length ||
      !message.deliveries.every(
        (delivery) =>
          typeof delivery?.conversationId === "string" &&
          idPattern.test(delivery.conversationId) &&
          delivery.deliveryId === deliveryId(key, delivery.conversationId),
      )
    )
      return undefined;
    const normalized = validatedPayload
      ? { ...message, payload: validatedPayload }
      : message;
    if (this.isExpired(normalized.createdAt)) {
      this.removeExpiredMessage(key, normalized);
      return undefined;
    }
    return normalized;
  }

  /** Lazily remove messages, acknowledgements, and stale staging files past retention. */
  pruneExpired(): number {
    let removed = 0;
    const wallNow = Date.now();
    const isStaleOnDisk = (mtimeMs: number) =>
      wallNow - mtimeMs >= this.retentionMs;

    let messageEntries: string[];
    try {
      messageEntries = readdirSync(this.messages);
    } catch {
      messageEntries = [];
    }
    for (const name of messageEntries) {
      const file = path.join(this.messages, name);
      const stat = statIfPresent(file);
      if (!stat?.isFile()) continue;
      if (name.endsWith(".tmp")) {
        if (isStaleOnDisk(stat.mtimeMs)) {
          safeRemoveFile(file);
          removed++;
        }
        continue;
      }
      const match = managedMessageFilePattern.exec(name);
      if (!match) continue;
      const [, fileGroup, key] = match;
      if (fileGroup === this.group) {
        const before = statIfPresent(file);
        const live = this.read(key!);
        if (!live && before) {
          if (!statIfPresent(file)) {
            removed++;
          } else if (isStaleOnDisk(stat.mtimeMs)) {
            safeRemoveFile(file);
            removed++;
          }
        }
      } else if (isStaleOnDisk(stat.mtimeMs)) {
        safeRemoveFile(file);
        removed++;
      }
    }

    let ackEntries: string[];
    try {
      ackEntries = readdirSync(this.acks);
    } catch {
      ackEntries = [];
    }
    for (const name of ackEntries) {
      const file = path.join(this.acks, name);
      const stat = statIfPresent(file);
      if (!stat?.isFile()) continue;
      if (name.endsWith(".tmp")) {
        if (isStaleOnDisk(stat.mtimeMs)) {
          safeRemoveFile(file);
          removed++;
        }
        continue;
      }
      const match = managedAckFilePattern.exec(name);
      if (!match) continue;
      const [, fileGroup, key] = match;
      const parentMessage = path.join(
        this.messages,
        `${fileGroup}.${key}.json`,
      );
      if (!statIfPresent(parentMessage) || isStaleOnDisk(stat.mtimeMs)) {
        safeRemoveFile(file);
        removed++;
      }
    }

    return removed;
  }

  send(
    options: Send,
    resolveRecipients: () => string[],
  ): { key: string; recipients: string[]; reused: boolean } {
    const recordTopic = options.topic ?? broadcastTopic;
    if (!idPattern.test(options.messageId))
      throw new Error(
        `Message ID must be 1–${maxIdChars} letters, digits, underscores or hyphens.`,
      );
    if (!validBroadcastText(options.text))
      throw new Error(
        `Broadcast text must be one line of 1–${maxBroadcastTextBytes} bytes without control characters.`,
      );
    let payload: WorktreeCoordPayload | undefined;
    if (recordTopic === worktreeCoordTopic) {
      payload = validateCoordPayload(options.payload);
      if (!payload)
        throw new Error("Invalid worktree coordination message payload.");
    }
    const key =
      recordTopic === worktreeCoordTopic
        ? hash([
            this.group,
            this.conversationId,
            worktreeCoordTopic,
            options.messageId,
          ])
        : hash([this.group, this.conversationId, options.messageId]);
    const existing = this.read(key);
    if (existing)
      return this.reuse(key, existing, {
        ...options,
        topic: recordTopic,
        payload,
      });
    const recipients = resolveRecipients();
    if (!recipients.length)
      throw new Error("No eligible broadcast recipients.");
    const message: Message = {
      messageId: options.messageId,
      audience: options.audience,
      text: options.text,
      ...(payload ? { payload } : {}),
      version: inboxRecordVersion,
      topic: recordTopic,
      senderId: this.conversationId,
      group: this.group,
      createdAt: this.now(),
      deliveries: recipients.map((conversationId) => ({
        conversationId,
        deliveryId: deliveryId(key, conversationId),
      })),
    };
    const serialized = JSON.stringify(message);
    if (Buffer.byteLength(serialized) > maxRecordBytes)
      throw new Error("Too many recipients for one durable broadcast.");
    if (commit(this.messageFile(key), serialized))
      return { key, recipients, reused: false };
    const committed = this.read(key);
    if (!committed)
      throw new Error("The existing durable broadcast could not be read.");
    return this.reuse(key, committed, {
      ...options,
      topic: recordTopic,
      payload,
    });
  }

  private reuse(key: string, message: Message, options: Send) {
    if (
      message.topic !== (options.topic ?? broadcastTopic) ||
      message.text !== options.text ||
      JSON.stringify(message.audience) !== JSON.stringify(options.audience) ||
      JSON.stringify(message.payload ?? null) !==
        JSON.stringify(options.payload ?? null)
    ) {
      throw new Error(
        "Message ID is already used for a different durable broadcast.",
      );
    }
    // The first process may have linked the file and stopped before syncing its directory.
    confirmCommit(this.messages);
    return {
      key,
      recipients: message.deliveries.map(
        ({ conversationId }) => conversationId,
      ),
      reused: true,
    };
  }

  private hasAcknowledgement(id: string): boolean {
    const stat = statIfPresent(this.ackFile(id));
    return Boolean(stat?.isFile() && stat.size === 0);
  }

  private findPendingDelivery(message: Message): Delivery | undefined {
    const delivery = message.deliveries.find(
      ({ conversationId }) => conversationId === this.conversationId,
    );
    return delivery && !this.hasAcknowledgement(delivery.deliveryId)
      ? delivery
      : undefined;
  }

  private pendingFrom(message: Message): InboxEntry | undefined {
    if (message.topic !== broadcastTopic) return undefined;
    const delivery = this.findPendingDelivery(message);
    return delivery
      ? {
          deliveryId: delivery.deliveryId,
          senderId: message.senderId,
          text: message.text,
          createdAt: message.createdAt,
        }
      : undefined;
  }

  private pendingCoordFrom(message: Message): CoordInboxEntry | undefined {
    if (message.topic !== worktreeCoordTopic || !message.payload)
      return undefined;
    const delivery = this.findPendingDelivery(message);
    return delivery
      ? {
          deliveryId: delivery.deliveryId,
          senderId: message.senderId,
          summary: message.text,
          payload: message.payload,
          createdAt: message.createdAt,
        }
      : undefined;
  }

  private readHint<T>(
    key: string,
    senderId: string,
    project: (message: Message) => T | undefined,
  ): T | undefined {
    if (!inboxKeyPattern.test(key)) return undefined;
    const message = this.read(key);
    return message?.senderId === senderId ? project(message) : undefined;
  }

  private listEntries<T extends { createdAt: number; deliveryId: string }>(
    project: (message: Message) => T | undefined,
  ): T[] {
    const prefix = `${this.group}.`;
    const entries: T[] = [];
    for (const name of readdirSync(this.messages)) {
      if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
      const key = name.slice(prefix.length, -5);
      if (!inboxKeyPattern.test(key)) continue;
      const message = this.read(key);
      const entry = message && project(message);
      if (entry) entries.push(entry);
    }
    return entries.sort(
      (a, b) =>
        b.createdAt - a.createdAt || a.deliveryId.localeCompare(b.deliveryId),
    );
  }

  fromHint(key: string, senderId: string): InboxEntry | undefined {
    return this.readHint(key, senderId, (message) => this.pendingFrom(message));
  }

  fromCoordHint(key: string, senderId: string): CoordInboxEntry | undefined {
    return this.readHint(key, senderId, (message) =>
      this.pendingCoordFrom(message),
    );
  }

  list(): InboxEntry[] {
    return this.listEntries((message) => this.pendingFrom(message));
  }

  listCoord(): CoordInboxEntry[] {
    return this.listEntries((message) => this.pendingCoordFrom(message));
  }

  acknowledge(id: string): boolean {
    const key = deliveryIdPattern.exec(id)?.[1];
    const message = key && this.read(key);
    if (
      !message ||
      !message.deliveries.some(
        (delivery) =>
          delivery.conversationId === this.conversationId &&
          delivery.deliveryId === id,
      )
    ) {
      throw new Error("Unknown inbox delivery for this conversation.");
    }
    if (this.hasAcknowledgement(id)) {
      confirmCommit(this.acks);
      return false;
    }
    // The recipient can read the message as soon as its sender links it. Make
    // that directory entry durable before committing its acknowledgement.
    confirmCommit(this.messages);
    const created = commit(this.ackFile(id), "");
    if (!created && !this.hasAcknowledgement(id))
      throw new Error("The existing inbox acknowledgement could not be read.");
    return created;
  }
}
