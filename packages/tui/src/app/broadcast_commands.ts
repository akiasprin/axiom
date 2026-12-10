import type { BroadcastEvent, SharedBroadcast } from "@axiom/harness/broadcast";
import { broadcastDefaults, terminalColors } from "@axiom/settings";
import { terminalText } from "../terminal/tool_activity.ts";

const { YELLOW, RED, RESET } = terminalColors;
const { inboxPageSize } = broadcastDefaults;

type Output = { write(text: string): void };

export function formatBroadcastEvent(
  event: BroadcastEvent,
): string | undefined {
  switch (event.type) {
    case "status_changed":
      return `Shared status changed: ${event.senderId}`;
    case "notification":
      return `Broadcast from ${event.senderId}: ${event.text}`;
    case "inbox_delivery":
      return `Inbox message from ${event.delivery.senderId}: ${event.delivery.text} (use /inbox)`;
    case "coord_notification":
    case "coord_inbox_delivery":
      // Gated by WorktreeCoordinator.handleIncomingEvent (optimistic low-chatter + 35s opt-in).
      return undefined;
  }
}

export function writeInboxReminder(
  broadcast: SharedBroadcast,
  output: Output,
): void {
  try {
    const pending = broadcast.listInbox().length;
    if (pending)
      output.write(`Inbox: ${pending} pending message(s). Use /inbox.\n`);
  } catch (error) {
    output.write(
      `${YELLOW}Inbox unavailable: ${terminalText((error as Error).message)}${RESET}\n`,
    );
  }
}

export async function runBroadcastCommand(
  argument: string,
  broadcast: SharedBroadcast | undefined,
  enabled: boolean | undefined,
  output: Output,
): Promise<void> {
  try {
    if (!broadcast)
      throw new Error(
        enabled
          ? "Broadcast is unavailable in this session."
          : "Start with --broadcast to share live status.",
      );
    if (argument === "" || argument === "status") {
      const { own, peers } = await broadcast.listStatus();
      output.write(
        `Shared status (${broadcast.self.conversationId}, owner ${broadcast.self.ownerId}): ${own ?? "none"}\n`,
      );
      output.write(
        peers.length
          ? `${peers.map((peer) => `  ${peer.conversationId} (${peer.ownerId}): ${peer.availability === "ready" ? (peer.text ?? "no visible status") : "unavailable"}`).join("\n")}\n`
          : "No discoverable peers.\n",
      );
      return;
    }
    if (argument === "clear") {
      await broadcast.setStatus("*", null);
      output.write("Shared status cleared.\n");
      return;
    }
    const durable =
      /^notify\s+--persist(?:\s+--id\s+(\S+))?\s+((?!--)\S+)\s+(.+)$/u.exec(
        argument,
      );
    if (durable) {
      const { messageId, recipients, reused } = await broadcast.sendDurable(
        durable[2]!,
        durable[3]!,
        durable[1],
      );
      output.write(
        `Durable message ${messageId} ${reused ? "already committed" : "committed"} for ${recipients} conversation(s).\n`,
      );
      return;
    }
    const match = /^(set|notify)\s+(\S+)\s+(.+)$/u.exec(argument);
    if (!match || (match[1] === "notify" && match[2] === "--persist")) {
      throw new Error(
        "Usage: /broadcast status | clear | set <ids|*> <text> | notify [--persist [--id <id>]] <ids|*> <text>",
      );
    }
    const operation = match[1];
    const recipients = match[2]!;
    const text = match[3]!;
    if (operation === "set") {
      await broadcast.setStatus(recipients, text);
      output.write("Shared status updated.\n");
    } else {
      const { delivered, offline, unavailable } = await broadcast.notify(
        recipients,
        text,
      );
      output.write(
        `Broadcast delivered to ${delivered.length} conversation(s).\n`,
      );
      if (offline.length) output.write(`  Offline: ${offline.join(", ")}\n`);
      if (unavailable.length)
        output.write(`  Unavailable: ${unavailable.join(", ")}\n`);
    }
  } catch (error) {
    output.write(
      `${RED}Broadcast: ${terminalText((error as Error).message)}${RESET}\n`,
    );
  }
}

export function runInboxCommand(
  argument: string,
  broadcast: SharedBroadcast | undefined,
  enabled: boolean | undefined,
  output: Output,
): void {
  try {
    if (!broadcast)
      throw new Error(
        enabled
          ? "Broadcast is unavailable in this session."
          : "Start with --broadcast to use the inbox.",
      );
    if (argument === "" || /^\d+$/u.test(argument)) {
      const page = argument ? Number(argument) : 1;
      if (!Number.isSafeInteger(page) || page < 1)
        throw new Error("Inbox page must be a positive integer.");
      const pending = broadcast.listInbox();
      const pages = Math.max(1, Math.ceil(pending.length / inboxPageSize));
      if (page > pages) throw new Error(`Inbox has ${pages} page(s).`);
      if (!pending.length) output.write("Inbox is empty.\n");
      else {
        const start = (page - 1) * inboxPageSize;
        const rows = pending
          .slice(start, start + inboxPageSize)
          .map(
            ({ deliveryId, senderId, text }) =>
              `  ${deliveryId} | ${senderId} | ${text}`,
          );
        output.write(
          `Inbox: ${pending.length} pending message(s), page ${page}/${pages}.\n${rows.join("\n")}\n`,
        );
      }
    } else {
      const ack = /^ack\s+(\S+)$/u.exec(argument);
      if (!ack)
        throw new Error("Usage: /inbox [page] | /inbox ack <delivery-id>");
      const created = broadcast.acknowledgeInbox(ack[1]!);
      output.write(
        created
          ? "Inbox message acknowledged.\n"
          : "Inbox message already acknowledged.\n",
      );
    }
  } catch (error) {
    output.write(
      `${RED}Inbox: ${terminalText((error as Error).message)}${RESET}\n`,
    );
  }
}
