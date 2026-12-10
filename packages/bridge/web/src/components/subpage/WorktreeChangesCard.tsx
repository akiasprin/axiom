import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BridgeWorktreeChangedFile } from "../../types.ts";
import { isMobileViewport, worktreeFileStats } from "../../lib/format.ts";
import { onPrismLanguageLoaded } from "../../lib/prism.ts";
import {
  fileLanguage,
  type SourceToken,
  tokenizeCodeLines,
} from "../../lib/tool_preview.ts";
import { useUiStore } from "../../store/uiStore.ts";
import { useWorktreeStore } from "../../store/worktreeStore.ts";
import styles from "./WorktreeChangesCard.module.css";

const FILE_KIND_MARKS = {
  created: "A",
  modified: "M",
  deleted: "D",
} as const;

interface ParsedPatchRow {
  type: "head" | "line";
  kind?: "add" | "del" | "ctx";
  prefix?: string;
  text: string;
  oldLine?: number;
  newLine?: number;
  tokens?: SourceToken[];
}

interface SplitDiffCell {
  kind: "add" | "del" | "ctx" | "empty";
  lineNo?: number;
  prefix?: string;
  text: string;
  tokens?: SourceToken[];
}

type SplitDiffEntry =
  | { type: "head"; text: string }
  | { type: "pair"; left: SplitDiffCell; right: SplitDiffCell };

interface IndexedFile {
  file: BridgeWorktreeChangedFile;
  index: number;
}

interface TreeFolderNode {
  kind: "folder";
  name: string;
  path: string;
  fileCount: number;
  children: TreeNode[];
}

interface TreeFileNode {
  kind: "file";
  name: string;
  entry: IndexedFile;
}

type TreeNode = TreeFolderNode | TreeFileNode;

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parsePatchRows(
  patch: string,
  lineLimit: number,
  filePath?: string,
): { rows: ParsedPatchRow[]; hasMore: boolean } {
  const lines = patch.replace(/\n$/, "").split("\n");
  const end = Math.min(lineLimit, lines.length);
  const rows: ParsedPatchRow[] = [];
  let inHunk = false;
  let oldLine = 1;
  let newLine = 1;

  for (let cursor = 0; cursor < end; cursor++) {
    const line = lines[cursor]!;
    if (line.startsWith("diff --git ")) inHunk = false;
    if (line.startsWith("@@")) {
      inHunk = true;
      const match = HUNK_RE.exec(line);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
      }
      rows.push({ type: "head", text: line });
    } else if (!inHunk) {
      // The sticky file header already names the file. Keep mode-only and binary changes.
      if (!/^(diff --git |index |--- |\+\+\+ )/.test(line)) {
        rows.push({ type: "head", text: line });
      }
    } else {
      const kind = line[0] === "+" ? "add" : line[0] === "-" ? "del" : "ctx";
      const row: ParsedPatchRow = {
        type: "line",
        kind,
        prefix: line.slice(0, 1),
        text: line.slice(1),
      };
      if (kind === "del") {
        row.oldLine = oldLine++;
      } else if (kind === "add") {
        row.newLine = newLine++;
      } else {
        row.oldLine = oldLine++;
        row.newLine = newLine++;
      }
      rows.push(row);
    }
  }

  const language = fileLanguage(filePath);
  if (language) {
    // Highlight old-side (ctx + del) and new-side (ctx + add) per hunk so multiline tokens stay intact.
    let i = 0;
    while (i < rows.length) {
      if (rows[i]!.type === "head") {
        i++;
        continue;
      }
      const start = i;
      while (i < rows.length && rows[i]!.type === "line") i++;
      const hunkRows = rows.slice(start, i);

      const oldIndices: number[] = [];
      const oldTexts: string[] = [];
      const newIndices: number[] = [];
      const newTexts: string[] = [];

      hunkRows.forEach((row, idx) => {
        if (row.kind === "del" || row.kind === "ctx") {
          oldIndices.push(idx);
          oldTexts.push(row.text);
        }
        if (row.kind === "add" || row.kind === "ctx") {
          newIndices.push(idx);
          newTexts.push(row.text);
        }
      });

      const oldTokens = tokenizeCodeLines(oldTexts, language);
      const newTokens = tokenizeCodeLines(newTexts, language);

      oldIndices.forEach((rowIdx, pos) => {
        if (hunkRows[rowIdx]!.kind === "del") {
          hunkRows[rowIdx]!.tokens = oldTokens[pos];
        }
      });
      newIndices.forEach((rowIdx, pos) => {
        hunkRows[rowIdx]!.tokens = newTokens[pos];
      });
    }
  }

  return { rows, hasMore: end < lines.length };
}

