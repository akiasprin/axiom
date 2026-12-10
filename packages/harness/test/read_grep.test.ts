import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { ToolRegistry } from "@axiom/core";
import { toolDefaults } from "@axiom/settings";
import { createGrepTool, type GrepArgs } from "../src/tools/files/grep.ts";
import {
  InMemoryFileStateTracker,
  registerUniversalTools,
} from "../src/tools/index.ts";

test("read defaults to whole files and supports batch multi-file and range reads", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-read-batch-"));
  const scratchDir = mkdtempSync(path.join(os.tmpdir(), "axiom-read-scratch-"));
  try {
    const registry = registerUniversalTools(new ToolRegistry(), {
      permission: "read-write",
    });
    const ctx = { connectedDirs: [tmpDir], tempDir: scratchDir, turn: 1 };

    const bigLines = Array.from(
      { length: toolDefaults.read.maxLineLimit + 500 },
      (_, i) => `row_${i + 1}`,
    );
    writeFileSync(path.join(tmpDir, "big.txt"), bigLines.join("\n"));
    const single = await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: "big.txt" }] }),
      ctx,
    );
    assert.equal(single.result.isError, undefined);
    assert.equal(
      (single.result.meta?.files as Array<{ endLine: number }>)[0]?.endLine,
      bigLines.length,
    );
    assert.equal(single.result.truncated, false);
    assert.ok(String(single.result.content).endsWith(`\n${bigLines.at(-1)}`));

    const explicit = await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: "big.txt", limit: 600 }] }),
      ctx,
    );
    assert.equal(explicit.result.isError, undefined);
    const explicitMeta = (
      explicit.result.meta?.files as Array<{
        endLine: number;
        shortened?: boolean;
        hasMoreLines?: boolean;
      }>
    )[0];
    assert.equal(explicitMeta?.endLine, 600);
    assert.equal(explicitMeta?.shortened, false);
    assert.equal(explicitMeta?.hasMoreLines, true);
    assert.equal(explicit.result.truncated, true);
    assert.equal(explicit.result.meta?.outputTruncated, false);
    assert.match(String(explicit.result.content), /set offset=601/);

    const tail = await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: "big.txt", offset: 2, limit: null }] }),
      ctx,
    );
    assert.equal(tail.result.truncated, false);
    assert.match(
      String(tail.result.content),
      new RegExp(`lines 2-${bigLines.length} of ${bigLines.length}`),
    );

    // 2. Batch read across multiple files and multiple ranges of the same file.
    writeFileSync(
      path.join(tmpDir, "a.ts"),
      "export const a = 1;\nexport const b = 2;\n",
    );
    writeFileSync(path.join(tmpDir, "b.ts"), "export const c = 3;\n");
    const batch = await registry.execute(
      "read",
      JSON.stringify({
        files: [
          { path: "a.ts" },
          { path: "big.txt", offset: 648, limit: 3 },
          { path: "b.ts" },
        ],
      }),
      ctx,
    );
    assert.equal(batch.result.isError, undefined);
    const content = String(batch.result.content);
    assert.match(
      content,
      /\[file: a\.ts \| lines 1-3 of 3 \| revision=[A-Za-z0-9_-]{16} \| format=raw\]/,
    );
    assert.match(
      content,
      /lines 648-650 of \d+ \| revision=[^\s]+ \| format=raw\]\nrow_648\nrow_649\nrow_650\n/,
    );
    assert.match(
      content,
      /\[file: b\.ts \| lines 1-2 of 2 \| revision=[A-Za-z0-9_-]{16} \| format=raw\]/,
    );
    assert.equal(Array.isArray(batch.result.meta?.files), true);
    assert.equal((batch.result.meta?.files as unknown[]).length, 3);

    // Small files leave their unused share for larger files in the batch.
    const largeLines = Array.from(
      { length: 900 },
      (_, i) => `L${i + 1}: ${"z".repeat(120)}`,
    );
    writeFileSync(path.join(tmpDir, "large1.ts"), largeLines.join("\n"));
    writeFileSync(
      path.join(tmpDir, "large2.ts"),
      largeLines.slice(0, 200).join("\n"),
    );
    const dynamicBatch = await registry.execute(
      "read",
      JSON.stringify({
        files: [
          { path: "a.ts" },
          { path: "b.ts" },
          { path: "large1.ts" },
          { path: "large2.ts" },
        ],
      }),
      ctx,
    );
    assert.equal(dynamicBatch.result.isError, undefined);
    assert.equal(dynamicBatch.result.truncated, false);
    assert.deepEqual(
      (dynamicBatch.result.meta?.files as Array<{ endLine: number }>).map(
        (file) => file.endLine,
      ),
      [3, 2, 900, 200],
    );
    assert.ok(
      String(dynamicBatch.result.content).length <=
        toolDefaults.read.maxBatchOutputChars,
    );

    // 3. Partial failure in batch still returns valid files without failing the entire call.
    const partial = await registry.execute(
      "read",
      JSON.stringify({
        files: [{ path: "a.ts" }, { path: "does-not-exist.ts" }],
      }),
      ctx,
    );
    assert.equal(partial.result.isError, undefined);
    assert.match(String(partial.result.content), /export const a = 1;/);
    assert.match(
      String(partial.result.content),
      /\[file: does-not-exist\.ts \| ERROR:/,
    );

    // 4. All-failed batch sets isError=true.
    const allFail = await registry.execute(
      "read",
      JSON.stringify({
        files: [{ path: "missing1.ts" }, { path: "../../etc/passwd" }],
      }),
      ctx,
    );
    assert.equal(allFail.result.isError, true);

    for (const [args, message] of [
      [{ path: "a.ts" }, /files is required/],
      [{ files: [] }, /files needs at least 1/],
      [{ files: [{ path: "b.ts" }], path: "a.ts" }, /path is not allowed/],
      [{ files: [{ path: "b.ts" }], offset: 1 }, /offset is not allowed/],
      [{ files: [{ path: "b.ts" }], limit: 1 }, /limit is not allowed/],
      [
        {
          files: [
            { path: "big.txt", limit: toolDefaults.read.maxLineLimit + 1 },
          ],
        },
        /limit must be at most/,
      ],
    ] as const) {
      const invalid = await registry.execute("read", JSON.stringify(args), ctx);
      assert.equal(invalid.result.isError, true);
      assert.match(String(invalid.result.content), message);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(scratchDir, { recursive: true, force: true });
  }
});

