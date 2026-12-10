import { createHash, randomBytes } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { broadcastDefaults } from "@axiom/settings";
import {
  SharedInbox,
  validBroadcastText,
  type InboxEntry,
} from "./shared_inbox.ts";
import {
  validateCoordPayload,
  validateCoordStatus,
  type CoordInboxEntry,
  type CoordPeerSnapshot,
  type WorktreeCoordPayload,
  type WorktreeCoordStatus,
} from "./worktree_coord.ts";

export * from "./worktree_coord.ts";

const {
  generatedIdBytes,
  idPattern,
  maxBroadcastTextBytes,
  maxCoordFrameBytes,
  maxFrameBytes,
  ownerPattern,
  protocolVersion: version,
  requestTimeoutMs,
  topic,
  worktreeCoordTopic,
} = broadcastDefaults;

type Identity = { conversationId: string; ownerId: string };
type BroadcastTopic = typeof topic | typeof worktreeCoordTopic;
type Operation =
  | { op: "get_status" }
  | { op: "status_changed" }
  | { op: "notify"; messageId: string; text: string }
  | { op: "inbox_hint"; key: string }
  | {
      op: "coord_notify";
      messageId: string;
      summary: string;
      payload: WorktreeCoordPayload;
    };
type Request = {
  version: typeof version;
  topic: BroadcastTopic;
  sender: Identity;
  recipient: Identity;
} & Operation;
type Reply = { version: typeof version; owner: Identity } & (
  | { accepted: boolean }
  | { revision: number; text: string | null }
  | { revision: number; coordStatus: WorktreeCoordStatus | null }
);
type Audience = ReadonlySet<string> | null;
type Peer = Identity &
  (
    | { availability: "ready"; revision: number; text: string | null }
    | { availability: "unavailable" }
  );

export type BroadcastEvent =
  | { type: "status_changed"; senderId: string }
  | { type: "notification"; senderId: string; messageId: string; text: string }
  | { type: "inbox_delivery"; delivery: InboxEntry }
  | {
      type: "coord_notification";
      senderId: string;
      messageId: string;
      summary: string;
      payload: WorktreeCoordPayload;
    }
  | { type: "coord_inbox_delivery"; delivery: CoordInboxEntry };

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function identity(value: unknown): Identity | undefined {
  const entry = object(value);
  if (
    typeof entry?.conversationId !== "string" ||
    !idPattern.test(entry.conversationId) ||
    typeof entry.ownerId !== "string" ||
    !ownerPattern.test(entry.ownerId)
  )
    return undefined;
  return { conversationId: entry.conversationId, ownerId: entry.ownerId };
}

function sameIdentity(left: Identity | undefined, right: Identity): boolean {
  return (
    left?.conversationId === right.conversationId &&
    left.ownerId === right.ownerId
  );
}

function privateDirectory(directory: string, uid: number): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(
      `Broadcast directory must be private and owned by the current user: ${directory}`,
    );
  }
  return realpathSync(directory);
}

function publish(file: string, value: unknown): boolean {
  const staged = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(staged, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  try {
    linkSync(staged, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(staged, { force: true });
  }
}

function readRecord(file: string): unknown {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > maxFrameBytes) return undefined;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return undefined;
    throw error;
  }
}

async function readFrame(
  socket: Socket,
  limit = maxCoordFrameBytes,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    const end = chunk.indexOf(10);
    const part = end === -1 ? chunk : chunk.subarray(0, end);
    bytes += part.length;
    if (bytes > limit) throw new Error("Broadcast frame is too large.");
    chunks.push(part);
    if (end !== -1)
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.concat(chunks, bytes),
        ),
      );
  }
  throw new Error("Broadcast peer closed before sending a frame.");
}

async function query<T>(
  peers: readonly Identity[],
  request: (peer: Identity, signal: AbortSignal) => Promise<T>,
): Promise<T[]> {
  const { peerBatchSize, refreshTimeoutMs } = broadcastDefaults;
  const signal = AbortSignal.timeout(refreshTimeoutMs);
  const results: T[] = [];
  for (let offset = 0; offset < peers.length; offset += peerBatchSize) {
    results.push(
      ...(await Promise.all(
        peers
          .slice(offset, offset + peerBatchSize)
          .map((peer) => request(peer, signal)),
      )),
    );
  }
  return results;
}

