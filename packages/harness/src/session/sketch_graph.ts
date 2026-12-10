import { isDeepStrictEqual } from "node:util";
import {
  type AgentTool,
  type InputContent,
  type ResponseItem,
  type UserInputResult,
  normalizeStrictToolArguments,
  validateToolArguments,
} from "@axiom/core";
import type { SessionStore } from "./session.ts";
import {
  readUserInputCallQuestions,
  validateUserInputResult,
} from "../tools/control/request_user_input.ts";
import {
  type SketchGraph,
  type SketchLink,
  type SketchNode,
  type SketchSource,
  sketchLinkKinds,
  sketchNodeKinds,
  sketchNodeStates,
} from "./sketch_graph_types.ts";

const maxNodes = 48;
const maxLinks = 120;
const maxSourcesPerNode = 3;
const maxSourceChars = 400;
const maxPatchBytes = 10_000;
const maxUpdateOutputChars = 16_000;
const maxReadOutputChars = 64_000;
const updateToolName = "update_sketch";

const idSchema = {
  type: "string",
  pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$",
};
const textSchema = (maxLength: number) => ({
  type: "string",
  maxLength,
  pattern: "\\S",
});
const linkIdentityProperties = {
  from: idSchema,
  to: idSchema,
  kind: { type: "string", enum: sketchLinkKinds },
};
const linkIdentityFields = Object.keys(linkIdentityProperties);
const patchSchema = {
  type: "object",
  required: ["summary"],
  additionalProperties: false,
  properties: {
    source_item: {
      type: "integer",
      minimum: 1,
      description:
        "Item number from pendingSource. Required when multiple answers await review.",
    },
    summary: {
      ...textSchema(320),
      description:
        "Briefly summarize what the latest user input changed or confirmed.",
    },
    nodes: {
      type: "array",
      maxItems: 16,
      items: {
        type: "object",
        properties: {
          id: idSchema,
          kind: { type: "string", enum: sketchNodeKinds },
          title: textSchema(100),
          detail: {
            type: "string",
            maxLength: 420,
            description: "User-facing decision evidence or rationale.",
          },
          status: { type: "string", enum: sketchNodeStates },
          priority: { type: "integer", minimum: 1, maximum: 999 },
        },
        required: ["id", "kind", "title", "detail", "status"],
        additionalProperties: false,
      },
    },
    links: {
      type: "array",
      maxItems: 32,
      items: {
        type: "object",
        properties: { ...linkIdentityProperties, reason: textSchema(240) },
        required: [...linkIdentityFields, "reason"],
        additionalProperties: false,
      },
    },
    remove_links: {
      type: "array",
      maxItems: 32,
      items: {
        type: "object",
        properties: linkIdentityProperties,
        required: linkIdentityFields,
        additionalProperties: false,
      },
    },
  },
};

type NodePatch = Omit<SketchNode, "sources">;
type LinkIdentity = Omit<SketchLink, "reason">;
interface SketchPatch {
  source_item?: number;
  summary: string;
  nodes?: NodePatch[];
  links?: SketchLink[];
  remove_links?: LinkIdentity[];
}

interface SketchUpdate {
  version: 1 | 2;
  patch: SketchPatch;
  source?: SketchSource;
}

type SourceCall = {
  name: typeof updateToolName | "request_user_input";
  arguments: string;
};
interface Replay {
  length: number;
  lastItem?: ResponseItem;
  graph: SketchGraph;
  pending: Map<number, SketchSource>;
  latestSource?: SketchSource;
  calls: Map<string, SourceCall>;
}

const replays = new WeakMap<SessionStore, Replay>();

function validatePatch(value: unknown): SketchPatch {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a Sketch patch object.");
  const patch = normalizeStrictToolArguments(
    value as Record<string, unknown>,
    patchSchema,
  );
  const error = validateToolArguments(patch, patchSchema);
  if (error) throw new Error(error);
  if (Buffer.byteLength(JSON.stringify(patch)) > maxPatchBytes)
    throw new Error(
      `Keep each Sketch patch within ${maxPatchBytes} UTF-8 bytes. Split larger changes into successive updates.`,
    );
  return patch as unknown as SketchPatch;
}