test("read returns exact source for edit and keeps line numbers in the header", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-read-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = registerUniversalTools(new ToolRegistry(), {
    permission: "read-write",
  });
  const ctx = {
    connectedDirs: [root],
    tempDir: root,
    turn: 1,
    fileState: new InMemoryFileStateTracker(),
  };
  const file = "source.txt";
  const source = "\t  first  \r\n42: literal\n\r\nlast";
  writeFileSync(path.join(root, file), source);
  const { result } = await registry.execute(
    "read",
    JSON.stringify({
      files: [{ path: file }, { path: file, offset: 2, limit: 2 }],
    }),
    ctx,
  );
  const [full, range] = result.meta?.files as {
    revision: string;
    startLine: number;
    endLine: number;
  }[];
  assert.ok(full && range);
  assert.equal(range.startLine, 2);
  assert.equal(range.endLine, 3);
  const fullHeader = `[file: ${file} | lines 1-4 of 4 | revision=${full.revision} | format=raw]\n`;
  const rangeHeader = `[file: ${file} | lines 2-3 of 4 | revision=${full.revision} | format=raw]\n`;
  const rangeText = "42: literal\n\r\n";
  const footer = "\n... (1 more lines; set offset=4 in this file's entry)";
  const text = String(result.content);
  assert.equal(
    text,
    `${fullHeader}${source}\n\n${rangeHeader}${rangeText}${footer}`,
  );

  const oldText = text.slice(fullHeader.length, text.indexOf(rangeHeader) - 2);
  const { result: edited } = await registry.execute(
    "edit",
    JSON.stringify({
      files: [
        {
          path: file,
          edits: [{ old_text: oldText, new_text: "edited" }],
        },
      ],
    }),
    ctx,
  );
  assert.equal(edited.isError, undefined, String(edited.content));
  assert.equal(readFileSync(path.join(root, file), "utf8"), "edited");
});

