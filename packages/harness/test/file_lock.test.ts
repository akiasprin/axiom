import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry, type ToolContext } from "@axiom/core";
import { tempDefaults, toolDefaults } from "@axiom/settings";
import { createEditTool } from "../src/tools/files/edit.ts";
import { InMemoryFileStateTracker } from "../src/tools/files/file_state.ts";
import { fileRevHash, sha256 } from "../src/tools/files/fs_utils.ts";
import { createReadTool } from "../src/tools/files/read.ts";
import { createWriteTool } from "../src/tools/files/write.ts";

const supported = process.platform === "darwin" || process.platform === "linux";

async function seedRead(paths: string[], ctx: ToolContext): Promise<void> {
  const result = await createReadTool().execute(
    { files: paths.map((filePath) => ({ path: filePath })) },
    ctx,
  );
  assert.equal(result.isError, undefined, String(result.content));
}

test(
  "a deleted descriptor is retried only for the original file identity",
  { skip: process.platform !== "linux" },
  async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-fd-retry-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(realpathSync(dir), "sample.txt");
    const replacement = path.join(dir, "replacement.txt");
    writeFileSync(file, "original\n");
    writeFileSync(replacement, "original\n");
    const ctx: ToolContext = {
      connectedDirs: [dir],
      tempDir: dir,
      turn: 1,
      fileState: new InMemoryFileStateTracker(),
    };
    const originalReadlink = fs.readlink;
    // How many descriptor checks report the file as deleted.
    let deletedReports = 1;
    let replace = false;
    let checks = 0;
    const readlink = t.mock.method(
      fs,
      "readlink",
      async (...args: Parameters<typeof fs.readlink>) => {
        if (String(args[0]).startsWith("/proc/self/fd/")) {
          checks++;
          if (deletedReports > 0) {
            deletedReports--;
            if (replace) renameSync(replacement, file);
            replace = false;
            return `${file} (deleted)`;
          }
        }
        return originalReadlink(...args);
      },
    );
    syncBuiltinESMExports();
    const write = (content: string) =>
      createWriteTool().execute({ path: file, content }, ctx);
    try {
      await seedRead([file], ctx);
      assert.equal(deletedReports, 0);
      // A host mount can keep reporting it across consecutive reopens.
      deletedReports = 3;
      let result = await write("second\n");
      assert.equal(result.isError, undefined, String(result.content));
      assert.equal(readFileSync(file, "utf8"), "second\n");
      // A report that never clears fails after a bounded number of reopens.
      deletedReports = Number.POSITIVE_INFINITY;
      checks = 0;
      result = await write("third\n");
      assert.equal(result.meta?.code, "STALE_FILE", String(result.content));
      assert.equal(checks, toolDefaults.deletedDescriptor.retries + 1);
      assert.equal(readFileSync(file, "utf8"), "second\n");
      // Even a replacement with identical bytes must fail the original inode check.
      writeFileSync(replacement, "second\n");
      deletedReports = 1;
      replace = true;
      result = await write("after\n");
      assert.equal(result.meta?.code, "STALE_FILE", String(result.content));
      assert.equal(readFileSync(file, "utf8"), "second\n");
    } finally {
      readlink.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

for (const operation of ["edit", "write"] as const) {
  test(`${operation} commits a file the mount renumbered, but not one that changed`, async (t) => {
    const dir = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), "axiom-renumber-")),
    );
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "sample.txt");
    const ctx: ToolContext = {
      connectedDirs: [dir],
      tempDir: dir,
      turn: 1,
      fileState: new InMemoryFileStateTracker(),
    };
    // Host-shared mounts can give a file a new inode number shortly after a
    // rename. Report one from the moment the new content is staged.
    let staged = false;
    let ctimeChanged = false;
    const renumber = <T>(stat: T): T => {
      const info = stat as BigIntStats;
      if (!staged || typeof info.ino !== "bigint") return stat;
      return Object.assign(
        Object.create(Object.getPrototypeOf(info)) as BigIntStats,
        info,
        {
          ino: info.ino + 1n,
          ctimeNs: info.ctimeNs + (ctimeChanged ? 1n : 0n),
        },
      ) as T;
    };
    const originalLstat = fs.lstat;
    const originalOpen = fs.open;
    const lstat = t.mock.method(
      fs,
      "lstat",
      async (...args: Parameters<typeof fs.lstat>) => {
        const stat = await originalLstat(...args);
        return args[0] === file ? renumber(stat) : stat;
      },
    );
    const open = t.mock.method(
      fs,
      "open",
      async (...args: Parameters<typeof fs.open>) => {
        if (/[/\\]\.axiom-[0-9a-f]+\.tmp$/.test(String(args[0]))) staged = true;
        const handle = await originalOpen(...args);
        if (args[0] === file) {
          const stat = handle.stat.bind(handle);
          Object.assign(handle, {
            stat: async (...options: Parameters<typeof stat>) =>
              renumber(await stat(...options)),
          });
        }
        return handle;
      },
    );
    syncBuiltinESMExports();
    try {
      for (const changed of [false, true]) {
        writeFileSync(file, "before\n");
        staged = false;
        ctimeChanged = changed;
        await seedRead([file], ctx);
        const result =
          operation === "edit"
            ? await createEditTool().execute(
                {
                  files: [
                    {
                      path: file,
                      edits: [{ old_text: "before", new_text: "after" }],
                    },
                  ],
                },
                ctx,
              )
            : await createWriteTool().execute(
                { path: file, content: "after\n" },
                ctx,
              );
        assert.equal(staged, true);
        if (!changed) {
          assert.equal(result.isError, undefined, String(result.content));
          assert.equal(readFileSync(file, "utf8"), "after\n");
          continue;
        }
        const meta =
          operation === "edit"
            ? (result.meta?.files as Array<{ code?: string }>)[0]
            : result.meta;
        assert.equal(meta?.code, "STALE_FILE", String(result.content));
        assert.match(
          String(result.content),
          /file identity or metadata changed/,
        );
        assert.equal(readFileSync(file, "utf8"), "before\n");
      }
    } finally {
      lstat.mock.restore();
      open.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("write leaves a concurrent external create intact at publication", async (t) => {
  const dir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "axiom-create-race-")),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sample.txt");
  const ctx: ToolContext = {
    connectedDirs: [dir],
    tempDir: dir,
    turn: 1,
    fileState: new InMemoryFileStateTracker(),
    trackFileChanges: true,
  };
  // Create the target at the last possible moment, after any pre-commit checks.
  const originalLink = fs.link;
  const link = t.mock.method(
    fs,
    "link",
    (...args: Parameters<typeof fs.link>) => {
      assert.equal(args[1], file);
      assert.equal(readFileSync(args[0], "utf8"), "staged\n");
      writeFileSync(file, "external save\n", { flag: "wx" });
      return originalLink(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    const result = await createWriteTool().execute(
      { path: file, content: "staged\n" },
      ctx,
    );
    assert.equal(link.mock.callCount(), 1);
    assert.equal(result.isError, true);
    assert.equal(result.meta?.code, "STALE_FILE", String(result.content));
    assert.equal(result.meta?.fileChange, undefined);
    assert.equal(ctx.fileState?.get(file), undefined);
    assert.equal(readFileSync(file, "utf8"), "external save\n");
    assert.deepEqual(readdirSync(dir), ["sample.txt"]);
  } finally {
    link.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const operation of ["edit", "write"] as const) {
  test(`${operation} reports STALE_FILE when the target changes during the initial read`, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-read-race-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(realpathSync(dir), "sample.txt");
    writeFileSync(file, "before\n");
    const ctx: ToolContext = {
      connectedDirs: [dir],
      tempDir: dir,
      turn: 1,
      fileState: new InMemoryFileStateTracker(),
    };
    await seedRead([file], ctx);

    // Change the size between the path stat and open so the read cannot produce a stable hash.
    const originalOpen = fs.open;
    const open = t.mock.method(
      fs,
      "open",
      (...args: Parameters<typeof fs.open>) => {
        if (args[0] === file) writeFileSync(file, "concurrent update\n");
        return originalOpen(...args);
      },
    );
    syncBuiltinESMExports();
    try {
      const result =
        operation === "edit"
          ? await createEditTool().execute(
              {
                files: [
                  {
                    path: file,
                    edits: [{ old_text: "before", new_text: "after" }],
                  },
                ],
              },
              ctx,
            )
          : await createWriteTool().execute(
              { path: file, content: "after\n" },
              ctx,
            );
      const meta =
        operation === "edit"
          ? (result.meta?.files as Array<{ code?: string }>)[0]
          : result.meta;
      assert.equal(result.isError, true);
      assert.equal(meta?.code, "STALE_FILE", String(result.content));
      assert.match(String(result.content), /changed during the read/);
      assert.equal(readFileSync(file, "utf8"), "concurrent update\n");
    } finally {
      open.mock.restore();
      syncBuiltinESMExports();
    }
  });

  test(
    `${operation} waits for the target file lock while other files can be modified`,
    { skip: !supported },
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-edit-wait-"));
      let holder: ReturnType<typeof spawn> | undefined;
      try {
        const file = path.join(dir, "sample.txt");
        writeFileSync(file, "before\n");
        const fileState = new InMemoryFileStateTracker();
        const ctx: ToolContext = {
          connectedDirs: [dir],
          tempDir: dir,
          turn: 1,
          fileState,
        };
        await seedRead([file], ctx);
        const lockDir = path.join(
          tempDefaults.parentDir,
          `axiom-file-locks-${typeof process.getuid === "function" ? process.getuid() : "user"}`,
        );
        mkdirSync(lockDir, { mode: 0o700, recursive: true });
        const lockPath = path.join(
          lockDir,
          `${sha256(realpathSync(file))}.lock`,
        );
        assert.match(path.basename(lockPath), /^[0-9a-f]{64}\.lock$/);
        const executable =
          process.platform === "darwin" ? "/usr/bin/lockf" : "/usr/bin/flock";
        const args =
          process.platform === "darwin"
            ? [
                "-k",
                "-w",
                "-t",
                "2",
                lockPath,
                "/bin/sh",
                "-c",
                "echo ready; read line",
              ]
            : ["-w", "2", lockPath, "/bin/sh", "-c", "echo ready; read line"];
        holder = spawn(executable, args, { stdio: ["pipe", "pipe", "pipe"] });
        await new Promise<void>((resolve, reject) => {
          holder!.stdout!.once("data", (chunk: Buffer) =>
            chunk.toString().includes("ready")
              ? resolve()
              : reject(new Error("Lock holder did not start.")),
          );
          holder!.once("error", reject);
          holder!.once("close", (code) =>
            reject(
              new Error(`Lock holder exited before acquiring lock: ${code}`),
            ),
          );
        });
        const edit = createEditTool();
        const write = createWriteTool();
        const modifying =
          operation === "edit"
            ? Promise.resolve(
                edit.execute(
                  {
                    files: [
                      {
                        path: file,
                        edits: [{ old_text: "before", new_text: "after" }],
                      },
                    ],
                  },
                  ctx,
                ),
              )
            : Promise.resolve(
                write.execute({ path: file, content: "after\n" }, ctx),
              );
        const pending = await Promise.race([
          modifying.then(() => false),
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(true), 100),
          ),
        ]);
        assert.equal(
          pending,
          true,
          `${operation} completed while another process held the lock`,
        );
        const otherFile = path.join(dir, "other.txt");
        writeFileSync(otherFile, "other\n");
        await seedRead([otherFile], ctx);
        const other = await edit.execute(
          {
            files: [
              {
                path: otherFile,
                edits: [{ old_text: "other", new_text: "changed" }],
              },
            ],
          },
          ctx,
        );
        assert.equal(other.isError, undefined, String(other.content));
        const written = await createWriteTool().execute(
          { path: otherFile, content: "rewritten\n" },
          ctx,
        );
        assert.equal(written.isError, undefined, String(written.content));
        assert.equal(holder.exitCode, null);
        assert.equal(readFileSync(file, "utf8"), "before\n");
        holder.stdin!.end("\n");
        const result = await modifying;
        assert.equal(result.isError, undefined, String(result.content));
        assert.equal(readFileSync(file, "utf8"), "after\n");
      } finally {
        holder?.kill("SIGTERM");
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

test(
  "parallel edits serialize the full hash check and publish complete bytes",
  { skip: !supported },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-edit-lock-"));
    try {
      const file = path.join(dir, "sample.txt");
      writeFileSync(file, "alpha\n");
      chmodSync(file, 0o744);
      const fileState = new InMemoryFileStateTracker();
      const baseCtx: ToolContext = {
        connectedDirs: [dir],
        tempDir: dir,
        turn: 1,
        fileState,
      };
      await seedRead([file], baseCtx);
      const ctx: ToolContext = {
        ...baseCtx,
        fileStateView: fileState.snapshot(),
      };
      const tool = createEditTool();
      const results = await Promise.all(
        ["beta", "gamma"].map((new_text) =>
          tool.execute(
            {
              files: [
                {
                  path: file,
                  edits: [{ old_text: "alpha", new_text }],
                },
              ],
            },
            ctx,
          ),
        ),
      );
      assert.equal(results.filter((result) => !result.isError).length, 1);
      assert.equal(
        results.filter(
          (result) =>
            (result.meta?.files as Array<{ code?: string }>)[0]?.code ===
            "STALE_FILE",
        ).length,
        1,
      );
      assert.match(readFileSync(file, "utf8"), /^(beta|gamma)\n$/);
      assert.equal(statSync(file).mode & 0o777, 0o744);
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.endsWith(".tmp")),
        [],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "one edit applies several independent hunks to one revision or applies none",
  { skip: !supported },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-edit-hunks-"));
    try {
      const file = path.join(dir, "sample.txt");
      const original = "alpha\r\nmiddle\r\nomega\r\n";
      writeFileSync(file, original);
      const fileState = new InMemoryFileStateTracker();
      const ctx: ToolContext = {
        connectedDirs: [dir],
        tempDir: dir,
        turn: 1,
        fileState,
      };
      await seedRead([file], ctx);
      const staleView = fileState.snapshot();
      const tool = createEditTool();
      const registry = new ToolRegistry().register(tool);
      const missing = await tool.execute(
        {
          files: [
            {
              path: file,
              edits: [
                { old_text: "alpha", new_text: "first" },
                { old_text: "missing", new_text: "last" },
              ],
            },
          ],
        },
        ctx,
      );
      assert.equal(missing.isError, true);
      assert.match(String(missing.content), /edit 2:.*No changes were made/);
      assert.equal(readFileSync(file, "utf8"), original);

      const overlap = await tool.execute(
        {
          files: [
            {
              path: file,
              edits: [
                { old_text: "alpha\nmiddle", new_text: "first" },
                { old_text: "middle", new_text: "center" },
              ],
            },
          ],
        },
        ctx,
      );
      assert.equal(overlap.isError, true);
      assert.match(String(overlap.content), /overlap/);
      assert.equal(readFileSync(file, "utf8"), original);

      const applied = (
        await registry.execute(
          "edit",
          JSON.stringify({
            files: [
              {
                path: file,
                edits: [
                  { old_text: "alpha", new_text: "first" },
                  { old_text: "omega", new_text: "last" },
                ],
              },
            ],
          }),
          ctx,
        )
      ).result;
      assert.equal(applied.isError, undefined, String(applied.content));
      assert.match(String(applied.content), /2 replacements in 2 hunks/);
      assert.equal(readFileSync(file, "utf8"), "first\r\nmiddle\r\nlast\r\n");
      assert.equal(
        (applied.meta?.files as Array<{ revision: string }>)[0]?.revision,
        fileRevHash(readFileSync(file)),
      );
      const stale = await tool.execute(
        {
          files: [
            {
              path: file,
              edits: [{ old_text: "first", new_text: "again" }],
            },
          ],
        },
        { ...ctx, fileStateView: staleView },
      );
      assert.equal(
        (stale.meta?.files as Array<{ code?: string }>)[0]?.code,
        "STALE_FILE",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "edit accepts more than twenty non-overlapping replacements",
  { skip: !supported },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-edit-many-hunks-"));
    try {
      const file = path.join(dir, "sample.txt");
      const lines = Array.from(
        { length: 25 },
        (_, index) => `segment-${String(index).padStart(2, "0")}`,
      );
      const original = `${lines.join("\n")}\n`;
      writeFileSync(file, original);
      const fileState = new InMemoryFileStateTracker();
      const ctx: ToolContext = {
        connectedDirs: [dir],
        tempDir: dir,
        turn: 1,
        fileState,
      };
      await seedRead([file], ctx);
      const result = (
        await new ToolRegistry().register(createEditTool()).execute(
          "edit",
          JSON.stringify({
            files: [
              {
                path: file,
                edits: lines.map((line) => ({
                  old_text: line,
                  new_text: line.replace("segment", "updated"),
                })),
              },
            ],
          }),
          ctx,
        )
      ).result;
      assert.equal(result.isError, undefined, String(result.content));
      assert.equal(
        readFileSync(file, "utf8"),
        `${lines.map((line) => line.replace("segment", "updated")).join("\n")}\n`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "atomic replacement keeps symlink targets in scope and leaves other hard links intact",
  { skip: !supported },
  async () => {
    const connected = mkdtempSync(path.join(os.tmpdir(), "axiom-edit-links-"));
    const outside = mkdtempSync(path.join(os.tmpdir(), "axiom-edit-outside-"));
    try {
      const target = path.join(connected, "target.txt");
      const link = path.join(connected, "alias.txt");
      const outsideLink = path.join(outside, "outside.txt");
      writeFileSync(target, "before\n");
      symlinkSync(target, link);
      linkSync(target, outsideLink);
      const fileState = new InMemoryFileStateTracker();
      const ctx: ToolContext = {
        connectedDirs: [connected],
        tempDir: connected,
        turn: 1,
        fileState,
      };
      await seedRead([link], ctx);
      const edit = await createEditTool().execute(
        {
          files: [
            {
              path: link,
              edits: [{ old_text: "before", new_text: "after" }],
            },
          ],
        },
        ctx,
      );
      assert.equal(edit.isError, undefined, String(edit.content));
      assert.equal(readFileSync(link, "utf8"), "after\n");
      assert.equal(readFileSync(outsideLink, "utf8"), "before\n");

      const write = await createWriteTool().execute(
        { path: target, content: "complete\n" },
        ctx,
      );
      assert.equal(write.isError, undefined, String(write.content));
      assert.equal(readFileSync(target, "utf8"), "complete\n");
      assert.equal(readFileSync(outsideLink, "utf8"), "before\n");
    } finally {
      rmSync(connected, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  },
);
