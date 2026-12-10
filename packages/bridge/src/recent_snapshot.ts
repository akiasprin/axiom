import type { BridgeSnapshot } from "./protocol_types.ts";

export function recentSnapshot(
  snapshot: BridgeSnapshot,
  turns: number,
): BridgeSnapshot {
  const { entries, interactions } = snapshot;
  for (let index = entries.length - 1; index > 0; index--) {
    const entry = entries[index];
    if (!entry || entry.kind !== "user") continue;
    turns--;
    if (turns !== 0) continue;

    const recentEntries = entries.slice(index);
    const recentCallIds = new Set<string>();
    for (const itemEntry of recentEntries) {
      if (itemEntry.kind === "tools") {
        for (const item of itemEntry.items) recentCallIds.add(item.callId);
      }
    }
    const cutoff = Date.parse(entry.ts);
    return {
      ...snapshot,
      entries: recentEntries,
      hasEarlierEntries: true,
      interactions: interactions.filter((interaction) => {
        if (
          interaction.status === "pending" ||
          recentCallIds.has(interaction.callId)
        )
          return true;
        // Keep interactions unless both timestamps place them before the window.
        return !(
          Date.parse(interaction.ts) < cutoff &&
          interaction.resolvedAt &&
          Date.parse(interaction.resolvedAt) < cutoff
        );
      }),
    };
  }
  return snapshot;
}