test("read keeps successful pages and per-file errors within the batch budget", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-read-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = registerUniversalTools(new ToolRegistry(), {
    permission: "read-only",
  });
  const ctx = { connectedDirs: [root], tempDir: root, turn: 1 };
  writeFileSync(path.join(root, "valid.txt"), "preserve this result");

  const missing = Array.from(
    { length: toolDefaults.read.maxBatchItems - 1 },
    (_, index) => ({
      path: `missing-${index}-${"x".repeat(toolDefaults.read.maxBatchOutputChars / 5)}.txt`,
    }),
  );
  const files = [
    ...missing.slice(0, 4),
    { path: "valid.txt" },
    ...missing.slice(4),
  ];
  const { result } = await registry.execute(
    "read",
    JSON.stringify({ files }),
    ctx,
  );

  const content = String(result.content);
  assert.equal(result.isError, undefined);
  assert.equal(result.truncated, true);
  assert.equal(result.meta?.outputTruncated, true);
  assert.ok(content.length <= toolDefaults.read.maxBatchOutputChars);
  assert.equal([...content.matchAll(/\| ERROR:/g)].length, missing.length);
  assert.match(content, /\[file: valid\.txt[^\n]+\npreserve this result/);
  assert.ok(
    content.indexOf("missing-3-") < content.indexOf("[file: valid.txt"),
  );
  assert.ok(
    content.indexOf("[file: valid.txt") < content.indexOf("missing-4-"),
  );
});

