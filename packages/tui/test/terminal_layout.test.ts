import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  setImmediate as nextTick,
  setTimeout as delay,
} from "node:timers/promises";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  emptySketchGraph,
  type TaskGraphSnapshot,
  type TaskNode,
  type WorktreeChanges,
} from "@axiom/harness";
import { terminalDefaults, userInputLimits } from "@axiom/settings";
import {
  createWorktreeDiffView,
  formatWorktreeChanges,
  type WorktreeDiffView,
} from "../src/terminal/change_display.ts";
import {
  connectDockerTerminal,
  DockerGuestTerminal,
} from "../src/docker/docker_terminal.ts";
import { ImageDraft } from "../src/terminal/image_input.ts";
import {
  InteractiveTerminal,
  LiveOutput,
} from "../src/terminal/interactive_input.ts";
import { visibleConversationText } from "../src/terminal/session_ui.ts";
import { FakeTerminal as BaseFakeTerminal } from "./helpers.ts";
import type { UserInputQuestion } from "@axiom/core";

class FakeTerminal extends BaseFakeTerminal {
  constructor() {
    super(40, 12);
  }
}

const customAnswerError = `Use 1–${userInputLimits.maxCustomAnswerChars} characters on one line.`;

const selectionQuestion: UserInputQuestion[] = [
  {
    id: "storage",
    header: "Storage",
    question: "Which store should be used?",
    options: [
      {
        id: "jsonl",
        label: "JSONL",
        description: "Keeps the current journal",
        recommended: true,
      },
      { id: "sqlite", label: "SQLite", description: "Adds a dependency" },
    ],
  },
];

test("message history recalls prompts in order, restores the draft, and resets with the session", async () => {
  const terminal = new FakeTerminal();
  const input = new InteractiveTerminal(new LiveOutput(), {}, terminal);
  input.resetPromptHistory([
    "first",
    [
      { kind: "text", text: "inspect the image" },
      {
        kind: "image",
        mimeType: "image/png",
        payload: { kind: "inline", encoding: "base64", data: "aW1hZ2U=" },
      },
    ],
  ]);
  input.rememberPrompt("/retry");
  const waiting = input.read(new ImageDraft(), "unsubmitted draft", true);
  const editorText = () =>
    (input as unknown as { editor: { getText(): string } }).editor.getText();
  try {
    terminal.send("\x01"); // Ctrl+A moves to the start of the draft.
    for (const expected of ["//retry", "inspect the image", "first"]) {
      terminal.send("\x1b[A");
      assert.equal(editorText(), expected);
    }
    for (const expected of [
      "inspect the image",
      "//retry",
      "unsubmitted draft",
    ]) {
      terminal.send("\x1b[B");
      assert.equal(editorText(), expected);
    }
    input.resetPromptHistory(["first"]);
    terminal.send("\x01");
    terminal.send("\x1b[A");
    assert.equal(editorText(), "first");
    terminal.send("\x1b[B");
    input.resetPromptHistory([]);
    terminal.send("\x01");
    terminal.send("\x1b[A");
    assert.equal(editorText(), "unsubmitted draft");
  } finally {
    input.close();
    await waiting;
  }
});

test("withdrawn prompts restore text and attachments while preserving an occupied editor", async () => {
  const terminal = new FakeTerminal();
  const input = new InteractiveTerminal(new LiveOutput(), {}, terminal);
  const image = {
    kind: "image",
    mimeType: "image/png",
    payload: { kind: "inline", encoding: "base64", data: "aW1hZ2U=" },
  } as const;
  const line = "  Original [Image 1]\n\n";
  const draft = new ImageDraft();
  const waiting = input.read(draft, "new text", true);
  const editor = () =>
    (
      input as unknown as {
        editor: { getExpandedText(): string; setText(value: string): void };
      }
    ).editor;
  try {
    input.restoreDraft({ line, attachments: [{ id: 1, part: image }] });
    assert.equal(editor().getExpandedText(), "new text");
    editor().setText("");
    terminal.send("\x1b[A");
    assert.equal(editor().getExpandedText(), line);
    assert.deepEqual(await draft.attachments(line), [{ id: 1, part: image }]);
    assert.equal(
      draft.paste(async () => image),
      "[Image 2]",
    );
    terminal.send("\r");
    assert.equal(await waiting, line);
  } finally {
    input.close();
    await waiting;
  }
});

test("Ctrl+C clears the draft and two consecutive presses request exit", async (context) => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  const terminal = new FakeTerminal();
  let stops = 0;
  let exits = 0;
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      onCtrlC: () => {
        stops++;
        return null;
      },
      onExit: () => {
        exits++;
      },
    },
    terminal,
  );
  const waiting = input.read(
    new ImageDraft(),
    "first draft line\nsecond draft line",
    true,
  );
  const { editor } = input as unknown as { editor: { getText(): string } };
  try {
    terminal.send("\x03");
    assert.equal(editor.getText(), "");
    terminal.send("\x1b[99;5:2u"); // Kitty key repeat.
    assert.equal(exits, 0);

    terminal.send("/");
    terminal.send("\x03");
    assert.equal(editor.getText(), "");
    assert.equal(exits, 0);

    terminal.send("replacement draft");
    terminal.send("\r");
    assert.equal(await waiting, "replacement draft");

    terminal.send("\x03");
    assert.equal(exits, 0);
    now += 10_000;
    terminal.send("\x1b[99;5:3u"); // Kitty C release.
    terminal.send("\x1b[57442;1:3u"); // Kitty Control release.
    terminal.send("\x1b[6;16;8t"); // Terminal cell-size reply.
    terminal.send("\x1b[57442;5:1u"); // Kitty Control press before the second Ctrl+C.
    terminal.send("\x1b[99;5:1u");
    assert.equal(exits, 1);
    assert.equal(stops, 0);
  } finally {
    input.close();
    await waiting;
  }
});

test("Ctrl+R finds older matching prompts and loads a match for editing", async () => {
  const terminal = new FakeTerminal();
  let interruptions = 0;
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      onEscape: () => {
        interruptions++;
      },
    },
    terminal,
  );
  input.resetPromptHistory([
    "build the old client",
    "review changes",
    "build the new client",
  ]);
  const waiting = input.read(new ImageDraft(), "keep this draft", true);
  const controls = input as unknown as {
    editor: { getText(): string };
    tui: { getScreenLines(): string[] };
  };
  try {
    terminal.send("\x12");
    terminal.send("BUILD");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const screen = controls.tui
      .getScreenLines()
      .map(stripTerminalSequences)
      .join(" ");
    assert.match(screen, /History search/);
    assert.match(screen, /build the new client/);
    terminal.send("\x1b");
    assert.equal(controls.editor.getText(), "keep this draft");
    assert.equal(interruptions, 0);

    terminal.send("\x12");
    terminal.send("no matching prompt");
    terminal.send("\r");
    assert.equal(controls.editor.getText(), "keep this draft");
    terminal.send("\x1b");

    terminal.send("\x12");
    terminal.send("build");
    terminal.send("\x12");
    terminal.send("\x12"); // At the oldest match, another Ctrl+R keeps it selected.
    terminal.send("\r");
    assert.equal(controls.editor.getText(), "build the old client");

    terminal.send("\x12");
    const question = input.requestUserInput(selectionQuestion);
    terminal.send("\r");
    assert.deepEqual(await question, {
      status: "answered",
      answers: [{ id: "storage", selected: ["jsonl"] }],
    });
    assert.equal(controls.editor.getText(), "build the old client");
    terminal.send("\r");
    assert.equal(await waiting, "build the old client");
  } finally {
    input.close();
  }
});

