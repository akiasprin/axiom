import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry, type AgentTool } from "@axiom/core";
import {
  ExtensionHost,
  extensionIdsFromHistory,
} from "../src/extensions/host.ts";
import { extensionStateItem } from "@axiom/harness/prompts";
import { createSembleExtension } from "../src/extensions/semble.ts";
import { SessionStore } from "../src/session/session.ts";
import { createReadTool } from "../src/tools/files/read.ts";

const tool = (name: string): AgentTool => ({
  name,
  description: name,
  parameters: { type: "object", properties: {} },
  execute: () => ({ content: "ok" }),
});

test("extension activation updates tool and instruction snapshots and rolls back collisions", async () => {
  const host = new ExtensionHost(
    [
      {
        id: "good",
        description: "Good",
        instructions: "Use good.",
        tools: () => [tool("good_tool")],
      },
      {
        id: "bad",
        description: "Bad",
        instructions: "Use bad.",
        tools: () => [tool("read")],
      },
    ],
    [tool("read")],
  );
  assert.deepEqual(
    host
      .snapshot()
      .registry.getDefinitions()
      .map((item) => item.name),
    ["read"],
  );
  await host.setEnabled("good", true);
  assert.deepEqual(
    host
      .snapshot()
      .registry.getDefinitions()
      .map((item) => item.name),
    ["read", "good_tool"],
  );
  assert.equal(host.snapshot().instructions, "Use good.");
  await assert.rejects(
    host.setEnabled("bad", true),
    /Duplicate tool registration/,
  );
  assert.deepEqual(host.enabledIds(), ["good"]);
  await host.setEnabled("good", false);
  assert.deepEqual(
    host
      .snapshot()
      .registry.getDefinitions()
      .map((item) => item.name),
    ["read"],
  );
});

test("Semble is a default extension while an explicit empty history state stays disabled", () => {
  const host = new ExtensionHost([createSembleExtension()]);
  assert.deepEqual(host.defaultIds(), ["semble"]);
  assert.equal(
    extensionIdsFromHistory([{ role: "developer", content: "legacy" }]),
    null,
  );
  assert.deepEqual(
    extensionIdsFromHistory([
      { role: "developer", content: extensionStateItem([], "") },
    ]),
    [],
  );
});

