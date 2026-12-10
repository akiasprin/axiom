import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  SessionStore,
  WorktreeFlow,
  type Agent,
  type AgentEvent,
  type FlowSnapshot,
} from "@axiom/harness";
import { BridgeHost } from "../../tui/src/app/bridge_host.ts";
import { parseSessionFilesPayload } from "../src/session_files.ts";
import { BRIDGE_PAIRING_CODE } from "../src/auth.ts";
import {
  atomicPublishJson,
  BRIDGE_PROTOCOL_VERSION,
  encodeBridgeFrame,
  ensureBridgeDirectories,
  readBridgeFrames,
  type BridgeIpcRequest,
  type BridgeSessionFilesPayload,
} from "../src/protocol.ts";
import { BridgeServer } from "../src/server.ts";

const model = { id: "fixture", baseUrl: "https://example.test/v1" };
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);
function reply(text: string) {
  return {
    text,
    output: [
      {
        type: "message" as const,
        role: "assistant" as const,
        content: [{ type: "output_text" as const, text }],
      },
    ],
    toolCalls: [],
    latencyMs: 0,
    usage: {
      rawPromptTokens: 0,
      netPromptTokens: 0,
      cachedTokens: 0,
      uncachedPromptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      effectiveBilledTokens: 0,
    },
  };
}

async function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "links-")));
  const repo = path.join(root, "repo");
  const sessionsDir = path.join(root, "sessions");
  const bridgeDir = path.join(root, "bridge");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-b", "main");
  writeFileSync(path.join(repo, "report.md"), "MAIN");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-m",
    "initial",
  );
  const session = SessionStore.create({
    connectedDirs: [repo],
    modelId: model.id,
    permission: "read-write",
    sessionsDir,
    writer: true,
  });
  const server = new BridgeServer({
    bridgeDir,
    sessionsDir,
    allowedDirs: [repo],
    port: 0,
  });
  let host: BridgeHost | undefined;
  t.after(async () => {
    host?.close();
    session.close();
    await server.close();
    rmSync(session.header.tempDir, { force: true, recursive: true });
    rmSync(root, { force: true, recursive: true });
  });
  const { url } = await server.start();
  const paired = server.auth.exchangePairingCode(
    BRIDGE_PAIRING_CODE,
    "Viewer",
    "127.0.0.1",
  );
  assert.ok(paired.ok);
  const headers = { Cookie: paired.cookie.split(";")[0]! };
  const sid = session.header.id;
  const get = (id: string, src: string, kind = "file", download = false) =>
    fetch(
      `${url}/api/sessions/${sid}/entries/${id}/${kind}?src=${encodeURIComponent(src)}${download ? "&download=1" : ""}`,
      { headers },
    );
  const list = async () => {
    const response = await fetch(`${url}/api/sessions/${sid}/files`, {
      headers,
    });
    assert.equal(response.status, 200);
    return (await response.json()) as BridgeSessionFilesPayload;
  };
  // A relative path inside the Markdown file that `src` links to.
  const ref = (id: string, src: string, target: string, kind = "file") =>
    fetch(
      `${url}/api/sessions/${sid}/entries/${id}/${kind}?src=${encodeURIComponent(src)}&ref=${encodeURIComponent(target)}`,
      { headers },
    );
  const open = async (store = session) => {
    let publish!: (event: AgentEvent) => void;
    host = await BridgeHost.open({
      bridgeDir,
      session: store,
      agent: {
        subscribe(listener: (event: AgentEvent) => void) {
          publish = listener;
          return () => {};
        },
      } as unknown as Agent,
      modelId: model.id,
      tuiAttached: true,
      headless: false,
      callbacks: { onRemotePrompt() {}, onStopRun: () => true },
    });
    server.hub.scanSessions();
    await server.hub.getSnapshot(sid);
    return { host, publish };
  };
  const enter = async () => {
    const flow = new WorktreeFlow(session, repo);
    const { snapshot } = await flow.runner.run(flow.start().id);
    assert.equal(snapshot.state, "work");
    return { flow, snapshot, checkout: String(snapshot.data.checkout) };
  };
  const retain = (snapshot: FlowSnapshot) => {
    session.getFlowJournal().save({
      ...snapshot,
      revision: snapshot.revision + 1,
      state: "retained",
      lastEvent: "mark_retained",
      pending: undefined,
    });
  };
  return {
    session,
    server,
    repo,
    sessionsDir,
    bridgeDir,
    sid,
    get,
    list,
    ref,
    open,
    enter,
    retain,
  };
}