function updateRecord(
  patch: SketchPatch,
  replay: Replay,
  version: SketchUpdate["version"] = 2,
): SketchUpdate {
  const source =
    version === 1
      ? replay.latestSource
      : (pendingSource(replay) ?? replay.graph.reviewed);
  if (
    version === 2 &&
    ((patch.source_item !== undefined && patch.source_item !== source?.item) ||
      (patch.source_item === undefined && replay.pending.size > 1))
  )
    throw new Error(
      "Call read_sketch and set source_item to the oldest pending answer's item number.",
    );
  return { version, patch, ...(source ? { source } : {}) };
}

function linkId({ from, to, kind }: LinkIdentity): string {
  return `${from}/${to}/${kind}`;
}

function applyUpdate(
  graph: SketchGraph,
  { patch, source }: SketchUpdate,
): SketchGraph {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const links = new Map(graph.links.map((link) => [linkId(link), link]));
  const changes: SketchGraph["changes"] = {
    addedNodes: [],
    updatedNodes: [],
    linksChanged: 0,
  };
  const nodeIds = new Set<string>();
  for (const node of patch.nodes ?? []) {
    if (nodeIds.has(node.id)) throw new Error(`Duplicate node ID ${node.id}.`);
    nodeIds.add(node.id);
    const { sources = [], ...previous } = nodes.get(node.id) ?? {};
    if (isDeepStrictEqual(previous, node)) continue;
    const changedIds = nodes.has(node.id)
      ? changes.updatedNodes
      : changes.addedNodes;
    changedIds.push(node.id);
    nodes.set(node.id, {
      ...node,
      sources: source
        ? [
            source,
            ...sources.filter((prior) => prior.item !== source.item),
          ].slice(0, maxSourcesPerNode)
        : sources,
    });
  }
  if (nodes.size > maxNodes)
    throw new Error(`Sketch supports up to ${maxNodes} nodes.`);

  const linkIds = new Set<string>();
  const checkLink = (link: LinkIdentity) => {
    const id = linkId(link);
    if (!nodes.has(link.from) || !nodes.has(link.to))
      throw new Error(`Link ${id} must connect existing nodes.`);
    if (linkIds.has(id)) throw new Error(`Duplicate link identity ${id}.`);
    linkIds.add(id);
    return id;
  };
  for (const removal of patch.remove_links ?? []) {
    if (links.delete(checkLink(removal))) changes.linksChanged++;
  }
  for (const link of patch.links ?? []) {
    const id = checkLink(link);
    if (links.get(id)?.reason === link.reason) continue;
    links.set(id, link);
    changes.linksChanged++;
  }
  if (links.size > maxLinks)
    throw new Error(`Sketch supports up to ${maxLinks} links.`);
  return {
    revision: graph.revision + 1,
    summary: patch.summary,
    ...(source ? { reviewed: source } : {}),
    nodes: [...nodes.values()],
    links: [...links.values()],
    changes,
  };
}

