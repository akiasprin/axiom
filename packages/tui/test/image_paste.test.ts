import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import type { NativeClipboard } from "@earendil-works/pi-tui";
import { ImageDraft, readClipboardImage } from "../src/terminal/image_input.ts";
import { FakeTerminal } from "./helpers.ts";
import {
  InteractiveTerminal,
  LiveOutput,
} from "../src/terminal/interactive_input.ts";

const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

function bracketed(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}

function editorText(input: InteractiveTerminal): string {
  return (
    input as unknown as { editor: { getExpandedText(): string } }
  ).editor.getExpandedText();
}

async function submitPaste(
  platform: NodeJS.Platform,
  pastedText: string,
  imagesEnabled = true,
) {
  const terminal = new FakeTerminal();
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {},
    terminal,
    platform,
  );
  const draft = new ImageDraft();
  const waiting = input.read(draft, "", imagesEnabled);
  try {
    terminal.send(bracketed(pastedText));
    const editor = editorText(input);
    terminal.send("\r");
    const line = await waiting;
    assert.ok(line !== null);
    return { editor, line, content: await draft.compose(line) };
  } finally {
    input.close();
    await waiting;
  }
}

test("macOS terminal image paths and file URLs become real image attachments", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-image-paste-"));
  const imagePath = path.join(dir, "image with spaces.png");
  writeFileSync(imagePath, tinyPng);
  try {
    for (const pasted of [
      imagePath,
      `"${imagePath}"`,
      pathToFileURL(imagePath).href,
    ]) {
      const result = await submitPaste("darwin", pasted);
      assert.equal(result.editor, "[Image 1]");
      assert.equal(result.line, "[Image 1]");
      assert.ok(Array.isArray(result.content));
      assert.deepEqual(
        result.content.map((part) => part.kind),
        ["image"],
      );
      assert.equal(
        result.content[0]!.kind === "image" &&
          result.content[0]!.payload.kind === "inline"
          ? result.content[0]!.payload.data
          : undefined,
        tinyPng.toString("base64"),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linux and Windows keep image paths as text, including when macOS images are disabled", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-path-paste-"));
  const imagePath = path.join(dir, "pixel.png");
  writeFileSync(imagePath, tinyPng);
  try {
    for (const [platform, imagesEnabled] of [
      ["linux", true],
      ["win32", true],
      ["darwin", false],
    ] as const) {
      const result = await submitPaste(platform, imagePath, imagesEnabled);
      assert.equal(result.editor, imagePath);
      assert.equal(result.line, imagePath);
      assert.equal(result.content, imagePath);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("macOS leaves non-image, relative, and multiline pastes unchanged", async () => {
  for (const pasted of [
    "/tmp/notes.txt",
    "relative.png",
    "/tmp/first.png\n/tmp/second.png",
    "hello [Image 1]",
  ]) {
    const result = await submitPaste("darwin", pasted);
    assert.equal(result.editor, pasted);
    assert.equal(result.line, pasted);
    assert.equal(result.content, pasted);
  }
});

test("a failed macOS path read restores the editable pasted text", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-failed-image-paste-"));
  const missing = path.join(dir, "missing.png");
  const terminal = new FakeTerminal();
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {},
    terminal,
    "darwin",
  );
  const draft = new ImageDraft();
  const waiting = input.read(draft, "", true);
  try {
    terminal.send(bracketed(missing));
    assert.equal(editorText(input), "[Image 1]");
    await assert.rejects(draft.attachments("[Image 1]"), /ENOENT/);
    assert.equal(editorText(input), missing);
    const notice = (input as unknown as { notice: string }).notice;
    assert.match(notice, /^Image paste failed: /);
  } finally {
    input.close();
    await waiting;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed image paste preserves expanded multiline paste contents on submission", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-long-paste-"));
  const missing = path.join(dir, "missing.png");
  const terminal = new FakeTerminal();
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {},
    terminal,
    "darwin",
  );
  const draft = new ImageDraft();
  const waiting = input.read(draft, "", true);
  const lines = Array.from({ length: 12 }, (_, i) => `第${i + 1}行需求`);
  try {
    terminal.send("请总结");
    terminal.send(bracketed(lines.join("\r\n")));
    terminal.send(bracketed(missing));
    terminal.send("。谢谢");
    await assert.rejects(draft.attachments("[Image 1]"), /ENOENT/);
    terminal.send("\r");
    assert.equal(await waiting, `请总结${lines.join("\n")}${missing}。谢谢`);
  } finally {
    input.close();
    await waiting;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed image read after submission restores the original draft path", async () => {
  const dir = mkdtempSync(
    path.join(os.tmpdir(), "axiom-submitted-image-paste-"),
  );
  const missing = path.join(dir, "missing.png");
  const terminal = new FakeTerminal();
  const input = new InteractiveTerminal(
    new LiveOutput(),
    {},
    terminal,
    "darwin",
  );
  const draft = new ImageDraft();
  const waiting = input.read(draft, "", true);
  try {
    terminal.send(bracketed(missing));
    terminal.send("\r");
    const line = await waiting;
    assert.equal(line, "[Image 1]");
    await assert.rejects(draft.compose(line), /ENOENT/);
    assert.equal(draft.removeFailedMarkers(line), missing);
  } finally {
    input.close();
    await waiting;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("macOS clipboard reads fall back to one Finder file while other platforms do not", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-file-clipboard-"));
  const imagePath = path.join(dir, "pixel.png");
  writeFileSync(imagePath, tinyPng);
  let macFileReads = 0;
  let linuxFileReads = 0;
  const macClipboard: NativeClipboard = {
    getText: async () => null,
    getImage: async () => null,
    getFilePaths: async () => {
      macFileReads++;
      return [imagePath];
    },
  };
  const linuxClipboard: NativeClipboard = {
    getText: async () => null,
    getImage: async () => null,
    getFilePaths: async () => {
      linuxFileReads++;
      return [imagePath];
    },
  };
  try {
    const part = await readClipboardImage(macClipboard, "darwin");
    assert.equal(part.mimeType, "image/png");
    assert.equal(
      part.payload.kind === "inline" ? part.payload.data : undefined,
      tinyPng.toString("base64"),
    );
    assert.equal(macFileReads, 1);
    await assert.rejects(
      readClipboardImage(linuxClipboard, "linux"),
      /No image found/,
    );
    assert.equal(linuxFileReads, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