test("Bridge reads the originating checkout online, after retention and after reopening history", async (t) => {
  const { session, server, repo, sessionsDir, sid, get, open, enter, retain } =
    await fixture(t);
  const { snapshot, checkout } = await enter();
  const file = path.join(checkout, "report.md");
  const rel = "./report.md";
  const docs = session.filePath.replace(/\.jsonl$/, ".docs");
  mkdirSync(docs);
  writeFileSync(path.join(docs, "report.md"), "DOCS");
  writeFileSync(file, "A");
  writeFileSync(path.join(checkout, "plot.png"), png);
  writeFileSync(path.join(checkout, "说明 书.md"), "ONLY A");
  writeFileSync(path.join(session.header.tempDir, "report.md"), "SCRATCH");
  symlinkSync(path.join(repo, "report.md"), path.join(checkout, "escape"));
  const targets = [
    rel,
    `sandbox:${file}`,
    `sandbox:${docs}/report.md`,
    `${session.header.tempDir}/report.md`,
    `file://${repo}/report.md`,
    "escape",
    "../repository",
    "说明%20书.md:3#L3",
  ];
  const response = reply(
    targets.map((src) => `[Report](${src})`).join(" ") + " ![Plot](plot.png)",
  );
  session.appendItems([{ role: "user", content: "Show report" }]);
  const { host, publish } = await open();
  const { id: requestId } = session.beginModelTurn(model, 1, undefined, true, [
    checkout,
  ]).request;
  publish({ type: "turn_start", turn: 1 });
  publish({ type: "text_delta", turn: 1, delta: response.text });
  const live = host.getSnapshot().entries.at(-1)!.id;
  assert.equal((await get(live, rel)).status, 404);
  session.saveModelResponse(requestId, response);
  publish({ type: "model_response", turn: 1, requestId, response });
  publish({
    type: "turn_end",
    summary: { turn: 1, usage: response.usage, latencyMs: 0, toolCalls: [] },
    response,
  });
  session.closeModelTurn(requestId);
  const check = async (id: string) => {
    assert.equal(await (await get(id, rel)).text(), "A");
    assert.equal(await (await get(id, targets[1]!)).text(), "A");
    assert.equal(await (await get(id, targets[2]!)).text(), "DOCS");
    assert.equal(await (await get(id, targets[3]!)).text(), "SCRATCH");
    assert.equal(await (await get(id, targets[7]!)).text(), "ONLY A");
    assert.deepEqual(
      Buffer.from(await (await get(id, "plot.png", "media")).arrayBuffer()),
      png,
    );
    for (const src of [...targets.slice(4, 7), "report.md", "plot.png"])
      assert.equal((await get(id, src)).status, 404, src);
  };
  await check(live);
  retain(snapshot);
  const next = await enter();
  writeFileSync(path.join(next.checkout, "report.md"), "B");
  assert.equal(await (await get(live, rel)).text(), "A");
  host.close();
  session.close();
  server.hub.scanSessions();
  const saved = await server.hub.getSnapshot(sid);
  assert.equal(saved?.ownerId, "history");
  const id = saved.entries.at(-1)!.id;
  await check(id);
  const reopened = SessionStore.open(session.filePath, {
    sessionsDir,
    restoreTemp: false,
  });
  t.after(() => reopened.close());
  await open(reopened);
  writeFileSync(file, "UPDATED");
  const download = await get(id, rel, "file", true);
  assert.match(download.headers.get("content-disposition")!, /^attachment;/);
  assert.equal(await download.text(), "UPDATED");
  rmSync(file);
  assert.equal((await get(id, rel)).status, 404);
});

function saveReply(
  session: SessionStore,
  text: string,
  roots: readonly string[] = session.connectedDirs,
) {
  session.appendItems([{ role: "user", content: "show" }], "user_prompt");
  const { id } = session.beginModelTurn(
    model,
    1,
    undefined,
    false,
    roots,
  ).request;
  session.saveModelResponse(id, reply(text));
  session.closeModelTurn(id);
}

