import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry } from "@axiom/core";
import { createViewImageTool } from "../src/tools/files/view_image.ts";

test("view_image rejects a path outside connected directories", async () => {
  const connected = mkdtempSync(
    path.join(os.tmpdir(), "axiom-image-connected-"),
  );
  const outside = mkdtempSync(path.join(os.tmpdir(), "axiom-image-outside-"));
  const outsideImage = path.join(outside, "pixel.png");
  writeFileSync(
    outsideImage,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  try {
    const registry = new ToolRegistry().register(createViewImageTool());
    const { result } = await registry.execute(
      "view_image",
      JSON.stringify({ path: outsideImage }),
      {
        connectedDirs: [connected],
        tempDir: connected,
        turn: 1,
      },
    );
    assert.equal(result.isError, true);
    assert.match(result.content as string, /outside connected directories/);
  } finally {
    rmSync(connected, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
