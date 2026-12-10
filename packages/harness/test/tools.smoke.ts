/**
 * End-to-end smoke test for Axiom's universal tools (zero external deps, runs in a temp dir).
 * Run: npm run smoke:tools
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolRegistry } from "@axiom/core";
import {
  InMemoryFileStateTracker,
  headTailTruncate,
  registerUniversalTools,
  supportsSandboxedCommands,
} from "../src/tools/index.ts";

async function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "axiom-tools-"));
  const scratchDir = mkdtempSync(path.join(os.tmpdir(), "axiom-scratch-"));
  const otherDir = mkdtempSync(path.join(os.tmpdir(), "axiom-other-"));
  try {
    // 1. Universal tools include only the sandboxed command runner when available.
    const registry = registerUniversalTools(new ToolRegistry(), {
      permission: "read-write",
    });
    const names = registry.getDefinitions().map((d) => d.name);
    assert.deepEqual(names, [
      "read",
      "list_dir",
      "grep",
      "view_image",
      "write",
      "edit",
      ...(supportsSandboxedCommands()
        ? ["exec_command", "exec_read_output"]
        : []),
    ]);

    const fileState = new InMemoryFileStateTracker();
    const ctx = {
      connectedDirs: [tmpDir],
      tempDir: scratchDir,
      turn: 1,
      fileState,
    };

    // 2. write creates nested parent dirs
    const w = await registry.execute(
      "write",
      JSON.stringify({
        path: "src/hello.txt",
        content: "line1\nfoo bar\nline3\nfoo bar\nline5\n",
      }),
      ctx,
    );
    assert.equal(w.result.isError, undefined);
    assert.match(
      w.result.content as string,
      /Wrote .* to src\/hello\.txt \| revision=[A-Za-z0-9_-]{16}$/,
    );
    assert.equal(
      w.result.meta?.revision,
      createHash("blake2s256")
        .update("line1\nfoo bar\nline3\nfoo bar\nline5\n")
        .digest()
        .subarray(0, 12)
        .toString("base64url"),
    );

    // 3. read with offset & limit
    const r = await registry.execute(
      "read",
      JSON.stringify({
        files: [{ path: "src/hello.txt", offset: 2, limit: 2 }],
      }),
      ctx,
    );
    assert.equal(r.result.truncated, true);
    assert.match(
      r.result.content as string,
      /lines 2-3 of 6[^\n]+\nfoo bar\nline3\n/,
    );
    assert.match(r.result.content as string, /offset=4/);
    const firstHash = (r.result.meta?.files as Array<{ revision: string }>)[0]!
      .revision;
    assert.match(firstHash, /^[A-Za-z0-9_-]{16}$/);
    assert.equal(
      firstHash,
      createHash("blake2s256")
        .update(readFileSync(path.join(tmpDir, "src/hello.txt")))
        .digest()
        .subarray(0, 12)
        .toString("base64url"),
    );
    assert.match(
      r.result.content as string,
      new RegExp(`revision=${firstHash}`),
    );

    writeFileSync(path.join(tmpDir, "unread.txt"), "line1\n");
    const rejectedUnread = await registry.execute(
      "edit",
      JSON.stringify({
        files: [
          {
            path: "unread.txt",
            edits: [{ old_text: "line1", new_text: "changed" }],
          },
        ],
      }),
      ctx,
    );
    assert.equal(rejectedUnread.result.isError, true);
    assert.equal(
      (rejectedUnread.result.meta?.files as Array<{ code?: string }>)[0]?.code,
      "UNREAD_FILE",
    );
    assert.equal(
      readFileSync(path.join(tmpDir, "unread.txt"), "utf8"),
      "line1\n",
    );

    // 4. binary detection
    writeFileSync(
      path.join(tmpDir, "bin.dat"),
      Buffer.from([0x00, 0x01, 0x02, 0xff]),
    );
    const rb = await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: "bin.dat" }] }),
      ctx,
    );
    assert.equal(rb.result.isError, true);
    assert.match(rb.result.content as string, /binary file/);

    // 5. edit rejects ambiguous match when replace_all=false
    const eAmb = await registry.execute(
      "edit",
      JSON.stringify({
        files: [
          {
            path: "src/hello.txt",
            edits: [{ old_text: "foo bar", new_text: "baz" }],
          },
        ],
      }),
      ctx,
    );
    assert.equal(eAmb.result.isError, true);
    assert.match(eAmb.result.content as string, /matched 2 times.*lines 2, 4/);

    // 6. edit succeeds with replace_all=true and returns compact diff
    const staleView = fileState.snapshot();
    const eAll = await registry.execute(
      "edit",
      JSON.stringify({
        files: [
          {
            path: "src/hello.txt",
            edits: [
              { old_text: "foo bar", new_text: "baz qux", replace_all: true },
            ],
          },
        ],
      }),
      ctx,
    );
    assert.equal(eAll.result.isError, undefined);
    assert.match(
      eAll.result.content as string,
      /2 occurrences replaced\) \| revision=[A-Za-z0-9_-]{16}/,
    );
    assert.equal(
      (eAll.result.meta?.files as Array<{ revision: string }>)[0]?.revision,
      createHash("blake2s256")
        .update(readFileSync(path.join(tmpDir, "src/hello.txt")))
        .digest()
        .subarray(0, 12)
        .toString("base64url"),
    );

    // A second edit based on an earlier frozen snapshot must fail without overwriting the newer file.
    const eStale = await registry.execute(
      "edit",
      JSON.stringify({
        files: [
          {
            path: "src/hello.txt",
            edits: [
              { old_text: "baz qux", new_text: "stale", replace_all: true },
            ],
          },
        ],
      }),
      { ...ctx, fileStateView: staleView },
    );
    assert.equal(eStale.result.isError, true);
    assert.equal(
      (eStale.result.meta?.files as Array<{ code?: string }>)[0]?.code,
      "STALE_FILE",
    );
    assert.match(
      readFileSync(path.join(tmpDir, "src/hello.txt"), "utf8"),
      /baz qux/,
    );

    const refreshed = await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: "src/hello.txt" }] }),
      ctx,
    );
    const refreshedHash = (
      refreshed.result.meta?.files as Array<{ revision: string }>
    )[0]!.revision;
    assert.notEqual(refreshedHash, firstHash);
    const eRetry = await registry.execute(
      "edit",
      JSON.stringify({
        files: [
          {
            path: "src/hello.txt",
            edits: [
              { old_text: "baz qux", new_text: "fresh", replace_all: true },
            ],
          },
        ],
      }),
      ctx,
    );
    assert.equal(eRetry.result.isError, undefined);
    assert.equal(
      readFileSync(path.join(tmpDir, "src/hello.txt"), "utf8").includes(
        "baz qux",
      ),
      false,
    );

    const filePath = path.join(tmpDir, "src/hello.txt");
    writeFileSync(filePath, readFileSync(filePath, "utf8") + "manual change\n");
    const eExternal = await registry.execute(
      "edit",
      JSON.stringify({
        files: [
          {
            path: "src/hello.txt",
            edits: [
              { old_text: "fresh", new_text: "overwrite", replace_all: true },
            ],
          },
        ],
      }),
      ctx,
    );
    assert.equal(
      (eExternal.result.meta?.files as Array<{ code?: string }>)[0]?.code,
      "STALE_FILE",
    );
    assert.match(readFileSync(filePath, "utf8"), /manual change/);

    // 7. list_dir sorts directories first and supports depth
    const ld = await registry.execute(
      "list_dir",
      JSON.stringify({ max_depth: 2 }),
      ctx,
    );
    assert.equal(ld.result.isError, undefined);
    assert.match(ld.result.content as string, /src\/\n  hello\.txt/);

    // 8. exec_command preserves the output tail under truncation and enforces timeouts.
    const commandRegistry = registerUniversalTools(new ToolRegistry(), {
      virtualized: true,
    });
    const commandResult = await commandRegistry.execute(
      "exec_command",
      JSON.stringify({
        command: "printf 'START\\n%030000d\\nEND_MARKER\\n' 0",
      }),
      ctx,
    );
    assert.equal(commandResult.result.isError, false);
    assert.equal(commandResult.result.truncated, true);
    assert.match(commandResult.result.content as string, /START/);
    assert.match(commandResult.result.content as string, /END_MARKER$/);

    const timedOut = await commandRegistry.execute(
      "exec_command",
      JSON.stringify({ command: "sleep 5", timeout_ms: 200 }),
      ctx,
    );
    assert.equal(timedOut.result.isError, true);
    assert.match(timedOut.result.content as string, /timed out/);

    // 9. path traversal blocked
    const escapeRes = await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: "../../etc/passwd" }] }),
      ctx,
    );
    assert.equal(escapeRes.result.isError, true);
    assert.match(
      escapeRes.result.content as string,
      /outside connected directories/,
    );

    const disconnected = await registry.execute(
      "write",
      JSON.stringify({
        path: path.join(otherDir, "blocked.txt"),
        content: "no",
      }),
      ctx,
    );
    assert.equal(disconnected.result.isError, true);
    assert.match(
      disconnected.result.content as string,
      /outside connected directories/,
    );

    symlinkSync(otherDir, path.join(tmpDir, "outside-link"));
    const linked = await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: "outside-link/connected.txt" }] }),
      ctx,
    );
    assert.equal(linked.result.isError, true);
    symlinkSync(
      path.join(otherDir, "via-dangling.txt"),
      path.join(tmpDir, "dangling-link"),
    );
    const dangling = await registry.execute(
      "write",
      JSON.stringify({ path: "dangling-link", content: "no" }),
      ctx,
    );
    assert.equal(dangling.result.isError, true);
    assert.equal(existsSync(path.join(otherDir, "via-dangling.txt")), false);

    // 10. read-only permission omits write/edit; sandboxed commands can write only to scratch.
    const roRegistry = registerUniversalTools(new ToolRegistry(), {
      permission: "read-only",
    });
    assert.deepEqual(
      roRegistry.getDefinitions().map((d) => d.name),
      [
        "read",
        "list_dir",
        "grep",
        "view_image",
        ...(supportsSandboxedCommands()
          ? ["exec_command", "exec_read_output"]
          : []),
      ],
    );

    // 11. headTailTruncate handles small maxChars without negative omitted count
    const smallTrunc = headTailTruncate("x".repeat(380), 350);
    assert.equal(smallTrunc.truncated, true);
    assert.equal(smallTrunc.text.includes("truncated -"), false);
    assert.ok(smallTrunc.text.length <= 350);

    // 12. Temporary directory is writable through an absolute path.
    const scratchPath = path.join(scratchDir, "note.txt");
    const scratchWrite = await registry.execute(
      "write",
      JSON.stringify({ path: scratchPath, content: "scratch" }),
      ctx,
    );
    assert.equal(scratchWrite.result.isError, undefined);
    assert.equal(readFileSync(scratchPath, "utf8"), "scratch");

    // 13. Multiple connections accept absolute paths but reject ambiguous relative paths.
    const multiCtx = {
      connectedDirs: [tmpDir, otherDir],
      tempDir: scratchDir,
      turn: 1,
    };
    const connectedPath = path.join(otherDir, "connected.txt");
    const connectedWrite = await registry.execute(
      "write",
      JSON.stringify({ path: connectedPath, content: "connected" }),
      multiCtx,
    );
    assert.equal(connectedWrite.result.isError, undefined);
    const ambiguous = await registry.execute(
      "read",
      JSON.stringify({ files: [{ path: "src/hello.txt" }] }),
      multiCtx,
    );
    assert.equal(ambiguous.result.isError, true);
    assert.match(ambiguous.result.content as string, /Use an absolute path/);
    const roots = await registry.execute("list_dir", "{}", multiCtx);
    assert.equal(roots.result.isError, undefined);
    assert.match(roots.result.content as string, new RegExp(otherDir));

    console.log("PASS: all 13 tool smoke checks succeeded.");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(scratchDir, { recursive: true, force: true });
    rmSync(otherDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
