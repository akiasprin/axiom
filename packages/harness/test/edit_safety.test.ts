import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry, type ToolContext } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import { createEditTool, performEdit } from "../src/tools/files/edit.ts";
import {
  InMemoryFileStateTracker,
  statFingerprint,
} from "../src/tools/files/file_state.ts";
import { fileRevHash } from "../src/tools/files/fs_utils.ts";
import { createReadTool } from "../src/tools/files/read.ts";
import { createWriteTool } from "../src/tools/files/write.ts";

function workspace() {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-edit-safety-")),
  );
  const fileState = new InMemoryFileStateTracker();
  const ctx: ToolContext = {
    connectedDirs: [root],
    tempDir: root,
    turn: 1,
    fileState,
  };
  return { root, fileState, ctx };
}

async function seedRead(paths: string[], ctx: ToolContext): Promise<void> {
  const maxBatch = 10;
  for (let i = 0; i < paths.length; i += maxBatch) {
    const result = await createReadTool().execute(
      {
        files: paths.slice(i, i + maxBatch).map((filePath) => ({
          path: filePath,
        })),
      },
      ctx,
    );
    assert.equal(result.isError, undefined, String(result.content));
  }
}

test("an old_text that also matches an overlapping occurrence is ambiguous", async () => {
  const { root, ctx } = workspace();
  try {
    const file = path.join(root, "overlap.txt");
    writeFileSync(file, "foo\nfoo\nfoo\n");
    await seedRead(["overlap.txt"], ctx);
    const result = await createEditTool().execute(
      {
        files: [
          {
            path: "overlap.txt",
            edits: [{ old_text: "foo\nfoo", new_text: "BAR" }],
          },
        ],
      },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.match(String(result.content), /matched 2 times .* lines 1, 2/);
    assert.doesNotMatch(String(result.content), /Hint:/);
    assert.equal(readFileSync(file, "utf8"), "foo\nfoo\nfoo\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("batch edit reports all invalid and overlapping hunks before a corrected retry", async () => {
  const { root, ctx } = workspace();
  try {
    const file = path.join(root, "batch.txt");
    const original =
      "start\r\nrepeat one\r\nrepeat two\r\nouter middle inner\r\ndrop me\r\n";
    writeFileSync(file, original);
    await seedRead(["batch.txt"], ctx);
    const registry = new ToolRegistry().register(createEditTool());
    const result = (
      await registry.execute(
        "edit",
        JSON.stringify({
          files: [
            {
              path: "batch.txt",
              edits: [
                { old_text: "start", new_text: "begin" },
                { old_text: "missing", new_text: "found" },
                { old_text: "repeat", new_text: "selected" },
                { old_text: "outer middle inner", new_text: "updated" },
                { old_text: "middle", new_text: "center" },
                { old_text: "inner", new_text: "inside" },
                { old_text: "drop me\n", new_text: "drop me\r\n" },
                { old_text: "start", new_text: "start" },
              ],
            },
          ],
        }),
        ctx,
      )
    ).result;
    assert.equal(result.isError, true);
    assert.match(
      String(result.content),
      /edit 2: 'old_text' was not found in 'batch\.txt'\.\nedit 3:/,
    );
    assert.match(
      String(result.content),
      /Hint: old_text did not match the file\. Correct it before retrying\. For larger changes, consider smaller edits in separate batches\./,
    );
    assert.match(
      String(result.content),
      /Edit 1 is valid against this revision\. Resend it unchanged with corrected edits 2-8\./,
    );
    assert.match(
      String(result.content),
      /edit 3: .*matched 2 times.*lines 2, 3/,
    );
    assert.match(
      String(result.content),
      /edit 7 has no change after line-ending normalization/,
    );
    assert.match(
      String(result.content),
      /edit 8 requires distinct old_text and new_text/,
    );
    assert.match(String(result.content), /overlap.*edits 4, 5, 6/);
    assert.match(String(result.content), /No changes were made/);
    assert.equal(readFileSync(file, "utf8"), original);

    const retry = (
      await registry.execute(
        "edit",
        JSON.stringify({
          files: [
            {
              path: "batch.txt",
              edits: [
                { old_text: "start", new_text: "begin" },
                { old_text: "repeat one", new_text: "selected one" },
                {
                  old_text: "outer middle inner",
                  new_text: "outer center inside",
                },
                { old_text: "drop me\n", new_text: "" },
              ],
            },
          ],
        }),
        ctx,
      )
    ).result;
    assert.equal(retry.isError, undefined, String(retry.content));
    assert.equal(
      readFileSync(file, "utf8"),
      "begin\r\nselected one\r\nrepeat two\r\nouter center inside\r\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("edit requires files and nested edits and accepts legacy optional nulls", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "strict.txt");
  const initial = "alpha\nbeta\n";
  writeFileSync(file, initial);
  await seedRead(["strict.txt"], ctx);
  const registry = new ToolRegistry().register(createEditTool());
  const [definition] = registry.getDefinitions();
  assert.equal(definition?.strict, false);
  assert.deepEqual(definition.parameters.required, ["files"]);
  const target = { path: "strict.txt" };
  const replacement = { old_text: "alpha\n", new_text: "", replace_all: null };
  const request = { ...target, edits: [replacement] };
  for (const [args, error] of [
    [{ ...target, old_text: "alpha", new_text: "ALPHA" }, /files is required/],
    [{ files: [] }, /files needs at least 1/],
    [{ files: [request], ...target }, /path is not allowed/],
    [
      { files: [{ ...target, old_text: "alpha", new_text: "ALPHA" }] },
      /edits is required/,
    ],
    [{ files: [{ ...target, edits: [] }] }, /edits needs at least 1/],
    [{ files: [{ ...request, old_text: null }] }, /old_text is not allowed/],
    [
      {
        files: [
          { ...target, edits: [{ ...replacement, new_text_excess: null }] },
        ],
      },
      /new_text_excess is not allowed/,
    ],
  ] as const) {
    const { result } = await registry.execute(
      "edit",
      JSON.stringify(args),
      ctx,
    );
    assert.equal(result.isError, true);
    assert.match(String(result.content), error);
    assert.equal(readFileSync(file, "utf8"), initial);
  }
  const { result } = await registry.execute(
    "edit",
    JSON.stringify({ files: [request], logical_change: null }),
    ctx,
  );
  assert.equal(result.isError, undefined, String(result.content));
  assert.equal(readFileSync(file, "utf8"), "beta\n");
});

test("replace_all replaces leftmost non-overlapping occurrences", async () => {
  const { root, ctx } = workspace();
  try {
    const file = path.join(root, "runs.txt");
    writeFileSync(file, "aaaaa\n");
    await seedRead(["runs.txt"], ctx);
    const result = await createEditTool().execute(
      {
        files: [
          {
            path: "runs.txt",
            edits: [{ old_text: "aa", new_text: "X", replace_all: true }],
          },
        ],
      },
      ctx,
    );
    assert.equal(result.isError, undefined, String(result.content));
    assert.equal(readFileSync(file, "utf8"), "XXa\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("edit updates more than four files and previews context using the new line numbers", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = new ToolRegistry().register(createEditTool());
  const before = "one\ntwo\nfirst\nfour\nfive\nsix\nsecond\neight\nnine\n";
  const after =
    "one\ntwo\nFIRST\nextra\nfour\nfive\nsix\nSECOND\neight\nnine\n";
  const files = Array.from({ length: 5 }, (_, i) => {
    const filename = `file-${i}.txt`;
    writeFileSync(path.join(root, filename), before);
    return {
      path: filename,
      edits: [
        { old_text: "first", new_text: "FIRST\nextra" },
        { old_text: "second", new_text: "SECOND" },
      ],
    };
  });
  await seedRead(
    files.map((file) => file.path),
    ctx,
  );

  const mixed = (
    await registry.execute(
      "edit",
      JSON.stringify({ files, path: files[0]!.path }),
      ctx,
    )
  ).result;
  assert.equal(mixed.isError, true);
  assert.match(String(mixed.content), /path is not allowed/);
  assert.equal(readFileSync(path.join(root, files[0]!.path), "utf8"), before);

  const { result } = await registry.execute(
    "edit",
    JSON.stringify({ files }),
    ctx,
  );
  assert.equal(result.isError, undefined, String(result.content));
  assert.equal(result.truncated, false);
  assert.match(String(result.content), /Edited 5 of 5 files/);
  assert.match(
    String(result.content),
    /lines 1-10 of 11 \| revision=[A-Za-z0-9_-]{16} \| format=raw\]\none\ntwo\nFIRST\nextra\nfour\nfive\nsix\nSECOND\neight\nnine\n/,
  );
  assert.deepEqual(
    (
      result.meta?.files as Array<{
        path: string;
        status: string;
        revision: string;
      }>
    ).map(({ path, status, revision }) => [path, status, revision]),
    files.map((file) => [file.path, "edited", fileRevHash(after)]),
  );
  for (const file of files)
    assert.equal(readFileSync(path.join(root, file.path), "utf8"), after);
});

test("edit keeps whitespace in raw context and labels a shortened line separately", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = "source.txt";
  const max = toolDefaults.edit.maxPreviewLineChars;
  const longLine = "x".repeat(max + 20);
  const before = `\told  \r\n${longLine}\r\n    last  `;
  const after = `\tnew  \r\n${longLine}\r\n    last  `;
  writeFileSync(path.join(root, file), before);
  await seedRead([file], ctx);
  const result = await createEditTool().execute(
    {
      files: [
        {
          path: file,
          edits: [{ old_text: "old", new_text: "new" }],
        },
      ],
    },
    ctx,
  );
  const revision = fileRevHash(after);
  assert.equal(result.isError, undefined, String(result.content));
  assert.equal(
    (result.meta?.files as { revision: string }[])[0]?.revision,
    revision,
  );
  const context = String(result.content).split("After edit:\n")[1];
  assert.equal(
    context,
    [
      `[file: ${file} | lines 1-1 of 3 | revision=${revision} | format=raw]`,
      "\tnew  \r\n",
      `[file: ${file} | lines 2-2 of 3 | revision=${revision} | format=raw]`,
      longLine.slice(0, max),
      "… (line 2 shortened; use read for the full line)",
      `[file: ${file} | lines 3-3 of 3 | revision=${revision} | format=raw]`,
      "    last  ",
    ].join("\n"),
  );
  assert.equal(readFileSync(path.join(root, file), "utf8"), after);
});

test("edit reports each file's outcome and a retry only needs to include the stale file", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = new ToolRegistry().register(createEditTool());
  writeFileSync(path.join(root, "good.txt"), "before\n");
  writeFileSync(path.join(root, "stale.txt"), "before\n");
  await seedRead(["good.txt", "stale.txt"], ctx);
  writeFileSync(path.join(root, "stale.txt"), "before\nnew context\n");
  const change = {
    edits: [{ old_text: "before", new_text: "after" }],
  };
  const files = [
    { path: "stale.txt", ...change },
    { path: "good.txt", ...change },
  ];
  const { result } = await registry.execute(
    "edit",
    JSON.stringify({ files }),
    ctx,
  );
  assert.equal(result.isError, true);
  assert.match(
    String(result.content),
    /Edited 1 of 2 files \(1 failed, 0 skipped\)/,
  );
  assert.match(
    String(result.content),
    /\[file: stale\.txt\]\nSTALE_FILE:[\s\S]*Edited good\.txt/,
  );
  const statuses = result.meta?.files as Array<{
    status: string;
    code?: string;
  }>;
  assert.deepEqual(
    statuses.map((item) => [item.status, item.code]),
    [
      ["failed", "STALE_FILE"],
      ["edited", undefined],
    ],
  );
  assert.equal(
    readFileSync(path.join(root, "stale.txt"), "utf8"),
    "before\nnew context\n",
  );
  await seedRead(["stale.txt"], ctx);
  const retry = (
    await registry.execute(
      "edit",
      JSON.stringify({
        files: [files[0]],
      }),
      ctx,
    )
  ).result;
  assert.equal(retry.isError, undefined);
  assert.equal(
    readFileSync(path.join(root, "stale.txt"), "utf8"),
    "after\nnew context\n",
  );
  assert.equal(readFileSync(path.join(root, "good.txt"), "utf8"), "after\n");
});

test("edit rejects a repeated canonical file before writing any batch entries", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, "target.txt"), "before\n");
  symlinkSync("target.txt", path.join(root, "alias.txt"));
  await seedRead(["target.txt"], ctx);
  const replacement = {
    edits: [{ old_text: "before", new_text: "after" }],
  };
  const result = await createEditTool().execute(
    {
      files: [
        { path: "target.txt", ...replacement },
        { path: "alias.txt", ...replacement },
      ],
    },
    ctx,
  );
  assert.equal(result.isError, true);
  assert.match(String(result.content), /distinct targets/);
  assert.equal(readFileSync(path.join(root, "target.txt"), "utf8"), "before\n");
});

test("edit rejects oversized files and FIFOs before checking the revision", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const large = path.join(root, "large.txt");
  writeFileSync(large, "before\n");
  truncateSync(large, toolDefaults.read.maxFileBytes + 1);
  execFileSync("mkfifo", [path.join(root, "pipe")]);
  const edit = createEditTool();
  for (const [file, message] of [
    ["large.txt", /exceeding the .* edit safety limit/],
    ["pipe", /is not a regular file/],
  ] as const) {
    const result = await edit.execute(
      {
        files: [
          {
            path: file,
            edits: [{ old_text: "before", new_text: "after" }],
          },
        ],
      },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.match(String(result.content), message);
  }
});

test("edit measures output in UTF-8 bytes and can re-edit a file at the limit", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "target.txt");
  const maxBytes = toolDefaults.read.maxFileBytes;
  const tail = `\n${"x".repeat(maxBytes - 3)}`;
  const original = `a${tail}`;
  writeFileSync(target, original);
  await seedRead(["target.txt"], ctx);
  const edit = createEditTool();
  const change = {
    path: "target.txt",
  };

  for (const new_text of ["abcd", "界"]) {
    const result = await edit.execute(
      { files: [{ ...change, edits: [{ old_text: "a", new_text }] }] },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.match(
      String(result.content),
      /would exceed the .* edit safety limit/,
    );
  }
  assert.equal(readFileSync(target, "utf8"), original);

  const atLimit = await edit.execute(
    { files: [{ ...change, edits: [{ old_text: "a", new_text: "é" }] }] },
    ctx,
  );
  assert.equal(atLimit.isError, undefined, String(atLimit.content));
  const committed = readFileSync(target);
  assert.equal(committed.length, maxBytes);
  assert.equal(committed.toString("utf8"), `é${tail}`);
  const revision = fileRevHash(committed);
  assert.equal(
    (atLimit.meta?.files as Array<{ revision: string }>)[0]?.revision,
    revision,
  );

  const restored = await edit.execute(
    {
      files: [
        {
          ...change,
          edits: [{ old_text: "é", new_text: "a" }],
        },
      ],
    },
    ctx,
  );
  assert.equal(restored.isError, undefined, String(restored.content));
  assert.equal(readFileSync(target, "utf8"), original);
});

