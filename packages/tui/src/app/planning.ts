import { existsSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { AgentTool } from "@axiom/core";
import {
  createSketchGraphTools,
  renderSketchDiagram,
  sessionArtifactDirectories,
  sketchReviewNeeded,
  type SessionStore,
  type SketchGraph,
  type VerificationGate,
} from "@axiom/harness";
import {
  createEditTool,
  createRequestUserInputTool,
  createWriteTool,
  fileRevHash,
  readScopedFile,
  resolveFileWriteTargets,
  resolveSafePath,
  type EditArgs,
  type WriteArgs,
} from "@axiom/harness/tools";
import { toolDefaults } from "@axiom/settings";

const reviewFeedback =
  "Call update_sketch to reconcile the oldest pending user answer before asking another question or saving or delivering the draft. Use read_sketch to find pendingSource.item and pass it as source_item if multiple answers await review.";
const sketchDiagramName = "decision-graph.md";

function sessionDocumentTool<T extends WriteArgs | EditArgs>(
  tool: AgentTool<T>,
  action: string,
  docsDirectory: string,
  hasPendingReview?: () => boolean,
): AgentTool<T> {
  const resolveDocumentPath = (target: string) =>
    target.trim() ? path.resolve(docsDirectory, target) : target;
  return {
    ...tool,
    description: `${action} a UTF-8 document. Relative paths use the session's saved documents directory. An absolute path in session scratch can be used for temporary drafts.`,
    execute(args, ctx) {
      const request =
        "files" in args
          ? {
              ...args,
              files: args.files.map((file) => ({
                ...file,
                path: resolveDocumentPath(file.path),
              })),
            }
          : typeof args.path === "string"
            ? { ...args, path: resolveDocumentPath(args.path) }
            : args;
      // With two roots, every result shows the absolute path, which is also
      // the path a reply links to. Relative paths resolve above.
      const scope = {
        ...ctx,
        connectedDirs: [ctx.tempDir, docsDirectory],
        additionalFileRoots: [],
        trackFileChanges: false,
      };
      const targets = resolveFileWriteTargets(scope, { ...request });
      if (hasPendingReview?.())
        return { content: reviewFeedback, isError: true };
      if (
        [...targets.keys()].some((target) =>
          target.startsWith(`${docsDirectory}${path.sep}`),
        )
      ) {
        try {
          mkdirSync(docsDirectory, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        if (!lstatSync(docsDirectory).isDirectory())
          throw new Error(
            "The session documents location must be a directory.",
          );
      }
      return tool.execute(request, { ...scope, fileWriteTargets: targets });
    },
  };
}

export async function saveSketchDiagram(
  session: SessionStore,
  graph: SketchGraph,
): Promise<void> {
  const directory = sessionArtifactDirectories(session.filePath).docs;
  // A rewind may leave an earlier export even when no graph revisions remain.
  if (
    graph.revision === 0 &&
    !existsSync(path.join(directory, sketchDiagramName))
  )
    return;
  const tool = sessionDocumentTool(createWriteTool(), "Save", directory);
  const scope = {
    connectedDirs: [session.header.tempDir],
    tempDir: session.header.tempDir,
    additionalFileRoots: [directory],
  };
  const diagramPath = path.join(directory, sketchDiagramName);
  let fileStateView: import("@axiom/core").FileStateView | undefined;
  if (existsSync(diagramPath)) {
    const target = resolveSafePath(scope, diagramPath);
    const existing = await readScopedFile(
      scope,
      target,
      toolDefaults.read.maxFileBytes,
    ).catch(() => null);
    if (existing?.kind === "file") {
      const hash = fileRevHash(existing.buffer);
      fileStateView = {
        get(canonicalPath: string) {
          return canonicalPath === target.canonicalPath
            ? { hash, source: "read", canOverwrite: true }
            : undefined;
        },
      };
    }
  }
  const result = await tool.execute(
    { path: sketchDiagramName, content: renderSketchDiagram(graph) },
    {
      connectedDirs: [],
      tempDir: session.header.tempDir,
      turn: 0,
      fileStateView,
    },
  );
  if (result.isError) throw new Error(String(result.content));
}

export function createPlanningConfiguration(
  session: SessionStore,
  canAskUser: boolean,
) {
  const docsDirectory = sessionArtifactDirectories(session.filePath).docs;
  const ask = createRequestUserInputTool();
  const hasPendingReview = () => sketchReviewNeeded(session);
  const reviewGate: VerificationGate = () =>
    hasPendingReview() ? { ok: false, feedback: reviewFeedback } : { ok: true };
  const reviewedQuestion: typeof ask = {
    ...ask,
    execute(args, ctx) {
      if (hasPendingReview()) return { content: reviewFeedback, isError: true };
      if (args.questions.length !== 1)
        return {
          content: "Ask exactly one question at a time in Sketch mode.",
          isError: true,
        };
      return ask.execute(args, ctx);
    },
  };
  return {
    toolNames: new Set(["read", "list_dir", "grep", "view_image"]),
    hasPendingReview,
    verificationGate: reviewGate,
    readRoots: [docsDirectory],
    tools: [
      ...createSketchGraphTools(session),
      ...(canAskUser ? [reviewedQuestion] : []),
      sessionDocumentTool(
        createWriteTool(),
        "Create or replace",
        docsDirectory,
        hasPendingReview,
      ),
      sessionDocumentTool(
        createEditTool(),
        "Edit",
        docsDirectory,
        hasPendingReview,
      ),
    ],
    instructions: `The current run is in Sketch mode for guided planning. Your deliverable is an implementation-ready plan. Inspect connected files when they can answer a question. Do not implement the work, run commands, start tasks, or change connected project files.

Use the user's language and build on decisions already made in the conversation. Briefly restate the scenario, then establish what a successful outcome would look like in the user's ideal state before proposing implementation choices. When several outcomes matter, ask the user which comes first and establish the rest of the priority order as far as it affects decisions. Let the user express ties, rank the outcomes in their own words, or revise the order. Carry forward any priority order the user has already given.

Work through one consequential, unresolved decision at a time. Ask which option the user would choose or lean toward. Offer two to four realistic options when there is a meaningful choice. Explain what each gains, what it costs, and how it serves the user's ranked outcomes. When priorities conflict, ask which outcome to protect and what the user is willing to give up or defer. Treat a tentative preference as tentative. If a constraint would change the ranking or reverse a decision, explain the conflict and ask the user how to resolve it.

After every user reply, including answers from the picker, reconcile the current sources and earlier decisions before asking the next question. Read the graph with read_sketch when you need its stable IDs or evidence. Use update_sketch to record what the reply added, changed, or left unresolved. When several answers are pending, use read_sketch and process them in order, passing pendingSource.item as source_item for each update. Read the updated graph before reviewing the next answer. While any answer awaits review, focus on graph and evidence tools. Then continue the conversation or save the draft. Reuse node IDs, add links to any relevant earlier nodes, and explain what supports, conflicts with, affects, or depends on each other. Flag previously confirmed decisions as needs_review when an answer puts them in doubt. Include user-facing reasons grounded in the conversation or inspected sources. Mark superseded choices instead of erasing them. If the reply leaves the graph unchanged, use an empty update with a short summary. The terminal saves the graph separately as decision-graph.md alongside other session documents.

For a concrete single choice, use request_user_input when available with one question and distinct options. Ask in conversation for open answers, a full ranking, or when the picker is unavailable. If the user dismisses the picker, leave the choice open and return to conversation. Wait for the user's answer before moving on. Briefly reflect each accepted decision and use it to choose the next question. Skip questions the context already answers and choices with no material effect. If the user delegates a decision, explain the recommendation and record which decision they delegated.

Before finalizing, present a draft for review with the ranked ideal outcomes, confirmed choices, accepted trade-offs, and remaining open decisions. Ask the user to confirm it or say what should change. Once confirmed, give them a self-contained plan that carries those priorities and decisions into the scope, constraints, ordered implementation steps and dependencies, and observable acceptance criteria. Identify assumptions and open questions and say which steps they affect. Match the detail to the task.

Create or update a document when the user asks for a file or when an artifact would help them review, reuse, or hand off the plan. Choose a useful text format for the task, such as Markdown, HTML, JSON, or plain text, and follow the user's format preference. Save documents in ${JSON.stringify(docsDirectory)} by default so they remain available when the session reopens. Use an absolute path in the session temporary directory when the user explicitly wants a temporary draft. Use absolute paths to read or list session documents. Reserve ${sketchDiagramName} for the generated decision graph.`,
  };
}