test("question choices preserve the draft and selection while browsing Sketch", async () => {
  const terminal = new FakeTerminal();
  const output = new LiveOutput();
  const input = new InteractiveTerminal(
    output,
    { sketchGraph: () => emptySketchGraph },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "Unsent draft", true);
  try {
    const result = input.requestUserInput(selectionQuestion);
    const controls = input as unknown as {
      editor: { getText(): string };
      tui: { getScreenLines(): string[]; renderNow(): void };
    };
    const frame = () => {
      controls.tui.renderNow();
      return controls.tui
        .getScreenLines()
        .map(stripTerminalSequences)
        .join(" ");
    };
    const screen = frame();
    assert.match(screen, /╭─ Storage/);
    assert.match(screen, /Which store should be used\?/);
    assert.match(screen, /❯ JSONL {2}★ Recommended/);
    assert.match(screen, /Keeps the\s+current journal/);
    assert.match(screen, /Enter Confirm {2}Esc Cancel/);
    assert.doesNotMatch(screen, /Unsent draft/);
    terminal.send("\x1b[B");
    terminal.send("\x1b[17~"); // F6 is retired.
    assert.match(frame(), /Which store should be used\?/);
    terminal.send("\x1b[14~");
    assert.match(frame(), /Sketch decision graph.*No Sketch graph yet\./);
    terminal.send("\x1b[14~");
    assert.match(frame(), /❯ SQLite/);
    terminal.send("\r");
    assert.deepEqual(await result, {
      status: "answered",
      answers: [{ id: "storage", selected: ["sqlite"] }],
    });
    assert.match(
      output.render(80).map(stripTerminalSequences).join("\n"),
      /◆ Choice[^\n]*\n  Which store should be used\? → SQLite/,
    );
    assert.equal(controls.editor.getText(), "Unsent draft");
  } finally {
    input.close();
    await waiting;
  }
});

test("startup retry accepts Y, Enter, and Space and defers on other keys", async () => {
  const terminal = new FakeTerminal();
  let interrupts = 0;
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      onEscape: () => {
        interrupts++;
      },
      onCtrlC: () => {
        interrupts++;
        return null;
      },
      onExit: () => {
        interrupts++;
      },
    },
    terminal,
  );
  try {
    const deferred = input.confirmRetry();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const screen = (
      input as unknown as { tui: { getScreenLines(): string[] } }
    ).tui
      .getScreenLines()
      .map(stripTerminalSequences)
      .join(" ");
    assert.match(screen, /Retry the interrupted model turn now\?/);
    assert.match(screen, /Y\/Enter\/Space retry.*Esc\/other keys later/);
    terminal.send("\x1b[6;20;10t"); // Cell-size reply.
    terminal.send("\x1b[121;1:3u"); // Kitty Y key release.
    terminal.send("\r");
    assert.equal(await deferred, true);
    const retryKeys = [
      "y",
      "Y",
      " ",
      "\x1b[121;2u",
      "\x1b[32;1u",
      "\x1b[13;1u",
    ];
    const laterKeys = [
      "n",
      "x",
      "你",
      "\x1b",
      "\x1b[A",
      "\x1b[5~",
      "\x03",
      "\x1b[121;5u",
      "\x1b[102;6u", // Ctrl+Shift+F would otherwise open transcript search.
    ];
    for (const key of [...retryKeys, ...laterKeys]) {
      const confirmation = input.confirmRetry();
      terminal.send(key);
      assert.equal(
        await confirmation,
        retryKeys.includes(key),
        JSON.stringify(key),
      );
    }
    assert.equal(interrupts, 0);
    const draft = input.read(new ImageDraft(), "", true);
    terminal.send("hello");
    terminal.send("\r");
    assert.equal(await draft, "hello");
  } finally {
    input.close();
  }
});

test("question accepts a custom answer; Escape cancels the question, a second Escape stops the run", async () => {
  const terminal = new FakeTerminal();
  let interrupts = 0;
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      onEscape: () => {
        interrupts++;
        return "Stopping the active run.";
      },
    },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "draft", true);
  const { tui } = input as unknown as {
    tui: { getScreenLines(): string[]; renderNow(): void };
  };
  const frame = () => {
    tui.renderNow();
    return tui.getScreenLines().map(stripTerminalSequences).join("\n");
  };
  try {
    const custom = input.requestUserInput(selectionQuestion);
    terminal.send("\x1b[B");
    terminal.send("\x1b[B");
    terminal.send("\r");
    const editing = frame();
    assert.match(editing, /Custom answer/);
    assert.match(editing, /Enter Submit {2}Esc Cancel/);
    terminal.send("\r");
    assert.ok(frame().includes(customAnswerError));
    terminal.send("Existing KV store");
    const corrected = frame();
    assert.match(corrected, /Existing KV store/);
    assert.ok(!corrected.includes(customAnswerError));
    terminal.send("\r");
    assert.deepEqual(await custom, {
      status: "answered",
      answers: [
        { id: "storage", selected: [], customText: "Existing KV store" },
      ],
    });
    const cancelled = input.requestUserInput(selectionQuestion);
    terminal.send("\x1b");
    assert.deepEqual(await cancelled, {
      status: "cancelled",
      reason: "User cancelled the question.",
    });
    assert.equal(interrupts, 0);
    terminal.send("\x1b");
    assert.equal(interrupts, 1);
  } finally {
    input.close();
    await waiting;
  }
});

test("Escape denies a pending approval; Ctrl+C denies it and stops the run", async () => {
  const terminal = new FakeTerminal();
  let interrupts = 0;
  let stops = 0;
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      onEscape: () => {
        interrupts++;
        return "Stopping the active run and task graphs.";
      },
      onCtrlC: () => {
        stops++;
        return "Stopped the active run.";
      },
    },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "draft", true);
  try {
    const request = {
      kind: "connect_directory" as const,
      directory: "/extra",
      permission: "read-only" as const,
      justification: "Inspect notes",
    };
    const approval = input.requestApproval(request);
    terminal.send("\x1b");
    assert.equal(await approval, false);
    assert.equal(interrupts, 0);
    const stopped = input.requestApproval(request);
    terminal.send("\x03");
    assert.equal(await stopped, false);
    assert.equal(stops, 1);
    assert.equal(interrupts, 0);
  } finally {
    input.close();
    await waiting;
  }
});

test("graph concurrency shortcut applies or cancels without changing the message draft", async () => {
  const terminal = new FakeTerminal();
  terminal.columns = 80;
  let slots = 4;
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      graphPanel: {
        graphs: () => [],
        childLines: () => [],
        get slotLimit() {
          return slots;
        },
        setSlotLimit: (value) => {
          slots = value;
        },
      },
    },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "unsent draft", true);
  const { tui } = input as unknown as {
    tui: { getScreenLines(): string[]; renderNow(): void };
  };
  const frame = () => {
    tui.renderNow();
    return tui.getScreenLines().map(stripTerminalSequences).join("\n");
  };
  try {
    terminal.send("\x1b[13~");
    assert.match(frame(), /c Concurrency/);
    terminal.send("c");
    assert.match(frame(), /Concurrency \(current: 4\)/);
    terminal.send("0");
    terminal.send("\r");
    assert.match(frame(), /Enter an integer from 1 to 32/);
    assert.equal(slots, 4);
    terminal.send("\x1b");
    assert.match(frame(), /Agent slots 0\/4/);
    terminal.send("c");
    terminal.send("2");
    terminal.send("\r");
    assert.match(frame(), /Agent slots 0\/2/);
    terminal.send("\x1b");
    terminal.send("\r");
    assert.equal(await waiting, "unsent draft");
  } finally {
    input.close();
  }
});

