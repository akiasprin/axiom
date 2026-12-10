import { useLayoutEffect, useRef } from "react";
import { formatTokens } from "../../lib/format.ts";
import { useBridgeStore } from "../../store/bridgeStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";

type Tone = "ok" | "warn" | "accent" | "muted";

const PERMISSION_LABELS: Record<string, { label: string; tone?: Tone }> = {
  "read-only": { label: "Read only" },
  "read-write": { label: "Read & write" },
  "bypass-permissions": { label: "Bypass permissions", tone: "warn" },
};

export function ContextCard({ hidden }: { hidden: boolean }) {
  const online = useBridgeStore((s) => s.online);
  const meta = useTranscriptStore((s) => s.meta);
  const fillRef = useRef<HTMLDivElement | null>(null);

  const tel = meta?.telemetry;
  const used = tel?.inputTokens;
  const win = tel?.contextWindow;
  const hasRatio = Boolean(used && win);
  const pct = used && win ? Math.min(100, Math.round((used / win) * 100)) : 0;
  const level = pct >= 90 ? "danger" : pct >= 75 ? "warn" : undefined;

  useLayoutEffect(() => {
    fillRef.current?.style.setProperty("width", `${pct}%`);
  }, [pct, hasRatio]);

  const host: { label: string; tone: Tone } = !online
    ? { label: "Offline", tone: "warn" }
    : meta?.tuiAttached
      ? { label: "Live with host TUI", tone: "ok" }
      : meta?.ownerId === "history"
        ? { label: "Viewing history", tone: "muted" }
        : { label: "Connected in background", tone: "accent" };

  const permission = meta?.permission
    ? (PERMISSION_LABELS[meta.permission] ?? { label: meta.permission })
    : { label: "—" };

  let usageAside: string | null = null;
  let usageValue;
  if (used && win) {
    usageAside = `${pct}%`;
    usageValue = (
      <span className="ctx-val">
        <span className="ctx-val-main">{formatTokens(used)}</span>
        <span className="ctx-val-unit">{` / ${formatTokens(win)} tokens`}</span>
      </span>
    );
  } else if (used) {
    usageValue = (
      <span className="ctx-val">
        <span className="ctx-val-main">{formatTokens(used)}</span>
        <span className="ctx-val-unit">
          {used === 1 ? " token used" : " tokens used"}
        </span>
      </span>
    );
  } else {
    if (win) usageAside = `${formatTokens(win)} window`;
    usageValue = (
      <span className="ctx-val is-empty">
        {win ? "No usage reported yet" : "Waiting for usage data"}
      </span>
    );
  }

  return (
    <section
      className="w-card subpage-ctx-card"
      id="bento-ctx-card"
      hidden={hidden}
      aria-labelledby="ctx-card-title"
    >
      <div className="w-head">
        <span className="w-title" id="ctx-card-title">
          Session
        </span>
        <span className="ctx-host" data-tone={host.tone}>
          <span className="ctx-host-dot" aria-hidden="true" />
          <span className="ctx-host-label">{host.label}</span>
        </span>
      </div>

      <div className="ctx-usage" data-level={level}>
        <div className="ctx-usage-head">
          <span className="ctx-label">Context window</span>
          {usageAside ? (
            <span className="ctx-usage-aside">{usageAside}</span>
          ) : null}
        </div>
        {usageValue}
        {hasRatio ? (
          <div
            className="ctx-track"
            role="meter"
            aria-label="Context window used"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            aria-valuetext={`${pct}% used`}
          >
            <div ref={fillRef} className="ctx-fill" />
          </div>
        ) : null}
      </div>

      <dl className="ctx-facts">
        <div className="ctx-fact">
          <dt>Model</dt>
          <dd
            className="is-mono"
            data-fact="model"
            title={meta?.model || undefined}
          >
            {meta?.model || "—"}
          </dd>
        </div>
        <div className="ctx-fact">
          <dt>Access</dt>
          <dd data-fact="permission" data-tone={permission.tone}>
            {permission.label}
          </dd>
        </div>
        <div className="ctx-fact">
          <dt>Workspace</dt>
          <dd
            className="is-mono"
            data-fact="workspace"
            title={meta?.workspace || undefined}
          >
            {meta?.workspace || "—"}
          </dd>
        </div>
      </dl>
    </section>
  );
}