test("grep searches with literal/regex/glob/context, does not authorize edits, and respects boundaries", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-grep-"));
  const otherDir = mkdtempSync(path.join(os.tmpdir(), "axiom-grep-other-"));
  const scratchDir = mkdtempSync(path.join(os.tmpdir(), "axiom-grep-scratch-"));
  try {
    const registry = registerUniversalTools(new ToolRegistry(), {
      permission: "read-write",
    });
    assert.equal(registry.isParallelSafe("grep"), true);
    const ctx = {
      connectedDirs: [tmpDir],
      tempDir: scratchDir,
      turn: 1,
      fileState: new InMemoryFileStateTracker(),
    };

    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    mkdirSync(path.join(tmpDir, "node_modules/pkg"), { recursive: true });
    mkdirSync(path.join(tmpDir, ".hidden"), { recursive: true });

    writeFileSync(
      path.join(tmpDir, "src/alpha.ts"),
      [
        "export function greet(name: string) {",
        "  const prefix = 'Hello';",
        "  return `${prefix}, ${name}!`;",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      path.join(tmpDir, "src/beta.md"),
      "Documentation about greet and HELLO.\n",
    );
    writeFileSync(
      path.join(tmpDir, "node_modules/pkg/ignored.ts"),
      "const greet = 'ignored';\n",
    );
    writeFileSync(
      path.join(tmpDir, ".hidden/secret.ts"),
      "const greet = 'hidden';\n",
    );
    writeFileSync(
      path.join(tmpDir, "src/bin.dat"),
      Buffer.from([0x00, 0x01, ...Buffer.from("greet")]),
    );
    writeFileSync(
      path.join(otherDir, "outside.ts"),
      "const greet = 'outside';\n",
    );
    symlinkSync(
      path.join(otherDir, "outside.ts"),
      path.join(tmpDir, "src/outside-link.ts"),
    );

    // 1. Literal search skips node_modules, dotfiles, binary files, and symlinks; omits file revision.
    const res = await registry.execute(
      "grep",
      JSON.stringify({
        patterns: ["greet"],
        context_lines: 1,
      }),
      ctx,
    );
    assert.equal(res.result.isError, undefined);
    const out = String(res.result.content);
    assert.match(out, /\[file: src\/alpha\.ts\]/);
    assert.match(out, /1: export function greet\(name: string\) \{/);
    assert.match(out, /2-   const prefix = 'Hello';/);
    assert.match(out, /src\/beta\.md/);
    assert.doesNotMatch(out, /node_modules|secret\.ts|bin\.dat|outside/);

    const filesMeta = res.result.meta?.files as Array<{
      path: string;
      matches: number;
    }>;
    const alphaMeta = filesMeta.find((f) => f.path === "src/alpha.ts");
    assert.equal(alphaMeta?.matches, 1);
    assert.equal("revision" in (alphaMeta ?? {}), false);

    // grep alone does not authorize edit; read must precede edit.
    const unreadEdit = await registry.execute(
      "edit",
      JSON.stringify({
        files: [
          {
            path: "src/alpha.ts",
            edits: [
              {
                old_text: "const prefix = 'Hello';",
                new_text: "const prefix = 'Hi';",
              },
            ],
          },
        ],
      }),
      ctx,
    );
    assert.equal(unreadEdit.result.isError, true);
    assert.equal(
      (unreadEdit.result.meta?.files as Array<{ code?: string }>)[0]?.code,
      "UNREAD_FILE",
    );
    await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: "src/alpha.ts" }] }),
      ctx,
    );
    const edited = await registry.execute(
      "edit",
      JSON.stringify({
        files: [
          {
            path: "src/alpha.ts",
            edits: [
              {
                old_text: "const prefix = 'Hello';",
                new_text: "const prefix = 'Hi';",
              },
            ],
          },
        ],
      }),
      ctx,
    );
    assert.equal(edited.result.isError, undefined);
    assert.match(
      readFileSync(path.join(tmpDir, "src/alpha.ts"), "utf8"),
      /const prefix = 'Hi';/,
    );

    // 2. Glob filter + case-insensitive regex.
    const regexRes = await registry.execute(
      "grep",
      JSON.stringify({
        patterns: ["hello"],
        regex: true,
        case_insensitive: true,
        glob: "*.md",
      }),
      ctx,
    );
    assert.equal(regexRes.result.isError, undefined);
    assert.equal(regexRes.result.meta?.filesMatched, 1);
    assert.match(String(regexRes.result.content), /src\/beta\.md/);

    // 3. Invalid regex returns clean error.
    const badRegex = await registry.execute(
      "grep",
      JSON.stringify({
        patterns: ["[unclosed"],
        regex: true,
      }),
      ctx,
    );
    assert.equal(badRegex.result.isError, true);
    assert.match(String(badRegex.result.content), /Invalid regex/);

    // 4. Multi-connected-dir search without explicit path searches all connected directories.
    const multiCtx = {
      connectedDirs: [tmpDir, otherDir],
      tempDir: scratchDir,
      turn: 1,
    };
    const multiRes = await registry.execute(
      "grep",
      JSON.stringify({ patterns: ["outside"] }),
      multiCtx,
    );
    assert.equal(multiRes.result.isError, undefined);
    assert.equal(multiRes.result.meta?.matches, 1);
    assert.match(String(multiRes.result.content), /outside\.ts/);

    // Explicit symlinks inside the scope still work, and links outside are refused by both tools.
    symlinkSync("alpha.ts", path.join(tmpDir, "src/alpha-link.ts"));
    for (const tool of ["read", "grep"]) {
      const argsFor = (path: string) =>
        tool === "grep"
          ? { patterns: ["greet"], paths: [path] }
          : { files: [{ path }] };
      const linked = await registry.execute(
        tool,
        JSON.stringify(argsFor("src/alpha-link.ts")),
        ctx,
      );
      assert.equal(linked.result.isError, undefined);
      assert.match(String(linked.result.content), /export function greet/);
      const outside = await registry.execute(
        tool,
        JSON.stringify(argsFor("src/outside-link.ts")),
        ctx,
      );
      assert.equal(outside.result.isError, true);
      assert.match(
        String(outside.result.content),
        /outside connected directories/,
      );
    }

    const largeFile = path.join(tmpDir, "src/over-limit.txt");
    writeFileSync(largeFile, "greet\n");
    truncateSync(
      largeFile,
      Math.max(toolDefaults.read.maxFileBytes, toolDefaults.grep.maxFileBytes) +
        1,
    );
    const tooLarge = await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: largeFile }] }),
      ctx,
    );
    assert.equal(tooLarge.result.isError, true);
    assert.match(String(tooLarge.result.content), /read safety limit/);
    const skipped = await registry.execute(
      "grep",
      JSON.stringify({ paths: [largeFile], patterns: ["greet"] }),
      ctx,
    );
    assert.equal(skipped.result.meta?.matches, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(otherDir, { recursive: true, force: true });
    rmSync(scratchDir, { recursive: true, force: true });
  }
});