function sourceExcerpt(text: string, limit = maxSourceChars): string {
  // Keep a readable excerpt and avoid splitting a surrogate pair at the boundary.
  return text.length <= limit
    ? text
    : `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function choiceSource(
  call: SourceCall,
  output: string,
  item: number,
): SketchSource | undefined {
  const questions = readUserInputCallQuestions(call.arguments);
  const result = validateUserInputResult(
    questions,
    JSON.parse(output) as UserInputResult,
  );
  if (result.status !== "answered") return;
  const separator = " → ";
  const charsPerAnswer =
    Math.floor((maxSourceChars - questions.length + 1) / questions.length) -
    separator.length;
  const text = questions
    .map((question, index) => {
      const answer = result.answers[index]!;
      const selected =
        answer.customText ??
        question.options.find((option) => option.id === answer.selected[0])!
          .label;
      const questionChars = Math.max(
        Math.floor(charsPerAnswer / 2),
        charsPerAnswer - selected.length,
      );
      const prompt = sourceExcerpt(question.question, questionChars);
      return `${prompt}${separator}${sourceExcerpt(selected, charsPerAnswer - prompt.length)}`;
    })
    .join("\n");
  return { item, kind: "choice", text };
}

function replaySketch(session: SessionStore): Replay {
  const items = session.getItems();
  const cached = replays.get(session);
  // Rewind truncates the item array in place, so check that the cached prefix still ends at the same item.
  const replay: Replay =
    cached &&
    cached.length <= items.length &&
    items[cached.length - 1] === cached.lastItem
      ? cached
      : {
          length: 0,
          pending: new Map(),
          graph: {
            revision: 0,
            summary: "",
            nodes: [],
            links: [],
            changes: { addedNodes: [], updatedNodes: [], linksChanged: 0 },
          },
          calls: new Map(),
        };
  const recordSource = (source: SketchSource, planning: boolean) => {
    replay.latestSource = source;
    if (planning) replay.pending.set(source.item, source);
  };
  for (let index = replay.length; index < items.length; index++) {
    const item = items[index]!;
    const number = index + 1;
    if (
      "role" in item &&
      item.role === "user" &&
      session.getItemSource(index) !== "internal" &&
      !session.getScheduledPromptOrigin(index)
    ) {
      const content = item.content as InputContent;
      let imageNumber = 0;
      const text =
        typeof content === "string"
          ? content
          : content
              .map((part) =>
                part.kind === "text" ? part.text : `[Image ${++imageNumber}]`,
              )
              .join("");
      recordSource(
        { item: number, kind: "message", text: sourceExcerpt(text) },
        session.isPlanningPrompt(index),
      );
      continue;
    }
    if (!("type" in item) || typeof item.call_id !== "string") continue;
    if (item.type === "function_call") {
      if (
        (item.name === updateToolName || item.name === "request_user_input") &&
        typeof item.arguments === "string"
      )
        replay.calls.set(item.call_id, {
          name: item.name,
          arguments: item.arguments,
        });
      else replay.calls.delete(item.call_id);
      continue;
    }
    if (item.type !== "function_call_output") continue;
    const call = replay.calls.get(item.call_id);
    replay.calls.delete(item.call_id);
    if (
      !call ||
      typeof item.output !== "string" ||
      session.isToolOutputError(index) ||
      session.isToolOutputTruncated(index)
    )
      continue;
    try {
      if (call.name === "request_user_input") {
        const source = choiceSource(call, item.output, number);
        if (source)
          recordSource(source, session.isPlanningToolCall(item.call_id));
      } else if (item.output.length <= maxUpdateOutputChars) {
        const receipt = JSON.parse(item.output) as SketchUpdate;
        if (receipt.version !== 1 && receipt.version !== 2) continue;
        const update = updateRecord(
          validatePatch(JSON.parse(call.arguments)),
          replay,
          receipt.version,
        );
        // Match the receipt to the journal. Existing version 1 records retain their original source.
        if (isDeepStrictEqual(receipt, update)) {
          replay.graph = applyUpdate(replay.graph, update);
          if (update.source) replay.pending.delete(update.source.item);
        }
      }
    } catch {
      // Ignore malformed historical calls, results, and patches that cannot be applied to their journal prefix.
    }
  }
  replay.length = items.length;
  replay.lastItem = items.at(-1);
  replays.set(session, replay);
  return replay;
}

export function readSketchGraph(session: SessionStore): SketchGraph {
  return structuredClone(replaySketch(session).graph);
}

function pendingSource({ pending }: Replay): SketchSource | null {
  return pending.values().next().value ?? null;
}

export function sketchReviewNeeded(session: SessionStore): boolean {
  return pendingSource(replaySketch(session)) !== null;
}

export function createSketchGraphTools(
  session: SessionStore,
): readonly AgentTool<any>[] {
  const read: AgentTool = {
    name: "read_sketch",
    description:
      "Read the current decision graph, stable node IDs, latest changes, and any user input awaiting review.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    maxOutputChars: maxReadOutputChars,
    execute() {
      const replay = replaySketch(session);
      const current = {
        ...replay.graph,
        pendingSource: pendingSource(replay),
        pendingCount: replay.pending.size,
      };
      const content = JSON.stringify(current);
      if (content.length <= maxReadOutputChars) return { content };
      // Keep every node ID and link identity even when the full evidence cannot fit in one tool result.
      return {
        content: JSON.stringify({
          ...current,
          abbreviated: true,
          nodes: current.nodes.map(({ detail, sources, ...node }) => ({
            ...node,
            sources: sources.map(({ item, kind }) => ({ item, kind })),
          })),
          links: current.links.map(({ from, to, kind }) => ({
            from,
            to,
            kind,
          })),
        }),
      };
    },
  };
  const update: AgentTool<SketchPatch> = {
    name: updateToolName,
    description: `Reconcile the oldest pending answer with the Sketch graph. Use read_sketch and pass pendingSource.item as source_item when multiple answers are waiting. Upsert nodes by stable ID and links by directed (from, to, kind) identity. Provide user-facing artifact rationale. Use only a summary to acknowledge input that leaves the graph unchanged. Submit patches of at most ${maxPatchBytes} UTF-8 bytes.`,
    parameters: patchSchema,
    maxOutputChars: maxUpdateOutputChars,
    execute(args) {
      const replay = replaySketch(session);
      const update = updateRecord(validatePatch(args), replay);
      applyUpdate(replay.graph, update);
      return { content: JSON.stringify(update) };
    },
  };
  return [read, update];
}

function inlineText(text: string): string {
  return text
    .replace(/\s+/gu, " ")
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
      "",
    )
    .replace(/[\uD800-\uDFFF]/gu, "\uFFFD")
    .trim();
}

function markdownText(text: string): string {
  return inlineText(text)
    .replace(/[&<>\[\]*_`~\\|:@%{}]/g, (char) => `&#${char.charCodeAt(0)};`)
    .replace(/\bwww\./gi, (prefix) => `${prefix.slice(0, -1)}&#46;`);
}

