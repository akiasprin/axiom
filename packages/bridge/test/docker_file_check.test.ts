import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  SessionStore,
  WorktreeFlow,
  verifyMappedReplyWorktree,
} from "@axiom/harness";
import { dockerDefaults, dockerWorkspaceAlias } from "@axiom/settings";
import { BRIDGE_PAIRING_CODE } from "../src/auth.ts";
import { BridgeServer } from "../src/server.ts";

function initialCommit(workspace: string) {
  execFileSync("git", [
    "-C",
    workspace,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-qm",
    "base",
  ]);
}

/**
 * Create a stopped Docker-layout worktree fixture on disk:
 * host workspace + host sessionsDir, with journal, repository record, and
 * linked worktree pointers rewritten to Docker guest paths (`/workspace/<alias>`
 * and `/axiom-state`).
 */
async function dockerWorktreeFixture(t: TestContext) {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "file-check-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "repo, with space");
  const sessionsDir = path.join(root, "state");
  const scratch = path.join(sessionsDir, ".scratch");
  mkdirSync(scratch, { recursive: true });
  execFileSync("git", ["init", "-q", "--template=", "-b", "main", workspace]);
  initialCommit(workspace);

  const prevTempParent = process.env.AXIOM_TEMP_PARENT_DIR;
  process.env.AXIOM_TEMP_PARENT_DIR = scratch;
  const session = SessionStore.create({
    connectedDirs: [workspace],
    sessionsDir,
    modelId: "fixture",
    permission: "read-write",
    writer: true,
  });
  let sessionId: string;
  let requestId: string;
  let flowId: string;
  let checkout: string;
  try {
    const flow = new WorktreeFlow(session, workspace);
    const { snapshot } = await flow.runner.run(flow.start().id);
    assert.equal(snapshot.state, "work");
    checkout = String(snapshot.data.checkout);
    const turn = session.beginModelTurn(
      { id: "fixture", baseUrl: "https://example.test/v1" },
      1,
      undefined,
      false,
      [checkout],
    ).request;
    requestId = turn.id;
    sessionId = session.header.id;
    flowId = snapshot.id;
    const text = `[Report](report.md) [Missing](missing.md) ![Plot](plot.png) [Document](sandbox:${dockerDefaults.guestStateDir}/${sessionId}.docs/report.md)`;
    writeFileSync(path.join(checkout, "report.md"), "ORIGINAL");
    session.saveModelResponse(requestId, {
      text,
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        },
      ],
      toolCalls: [],
      usage: {
        rawPromptTokens: 0,
        netPromptTokens: 0,
        cachedTokens: 0,
        uncachedPromptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        effectiveBilledTokens: 0,
      },
      latencyMs: 1,
    });
    session.closeModelTurn(requestId);
  } finally {
    session.close();
    rmSync(session.header.tempDir, { recursive: true, force: true });
    if (prevTempParent === undefined) delete process.env.AXIOM_TEMP_PARENT_DIR;
    else process.env.AXIOM_TEMP_PARENT_DIR = prevTempParent;
  }

  const alias = dockerWorkspaceAlias(workspace);
  const guestRepo = `${dockerDefaults.guestWorkspaceRoot}/${alias}`;
  const guestState = dockerDefaults.guestStateDir;
  const journal = path.join(sessionsDir, `${sessionId}.jsonl`);
  const storage = path.join(`${journal}.flow-data`, flowId);
  const dotGitFile = path.join(checkout, ".git");
  const adminMatch = /^gitdir:\s*(.+)$/.exec(
    readFileSync(dotGitFile, "utf8").trim(),
  );
  assert.ok(adminMatch?.[1]);
  const adminDir = path.resolve(checkout, adminMatch[1]);
  const rewrite = (file: string) =>
    writeFileSync(
      file,
      readFileSync(file, "utf8")
        .replaceAll(workspace, guestRepo)
        .replaceAll(sessionsDir, guestState),
    );
  for (const file of [
    journal,
    `${journal}.flow-journal`,
    path.join(storage, "repository"),
    dotGitFile,
    path.join(adminDir, "gitdir"),
  ])
    rewrite(file);

  return {
    root,
    workspace,
    sessionsDir,
    scratch,
    journal,
    storage,
    checkout,
    adminDir,
    guestRepo,
    sessionId,
    requestId,
    flowId,
  };
}

async function checkMapped(
  journal: string,
  sessionsDir: string,
  workspace: string,
  guestRepo: string,
  requestId: string,
  flowId?: string,
) {
  const session = await SessionStore.openReadOnlyAsync(journal, {
    sessionsDir,
    includeDockerHistory: true,
  });
  try {
    const source = session.getReplyWorkspace(requestId);
    if (source?.kind !== "worktree") return false;
    return verifyMappedReplyWorktree(
      session,
      flowId ? { ...source, flowId } : source,
      {
        guestRepository: guestRepo,
        hostRepository: workspace,
        guestStateDir: dockerDefaults.guestStateDir,
        hostStateDir: sessionsDir,
      },
    );
  } finally {
    session.close();
  }
}

