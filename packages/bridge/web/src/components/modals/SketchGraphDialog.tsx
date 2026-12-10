import { useLayoutEffect, useMemo, useRef } from "react";
import type { BridgeSketchNode } from "../../types.ts";
import { closeSketchGraph, toggleSketchMode } from "../../api/sync.ts";
import { formatNumber } from "../../lib/format.ts";
import { getActionSessionId, useBridgeStore } from "../../store/bridgeStore.ts";
import { useComposerStore } from "../../store/composerStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";

const SKETCH_KINDS: Record<string, string> = {
  outcome: "Goal",
  fact: "Fact",
  constraint: "Constraint",
  decision: "Decision",
  question: "Question",
};

const SKETCH_STATUSES: Record<string, string> = {
  confirmed: "Confirmed",
  tentative: "Tentative",
  open: "Open",
  needs_review: "Needs review",
  superseded: "Superseded",
};

const SKETCH_RELATIONS: Record<string, string> = {
  supports: "Supports",
  conflicts_with: "Conflicts with",
  affects: "Affects",
  depends_on: "Depends on",
};

function sketchMetaText(node: BridgeSketchNode): string {
  return [
    SKETCH_KINDS[node.kind],
    SKETCH_STATUSES[node.status],
    node.priority != null ? `Priority ${formatNumber(node.priority)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function SketchGraphDialog() {
  const sketchDialog = useUiStore((s) => s.sketchDialog);
  const selectSketchNode = useUiStore((s) => s.selectSketchNode);

  const activeId = useBridgeStore((s) => s.activeId);
  const sessionRequest = useBridgeStore((s) => s.sessionRequest);
  const needsSnapshot = useBridgeStore((s) => s.needsSnapshot);
  const commands = useBridgeStore((s) => s.commands);
  const meta = useTranscriptStore((s) => s.meta);
  const sending = useComposerStore((s) =>
    activeId ? Boolean(s.sendingSessions[activeId]) : false,
  );

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const overviewRef = useRef<HTMLElement | null>(null);
  const detailRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevNavSeqRef = useRef(0);

  const isOpen = Boolean(sketchDialog?.open);
  const supported = commands.some(({ name }) => name === "sketch");
  const sketch = meta?.sketch;
  const graph = sketch?.graph;
  const active = sketch?.active === true;
  const canAct = Boolean(
    activeId &&
    meta?.sessionId === activeId &&
    getActionSessionId({ activeId, sessionRequest, needsSnapshot }) ===
      activeId,
  );

  const { nodes, byId, selectedNode } = useMemo(() => {
    const sorted = [...(graph?.nodes ?? [])].sort(
      (a, b) =>
        (a.priority ?? Infinity) - (b.priority ?? Infinity) ||
        Number(b.status === "needs_review") -
          Number(a.status === "needs_review"),
    );
    const map = new Map(sorted.map((n) => [n.id, n]));
    const selected =
      (sketchDialog?.nodeId ? map.get(sketchDialog.nodeId) : undefined) ??
      sorted[0];
    return { nodes: sorted, byId: map, selectedNode: selected };
  }, [graph, sketchDialog?.nodeId]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      if (overviewRef.current) overviewRef.current.scrollTop = 0;
      if (detailRef.current) detailRef.current.scrollTop = 0;
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    } else if (!isOpen && dialog.open) {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
    }
  }, [isOpen]);

  useLayoutEffect(() => {
    if (!isOpen || !sketchDialog) {
      prevNavSeqRef.current = 0;
      return;
    }
    if (!selectedNode) {
      const focus = document.activeElement as HTMLElement | null;
      if (
        focus?.dataset?.sketchNodeId ||
        (detailRef.current && focus && detailRef.current.contains(focus))
      ) {
        closeBtnRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    const navigated = sketchDialog.navSeq !== prevNavSeqRef.current;
    prevNavSeqRef.current = sketchDialog.navSeq;
    if (navigated) {
      if (detailRef.current) detailRef.current.scrollTop = 0;
      headingRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen, selectedNode?.id, sketchDialog?.navSeq]);

  const statusMessage =
    sketchDialog?.error ||
    (supported && meta?.running
      ? "You can change Sketch mode after this run."
      : "");

  const toggleLabel = active
    ? "Disable Sketch"
    : meta?.ownerId === "history"
      ? "Start Sketch"
      : "Enable Sketch";

  const outgoingLinks = useMemo(() => {
    if (!selectedNode || !graph) return [];
    return graph.links
      .filter((link) => link.from === selectedNode.id && byId.has(link.to))
      .map((link) => ({ link, target: byId.get(link.to)! }));
  }, [selectedNode, graph, byId]);

  const incomingLinks = useMemo(() => {
    if (!selectedNode || !graph) return [];
    return graph.links
      .filter((link) => link.to === selectedNode.id && byId.has(link.from))
      .map((link) => ({ link, target: byId.get(link.from)! }));
  }, [selectedNode, graph, byId]);

  return (
    <dialog
      ref={dialogRef}
      className="sheet sketch-graph"
      id="sketch-graph"
      aria-labelledby="sketch-graph-title"
      onCancel={(e) => {
        e.preventDefault();
        closeSketchGraph();
      }}
    >
      <div>
        <div className="sheet-head">
          <h3 id="sketch-graph-title">Sketch decision graph</h3>
          <div className="sketch-actions">
            <button
              type="button"
              className="pill-btn"
              id="btn-sketch-toggle"
              hidden={!supported}
              disabled={!canAct || Boolean(meta?.running) || sending}
              onClick={toggleSketchMode}
            >
              {toggleLabel}
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className="pill-btn"
              id="btn-close-sketch-graph"
              autoFocus
              onClick={closeSketchGraph}
            >
              Close
            </button>
          </div>
        </div>
        <p
          className="sketch-status"
          id="sketch-status"
          role="status"
          hidden={!statusMessage}
        >
          {statusMessage}
        </p>
      </div>

      <p
        className="sketch-empty"
        id="sketch-empty"
        hidden={Boolean(selectedNode)}
      >
        No decision graph for this session yet.
      </p>

      <div
        className="sketch-graph-body"
        id="sketch-graph-body"
        hidden={!selectedNode}
      >
        <section
          ref={overviewRef}
          className="sketch-overview"
          id="sketch-overview"
          aria-label="Decision graph overview"
        >
          <p
            className="sketch-summary"
            id="sketch-summary"
            hidden={!graph?.summary}
          >
            {graph?.summary || ""}
          </p>
          <div className="sketch-nodes" id="sketch-nodes">
            {selectedNode
              ? nodes.map((candidate) => (
                  <button
                    key={candidate.id}
                    type="button"
                    className="sketch-node"
                    aria-current={candidate.id === selectedNode.id}
                    data-sketch-node-id={candidate.id}
                    onClick={() => selectSketchNode(candidate.id)}
                  >
                    <span>{candidate.title}</span>
                    <span className="sketch-node-meta">
                      {sketchMetaText(candidate)}
                    </span>
                  </button>
                ))
              : null}
          </div>
        </section>

        <section
          ref={detailRef}
          className="sketch-detail"
          id="sketch-detail"
          aria-label="Node details"
        >
          {selectedNode ? (
            <>
              <div>
                <h4 ref={headingRef} tabIndex={-1}>
                  {selectedNode.title}
                </h4>
                <span className="sketch-node-meta">
                  {sketchMetaText(selectedNode)}
                </span>
              </div>

              {selectedNode.detail ? (
                <p className="sketch-description">{selectedNode.detail}</p>
              ) : null}

              {outgoingLinks.length ? (
                <section className="sketch-detail-group">
                  <h5>Outgoing links</h5>
                  {outgoingLinks.map(({ link, target }, idx) => (
                    <div key={`out-${idx}-${target.id}`}>
                      <button
                        type="button"
                        className="sketch-link"
                        onClick={() => selectSketchNode(target.id)}
                      >
                        <span className="sketch-node-meta">
                          {`→ ${SKETCH_RELATIONS[link.kind]}`}
                        </span>
                        <span>{target.title}</span>
                      </button>
                      {link.reason ? (
                        <p className="sketch-reason">{link.reason}</p>
                      ) : null}
                    </div>
                  ))}
                </section>
              ) : null}

              {incomingLinks.length ? (
                <section className="sketch-detail-group">
                  <h5>Incoming links</h5>
                  {incomingLinks.map(({ link, target }, idx) => (
                    <div key={`in-${idx}-${target.id}`}>
                      <button
                        type="button"
                        className="sketch-link"
                        onClick={() => selectSketchNode(target.id)}
                      >
                        <span className="sketch-node-meta">
                          {`← ${SKETCH_RELATIONS[link.kind]}`}
                        </span>
                        <span>{target.title}</span>
                      </button>
                      {link.reason ? (
                        <p className="sketch-reason">{link.reason}</p>
                      ) : null}
                    </div>
                  ))}
                </section>
              ) : null}

              {selectedNode.sources.length ? (
                <section className="sketch-detail-group">
                  <h5>Source excerpts</h5>
                  {selectedNode.sources.map((source, idx) => (
                    <figure key={idx} className="sketch-source">
                      <figcaption>
                        {`${source.kind === "choice" ? "Choice" : "Message"} #${source.item}`}
                      </figcaption>
                      <blockquote>{source.text}</blockquote>
                    </figure>
                  ))}
                </section>
              ) : null}
            </>
          ) : null}
        </section>
      </div>
    </dialog>
  );
}