test("grep keeps non-UTF-8 matches and context in both ripgrep and the JS walker", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-grep-gbk-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
  writeFileSync(
    path.join(root, "legacy.c"),
    Buffer.concat([
      Buffer.from("// before "),
      gbk,
      Buffer.from("\r\nint findMe; // "),
      gbk,
      Buffer.from("\r\n// after\n"),
    ]),
  );
  const ctx = { connectedDirs: [root], tempDir: root, turn: 1 };
  const grep = createGrepTool();
  // A glob with explicit paths always uses the JS walker.
  for (const extra of [{}, { glob: "*.c" }]) {
    const result = await grep.execute(
      { patterns: ["findMe"], paths: ["legacy.c"], context_lines: 1, ...extra },
      ctx,
    );
    assert.equal(result.meta?.matches, 1, String(result.content));
    assert.equal(result.meta?.filesMatched, 1);
    assert.match(String(result.content), /non-UTF-8/i);
    assert.match(
      String(result.content),
      /1- \/\/ before [^\r\n]+\n2: int findMe; \/\/ [^\r\n]+\n3- \/\/ after/,
    );
  }
});

test("grep reports an incomplete search instead of attributing a byte path to a different file", async (t) => {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-grep-path-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff])]);
  const other = bytes.toString("utf8");
  writeFileSync(other, "unrelated\n");
  // Some filesystems reject invalid UTF-8 names. Replay a ripgrep event in an isolated worker.
  const event = JSON.stringify({
    type: "match",
    data: {
      path: { bytes: bytes.toString("base64") },
      lines: { text: "needle from byte path\n" },
      line_number: 1,
    },
  });
  writeFileSync(
    path.join(root, "rg"),
    `#!/bin/sh\nprintf '%s\\n' '${event}'\n`,
    { mode: 0o755 },
  );
  const worker = new Worker(
    new URL("../src/tools/files/grep_search.ts", import.meta.url),
    {
      env: { ...process.env, PATH: root },
      execArgv: ["--experimental-strip-types"],
    },
  );
  t.after(async () => {
    await worker.terminate();
  });
  const response = once(worker, "message");
  worker.postMessage({
    id: 1,
    args: { patterns: ["needle"], paths: [other] },
    scope: { connectedDirs: [root], tempDir: root },
  });
  const [{ result }] = await response;
  assert.equal(result.truncated, true);
  assert.equal(result.meta.matches, 0);
  assert.match(result.content, /search incomplete/);
  assert.match(result.content, /skipped non-UTF-8 paths/);
  assert.doesNotMatch(result.content, /needle from byte path/);
});