export class SharedBroadcast {
  readonly self: Identity;
  private readonly server = createServer((socket) => {
    void this.receive(socket);
  });
  private readonly sockets = new Set<Socket>();
  private readonly noticedDeliveries = new Set<string>();
  private closed = false;
  private registered = false;
  private status: { text: string; audience: Audience } | null = null;
  private revision = 0;
  private coordStatus: WorktreeCoordStatus | null = null;
  private coordRevision = 0;

  private readonly group: string;
  private readonly conversations: string;
  private readonly discovery: string;
  private readonly runtime: string;
  private readonly onEvent: (event: BroadcastEvent) => void;
  private readonly inbox: SharedInbox;

  private constructor(
    conversationId: string,
    group: string,
    conversations: string,
    discovery: string,
    runtime: string,
    onEvent: (event: BroadcastEvent) => void,
    inbox: SharedInbox,
  ) {
    this.self = {
      conversationId,
      ownerId: randomBytes(generatedIdBytes).toString("hex"),
    };
    this.group = group;
    this.conversations = conversations;
    this.discovery = discovery;
    this.runtime = runtime;
    this.onEvent = onEvent;
    this.inbox = inbox;
  }

  static async open(options: {
    conversationId: string;
    transcript: string;
    primaryWorkspace: string;
    directory?: string;
    onEvent: (event: BroadcastEvent) => void;
  }): Promise<SharedBroadcast> {
    const uid = process.getuid?.();
    if (uid === undefined)
      throw new Error("Shared broadcast requires a local Unix socket.");
    if (!idPattern.test(options.conversationId))
      throw new Error("Invalid broadcast conversation ID.");
    const root = privateDirectory(
      path.resolve(
        options.directory ?? path.join(homedir(), ".axiom", "broadcast"),
      ),
      uid,
    );
    const groups = privateDirectory(path.join(root, "groups"), uid);
    const conversations = privateDirectory(
      path.join(root, "conversations"),
      uid,
    );
    const preferredRuntime = path.join(root, "sockets");
    const runtime = privateDirectory(
      Buffer.byteLength(
        path.join(preferredRuntime, `${"0".repeat(generatedIdBytes * 2)}.sock`),
      ) <= broadcastDefaults.maxSocketPathBytes
        ? preferredRuntime
        : path.join(realpathSync("/tmp"), `axiom-broadcast-${uid}`),
      uid,
    );
    const group = createHash("sha256")
      .update(realpathSync(options.primaryWorkspace))
      .digest("hex");
    const discovery = privateDirectory(path.join(groups, group), uid);
    const inbox = new SharedInbox({
      group,
      conversationId: options.conversationId,
      messages: privateDirectory(path.join(root, "messages"), uid),
      acks: privateDirectory(path.join(root, "acks"), uid),
    });
    inbox.pruneExpired();
    const service = new SharedBroadcast(
      options.conversationId,
      group,
      conversations,
      discovery,
      runtime,
      options.onEvent,
      inbox,
    );
    const endpoint = service.endpoint(service.self.ownerId);
    if (Buffer.byteLength(endpoint) > broadcastDefaults.maxSocketPathBytes)
      throw new Error("Broadcast socket path is too long.");
    const record = path.join(conversations, `${options.conversationId}.json`);
    const transcript = realpathSync(options.transcript);
    if (!publish(record, { version, group, transcript })) {
      const saved = object(readRecord(record));
      if (
        saved?.version !== version ||
        saved.group !== group ||
        saved.transcript !== transcript
      ) {
        throw new Error(
          "Broadcast conversation ID is already bound to a different transcript or group.",
        );
      }
    }
    service.server.maxConnections = broadcastDefaults.maxConnections;
    try {
      await new Promise<void>((resolve, reject) => {
        service.server.once("error", reject);
        service.server.listen(endpoint, () => {
          service.server.off("error", reject);
          resolve();
        });
      });
      if (
        !publish(service.entry(service.self.ownerId), {
          version,
          ...service.self,
        })
      )
        throw new Error("Broadcast owner ID already exists.");
      service.registered = true;
      return service;
    } catch (error) {
      service.close();
      throw error;
    }
  }

