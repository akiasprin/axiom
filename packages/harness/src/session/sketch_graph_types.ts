export const sketchNodeKinds = [
  "outcome",
  "fact",
  "constraint",
  "decision",
  "question",
] as const;
export const sketchNodeStates = [
  "confirmed",
  "tentative",
  "open",
  "needs_review",
  "superseded",
] as const;
export const sketchLinkKinds = [
  "supports",
  "conflicts_with",
  "affects",
  "depends_on",
] as const;

export type SketchNodeKind = (typeof sketchNodeKinds)[number];
export type SketchNodeState = (typeof sketchNodeStates)[number];
export type SketchLinkKind = (typeof sketchLinkKinds)[number];

export interface SketchSource {
  item: number;
  kind: "message" | "choice";
  text: string;
}

export interface SketchNode {
  id: string;
  kind: SketchNodeKind;
  title: string;
  detail: string;
  status: SketchNodeState;
  priority?: number;
  sources: SketchSource[];
}

export interface SketchLink {
  from: string;
  to: string;
  kind: SketchLinkKind;
  reason: string;
}

export interface SketchGraph {
  revision: number;
  summary: string;
  reviewed?: SketchSource;
  nodes: SketchNode[];
  links: SketchLink[];
  changes: {
    addedNodes: string[];
    updatedNodes: string[];
    linksChanged: number;
  };
}

export const emptySketchGraph: SketchGraph = {
  revision: 0,
  summary: "",
  nodes: [],
  links: [],
  changes: { addedNodes: [], updatedNodes: [], linksChanged: 0 },
};