test("grep filters multiple search paths by glob and shares one result limit", async (t) => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), "axiom-grep-glob-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const roots = [path.join(fixture, "first"), path.join(fixture, "second")];
  const matches = [
    path.join(roots[0]!, "src/first.test.ts"),
    path.join(roots[1]!, "src/nested/second.test.ts"),
  ];
  for (const file of matches) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "test marker\n");
  }
  const outsideGlob = path.join(roots[0]!, "outside.test.ts");
  writeFileSync(outsideGlob, "test marker\n");
  const registry = registerUniversalTools(new ToolRegistry(), {
    permission: "read-only",
  });
  const ctx = { connectedDirs: roots, tempDir: fixture, turn: 1 };
  const search = (extra: Partial<GrepArgs> & { path?: string }) =>
    registry.execute(
      "grep",
      JSON.stringify({
        patterns: ["test marker"],
        glob: "src/**/*.test.ts",
        ...extra,
      }),
      ctx,
    );

  const all = await search({});
  const found = all.result.meta?.files as Array<{ path: string }>;
  assert.deepEqual(
    found.map((entry) => realpathSync(entry.path)),
    matches.map((file) => realpathSync(file)),
  );
  const subdir = await search({
    paths: [path.join(roots[1]!, "src")],
    glob: "nested/*.test.ts",
  });
  assert.equal(subdir.result.meta?.matches, 1);
  const explicit = await search({ paths: [matches[1]!] });
  assert.equal(explicit.result.meta?.matches, 1);
  const excluded = await search({ paths: [outsideGlob] });
  assert.equal(excluded.result.meta?.matches, 0);
  assert.equal(excluded.result.meta?.filesScanned, 0);

  const paths = [roots[0]!, matches[0]!, matches[1]!, outsideGlob];
  const multi = await search({ paths });
  assert.equal(multi.result.isError, undefined);
  assert.deepEqual(multi.result.meta?.files, found);
  assert.equal(multi.result.meta?.filesScanned, 2);
  assert.equal(multi.result.meta?.matches, 2);
  assert.match(String(multi.result.content), /in 4 paths/);
  const selected = await search({ paths: [matches[1]!, outsideGlob] });
  assert.deepEqual(selected.result.meta?.files, [found[1]]);

  const limited = await search({ paths, max_results: 1 });
  assert.equal(limited.result.meta?.matches, 1);
  assert.equal(limited.result.truncated, true);
  assert.deepEqual((await search({ paths: [] })).result, all.result);

  const mixed = await search({ path: roots[0], paths });
  assert.equal(mixed.result.isError, true);
  assert.match(String(mixed.result.content), /path is not allowed/);
  const blank = await search({ paths: [" "] });
  assert.equal(blank.result.isError, true);
  assert.match(String(blank.result.content), /non-blank strings/);
  const outside = await search({ paths: [roots[0]!, path.dirname(fixture)] });
  assert.equal(outside.result.isError, true);
  assert.match(String(outside.result.content), /outside connected directories/);
});

test("grep matches any supplied pattern in one search and counts each line once", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-grep-patterns-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, "first.txt"), "A+B x.y\nxzy\nAA\n");
  writeFileSync(path.join(root, "second.txt"), "x.y\nbb\n");
  writeFileSync(path.join(root, "empty.txt"), "");
  const registry = registerUniversalTools(new ToolRegistry(), {
    permission: "read-only",
  });
  const ctx = { connectedDirs: [root], tempDir: root, turn: 1 };
  const search = async (args: Record<string, unknown>) =>
    (await registry.execute("grep", JSON.stringify(args), ctx)).result;

  const patterns = ["a+b", "x.y"];
  const literal = await search({ patterns, case_insensitive: true });
  assert.equal(literal.isError, undefined);
  assert.deepEqual(literal.meta?.patterns, patterns);
  assert.equal(literal.meta?.matches, 2);
  assert.equal(literal.meta?.filesMatched, 2);
  assert.equal(literal.meta?.filesScanned, 3);
  const absent = await search({ patterns: ["absent"] });
  assert.equal(absent.meta?.matches, 0);
  assert.equal(absent.meta?.filesScanned, 3);
  assert.equal(absent.truncated, false);
  assert.match(String(literal.content), /1: A\+B x\.y/);
  assert.match(String(literal.content), /1: x\.y/);
  assert.doesNotMatch(String(literal.content), /xzy/);

  const limited = await search({
    patterns,
    case_insensitive: true,
    max_results: 1,
  });
  assert.equal(limited.meta?.matches, 1);
  assert.equal(limited.truncated, true);

  const regex = await search({
    patterns: ["^(a)\\1$", "^(b)\\1$"],
    regex: true,
    case_insensitive: true,
  });
  assert.equal(regex.isError, undefined);
  assert.equal(regex.meta?.matches, 2);
  assert.match(String(regex.content), /3: AA/);
  assert.match(String(regex.content), /2: bb/);

  for (const [args, message] of [
    [{ pattern: "x.y" }, /patterns is required/],
    [{ pattern: "x.y", patterns }, /pattern is not allowed/],
    [{ patterns: [] }, /patterns.*at least 1/],
    [{ patterns: ["x.y", ""] }, /patterns\[1\].*too short/],
    [
      { patterns: ["x.y", "[unclosed"], regex: true },
      /Invalid regex '\[unclosed'/,
    ],
  ] as const) {
    const invalid = await search(args);
    assert.equal(invalid.isError, true);
    assert.match(String(invalid.content), message);
  }
});