test("edit verifies revisions across multiple read chunks", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "target.txt");
  const prefix = "unchanged line\n".repeat(10_000);
  writeFileSync(target, `${prefix}before\n`);
  await seedRead(["target.txt"], ctx);
  const result = await createEditTool().execute(
    {
      files: [
        {
          path: "target.txt",
          edits: [{ old_text: "before", new_text: "after" }],
        },
      ],
    },
    ctx,
  );
  assert.equal(result.isError, undefined, String(result.content));
  assert.equal(readFileSync(target, "utf8"), `${prefix}after\n`);
  assert.equal(
    (result.meta?.files as Array<{ revision: string }>)[0]?.revision,
    fileRevHash(`${prefix}after\n`),
  );
});

test("edit rejects a symlink swapped in before the commit check, even with identical content", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "target.txt");
  const other = path.join(root, "other.txt");
  writeFileSync(target, "before\n");
  writeFileSync(other, "before\n");

  const handle = await open(target, "r");
  const prototype: Pick<FileHandle, "sync"> = Object.getPrototypeOf(handle);
  const sync = prototype.sync;
  await handle.close();
  const hook = t.mock.method(
    prototype,
    "sync",
    async function (this: FileHandle) {
      await sync.call(this);
      // The staged file has been written, and the pre-commit check comes next.
      rmSync(target);
      symlinkSync(other, target);
    },
  );
  const result = await performEdit(
    {
      path: "target.txt",
      edits: [{ old_text: "before", new_text: "after" }],
    },
    ctx,
    target,
    { hash: fileRevHash("before\n"), source: "read", canOverwrite: true },
  );
  assert.equal(hook.mock.callCount(), 1);
  assert.equal(result.meta?.code, "STALE_FILE");
  assert.equal(realpathSync(target), other);
  assert.equal(readFileSync(other, "utf8"), "before\n");
  assert.deepEqual(readdirSync(root).sort(), ["other.txt", "target.txt"]);
});

