/** Task graph card shown before any graph exists or while the graph view loads. */
export function TaskGraphIdleCard({
  hidden,
  loading = false,
}: {
  hidden: boolean;
  loading?: boolean;
}) {
  return (
    <div
      className="w-card subpage-dag-card"
      id="bento-dag-card"
      hidden={hidden}
    >
      <div className="w-head">
        <span className="w-title">Task graph</span>
        <span className="w-sub">{loading ? "Loading…" : "Idle"}</span>
      </div>
      {loading ? null : (
        <div className="w-empty dag-empty">
          <span className="dag-empty-icon" aria-hidden="true">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="3" width="7" height="5" rx="1.5" />
              <rect x="14" y="3" width="7" height="5" rx="1.5" />
              <rect x="8.5" y="16" width="7" height="5" rx="1.5" />
              <path d="M6.5 8v2.5a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2V8M12 12.5V16" />
            </svg>
          </span>
          <span className="dag-empty-copy">
            <span className="dag-empty-title">No parallel tasks</span>
            <span className="dag-empty-hint">
              When the agent delegates work to subagents, the live task graph
              appears here.
            </span>
          </span>
        </div>
      )}
    </div>
  );
}