test(
  "Docker graph concurrency shortcut changes the guest limit and preserves the host draft",
  { timeout: 3000 },
  async () => {
    const terminal = new FakeTerminal();
    terminal.columns = 80;
    const toHost = new PassThrough();
    const toGuest = new PassThrough();
    const errors = new PassThrough();
    const guest = new DockerGuestTerminal(toGuest, toHost);
    let reportUpdate!: (slots: number) => void;
    const updated = new Promise<number>((resolve) => {
      reportUpdate = resolve;
    });
    let slots = 4;
    const closeHost = connectDockerTerminal(
      toHost,
      errors,
      toGuest,
      "workspace",
      async (line) => line,
      { handle: async () => {}, close() {} },
      undefined,
      terminal,
    );
    guest.configure(
      {
        graphPanel: {
          graphs: () => [],
          childLines: () => [],
          get slotLimit() {
            return slots;
          },
          setSlotLimit: (value) => {
            slots = value;
            reportUpdate(value);
          },
        },
      },
      () => [],
    );
    const waiting = guest.read(new ImageDraft(), "", true);
    try {
      await nextTick();
      terminal.send("unsent draft");
      terminal.send("\x1b[13~");
      terminal.send("c");
      terminal.send("2");
      terminal.send("\r");
      assert.equal(await updated, 2);
      terminal.send("\x1b");
      terminal.send("\r");
      assert.equal(await waiting, "unsent draft");
    } finally {
      guest.close();
      closeHost();
      toHost.end();
      toGuest.end();
      errors.end();
    }
  },
);

test("the Docker composer opens the guest Sketch graph with F4", async () => {
  const terminal = new FakeTerminal();
  let rendered = "";
  terminal.write = (data) => {
    rendered += data;
  };
  const toHost = new PassThrough();
  const toGuest = new PassThrough();
  const errors = new PassThrough();
  const guest = new DockerGuestTerminal(toGuest, toHost);
  const closeHost = connectDockerTerminal(
    toHost,
    errors,
    toGuest,
    "workspace",
    async (line) => line,
    { handle: async () => {}, close() {} },
    undefined,
    terminal,
  );
  guest.configure(
    {
      planningMode: () => true,
      sketchGraph: () => ({
        ...emptySketchGraph,
        revision: 1,
        nodes: [
          {
            id: "audit",
            kind: "outcome",
            title: "Audit every decision",
            detail: "Keep the reasons.",
            status: "confirmed",
            priority: 1,
            sources: [],
          },
        ],
      }),
    },
    () => [],
  );
  const waiting = guest.read(new ImageDraft(), "", true);
  const waitForRender = async (expected: RegExp, from = 0) => {
    const deadline = Date.now() + 3000;
    while (
      !expected.test(stripTerminalSequences(rendered.slice(from))) &&
      Date.now() < deadline
    )
      await delay(10);
    assert.match(stripTerminalSequences(rendered.slice(from)), expected);
  };
  try {
    await waitForRender(/── Message\(Sketch\) ─/);
    for (const open of [
      () => terminal.send("\x1b[14~"),
      () => guest.openSketchGraph(),
    ]) {
      const beforeOpening = rendered.length;
      open();
      await waitForRender(
        /Sketch decision graph[\s\S]*Audit every decision/,
        beforeOpening,
      );
      const beforeClosing = rendered.length;
      terminal.send("\x1b");
      await waitForRender(/── Message\(Sketch\) ─/, beforeClosing);
    }
    terminal.send("idea");
    terminal.send("\r");
    assert.equal(await waiting, "idea");
  } finally {
    guest.close();
    closeHost();
    toHost.end();
    toGuest.end();
    errors.end();
  }
});

test("Command+X followed by Command+S sends queued messages", async () => {
  const terminal = new FakeTerminal();
  const commandX = "\x1b[120;9u";
  const commandS = "\x1b[115;9u";
  let sends = 0;
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      onSendQueuedNow: () => {
        sends++;
        return "Sending queued messages.";
      },
    },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "draft", true);
  try {
    terminal.send(commandS);
    terminal.send(commandX);
    assert.equal(sends, 0);
    terminal.send(commandS);
    assert.equal(sends, 1);
    terminal.send(commandS);
    assert.equal(sends, 1);
  } finally {
    input.close();
    await waiting;
  }
});

test("slash menu omits /changes, keeps the editor visible and ignores Kitty key releases", async () => {
  const terminal = new FakeTerminal();
  terminal.rows = 13;
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      header: () => "worktree",
      status: () => "● Waiting for model",
    },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "", true);
  try {
    const controls = input as unknown as {
      editor: { setText(text: string): void };
      list: { getSelectedItem(): { value: string } | undefined };
      tui: { getScreenLines(): string[]; renderNow(): void };
    };
    controls.editor.setText("/");
    controls.tui.renderNow();
    const screen = controls.tui.getScreenLines().map(stripTerminalSequences);
    assert.match(screen.at(-3)!, /^── Message ─/);
    assert.match(screen.at(-2)!, /^ \/\s*$/);
    assert.match(screen.at(-1)!, /^─+$/);
    assert.equal(controls.list.getSelectedItem()?.value, "status");

    terminal.send("\x1b[1;1:1B");
    terminal.send("\x1b[1;1:3B");
    assert.equal(controls.list.getSelectedItem()?.value, "models");

    terminal.send("\x1b[1;1:1A");
    terminal.send("\x1b[1;1:3A");
    assert.equal(controls.list.getSelectedItem()?.value, "status");

    terminal.send("\x1b[13;1:3u");
    assert.equal(controls.list.getSelectedItem()?.value, "status");

    for (const text of ["/cha", "/changes"]) {
      controls.editor.setText(text);
      controls.tui.renderNow();
      assert.ok(!controls.list.getSelectedItem());
      assert.doesNotMatch(
        controls.tui.getScreenLines().map(stripTerminalSequences).join("\n"),
        /^→ \/changes/m,
      );
    }
    terminal.columns = 100;
    controls.editor.setText("/worktree");
    controls.tui.renderNow();
    assert.match(
      controls.tui.getScreenLines().map(stripTerminalSequences).join("\n"),
      /^→ \/worktree\s+.*changes/m,
    );
    terminal.columns = 40;

    controls.editor.setText("/sketch");
    controls.tui.renderNow();
    const sketchMenu = controls.tui
      .getScreenLines()
      .map(stripTerminalSequences)
      .join("\n");
    assert.match(sketchMenu, /^→ \/sketch$/m);
    assert.doesNotMatch(sketchMenu, /\/sketch (?:graph|off)\b/);
  } finally {
    input.close();
    await waiting;
  }
});

for (const { kind, title, ids } of [
  {
    kind: "models",
    title: "Choose a model",
    ids: ["org/first", "org/current", "org/next:full"],
  },
  {
    kind: "effort",
    title: "Choose reasoning effort",
    ids: ["none", "low", "medium", "high", "xhigh", "max"],
  },
] as const) {
  test(`the ${kind} picker starts on the current setting and Escape cancels without interrupting work`, async () => {
    const terminal = new FakeTerminal();
    let interrupts = 0;
    const input = new InteractiveTerminal(
      new LiveOutput(),
      {
        onEscape: () => {
          interrupts++;
        },
      },
      terminal,
    );
    const [, current, next] = ids;
    try {
      const choose = input.selectOption(kind, ids, current);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const { tui } = input as unknown as {
        tui: { getScreenLines(): string[] };
      };
      const screen = tui
        .getScreenLines()
        .map(stripTerminalSequences)
        .join("\n");
      assert.ok(screen.includes(title), screen);
      assert.ok(screen.includes(`→ ${current} (current)`), screen);
      terminal.send("\x1b[B");
      terminal.send("\r");
      assert.equal(await choose, next);

      const cancel = input.selectOption(kind, ids, next);
      terminal.send("\x1b");
      assert.equal(await cancel, null);
      assert.equal(interrupts, 0);
    } finally {
      input.close();
    }
  });
}