function buildSplitRows(rows: readonly ParsedPatchRow[]): SplitDiffEntry[] {
  const out: SplitDiffEntry[] = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i]!;
    if (row.type === "head") {
      out.push({ type: "head", text: row.text });
      i++;
      continue;
    }
    if (row.kind === "ctx") {
      out.push({
        type: "pair",
        left: {
          kind: "ctx",
          lineNo: row.oldLine,
          prefix: " ",
          text: row.text,
          tokens: row.tokens,
        },
        right: {
          kind: "ctx",
          lineNo: row.newLine,
          prefix: " ",
          text: row.text,
          tokens: row.tokens,
        },
      });
      i++;
      continue;
    }
    const dels: ParsedPatchRow[] = [];
    const adds: ParsedPatchRow[] = [];
    while (
      i < rows.length &&
      rows[i]!.type === "line" &&
      rows[i]!.kind !== "ctx"
    ) {
      if (rows[i]!.kind === "del") dels.push(rows[i]!);
      else adds.push(rows[i]!);
      i++;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      const d = dels[k];
      const a = adds[k];
      out.push({
        type: "pair",
        left: d
          ? {
              kind: "del",
              lineNo: d.oldLine,
              prefix: d.prefix,
              text: d.text,
              tokens: d.tokens,
            }
          : { kind: "empty", text: "" },
        right: a
          ? {
              kind: "add",
              lineNo: a.newLine,
              prefix: a.prefix,
              text: a.text,
              tokens: a.tokens,
            }
          : { kind: "empty", text: "" },
      });
    }
  }
  return out;
}