  private endpoint(ownerId: string): string {
    return path.join(this.runtime, `${ownerId}.sock`);
  }
  private entry(ownerId: string): string {
    return path.join(this.discovery, `${ownerId}.json`);
  }

  private discovered(ownerId: string): Identity | undefined {
    const record = object(readRecord(this.entry(ownerId)));
    return record?.version === version && record.ownerId === ownerId
      ? identity(record)
      : undefined;
  }

  private peers(): Identity[] {
    return readdirSync(this.discovery)
      .flatMap((file) => {
        const ownerId = file.slice(0, -5);
        if (
          !file.endsWith(".json") ||
          !ownerPattern.test(ownerId) ||
          ownerId === this.self.ownerId
        )
          return [];
        const peer = this.discovered(ownerId);
        return peer ? [peer] : [];
      })
      .sort(
        (a, b) =>
          a.conversationId.localeCompare(b.conversationId) ||
          a.ownerId.localeCompare(b.ownerId),
      );
  }

  private async receive(socket: Socket): Promise<void> {
    if (this.closed) {
      socket.destroy();
      return;
    }
    const timer = setTimeout(() => socket.destroy(), requestTimeoutMs);
    this.sockets.add(socket);
    socket.once("close", () => {
      clearTimeout(timer);
      this.sockets.delete(socket);
    });
    socket.on("error", () => {});
    try {
      const request = object(await readFrame(socket, maxCoordFrameBytes));
      const reqTopic = request?.topic;
      const validTopic = reqTopic === topic || reqTopic === worktreeCoordTopic;
      if (
        this.closed ||
        request?.version !== version ||
        !validTopic ||
        !sameIdentity(identity(request.recipient), this.self)
      ) {
        socket.end();
        return;
      }
      const sender = identity(request.sender);
      if (!sender || !sameIdentity(this.discovered(sender.ownerId), sender)) {
        socket.end();
        return;
      }
      let reply: Reply;
      const envelope = { version, owner: this.self } as const;
      if (reqTopic === worktreeCoordTopic) {
        if (request.op === "get_status") {
          reply = {
            ...envelope,
            revision: this.coordStatus ? this.coordRevision : 0,
            coordStatus: this.coordStatus,
          };
        } else if (
          request.op === "coord_notify" &&
          typeof request.messageId === "string" &&
          ownerPattern.test(request.messageId) &&
          validBroadcastText(request.summary)
        ) {
          const payload = validateCoordPayload(request.payload);
          if (payload) {
            this.onEvent({
              type: "coord_notification",
              senderId: sender.conversationId,
              messageId: request.messageId,
              summary: request.summary,
              payload,
            });
            reply = { ...envelope, accepted: true };
          } else {
            reply = { ...envelope, accepted: false };
          }
        } else if (
          request.op === "inbox_hint" &&
          typeof request.key === "string"
        ) {
          const entry = this.inbox.fromCoordHint(
            request.key,
            sender.conversationId,
          );
          if (entry && !this.noticedDeliveries.has(entry.deliveryId)) {
            this.onEvent({ type: "coord_inbox_delivery", delivery: entry });
            this.noticedDeliveries.add(entry.deliveryId);
          }
          reply = { ...envelope, accepted: entry !== undefined };
        } else reply = { ...envelope, accepted: false };
        socket.end(`${JSON.stringify(reply)}\n`);
        return;
      }
      if (request.op === "get_status") {
        const status = this.status;
        const visible =
          status &&
          (!status.audience || status.audience.has(sender.conversationId));
        reply = {
          ...envelope,
          revision: visible ? this.revision : 0,
          text: visible ? status.text : null,
        };
      } else if (request.op === "status_changed") {
        this.onEvent({
          type: "status_changed",
          senderId: sender.conversationId,
        });
        reply = { ...envelope, accepted: true };
      } else if (
        request.op === "notify" &&
        typeof request.messageId === "string" &&
        ownerPattern.test(request.messageId) &&
        validBroadcastText(request.text)
      ) {
        this.onEvent({
          type: "notification",
          senderId: sender.conversationId,
          messageId: request.messageId,
          text: request.text,
        });
        reply = { ...envelope, accepted: true };
      } else if (
        request.op === "inbox_hint" &&
        typeof request.key === "string"
      ) {
        const entry = this.inbox.fromHint(request.key, sender.conversationId);
        if (entry && !this.noticedDeliveries.has(entry.deliveryId)) {
          this.onEvent({ type: "inbox_delivery", delivery: entry });
          this.noticedDeliveries.add(entry.deliveryId);
        }
        reply = { ...envelope, accepted: entry !== undefined };
      } else reply = { ...envelope, accepted: false };
      socket.end(`${JSON.stringify(reply)}\n`);
    } catch {
      socket.destroy();
    }
  }

