import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { suggestChangeGroups } from "../src/changes/organize_changes.ts";
import {
  createWorkspaceWriteScope,
  WorkspaceChanges,
} from "../src/changes/workspace_changes.ts";
import { unifiedDiffLines } from "../src/changes/text_diff.ts";
import { createEditTool } from "../src/tools/files/edit.ts";
import { InMemoryFileStateTracker } from "../src/tools/files/file_state.ts";
import { createReadTool } from "../src/tools/files/read.ts";
import { createWriteTool } from "../src/tools/files/write.ts";

const fileToolsSupported =
  process.platform === "darwin" || process.platform === "linux";

async function workspace(t: TestContext) {
  const dir = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "axiom-change-regression-")),
  );
  t.after(() => rm(dir, { recursive: true, force: true }));
  const parent = path.join(dir, "checkout");
  const root = path.join(parent, "package");
  await mkdir(root, { recursive: true });
  const roots = [root];
  const options = {
    sessionFile: path.join(dir, "sessions", "test.jsonl"),
    connectedDirs: () => roots,
  };
  const changes = new WorkspaceChanges(options);
  const fileState = new InMemoryFileStateTracker();
  const context = {
    connectedDirs: roots,
    tempDir: dir,
    turn: 1,
    trackFileChanges: true,
    fileState,
  };
  const file = path.join(root, "settings.ts");
  const edit = async (
    old_text: string,
    new_text: string,
    logical_change?: string,
    scope?: ReturnType<typeof createWorkspaceWriteScope>,
  ) => {
    const readResult = await createReadTool().execute(
      { files: [{ path: file }] },
      context,
    );
    assert.equal(readResult.isError, undefined, String(readResult.content));
    const args = {
      files: [
        {
          path: file,
          edits: [{ old_text, new_text }],
        },
      ],
      logical_change,
    };
    const result = await createEditTool().execute(args, context);
    assert.equal(result.isError, undefined, String(result.content));
    await changes.record("edit", args, result, undefined, scope?.record);
  };
  return { parent, root, roots, options, changes, context, file, edit };
}

test("unified diffs include context, separated hunks, and correct empty-file ranges", () => {
  const before = Array.from({ length: 16 }, (_, i) => `line ${i + 1}\n`).join(
    "",
  );
  const after = before
    .replace("line 2\n", "line 2a\nline 2b\n")
    .replace("line 13\n", "");
  assert.deepEqual(
    [...unifiedDiffLines(before, after)],
    [
      "@@ -1,5 +1,6 @@",
      " line 1",
      "-line 2",
      "+line 2a",
      "+line 2b",
      " line 3",
      " line 4",
      " line 5",
      "@@ -10,7 +11,6 @@",
      " line 10",
      " line 11",
      " line 12",
      "-line 13",
      " line 14",
      " line 15",
      " line 16",
    ],
  );
  assert.deepEqual(
    [...unifiedDiffLines("", "new file")],
    ["@@ -0,0 +1 @@", "+new file", "\\ No newline at end of file"],
  );
  assert.deepEqual(
    [...unifiedDiffLines("old file\r\n", "")],
    ["@@ -1 +0,0 @@", "-old file"],
  );
});

test("change grouping gives the model a length target without a response cutoff", async () => {
  const assignment = { id: "123456789abc", title: "Optimize beta" };
  const model = {
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "test",
    maxOutputTokens: 2_000,
    transport: async (request: import("@axiom/core").ModelRequest) => {
      assert.equal(request.route, "responses");
      const payload = JSON.parse(request.body);
      assert.equal(Object.hasOwn(payload, "max_output_tokens"), false);
      assert.equal(payload.tools[0].name, "assign_logical_groups");
      assert.equal(payload.tools[0].strict, false);
      assert.match(payload.input[0].content, /within 2000 tokens/);
      return new Response(
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: "assignment",
                name: "assign_logical_groups",
                arguments: JSON.stringify({ assignments: [assignment] }),
              },
            ],
          },
        })}\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  };
  assert.deepEqual(
    await suggestChangeGroups(
      model,
      {
        edits: [
          {
            id: assignment.id,
            path: "settings.ts",
            before: "1",
            after: "3",
            context: "",
            kind: "modified",
          },
        ],
        groups: [],
      },
      [],
    ),
    [assignment],
  );
});

