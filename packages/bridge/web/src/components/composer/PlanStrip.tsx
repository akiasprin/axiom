import { useLayoutEffect, useRef } from "react";
import type { BridgePlanStep } from "../../types.ts";
import { formatNumber } from "../../lib/format.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";

const PLAN_STEP_LABELS: Record<BridgePlanStep["status"], string> = {
  completed: "Completed",
  in_progress: "In progress",
  pending: "Pending",
};

export function PlanStrip() {
  const sessionId = useTranscriptStore((s) => s.meta?.sessionId ?? "");
  const plan = useTranscriptStore((s) => s.meta?.plan);

  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  const fillRef = useRef<HTMLSpanElement | null>(null);
  const prevSessionRef = useRef<string>("");

  const steps = plan?.steps ?? [];
  const total = steps.length;
  const done = steps.filter((step) => step.status === "completed").length;
  const hidden = done === total;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  useLayoutEffect(() => {
    const strip = detailsRef.current;
    if (!strip) return;
    if (hidden) {
      strip.open = false;
      return;
    }
    if (prevSessionRef.current !== sessionId) {
      strip.open = false;
      prevSessionRef.current = sessionId;
    }
  }, [hidden, sessionId]);

  useLayoutEffect(() => {
    if (fillRef.current) {
      fillRef.current.style.setProperty("width", `${pct}%`);
    }
  }, [pct, hidden]);

  const current =
    steps.find((s) => s.status === "in_progress")?.step ||
    steps.find((s) => s.status === "pending")?.step ||
    steps[steps.length - 1]?.step ||
    "";

  return (
    <details
      ref={detailsRef}
      className="plan-strip"
      id="plan-strip"
      data-session-id={sessionId || undefined}
      hidden={hidden}
    >
      <summary className="plan-summary" id="plan-summary">
        {!hidden ? (
          <>
            <strong className="plan-label">
              {`Plan ${formatNumber(done)}/${formatNumber(total)}`}
            </strong>
            <span className="plan-bar" aria-hidden="true">
              <span ref={fillRef} className="plan-bar-fill" />
            </span>
            <span className="plan-step-text">{current}</span>
            <span className="plan-pct">{`${pct}%`}</span>
          </>
        ) : null}
      </summary>
      <ol className="plan-steps" id="plan-steps" tabIndex={0}>
        {!hidden
          ? steps.map(({ step, status }, idx) => (
              <li
                key={`${idx}:${step}`}
                aria-current={status === "in_progress" ? "step" : undefined}
              >
                <div className="plan-step">
                  <span className="plan-step-name">{step}</span>
                  <span className="plan-step-status" data-status={status}>
                    {PLAN_STEP_LABELS[status]}
                  </span>
                </div>
              </li>
            ))
          : null}
      </ol>
    </details>
  );
}