test("interrupt notice clears after a new instruction and held Escape does not repeat it", async () => {
  const terminal = new FakeTerminal();
  let interrupts = 0;
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      onEscape: () => {
        interrupts++;
        return "Stopping the active run and task graphs.";
      },
    },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "", true);
  try {
    terminal.send("\x1b");
    terminal.send("\x1b[27;1:2u");
    terminal.send("\x1b[27;1:3u");
    assert.equal(interrupts, 1);
    const controls = input as unknown as {
      editor: { setText(text: string): void };
      tui: { getScreenLines(): string[]; requestRender(): void };
    };
    controls.tui.requestRender();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(
      controls.tui.getScreenLines().map(stripTerminalSequences).join(" "),
      /Stopping the active run and task graphs/,
    );
    controls.editor.setText("Continue with the task");
    terminal.send("\r");
    assert.equal(await waiting, "Continue with the task");
    controls.tui.requestRender();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.doesNotMatch(
      controls.tui.getScreenLines().map(stripTerminalSequences).join(" "),
      /Stopping the active run and task graphs/,
    );
  } finally {
    input.close();
  }
});

test("directory approval shows scope and duration, preserves the draft and collapses after a choice", async () => {
  const terminal = new FakeTerminal();
  terminal.rows = 20;
  terminal.columns = 100;
  const input = new InteractiveTerminal(new LiveOutput(), {}, terminal);
  const waiting = input.read(new ImageDraft(), "my draft", true);
  const controls = input as unknown as {
    editor: { getText(): string };
    tui: { getScreenLines(): string[] };
  };
  const request = {
    kind: "connect_directory" as const,
    directory: "/extra docs",
    permission: "read-only" as const,
    justification: "Inspect notes",
  };
  const screen = () =>
    controls.tui.getScreenLines().map(stripTerminalSequences).join("\n");
  try {
    const denied = input.requestApproval(request);
    await new Promise((resolve) => setTimeout(resolve, 15));
    for (const field of [
      "Directory connection approval",
      "/extra docs",
      "read-only",
      "Inspect notes",
      "current session",
    ]) {
      assert.ok(screen().includes(field), field);
    }
    terminal.send("\r");
    assert.equal(await denied, false);
    const allowed = input.requestApproval(request);
    terminal.send("y");
    assert.equal(await allowed, true);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.match(screen(), /Directory connection approved/);
    assert.doesNotMatch(screen(), /Inspect notes|\/extra docs/);
    assert.equal(controls.editor.getText(), "my draft");
  } finally {
    input.close();
    await waiting;
  }
});

