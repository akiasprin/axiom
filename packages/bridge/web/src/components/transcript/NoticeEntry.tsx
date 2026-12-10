import { memo } from "react";
import type { BridgeEntry } from "../../types.ts";

interface NoticeEntryProps {
  entry: Extract<BridgeEntry, { kind: "notice" }>;
  highlighted?: boolean;
}

export const NoticeEntry = memo(function NoticeEntry({
  entry,
  highlighted = false,
}: NoticeEntryProps) {
  const cls =
    entry.tone === "denied"
      ? "denied"
      : entry.tone === "neutral"
        ? "neutral"
        : "resolved";

  return (
    <div
      className={`action-card notice-card ${cls}`}
      data-entry-id={entry.id}
      data-search-hit={highlighted ? "true" : undefined}
    >
      <div className="card-kicker">
        <span>{entry.kicker || "Notice"}</span>
        {entry.label ? <span>{entry.label}</span> : null}
      </div>
      {entry.title ? <div className="card-title">{entry.title}</div> : null}
      {entry.meta ? <div className="card-meta">{entry.meta}</div> : null}
    </div>
  );
});
