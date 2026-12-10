import { appendFileSync, mkdirSync, readFileSync, truncateSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isPermissionMode, type ToolResult } from "@axiom/core";
import { sha256 } from "../tools/files/fs_utils.ts";
import { resolveExecCommandAccess } from "../tools/command/exec_command.ts";
import {
  isWithin,
  loadWorkspaceBaseline,
  scanWorkspace,
} from "./workspace_snapshot.ts";
import { takeFileChanges, type FileChange } from "./file_change.ts";
import {
  creationInsertion,
  updateCreatedSpans,
  type CreatedFileGroups,
} from "./created_file.ts";
import type {
  ChangeAssignment,
  ChangeForOrganization,
  ChangeOrganizationInput,
} from "./organize_changes.ts";
import {
  applyTextChanges,
  countChangedLines,
  diffText,
  type TextChange,
} from "./text_diff.ts";
import {
  beforeText,
  countUngrouped,
  editExcerpt,
  editId,
  editKey,
  errorCode,
  fileText,
  groupOrder,
  InvalidProjection,
  knownFile,
  normalizeGoal,
  organizationLimits,
  replayGroups,
  saveMetadataFile,
  segmentLines,
  type FileDiff,
  type LogicalChangeGroup,
  type LogicalFile,
  type RootState,
  type SessionChangeReport,
  type SessionDiff,
  type WorkspaceChangeReport,
  type WorkspaceDiff,
  type WorkspaceWriteScope,
  type WriteRecord,
  type WriteSegment,
} from "./workspace_changes_helpers.ts";

export {
  createWorkspaceWriteScope,
  type LogicalChangeGroup,
  type LogicalFile,
  type SessionChangedFile,
  type SessionChangeReport,
  type SessionDiff,
  type WorkspaceChangeReport,
  type WorkspaceDiff,
  type WorkspaceWriteScope,
} from "./workspace_changes_helpers.ts";

export class WorkspaceChanges {
  private readonly storage: string;
  private readonly journal: string;
  private readonly roots = new Map<string, RootState>();
  private readonly writes = new Map<string, WriteSegment[]>();
  private untrackedCommands = 0;
  private journalTail?: number;
  private queue: Promise<void> = Promise.resolve();
  private error?: string;

  private readonly options: {
    sessionFile: string;
    connectedDirs: () => readonly string[];
  };

  constructor(options: {
    sessionFile: string;
    connectedDirs: () => readonly string[];
  }) {
    this.options = options;
    this.storage = path.join(path.dirname(options.sessionFile), ".changes");
    this.journal = path.join(
      this.storage,
      "sessions",
      `${path.basename(options.sessionFile)}.jsonl`,
    );
    try {
      const source = readFileSync(this.journal, "utf8");
      const lines = source.split("\n");
      if (lines.pop()) {
        this.journalTail = Buffer.byteLength(
          source.slice(0, source.lastIndexOf("\n") + 1),
        );
        this.noteError(
          new Error("An incomplete session write record was skipped."),
        );
      }
      for (const line of lines)
        if (line) {
          try {
            this.indexRecord(JSON.parse(line) as WriteRecord);
          } catch (error) {
            this.noteError(error);
          }
        }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") this.noteError(error);
    }
  }

  get warning(): string | undefined {
    return this.error;
  }