test("edit refuses a non-UTF-8 file instead of replacing its other bytes", async () => {
  const { root, fileState, ctx } = workspace();
  try {
    const file = path.join(root, "gbk.c");
    // "// 你好" in GBK, then an ASCII line the model wants to change.
    const original = Buffer.concat([
      Buffer.from("// "),
      Buffer.from([0xc4, 0xe3, 0xba, 0xc3]),
      Buffer.from("\nint x = 1;\n"),
    ]);
    writeFileSync(file, original);
    fileState.record(file, {
      ...statFingerprint(lstatSync(file, { bigint: true })),
      hash: fileRevHash(original),
      source: "read",
      canOverwrite: true,
    });
    const result = await createEditTool().execute(
      {
        files: [
          {
            path: "gbk.c",
            edits: [{ old_text: "int x = 1;", new_text: "int x = 2;" }],
          },
        ],
      },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.match(String(result.content), /not valid UTF-8/);
    assert.deepEqual(readFileSync(file), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write and edit refuse Git metadata in any letter case", async () => {
  const { root, ctx } = workspace();
  try {
    mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
    mkdirSync(path.join(root, "vendor", "lib", ".git"), { recursive: true });
    const config = path.join(root, ".git", "config");
    writeFileSync(config, "[core]\n");
    for (const target of [
      ".git/config",
      ".GIT/hooks/pre-commit",
      "vendor/lib/.git/config",
    ]) {
      const result = await createWriteTool().execute(
        { path: target, content: "[core]\n\tfsmonitor = touch /tmp/pwned\n" },
        ctx,
      );
      assert.equal(result.isError, true, target);
      assert.match(String(result.content), /Git metadata/);
    }
    const edit = await createEditTool().execute(
      {
        files: [
          {
            path: ".git/config",
            edits: [
              { old_text: "[core]", new_text: "[core]\n\thooksPath = x" },
            ],
          },
        ],
      },
      ctx,
    );
    assert.equal(edit.isError, true);
    assert.equal(readFileSync(config, "utf8"), "[core]\n");
    const ordinary = await createWriteTool().execute(
      { path: "src/gitignore-notes.txt", content: ".git is ignored\n" },
      ctx,
    );
    assert.equal(ordinary.isError, undefined, String(ordinary.content));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("edit keeps each untouched line's own ending in a mixed CRLF/LF file", async () => {
  const { root, ctx } = workspace();
  try {
    const file = path.join(root, "mixed.txt");
    const original = "a\r\nb\nc\r\nd\n";
    writeFileSync(file, original);
    await seedRead(["mixed.txt"], ctx);
    const single = await createEditTool().execute(
      {
        files: [
          {
            path: "mixed.txt",
            edits: [{ old_text: "b\nc", new_text: "B\nC" }],
          },
        ],
      },
      ctx,
    );
    assert.equal(single.isError, undefined, String(single.content));
    // The replaced span used LF, so its new text does too; the other lines are byte-identical.
    assert.equal(readFileSync(file, "utf8"), "a\r\nB\nC\r\nd\n");

    const crlfFile = path.join(root, "crlf.txt");
    writeFileSync(crlfFile, "one\r\ntwo\r\nthree\r\n");
    await seedRead(["crlf.txt"], ctx);
    const multi = await createEditTool().execute(
      {
        files: [
          {
            path: "crlf.txt",
            edits: [{ old_text: "two", new_text: "two\nand a half" }],
          },
        ],
      },
      ctx,
    );
    assert.equal(multi.isError, undefined, String(multi.content));
    assert.equal(
      readFileSync(crlfFile, "utf8"),
      "one\r\ntwo\r\nand a half\r\nthree\r\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("read fits a page to the output limit instead of losing lines in the middle", async () => {
  const { root, ctx } = workspace();
  try {
    const tool = createReadTool();
    const file = "wide.txt";
    const lineCount = 650;
    writeFileSync(
      path.join(root, file),
      Array.from(
        { length: lineCount },
        (_, i) => `line ${i + 1} ${"x".repeat(300)}`,
      ).join("\n"),
    );
    const page = await tool.execute({ files: [{ path: file }] }, ctx);
    const text = String(page.content);
    const fileBudget = toolDefaults.read.maxBatchOutputChars;
    assert.ok(text.length <= fileBudget, `page has ${text.length} characters`);
    const end = (page.meta?.files as Array<{ endLine: number }>)[0]!.endLine;
    assert.ok(end > 50 && end < lineCount, `page ends at line ${end}`);
    for (const line of [1, Math.floor(end / 2), end])
      assert.match(text, new RegExp(`\\nline ${line} `));
    assert.match(
      text,
      new RegExp(
        `page shortened to fit the output limit; set offset=${end + 1} in this file's entry\\)$`,
      ),
    );

    const next = await tool.execute(
      { files: [{ path: file, offset: end + 1 }] },
      ctx,
    );
    assert.match(String(next.content), new RegExp(`\\nline ${end + 1} `));
    assert.match(String(next.content), new RegExp(`\\nline ${lineCount} `));
    assert.equal(next.truncated, undefined);

    const minified = "minified.js";
    const minifiedArgs = { files: [{ path: minified }] };
    writeFileSync(path.join(root, minified), "a");
    const baseline = await tool.execute(minifiedArgs, ctx);
    const exactLine = "a".repeat(
      fileBudget - String(baseline.content).length + 1,
    );
    writeFileSync(path.join(root, minified), exactLine);
    const exact = await tool.execute(minifiedArgs, ctx);
    assert.equal(String(exact.content).length, fileBudget);
    assert.ok(String(exact.content).endsWith(exactLine));
    assert.equal(exact.truncated, undefined);

    writeFileSync(path.join(root, minified), `${exactLine}END\nnext();\n`);
    const long = await tool.execute(minifiedArgs, ctx);
    assert.ok(String(long.content).length <= fileBudget);
    assert.match(
      String(long.content),
      /\n… \[line 1 truncated: \d+ more characters not shown\]/,
    );
    assert.equal(
      (long.meta?.files as Array<{ clippedLine: number }>)[0]?.clippedLine,
      1,
    );
    assert.match(String(long.content), /set offset=2 in this file's entry\)$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSafePath allows leading double-dot names inside root and git_change canonicalizes connectedDirs", async (t) => {
  const { root, ctx } = workspace();
  const linkDir = path.join(
    os.tmpdir(),
    `axiom-link-${process.pid}-${Date.now()}`,
  );
  symlinkSync(root, linkDir);
  t.after(() => {
    rmSync(linkDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  const wrote = await createWriteTool().execute(
    { path: "..env", content: "KEY=1\n" },
    ctx,
  );
  assert.equal(wrote.isError, undefined, String(wrote.content));
  const read = await createReadTool().execute(
    { files: [{ path: "..env" }] },
    ctx,
  );
  assert.equal(read.isError, undefined, String(read.content));
  assert.match(String(read.content), /\nKEY=1\n$/);

  const { createGitChangeTool } =
    await import("../src/tools/control/git_change.ts");
  let receivedRepo = "";
  const gitTool = createGitChangeTool(async (change) => {
    receivedRepo = change.repository;
    return { applied: true, message: "ok" };
  });
  const gitRes = await gitTool.execute(
    {
      action: "set_config",
      key: "user.name",
      value: "Axiom",
      justification: "Set git user name",
    },
    { connectedDirs: [linkDir], tempDir: root, turn: 1 },
  );
  assert.equal(gitRes.isError, undefined, String(gitRes.content));
  assert.equal(receivedRepo, realpathSync.native(root));
});

test("write rejects directories and oversized payloads", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "subdir"));

  const dirResult = await createWriteTool().execute(
    { path: "subdir", content: "hello" },
    ctx,
  );
  assert.equal(dirResult.isError, true);
  assert.match(String(dirResult.content), /is a directory/);

  const oversized = await createWriteTool().execute(
    {
      path: "huge.txt",
      content: "a".repeat(toolDefaults.read.maxFileBytes + 1),
    },
    ctx,
  );
  assert.equal(oversized.isError, true);
  assert.match(String(oversized.content), /write safety limit/);
});

test("edit enforces maxBatchFiles and preserves every file's revision under truncation", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = new ToolRegistry().register(createEditTool());

  const tooMany = Array.from(
    { length: toolDefaults.edit.maxBatchFiles + 1 },
    (_, i) => ({
      path: `f-${i}.txt`,
      edits: [{ old_text: "a", new_text: "b" }],
    }),
  );
  const rejected = (
    await registry.execute("edit", JSON.stringify({ files: tooMany }), ctx)
  ).result;
  assert.equal(rejected.isError, true);
  assert.match(
    String(rejected.content),
    new RegExp(`at most ${toolDefaults.edit.maxBatchFiles}`),
  );

  const longBlock = Array.from(
    { length: 35 },
    (_, i) => `row-${i}-${"x".repeat(120)}`,
  ).join("\n");
  const updatedBlock = longBlock.replaceAll("row-", "new-");
  const files = Array.from({ length: 12 }, (_, i) => {
    const filename = `batch-${i}.txt`;
    writeFileSync(path.join(root, filename), `${longBlock}\n`);
    return {
      path: filename,
      edits: [{ old_text: longBlock, new_text: updatedBlock }],
    };
  });
  await seedRead(
    files.map((file) => file.path),
    ctx,
  );
  const result = await createEditTool().execute({ files }, ctx);
  assert.equal(result.isError, undefined, String(result.content));
  const expectedRevision = fileRevHash(`${updatedBlock}\n`);
  const content = String(result.content);
  for (const file of files) {
    assert.match(
      content,
      new RegExp(`Edited ${file.path} .*\\| revision=${expectedRevision}:`),
    );
  }
});

test("partial multi-file edit lists committed and failed paths and scopes per-file failure wording", async (t) => {
  const { root, ctx } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, "ok.txt"), "hello world\n");
  writeFileSync(path.join(root, "bad.txt"), "alpha beta\n");
  await seedRead(["ok.txt", "bad.txt"], ctx);

  const result = await createEditTool().execute(
    {
      files: [
        {
          path: "ok.txt",
          edits: [{ old_text: "world", new_text: "axiom" }],
        },
        {
          path: "bad.txt",
          edits: [{ old_text: "missing-snippet", new_text: "replacement" }],
        },
      ],
    },
    ctx,
  );
  assert.equal(result.isError, true);
  const text = String(result.content);
  assert.match(text, /Edited 1 of 2 files \(1 failed, 0 skipped\)\./);
  assert.match(text, /Committed \(do not resend\): ok\.txt/);
  assert.match(text, /Failed \(retry only these\): bad\.txt/);
  assert.match(text, /No changes were made to this file\./);
  assert.equal(
    readFileSync(path.join(root, "ok.txt"), "utf8"),
    "hello axiom\n",
  );
  assert.equal(
    readFileSync(path.join(root, "bad.txt"), "utf8"),
    "alpha beta\n",
  );
});