function buildFileTree(entries: readonly IndexedFile[]): TreeNode[] {
  interface MutableDir {
    name: string;
    path: string;
    dirs: Map<string, MutableDir>;
    files: TreeFileNode[];
  }
  const root: MutableDir = { name: "", path: "", dirs: new Map(), files: [] };

  for (const entry of entries) {
    const parts = entry.file.path.split("/").filter(Boolean);
    const fileName = parts.pop() || entry.file.path;
    let cur = root;
    let prefix = "";
    for (const seg of parts) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { name: seg, path: prefix, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    cur.files.push({ kind: "file", name: fileName, entry });
  }

  function finalize(dir: MutableDir): { nodes: TreeNode[]; count: number } {
    const folderNodes: TreeFolderNode[] = [];
    let total = dir.files.length;
    for (const childDir of dir.dirs.values()) {
      // Compress single-subfolder chains (e.g. src/components/subpage).
      let cur = childDir;
      let label = cur.name;
      while (cur.files.length === 0 && cur.dirs.size === 1) {
        const only = Array.from(cur.dirs.values())[0]!;
        label = `${label}/${only.name}`;
        cur = only;
      }
      const sub = finalize(cur);
      total += sub.count;
      folderNodes.push({
        kind: "folder",
        name: label,
        path: cur.path,
        fileCount: sub.count,
        children: sub.nodes,
      });
    }
    folderNodes.sort((a, b) => a.name.localeCompare(b.name));
    const sortedFiles = [...dir.files].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    return { nodes: [...folderNodes, ...sortedFiles], count: total };
  }

  return finalize(root).nodes;
}

function TokenizedText({
  tokens,
  text,
}: {
  tokens?: SourceToken[];
  text: string;
}) {
  if (!tokens || tokens.length === 0) return <>{text}</>;
  return (
    <>
      {tokens.map((tok, idx) =>
        tok.color ? (
          <span key={idx} className={`source-token-${tok.color}`}>
            {tok.text}
          </span>
        ) : (
          tok.text
        ),
      )}
    </>
  );
}

export function WorktreeChangesCard() {
  const view = useWorktreeStore((s) => s.view);
  const fetchWorktreeChanges = useWorktreeStore((s) => s.fetchWorktreeChanges);
  const selectWorktreeFile = useWorktreeStore((s) => s.selectWorktreeFile);
  const showMoreLines = useWorktreeStore((s) => s.showMoreLines);
  const diffMode = useUiStore((s) => s.worktreeDiffMode);
  const setDiffMode = useUiStore((s) => s.setWorktreeDiffMode);
  const fileView = useUiStore((s) => s.worktreeFileView);
  const setFileView = useUiStore((s) => s.setWorktreeFileView);

  const [fileFilter, setFileFilter] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>(
    {},
  );
  const [grammarRev, setGrammarRev] = useState(0);

  useEffect(
    () => onPrismLanguageLoaded(() => setGrammarRev((rev) => rev + 1)),
    [],
  );

  const refreshBtnRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const loadingRef = useRef<HTMLDivElement | null>(null);
  const patchBodyRef = useRef<HTMLDivElement | null>(null);
  const lastPatchHeightRef = useRef(0);
  const prevFilesCommitRef = useRef(0);
  const prevSelectionSeqRef = useRef(0);
  const focusedInListRef = useRef(false);
  const focusedFilePathRef = useRef<string | undefined>(undefined);
  const listScrollTopRef = useRef(0);

  const selection = view?.selection ?? null;
  const selectedFile =
    view && selection ? view.files[selection.index] : undefined;

  // Record last rendered patch body height before loading replaces it.
  useLayoutEffect(() => {
    if (patchBodyRef.current) {
      lastPatchHeightRef.current =
        patchBodyRef.current.getBoundingClientRect().height;
    }
  });

  // Track file list scroll & focus restoration on files commit.
  useLayoutEffect(() => {
    if (!view) return;
    if (view.filesCommitSeq === prevFilesCommitRef.current) return;
    prevFilesCommitRef.current = view.filesCommitSeq;

    const list = listRef.current;
    if (!view.files.length) {
      if (list) list.scrollTop = 0;
      const active = document.activeElement;
      if (active && (!active.isConnected || active === document.body)) {
        refreshBtnRef.current?.focus({ preventScroll: true });
      }
      return;
    }

    if (list) {
      list.scrollTop = listScrollTopRef.current;
      const focusedPath = focusedInListRef.current
        ? focusedFilePathRef.current
        : undefined;
      if (focusedPath !== undefined) {
        const buttons = Array.from(
          list.querySelectorAll<HTMLButtonElement>(".file-row"),
        );
        const matchBtn = buttons.find(
          (b) => b.dataset.filePath === focusedPath,
        );
        const fallbackIdx = selection?.index ?? 0;
        (matchBtn ?? buttons[fallbackIdx])?.focus({
          preventScroll: true,
        });
      }
    }
  }, [view?.filesCommitSeq, view?.files, selection?.index]);

  // Manage diff preview scroll, loading height placeholder, and focus when selection starts.
  useLayoutEffect(() => {
    if (!selection) return;
    if (selection.selectionSeq === prevSelectionSeqRef.current) return;
    prevSelectionSeqRef.current = selection.selectionSeq;

    const preview = previewRef.current;
    if (!preview) return;

    if (selection.samePathReload) {
      if (loadingRef.current) {
        loadingRef.current.style.setProperty(
          "height",
          `${lastPatchHeightRef.current}px`,
        );
      }
    } else {
      preview.scrollTop = 0;
      preview.scrollLeft = 0;
    }

    if (
      preview.contains(document.activeElement) &&
      document.activeElement !== preview
    ) {
      preview.focus({ preventScroll: true });
    }
  }, [selection?.selectionSeq, selection?.samePathReload]);

  const filteredEntries = useMemo<IndexedFile[]>(() => {
    if (!view) return [];
    const q = fileFilter.trim().toLowerCase();
    const out: IndexedFile[] = [];
    view.files.forEach((file, index) => {
      if (!q || file.path.toLowerCase().includes(q)) {
        out.push({ file, index });
      }
    });
    return out;
  }, [view, fileFilter]);

  const fileTree = useMemo(
    () => (fileView === "tree" ? buildFileTree(filteredEntries) : []),
    [fileView, filteredEntries],
  );

  const parsedPatch = useMemo(() => {
    if (!selection?.patch) return null;
    void grammarRev;
    return parsePatchRows(
      selection.patch,
      selection.lineLimit,
      selectedFile?.path,
    );
  }, [selection?.patch, selection?.lineLimit, selectedFile?.path, grammarRev]);

  const effectiveDiffMode =
    diffMode === "split" && !isMobileViewport() ? "split" : "unified";

  const splitRows = useMemo(() => {
    if (effectiveDiffMode !== "split" || !parsedPatch) return null;
    return buildSplitRows(parsedPatch.rows);
  }, [effectiveDiffMode, parsedPatch]);

  const detailsText = useMemo(() => {
    if (!selection || !selectedFile) return "";
    if (selection.loading) return "Loading diff…";
    if (selection.updated)
      return `Updated · ${worktreeFileStats(selectedFile)}`;
    return `${selectedFile.kind} · ${worktreeFileStats(selectedFile)}`;
  }, [selection, selectedFile]);

  const renderFileButton = (entry: IndexedFile, label?: string) => {
    const { file, index } = entry;
    const active = selection?.index === index;
    const stats = worktreeFileStats(file);
    return (
      <button
        key={file.path}
        type="button"
        className={active ? "file-row active" : "file-row"}
        aria-pressed={active}
        title={file.path}
        data-file-path={file.path}
        aria-label={`${file.path}, ${file.kind}, ${stats}`}
        onFocus={() => {
          focusedInListRef.current = true;
          focusedFilePathRef.current = file.path;
        }}
        onClick={() => void selectWorktreeFile(index)}
      >
        <span className={`file-kind ${file.kind}`}>
          {FILE_KIND_MARKS[file.kind]}
        </span>
        <span className="file-path">{label ?? file.path}</span>
        <span className="w-sub">{stats}</span>
      </button>
    );
  };

  const renderTreeNodes = (nodes: readonly TreeNode[]) =>
    nodes.map((node) => {
      if (node.kind === "file") {
        return renderFileButton(node.entry, node.name);
      }
      const collapsed = Boolean(collapsedDirs[node.path]);
      return (
        <div key={node.path} className={styles.treeGroup}>
          <button
            type="button"
            className={styles.folderRow}
            aria-expanded={!collapsed}
            data-folder-path={node.path}
            onClick={() =>
              setCollapsedDirs((prev) => ({
                ...prev,
                [node.path]: !prev[node.path],
              }))
            }
          >
            <span className={styles.folderCaret} aria-hidden="true">
              {collapsed ? "▸" : "▾"}
            </span>
            <span className={styles.folderName}>{node.name}</span>
            <span className={styles.folderCount}>{node.fileCount}</span>
          </button>
          {!collapsed ? (
            <div className={styles.treeChildren}>
              {renderTreeNodes(node.children)}
            </div>
          ) : null}
        </div>
      );
    });

  if (!view) return null;

  return (
    <>
      <div className="change-comparison">{view.description}</div>
      <div className="w-head">
        <span className="w-title">{view.title}</span>
        <button
          ref={refreshBtnRef}
          type="button"
          className="pill-btn"
          id="btn-refresh-changes"
          aria-disabled={view.refreshing ? "true" : undefined}
          onClick={() => {
            if (view.refreshing) return;
            if (listRef.current) {
              listScrollTopRef.current = listRef.current.scrollTop;
            }
            void fetchWorktreeChanges();
          }}
        >
          {view.refreshing ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {view.files.length > 0 ? (
        <>
          <div className={styles.toolbar}>
            <input
              id="worktree-file-filter"
              type="search"
              className={styles.filterInput}
              placeholder="Filter files…"
              aria-label="Filter changed files"
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
            />
            <div
              className={styles.segmented}
              role="group"
              aria-label="File list layout"
            >
              <button
                type="button"
                id="btn-worktree-view-flat"
                className={styles.segBtn}
                aria-pressed={fileView === "flat"}
                onClick={() => setFileView("flat")}
              >
                Flat
              </button>
              <button
                type="button"
                id="btn-worktree-view-tree"
                className={styles.segBtn}
                aria-pressed={fileView === "tree"}
                onClick={() => setFileView("tree")}
              >
                Tree
              </button>
            </div>
            <div
              className={`${styles.segmented} ${styles.diffModeGroup}`}
              role="group"
              aria-label="Diff view mode"
            >
              <button
                type="button"
                id="btn-worktree-diff-unified"
                className={styles.segBtn}
                aria-pressed={diffMode === "unified"}
                onClick={() => setDiffMode("unified")}
              >
                Unified
              </button>
              <button
                type="button"
                id="btn-worktree-diff-split"
                className={styles.segBtn}
                aria-pressed={diffMode === "split"}
                onClick={() => setDiffMode("split")}
              >
                Split
              </button>
            </div>
          </div>

          <div className="diff-split">
            <div
              ref={listRef}
              className="file-list"
              role="group"
              aria-label="Changed files"
              onScroll={(e) => {
                listScrollTopRef.current = e.currentTarget.scrollTop;
              }}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  focusedInListRef.current = false;
                }
              }}
            >
              {filteredEntries.length === 0 ? (
                <div className={styles.emptyFilter}>No matching files</div>
              ) : fileView === "tree" ? (
                renderTreeNodes(fileTree)
              ) : (
                filteredEntries.map((entry) => renderFileButton(entry))
              )}
            </div>

            <div
              ref={previewRef}
              className="diff-box"
              tabIndex={0}
              role="region"
              aria-label="File diff"
            >
              {selection && selectedFile ? (
                <>
                  <div className="diff-file-head">
                    <span
                      className="diff-file-head-path"
                      title={selectedFile.path}
                    >
                      {selectedFile.path}
                    </span>
                    <span className="w-sub" role="status">
                      {detailsText}
                    </span>
                    {selection.updated ? (
                      <button
                        type="button"
                        className="review-link diff-jump"
                        onClick={() => {
                          const preview = previewRef.current;
                          if (!preview) return;
                          preview.scrollTop = 0;
                          preview.focus({ preventScroll: true });
                          preview.scrollIntoView?.({ block: "start" });
                        }}
                      >
                        Back to top
                      </button>
                    ) : null}
                  </div>

                  {selection.loading ? (
                    <div ref={loadingRef} />
                  ) : selection.failed && selection.errorMessage ? (
                    <div ref={patchBodyRef} className="w-empty" role="status">
                      {selection.errorMessage}
                    </div>
                  ) : parsedPatch ? (
                    <div
                      ref={patchBodyRef}
                      className="diff-hunk"
                      data-diff-mode={effectiveDiffMode}
                    >
                      {splitRows
                        ? splitRows.map((entry, idx) =>
                            entry.type === "head" ? (
                              <div key={idx} className="diff-hunk-head">
                                {entry.text}
                              </div>
                            ) : (
                              <div key={idx} className={styles.splitRow}>
                                <div
                                  className={[
                                    styles.splitCell,
                                    entry.left.kind === "del"
                                      ? styles.splitCellDel
                                      : entry.left.kind === "empty"
                                        ? styles.splitCellEmpty
                                        : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" ")}
                                >
                                  <span className={styles.splitLineNo}>
                                    {entry.left.lineNo ?? ""}
                                  </span>
                                  <span className={styles.splitPrefix}>
                                    {entry.left.prefix ?? ""}
                                  </span>
                                  <span className={styles.splitCode}>
                                    <TokenizedText
                                      tokens={entry.left.tokens}
                                      text={entry.left.text}
                                    />
                                  </span>
                                </div>
                                <div
                                  className={[
                                    styles.splitCell,
                                    entry.right.kind === "add"
                                      ? styles.splitCellAdd
                                      : entry.right.kind === "empty"
                                        ? styles.splitCellEmpty
                                        : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" ")}
                                >
                                  <span className={styles.splitLineNo}>
                                    {entry.right.lineNo ?? ""}
                                  </span>
                                  <span className={styles.splitPrefix}>
                                    {entry.right.prefix ?? ""}
                                  </span>
                                  <span className={styles.splitCode}>
                                    <TokenizedText
                                      tokens={entry.right.tokens}
                                      text={entry.right.text}
                                    />
                                  </span>
                                </div>
                              </div>
                            ),
                          )
                        : parsedPatch.rows.map((row, idx) =>
                            row.type === "head" ? (
                              <div key={idx} className="diff-hunk-head">
                                {row.text}
                              </div>
                            ) : (
                              <div
                                key={idx}
                                className={`diff-line ${row.kind ?? "ctx"}`}
                              >
                                <span>{row.prefix}</span>
                                <span>
                                  <TokenizedText
                                    tokens={row.tokens}
                                    text={row.text}
                                  />
                                </span>
                              </div>
                            ),
                          )}
                      {parsedPatch.hasMore ? (
                        <button
                          type="button"
                          className="pill-btn"
                          onClick={showMoreLines}
                        >
                          Show more lines
                        </button>
                      ) : selection.truncated ? (
                        <div className="w-empty">
                          Large patch preview truncated.
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}