  private async request(
    peer: Identity,
    operation: Operation,
    signal: AbortSignal,
    requestTopic: BroadcastTopic = topic,
  ): Promise<Record<string, unknown> | "offline" | "unavailable"> {
    if (signal.aborted) return "unavailable";
    const socket = createConnection({
      path: this.endpoint(peer.ownerId),
      signal,
    });
    const timer = setTimeout(() => socket.destroy(), requestTimeoutMs);
    try {
      const frame: Request = {
        version,
        topic: requestTopic,
        sender: this.self,
        recipient: peer,
        ...operation,
      };
      socket.write(`${JSON.stringify(frame)}\n`);
      const reply = object(
        await readFrame(
          socket,
          requestTopic === worktreeCoordTopic
            ? maxCoordFrameBytes
            : maxFrameBytes,
        ),
      );
      if (
        operation.op === "get_status" &&
        !sameIdentity(this.discovered(peer.ownerId), peer)
      )
        return "offline";
      return reply?.version === version &&
        sameIdentity(identity(reply.owner), peer)
        ? reply
        : "unavailable";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ECONNREFUSED" && code !== "ENOENT") return "unavailable";
      // An activation publishes only after listen and never reuses its socket name.
      rmSync(this.entry(peer.ownerId), { force: true });
      rmSync(this.endpoint(peer.ownerId), { force: true });
      return "offline";
    } finally {
      clearTimeout(timer);
      socket.destroy();
    }
  }

  private audience(selection: string): Audience {
    if (selection === "*") return null;
    const recipients = new Set(selection.split(","));
    for (const id of recipients) {
      if (!idPattern.test(id) || id === this.self.conversationId)
        throw new Error(`Invalid broadcast recipient: ${id}`);
      if (!this.isGroupMember(id))
        throw new Error(`Unknown or unauthorized broadcast recipient: ${id}`);
    }
    return recipients;
  }

  private isGroupMember(id: string): boolean {
    const saved = object(
      readRecord(path.join(this.conversations, `${id}.json`)),
    );
    return saved?.version === version && saved.group === this.group;
  }