test("single-root replies survive connecting another directory, but fail when the root is removed", async (t) => {
  const { session, server, repo, sid, open, get, sessionsDir } =
    await fixture(t);
  const other = path.join(path.dirname(repo), "additional");
  mkdirSync(other);
  writeFileSync(path.join(other, "report.md"), "OTHER");
  const alternate = path.join(other, "report.md");
  const foreign = path.join(sessionsDir, "another.docs");
  mkdirSync(foreign);
  writeFileSync(path.join(foreign, "report.md"), "FOREIGN");
  const foreignFile = `${foreign}/report.md`;
  const text = `[Relative](report.md) [Other](${alternate}) [Foreign](${foreignFile})`;
  saveReply(session, text);
  session.connectDirectory(other);
  saveReply(session, text);
  const { host } = await open();
  const [first, second] = host
    .getSnapshot()
    .entries.filter((e) => e.kind === "agent");
  assert.equal(await (await get(first.id, "report.md")).text(), "MAIN");
  assert.equal((await get(first.id, alternate)).status, 404);
  assert.equal((await get(second.id, foreignFile)).status, 404);
  assert.equal((await get(second.id, "report.md")).status, 404);
  assert.equal(await (await get(second.id, alternate)).text(), "OTHER");
  host.close();
  session.close();
  server.hub.scanSessions();
  assert.equal((await server.hub.getSnapshot(sid))?.ownerId, "history");
  assert.equal((await get(second.id, alternate)).status, 404);
  assert.equal(await (await get(first.id, "report.md")).text(), "MAIN");
  renameSync(repo, repo + "-old");
  assert.equal((await get(first.id, "report.md")).status, 404);
});

test("relative paths in a linked Markdown file resolve in the reply's worktree and session folder", async (t) => {
  const { session, server, repo, sid, ref, open, enter } = await fixture(t);
  const { checkout } = await enter();
  const docs = session.filePath.replace(/\.jsonl$/, ".docs");
  mkdirSync(path.join(checkout, "guide", "img"), { recursive: true });
  mkdirSync(docs);
  writeFileSync(path.join(checkout, "guide", "doc.md"), "# Guide");
  writeFileSync(path.join(checkout, "guide", "img", "plot.png"), png);
  writeFileSync(path.join(checkout, "report.md"), "A");
  writeFileSync(path.join(docs, "notes.md"), "# Notes");
  writeFileSync(path.join(docs, "extra.txt"), "EXTRA");
  symlinkSync(
    path.join(repo, "report.md"),
    path.join(checkout, "guide", "escape"),
  );
  const notes = `sandbox:${docs}/notes.md`;
  saveReply(
    session,
    `[Guide](guide/doc.md) [Notes](${notes}) [Plot](guide/img/plot.png)`,
    [checkout],
  );
  const check = async (id: string) => {
    assert.deepEqual(
      Buffer.from(
        await (
          await ref(id, "guide/doc.md", "img/plot.png", "media")
        ).arrayBuffer(),
      ),
      png,
    );
    // The worktree's copy, not the main checkout's "MAIN".
    assert.equal(
      await (await ref(id, "guide/doc.md", "../report.md")).text(),
      "A",
    );
    assert.equal(await (await ref(id, notes, "extra.txt")).text(), "EXTRA");
    for (const [src, target] of [
      ["guide/doc.md", "../../report.md"],
      ["guide/doc.md", "escape"],
      ["guide/doc.md", `${checkout}/report.md`],
      ["guide/doc.md", `../${path.relative(checkout, docs)}/extra.txt`],
      [notes, `../${path.basename(session.filePath)}`],
      ["guide/img/plot.png", "../doc.md"],
    ])
      assert.equal(
        (await ref(id, src!, target!)).status,
        404,
        `${src} -> ${target}`,
      );
  };
  const { host } = await open();
  const id = host.getSnapshot().entries.at(-1)!.id;
  await check(id);
  host.close();
  session.close();
  server.hub.scanSessions();
  assert.equal((await server.hub.getSnapshot(sid))?.ownerId, "history");
  await check(id);
});