test("host approval shows the exact command and preserves a typed draft", async () => {
  const terminal = new FakeTerminal();
  terminal.rows = 20;
  terminal.columns = 100;
  const output = new LiveOutput();
  const input = new InteractiveTerminal(output, {}, terminal);
  const waiting = input.read(new ImageDraft(), "", true);
  const controls = input as unknown as {
    editor: { setText(text: string): void; getText(): string };
  };
  const request = {
    kind: "host_command" as const,
    command: "curl http://127.0.0.1:3425/v1/models",
    cwd: "/tmp/project",
    justification: "Check the local gateway",
    timeoutMs: 5_000,
  };
  try {
    controls.editor.setText("draft instruction");
    const approved = input.requestApproval(request);
    const screen = () =>
      (input as unknown as { tui: { getScreenLines(): string[] } }).tui
        .getScreenLines()
        .map(stripTerminalSequences)
        .join("\n");
    const waitForScreen = async (matches: (text: string) => boolean) => {
      for (
        const deadline = Date.now() + 1000;
        !matches(screen()) && Date.now() < deadline;
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await waitForScreen((text) => text.includes("Host command approval"));
    assert.match(screen(), /Host command approval/);
    assert.match(screen(), /curl http:\/\/127\.0\.0\.1:3425\/v1\/models/);
    assert.doesNotMatch(
      output.render(80).map(stripTerminalSequences).join("\n"),
      /curl http:/,
    );
    terminal.send("x");
    assert.equal(controls.editor.getText(), "draft instruction");
    terminal.send("y");
    assert.equal(await approved, true);
    await waitForScreen((text) => !text.includes("Host command approval"));
    assert.doesNotMatch(
      screen(),
      /Model reason|Directory|Timeout|Command|Access|curl http:/,
    );
    assert.match(
      output.render(80).map(stripTerminalSequences).join("\n"),
      /─+\n  ✓ Host command approved once/,
    );
    assert.equal(controls.editor.getText(), "draft instruction");

    const denied = input.requestApproval({
      ...request,
      command: `${Array.from({ length: 20 }, (_, index) => `printf line-${index}`).join("\n")}\nprintf LAST_COMMAND_LINE`,
    });
    for (let index = 0; index < 30; index++) terminal.send("\x1b[B");
    await waitForScreen((text) => text.includes("LAST_COMMAND_LINE"));
    assert.match(screen(), /LAST_COMMAND_LINE/);
    terminal.send("\x1b");
    assert.equal(await denied, false);
    await waitForScreen(
      (text) => !/LAST_COMMAND_LINE|Host command approval/.test(text),
    );
    assert.doesNotMatch(screen(), /LAST_COMMAND_LINE|Host command approval/);

    const controller = new AbortController();
    const aborted = input.requestApproval(request, controller.signal);
    controller.abort();
    assert.equal(await aborted, false);

    // Worktree subscription approval shows live countdown, preserves draft, and auto-declines on timeout.
    assert.equal(input.isPromptBusy(), false);
    const subApproved = input.requestApproval({
      kind: "worktree_subscription",
      target: "main",
      targetLabel: "main (sess_main)",
      justification: "Follow main commits and notices",
      timeoutMs: 35_000,
      deadlineAt: Date.now() + 35_000,
    });
    assert.equal(input.isPromptBusy(), true);
    await waitForScreen((text) =>
      text.includes("Worktree subscription approval"),
    );
    assert.match(screen(), /Worktree subscription approval \(\d+s\)/);
    assert.match(screen(), /main \(sess_main\)/);
    assert.match(screen(), /\/worktree sub main/);
    assert.match(screen(), /y subscribe \(\d+s\)/);
    assert.equal(controls.editor.getText(), "draft instruction");
    terminal.send("y");
    assert.equal(await subApproved, true);
    assert.equal(input.isPromptBusy(), false);
    assert.match(
      output.render(80).map(stripTerminalSequences).join("\n"),
      /✓ Subscribed to main \(sess_main\)/,
    );

    const subTimedOut = input.requestApproval({
      kind: "worktree_subscription",
      target: "sess_peer",
      targetLabel: "sess_peer",
      justification: "[directive] Quick heads up",
      timeoutMs: 80,
      deadlineAt: Date.now() + 80,
    });
    assert.equal(await subTimedOut, false);
    assert.match(
      output.render(80).map(stripTerminalSequences).join("\n"),
      /Not subscribed to sess_peer \(muted; use \/worktree sub sess_peer later\)/,
    );
  } finally {
    input.close();
    await waiting;
  }
});

test("graph and tool inspectors keep the draft and yield to a pending question", async () => {
  const terminal = new FakeTerminal();
  terminal.columns = 62;
  terminal.rows = 16;
  const task = (
    id: string,
    goal: string,
    status: TaskNode["status"],
    dependsOn: string[] = [],
  ): TaskNode => ({
    id,
    goal,
    status,
    dependsOn,
    inputs: [],
    deliverable: "Report",
    writeScope: [],
    acceptance: [],
    verification: [],
  });
  const graph: TaskGraphSnapshot = {
    id: "0123456789abcdef",
    callId: "submit",
    revision: 1,
    definitionRevision: 1,
    promptNumber: 1,
    status: "running",
    createdAt: "",
    tasks: [
      {
        ...task("inspect", "Inspect", "running"),
        retryId: "abcdef0123456789",
        messages: [
          { id: "old", callId: "old-call", status: "undelivered" },
          {
            id: "old-received",
            callId: "old-received-call",
            status: "delivered",
            preview: "Use the original fixture",
          },
          {
            id: "new",
            callId: "new-call",
            retryId: "abcdef0123456789",
            status: "queued",
            preview: "Check\n\x1b[31mthe updated fixture\x1b[0m",
          },
        ],
      },
      task("merge", "Merge", "blocked", ["inspect"]),
    ],
  };
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      graphPanel: {
        graphs: () => [graph],
        slotLimit: 2,
        childLines: (_graph, entry, _width, view, messageId) =>
          view === "prompt"
            ? [`Initial prompt: ${entry.goal}`]
            : messageId === "old-received"
              ? ["Original attempt transcript"]
              : [
                  `Saved conversation: ${entry.goal}`,
                  ...Array.from(
                    { length: 20 },
                    (_, row) => `Message ${row + 1}`,
                  ),
                  "  <╴ read [ok, 4 chars]",
                ],
        childToolHistory: (_graph, entry, retryId) => {
          assert.equal(entry.id, "inspect");
          const attempt = retryId === undefined ? "Original" : "Current";
          if (retryId !== undefined) assert.equal(retryId, entry.retryId);
          return {
            list: () => [`${attempt} child tool`],
            detail: async (_index, formatted) => [
              `${formatted ? "Formatted" : "Raw"} ${attempt.toLowerCase()} child result`,
            ],
          };
        },
        toolHistory: {
          list: () => ["First tool call", "Second tool call"],
          detail: async (index, formatted) =>
            index === 0
              ? ["First tool result"]
              : [
                  formatted
                    ? "Formatted second tool result"
                    : "Raw second tool result",
                  ...Array.from(
                    { length: 70 },
                    (_, row) => `Result line ${row + 1}`,
                  ),
                  "Last line of second tool result",
                ],
        },
      },
    },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "unsent draft", true);
  const controls = input as unknown as {
    tui: { getScreenLines(): string[]; renderNow(): void };
    editor: { getText(): string };
  };
  const frame = () => {
    controls.tui.renderNow();
    return controls.tui.getScreenLines().map(stripTerminalSequences).join("\n");
  };
  try {
    terminal.send("\x1b[13~");
    let screen = frame();
    assert.match(screen, /Task graphs/);
    assert.match(screen, /Agent slots 1\/2/);
    assert.match(
      screen,
      /Parent messages · 1 queued · 1 delivered · 1 undelivered/,
    );
    assert.match(screen, /╰─ ← Inspect/);
    terminal.send("\r");
    screen = frame();
    assert.match(screen, /Subagent task prompt/);
    assert.match(screen, /Initial prompt: Inspect/);
    assert.match(screen, /Queued · Check the updated fixture/);
    assert.match(screen, /Undelivered · Previous attempt · old/);
    assert.doesNotMatch(screen, /Saved conversation|<╴ read/);
    terminal.send(" ");
    screen = frame();
    assert.match(screen, /Subagent conversation/);
    assert.match(screen, /Parent messages · 1 queued/);
    assert.match(screen, /<╴ read \[ok, 4 chars\]/);
    graph.tasks[0]!.messages![2]!.status = "delivered";
    assert.doesNotMatch(frame(), /Parent messages · 1 queued/);
    terminal.send("G");
    assert.match(frame(), /<╴ read \[ok, 4 chars\]/);
    terminal.send("gg");
    assert.match(frame(), /Saved conversation: Inspect/);
    terminal.send("reply");
    terminal.send("\r");
    assert.equal(controls.editor.getText(), "unsent draft");
    assert.match(frame(), /Saved conversation: Inspect/);
    assert.match(frame(), /F2 Tools/);
    terminal.send("\x1b[12~");
    assert.match(frame(), /Subagent tool history/);
    assert.match(frame(), /› Current child tool/);
    assert.doesNotMatch(frame(), /First tool call/);
    terminal.send("\x1b[12~");
    assert.match(frame(), /Saved conversation: Inspect/);
    terminal.send("m");
    assert.match(frame(), /› Delivered · Check the updated fixture/);
    terminal.send("G");
    assert.match(frame(), /› Undelivered · Previous attempt · old/);
    terminal.send("gg");
    assert.match(frame(), /› Delivered · Check the updated fixture/);
    terminal.send("\x1b[B");
    assert.match(
      frame(),
      /› Delivered · Previous attempt · Use the original fixture/,
    );
    terminal.send("\r");
    assert.match(frame(), /Subagent conversation · Previous attempt/);
    assert.match(frame(), /Original attempt transcript/);
    terminal.send("\x1b[12~");
    assert.match(frame(), /› Original child tool/);
    terminal.send("\r");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.match(frame(), /Formatted original child result/);
    terminal.send("f");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.match(frame(), /Raw original child result/);
    terminal.send("\x1b");
    assert.match(frame(), /› Original child tool/);
    terminal.send("\x1b");
    assert.match(frame(), /Subagent conversation · Previous attempt/);
    terminal.send("\x1b");
    assert.match(
      frame(),
      /› Delivered · Previous attempt · Use the original fixture/,
    );
    terminal.send("\x1b");
    assert.match(frame(), /Initial prompt: Inspect/);
    terminal.send(" ");
    terminal.send("\t");
    assert.match(frame(), /Initial prompt: Merge/);
    terminal.send("\x1b[12~");
    screen = frame();
    assert.match(screen, /Tool history/);
    assert.match(screen, /› First tool call/);
    assert.doesNotMatch(screen, /tool result/);
    terminal.send("\x1b[B");
    assert.match(frame(), /› Second tool call/);
    assert.match(
      controls.tui.getScreenLines().join("\n"),
      /\x1b\[38;5;183m› Second tool call/,
    );
    terminal.send("\r");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.match(frame(), /Formatted second tool result/);
    assert.doesNotMatch(frame(), /First tool result/);
    terminal.send("\x1b[F");
    assert.match(frame(), /Last line of second tool result/);
    terminal.send("f");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.match(frame(), /Raw second tool result/);
    terminal.send("\x1b");
    assert.match(frame(), /› Second tool call/);
    terminal.send(" ");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.match(frame(), /Formatted second tool result/);
    const question = input.requestUserInput(selectionQuestion);
    screen = frame();
    assert.match(screen, /Which store should be used\?/);
    assert.doesNotMatch(screen, /Tool history/);
    terminal.send("\x1b");
    assert.equal((await question).status, "cancelled");
    assert.equal(controls.editor.getText(), "unsent draft");
  } finally {
    input.close();
    await waiting;
  }
});

test("Worktree changes sanitize paths and limit the summary and selected patch", async () => {
  const { maxFileRows, maxDiffRows, maxDiffLineChars, maxDiffChars } =
    terminalDefaults.changePreview;
  const changes: WorktreeChanges = {
    id: "sample",
    files: Array.from({ length: maxFileRows + 1 }, (_, i) => ({
      path: `src/\x1b[2Jfile\n${i}`,
      kind: "deleted",
      added: null,
      removed: null,
    })),
    async patch(index, maxChars) {
      assert.equal(maxChars, maxDiffChars);
      return {
        patch:
          index === 0
            ? `@@ -1 +0,0 @@\n-\x1b[2J\t${"x".repeat(maxDiffLineChars)}\n${"-line\n".repeat(maxDiffRows)}`
            : `${"x".repeat(1000)}\n`.repeat(maxDiffChars / 1000 + 1),
        truncated: false,
      };
    },
  };
  const text = formatWorktreeChanges(changes);
  assert.match(
    text,
    /^Workspace vs base · \d+ files\n  src\/file 0 · deleted · line count unavailable/,
  );
  assert.match(text, /1 file omitted\n$/);
  assert.doesNotMatch(text, /\x1b|null/);
  const view = createWorktreeDiffView(changes);
  assert.equal(view.files[0]?.label, "src/file 0");
  assert.equal(view.files.length, changes.files.length);
  const lines = (await view.fileDiff(0)).map(stripTerminalSequences);
  assert.equal(lines.length, maxDiffRows + 1);
  assert.equal(lines[1]!.length, maxDiffLineChars);
  assert.match(lines[1]!, /^-    x+…$/);
  assert.match(lines.at(-1)!, /Further diff lines omitted/);
  assert.match((await view.fileDiff(1)).at(-1)!, /Further diff lines omitted/);
  assert.deepEqual(await view.fileDiff(-1), []);
  const empty = { ...changes, files: [] };
  assert.equal(formatWorktreeChanges(empty), "No worktree changes.\n");
  assert.match(
    createWorktreeDiffView(empty).summary.join(""),
    /No worktree changes/,
  );
});

test("Docker uses mint from the first Worktree frame without enabling changes during setup", async (t) => {
  const terminal = new BaseFakeTerminal(100, 20);
  const toHost = new PassThrough();
  const toGuest = new PassThrough();
  const errors = new PassThrough();
  const guest = new DockerGuestTerminal(toGuest, toHost);
  const close = connectDockerTerminal(
    toHost,
    errors,
    toGuest,
    "workspace",
    async (line) => line,
    { handle: async () => {}, close() {} },
    undefined,
    terminal,
  );
  t.after(() => {
    guest.close();
    close();
    toHost.end();
    toGuest.end();
    errors.end();
  });
  let starting = true;
  guest.configure(
    {
      header: () => "workspace · model · session",
      worktreeStarting: () => starting,
    },
    () => [],
  );
  const question = guest.requestUserInput(selectionQuestion);
  await terminal.waitFor(/Storage/);
  assert.match(terminal.output, /\x1b\[38;5;79m❯ Axiom/);
  assert.doesNotMatch(terminal.output, /38;5;183m|F5/);
  terminal.send("\x1b");
  await question;
  await terminal.waitFor(/\x1b\[38;5;79mMessage\(Worktree\)/);
  assert.doesNotMatch(terminal.output, /38;5;183m|F5/);
  starting = false;
  guest.output.requestRender();
  await terminal.waitFor(/\x1b\[38;5;183mMessage\x1b/);
});

test("worktree highlights follow the active checkout and preserve the blue Sketch editor", (t) => {
  const terminal = new FakeTerminal();
  terminal.columns = 100;
  const output = new LiveOutput();
  let active = false;
  let planning = false;
  const input = new InteractiveTerminal(
    output,
    {
      header: () => "workspace",
      sessionTitle: () => "Test session",
      status: () => "Running",
      planningMode: () => planning,
      queuedMessageCount: () => 2,
      graphPanel: {
        graphs: () => [],
        childLines: () => [],
        get loadChanges() {
          return active
            ? async () => assert.fail("Rendering must not load diffs")
            : undefined;
        },
      },
    },
    terminal,
  );
  void input.read(new ImageDraft(), "draft", true);
  t.after(() => input.close());
  output.updateResponsePreview("Reading files", "summary");
  const { tui } = input as unknown as {
    tui: { renderNow(): void; getScreenLines(): string[] };
  };
  const screen = () => {
    tui.renderNow();
    return tui.getScreenLines().join("\n");
  };
  const normal = screen();
  assert.match(normal, /\x1b\[38;5;183mMessage/);
  active = true;
  const worktree = screen();
  assert.match(worktree, /\x1b\[38;5;79m❯ Axiom/);
  assert.match(worktree, /\x1b\[38;5;79mSession status/);
  const visible = stripTerminalSequences(worktree);
  assert.match(
    visible,
    /◈ Reasoning summary:\s+Reading files[\s\S]*── Session status/,
  );
  assert.equal(visible.match(/Reading files/g)?.length, 1);
  assert.match(
    worktree,
    /\x1b\[38;5;79mMessage\(Worktree\) \[queued for next turn: 2\]/,
  );
  assert.match(stripTerminalSequences(worktree), /── Session status ─+\n/);
  assert.match(
    stripTerminalSequences(worktree),
    /Message\(Worktree\).*「Test session」/,
  );
  assert.match(worktree, /F5 Changes/);
  assert.match(worktree, /\x1b\[38;5;79m─{10}/);
  assert.doesNotMatch(worktree, /\x1b\[38;5;183m/);
  planning = true;
  assert.match(screen(), /\x1b\[38;5;33mMessage\(Sketch\)/);
  planning = false;
  assert.equal(screen(), worktree);
  terminal.columns = 30;
  assert.match(
    stripTerminalSequences(screen()),
    /── Message\(Worktree\) \[2\] ─/,
  );
  terminal.columns = 100;
  active = false;
  assert.equal(screen(), normal);

  active = true;
  void input.requestUserInput(selectionQuestion);
  const picker = screen();
  assert.match(picker, /\x1b\[1;38;5;79mStorage/);
  assert.match(picker, /\x1b\[48;5;236;1;38;5;122m❯ JSONL/);
});

test("F5 opens active worktree changes, selects file diffs and preserves the draft", async () => {
  const patches = [
    "diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-old\n+new value\n",
    `diff --git a/new.ts b/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,19 @@\n${"+row\n".repeat(18)}+\x1b[2J// final added line\n`,
    "diff --git a/old.ts b/old.ts\ndeleted file mode 100644\n--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-obsolete\n",
  ];

  const terminal = new FakeTerminal();
  terminal.columns = 80;
  terminal.rows = 14;
  let requests = 0;
  const openedFiles: number[] = [];
  const changes: WorktreeChanges = {
    id: "checkout",
    files: [
      { path: "example.ts", kind: "modified", added: 1, removed: 1 },
      { path: "new.ts", kind: "created", added: 19, removed: 0 },
      { path: "old.ts", kind: "deleted", added: 0, removed: 1 },
    ],
    async patch(index, maxChars) {
      assert.equal(maxChars, terminalDefaults.changePreview.maxDiffChars);
      openedFiles.push(index);
      return { patch: patches[index]!, truncated: index === 0 };
    },
  };
  assert.match(
    formatWorktreeChanges(changes),
    /Workspace vs base · 3 files · \+20 −2[\s\S]*old\.ts · deleted · \+0 −1/,
  );
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      header: () => "workspace · model · session",
      graphPanel: {
        graphs: () => [],
        childLines: () => [],
        toolHistory: { list: () => ["Tool activity"], detail: async () => [] },
        loadChanges: async () => {
          requests++;
          return createWorktreeDiffView(changes);
        },
      },
    },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "unsent draft", true);
  const controls = input as unknown as {
    tui: { getScreenLines(): string[] };
    editor: { getText(): string };
  };
  const screen = async (expected: RegExp) => {
    let rendered = "";
    for (let attempt = 0; attempt < 100; attempt++) {
      rendered = controls.tui.getScreenLines().join("\n");
      if (expected.test(stripTerminalSequences(rendered))) return rendered;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.match(stripTerminalSequences(rendered), expected);
    return rendered;
  };
  try {
    await screen(/F5 Changes/);
    terminal.send("\x1b[15~");
    const fileScreen = await screen(/› M example\.ts/);
    assert.match(fileScreen, /\x1b\[38;5;79m❯ Axiom \/ Worktree changes/);
    assert.match(fileScreen, /\x1b\[38;5;79m› /);
    const list = stripTerminalSequences(fileScreen);
    assert.match(list, /Worktree changes[\s\S]*3 files · \+20 −2/);
    assert.doesNotMatch(list, /diff --git/);
    assert.deepEqual(openedFiles, []);
    terminal.send(" ");
    const first = stripTerminalSequences(await screen(/\+new value/));
    assert.match(first, /diff --git a\/example\.ts b\/example\.ts/);
    assert.match(first, /Further diff lines omitted/);
    assert.equal(first.match(/diff --git/g)?.length, 1);

    terminal.send(" ");
    assert.doesNotMatch(await screen(/› M example\.ts/), /diff --git/);
    terminal.send("\x1b[B");
    await screen(/› A new\.ts/);
    terminal.send(" ");
    await screen(/diff --git a\/new\.ts/);
    terminal.send("\x1b[F");
    const end = await screen(/\+\/\/ final added line/);
    assert.match(end, /\x1b\[32m\+\/\/ final added line/);
    assert.doesNotMatch(end, /\x1b\[2J/);
    terminal.send("\x1b");
    await screen(/› A new\.ts/);
    terminal.send("\x1b[B");
    await screen(/› D old\.ts/);
    terminal.send(" ");
    const deleted = await screen(/\+\+\+ \/dev\/null/);
    assert.match(deleted, /\x1b\[31m-obsolete/);
    assert.doesNotMatch(deleted, /Further diff lines omitted/);
    assert.deepEqual(openedFiles, [0, 1, 2]);
    assert.equal(
      requests,
      1,
      "changing the selection should reuse the file list",
    );

    terminal.send("\x1b[12~");
    await screen(/Tool history/);
    input.openChanges();
    assert.doesNotMatch(await screen(/› M example\.ts/), /diff --git/);
    assert.equal(requests, 2);
    terminal.send("\x1b[15~");
    await screen(/── Message/);
    assert.equal(controls.editor.getText(), "unsent draft");
  } finally {
    input.close();
    await waiting;
  }
});

const deliveryReview: UserInputQuestion = {
  id: "merge_confirmation",
  header: "Review delivery",
  question: "Apply the checked changes to main?",
  options: [
    { id: "approve", label: "Merge into main", description: "Update main." },
    {
      id: "revise",
      label: "Continue editing",
      description: "Return to the worktree.",
    },
  ],
  presentation: {
    actionButtons: true,
    details: Array.from({ length: 30 }, (_, i) => `Changed file ${i}`).join(
      "\n",
    ),
    customLabel: "Edit commit message",
    cancelLabel: "Decide later",
  },
};

function closeoutTerminal(t: test.TestContext) {
  const terminal = new FakeTerminal();
  terminal.columns = 100;
  terminal.rows = 20;
  const view: WorktreeDiffView = {
    summary: ["2 files"],
    files: [
      { label: "first.ts", kind: "modified" },
      { label: "second.ts", kind: "created" },
    ],
    fileDiff: (index) => [`+patch for ${index}`],
  };
  const state = {
    active: true,
    stops: 0,
  };
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      header: () => "Closeout",
      onCtrlC: () => {
        state.stops++;
        return "Stopped the active run.";
      },
      sketchGraph: () => emptySketchGraph,
      graphPanel: {
        graphs: () => [],
        childLines: () => [],
        toolHistory: { list: () => [], detail: async () => [] },
        get loadChanges() {
          return state.active ? async () => view : undefined;
        },
      },
    },
    terminal,
  );
  const draft = input.read(new ImageDraft(), "unsent draft", true);
  t.after(() => input.close());
  const { tui } = input as unknown as {
    tui: { renderNow(): void; getScreenLines(): string[] };
  };
  const screen = () => {
    tui.renderNow();
    return tui.getScreenLines().map(stripTerminalSequences).join("\n");
  };
  return { input, terminal, screen, draft, view, state };
}

test("delivery and deletion wait for a deliberate selection before Enter", async (t) => {
  const { input, terminal, screen } = closeoutTerminal(t);
  for (const id of ["merge_confirmation", "discard_worktree"]) {
    const question = {
      ...deliveryReview,
      id,
      presentation: { ...deliveryReview.presentation, requireSelection: true },
    };
    const answer = input.requestUserInput([question]);
    terminal.send("\r");
    terminal.send("\r");
    assert.match(screen(), /Review delivery/);
    assert.doesNotMatch(screen(), /❯ Merge into main/);
    terminal.send("\x1b[B");
    assert.match(screen(), /❯ Merge into main/);
    terminal.send("\r");
    assert.deepEqual(await answer, {
      status: "answered",
      answers: [{ id, selected: ["approve"] }],
    });
  }
});

test("F5 browses patches during Closeout and returns to the same selection and scrolled details", async (t) => {
  const { input, terminal, screen, draft } = closeoutTerminal(t);
  const result = input.requestUserInput([deliveryReview]);
  terminal.send("\x1b[B");
  const choices = screen();
  assert.match(choices, /F5 Changes/);
  assert.match(choices, /❯ Continue editing/);
  terminal.send("\x1b[15~");
  await nextTick();
  assert.match(screen(), /› M first\.ts/);
  terminal.send("\x1b[B");
  terminal.send(" ");
  await nextTick();
  assert.match(screen(), /Worktree changes \/ second\.ts[\s\S]*\+patch for 1/);
  terminal.send("\r"); // Enter in the patch must not confirm the review.
  terminal.send("\x1b");
  assert.match(screen(), /› A second\.ts/);
  terminal.send("\x1b");
  assert.equal(screen(), choices);

  terminal.send("d");
  terminal.send("\x1b[B");
  const details = screen();
  assert.match(details, /Changed file 1\b/);
  assert.doesNotMatch(details, /Changed file 0\b/);
  terminal.send("\x1b[15~");
  await nextTick();
  assert.match(screen(), /› M first\.ts/);
  terminal.send(" ");
  await nextTick();
  assert.match(screen(), /\+patch for 0/);
  terminal.send("\x1b[15~");
  assert.equal(screen(), details);
  terminal.send("\x1b");
  assert.equal(screen(), choices);
  terminal.send("\r");
  assert.deepEqual(await result, {
    status: "answered",
    answers: [{ id: deliveryReview.id, selected: ["revise"] }],
  });
  terminal.send("\r");
  assert.equal(await draft, "unsent draft");
});

test("F5 is hidden outside a worktree and drops cached changes on exit and session reset", async () => {
  const terminal = new FakeTerminal();
  terminal.columns = 100;
  const output = new LiveOutput();
  let finishPatch!: (lines: readonly string[]) => void;
  const pending = new Promise<readonly string[]>((resolve) => {
    finishPatch = resolve;
  });
  let active = false;
  let loads = 0;
  const input = new InteractiveTerminal(
    output,
    {
      header: () => "same header",
      sketchGraph: () => emptySketchGraph,
      graphPanel: {
        graphs: () => [],
        childLines: () => [],
        toolHistory: { list: () => [], detail: async () => [] },
        get loadChanges() {
          if (!active) return undefined;
          return async (): Promise<WorktreeDiffView> => ({
            summary: [`Checkout ${++loads}`],
            files: [
              { label: "first", kind: "created" },
              { label: "last", kind: "deleted" },
            ],
            fileDiff: () => pending,
          });
        },
      },
    },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "draft", true);
  const { tui } = input as unknown as {
    tui: { renderNow(): void; getScreenLines(): string[] };
  };
  const screen = () => {
    tui.renderNow();
    return tui.getScreenLines().map(stripTerminalSequences).join("\n");
  };
  try {
    assert.match(screen(), /F2 Tools · F3 Graphs · F4 Sketch/);
    terminal.send("\x1b[15~");
    input.openChanges();
    assert.doesNotMatch(screen(), /F5|Worktree changes/);
    assert.equal(loads, 0);
    active = true;
    output.requestRender();
    assert.match(screen(), /F5 Changes/);
    terminal.send("\x1b[15~");
    await nextTick();
    terminal.send("\x1b[B");
    terminal.send(" ");
    assert.match(screen(), /Worktree changes \/ last[\s\S]*Loading diff/);
    active = false;
    assert.doesNotMatch(screen(), /F5|Worktree changes|last/);
    assert.match(screen(), /draft/);
    active = true;
    input.openChanges();
    finishPatch(["stale patch"]);
    await nextTick();
    assert.match(screen(), /Checkout 2[\s\S]*› A first/);
    assert.doesNotMatch(screen(), /stale patch/);
    input.resetPromptHistory([]);
    assert.doesNotMatch(screen(), /Checkout 2|Worktree changes/);
    assert.match(screen(), /F5 Changes/);
  } finally {
    input.close();
    await waiting;
  }
});

test("the graph panel follows new submissions and can still browse earlier graphs", async () => {
  const terminal = new FakeTerminal();
  terminal.columns = 72;
  terminal.rows = 16;
  const output = new LiveOutput();
  const graph = (
    id: string,
    goal: string,
    status: "running" | "completed",
  ): TaskGraphSnapshot => ({
    id,
    callId: id,
    revision: 1,
    definitionRevision: 1,
    promptNumber: 1,
    status,
    createdAt: "",
    tasks: [
      {
        id: "inspect",
        goal,
        status,
        dependsOn: [],
        inputs: [],
        deliverable: "Report",
        writeScope: [],
        acceptance: [],
        verification: [],
      },
    ],
  });
  const graphs = [graph("0000000000000001", "Earlier task", "running")];
  const input = new InteractiveTerminal(
    output,
    {
      graphPanel: {
        graphs: () => graphs,
        childLines: (_graph, task) => [`Conversation: ${task.goal}`],
      },
    },
    terminal,
  );
  const waiting = input.read(new ImageDraft(), "", true);
  const tui = (input as unknown as { tui: { getScreenLines(): string[] } }).tui;
  const frame = async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    return tui.getScreenLines().map(stripTerminalSequences).join("\n");
  };
  try {
    input.openGraphs();
    assert.match(await frame(), /Earlier task/);

    graphs.push(graph("0000000000000002", "New task", "completed"));
    output.requestRender();
    assert.match(await frame(), /New task · done/);

    terminal.send("\r");
    graphs.push(graph("0000000000000003", "Newest task", "running"));
    output.requestRender();
    assert.match(await frame(), /Conversation: New task/);
    terminal.send("\x1b");
    assert.match(await frame(), /New task · done/);
    terminal.send("\t");
    assert.match(await frame(), /Earlier task · running/);
    terminal.send("\x1b");

    input.openGraphs();
    assert.match(await frame(), /Newest task · running/);
    terminal.send("\t");
    assert.match(await frame(), /New task · done/);
  } finally {
    input.close();
    await waiting;
  }
});

test("large bracketed paste submits in full while its transcript stays bounded", async () => {
  const terminal = new FakeTerminal();
  const output = new LiveOutput();
  const input = new InteractiveTerminal(output, {}, terminal);
  const waiting = input.read(new ImageDraft(), "", true);
  const message = Array.from(
    { length: 12_000 },
    (_, i) => `[INFO] line ${i} * value | text`,
  ).join("\n");
  try {
    terminal.send("\x1b[200~");
    terminal.send(message);
    terminal.send("\x1b[201~");
    terminal.send("\r");
    assert.equal(await waiting, message);
    output.writeMarkdown(
      visibleConversationText({ role: "user", text: message }),
    );
    assert.ok(output.render(80).length < 150);
  } finally {
    input.close();
  }
});

test("Esc closes the innermost open prompt, panel or menu before it stops the run", async () => {
  const terminal = new FakeTerminal();
  terminal.columns = 60;
  terminal.rows = 16;
  let stops = 0;
  const task = (id: string): TaskNode => ({
    id,
    goal: `Goal ${id}`,
    status: "running",
    dependsOn: [],
    inputs: [],
    deliverable: "Result",
    writeScope: [],
    acceptance: [],
    verification: [],
  });
  const graph: TaskGraphSnapshot = {
    id: "0123456789abcdef",
    callId: "call",
    revision: 1,
    definitionRevision: 1,
    promptNumber: 1,
    status: "running",
    createdAt: "",
    tasks: [task("a"), task("b")],
  };
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {
      // As in cli.ts: a run and graphs are active, so a bare Esc stops them.
      onEscape: () => {
        stops++;
        return "Stopping the active run and task graphs.";
      },
      graphPanel: {
        graphs: () => [graph],
        slotLimit: 4,
        childLines: () => ["child transcript"],
      },
    },
    terminal,
  );
  const screen = async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return (input as unknown as { tui: { getScreenLines(): string[] } }).tui
      .getScreenLines()
      .map(stripTerminalSequences)
      .join("\n");
  };
  const waiting = input.read(new ImageDraft(), "", true);
  try {
    const approval = input.requestApproval({
      kind: "connect_directory",
      directory: "/tmp/project",
      permission: "read-only",
      justification: "Read docs",
    });
    terminal.send("\x1b");
    assert.equal(await approval, false);
    assert.equal(
      stops,
      0,
      "Esc at an approval denies it without stopping the run",
    );

    const question = input.requestUserInput(selectionQuestion);
    terminal.send("\x1b");
    assert.equal((await question).status, "cancelled");
    assert.equal(
      stops,
      0,
      "Esc at a question cancels it without stopping the run",
    );

    terminal.send("\x1b[13~"); // F3: graph list
    terminal.send("\r"); // child prompt
    assert.match(await screen(), /child transcript/);
    terminal.send("\x1b"); // back to the graph list
    terminal.send("\x1b"); // close the panel
    assert.equal(
      stops,
      0,
      "Esc in the task panel goes back instead of cancelling graphs",
    );

    terminal.send("/");
    assert.match(await screen(), /\/status/);
    terminal.send("\x1b");
    assert.equal(
      stops,
      0,
      "Esc closes the command menu without stopping the run",
    );

    terminal.send("\x1b");
    assert.equal(stops, 1, "with nothing open, Esc stops the run");
    assert.match(await screen(), /Stopping the active run and task graphs/);
  } finally {
    input.close();
    await waiting;
  }
});