test("direct grep rejects empty pattern arrays and entries before accessing the search scope", async () => {
  const grep = createGrepTool();
  const ctx = {
    get connectedDirs(): string[] {
      throw new Error(
        "grep accessed the search scope before validating patterns",
      );
    },
    tempDir: os.tmpdir(),
    turn: 1,
  };

  for (const patterns of [[], [""]]) {
    const result = await grep.execute({ patterns }, ctx);
    assert.equal(result.isError, true);
    assert.match(String(result.content), /'patterns'.*non-empty strings/);
  }
});

test("grep reports a zero-match search as incomplete at the scanned-file cap", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-grep-cap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let index = 0; index < toolDefaults.grep.maxFilesScanned; index++) {
    writeFileSync(path.join(root, `a${index}.txt`), "");
  }
  writeFileSync(path.join(root, "z-match.txt"), "test marker\n");

  const result = await createGrepTool().execute(
    { patterns: ["test marker"] },
    {
      connectedDirs: [root],
      tempDir: root,
      turn: 1,
    },
  );
  assert.equal(result.meta?.matches, 0);
  assert.equal(result.meta?.filesScanned, toolDefaults.grep.maxFilesScanned);
  assert.equal(result.truncated, true);
  assert.match(String(result.content), /0 matches .*search incomplete/);
  assert.match(
    String(result.content),
    new RegExp(`capped at ${toolDefaults.grep.maxFilesScanned} scanned files`),
  );
});

test("grep can stop a worker on cancellation and reports a search deadline", async (t) => {
  const ctx = { connectedDirs: [process.cwd()], tempDir: os.tmpdir(), turn: 1 };
  const query = { paths: ["package.json"], patterns: ["axiom"], regex: true };
  const controller = new AbortController();
  const pending = createGrepTool().execute(query, {
    ...ctx,
    signal: controller.signal,
  });
  controller.abort(new Error("search cancelled"));
  await assert.rejects(Promise.resolve(pending), /search cancelled/);

  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const timed = createGrepTool().execute(query, ctx);
  deadline.abort();
  const result = await timed;
  assert.equal(result.isError, true);
  assert.equal(result.truncated, true);
  assert.match(String(result.content), /time limit/);
});

test("list_dir skips unreadable subdirectories instead of failing the whole traversal", async (t) => {
  const { chmodSync } = await import("node:fs");
  const { createListDirTool } = await import("../src/tools/files/list_dir.ts");
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-listdir-perm-"));
  const blocked = path.join(root, "blocked");
  mkdirSync(blocked);
  writeFileSync(path.join(root, "ok.txt"), "hi");
  chmodSync(blocked, 0o000);
  t.after(() => {
    chmodSync(blocked, 0o700);
    rmSync(root, { recursive: true, force: true });
  });

  const result = await createListDirTool().execute(
    { max_depth: 2 },
    { connectedDirs: [root], tempDir: root, turn: 1 },
  );
  assert.equal(result.isError, undefined, String(result.content));
  assert.match(String(result.content), /ok\.txt/);
  if (process.getuid?.() !== 0) {
    assert.match(String(result.content), /blocked\/ \[unreadable: EACCES\]/);
  }
});