test("rewinding and reusing a message slot cannot redirect a link with identical text", async (t) => {
  const { session, server, sid, get, enter, retain } = await fixture(t);
  const text = "[Report](report.md)";
  const a = await enter();
  saveReply(session, text, [a.checkout]);
  const old = (await server.hub.getSnapshot(sid))!.entries.at(-1)!;
  retain(a.snapshot);
  session.rewindToUserMessage(1);
  const b = await enter();
  writeFileSync(path.join(b.checkout, "report.md"), "B");
  saveReply(session, text, [b.checkout]);
  const current = (await server.hub.getSnapshot(sid))!.entries.at(-1)!;
  assert.notEqual(current.id, old.id);
  assert.equal((await get(old.id, "report.md")).status, 404);
  assert.equal(await (await get(current.id, "report.md")).text(), "B");
});

test("a legacy relative link with worktree history never falls back to the only remaining copy", async (t) => {
  const { session, server, sid, get, enter, retain } = await fixture(t);
  const { snapshot, checkout } = await enter();
  session.appendItems([
    { role: "user", content: "Report" },
    ...reply("[Report](report.md)").output,
  ]);
  retain(snapshot);
  rmSync(path.join(checkout, "report.md"));
  session.close();
  const entry = (await server.hub.getSnapshot(sid))!.entries.at(-1)!;
  const response = await get(entry.id, "report.md");
  assert.equal(response.status, 404);
  assert.match(await response.text(), /regenerate/i);
});

test("interrupted replies cannot authorize images or files after streaming stops", async (t) => {
  const { repo, get, list, open } = await fixture(t);
  writeFileSync(path.join(repo, "plot.png"), png);
  const { host, publish } = await open();
  publish({ type: "turn_start", turn: 1 });
  publish({
    type: "text_delta",
    turn: 1,
    delta: "[Report](report.md) ![Plot](plot.png)",
  });
  publish({
    type: "model_retry",
    turn: 1,
    operation: "response",
    phase: "stream",
    reason: "Stream ended early",
    attempt: 1,
    maxRetries: 10,
    delayMs: 500,
    retryAt: 500,
    afterOutput: true,
  });
  const entry = host.getSnapshot().entries.at(-1)!;
  assert.ok(entry.kind === "agent" && entry.interrupted && !entry.streaming);
  assert.equal((await get(entry.id, "report.md")).status, 404);
  assert.equal((await get(entry.id, "plot.png", "media")).status, 404);
  assert.deepEqual((await list()).files, []);
});

