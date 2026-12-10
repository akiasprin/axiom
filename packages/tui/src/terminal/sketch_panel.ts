import {
  isKeyRepeat,
  matchesKey,
  ScrollView,
  truncateToWidth,
  VStack,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { terminalColors } from "@axiom/settings";
import type { SketchGraph, SketchLink, SketchNode } from "@axiom/harness";
import type { TerminalTheme } from "./live_output.ts";
import { terminalLabel, terminalText } from "./tool_activity.ts";
import { wrapToolDetailLine } from "./tool_detail.ts";

const { DIM, RESET, YELLOW } = terminalColors;

type Connection = { key: string; link: SketchLink; node: SketchNode };
type NodeEntry = {
  node: SketchNode;
  outgoing: Connection[];
  incoming: Connection[];
};
type View = { nodeId?: string; linkKey?: string; scrollTop: number };
type RowRange = { start: number; end: number };

function nodeTitle(node: SketchNode): string {
  return (
    terminalLabel(node.title, Infinity) ||
    terminalLabel(node.id, Infinity) ||
    "Untitled node"
  );
}

function rank(node: SketchNode): number {
  return node.kind === "outcome" ? (node.priority ?? Infinity) : Infinity;
}

function nodeMetadata(node: SketchNode): string {
  const priority = Number.isFinite(rank(node)) ? ` #${node.priority}` : "";
  return `${node.kind}${priority} · ${node.status.replaceAll("_", " ")}`;
}

function connectionLabel(connection: Connection, arrow: string): string {
  return `${arrow} ${connection.link.kind.replaceAll("_", " ")} · ${nodeTitle(connection.node)}`;
}

function wrapLine(text: string, width: number): string[] {
  if (width <= 1) return wrapToolDetailLine(text, Math.max(1, width));
  return wrapTextWithAnsi(text, width).flatMap((line) =>
    wrapToolDetailLine(line, width),
  );
}

class SketchViewport extends ScrollView {
  restoreTop?: number;
  reveal?: RowRange;
  private showScrollbar = true;

  override getContentWidth(width: number): number {
    this.showScrollbar = width > 4;
    return this.showScrollbar ? super.getContentWidth(width) : width;
  }

  override get isScrollbarVisible(): boolean {
    return this.showScrollbar && super.isScrollbarVisible;
  }

  override updateLayout(
    contentHeight: number,
    viewportHeight: number,
    requestRender: () => void,
  ): void {
    super.updateLayout(contentHeight, viewportHeight, requestRender);
    // A prior view's offset must be clamped against its own content height.
    if (this.restoreTop !== undefined) {
      this.scrollTo(this.restoreTop);
      this.restoreTop = undefined;
    }
    if (!this.reveal || viewportHeight < 1) return;
    const { start, end } = this.reveal;
    this.reveal = undefined;
    const top = this.scrollTop;
    if (start < top || end - start > viewportHeight) this.scrollTo(start);
    else if (end > top + viewportHeight) this.scrollTo(end - viewportHeight);
  }
}

/** Read-only decision graph with a history of inspected nodes. */
export class SketchPanel {
  private readonly readGraph: () => SketchGraph;
  private readonly theme: TerminalTheme;
  private graph?: SketchGraph;
  private revision = 0;
  private entries: NodeEntry[] = [];
  private nodesById = new Map<string, NodeEntry>();
  private selectedNodeId?: string;
  private view: View = { scrollTop: 0 };
  private history: View[] = [];
  private revealSelection = false;

  private readonly viewport = new SketchViewport(
    { render: (width) => this.render(width), invalidate() {} },
    { primary: true, scrollbar: "always" },
  );

  readonly layout = new VStack([
    {
      component: {
        render: (width) => [
          this.theme.accent(
            truncateToWidth("❯ Sketch decision graph", width, "…"),
          ),
        ],
        invalidate() {},
      },
      shrink: 0,
    },
    { component: this.viewport, grow: 1, minSize: 0 },
    {
      component: {
        render: (width) => this.renderHint(width),
        invalidate() {},
      },
      shrink: 0,
      visible: ({ height, width }) => height > 3 && width >= 12,
    },
  ]);

  constructor(readGraph: () => SketchGraph, theme: TerminalTheme) {
    this.readGraph = readGraph;
    this.theme = theme;
  }

  open(): void {
    this.refresh();
    this.history = [];
    this.selectedNodeId = this.entries[0]?.node.id;
    this.show({ scrollTop: 0 });
  }

  back(): boolean {
    this.refresh();
    const previous = this.history.pop();
    if (!previous) return false;
    this.show(previous);
    return true;
  }

  private show(view: View): void {
    this.view = view;
    this.revealSelection = false;
    this.viewport.reveal = undefined;
    this.viewport.restoreTop = view.scrollTop;
  }

  private inspect(nodeId: string): void {
    this.view.scrollTop = this.viewport.restoreTop ?? this.viewport.scrollTop;
    this.history.push(this.view);
    this.show({ nodeId, scrollTop: 0 });
  }

  private get detail(): NodeEntry | undefined {
    return this.view.nodeId === undefined
      ? undefined
      : this.nodesById.get(this.view.nodeId);
  }

  private refresh(): void {
    const graph = this.readGraph();
    if (graph === this.graph && graph.revision === this.revision) return;
    this.graph = graph;
    this.revision = graph.revision;
    this.entries = graph.revision
      ? graph.nodes.map((node) => ({ node, outgoing: [], incoming: [] }))
      : [];
    this.entries.sort(
      ({ node: a }, { node: b }) =>
        rank(a) - rank(b) ||
        Number(b.status === "needs_review") -
          Number(a.status === "needs_review"),
    );
    this.nodesById = new Map(
      this.entries.map((entry) => [entry.node.id, entry]),
    );
    const counts = new Map<string, number>();
    if (graph.revision) {
      for (const link of graph.links) {
        const from = this.nodesById.get(link.from);
        const to = this.nodesById.get(link.to);
        if (!from || !to) continue;
        const signature = JSON.stringify([link.from, link.to, link.kind]);
        const index = counts.get(signature) ?? 0;
        counts.set(signature, index + 1);
        const key = `${signature}:${index}`;
        from.outgoing.push({ key: `>${key}`, link, node: to.node });
        to.incoming.push({ key: `<${key}`, link, node: from.node });
      }
    }

    if (
      this.selectedNodeId === undefined ||
      !this.nodesById.has(this.selectedNodeId)
    )
      this.selectedNodeId = this.entries[0]?.node.id;
    this.history = this.history.filter(
      ({ nodeId }) => nodeId === undefined || this.nodesById.has(nodeId),
    );
    if (this.view.nodeId !== undefined && !this.detail)
      this.show(this.history.pop() ?? { scrollTop: 0 });
  }

  jumpTo(edge: "start" | "end"): void {
    this.refresh();
    const start = edge === "start";
    if (!this.detail) {
      const entry = start ? this.entries[0] : this.entries.at(-1);
      this.selectedNodeId = entry?.node.id;
    }
    this.revealSelection = !this.detail;
    this.viewport.reveal = undefined;
    if (start) this.viewport.scrollToStart();
    else this.viewport.scrollToEnd();
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      if (!isKeyRepeat(data)) this.back();
      return;
    }
    this.refresh();
    const detail = this.detail;
    const step = matchesKey(data, "down") ? 1 : matchesKey(data, "up") ? -1 : 0;
    if (step && !detail && this.entries.length) {
      const index = this.entries.findIndex(
        ({ node }) => node.id === this.selectedNodeId,
      );
      const next = Math.max(0, Math.min(this.entries.length - 1, index + step));
      this.selectedNodeId = this.entries[next]?.node.id;
      this.revealSelection = true;
    } else if (
      detail &&
      (matchesKey(data, "tab") || matchesKey(data, "shift+tab"))
    ) {
      const links = [...detail.outgoing, ...detail.incoming];
      if (!links.length) return;
      const index = links.findIndex(({ key }) => key === this.view.linkKey);
      const direction = matchesKey(data, "shift+tab") ? -1 : 1;
      const next =
        index < 0 && direction < 0
          ? links.length - 1
          : (index + direction + links.length) % links.length;
      this.view.linkKey = links[next]?.key;
      this.revealSelection = true;
    } else if (matchesKey(data, "enter") && !isKeyRepeat(data)) {
      const target = detail
        ? [...detail.outgoing, ...detail.incoming].find(
            ({ key }) => key === this.view.linkKey,
          )?.node.id
        : this.selectedNodeId;
      if (target !== undefined) this.inspect(target);
    } else if (step) this.viewport.scrollBy(step);
    else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))
      this.viewport.scrollBy(
        Math.max(1, this.viewport.viewportHeight - 1) *
          (matchesKey(data, "pageUp") ? -1 : 1),
      );
    else if (matchesKey(data, "home")) this.viewport.scrollToStart();
    else if (matchesKey(data, "end")) this.viewport.scrollToEnd();
  }

  private renderHint(width: number): string[] {
    const detail = this.view.nodeId !== undefined;
    const hint = detail
      ? "gg Top · G Bottom · ↑↓ Scroll · Tab / Shift+Tab Select link · Enter Follow · Esc Back"
      : "gg Top · G Bottom · ↑↓ Select · Enter Inspect · PgUp/PgDn Scroll · Esc Close";
    const compact = detail
      ? "gg G · ↑↓ · Tab · ↵ · Esc"
      : "gg G · ↑↓ · ↵ · Esc";
    const lines = wrapLine(hint, width);
    return (lines.length <= 2 ? lines : wrapLine(compact, width)).map(
      (line) => `${DIM}${line}${RESET}`,
    );
  }

  private render(width: number): string[] {
    this.refresh();
    const accent = `\x1b[${this.theme.accentCode}m`;
    const lines: string[] = [];
    const append = (text: string, color = "", preserveWhitespace = false) => {
      for (const line of text.split("\n")) {
        const wrapped = preserveWhitespace
          ? wrapToolDetailLine(line, width)
          : wrapLine(line, width);
        for (const row of wrapped)
          lines.push(color ? `${color}${row}${RESET}` : row);
      }
    };
    let selection: RowRange | undefined;
    const detail = this.detail;
    if (!this.graph?.revision) {
      append("No Sketch graph yet.", DIM);
    } else if (!detail) {
      append(`Revision ${this.graph.revision}`, DIM);
      const summary = terminalText(this.graph.summary).trim();
      if (summary) append(summary);
      lines.push("");
      if (!this.entries.length) append("No nodes yet.", DIM);
      for (const { node, outgoing } of this.entries) {
        const selected = node.id === this.selectedNodeId;
        const start = lines.length;
        const color =
          node.status === "needs_review" ? YELLOW : selected ? accent : "";
        append(
          `${selected ? "› " : "  "}${nodeTitle(node)} · ${nodeMetadata(node)}`,
          color,
        );
        if (selected) selection = { start, end: lines.length };
        for (const connection of outgoing)
          append(`  ${connectionLabel(connection, "→")}`, DIM);
      }
    } else {
      const { node, outgoing, incoming } = detail;
      append(nodeTitle(node), accent);
      append(nodeMetadata(node), node.status === "needs_review" ? YELLOW : DIM);
      const description = terminalText(node.detail).trim();
      if (description) {
        lines.push("");
        append(description);
      }
      if (node.sources.length) {
        lines.push("");
        append("Evidence", accent);
        for (const source of node.sources) {
          append(
            `${source.kind === "choice" ? "Choice" : "Message"} · item ${source.item}`,
            DIM,
          );
          append(terminalText(source.text), "", true);
        }
      }
      for (const [heading, arrow, connections] of [
        ["Outgoing", "→", outgoing],
        ["Incoming", "←", incoming],
      ] as const) {
        if (!connections.length) continue;
        lines.push("");
        append(heading, accent);
        for (const connection of connections) {
          const selected = connection.key === this.view.linkKey;
          const start = lines.length;
          append(
            `${selected ? "› " : "  "}${connectionLabel(connection, arrow)}`,
            selected ? accent : "",
          );
          const reason = terminalText(connection.link.reason).trim();
          if (reason) append(reason, DIM);
          if (selected) selection = { start, end: lines.length };
        }
      }
    }
    if (this.revealSelection) {
      this.viewport.reveal = selection;
      this.revealSelection = false;
    }
    return lines;
  }
}
