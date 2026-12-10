import {
  taskGraphDefaults,
  toolDefaults,
  userInputLimits,
} from "@axiom/settings";

/** Descriptions sent to the model as tool definitions. */
export const toolPrompts = {
  connectDirectory: {
    bypassDescription:
      "Add an existing directory visible to this session. Valid connections are automatically approved under the session permission.",
    description:
      "Ask the user to add an existing local directory to this session under its current file permission. Request the specific directory the task needs. After a denial, ask again only if the user requests it.",
    path: "Directory to connect. Use an absolute path or ~/ when multiple directories are connected.",
    justification: "Why the task needs access to this directory.",
  },
  read: {
    description:
      "Read original file text with the line range and revision in a separate header. Copy source text as shown, including indentation, for edit's old_text. For a whole file, set its path and leave offset and limit unset. If the output budget cuts the read short, use the returned offset to continue.",
    path: "Path in a connected or temporary directory, or a readable session path. Use absolute paths for session files and with multiple connections.",
    offset: `1-based starting line for a range or continuation. Defaults to ${toolDefaults.read.minLine}.`,
    limit:
      "Line count for a specific range. Omit to read through the end of the file within the output budget.",
    files: "File or line-range requests.",
  },
  grep: {
    description:
      "Search text files and return matching lines. Prefer over shell grep/rg. Skips binary files and noisy directories.",
    patterns: "Strings to match. Return each matching line once.",
    paths:
      "Files or directories to search. Omit or use [] for all connected directories. Use absolute paths with multiple connections.",
    regex: "Use JavaScript regex when true. Match literal strings by default.",
    caseInsensitive: `Ignore case (default ${toolDefaults.grep.caseInsensitive}).`,
    glob: "Filter relative paths or filenames, e.g. 'src/**/*.test.ts'.",
    contextLines: `Context lines on each side (default ${toolDefaults.grep.contextLines}).`,
    maxResults: `Matching line limit (default ${toolDefaults.grep.maxResults}).`,
    includeHidden: `Include dotfiles and dot-directories (default ${toolDefaults.grep.includeHidden}).`,
  },
  viewImage: {
    description:
      "View a PNG, JPEG, WebP, or static GIF file, including images saved by generate_image in this session. Returns the image content to the model.",
    path: "Image path in a connected or temporary directory, or an absolute path in this session's images or docs directory.",
  },
  write: {
    description:
      "Create a new file or completely overwrite an existing file in an allowed directory. Parent directories are created. Overwriting an existing file requires reading the full file first.",
    path: "Destination in a connected or temporary directory, or an absolute path in a writable session directory.",
    content: "Full UTF-8 file content.",
  },
  edit: {
    description:
      "Apply exact replacements to existing files that have been read in this session, returning updated source context with line ranges in separate headers. Each file commits separately. On UNREAD_FILE, STALE_FILE, or an unmatched old_text, read and retry the affected file.",
    path: "Existing file path inside an allowed directory.",
    logicalChange:
      "Choose one short title for the user-requested outcome on the first edit or write. " +
      "Reuse the exact title across all edit and write calls for that outcome, including implementation, tests, and follow-up fixes. " +
      "Use a separate title and call for an independently deliverable outcome. " +
      "Task graph workers can omit this field to use their assigned task goal.",
    oldText: "Exact text to replace.",
    newText: "Replacement text. An empty string deletes the match.",
    replaceAll: `Replace every match when true (default: ${toolDefaults.edit.replaceAll}).`,
    edits:
      "Non-overlapping replacements against the current file content. Every replacement must pass validation before this file is written.",
    files: "Distinct files to edit. Each entry requires path and edits.",
  },
  listDir: {
    description:
      "List files and subdirectories, sorted with directories first. Noisy directories are skipped.",
    path: "Directory path inside an allowed directory. With multiple connections, omit path to see available roots, then use an absolute path.",
    maxDepth: `Traversal depth (default: ${toolDefaults.listDir.minDepth}).`,
    includeHidden: `Include entries starting with '.' (default: ${toolDefaults.listDir.includeHidden}).`,
  },
  execCommand: {
    localChildDescription:
      "Run a local child task's shell command with workspace_access=read_only. For probes whose results need not serve as task acceptance evidence, set allow_stale_reads=true and give a purpose.",
    managedOutputGuidance: `For background output, use snapshot.outputLog.path (up to ${toolDefaults.commandJobs.maxLogBytes / (1024 * 1024)} MiB), not a shell redirect to session scratch. Use exec_read_output for inline output.`,
    outputGuidance: `Inline output is capped at ${toolDefaults.execCommand.maxOutputChars.toLocaleString("en-US")} characters. Use read for files up to ${toolDefaults.read.maxFileBytes / (1024 * 1024)} MiB and bounded sed ranges for larger files (\`sed -n '101,160p;160q' LOG\`). For a complete log use a managed job's snapshot.outputLog.path. The command's $TMPDIR is writable command scratch and may be removed on exit; it is not necessarily the session temp directory.`,
    cursorGuidance: "Use exec_read_output with a returned cursor.",
    description:
      "Run a shell command in an OS sandbox by default. Sandboxed commands cannot use the network. If a necessary command is blocked, set sandbox_permissions=require_escalated with a justification to request one-time user approval for direct host execution. The host command then has the user's filesystem, network, and environment access. Never assume approval or repeat a denied request unless the user asks.",
    bypassDescription:
      "Run Bash directly on the execution host (the remote devbox over SSH) without a command sandbox or approval. Commands can write files and use the current user's network and environment. The starting directory must be in the workspace or session scratch. There is no read-only command mode.",
    virtualizedBypassDescription:
      "Run Bash directly inside the current VM or container without a command sandbox or approval. Commands can write to mounted projects. The VM or container boundary and protected mounts still apply. There is no read-only command mode.",
    virtualizedDescription:
      "Run a shell command directly in the caller-provided virtualized environment. Commands use the Bash process's filesystem, network, and inherited environment within that boundary. The requested starting directory must be within the connected directories or session scratch space. Git works normally, but Git hooks and Git configuration files are read-only here because Git on the host would run them; commands such as git config or git remote add fail. Use request_git_change when it is available; otherwise ask the user to make those changes on the host.",
    command: "Shell command to run with /bin/bash -o pipefail -c.",
    cwd: "Working directory inside a connected directory or the session temporary directory; defaults to the first connected directory.",
    timeout: `Timeout in milliseconds (default: ${toolDefaults.execCommand.timeoutMs}).`,
    sandboxPermissions:
      "Use require_escalated only when direct host execution is necessary; it requires explicit one-time approval.",
    justification:
      "Why this exact command needs direct host execution. Required with require_escalated.",
    workspaceAccess:
      "Set read_only for work that only reads the workspace; this does not change the session's permission. The command may write only to $TMPDIR (private scratch, not the session temp directory), which is removed on exit. Use snapshot.outputLog.path for retained output. This mode cannot use direct host approval.",
    allowStaleReads:
      "With read_only and a purpose, set true for probes that tolerate workspace changes. These results are excluded from task acceptance evidence. Omit for required task checks.",
    purpose:
      "State in one short line what this command is meant to check. Required when allowing stale reads.",
  },
  execReadOutput: {
    description:
      "Read omitted command output from a cursor. Follow next_cursor for more.",
    cursor: "Cursor from a command result or the previous page.",
  },
  browser: {
    capabilities: "Report browser network permission and available features.",
    navigate:
      "Open an HTTP(S) URL or, when local_files is available, an absolute file:// URL in a connected directory or the session temporary directory. Optionally pass wait_until and timeout_ms.",
    restrictedNavigate:
      "Open a URL on a configured HTTP(S) origin or, when local_files is available, an absolute file:// URL in a connected directory or the session temporary directory. Optionally pass wait_until and timeout_ms.",
    close:
      "Close the browser window and release resources owned by this session. A later navigation opens a fresh browser.",
    tabs: "List open browser tabs and the active tab. Pass a tab ID to switch, then take a fresh page observation.",
    downloads:
      "List recent downloads with their status and temporary file paths. Completed files are available until the browser closes.",
    runChecks:
      "Open a preview URL and run a bounded sequence of browser checks in one session. Use visible with a CSS selector, text with a selector and expected substring, or click with an accessible role and exact name. Stops at the first failure. Screenshot defaults to on_failure.",
    readPage:
      "Capture the full Accessibility Tree (ARIA snapshot) with inline [ref=...] element identifiers tied to a new observation ID. Optionally pass depth or boxes=true for CSS bounding boxes.",
    screenshot:
      "Capture the current viewport and its observation ID for coordinate clicks.",
    click: "Click an element ref from the current page observation.",
    clickAt:
      "Click CSS pixel coordinates from the current viewport screenshot.",
    type: "Fill an element ref from the current page observation with text.",
    press:
      "Press a key or keyboard chord (e.g. Enter, Escape, Control+a, Meta+k, Shift+Tab) using the current page observation.",
    hover: "Hover over an element ref from the current page observation.",
    select:
      "Select one or more option values or labels in a <select> element ref from the current page observation.",
    drag: "Drag from source_ref to target_ref using refs from the current page observation.",
    scroll:
      "Scroll the viewport by direction/amount, or scroll a specific element ref into view when ref and observation_id are provided.",
    upload:
      "Attach one or more local files from connected directories or session temp storage to a file input ref from the current page observation.",
    resize:
      "Resize the browser viewport to the given CSS pixel width and height (e.g. 390x844 for mobile or 1280x800 for desktop). Invalidates prior coordinate observations.",
    wait: "Wait for text to appear, text to disappear, a CSS selector to reach a state, or a bounded delay in milliseconds.",
    handleDialog:
      "Configure how the next browser dialog (alert, confirm, prompt, beforeunload) is handled (accept/dismiss + optional prompt_text) and return recorded dialog history.",
    navigateHistory:
      "Navigate browser session history: back, forward, or reload the current page.",
    console:
      "Read captured browser console messages and uncaught page errors (pageerror) from the current session, optionally filtering by level or clearing the buffer.",
    runPreset:
      "Run a built-in outline, table extraction, performance sample, or visual style measurement. Table indexes are zero-based.",
    startCapture:
      "Start bounded network capture and enable timing snapshots for the current browser session.",
    readCapture:
      "Read captured network metadata and performance data, and optionally stop collecting.",
    runCode:
      "Run custom Playwright code with direct access to the live Playwright `page` and `context` objects (e.g. `async (page, context) => { ... }` or an async function body using `page` and `context`). Use `page.evaluate(...)` for isolated-world DOM access or `page.evaluate('mw:...')` for main-world `window` access. Opens a browser automatically when needed.",
  },
  semble: {
    search:
      "Search every connected repository by meaning or code symbol; return ranked code chunks with paths and line numbers.",
    query: "Concise natural-language or symbol query.",
    content: "Search content type (default code).",
    findRelated:
      "Find related chunks around a known file and 1-based line returned by Semble search.",
    path: "File path from a search result, relative to the selected connected directory.",
    repo: "Optional absolute connected directory; required if the file name is ambiguous across repositories.",
  },
  webFetch: {
    description:
      "Fetch an HTTP(S) page from the local machine and return readable text with its source URL. Long pages can be read in full from the returned temporary text file.",
    url: "Full HTTP(S) URL.",
    restrictedUrl:
      "Full HTTP(S) URL supplied by the user in this turn or covered by an allowed origin.",
  },
  getPlan: {
    description:
      "Read the latest session checklist and revision, including after context compaction. Returns null if no plan has been saved. A cleared plan has an empty step list.",
  },
  updatePlan: {
    description:
      "Replace the session checklist when the user requests tracked progress or when tracking dependencies or several deliverables will help. Update at meaningful milestones and explain material changes. An empty plan clears the checklist. At most one step may be in_progress.",
    step: "A concise task step.",
    explanation: "Explain material plan changes.",
  },
  requestUserInput: {
    description: `Ask the user ${userInputLimits.questions.minItems}–${userInputLimits.questions.maxItems} consequential, concise questions when their preference cannot be inferred. Write questions and options in the user's language. Offer ${userInputLimits.options.minItems}–${userInputLimits.options.maxItems} mutually exclusive options per question, explain each trade-off, and indicate at most one recommendation. The user may enter a custom answer. Wait for the answer before continuing. Do not use for execution permission or ask what the user has already decided. Multi-select is reserved and currently unavailable.`,
  },
  taskGraph: {
    submit: `Delegate ${taskGraphDefaults.tasks.minItems}–${taskGraphDefaults.tasks.maxItems} tasks to child agents and return a graph ID. Order overlapping write scopes through dependsOn.`,
    get: "Read graph status, revisions, results, and evidence. For omitted details, query by taskId. For paginated tasks, pass nextContinuation and join decoded taskJsonChunk strings before parsing JSON. Restart the task lookup if the cursor is stale.",
    taskId: "Return full details for this task.",
    continuation: "nextContinuation from the previous page for this task.",
    includeMetrics: "Include runtime metrics when available.",
    revise:
      "Replace the full task list of a running graph. Keep definitions for started tasks. Add, change, or remove only unstarted work. Read the graph again after a revision conflict.",
    verify:
      "Recheck a completed task's artifacts and acceptance evidence. Reuse valid checks and rerun stale or missing checks. An overlapping virtualized writer can defer a rerun. Check indexes are zero-based.",
    confirmRepair:
      "Run the original integration check in the parent foreground with exec_command arguments. A passing check confirms the specified failed tasks repaired by a separate completed graph. The original outcomes stay in the journal.",
    retry:
      "Inspect errors and partial edits before retrying a settled failed graph with the same definitions. Keep completed tasks and rerun failed tasks and their blocked dependents.",
    message:
      "Send a clarification to a running child for its next model request. Include blockerId to answer a question. Use messageId in place of message to check delivery to the child journal.",
    wait: "Wait for the graph or selected tasks to settle. Reply to wait.blockers via message_task using graphId, taskId, and blockerId. Pass seenBlockerIds to wait past known blockers. If interrupted by user_message, answer the user before waiting again. For a paused graph, give the user the resume command in wait.note. wait.completed means the wait condition was met. wait.succeeded reports success for terminal selected tasks.",
    waitTaskIds: "Wait for these tasks. Omit to wait for the whole graph.",
    waitFor:
      'With taskIds, "all" (default) waits for all selected tasks to settle. "any" returns when one settles. Use wait.remainingTaskIds to continue waiting.',
    cancel:
      "Cancel queued tasks, stop active children, and wait for them to exit. Existing edits remain.",
    inputs: `Task context, up to ${taskGraphDefaults.inputs.maxTotalChars} characters in total.`,
    deliverable: "What the child must produce.",
    artifactInputs:
      'Use accepted paths and revisions from another graph. Parent scratch files are copied into child scratch. Use "$AXIOM_ARTIFACT_INPUT_1" and subsequent variables in shell commands and required checks.',
    requiredArtifacts:
      "Regular files required within writeScope at completion.",
    requiredChecks:
      "Commands that must pass at completion when the child has exec_command. Use scratch for temporary outputs.",
    cwd: "Defaults to the first connected directory.",
    checkInputs:
      "Additional connected files whose changes invalidate this check.",
  },
  gitChange: {
    bypassDescription:
      "Ask the Docker host to apply a Git configuration or hook change in a connected repository. Valid changes are automatically approved. Settings that relocate hooks or configuration are refused.",
    description:
      "Ask the user to change Git configuration or a Git hook in a connected repository. These files are read-only in this environment because Git on the host would run them. The host shows the user the exact change and applies it only if they approve; it never runs git commands. Use it for settings such as remote URLs, branch upstreams or user identity, and for hook scripts. Settings that move where Git reads hooks or configuration (core.hooksPath, include paths, core.worktree, extensions) are refused; ask the user to change those on the host.",
    repository:
      "The repository, or a directory inside it. Defaults to the first connected directory.",
    action: "set_config, unset_config, write_hook or delete_hook.",
    key: "Configuration key for set_config or unset_config, for example remote.origin.url.",
    value:
      "New value for set_config. Replaces every existing value of the key.",
    hook: "Hook name for write_hook or delete_hook.",
    content: "Complete hook script for write_hook, including its #! line.",
    justification:
      "One sentence the user sees explaining why the change is needed.",
  },
} as const;