test("the Files listing resolves each linked file once, as a click would, online and from history", async (t) => {
  const { session, server, sid, get, list, open, enter, retain } =
    await fixture(t);
  const a = await enter();
  const docs = session.filePath.replace(/\.jsonl$/, ".docs");
  mkdirSync(docs);
  mkdirSync(path.join(a.checkout, "out"));
  writeFileSync(path.join(docs, "notes.md"), "NOTES");
  writeFileSync(path.join(a.checkout, "report.md"), "A");
  writeFileSync(path.join(a.checkout, "plot.png"), png);
  writeFileSync(path.join(a.checkout, "out", "data.bin"), Buffer.from([0, 1]));
  writeFileSync(path.join(a.checkout, "out", "latin1.txt"), Buffer.from([233]));
  writeFileSync(path.join(a.checkout, "big.log"), "");
  truncateSync(path.join(a.checkout, "big.log"), 9 * 1024 * 1024);
  saveReply(
    session,
    "[Report](report.md) ![Plot](plot.png) [Data](out/data.bin) " +
      "[Text](out/latin1.txt) [Folder](out/) [Web](https://example.test/a.md) " +
      "[Big](big.log)",
    [a.checkout],
  );
  saveReply(
    session,
    `[Again](./report.md#intro) [Gone](gone.md) [Notes](sandbox:${docs}/notes.md) [Outside](../outside.md)`,
    [a.checkout],
  );
  retain(a.snapshot);
  const b = await enter();
  writeFileSync(path.join(b.checkout, "report.md"), "B");
  saveReply(session, "[Report](report.md)", [b.checkout]);

  const check = async () => {
    const listing = await list();
    const { files } = listing;
    assert.equal(listing.truncated, undefined);
    assert.deepEqual(parseSessionFilesPayload(listing), listing);
    assert.equal(new Set(files.map((item) => item.id)).size, 9);
    // The latest mention first, once per resolved file. Folders and web
    // links are not listed; the same name in two worktrees is two files.
    assert.deepEqual(
      files.map(({ name, folder, kind, status, via, mentions }) => [
        name,
        folder,
        kind,
        status,
        via,
        mentions,
      ]),
      [
        ["report.md", "", "markdown", "available", "file", 1],
        ["report.md", "", "markdown", "available", "file", 2],
        ["gone.md", "", "markdown", "missing", "file", 1],
        ["notes.md", "", "markdown", "available", "file", 1],
        ["outside.md", "..", "markdown", "unavailable", "file", 1],
        ["plot.png", "", "image", "available", "media", 1],
        ["data.bin", "out", "other", "available", "file", 1],
        ["latin1.txt", "out", "text", "available", "file", 1],
        ["big.log", "", "text", "too_large", "file", 1],
      ],
    );
    const [reportB, reportA, , notes, outside, plot, data, text, big] = files;
    assert.match(reportA!.location, /^Worktree/);
    assert.equal(notes!.location, "Session files");
    assert.equal(outside!.location, "");
    assert.equal(reportA!.src, "./report.md#intro");
    assert.equal(big!.bytes, 9 * 1024 * 1024);
    // Each entry opens through the reply that declared it.
    const body = async (item: (typeof files)[number]) =>
      get(item.entryId, item.src, item.via === "media" ? "media" : "file");
    assert.equal(await (await body(reportB!)).text(), "B");
    assert.equal(await (await body(reportA!)).text(), "A");
    assert.equal(await (await body(notes!)).text(), "NOTES");
    assert.deepEqual(Buffer.from(await (await body(plot!)).arrayBuffer()), png);
    // An unknown binary downloads instead of showing as text.
    const download = await body(data!);
    assert.match(download.headers.get("content-disposition")!, /^attachment;/);
    const shown = await body(text!);
    assert.equal(shown.headers.get("content-disposition"), null);
    assert.match(shown.headers.get("content-type")!, /^text\/plain/);
    return listing;
  };

  const { host } = await open();
  const live = await check();
  host.close();
  session.close();
  server.hub.scanSessions();
  assert.equal((await server.hub.getSnapshot(sid))?.ownerId, "history");
  assert.deepEqual(await check(), live);
  assert.equal(
    parseSessionFilesPayload({
      files: [{ ...live.files[0], via: "script" }],
    }),
    undefined,
  );
});

test("the Files listing collects line ranges and distinct references per file", async (t) => {
  const { session, server, sid, get, list, open, enter } = await fixture(t);
  const a = await enter();
  writeFileSync(
    path.join(a.checkout, "app.ts"),
    Array.from(
      { length: 12 },
      (_, i) => `export const line${i + 1} = ${i + 1};`,
    ).join("\n") + "\n",
  );
  saveReply(session, "[Range](app.ts:2-4) and [Single](app.ts:8)", [
    a.checkout,
  ]);
  saveReply(session, "[Anchor](app.ts#L10-L12)", [a.checkout]);

  const check = async () => {
    const listing = await list();
    assert.deepEqual(parseSessionFilesPayload(listing), listing);
    assert.equal(listing.files.length, 1);
    const [app] = listing.files;
    assert.equal(app!.mentions, 2);
    assert.equal(app!.src, "app.ts#L10-L12");
    assert.deepEqual(
      app!.references?.map(({ src, line, endLine }) => ({
        src,
        line,
        endLine,
      })),
      [
        { src: "app.ts#L10-L12", line: 10, endLine: 12 },
        { src: "app.ts:8", line: 8, endLine: undefined },
        { src: "app.ts:2-4", line: 2, endLine: 4 },
      ],
    );
    // Range links serve the underlying file cleanly.
    const rangeRef = app!.references![2]!;
    const res = await get(rangeRef.entryId, rangeRef.src, "file");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /export const line2 = 2;/);
    return listing;
  };

  const { host } = await open();
  const live = await check();
  host.close();
  session.close();
  server.hub.scanSessions();
  assert.equal((await server.hub.getSnapshot(sid))?.ownerId, "history");
  assert.deepEqual(await check(), live);
});

