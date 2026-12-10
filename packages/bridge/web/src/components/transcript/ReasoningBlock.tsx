import { memo, useLayoutEffect, useRef } from "react";
import type { BridgeEntry } from "../../types.ts";
import { MarkdownView } from "./MarkdownView.tsx";

interface ReasoningBlockProps {
  entry: Extract<BridgeEntry, { kind: "reasoning" }>;
  highlighted?: boolean;
}

export const ReasoningBlock = memo(function ReasoningBlock({
  entry,
  highlighted = false,
}: ReasoningBlockProps) {
  const detailsRef = useRef<HTMLDetailsElement | null>(null);

  // Open on initial mount only, preserving user toggle across delta updates.
  useLayoutEffect(() => {
    if (detailsRef.current) detailsRef.current.open = true;
  }, []);

  return (
    <details
      ref={detailsRef}
      className="reasoning-entry"
      data-entry-id={entry.id}
      data-search-hit={highlighted ? "true" : undefined}
    >
      <summary>
        <span className="reasoning-label">
          {entry.reasoningKind === "text" ? "Reasoning" : "Reasoning summary"}
        </span>
        <span
          className="reply-status-dots"
          aria-hidden="true"
          hidden={!entry.streaming}
        >
          ...
        </span>
        <span className="reply-interrupted" hidden={!entry.interrupted}>
          Interrupted
        </span>
      </summary>
      <MarkdownView
        mode="reasoning"
        text={entry.text}
        idPrefix={entry.id}
        className="reasoning-content"
      />
    </details>
  );
});
