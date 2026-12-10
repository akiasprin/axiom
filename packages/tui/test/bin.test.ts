import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

for (const [args, error] of [
  [["--docker", "--docker-sudo"], /Unknown option.*--docker-sudo/],
  [["--no-docker-sudo"], /--no-docker-sudo requires --docker/],
] as const) {
  test(`CLI rejects unsupported sudo options (${args.join(" ")})`, () => {
    const run = spawnSync(
      process.execPath,
      ["packages/tui/src/cli.ts", ...args],
      {
        encoding: "utf8",
      },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, error);
  });
}

test("CLI starts when invoked through its package-bin symlink", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "axiom-bin-test-"));
  const binary = path.join(dir, "axiom");
  try {
    symlinkSync(path.resolve("packages/tui/src/cli.ts"), binary);
    const run = spawnSync(process.execPath, [binary, "--help"], {
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Usage: axiom/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