test("Files stays accurate across Bridge restarts, cancelled runs, omitted assistant roles, and edge link formats", async (t) => {
  const {
    repo,
    sessionsDir,
    bridgeDir,
    session,
    server,
    sid,
    list,
    open,
    enter,
  } = await fixture(t);
  const a = await enter();
  writeFileSync(path.join(a.checkout, "100%_notes.txt"), "line1\nline2\n");
  writeFileSync(path.join(a.checkout, "plot.png"), png);
  const scratchReal = realpathSync(session.header.tempDir);
  const scratchFile = path.join(scratchReal, "scratch.txt");
  writeFileSync(scratchFile, "SCRATCH");

  // Save a reply whose output message omits `role` (allowed by provider extractOutput).
  const turn = session.beginModelTurn(model, 1, undefined, false, [
    a.checkout,
  ]).request;
  const text =
    `[Percent](100%_notes.txt:L1-L2) [Encoded](100%_notes.txt%3A2) ` +
    `[Scratch](${scratchFile}) [OutsideA](./missing_out/a.md) [OutsideB](missing_out/a.md)[^1]\n\n` +
    `[^1]: ![Plot](plot.png)`;
  session.saveModelResponse(turn.id, {
    ...reply(text),
    output: [
      {
        type: "message",
        content: [{ type: "output_text", text }],
      } as unknown as ReturnType<typeof reply>["output"][number],
    ],
  });
  session.closeModelTurn(turn.id);

  const { host, publish } = await open();
  // A persisted response followed by an aborted run (no turn_end) still finalizes cleanly.
  const turn2 = session.beginModelTurn(model, 2, undefined, false, [
    a.checkout,
  ]).request;
  writeFileSync(path.join(a.checkout, "extra.ts"), "export const ok = true;\n");
  const text2 = "See [Extra](extra.ts:1)";
  session.saveModelResponse(turn2.id, reply(text2));
  session.closeModelTurn(turn2.id);
  publish({ type: "turn_start", turn: 2 });
  publish({ type: "text_delta", turn: 2, delta: text2 });
  publish({
    type: "model_response",
    turn: 2,
    requestId: turn2.id,
    response: reply(text2),
  });
  publish({
    type: "run_end",
    summary: {
      wallTimeMs: 0,
      turns: 1,
      hitMaxTurns: false,
      stopReason: "cancelled",
    },
  });

  // An unpersisted cancelled stream must be interrupted rather than left streaming.
  publish({ type: "turn_start", turn: 3 });
  publish({ type: "text_delta", turn: 3, delta: "[Never](never.ts)" });
  publish({
    type: "run_end",
    summary: {
      wallTimeMs: 0,
      turns: 1,
      hitMaxTurns: false,
      stopReason: "cancelled",
    },
  });

  const beforeRestart = await list();
  assert.deepEqual(
    beforeRestart.files.map((item) => [item.name, item.status, item.location]),
    [
      ["extra.ts", "available", "Worktree"],
      ["plot.png", "available", "Worktree"],
      ["100%_notes.txt", "available", "Worktree"],
      ["scratch.txt", "available", "Scratch"],
      ["a.md", "missing", "Worktree"],
    ],
  );
  const percentFile = beforeRestart.files.find(
    (item) => item.name === "100%_notes.txt",
  );
  assert.equal(percentFile?.references?.length, 2);
  assert.deepEqual(
    percentFile?.references?.map((ref) => [ref.line, ref.endLine]),
    [
      [2, undefined],
      [1, 2],
    ],
  );
  assert.equal(
    beforeRestart.files.some((item) => item.name === "never.ts"),
    false,
  );

  // Restart BridgeServer while the live BridgeHost stays alive.
  await server.close();
  const restarted = new BridgeServer({
    bridgeDir,
    sessionsDir,
    allowedDirs: [repo],
    port: 0,
  });
  t.after(() => restarted.close());
  const { url: restartedUrl } = await restarted.start();
  const paired2 = restarted.auth.exchangePairingCode(
    BRIDGE_PAIRING_CODE,
    "Viewer2",
    "127.0.0.1",
  );
  assert.ok(paired2.ok);
  const headers2 = { Cookie: paired2.cookie.split(";")[0]! };
  const liveAfterRestart = (await (
    await fetch(`${restartedUrl}/api/sessions/${sid}/files`, {
      headers: headers2,
    })
  ).json()) as BridgeSessionFilesPayload;
  assert.deepEqual(
    liveAfterRestart.files.map(({ name, status, via }) => [name, status, via]),
    beforeRestart.files.map(({ name, status, via }) => [name, status, via]),
  );

  // Close the live host so Bridge serves the exact same listing from history.
  host.close();
  session.close();
  const historyAfterRestart = (await (
    await fetch(`${restartedUrl}/api/sessions/${sid}/files`, {
      headers: headers2,
    })
  ).json()) as BridgeSessionFilesPayload;
  assert.deepEqual(
    historyAfterRestart.files.map(({ name, status, via }) => [
      name,
      status,
      via,
    ]),
    beforeRestart.files.map(({ name, status, via }) => [name, status, via]),
  );
});