test("session resume and rewind restore the last committed extension state", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-ext-session-"));
  try {
    const session = SessionStore.create({
      connectedDirs: [root],
      modelId: "test",
      permission: "read-only",
      sessionsDir: root,
    });
    session.appendItems([
      {
        role: "developer",
        content: `base\n${extensionStateItem(["semble"], "Use search.")}`,
      },
    ]);
    session.appendItems([{ role: "user", content: "first" }], "user_prompt");
    session.appendItems([{ role: "user", content: "second" }], "user_prompt");
    session.appendItems(
      [{ role: "developer", content: extensionStateItem([], "") }],
      "internal",
    );
    const resumed = SessionStore.open(session.filePath, { sessionsDir: root });
    assert.deepEqual(extensionIdsFromHistory(resumed.getItems()), []);
    resumed.rewindToUserMessage(2);
    assert.deepEqual(extensionIdsFromHistory(resumed.getItems()), ["semble"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Semble refuses a path outside connected directories before invoking its process", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-sem-"));
  try {
    writeFileSync(path.join(root, "example.ts"), "export const example = 1;");
    const extension = createSembleExtension("nonexistent-semblemock");
    // Exercise the tool directly without requiring an installed search model.
    const [search, related] = extension.tools();
    const ctx = { connectedDirs: [root], tempDir: root, turn: 1 };
    await assert.rejects(
      async () =>
        related!.execute(
          { path: "example.ts", line: 1, repo: os.tmpdir() },
          ctx,
        ),
      /connected directory/,
    );
    await assert.rejects(
      async () => related!.execute({ path: "../secret.ts", line: 1 }, ctx),
      /relative file/,
    );
    await assert.rejects(
      async () => related!.execute({ path: "missing.ts", line: 1 }, ctx),
      /inside a connected directory/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Semble search always receives every connected directory", async () => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "axiom-sem-roots-"));
  try {
    const first = path.join(sandbox, "first");
    const second = path.join(sandbox, "second");
    const third = path.join(sandbox, "third");
    mkdirSync(first);
    mkdirSync(second);
    const fake = path.join(sandbox, "fake-semble");
    writeFileSync(
      fake,
      `#!/bin/sh\nprintf '[{"file_path":"argv","content":"%s"}]' "$*"\n`,
      { mode: 0o755 },
    );
    const [search] = createSembleExtension(fake).tools();
    const properties = search!.parameters.properties as Record<string, unknown>;
    assert.equal(Object.hasOwn(properties, "repo"), false);

    const ctx = { connectedDirs: [first, second], tempDir: sandbox, turn: 1 };
    const initial = await search!.execute(
      { query: "needle", repo: first },
      ctx,
    );
    assert.ok(String(initial.content).includes(`-- needle ${first} ${second}`));

    mkdirSync(third);
    ctx.connectedDirs.push(third);
    const expanded = await search!.execute({ query: "needle" }, ctx);
    assert.ok(
      String(expanded.content).includes(
        `-- needle ${first} ${second} ${third}`,
      ),
    );
    await assert.rejects(
      async () =>
        search!.execute({ query: "needle" }, { ...ctx, connectedDirs: [] }),
      /No directories are connected/,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("Semble keeps queries out of option parsing, withholds secrets and reports a missing binary", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "axiom-sem-args-"));
  const previousKey = process.env.OPENAI_API_KEY;
  try {
    // A stand-in binary that reports its argv and whether it can see an API key.
    const fake = path.join(root, "fake-semble");
    writeFileSync(
      fake,
      `#!/bin/sh\nprintf '[{"file_path":"argv","start_line":1,"end_line":1,"content":"%s|key=%s"}]' "$*" "\${OPENAI_API_KEY:-none}"\n`,
      { mode: 0o755 },
    );
    process.env.OPENAI_API_KEY = "sk-should-not-leak";
    const [search] = createSembleExtension(fake).tools();
    const result = await search!.execute(
      { query: "-> Result<", top_k: 3 },
      { connectedDirs: [root], tempDir: root, turn: 1 },
    );
    const content = String(result.content);
    assert.match(
      content,
      /search --content code --top-k 3 --max-snippet-lines 50 --format json -- -> Result< /,
    );
    assert.match(content, /key=none/);
    await assert.rejects(
      Promise.resolve(
        createSembleExtension(path.join(root, "missing")).check!(),
      ),
      /not found on PATH/,
    );
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    rmSync(root, { recursive: true, force: true });
  }
});

test("merged Semble paths require conversion before read or find-related", async () => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "axiom-sem-merged-"));
  try {
    const first = path.join(sandbox, "first", "app");
    const second = path.join(sandbox, "second", "app");
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    const source = path.join(second, "index.ts");
    writeFileSync(
      path.join(first, "index.ts"),
      "export const source = 'first';\n",
    );
    writeFileSync(source, "export const source = 'second';\n");

    // Semble 0.8.0 prefixes merged paths with unique repo labels and supplies their sources in `repos`.
    const response = JSON.stringify({
      query: "source",
      results: [
        {
          file_path: "app-2/index.ts",
          start_line: 1,
          end_line: 1,
          content: "export const source = 'second';",
        },
      ],
      repos: { app: first, "app-2": second },
    });
    const fake = path.join(sandbox, "fake-semble");
    writeFileSync(fake, `#!/bin/sh\ncat <<'JSON'\n${response}\nJSON\n`, {
      mode: 0o755,
    });

    const ctx = { connectedDirs: [first, second], tempDir: sandbox, turn: 1 };
    const [search, related] = createSembleExtension(fake).tools();
    const result = await search!.execute({ query: "source" }, ctx);
    assert.match(String(result.content), /^\[1\] app-2\/index\.ts:1-1/m);

    const read = createReadTool();
    const ambiguous = await read.execute(
      { files: [{ path: "app-2/index.ts", offset: 1, limit: 1 }] },
      ctx,
    );
    assert.equal(ambiguous.isError, true);
    assert.match(
      String(ambiguous.content),
      /Use an absolute path when multiple directories are connected/,
    );
    await assert.rejects(
      async () => related!.execute({ path: "app-2/index.ts", line: 1 }, ctx),
      /path must name a file inside a connected directory/,
    );

    const resolved = await read.execute(
      { files: [{ path: source, offset: 1, limit: 1 }] },
      ctx,
    );
    assert.match(String(resolved.content), /source = 'second'/);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("Semble rejects unknown schema arguments and flags unrecognized JSON instead of returning No matches", async () => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "axiom-sem-strict-"));
  try {
    const fake = path.join(sandbox, "fake-semble");
    const responseFile = path.join(sandbox, "response.json");
    writeFileSync(fake, `#!/bin/sh\ncat "${responseFile}"\n`, { mode: 0o755 });
    const ctx = { connectedDirs: [sandbox], tempDir: sandbox, turn: 1 };
    const registry = new ToolRegistry().withTools(
      createSembleExtension(fake).tools(),
    );

    // Unknown/misspelled fields must fail schema validation rather than being silently ignored.
    const badSearch = await registry.execute(
      "semble_search",
      JSON.stringify({ query: "foo", topK: 5 }),
      ctx,
    );
    assert.equal(badSearch.result.isError, true);
    assert.match(String(badSearch.result.content), /topK.*not allowed/i);

    const badRelated = await registry.execute(
      "semble_find_related",
      JSON.stringify({ path: "response.json", line: 1, extraOpt: true }),
      ctx,
    );
    assert.equal(badRelated.result.isError, true);
    assert.match(String(badRelated.result.content), /extraOpt.*not allowed/i);

    // Legitimate empty results still return "No matches." without error.
    writeFileSync(responseFile, JSON.stringify({ results: [] }));
    const emptyRes = await registry.execute(
      "semble_search",
      JSON.stringify({ query: "missing" }),
      ctx,
    );
    assert.equal(emptyRes.result.isError, undefined);
    assert.equal(emptyRes.result.content, "No matches.");

    // Unrecognized valid JSON (e.g. an error payload) must return an error, not "No matches.".
    for (const payload of [
      { error: "index corrupted" },
      {},
      [123, "bad-entry"],
    ]) {
      writeFileSync(responseFile, JSON.stringify(payload));
      const badPayload = await registry.execute(
        "semble_search",
        JSON.stringify({ query: "foo" }),
        ctx,
      );
      assert.equal(badPayload.result.isError, true);
      assert.match(
        String(badPayload.result.content),
        /unrecognized JSON response/i,
      );
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