test("host-side Docker worktree check validates real mapped metadata without modifying the journal", async (t) => {
  const {
    workspace,
    sessionsDir,
    scratch,
    journal,
    storage,
    checkout,
    adminDir,
    guestRepo,
    requestId,
  } = await dockerWorktreeFixture(t);
  appendFileSync(journal, '{"partial":');
  const original = readFileSync(journal);

  assert.equal(
    await checkMapped(journal, sessionsDir, workspace, guestRepo, requestId),
    true,
  );
  assert.equal(
    await checkMapped(
      journal,
      sessionsDir,
      workspace,
      guestRepo,
      "f".repeat(24),
    ),
    false,
  );
  assert.equal(
    await checkMapped(
      journal,
      sessionsDir,
      workspace,
      guestRepo,
      requestId,
      randomUUID(),
    ),
    false,
  );

  // Tampering with the backlink or repository record fails closed.
  const backlink = path.join(adminDir, "gitdir");
  const savedBacklink = readFileSync(backlink, "utf8");
  writeFileSync(backlink, "/axiom-state/other/checkout/.git\n");
  assert.equal(
    await checkMapped(journal, sessionsDir, workspace, guestRepo, requestId),
    false,
  );
  writeFileSync(backlink, savedBacklink);
  assert.equal(
    await checkMapped(journal, sessionsDir, workspace, guestRepo, requestId),
    true,
  );

  const repoRecord = path.join(storage, "repository");
  const savedRecord = readFileSync(repoRecord, "utf8");
  rmSync(repoRecord);
  assert.equal(
    await checkMapped(journal, sessionsDir, workspace, guestRepo, requestId),
    false,
  );
  writeFileSync(repoRecord, savedRecord);

  rmSync(path.join(checkout, ".git"));
  assert.equal(
    await checkMapped(journal, sessionsDir, workspace, guestRepo, requestId),
    false,
  );

  assert.deepEqual(readFileSync(journal), original);
  assert.deepEqual(readdirSync(scratch), []);
  assert.equal(existsSync(`${journal}.lock`), false);
});

test("Git pointer validation rejects metadata outside the approved repository", async (t) => {
  const { journal, workspace, sessionsDir, guestRepo, requestId } =
    await dockerWorktreeFixture(t);
  const pointer = path.join(workspace, ".git");
  const common = path.join(workspace, "meta");
  const admin = path.join(common, "admin");
  renameSync(pointer, common);
  mkdirSync(admin);
  writeFileSync(pointer, "gitdir: meta/admin\n");
  writeFileSync(path.join(admin, "commondir"), "..\n");
  writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/main\n");
  assert.equal(
    await checkMapped(journal, sessionsDir, workspace, guestRepo, requestId),
    false,
  );

  writeFileSync(pointer, `gitdir: ${sessionsDir}\n`);
  assert.equal(
    await checkMapped(journal, sessionsDir, workspace, guestRepo, requestId),
    false,
  );
});

test("Bridge serves stopped Docker worktree files and images via standard GET without Docker", async (t) => {
  const { workspace, sessionsDir, checkout, sessionId, requestId } =
    await dockerWorktreeFixture(t);
  const server = new BridgeServer({
    bridgeDir: path.join(path.dirname(sessionsDir), "bridge"),
    sessionsDir,
    allowedDirs: [workspace],
    port: 0,
  });
  t.after(() => server.close());
  const { url } = await server.start();
  const snapshot = await server.hub.getSnapshot(sessionId);
  assert.equal(snapshot?.runtime, "docker");
  const entry = snapshot.entries.find(
    (item) => item.kind === "agent" && item.requestId === requestId,
  );
  assert.ok(entry);
  const paired = server.auth.exchangePairingCode(
    BRIDGE_PAIRING_CODE,
    "Fixture",
    "127.0.0.1",
  );
  assert.ok(paired.ok);
  const headers = { Cookie: paired.cookie.split(";")[0]! };
  const base = `${url}/api/sessions/${sessionId}/entries/${entry.id}`;
  const report = `${base}/file?src=report.md`;
  writeFileSync(path.join(workspace, "report.md"), "MAIN");
  writeFileSync(
    path.join(checkout, "plot.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  const docs = path.join(sessionsDir, sessionId + ".docs");
  mkdirSync(docs);
  writeFileSync(path.join(docs, "report.md"), "DOCS");
  const doc = `sandbox:${dockerDefaults.guestStateDir}/${sessionId}.docs/report.md`;
  const docUrl = `${base}/file?src=${encodeURIComponent(doc)}`;

  assert.equal(await (await fetch(docUrl, { headers })).text(), "DOCS");
  assert.equal((await fetch(report)).status, 401);
  assert.equal((await fetch(report, { method: "HEAD", headers })).status, 404);
  assert.equal(
    (
      await fetch(report, {
        method: "POST",
        headers: { ...headers, Origin: url },
      })
    ).status,
    404,
  );
  assert.equal(
    (await fetch(`${base}/file?src=missing.md`, { headers })).status,
    404,
  );
  assert.equal(
    (await fetch(`${base}/file?src=unlisted.md`, { headers })).status,
    404,
  );

  const [preview, download, image] = await Promise.all([
    fetch(report, { headers }),
    fetch(report + "&download=1", { headers }),
    fetch(`${base}/media?src=plot.png`, { headers }),
  ]);
  assert.equal(await preview.text(), "ORIGINAL");
  assert.equal(await download.text(), "ORIGINAL");
  assert.match(download.headers.get("content-disposition")!, /^attachment;/);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal((await server.hub.getSnapshot(sessionId))?.ownerId, "history");
});