test("Bridge adapts legacy entry_artifacts live hosts without waiting for entry_files timeout", async (t) => {
  const { repo, bridgeDir, server, list } = await fixture(t);
  const dirs = ensureBridgeDirectories(bridgeDir);
  const ownerId = "0123456789abcdef0123456789abcdef";
  const legacySid = "sess_legacy_host";
  const socketPath = path.join(dirs.socketsDir, `${ownerId}.sock`);
  const recordPath = path.join(dirs.sessionsDir, `${ownerId}.json`);
  const receivedTypes: string[] = [];
  const legacyServer = createServer((socket) => {
    readBridgeFrames(socket, (line) => {
      const req = JSON.parse(line) as BridgeIpcRequest;
      receivedTypes.push(req.type);
      if (req.type === "snapshot") {
        socket.write(
          encodeBridgeFrame({
            type: "reply",
            id: req.id,
            ok: true,
            status: 200,
            data: {
              version: BRIDGE_PROTOCOL_VERSION,
              ownerId,
              sessionId: legacySid,
              title: "Legacy host",
              workspace: path.basename(repo),
              model: model.id,
              permission: "read-write",
              tuiAttached: true,
              running: false,
              seq: 1,
              entries: [],
              interactions: [],
              queued: [],
            },
          })!,
        );
      } else if (req.type === "subscribe") {
        socket.write(
          encodeBridgeFrame({
            type: "reply",
            id: req.id,
            ok: true,
            status: 200,
            data: { resyncRequired: false, envelopes: [] },
          })!,
        );
      } else if (req.type === "entry_artifacts") {
        socket.write(
          encodeBridgeFrame({
            type: "reply",
            id: req.id,
            ok: true,
            status: 200,
            data: {
              artifacts: [
                {
                  id: "legacy123",
                  name: "report.md",
                  folder: "",
                  location: "repo",
                  kind: "markdown",
                  status: "available",
                  bytes: 4,
                  entryId: "a_1",
                  src: "report.md:1",
                  via: "file",
                  ts: "2026-01-01T00:00:00.000Z",
                  mentions: 1,
                },
              ],
            },
          })!,
        );
      }
      // Deliberately drop any unknown request type (such as entry_files) as older hosts do.
    });
  });
  t.after(() => {
    legacyServer.close();
    rmSync(recordPath, { force: true });
    rmSync(socketPath, { force: true });
  });
  await new Promise<void>((resolve) =>
    legacyServer.listen(socketPath, resolve),
  );
  atomicPublishJson(recordPath, {
    version: BRIDGE_PROTOCOL_VERSION,
    ownerId,
    sessionId: legacySid,
    title: "Legacy host",
    workspace: repo,
    runtime: "local",
    model: model.id,
    permission: "read-write",
    tuiAttached: true,
    headless: false,
    pid: process.pid,
    socketPath,
    startedAt: new Date().toISOString(),
  });

  // Also ensure `list` on the fixture session isn't unused; query legacySid directly via hub.
  const listing = await server.hub.listFiles(legacySid);
  assert.ok(listing);
  assert.equal(listing.files.length, 1);
  assert.equal(listing.files[0]!.name, "report.md");
  assert.equal(receivedTypes.includes("entry_artifacts"), true);
  assert.equal(receivedTypes.includes("entry_files"), false);
  assert.deepEqual((await list()).files, []);
});
