import assert from "node:assert/strict";
import test from "node:test";
import { parseEntryFileLink } from "../src/entry_file.ts";
import {
  decodeUriComponentSafe,
  parseFileLineTarget,
  sessionFileKind,
  stripFileLineSuffix,
} from "../src/file_link_target.ts";
import { markdownImagePath, markdownTargets } from "../src/hub_helpers.ts";
import {
  parseLegacyArtifactsPayload,
  parseSessionFilesPayload,
} from "../src/session_files.ts";

test("parseFileLineTarget parses single lines, line ranges, columns, :L suffixes, %3A colons, and GitHub line anchors", () => {
  assert.deepEqual(parseFileLineTarget("src/app.ts:42"), {
    line: 42,
    endLine: 42,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts:10-25"), {
    line: 10,
    endLine: 25,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts:25-10"), {
    line: 10,
    endLine: 25,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts:42:8"), {
    line: 42,
    endLine: 42,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts:10:2-20:9"), {
    line: 10,
    endLine: 20,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts:L42"), {
    line: 42,
    endLine: 42,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts:L10-L25"), {
    line: 10,
    endLine: 25,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts%3A10-25"), {
    line: 10,
    endLine: 25,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts#L42"), {
    line: 42,
    endLine: 42,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts#L42-L50"), {
    line: 42,
    endLine: 50,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts#L42C5-L50C12"), {
    line: 42,
    endLine: 50,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts#L50-42"), {
    line: 42,
    endLine: 50,
  });
  assert.deepEqual(parseFileLineTarget("docs/report.md:3#L3"), {
    line: 3,
    endLine: 3,
  });
  assert.deepEqual(parseFileLineTarget("docs/report.md#usage"), {
    fragment: "usage",
  });
  assert.deepEqual(parseFileLineTarget("docs/report.md:12#usage"), {
    line: 12,
    endLine: 12,
    fragment: "usage",
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts:42?download=1"), {
    line: 42,
    endLine: 42,
  });
  assert.deepEqual(parseFileLineTarget("src/app.ts:0"), {});
  assert.equal(stripFileLineSuffix("src/app.ts:10:2-20:9"), "src/app.ts");
  assert.equal(stripFileLineSuffix("README.md:L10-L20"), "README.md");
  assert.equal(stripFileLineSuffix("README.md%3A10"), "README.md");
  assert.equal(
    decodeUriComponentSafe("reports/100%20done%50%.md"),
    "reports/100 doneP%.md",
  );
  assert.equal(sessionFileKind("packages/bridge/src/session_files.ts"), "code");
});

test("parseEntryFileLink and markdownImagePath handle ranges, :L, %3A, literal %, and footnote images", () => {
  assert.deepEqual(parseEntryFileLink("src/app.ts:10-25"), {
    filePath: "src/app.ts",
    download: false,
    line: 10,
    endLine: 25,
  });
  assert.deepEqual(parseEntryFileLink("src/app.ts:10:4"), {
    filePath: "src/app.ts",
    download: false,
    line: 10,
    endLine: 10,
  });
  assert.deepEqual(parseEntryFileLink("README.md:L10-L20"), {
    filePath: "README.md",
    download: false,
    line: 10,
    endLine: 20,
  });
  assert.deepEqual(parseEntryFileLink("README.md%3A12"), {
    filePath: "README.md",
    download: false,
    line: 12,
    endLine: 12,
  });
  assert.deepEqual(parseEntryFileLink("reports/100%_done.md:5"), {
    filePath: "reports/100%_done.md",
    download: false,
    line: 5,
    endLine: 5,
  });
  assert.equal(markdownImagePath("charts/100%_cpu.png"), "charts/100%_cpu.png");
  assert.deepEqual(parseEntryFileLink("sandbox:/workspace/src/app.ts:12-18"), {
    filePath: "/workspace/src/app.ts",
    download: false,
    line: 12,
    endLine: 18,
  });
  assert.deepEqual(parseEntryFileLink("file:///workspace/report.txt#L2-L5"), {
    filePath: "/workspace/report.txt",
    download: false,
    line: 2,
    endLine: 5,
  });
  assert.deepEqual(parseEntryFileLink("docs/guide.md#setup"), {
    filePath: "docs/guide.md",
    download: false,
    fragment: "setup",
  });
  assert.deepEqual(
    markdownTargets("Look[^1]\n\n[^1]: ![Plot](plot.png)", "image"),
    ["plot.png"],
  );
  assert.deepEqual(
    markdownTargets("Unreferenced\n\n[^1]: ![Plot](plot.png)", "image"),
    [],
  );
});

test("parseSessionFilesPayload and parseLegacyArtifactsPayload validate references and reject malformed ranges", () => {
  const base = {
    id: "abc123",
    name: "main.ts",
    folder: "src",
    location: "repo",
    kind: "code" as const,
    status: "available" as const,
    bytes: 120,
    entryId: "reply-2",
    src: "src/main.ts:10-15",
    via: "file" as const,
    ts: "2026-01-01T00:00:00.000Z",
    mentions: 2,
  };
  const withRefs = {
    files: [
      {
        ...base,
        references: [
          {
            entryId: "reply-2",
            src: "src/main.ts:10-15",
            ts: "2026-01-01T00:01:00.000Z",
            line: 10,
            endLine: 15,
          },
          {
            entryId: "reply-1",
            src: "src/main.ts:3",
            ts: "2026-01-01T00:00:00.000Z",
            line: 3,
          },
        ],
      },
    ],
  };
  assert.deepEqual(parseSessionFilesPayload(withRefs), withRefs);
  assert.deepEqual(parseSessionFilesPayload({ files: [base] }), {
    files: [base],
  });
  assert.deepEqual(
    parseLegacyArtifactsPayload({ artifacts: [base], truncated: true }),
    { files: [base], truncated: true },
  );
  assert.equal(
    parseSessionFilesPayload({
      files: [
        {
          ...base,
          references: [
            {
              entryId: "reply-1",
              src: "src/main.ts:15-10",
              ts: "2026-01-01T00:00:00.000Z",
              line: 15,
              endLine: 10,
            },
          ],
        },
      ],
    }),
    undefined,
  );
  assert.equal(
    parseSessionFilesPayload({
      files: [
        {
          ...base,
          references: [
            {
              entryId: "reply-1",
              src: "src/main.ts:0",
              ts: "2026-01-01T00:00:00.000Z",
              line: 0,
            },
          ],
        },
      ],
    }),
    undefined,
  );
});