  private noteError(error: unknown): void {
    this.error ??= error instanceof Error ? error.message : String(error);
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(operation);
    this.queue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  private async prepareRoots(create = true): Promise<void> {
    const configured = this.options.connectedDirs();
    for (const root of this.roots.keys())
      if (!configured.includes(root)) this.roots.delete(root);
    for (const root of configured) {
      // Earlier connections keep ownership when a later connection encloses them.
      if (this.stateForFile(root)) continue;
      try {
        const baseline = await loadWorkspaceBaseline(
          root,
          this.storage,
          [this.excludedDirectory(root)],
          create,
        );
        if (baseline)
          this.roots.set(root, {
            root,
            baseline,
            latest: baseline,
            diffs: new Map(),
          });
      } catch (error) {
        this.noteError(error);
      }
    }
  }

  private stateForFile(file: string): RootState | undefined {
    for (const state of this.roots.values())
      if (isWithin(state.root, file)) return state;
    return undefined;
  }

  private excludedDirectory(root: string): string {
    const directory = path.dirname(this.options.sessionFile);
    return directory !== root && isWithin(root, directory)
      ? directory
      : this.storage;
  }

  private excludedDirectories(root: string): string[] {
    const excluded = [this.excludedDirectory(root)];
    for (const earlier of this.roots.keys()) {
      if (earlier === root) break;
      if (isWithin(root, earlier)) excluded.push(earlier);
    }
    return excluded;
  }

  prepare(): Promise<void> {
    return this.serialize(() => this.prepareRoots());
  }

  private indexRecord(record: WriteRecord): void {
    if (record.untrackedCommand) this.untrackedCommands++;
    for (const change of record.changes) {
      const segments = this.writes.get(change.path) ?? [];
      const previous = segments.at(-1);
      if (
        previous &&
        change.before &&
        previous.last.after.revision === change.before.revision
      ) {
        previous.last = change;
        previous.count++;
      } else {
        segments.push({ first: change, last: change, count: 1 });
        this.writes.set(change.path, segments);
      }
    }
  }

  async record(
    tool: string,
    args: Record<string, unknown>,
    result: ToolResult,
    defaultGoal?: string,
    onWrite?: (change: FileChange) => void,
  ): Promise<boolean> {
    const isWrite = tool === "edit" || tool === "write";
    const files = isWrite ? takeFileChanges(result) : [];
    const changes = files.filter(
      (change) =>
        this.options
          .connectedDirs()
          .some((root) => isWithin(root, change.path)) &&
        !isWithin(this.storage, change.path),
    );
    if (onWrite) for (const change of changes) onWrite(change);
    const permission = result.meta?.commandPermission;
    const access =
      tool === "exec_command"
        ? resolveExecCommandAccess(
            args,
            isPermissionMode(permission) ? permission : undefined,
          )
        : undefined;
    const untrackedCommand =
      result.meta &&
      (Object.hasOwn(result.meta, "exitCode") ||
        result.meta.commandJobStarted === true) &&
      access &&
      "readOnly" in access &&
      !access.readOnly;
    if (!changes.length && !untrackedCommand) return false;
    const record: WriteRecord = {
      changes,
      ...(untrackedCommand ? { untrackedCommand: true } : {}),
    };
    const goal = normalizeGoal(
      typeof args.logical_change === "string"
        ? args.logical_change
        : (defaultGoal ?? ""),
    );
    await this.serialize(async () => {
      try {
        mkdirSync(path.dirname(this.journal), { recursive: true, mode: 0o700 });
        if (this.journalTail !== undefined) {
          truncateSync(this.journal, this.journalTail);
          this.journalTail = undefined;
        }
        appendFileSync(this.journal, `${JSON.stringify(record)}\n`, {
          mode: 0o600,
          flush: true,
        });
        this.indexRecord(record);
        for (const change of changes) {
          const state = this.stateForFile(change.path);
          if (state) await this.updateGoals(state, change, goal);
        }
      } catch (error) {
        this.noteError(error);
      }
    });
    return true;
  }

  private goalPath(root: string, file: string, key: string): string {
    return path.join(
      this.storage,
      sha256(root),
      "goals",
      sha256(file),
      `${key}.json`,
    );
  }

  private async loadGoal(file: string): Promise<string | undefined> {
    try {
      const value: unknown = JSON.parse(await readFile(file, "utf8"));
      return typeof value === "string" ? value : undefined;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    }
  }

  private async updateGoals(
    state: RootState,
    change: FileChange,
    goal?: string,
  ): Promise<void> {
    const relative = path.relative(state.root, change.path);
    const baseFile = knownFile(state.baseline, relative);
    if (state.baseline.incomplete && !baseFile) return;
    const base = fileText(baseFile);
    const before = beforeText(change.before);
    const after = change.after.text;
    if (base === undefined || before === undefined || after === undefined)
      return;
    if (!baseFile) {
      await this.updateCreatedGoals(
        state.root,
        relative,
        change,
        before,
        after,
        goal,
      );
      return;
    }
    const oldKeys = new Set(
      diffText(base, before).map((edit) => editKey(edit)),
    );
    const actual = goal ? diffText(before, after) : [];
    for (const edit of diffText(base, after)) {
      const key = editKey(edit);
      if (oldKeys.has(key)) {
        oldKeys.delete(key);
        continue;
      }
      const file = this.goalPath(state.root, relative, key);
      if (
        goal &&
        (before === base ||
          actual.some(
            (part) =>
              part.afterStart <= edit.afterStart &&
              part.afterEnd >= edit.afterEnd &&
              (edit.after.length > 0 || part.after.length === 0),
          ))
      ) {
        await this.saveGoal(file, goal);
      } else {
        await rm(file, { force: true });
      }
    }
    for (const key of oldKeys)
      await rm(this.goalPath(state.root, relative, key), { force: true });
  }

  private createdPath(
    root: string,
    relative: string,
    revision: string,
  ): string {
    return path.join(
      this.storage,
      sha256(root),
      "creations",
      sha256(relative),
      `${revision}.json`,
    );
  }

  private async loadCreatedGroups(
    root: string,
    relative: string,
    revision: string,
    length: number,
  ): Promise<CreatedFileGroups | undefined> {
    try {
      const stored = JSON.parse(
        await readFile(this.createdPath(root, relative, revision), "utf8"),
      ) as CreatedFileGroups;
      if (
        stored.revision !== revision ||
        !Array.isArray(stored.spans) ||
        !stored.spans.length
      )
        return undefined;
      let position = 0;
      for (const span of stored.spans) {
        if (
          span.start !== position ||
          !Number.isSafeInteger(span.end) ||
          span.end < span.start ||
          span.end > length ||
          !/^[0-9a-f]{64}$/.test(span.key)
        )
          return undefined;
        position = span.end;
      }
      return position === length ? stored : undefined;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    }
  }

  private async updateCreatedGoals(
    root: string,
    relative: string,
    change: FileChange,
    before: string,
    after: string,
    goal?: string,
  ): Promise<void> {
    const keyFor = (edit: TextChange) => editKey(edit, "created");
    const prior =
      change.before &&
      (await this.loadCreatedGroups(
        root,
        relative,
        change.before.revision,
        before.length,
      ));
    const previous = prior?.spans ?? [
      { start: 0, end: before.length, key: keyFor(creationInsertion(before)) },
    ];
    const { spans, links } = updateCreatedSpans(
      before,
      after,
      previous,
      keyFor,
    );
    const titles = new Map(
      await Promise.all(
        [
          ...new Set(
            links.flatMap(({ from }) => (from === undefined ? [] : [from])),
          ),
        ].map(
          async (key) =>
            [
              key,
              await this.loadGoal(this.goalPath(root, relative, key)),
            ] as const,
        ),
      ),
    );
    for (const { to, from } of links) {
      if (from === to) continue;
      const title = from === undefined ? goal : titles.get(from);
      const file = this.goalPath(root, relative, to);
      if (title) await this.saveGoal(file, title);
      else await rm(file, { force: true });
    }
    const revision = change.after.revision;
    await saveMetadataFile(this.createdPath(root, relative, revision), {
      revision,
      spans,
    });
  }

  // Publish goals independently so simultaneous writes to different spans never
  // replace each other's assignments for the file.
  private saveGoal(
    file: string,
    goal: string,
    replace = true,
  ): Promise<boolean> {
    return saveMetadataFile(file, goal, replace);
  }

  sessionReport(): SessionChangeReport {
    const report: SessionChangeReport = {
      added: 0,
      removed: 0,
      files: [],
      untrackedCommands: this.untrackedCommands,
    };
    for (const [file, segments] of [...this.writes].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const first = segments[0]!;
      const last = segments.at(-1)!;
      const interleaved = segments.length > 1;
      const reverted =
        !interleaved &&
        first.first.before?.revision === last.last.after.revision;
      const lines = interleaved ? undefined : segmentLines(first);
      report.files.push({
        path: file,
        writes: segments.reduce((total, segment) => total + segment.count, 0),
        added: lines?.added ?? 0,
        removed: lines?.removed ?? 0,
        segments: interleaved
          ? segments.map((segment) => ({
              writes: segment.count,
              lines: segmentLines(segment),
            }))
          : [],
        status: interleaved
          ? "interleaved"
          : reverted
            ? "reverted"
            : lines
              ? "net"
              : "unavailable",
      });
      report.added += lines?.added ?? 0;
      report.removed += lines?.removed ?? 0;
    }
    return report;
  }

  refresh(full = false): Promise<WorkspaceChangeReport> {
    return this.serialize(() => this.refreshProjection(full));
  }

  private async refreshProjection(
    full: boolean,
  ): Promise<WorkspaceChangeReport> {
    await this.prepareRoots();
    try {
      return await this.project(full);
    } catch (error) {
      if (!full && error instanceof InvalidProjection)
        return this.project(true);
      throw error;
    }
  }

  readSessionDiff(): Promise<SessionDiff> {
    return this.serialize(async () => ({
      files: [...this.writes]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, segments]) => ({
          path,
          segments: segments.map(({ first, last }) => ({
            before: first.before,
            after: last.after,
          })),
        })),
      untrackedCommands: this.untrackedCommands,
      warning: this.warning,
    }));
  }

  readDiff(): Promise<WorkspaceDiff> {
    return this.serialize(async () => {
      const report = await this.refreshProjection(false);
      const available = new Set<string>();
      const groups = report.groups.map(({ title, files }) => ({
        title,
        files: files.map(({ path: file, kind, edits }) => {
          // Only text changes with a known baseline enter the logical groups.
          const { root, baseline } = this.stateForFile(file)!;
          const before = fileText(
            knownFile(baseline, path.relative(root, file)),
          )!;
          available.add(file);
          return {
            path: file,
            kind,
            before,
            after: () => applyTextChanges(before, edits),
          };
        }),
      }));
      return {
        files: report.files,
        groups,
        unavailable: report.files - available.size,
        incomplete: report.incomplete,
        warning: this.warning,
      };
    });
  }

  private goalTargets(): Map<string, string[]> {
    const targets = new Map<string, string[]>();
    for (const { root, diffs } of this.roots.values()) {
      for (const [relative, diff] of diffs) {
        for (const edit of diff.edits) {
          const key = editKey(edit, diff.kind);
          const id = editId(path.join(root, relative), key);
          const paths = targets.get(id) ?? [];
          paths.push(this.goalPath(root, relative, key));
          targets.set(id, paths);
        }
      }
    }
    return targets;
  }

  assignGoal(id: string, title: string): Promise<WorkspaceChangeReport> {
    return this.serialize(async () => {
      const goal = normalizeGoal(title);
      if (!goal) throw new Error("Enter a logical change title.");
      await this.prepareRoots();
      await this.project(false);
      const matches = this.goalTargets().get(id);
      if (matches?.length !== 1)
        throw new Error(
          "The change ID is no longer unique or current. Refresh the workspace report for current IDs.",
        );
      await this.saveGoal(matches[0]!, goal);
      return this.project(false);
    });
  }

  async organize(
    suggest: (input: ChangeOrganizationInput) => Promise<ChangeAssignment[]>,
    signal?: AbortSignal,
    writes?: WorkspaceWriteScope,
  ): Promise<{
    workspace: WorkspaceChangeReport;
    grouped: number;
    remaining: number;
    skipped: number;
  }> {
    const { workspace, input, revisions } = await this.serialize(async () => {
      signal?.throwIfAborted();
      await this.prepareRoots(writes === undefined);
      const workspace = await this.project(false);
      const { input, revisions } = this.organizationInput(workspace, writes);
      return { workspace, input, revisions };
    });
    signal?.throwIfAborted();
    if (!input.edits.length)
      return {
        workspace,
        grouped: 0,
        remaining: countUngrouped(workspace),
        skipped: 0,
      };
    const assignments = await suggest(input);
    signal?.throwIfAborted();
    return this.serialize(async () => {
      signal?.throwIfAborted();
      await this.prepareRoots(writes === undefined);
      const latest = await this.project(false);
      const latestRevisions = this.organizationInput(latest, writes).revisions;
      const targets = this.goalTargets();
      const offered = new Set(input.edits.map(({ id }) => id));
      let grouped = 0;
      for (const { id, title } of assignments) {
        signal?.throwIfAborted();
        const files = targets.get(id);
        const revision = revisions.get(id);
        const goal = normalizeGoal(title);
        if (
          offered.has(id) &&
          files?.length === 1 &&
          revision &&
          revision === latestRevisions.get(id) &&
          goal &&
          (await this.saveGoal(files[0]!, goal, false))
        )
          grouped++;
      }
      const result = grouped ? await this.project(false) : latest;
      return {
        workspace: result,
        grouped,
        remaining: countUngrouped(result),
        skipped: assignments.length - grouped,
      };
    });
  }

  private organizationInput(
    report: WorkspaceChangeReport,
    writes?: WorkspaceWriteScope,
  ): {
    input: ChangeOrganizationInput;
    revisions: Map<string, string>;
  } {
    const input: ChangeOrganizationInput = { edits: [], groups: [] };
    const revisions = new Map<string, string>();
    let size = 0;
    // Automatic requests use only the current run's byte-verified changes. In
    // particular they never include workspace context or examples from other edits.
    const verified = new Map<string, TextChange[]>();
    for (const [file, write] of writes ?? []) {
      const before = beforeText(write.before);
      if (before !== undefined && write.after.text !== undefined)
        verified.set(file, diffText(before, write.after.text));
    }
    for (const group of writes === undefined ? report.groups : []) {
      if (group.title === undefined) continue;
      if (input.groups.length === organizationLimits.maxExistingGroups) break;
      const examples: ChangeForOrganization[] = [];
      for (const file of group.files.slice(
        0,
        organizationLimits.maxExamplesPerGroup,
      )) {
        const edit = file.edits[0];
        if (edit) examples.push(this.organizationEdit(file, edit).excerpt);
      }
      const existing = { title: group.title, examples };
      size += JSON.stringify(existing).length;
      if (size > organizationLimits.maxInputChars / 3) break;
      input.groups.push(existing);
    }
    for (const file of report.groups.find((group) => group.title === undefined)
      ?.files ?? []) {
      for (const edit of file.edits) {
        const { excerpt, revision } = this.organizationEdit(
          file,
          edit,
          writes === undefined,
        );
        if (
          revision === undefined ||
          (writes &&
            (revision !== writes.get(file.path)?.after.revision ||
              !verified
                .get(file.path)
                ?.some(
                  (part) =>
                    part.afterStart === edit.afterStart &&
                    part.afterEnd === edit.afterEnd &&
                    part.before === edit.before &&
                    part.after === edit.after,
                )))
        )
          continue;
        revisions.set(edit.id, revision);
        const editSize = JSON.stringify(excerpt).length;
        if (
          input.edits.length === organizationLimits.maxEdits ||
          size + editSize > organizationLimits.maxInputChars
        )
          continue;
        input.edits.push(excerpt);
        size += editSize;
      }
    }
    return { input, revisions };
  }

  private organizationEdit(
    file: LogicalFile,
    edit: LogicalFile["edits"][number],
    includeContext = true,
  ): { excerpt: ChangeForOrganization; revision?: string } {
    const state = this.stateForFile(file.path);
    const relative = state
      ? path.relative(state.root, file.path)
      : path.basename(file.path);
    const base = state && knownFile(state.baseline, relative)?.text;
    const current = state && knownFile(state.latest, relative)?.text;
    const revision =
      state && (knownFile(state.latest, relative)?.revision ?? "deleted");
    const context = current !== undefined ? current : (base ?? "");
    const offset = current !== undefined ? edit.afterStart : edit.start;
    const contextStart = Math.max(
      0,
      offset - organizationLimits.contextBeforeChars,
    );
    return {
      revision,
      excerpt: {
        id: edit.id,
        kind: file.kind,
        path:
          this.roots.size > 1 && state
            ? path.join(path.basename(state.root), relative)
            : relative,
        before: editExcerpt(edit.before, organizationLimits.editExcerptChars),
        after: editExcerpt(edit.after, organizationLimits.editExcerptChars),
        context: includeContext
          ? context.slice(
              contextStart,
              offset + organizationLimits.contextAfterChars,
            )
          : "",
      },
    };
  }

  async finishTurn(): Promise<void> {
    try {
      await this.refresh();
    } catch (error) {
      this.noteError(error);
    }
  }

  private async project(full: boolean): Promise<WorkspaceChangeReport> {
    const report: WorkspaceChangeReport = {
      files: 0,
      added: 0,
      removed: 0,
      groups: [],
      baselines: [],
      unavailable: 0,
      incomplete: false,
    };
    const groups = new Map<string | undefined, LogicalChangeGroup>();
    for (const state of this.roots.values()) {
      const { root, baseline } = state;
      const latest = await scanWorkspace(
        root,
        this.excludedDirectories(root),
        full ? undefined : state.latest,
      );
      const diffs = new Map<string, FileDiff>();
      report.baselines.push({ path: root, at: baseline.at });
      report.incomplete ||= baseline.incomplete || latest.incomplete;
      const names = Array.from(
        new Set([...Object.keys(baseline.files), ...Object.keys(latest.files)]),
      ).sort();
      for (const relative of names) {
        if (this.stateForFile(path.join(root, relative)) !== state) continue;
        const previous = knownFile(baseline, relative);
        const current = knownFile(latest, relative);
        if (previous?.revision === current?.revision) continue;
        if (
          (!previous && baseline.incomplete) ||
          (!current && latest.incomplete)
        )
          continue;
        const base = fileText(previous);
        const after = fileText(current);
        report.files++;
        if (base === undefined || after === undefined) {
          report.unavailable++;
          continue;
        }
        const saved = full ? undefined : state.diffs.get(relative);
        const revision = current?.revision ?? null;
        const kind =
          previous === undefined
            ? "created"
            : current === undefined
              ? "deleted"
              : "modified";
        const stored =
          kind === "created" && revision
            ? await this.loadCreatedGroups(
                root,
                relative,
                revision,
                after.length,
              )
            : undefined;
        const edits = stored?.spans.map(({ start, end }) =>
          creationInsertion(after, start, end),
        );
        const diff: FileDiff = {
          revision,
          kind,
          edits:
            edits ??
            (saved?.revision === revision
              ? saved.edits
              : base === after
                ? [creationInsertion("")]
                : diffText(base, after)),
          lines:
            saved?.revision === revision
              ? saved.lines
              : countChangedLines(base, after),
        };
        if (applyTextChanges(base, diff.edits) !== after)
          throw new InvalidProjection(
            `Workspace changes could not be replayed for '${relative}'.`,
          );
        diffs.set(relative, diff);
        report.added += diff.lines?.added ?? 0;
        report.removed += diff.lines?.removed ?? 0;
        if (!diff.lines) report.unavailable++;
        const byTitle = new Map<string | undefined, TextChange[]>();
        const ids = new Map<TextChange, string>();
        for (const edit of diff.edits) {
          const key = editKey(edit, diff.kind);
          ids.set(edit, editId(path.join(root, relative), key));
          const title = await this.loadGoal(this.goalPath(root, relative, key));
          const edits = byTitle.get(title) ?? [];
          if (!byTitle.has(title)) byTitle.set(title, edits);
          edits.push(edit);
        }
        if (
          byTitle.size > 1 &&
          replayGroups(base, new Map(byTitle)) !== after
        ) {
          throw new InvalidProjection(
            `Logical groups could not be replayed for '${relative}'.`,
          );
        }
        for (const [title, edits] of byTitle) {
          let group = groups.get(title);
          if (!group) {
            group = { title, files: [] };
            groups.set(title, group);
          }
          group.files.push({
            path: path.join(root, relative),
            edits: edits.map((edit) => ({ ...edit, id: ids.get(edit)! })),
            kind,
          });
        }
      }
      state.latest = latest;
      state.diffs = diffs;
    }
    report.groups = [...groups.values()].sort((a, b) =>
      groupOrder(a.title, b.title),
    );
    return report;
  }
}
