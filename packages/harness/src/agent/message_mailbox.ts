import { randomUUID } from "node:crypto";
import { validateContent, type InputContent } from "@axiom/core";
import { agentDefaults, providerDefaults } from "@axiom/settings";

type MailboxMessage<T> = {
  id: string;
  ts: string;
  content: InputContent;
  metadata?: T;
};
type MailboxEntry<T> = MailboxMessage<T> & { bytes: number };

/** User messages submitted while an Agent run is in progress. */
export class MessageMailbox<T = unknown> {
  private messages: MailboxEntry<T>[] = [];
  private pendingBytes = 0;
  private paused = false;
  private pauseRevision = 0;
  private pauseListeners = new Set<() => void>();
  private resumeListeners = new Set<() => void>();
  private messageListeners = new Set<() => void>();
  private takeListeners = new Set<
    (count: number, entries: readonly MailboxEntry<T>[]) => void
  >();
  private changeListeners = new Set<() => void>();

  get isPaused(): boolean {
    return this.paused;
  }
  get pauseVersion(): number {
    return this.pauseRevision;
  }
  get size(): number {
    return this.messages.length;
  }

  enqueue(
    message: InputContent,
    metadata?: T,
  ): Pick<MailboxMessage<T>, "id" | "ts"> {
    validateContent(message);
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (
      this.messages.length >= agentDefaults.maxPendingMessages ||
      this.pendingBytes + bytes > providerDefaults.maxRequestBodyBytes
    ) {
      throw new Error("MAILBOX_FULL: too many pending messages or bytes.");
    }
    const identity = { id: `q_${randomUUID()}`, ts: new Date().toISOString() };
    this.messages.push({ ...identity, content: message, bytes, metadata });
    this.pendingBytes += bytes;
    this.resume();
    for (const listener of this.messageListeners) listener();
    this.changed();
    return identity;
  }

  peekEntries(): readonly MailboxMessage<T>[] {
    return this.messages;
  }

  peekAll(): readonly InputContent[] {
    return this.messages.map((entry) => entry.content);
  }

  private takeEntries(count: number): MailboxEntry<T>[] {
    const taken = this.messages.splice(0, count);
    this.pendingBytes -= taken.reduce((sum, entry) => sum + entry.bytes, 0);
    if (taken.length) {
      this.changed();
      for (const listener of this.takeListeners) listener(taken.length, taken);
    }
    return taken;
  }

  takeFirst(count: number): InputContent[] {
    return this.takeEntries(count).map((entry) => entry.content);
  }

  takeOneEntry(): MailboxMessage<T> | undefined {
    return this.takeEntries(1)[0];
  }

  takeOne(): InputContent | undefined {
    return this.takeOneEntry()?.content;
  }

  removeAt(index: number): InputContent | undefined {
    if (index < 0 || index >= this.messages.length) return undefined;
    const [removed] = this.messages.splice(index, 1);
    this.pendingBytes -= removed!.bytes;
    this.changed();
    return removed!.content;
  }

  removeById(id: string): InputContent | undefined {
    return this.removeAt(this.messages.findIndex((entry) => entry.id === id));
  }

  clear(): void {
    const hadMessages = this.messages.length > 0;
    this.messages = [];
    this.pendingBytes = 0;
    this.resume();
    if (hadMessages) this.changed();
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.pauseRevision++;
    for (const listener of this.pauseListeners) listener();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const listener of this.resumeListeners) listener();
  }

  /**
   * Send queued messages without waiting for the current step: interrupt the in-flight model
   * request and skip tools that have not started. Tools already running still settle first.
   */
  deliverNow(): boolean {
    if (this.messages.length === 0) return false;
    this.pause();
    this.resume();
    return true;
  }

  onPause(listener: () => void): () => void {
    this.pauseListeners.add(listener);
    return () => this.pauseListeners.delete(listener);
  }

  /** Notified after a message is accepted; lets a blocking wait yield without cancelling its work. */
  onMessage(listener: () => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  /** Notified when queued messages are taken for delivery. */
  onTake(
    listener: (count: number, entries: readonly MailboxMessage<T>[]) => void,
  ): () => void {
    this.takeListeners.add(listener);
    return () => this.takeListeners.delete(listener);
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.changeListeners) listener();
  }

  async waitUntilResumed(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason ?? new Error("Run cancelled.");
    if (!this.paused) return;
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        this.resumeListeners.delete(onResume);
        signal?.removeEventListener("abort", onAbort);
      };
      const onResume = () => {
        finish();
        resolve();
      };
      const onAbort = () => {
        finish();
        reject(signal?.reason ?? new Error("Run cancelled."));
      };
      this.resumeListeners.add(onResume);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!this.paused) onResume();
    });
  }
}
