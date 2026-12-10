import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  BridgeTaskGraphActivity,
  BridgeTaskGraphNode,
  BridgeTaskGraphSnapshot,
} from "../../types.ts";
import {
  copyReplyText,
  formatCount,
  formatNumber,
  isMobileViewport,
} from "../../lib/format.ts";
import { renderBridgeMarkdown } from "../../lib/markdown.ts";
import {
  countTasks,
  describeTaskError,
  formatAgo,
  formatClock,
  formatDuration,
  formatTimer,
  graphElapsed,
  TASK_KIND_LABEL,
  TASK_KIND_TONE,
  type TaskErrorView,
  type TaskGraphCounts,
  type TaskKind,
  taskElapsed,
  taskKind,
  taskNowLine,
} from "../../lib/task_graph_view.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";
import styles from "./TaskDagCard.module.css";
import { TaskGraphIdleCard } from "./TaskGraphIdleCard.tsx";

const GRAPH_STATUS_LABEL: Record<BridgeTaskGraphSnapshot["status"], string> = {
  running: "Running",
  paused: "Paused",
  completed: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

const MESSAGE_STATUS: Record<string, { label: string; tone: string }> = {
  queued: { label: "Queued", tone: "warn" },
  delivered: { label: "Delivered", tone: "ok" },
  undelivered: { label: "Undelivered", tone: "danger" },
  unconfirmed: { label: "Unconfirmed", tone: "warn" },
};

/** Re-renders once a second while `active`, for running timers. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

const reducedMotion = () =>
  Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);

function findRow(
  list: HTMLElement | null,
  id: string,
): HTMLElement | undefined {
  return [
    ...(list?.querySelectorAll<HTMLElement>("[data-node-id]") ?? []),
  ].find((el) => el.dataset.nodeId === id);
}

// ---------------------------------------------------------------- icons

function Svg({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const ICONS = {
  exec: <path d="m5 8 4 4-4 4M12 16h7" />,
  read: (
    <>
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
      <path d="M14 3v6h6" />
    </>
  ),
  edit: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-4.2-4.2" />
    </>
  ),
  check: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8.5 12 2.5 2.5 4.5-5" />
    </>
  ),
  ask: <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />,
  other: <circle cx="12" cy="12" r="2.5" />,
  copy: (
    <>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  alert: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v5M12 16h.01" />
    </>
  ),
  chevron: <path d="m9 6 6 6-6 6" />,
  scope: (
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  ),
  shield: (
    <>
      <path d="M12 3 5 6v6c0 4.4 3 7.6 7 9 4-1.4 7-4.6 7-9V6z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  input: <path d="M4 12h12m-4-4 4 4-4 4M20 4v16" />,
  history: (
    <>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5M12 7v5l3 2" />
    </>
  ),
  artifact: (
    <>
      <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z" />
      <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
    </>
  ),
} satisfies Record<string, ReactNode>;

function ActivityIcon({ kind }: { kind?: BridgeTaskGraphActivity["kind"] }) {
  return <Svg size={12}>{ICONS[kind ?? "other"] ?? ICONS.other}</Svg>;
}

/** Status glyph shared by rows, chips and waiting states. */
function TaskGlyph({ kind, size = 16 }: { kind: TaskKind; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    "aria-hidden": true,
  } as const;
  switch (kind) {
    case "done":
      return (
        <svg {...common} className={styles.glyph}>
          <path
            d="M3.8 8.4 6.7 11.2 12.3 5.2"
            fill="none"
            stroke="var(--ok)"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "run":
      return (
        <svg {...common} className={`${styles.glyph} ${styles.glyphSpin}`}>
          <circle
            cx="8"
            cy="8"
            r="5.6"
            fill="none"
            stroke="var(--line-2)"
            strokeWidth="1.6"
          />
          <path
            d="M8 2.4a5.6 5.6 0 0 1 5.6 5.6"
            fill="none"
            stroke="var(--accent)"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );
    case "reply":
      return (
        <svg {...common} className={styles.glyph}>
          <circle
            className={styles.glyphRing}
            cx="8"
            cy="8"
            r="7"
            fill="none"
            stroke="var(--warn)"
            strokeWidth="1.2"
          />
          <circle cx="8" cy="8" r="3.8" fill="var(--warn)" />
        </svg>
      );
    case "fail":
      return (
        <svg {...common} className={styles.glyph}>
          <circle cx="8" cy="8" r="6.3" fill="var(--danger)" />
          <path
            d="M6 6l4 4M10 6l-4 4"
            stroke="var(--paper)"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );
    case "cancel":
      return (
        <svg {...common} className={styles.glyph}>
          <circle
            cx="8"
            cy="8"
            r="5.4"
            fill="none"
            stroke="var(--ink-4)"
            strokeWidth="1.5"
          />
          <path
            d="M4.4 11.6 11.6 4.4"
            stroke="var(--ink-4)"
            strokeWidth="1.5"
          />
        </svg>
      );
    case "ready":
      return (
        <svg {...common} className={styles.glyph}>
          <circle
            cx="8"
            cy="8"
            r="5.2"
            fill="none"
            stroke="var(--accent)"
            strokeWidth="1.5"
          />
        </svg>
      );
    default:
      return (
        <svg {...common} className={styles.glyph}>
          <circle
            cx="8"
            cy="8"
            r="5.2"
            fill="none"
            stroke="var(--ink-4)"
            strokeWidth="1.5"
            strokeDasharray="2.4 2.2"
          />
        </svg>
      );
  }
}

// ---------------------------------------------------------------- small pieces

function DagMarkdown({
  text,
  idPrefix,
  className,
}: {
  text: string;
  idPrefix: string;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const slot = ref.current;
    if (!slot) return;
    const { showToast, openImageLightbox } = useUiStore.getState();
    const rendered = renderBridgeMarkdown(text, {
      idPrefix,
      onCopyCode: (code) => void copyReplyText(code, "Code copied", showToast),
      onOpenImage: (url, alt) => openImageLightbox(url, alt || "Image", ""),
    });
    const root = rendered.firstElementChild;
    while (
      root?.lastChild?.nodeType === Node.TEXT_NODE &&
      !root.lastChild.textContent?.trim()
    ) {
      root.removeChild(root.lastChild);
    }
    slot.replaceChildren(rendered);
  }, [text, idPrefix]);
  return <div ref={ref} className={className} />;
}

/** A collapsible row in the style of the Session tab's settings rows. */
function FoldRow({
  icon,
  label,
  meta,
  children,
}: {
  icon: ReactNode;
  label: string;
  meta: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="inspector-action-btn"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="inspector-action-icon" aria-hidden="true">
          <Svg>{icon}</Svg>
        </span>
        <span className="inspector-action-copy">
          <span className="inspector-action-label">{label}</span>
          <span className="inspector-action-meta">{meta}</span>
        </span>
        <span className={styles.foldChevron} aria-hidden="true">
          <Svg size={12}>{ICONS.chevron}</Svg>
        </span>
      </button>
      <div className={styles.fold} data-open={open || undefined}>
        <div>
          <div className={styles.foldBody}>{children}</div>
        </div>
      </div>
    </>
  );
}

function ListItems({ items, mono }: { items: string[]; mono?: boolean }) {
  return (
    <ul
      className={mono ? `${styles.foldList} ${styles.mono}` : styles.foldList}
    >
      {items.map((item, idx) => (
        <li key={`${idx}:${item}`}>{item}</li>
      ))}
    </ul>
  );
}

function TaskChip({
  node,
  onSelect,
}: {
  node: BridgeTaskGraphNode;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      className={`dag-dep-chip ${styles.chip}`}
      title={node.goal || node.label}
      onClick={() => onSelect(node.id)}
    >
      <TaskGlyph kind={taskKind(node)} size={13} />
      <span>{node.id}</span>
    </button>
  );
}

// ---------------------------------------------------------------- detail

function TaskDetail({
  node,
  graph,
  byId,
  dependents,
  now,
  onSelect,
  onClose,
}: {
  node: BridgeTaskGraphNode;
  graph: BridgeTaskGraphSnapshot;
  byId: Map<string, BridgeTaskGraphNode>;
  dependents: BridgeTaskGraphNode[];
  now: number;
  onSelect: (id: string) => void;
  onClose?: () => void;
}) {
  const kind = taskKind(node);
  const [fullResult, setFullResult] = useState(false);
  const [rawError, setRawError] = useState(false);
  const activity = node.activity ?? [];
  const calls = node.toolCalls ?? activity.length;
  const seenCalls = useRef(calls);
  const firstNew = seenCalls.current;
  useEffect(() => {
    seenCalls.current = calls;
  }, [calls]);

  const elapsed = taskElapsed(node, now);
  const running = node.status === "running";
  const timing =
    elapsed === undefined || !node.startedAt
      ? kind === "ready" || kind === "wait"
        ? "Not started"
        : ""
      : node.finishedAt
        ? `${formatDuration(elapsed ?? 0)} · ${formatClock(node.startedAt)}–${formatClock(node.finishedAt)}`
        : `${formatTimer(elapsed ?? 0)} · since ${formatClock(node.startedAt)}`;
  const meta = [
    node.model,
    node.turns !== undefined
      ? formatCount(node.turns, "turn")
      : node.modelRequests
        ? formatCount(node.modelRequests, "model request")
        : "",
    calls ? formatCount(calls, "tool call") : "",
    node.outputTokens ? formatCount(node.outputTokens, "output token") : "",
    node.retryId ? "Retried" : "",
  ].filter(Boolean);
  const copyPayload = [node.error, node.summary].filter(Boolean).join("\n\n");
  const error = node.error ? describeTaskError(node.error) : null;
  const previous = node.previousError
    ? describeTaskError(node.previousError)
    : null;
  const deps = node.dependsOn
    .map((id) => byId.get(id))
    .filter((n): n is BridgeTaskGraphNode => Boolean(n));
  const openDeps = deps.filter((d) => d.status !== "completed").length;
  const blocker = node.blocker;
  const askedAt = blocker?.askedAt ? Date.parse(blocker.askedAt) : Number.NaN;
  const blockerWait =
    blocker?.status === "needs_reply" && Number.isFinite(askedAt)
      ? formatTimer(now - askedAt)
      : "";
  const resultLong = (node.summary?.length ?? 0) > 1200;

  return (
    <div className={styles.detail}>
      <header>
        <div className={styles.headRow}>
          <span className={styles.state} data-tone={TASK_KIND_TONE[kind]}>
            <span className={styles.stateDot} />
            {TASK_KIND_LABEL[kind]}
          </span>
          {timing ? <span className={styles.timing}>{timing}</span> : null}
          <span className={styles.grow} />
          {copyPayload ? (
            <button
              type="button"
              className={`dag-copy-btn ${styles.iconBtn}`}
              aria-label="Copy task output"
              title="Copy task output"
              onClick={() =>
                void copyReplyText(
                  copyPayload,
                  "Task output copied",
                  useUiStore.getState().showToast,
                )
              }
            >
              <Svg size={15}>{ICONS.copy}</Svg>
            </button>
          ) : null}
          {onClose ? (
            <button
              type="button"
              className={styles.sheetClose}
              id="btn-close-dag-sheet"
              onClick={onClose}
            >
              Close
            </button>
          ) : null}
        </div>
        <h3 className={styles.title}>{node.id}</h3>
        <p className={styles.goal}>{node.goal || node.label}</p>
        {meta.length ? (
          <div className={styles.meta}>{meta.join(" · ")}</div>
        ) : null}
      </header>

      {blocker ? (
        <div className="action-card question-card dag-callout">
          <div className="question-heading">
            <span className="question-label">
              Question to parent
              {Number.isFinite(askedAt) && blocker.askedAt
                ? ` · ${formatClock(blocker.askedAt)}`
                : ""}
            </span>
            {blocker.status === "answered" ? (
              <span className="question-answer">Answered</span>
            ) : (
              <span
                className="question-status"
                data-tone={blocker.status === "unanswered" ? "muted" : "warn"}
              >
                {blocker.status === "needs_reply"
                  ? blockerWait
                    ? `Waiting for parent · ${blockerWait}`
                    : "Waiting for parent"
                  : blocker.status === "queued"
                    ? "Reply queued"
                    : blocker.status === "unconfirmed"
                      ? "Reply unconfirmed"
                      : "Unanswered"}
              </span>
            )}
          </div>
          <div className="card-title">{blocker.question}</div>
        </div>
      ) : null}

      {node.messages?.length ? (
        <div className={styles.messages} aria-label="Parent messages">
          {node.messages.map((msg) => {
            const status = MESSAGE_STATUS[msg.status] ?? {
              label: msg.status,
              tone: "muted",
            };
            return (
              <div key={msg.id} className={styles.message}>
                {msg.replyTo && msg.replyTo.id !== blocker?.id ? (
                  <>
                    <span className={styles.messageWho}>Task</span>
                    <span className={styles.messageText}>
                      {msg.replyTo.question}
                    </span>
                  </>
                ) : null}
                <span className={styles.messageWho}>
                  {msg.replyTo ? "Reply" : "Parent"}
                </span>
                <span className={styles.messageText}>
                  {msg.preview || msg.id}
                </span>
                <span className={styles.messageMeta} data-tone={status.tone}>
                  {status.label}
                  {msg.previousAttempt ? " · previous attempt" : ""}
                </span>
              </div>
            );
          })}
        </div>
      ) : null}

      {error ? (
        <section className={styles.error} role="alert">
          <div className={styles.errorHead}>
            <Svg size={15}>{ICONS.alert}</Svg>
            <span>{kind === "cancel" ? "Cancelled" : error.title}</span>
            <span className={styles.grow} />
            {elapsed !== undefined ? (
              <span className={styles.errorAfter}>
                after {formatDuration(elapsed)}
              </span>
            ) : null}
          </div>
          <p>{error.message}</p>
          {error.raw !== error.message ? (
            <>
              <button
                type="button"
                className={styles.link}
                aria-expanded={rawError}
                onClick={() => setRawError((v) => !v)}
              >
                {rawError ? "Hide raw error" : "Show raw error"}
              </button>
              {rawError ? <pre className="cmd-block">{error.raw}</pre> : null}
            </>
          ) : null}
        </section>
      ) : null}

      {node.summary ? (
        <section
          className={`w-card ${styles.result}`}
          data-full={fullResult || !resultLong || undefined}
        >
          <div className="w-head">
            <span className="w-title">Result</span>
            <span className="w-sub">
              {`${formatNumber(node.summary.length)} chars${node.resultTruncated ? " · truncated" : ""}`}
            </span>
          </div>
          <DagMarkdown
            text={node.summary}
            idPrefix={`dag-out-${node.id}`}
            className={`dag-markdown ${styles.markdown}`}
          />
          {resultLong || node.transcript ? (
            <div className={styles.resultFoot}>
              {resultLong ? (
                <button
                  type="button"
                  className={styles.link}
                  aria-expanded={fullResult}
                  onClick={() => setFullResult((v) => !v)}
                >
                  {fullResult ? "Collapse" : "Show full result"}
                </button>
              ) : (
                <span />
              )}
              {node.transcript ? (
                <span className={styles.file} title="Child transcript">
                  {node.transcript}
                </span>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {kind === "ready" || kind === "wait" ? (
        <div className={styles.waitBox}>
          <TaskGlyph kind={kind} />
          <span>
            {graph.status === "paused"
              ? "The graph is paused."
              : kind === "ready"
                ? "Queued. Waiting to start."
                : openDeps === 1
                  ? "Starts after 1 task finishes."
                  : openDeps
                    ? `Starts after ${formatNumber(openDeps)} tasks finish.`
                    : "Waiting to start."}
          </span>
        </div>
      ) : null}

      {activity.length ? (
        <section className={`w-card ${styles.activity}`}>
          <div className="w-head">
            <span className="w-title">
              {running ? <span className="dot accent pulse" /> : null}
              Activity
            </span>
            <span className="w-sub">{formatCount(calls, "tool call")}</span>
          </div>
          <ol className={styles.log}>
            {activity
              .map((item, index) => ({
                item,
                index: calls - activity.length + index,
              }))
              .reverse()
              .map(({ item, index }) => (
                <li
                  key={`${index}:${item.at}:${item.text}`}
                  data-kind={item.kind}
                  data-new={index >= firstNew || undefined}
                >
                  <span className={styles.logIcon}>
                    <ActivityIcon kind={item.kind} />
                  </span>
                  <span className={styles.logText} title={item.text}>
                    {item.text}
                  </span>
                  <span className={styles.logAt}>
                    {running
                      ? formatAgo(now - Date.parse(item.at))
                      : formatClock(item.at, true)}
                  </span>
                </li>
              ))}
          </ol>
        </section>
      ) : null}

      {node.deliverable ? (
        <section>
          <div className={styles.label}>Deliverable</div>
          <div className={styles.prose}>{node.deliverable}</div>
        </section>
      ) : null}

      {deps.length || dependents.length ? (
        <div className={`w-card ${styles.facts}`}>
          <dl className="ctx-facts">
            {deps.length ? (
              <div className="ctx-fact">
                <dt>Depends on</dt>
                <dd className={styles.chips}>
                  {deps.map((dep) => (
                    <TaskChip key={dep.id} node={dep} onSelect={onSelect} />
                  ))}
                </dd>
              </div>
            ) : null}
            {dependents.length ? (
              <div className="ctx-fact">
                <dt>Unblocks</dt>
                <dd className={styles.chips}>
                  {dependents.map((child) => (
                    <TaskChip key={child.id} node={child} onSelect={onSelect} />
                  ))}
                </dd>
              </div>
            ) : null}
          </dl>
        </div>
      ) : null}

      <TaskSpecRows node={node} previous={previous} />
    </div>
  );
}

function TaskSpecRows({
  node,
  previous,
}: {
  node: BridgeTaskGraphNode;
  previous: TaskErrorView | null;
}) {
  const rows: ReactNode[] = [];
  const acceptance = node.acceptance ?? [];
  const verification = node.verification ?? [];
  const checks = node.evidence?.checks ?? [];
  const artifacts = node.evidence?.artifacts ?? [];
  if (acceptance.length || verification.length)
    rows.push(
      <FoldRow
        key="acceptance"
        icon={ICONS.check}
        label="Acceptance"
        meta={[
          acceptance.length
            ? `${formatNumber(acceptance.length)} ${acceptance.length === 1 ? "criterion" : "criteria"}`
            : "",
          verification.length
            ? `${formatNumber(verification.length)} verification`
            : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      >
        {acceptance.length ? (
          <>
            <h5>Criteria</h5>
            <ListItems items={acceptance} />
          </>
        ) : null}
        {verification.length ? (
          <>
            <h5>Verification</h5>
            <ListItems items={verification} />
          </>
        ) : null}
      </FoldRow>,
    );
  if (node.writeScope?.length)
    rows.push(
      <FoldRow
        key="scope"
        icon={ICONS.scope}
        label="Write scope"
        meta={`${formatCount(node.writeScope.length, "path")} · ${node.writeScope[0]}`}
      >
        <ListItems items={node.writeScope} mono />
      </FoldRow>,
    );
  if (node.requiredChecks?.length)
    rows.push(
      <FoldRow
        key="checks"
        icon={ICONS.shield}
        label="Required checks"
        meta={formatCount(node.requiredChecks.length, "command")}
      >
        {node.requiredChecks.map((check, idx) => (
          <pre key={`${idx}:${check.command}`} className="cmd-block">
            {check.cwd ? `${check.command}\n# in ${check.cwd}` : check.command}
          </pre>
        ))}
      </FoldRow>,
    );
  if (node.requiredArtifacts?.length)
    rows.push(
      <FoldRow
        key="artifacts"
        icon={ICONS.artifact}
        label="Required artifacts"
        meta={formatCount(node.requiredArtifacts.length, "file")}
      >
        <ListItems items={node.requiredArtifacts} mono />
      </FoldRow>,
    );
  if (checks.length || artifacts.length)
    rows.push(
      <FoldRow
        key="evidence"
        icon={ICONS.shield}
        label="Acceptance evidence"
        meta={[
          checks.length ? `${formatCount(checks.length, "check")} passed` : "",
          artifacts.length ? formatCount(artifacts.length, "file") : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      >
        {artifacts.map((artifact, idx) => (
          <div key={`a${idx}:${artifact.path}`} className={styles.evidence}>
            <span className={styles.evidenceMark}>
              <Svg size={12}>{ICONS.read}</Svg>
            </span>
            <code>{artifact.path}</code>
            <span className={styles.evidenceMeta}>
              {artifact.revision.slice(0, 8)}
            </span>
          </div>
        ))}
        {checks.map((check, idx) => (
          <div key={`c${idx}:${check.command}`} className={styles.evidence}>
            <span className={styles.evidenceMark}>
              <Svg size={12}>{ICONS.check}</Svg>
            </span>
            <code title={check.cwd}>{check.command}</code>
            <span
              className={styles.evidenceMeta}
            >{`exit ${check.exitCode}`}</span>
          </div>
        ))}
      </FoldRow>,
    );
  if (node.inputs?.length)
    rows.push(
      <FoldRow
        key="inputs"
        icon={ICONS.input}
        label="Inputs"
        meta={`${formatCount(node.inputs.length, "note")} from the parent`}
      >
        {node.inputs.map((input, idx) => (
          <p key={`${idx}:${input.slice(0, 24)}`} className={styles.prose}>
            {input}
          </p>
        ))}
      </FoldRow>,
    );
  if (previous)
    rows.push(
      <FoldRow
        key="previous"
        icon={ICONS.history}
        label="Previous attempt"
        meta={`${previous.title} · ${previous.message}`}
      >
        <pre className="cmd-block">{previous.raw}</pre>
      </FoldRow>,
    );
  return rows.length ? <div className="inspector-actions">{rows}</div> : null;
}

// ---------------------------------------------------------------- header pieces

function GraphSwitch({
  graphs,
  activeId,
  onSelect,
}: {
  graphs: BridgeTaskGraphSnapshot[];
  activeId: string;
  onSelect: (id: string) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [thumb, setThumb] = useState<{ x: number; w: number } | null>(null);
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const active = track.querySelector<HTMLElement>(
      'button[aria-pressed="true"]',
    );
    if (!active) return;
    const measure = () => {
      const { offsetLeft: x, offsetWidth: w } = active;
      if (!w) return;
      setThumb((prev) => (prev?.x === x && prev.w === w ? prev : { x, w }));
      if (x < track.scrollLeft || x + w > track.scrollLeft + track.clientWidth)
        track.scrollLeft = x - (track.clientWidth - w) / 2;
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(measure);
    resize.observe(track);
    track
      .querySelectorAll("button")
      .forEach((button) => resize.observe(button));
    return () => resize.disconnect();
  }, [activeId, graphs.length]);
  return (
    <div
      ref={trackRef}
      className={`dag-graph-tabs ${styles.seg}`}
      role="group"
      aria-label="Task graphs"
    >
      {thumb ? (
        <span
          className={styles.segThumb}
          style={{
            width: `${thumb.w}px`,
            transform: `translateX(${thumb.x}px)`,
          }}
        />
      ) : null}
      {graphs.map((g, index) => (
        <button
          key={g.id}
          type="button"
          className={`dag-graph-tab ${styles.segBtn}`}
          aria-pressed={g.id === activeId}
          data-graph-id={g.id}
          data-thumb={thumb ? "true" : undefined}
          title={`Graph ${g.id}`}
          onClick={() => onSelect(g.id)}
        >
          <span className={styles.graphDot} data-status={g.status} />
          {`#${formatNumber(index + 1)} ${GRAPH_STATUS_LABEL[g.status]}`}
        </button>
      ))}
    </div>
  );
}

type JumpKind = "reply" | "fail" | "run";

function Pills({
  counts,
  graph,
  onJump,
}: {
  counts: TaskGraphCounts;
  graph: BridgeTaskGraphSnapshot;
  onJump: (kind: JumpKind) => void;
}) {
  const failedKinds = new Set(
    graph.nodes
      .filter((n) => n.status === "failed")
      .map((n) => (n.error ? describeTaskError(n.error).title : "Task failed")),
  );
  const commonError =
    failedKinds.size === 1 && !failedKinds.has("Task failed")
      ? [...failedKinds][0]
      : undefined;
  const pills: Array<{ key: JumpKind; tone: string; text: string }> = [];
  if (counts.reply)
    pills.push({
      key: "reply",
      tone: "warn",
      text: `${formatNumber(counts.reply)} waiting for parent`,
    });
  if (counts.failed)
    pills.push({
      key: "fail",
      tone: "danger",
      text: `${formatNumber(counts.failed)} failed${commonError ? ` · ${commonError.toLowerCase()}` : ""}`,
    });
  if (graph.status === "running" && counts.running)
    pills.push({
      key: "run",
      tone: "accent",
      text: `${formatNumber(counts.running)} running${counts.queued ? ` · ${formatNumber(counts.queued)} queued` : ""}`,
    });
  if (!pills.length && graph.status !== "paused") return null;
  return (
    <div className={styles.pills}>
      {graph.status === "paused" ? (
        <span className={styles.state}>Paused</span>
      ) : null}
      {pills.map((pill) => (
        <button
          key={`${pill.key}:${pill.tone}`}
          type="button"
          className={styles.pill}
          data-tone={pill.tone}
          data-dag-jump={pill.key}
          onClick={() => onJump(pill.key)}
        >
          <span className={styles.pillDot} />
          {pill.text}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- card

export function TaskDagCard({ hidden }: { hidden: boolean }) {
  const rawGraphs = useTranscriptStore((s) => s.meta?.graphs);
  const selectedDagGraphId = useUiStore((s) => s.selectedDagGraphId);
  const selectedDagNodeId = useUiStore((s) => s.selectedDagNodeId);
  const setSelectedDag = useUiStore((s) => s.setSelectedDag);
  const dagDetailSheetOpen = useUiStore((s) => s.dagDetailSheetOpen);
  const setDagDetailSheetOpen = useUiStore((s) => s.setDagDetailSheetOpen);

  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const kindsRef = useRef(new Map<string, TaskKind>());

  const graphs = useMemo(
    () => (rawGraphs || []).filter((g) => g?.nodes?.length),
    [rawGraphs],
  );
  const activeGraph = useMemo(
    () =>
      graphs.find((g) => g.id === selectedDagGraphId) ||
      graphs.find((g) => g.status === "running") ||
      graphs[graphs.length - 1],
    [graphs, selectedDagGraphId],
  );
  const live = Boolean(
    activeGraph &&
    ((activeGraph.status === "running" && activeGraph.createdAt) ||
      activeGraph.nodes.some(
        (n) =>
          n.status === "running" &&
          (n.startedAt || n.blocker?.askedAt || n.activity?.length),
      )),
  );
  const visible = useUiStore((s) => s.subpageOpen) && !hidden;
  const now = useNow(visible && live);

  const nodes = useMemo(() => activeGraph?.nodes ?? [], [activeGraph]);
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const selected =
    nodes.find((n) => n.id === selectedDagNodeId) ||
    nodes.find((n) => n.blocker?.status === "needs_reply") ||
    nodes.find((n) => n.status === "failed") ||
    nodes.find((n) => n.status === "running") ||
    nodes[0];

  useLayoutEffect(() => {
    kindsRef.current.clear();
  }, [activeGraph?.id, visible]);

  // Flash a row when its state changes while the panel is open.
  useLayoutEffect(() => {
    if (!visible) return;
    const seen = kindsRef.current;
    const motion = !reducedMotion();
    for (const node of nodes) {
      const kind = taskKind(node);
      const before = seen.get(node.id);
      seen.set(node.id, kind);
      if (!motion || !before || before === kind) continue;
      findRow(listRef.current, node.id)?.animate?.(
        [
          {
            backgroundColor:
              "color-mix(in srgb, var(--accent) 22%, transparent)",
          },
          { backgroundColor: "transparent" },
        ],
        { duration: 1000, easing: "cubic-bezier(0.22, 0.8, 0.25, 1)" },
      );
    }
  }, [nodes, visible]);

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [activeGraph?.id, selected?.id, selected?.retryId, dagDetailSheetOpen]);

  useLayoutEffect(() => {
    if (!selected?.id || !visible || isMobileViewport()) return;
    findRow(listRef.current, selected.id)?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
  }, [activeGraph?.id, selected?.id, visible]);

  useEffect(() => {
    if (!dagDetailSheetOpen || !visible || !isMobileViewport()) return;
    const trigger = document.activeElement;
    scrollRef.current
      ?.querySelector<HTMLButtonElement>("#btn-close-dag-sheet")
      ?.focus({ preventScroll: true });
    return () => {
      if (trigger instanceof HTMLElement)
        trigger.focus({ preventScroll: true });
    };
  }, [dagDetailSheetOpen, visible]);

  if (!activeGraph || !selected) {
    return <TaskGraphIdleCard hidden={hidden} />;
  }

  const counts = countTasks(nodes);
  // Worker slots are shared by every active graph in the session.
  const busy = graphs.reduce(
    (sum, g) => sum + g.nodes.filter((n) => n.status === "running").length,
    0,
  );
  const elapsed = graphElapsed(activeGraph, now);
  const dependents = nodes.filter((n) => n.dependsOn.includes(selected.id));
  const select = (id: string) => {
    setSelectedDag(activeGraph.id, id);
    if (isMobileViewport()) setDagDetailSheetOpen(true);
  };
  const jump = (kind: JumpKind) => {
    const list = nodes.filter((n) => {
      const k = taskKind(n);
      return kind === "run" ? k === "run" || k === "reply" : k === kind;
    });
    if (!list.length) return;
    const index = list.findIndex((n) => n.id === selected.id);
    select(list[(index + 1) % list.length]!.id);
  };
  const onListKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const index = nodes.findIndex((n) => n.id === selected.id);
    const next =
      nodes[
        Math.max(
          0,
          Math.min(nodes.length - 1, index + (e.key === "ArrowDown" ? 1 : -1)),
        )
      ]!;
    setSelectedDag(activeGraph.id, next.id);
    findRow(listRef.current, next.id)?.focus();
  };
  const lastFinish = nodes
    .map((n) => n.finishedAt)
    .filter((t): t is string => Boolean(t))
    .sort()
    .at(-1);
  const settled =
    activeGraph.status !== "running" && activeGraph.status !== "paused";
  const total = Math.max(1, counts.total);

  return (
    <div
      className="w-card subpage-dag-card dag-split-card"
      id="bento-dag-card"
      hidden={hidden}
    >
      <div className={styles.bar}>
        {graphs.length > 1 ? (
          <GraphSwitch
            graphs={graphs}
            activeId={activeGraph.id}
            onSelect={(id) => setSelectedDag(id, null)}
          />
        ) : (
          <span className={styles.barTitle}>
            <span
              className={styles.graphDot}
              data-status={activeGraph.status}
            />
            Task graph
          </span>
        )}
        <button
          type="button"
          className={`dag-id-pill dag-id-copy ${styles.graphId}`}
          aria-label={`Copy graph ID ${activeGraph.id}`}
          title={`Copy graph ID: ${activeGraph.id}`}
          onClick={() =>
            void copyReplyText(
              activeGraph.id,
              "Graph ID copied",
              useUiStore.getState().showToast,
            )
          }
        >
          <span>{activeGraph.id}</span>
          <Svg size={12}>{ICONS.copy}</Svg>
        </button>
        <span className={styles.grow} />
        <Pills counts={counts} graph={activeGraph} onJump={jump} />
        {elapsed !== undefined ? (
          <span className={styles.clock} title="Elapsed since submission">
            <Svg size={13}>{ICONS.clock}</Svg>
            <span>{formatTimer(elapsed)}</span>
          </span>
        ) : null}
        <span
          className={styles.progress}
          role="img"
          aria-label={`${formatNumber(counts.done)} of ${formatNumber(counts.total)} tasks done`}
        >
          <span className={styles.progressN}>
            {formatNumber(counts.done)}
            <span>{` / ${formatNumber(counts.total)}`}</span>
          </span>
          <span className={styles.track}>
            <i
              data-k="done"
              style={{ width: `${(counts.done / total) * 100}%` }}
            />
            <i
              data-k="run"
              style={{ width: `${(counts.running / total) * 100}%` }}
            />
            <i
              data-k="fail"
              style={{ width: `${(counts.failed / total) * 100}%` }}
            />
          </span>
        </span>
      </div>

      {activeGraph.persistenceError ? (
        <div
          className={`dag-callout danger ${styles.persistError}`}
          role="alert"
        >
          {`Journal persistence error: ${activeGraph.persistenceError}`}
        </div>
      ) : null}

      <div className={styles.body}>
        <div className={styles.listPane}>
          <div
            ref={listRef}
            className={styles.list}
            data-dag-node-list="true"
            role="list"
            aria-label="Tasks"
            onKeyDown={onListKey}
          >
            {nodes.map((node) => {
              const kind = taskKind(node);
              const line = taskNowLine(node, activeGraph, busy);
              const taskTime = taskElapsed(node, now);
              const isSel = node.id === selected.id;
              return (
                <div key={node.id} role="listitem" className={styles.rowItem}>
                  <button
                    type="button"
                    className={styles.row}
                    data-node-id={node.id}
                    data-kind={kind}
                    data-status={node.status}
                    data-selected={isSel ? "true" : undefined}
                    aria-label={`${node.id} · ${TASK_KIND_LABEL[kind]} · ${node.goal || node.label} · ${line.text}`}
                    aria-current={isSel || undefined}
                    title={node.goal || node.label}
                    onClick={() => select(node.id)}
                  >
                    <TaskGlyph kind={kind} />
                    <span className={styles.rowText}>
                      <span className={styles.rowTop}>
                        <span className={styles.rowId}>{node.id}</span>
                        <span className={styles.rowTime}>
                          {taskTime === undefined
                            ? kind === "ready"
                              ? "queued"
                              : ""
                            : node.finishedAt
                              ? formatDuration(taskTime)
                              : formatTimer(taskTime)}
                        </span>
                      </span>
                      <span className={styles.rowGoal}>
                        {node.goal || node.label}
                      </span>
                      <span
                        key={`${line.tone}:${line.text}`}
                        className={styles.rowNow}
                        data-tone={line.tone || undefined}
                      >
                        {line.activity ? (
                          <ActivityIcon kind={line.activity} />
                        ) : null}
                        <span>{line.text}</span>
                      </span>
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
          <div className={styles.foot}>
            {activeGraph.slots && !settled ? (
              <span className={styles.slots} aria-hidden="true">
                {Array.from({ length: activeGraph.slots }, (_, i) => (
                  <i key={i} data-on={i < busy || undefined} />
                ))}
              </span>
            ) : null}
            <span>
              {settled
                ? lastFinish
                  ? `Finished at ${formatClock(lastFinish, true)}`
                  : `Graph ${GRAPH_STATUS_LABEL[activeGraph.status].toLowerCase()}`
                : activeGraph.slots
                  ? `${formatNumber(busy)} of ${formatNumber(activeGraph.slots)} workers busy${counts.queued ? ` · ${formatNumber(counts.queued)} queued` : ""}`
                  : `${formatNumber(counts.running)} running${counts.queued ? ` · ${formatNumber(counts.queued)} queued` : ""}`}
            </span>
          </div>
        </div>

        <div
          className={`dag-inspector-pane ${styles.detailPane}`}
          data-sheet-open={dagDetailSheetOpen ? "true" : undefined}
          onClick={(e) => {
            if (e.target === e.currentTarget && dagDetailSheetOpen)
              setDagDetailSheetOpen(false);
          }}
        >
          <div
            className={styles.sheet}
            role={dagDetailSheetOpen ? "dialog" : undefined}
            aria-label={dagDetailSheetOpen ? selected.id : undefined}
          >
            <div className={styles.sheetHandle} aria-hidden="true" />
            <div ref={scrollRef} className={styles.detailScroll}>
              <TaskDetail
                key={`${activeGraph.id}/${selected.id}/${selected.retryId ?? ""}`}
                node={selected}
                graph={activeGraph}
                byId={byId}
                dependents={dependents}
                now={now}
                onSelect={(id) => setSelectedDag(activeGraph.id, id)}
                onClose={
                  dagDetailSheetOpen
                    ? () => setDagDetailSheetOpen(false)
                    : undefined
                }
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