function mermaidLabel(text: string): string {
  return inlineText(text).replace(
    /[!-\/:-@\[-`{-~]/g,
    (char) => `#${char.charCodeAt(0)};`,
  );
}

function evidence({ item, kind, text }: SketchSource): string {
  return `${kind === "choice" ? "Picker answer" : "User message"} (item ${item}) — ${markdownText(text)}`;
}

export function renderSketchDiagram(graph: SketchGraph): string {
  const lines = ["# Sketch decision graph", "", `Revision ${graph.revision}`];
  if (graph.summary)
    lines.push("", `**Latest update** — ${markdownText(graph.summary)}`);
  if (graph.reviewed)
    lines.push("", `**Reviewed input** — ${evidence(graph.reviewed)}`);
  if (graph.nodes.length) {
    const ids = new Map(
      graph.nodes.map((node, index) => [node.id, `n${index + 1}`]),
    );
    lines.push("", "```mermaid", "flowchart TD");
    for (const node of graph.nodes)
      lines.push(`  ${ids.get(node.id)}["${mermaidLabel(node.title)}"]`);
    for (const link of graph.links)
      lines.push(
        `  ${ids.get(link.from)} -->|${mermaidLabel(link.kind.replaceAll("_", " "))}| ${ids.get(link.to)}`,
      );
    lines.push("```");
  }
  lines.push("", "## Nodes and evidence", "");
  if (!graph.nodes.length) lines.push("No nodes recorded.");
  for (const node of graph.nodes) {
    const metadata = [node.id, node.kind, node.status.replaceAll("_", " ")];
    if (node.priority !== undefined) metadata.push(`priority ${node.priority}`);
    lines.push(
      `- **${markdownText(node.title)}** (${metadata.map(markdownText).join(", ")})`,
    );
    if (node.detail) lines.push(`  - Detail — ${markdownText(node.detail)}`);
    for (const source of node.sources) lines.push(`  - ${evidence(source)}`);
  }
  lines.push("", "## Relationships", "");
  if (!graph.links.length) lines.push("No relationships recorded.");
  for (const link of graph.links)
    lines.push(
      `- **${markdownText(link.from)}** → **${markdownText(link.to)}** (${markdownText(link.kind.replaceAll("_", " "))}) — ${markdownText(link.reason)}`,
    );
  return `${lines.join("\n")}\n`;
}