  private groupRecipients(): string[] {
    return readdirSync(this.conversations)
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -5))
      .filter(
        (id) =>
          id !== this.self.conversationId &&
          idPattern.test(id) &&
          this.isGroupMember(id),
      )
      .sort();
  }

  private async queryStatusPeers<T>(
    requestTopic: BroadcastTopic,
    parse: (
      peer: Identity,
      reply: Record<string, unknown>,
      revision: number,
    ) => T | undefined,
    unavailable: (peer: Identity) => T,
  ): Promise<T[]> {
    const results = await query(
      this.peers(),
      async (peer, signal): Promise<T | null> => {
        const reply = await this.request(
          peer,
          { op: "get_status" },
          signal,
          requestTopic,
        );
        if (reply === "offline") return null;
        if (
          reply === "unavailable" ||
          !Number.isSafeInteger(reply.revision) ||
          Number(reply.revision) < 0
        ) {
          return unavailable(peer);
        }
        return parse(peer, reply, Number(reply.revision)) ?? unavailable(peer);
      },
    );
    return results.filter((peer): peer is T => peer !== null);
  }

  private async dispatchNotify(
    selection: string,
    requestTopic: BroadcastTopic,
    makeOp: (messageId: string) => Operation,
  ): Promise<{
    delivered: string[];
    offline: string[];
    unavailable: string[];
  }> {
    const audience = this.audience(selection);
    const peers = this.peers().filter(
      ({ conversationId }) => !audience || audience.has(conversationId),
    );
    const messageId = randomBytes(generatedIdBytes).toString("hex");
    const op = makeOp(messageId);
    const outcomes = await query(peers, async (peer, signal) => {
      const reply = await this.request(peer, op, signal, requestTopic);
      const state =
        typeof reply === "string"
          ? reply
          : reply.accepted === true
            ? "delivered"
            : "unavailable";
      return { id: peer.conversationId, state } as const;
    });
    const delivered = new Set(
      outcomes
        .filter((result) => result.state === "delivered")
        .map(({ id }) => id),
    );
    const unavailable = new Set(
      outcomes
        .filter(
          (result) =>
            result.state === "unavailable" && !delivered.has(result.id),
        )
        .map(({ id }) => id),
    );
    const offline = [
      ...(audience ??
        new Set(peers.map(({ conversationId }) => conversationId))),
    ].filter((id) => !delivered.has(id) && !unavailable.has(id));
    return {
      delivered: [...delivered],
      offline,
      unavailable: [...unavailable],
    };
  }

  private async dispatchDurable(params: {
    selection: string;
    text: string;
    messageId: string;
    requestTopic: BroadcastTopic;
    payload?: WorktreeCoordPayload;
    errorLabel: string;
  }): Promise<{
    messageId: string;
    recipients: number;
    reused: boolean;
    key: string;
  }> {
    const audience =
      params.selection === "*"
        ? null
        : [...new Set(params.selection.split(","))].sort();
    let sent: ReturnType<SharedInbox["send"]>;
    try {
      sent = this.inbox.send(
        {
          messageId: params.messageId,
          audience,
          text: params.text,
          ...(params.requestTopic === worktreeCoordTopic
            ? { topic: worktreeCoordTopic, payload: params.payload }
            : {}),
        },
        () => {
          const explicit = this.audience(params.selection);
          return explicit ? [...explicit].sort() : this.groupRecipients();
        },
      );
    } catch (error) {
      throw new Error(
        `${params.errorLabel} ${params.messageId}: ${(error as Error).message}`,
        { cause: error },
      );
    }
    try {
      const recipients = new Set(sent.recipients);
      const peers = this.peers().filter(({ conversationId }) =>
        recipients.has(conversationId),
      );
      await query(peers, (peer, signal) =>
        this.request(
          peer,
          { op: "inbox_hint", key: sent.key },
          signal,
          params.requestTopic,
        ),
      );
    } catch {
      /* The committed message can still be read locally if a live hint fails. */
    }
    return {
      messageId: params.messageId,
      recipients: sent.recipients.length,
      reused: sent.reused,
      key: sent.key,
    };
  }

  async listStatus(): Promise<{ own: string | null; peers: Peer[] }> {
    const peers = await this.queryStatusPeers<Peer>(
      topic,
      (peer, reply, revision) =>
        reply.text === null || validBroadcastText(reply.text)
          ? {
              ...peer,
              availability: "ready",
              revision,
              text: reply.text,
            }
          : undefined,
      (peer) => ({ ...peer, availability: "unavailable" }),
    );
    return { own: this.status?.text ?? null, peers };
  }

  async setStatus(selection: string, text: string | null): Promise<void> {
    if (text !== null && !validBroadcastText(text))
      throw new Error(
        `Broadcast text must be one line of 1–${maxBroadcastTextBytes} bytes without control characters.`,
      );
    const previous = this.status;
    const next =
      text === null ? null : { text, audience: this.audience(selection) };
    this.status = next;
    this.revision++;
    const peers = this.peers().filter(({ conversationId }) =>
      [previous, next].some(
        (status) =>
          status && (!status.audience || status.audience.has(conversationId)),
      ),
    );
    await query(peers, (peer, signal) =>
      this.request(peer, { op: "status_changed" }, signal),
    );
  }

  async notify(
    selection: string,
    text: string,
  ): Promise<{
    delivered: string[];
    offline: string[];
    unavailable: string[];
  }> {
    if (!validBroadcastText(text))
      throw new Error(
        `Broadcast text must be one line of 1–${maxBroadcastTextBytes} bytes without control characters.`,
      );
    return this.dispatchNotify(selection, topic, (messageId) => ({
      op: "notify",
      messageId,
      text,
    }));
  }

  async sendDurable(
    selection: string,
    text: string,
    messageId = randomBytes(generatedIdBytes).toString("hex"),
  ) {
    const { recipients, reused } = await this.dispatchDurable({
      selection,
      text,
      messageId,
      requestTopic: topic,
      errorLabel: "Durable message",
    });
    return { messageId, recipients, reused };
  }

  listInbox(): InboxEntry[] {
    return this.inbox.list();
  }
  acknowledgeInbox(deliveryId: string): boolean {
    const created = this.inbox.acknowledge(deliveryId);
    this.noticedDeliveries.delete(deliveryId);
    return created;
  }

  getOwnCoordStatus(): WorktreeCoordStatus | null {
    return this.coordStatus ? structuredClone(this.coordStatus) : null;
  }

  setCoordStatus(status: WorktreeCoordStatus | null): void {
    let next: WorktreeCoordStatus | null = null;
    if (status !== null) {
      const validated = validateCoordStatus(status);
      if (!validated)
        throw new Error("Invalid worktree coordination status payload.");
      next = validated;
    }
    this.coordStatus = next;
    this.coordRevision++;
  }

  async listCoordPeers(): Promise<{
    own: WorktreeCoordStatus | null;
    peers: CoordPeerSnapshot[];
  }> {
    const peers = await this.queryStatusPeers<CoordPeerSnapshot>(
      worktreeCoordTopic,
      (peer, reply, revision) => {
        const validated =
          reply.coordStatus === null
            ? null
            : validateCoordStatus(reply.coordStatus);
        return reply.coordStatus !== null && !validated
          ? undefined
          : {
              ...peer,
              availability: "ready",
              revision,
              status: validated ?? null,
            };
      },
      (peer) => ({ ...peer, availability: "unavailable" }),
    );
    return { own: this.getOwnCoordStatus(), peers };
  }

  async notifyCoord(
    selection: string,
    summary: string,
    payload: WorktreeCoordPayload,
  ): Promise<{
    delivered: string[];
    offline: string[];
    unavailable: string[];
  }> {
    if (!validBroadcastText(summary))
      throw new Error(
        `Coordination summary must be one line of 1–${maxBroadcastTextBytes} bytes without control characters.`,
      );
    const validated = validateCoordPayload(payload);
    if (!validated)
      throw new Error("Invalid worktree coordination notification payload.");
    return this.dispatchNotify(selection, worktreeCoordTopic, (messageId) => ({
      op: "coord_notify",
      messageId,
      summary,
      payload: validated,
    }));
  }

  async sendDurableCoord(
    selection: string,
    summary: string,
    payload: WorktreeCoordPayload,
    messageId = randomBytes(generatedIdBytes).toString("hex"),
  ): Promise<{
    messageId: string;
    recipients: number;
    reused: boolean;
    key: string;
  }> {
    const validated = validateCoordPayload(payload);
    if (!validated)
      throw new Error("Invalid worktree coordination notification payload.");
    return this.dispatchDurable({
      selection,
      text: summary,
      messageId,
      requestTopic: worktreeCoordTopic,
      payload: validated,
      errorLabel: "Durable coordination message",
    });
  }

  listCoordInbox(): CoordInboxEntry[] {
    return this.inbox.listCoord();
  }

  acknowledgeCoord(deliveryId: string): boolean {
    return this.acknowledgeInbox(deliveryId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.registered)
        rmSync(this.entry(this.self.ownerId), { force: true });
    } finally {
      for (const socket of this.sockets) socket.destroy();
      this.server.close();
    }
  }
}