test(
  "automatic grouping sends only the verified run's diff and skips stale receipts",
  { skip: !fileToolsSupported },
  async (t) => {
    const { root, file, changes, edit } = await workspace(t);
    const config = path.join(root, ".npmrc");
    await writeFile(
      config,
      "//registry.example.test/:_authToken=SYNTHETIC_OLD_TOKEN\n",
    );
    await writeFile(
      file,
      'export const options = { token: "BASE", beta: 1 };\n',
    );
    await changes.prepare();
    await writeFile(
      config,
      "//registry.example.test/:_authToken=SYNTHETIC_NEW_TOKEN\n",
    );
    const noWrites = createWorkspaceWriteScope();
    await changes.organize(
      async () =>
        assert.fail("External edits alone must not trigger the classifier"),
      undefined,
      noWrites.writes,
    );

    const run = createWorkspaceWriteScope();
    await writeFile(
      file,
      'export const options = { token: "SYNTHETIC_NEARBY", beta: 1 };\n',
    );
    await edit("beta: 1", "beta: 3", undefined, run);
    const organized = await changes.organize(
      async (input) => {
        assert.deepEqual(input.groups, []);
        assert.deepEqual(
          input.edits.map(({ path, before, after, context }) => ({
            path,
            before,
            after,
            context,
          })),
          [{ path: "settings.ts", before: "1", after: "3", context: "" }],
        );
        assert.doesNotMatch(JSON.stringify(input), /SYNTHETIC_|\.npmrc/);
        return [{ id: input.edits[0]!.id, title: "Optimize beta" }];
      },
      undefined,
      run.writes,
    );
    assert.equal(organized.grouped, 1);

    const stale = createWorkspaceWriteScope();
    await edit("beta: 3", "beta: 4", undefined, stale);
    await writeFile(
      file,
      'export const options = { token: "FURTHER_EXTERNAL_CHANGE", beta: 4 };\n',
    );
    await changes.organize(
      async () =>
        assert.fail("A stale receipt must not trigger the classifier"),
      undefined,
      stale.writes,
    );
  },
);

test(
  "connecting a parent preserves existing child changes and counts each file once",
  { skip: !fileToolsSupported },
  async (t) => {
    const { parent, roots, options, file, changes, edit } = await workspace(t);
    await writeFile(file, "export const beta = 1;\n");
    await changes.prepare();
    await edit("beta = 1", "beta = 3", "Optimize beta");
    const original = await changes.refresh();
    assert.equal(original.files, 1);
    roots.push(parent);
    await changes.refresh();
    const reopened = new WorkspaceChanges(options);
    const after = await reopened.refresh(true);
    assert.equal(after.files, 1);
    assert.deepEqual(after.groups, original.groups);
    assert.equal(reopened.sessionReport().files.length, 1);
    const parentOnly = new WorkspaceChanges({
      ...options,
      connectedDirs: () => [parent],
    });
    assert.equal((await parentOnly.refresh(true)).files, 0);
  },
);

test(
  "created-file groups survive same-line edits, a full rebuild, and reopening",
  { skip: !fileToolsSupported },
  async (t) => {
    const { file, context, options, changes, edit } = await workspace(t);
    await changes.prepare();
    const args = {
      path: file,
      content: "export const opts = { alpha: 2, beta: 1, gamma: 1 };\n",
      logical_change: "Introduce settings",
    };
    const result = await createWriteTool().execute(args, context);
    assert.equal(result.isError, undefined, String(result.content));
    await changes.record("write", args, result);
    assert.deepEqual(
      (await changes.refresh()).groups.map(({ title }) => title),
      ["Introduce settings"],
    );
    await edit("beta: 1", "beta: 30", "Adjust beta");
    await edit("gamma: 1", "gamma: 4", "Optimize gamma");
    const latest = await changes.refresh();
    assert.deepEqual(
      latest.groups.map(({ title }) => title),
      ["Adjust beta", "Introduce settings", "Optimize gamma"],
    );
    assert.deepEqual(
      latest.groups[0]!.files[0]!.edits.map(({ after }) => after),
      ["30"],
    );
    assert.deepEqual(
      latest.groups[2]!.files[0]!.edits.map(({ after }) => after),
      ["4"],
    );
    assert.equal(latest.files, 1);
    assert.deepEqual((await changes.refresh(true)).groups, latest.groups);
    assert.deepEqual(
      (await new WorkspaceChanges(options).refresh(true)).groups,
      latest.groups,
    );
  },
);
