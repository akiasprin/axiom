import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";

const cli = new URL("../src/cli.ts", import.meta.url).href;
const fixture = `
  import { main } from ${JSON.stringify(cli)};
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/responses')) throw new Error('UNEXPECTED_MODEL_REQUEST');
    return Response.json({ data: [] });
  };
  try { await main(process.argv.slice(1)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
`;

function startCli(
  directory: string,
  workspace: string,
  sessions: string,
  resume?: string,
) {
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      fixture,
      "--",
      "--broadcast",
      "--api-key",
      "fixture",
      "--model",
      "fixture",
      "--connect",
      workspace,
      "--sessions-dir",
      sessions,
      ...(resume ? ["--resume", resume] : []),
    ],
    {
      env: {
        PATH: process.env.PATH,
        AXIOM_TEMP_PARENT_DIR: directory,
        AXIOM_BROADCAST_DIR: path.join(directory, "broadcast"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let output = "";
  let errors = "";
  let finished = false;
  child.stdout.setEncoding("utf8").on("data", (text) => {
    output += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text) => {
    errors += text;
  });
  const exit = new Promise<number | null>((resolve) =>
    child.once("close", (code) => {
      finished = true;
      resolve(code);
    }),
  );
  const send = (command: string) => child.stdin.write(`${command}\n`);
  const waitFor = async (pattern: RegExp, from = 0) => {
    const deadline = Date.now() + 4000;
    do {
      const match = pattern.exec(output.slice(from));
      if (match) return match;
      if (finished) break;
      await delay(10);
    } while (Date.now() < deadline);
    assert.fail(
      `Expected ${pattern} in CLI output:\n${output.slice(from)}\n${errors}`,
    );
  };
  return {
    child,
    exit,
    send,
    waitFor,
    get output() {
      return output;
    },
    async command(command: string, pattern: RegExp) {
      const from = output.length;
      send(command);
      return await waitFor(pattern, from);
    },
    async status() {
      const [, id, owner] = await this.command(
        "/broadcast status",
        /Shared status \(([\w-]+), owner ([a-f0-9]{32})\):/,
      );
      return { id: id!, owner: owner! };
    },
    async stop() {
      send("/exit");
      assert.equal(await exit, 0, errors);
      assert.doesNotMatch(output + errors, /UNEXPECTED_MODEL_REQUEST/);
    },
  };
}

function setup(t: TestContext) {
  const directory = mkdtempSync(path.join(tmpdir(), "bp-"));
  const workspace = path.join(directory, "work");
  const other = path.join(directory, "other");
  const sessions = path.join(directory, "sessions");
  mkdirSync(workspace);
  mkdirSync(other);
  mkdirSync(sessions);
  const clis: ReturnType<typeof startCli>[] = [];
  t.after(async () => {
    for (const cli of clis) cli.child.kill("SIGKILL");
    await Promise.all(clis.map((cli) => cli.exit));
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    workspace,
    other,
    sessions,
    start(root = workspace, resume?: string) {
      const cli = startCli(directory, root, sessions, resume);
      clis.push(cli);
      return cli;
    },
  };
}

test(
  "native CLI broadcasts live messages only to authorized recipients and filters queries after audience changes",
  { timeout: 15_000 },
  async (t) => {
    const scope = setup(t);
    const alias = path.join(scope.directory, "alias");
    symlinkSync(scope.workspace, alias, "dir");
    const [a, b, c, d] = [
      scope.start(),
      scope.start(alias),
      scope.start(),
      scope.start(scope.other),
    ];
    const [first, second, , outsider] = await Promise.all([
      a.status(),
      b.status(),
      c.status(),
      d.status(),
    ]);
    const rows = (id: string, text: string) =>
      new RegExp(`${id} \\([a-f0-9]{32}\\): ${text}`);
    await a.command(
      `/broadcast notify ${second.id},${outsider.id} rejected-message`,
      /Unknown or unauthorized broadcast recipient/,
    );
    await a.command(
      `/broadcast set * visible-to-group`,
      /Shared status updated/,
    );
    await Promise.all([
      b.waitFor(new RegExp(`Shared status changed: ${first.id}`)),
      c.waitFor(new RegExp(`Shared status changed: ${first.id}`)),
    ]);
    await c.command("/broadcast status", rows(first.id, "visible-to-group"));
    await d.command("/broadcast status", /No discoverable peers/);
    assert.doesNotMatch(d.output, /visible-to-group|Shared status changed:/);

    const cBefore = c.output.length;
    await a.command(
      `/broadcast set ${second.id} targeted-status`,
      /Shared status updated/,
    );
    await c.waitFor(new RegExp(`Shared status changed: ${first.id}`), cBefore);
    await b.command("/broadcast status", rows(first.id, "targeted-status"));
    await c.command("/broadcast status", rows(first.id, "no visible status"));
    assert.doesNotMatch(c.output, /targeted-status/);

    await a.command(
      `/broadcast notify ${second.id},${second.id} targeted-message`,
      /Broadcast delivered to 1 conversation/,
    );
    await b.waitFor(new RegExp(`Broadcast from ${first.id}: targeted-message`));
    assert.equal(
      b.output.match(/Broadcast from .*: targeted-message/g)?.length,
      1,
    );
    assert.doesNotMatch(b.output + c.output + d.output, /rejected-message/);
    assert.doesNotMatch(c.output + d.output, /targeted-message/);
    await a.command(
      "/broadcast notify * group-message",
      /Broadcast delivered to 2 conversation/,
    );
    await Promise.all([b.waitFor(/group-message/), c.waitFor(/group-message/)]);
    assert.doesNotMatch(d.output, /group-message/);
    assert.doesNotMatch(
      readFileSync(path.join(scope.sessions, `${second.id}.jsonl`), "utf8"),
      /targeted-message|targeted-status|group-message/,
    );

    await a.command("/broadcast clear", /Shared status cleared/);
    await b.command("/broadcast status", rows(first.id, "no visible status"));
    await b.stop();
    await a.command(
      `/broadcast notify ${second.id} offline-message`,
      new RegExp(`Offline: ${second.id}`),
    );
    await Promise.all([a.stop(), c.stop(), d.stop()]);
  },
);

test(
  "late peers refresh status, timeouts report unavailable, and new or resumed conversations get fresh owners",
  { timeout: 15_000 },
  async (t) => {
    const scope = setup(t);
    const a = scope.start();
    const first = await a.status();
    await a.command(
      "/broadcast set * available-before-peer",
      /Shared status updated/,
    );
    const b = scope.start();
    await b.status();
    await b.command(
      "/broadcast status",
      new RegExp(`${first.owner}\\): available-before-peer`),
    );

    try {
      assert.equal(a.child.kill("SIGSTOP"), true);
      await b.command(
        "/broadcast status",
        new RegExp(`${first.owner}\\): unavailable`),
      );
    } finally {
      a.child.kill("SIGCONT");
    }

    await a.command("/new", /Started new session:/);
    const replacement = await a.status();
    assert.notEqual(replacement.id, first.id);
    assert.notEqual(replacement.owner, first.owner);
    const before = b.output.length;
    await b.command(
      "/broadcast status",
      new RegExp(`${replacement.owner}\\): no visible status`),
    );
    assert.doesNotMatch(b.output.slice(before), new RegExp(first.owner));

    a.child.kill("SIGKILL");
    await a.exit;
    await b.command("/broadcast status", /No discoverable peers/);
    const resumed = scope.start(scope.workspace, replacement.id);
    const restored = await resumed.status();
    assert.equal(restored.id, replacement.id);
    assert.notEqual(restored.owner, replacement.owner);
    await b.command(
      "/broadcast status",
      new RegExp(`${restored.owner}\\): no visible status`),
    );
    await resumed.stop();
    await b.command("/broadcast status", /No discoverable peers/);
    await b.stop();
  },
);

test(
  "a status reply that arrives after its activation is withdrawn is discarded",
  { timeout: 10_000 },
  async (t) => {
    const scope = setup(t);
    const cli = scope.start();
    await cli.status();
    const ownerId = randomBytes(16).toString("hex");
    const peer = { ownerId, conversationId: "retiring-peer" };
    const root = realpathSync(path.join(scope.directory, "broadcast"));
    const group = createHash("sha256")
      .update(realpathSync(scope.workspace))
      .digest("hex");
    const entry = path.join(root, "groups", group, `${ownerId}.json`);
    const name = `${ownerId}.sock`;
    const localEndpoint = path.join(root, "sockets", name);
    const endpoint =
      Buffer.byteLength(localEndpoint) <= 100
        ? localEndpoint
        : path.join(
            realpathSync("/tmp"),
            `axiom-broadcast-${process.getuid!()}`,
            name,
          );
    const server = createServer((socket) => {
      socket.once("data", () => {
        rmSync(entry);
        socket.end(
          `${JSON.stringify({ version: 1, owner: peer, revision: 1, text: "stale-status" })}\n`,
        );
      });
    });
    server.listen(endpoint);
    await once(server, "listening");
    try {
      writeFileSync(entry, JSON.stringify({ version: 1, ...peer }), {
        mode: 0o600,
      });
      await cli.command("/broadcast status", /No discoverable peers/);
      assert.doesNotMatch(cli.output, /stale-status/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await cli.stop();
  },
);

test(
  "durable inbox replays offline messages, freezes wildcard recipients, and acknowledges independently",
  { timeout: 20_000 },
  async (t) => {
    const scope = setup(t);
    const [a, b, c, outsider] = [
      scope.start(),
      scope.start(),
      scope.start(),
      scope.start(scope.other),
    ];
    const [sender, offline, online, other] = await Promise.all([
      a.status(),
      b.status(),
      c.status(),
      outsider.status(),
    ]);
    await b.stop();
    await a.command(
      `/broadcast notify ${offline.id} lost-live-message`,
      new RegExp(`Offline: ${offline.id}`),
    );
    await a.command(
      `/broadcast notify --persist --id rejected ${online.id},${other.id} cross-group-message`,
      /Unknown or unauthorized broadcast recipient/,
    );
    await a.command(
      "/broadcast notify --persist --id release-42 * durable-release",
      /Durable message release-42 committed for 2 conversation/,
    );
    await c.waitFor(/Inbox message from .*: durable-release/);
    const late = scope.start();
    await late.status();
    await a.command(
      "/broadcast notify --persist --id release-42 * durable-release",
      /release-42 already committed for 2 conversation/,
    );
    await a.command(
      "/broadcast notify --persist --id release-42 * changed-text",
      /Message ID is already used for a different durable broadcast/,
    );
    await a.command(
      `/broadcast notify --persist --id release-42 ${online.id} durable-release`,
      /Message ID is already used for a different durable broadcast/,
    );
    assert.equal(
      c.output.match(/Inbox message from .*: durable-release/g)?.length,
      1,
    );
    await late.command("/inbox", /Inbox is empty/);
    await outsider.command("/inbox", /Inbox is empty/);

    const restored = scope.start(scope.workspace, offline.id);
    await restored.waitFor(/Inbox: 1 pending message\(s\)\. Use \/inbox/);
    const row = new RegExp(
      `([a-f0-9]{64}\\.[a-f0-9]{24}) \\| ${sender.id} \\| durable-release`,
    );
    const [, restoredDelivery] = await restored.command("/inbox", row);
    const [, onlineDelivery] = await c.command("/inbox", row);
    assert.notEqual(restoredDelivery, onlineDelivery);
    assert.doesNotMatch(
      restored.output + c.output + outsider.output + late.output,
      /lost-live-message|cross-group-message|changed-text/,
    );
    await c.command(
      `/inbox ack ${restoredDelivery}`,
      /Unknown inbox delivery for this conversation/,
    );
    await outsider.command(
      `/inbox ack ${restoredDelivery}`,
      /Unknown inbox delivery for this conversation/,
    );
    await restored.command(
      `/inbox ack ${restoredDelivery}`,
      /Inbox message acknowledged/,
    );
    await restored.command(
      `/inbox ack ${restoredDelivery}`,
      /Inbox message already acknowledged/,
    );
    await restored.command("/inbox", /Inbox is empty/);
    await c.command("/inbox", row);

    const base = path.join(scope.directory, "broadcast");
    const messages = readdirSync(path.join(base, "messages"));
    const markers = readdirSync(path.join(base, "acks"));
    assert.equal(messages.length, 1);
    assert.equal(markers.length, 1);
    assert.equal(
      statSync(path.join(base, "messages", messages[0]!)).mode & 0o777,
      0o600,
    );
    assert.equal(
      statSync(path.join(base, "acks", markers[0]!)).mode & 0o777,
      0o600,
    );
    assert.doesNotMatch(
      readFileSync(path.join(scope.sessions, `${offline.id}.jsonl`), "utf8"),
      /durable-release|lost-live-message/,
    );
    await c.command("/new", /Started new session:/);
    await c.command("/inbox", /Inbox is empty/);
    const oldConversation = scope.start(scope.workspace, online.id);
    await oldConversation.command("/inbox", row);
    await restored.stop();
    const afterAck = scope.start(scope.workspace, offline.id);
    await afterAck.command("/inbox", /Inbox is empty/);
    await Promise.all([
      a.stop(),
      c.stop(),
      outsider.stop(),
      late.stop(),
      oldConversation.stop(),
      afterAck.stop(),
    ]);
  },
);

test(
  "concurrent senders can use the same local message ID and staged records stay invisible",
  { timeout: 15_000 },
  async (t) => {
    const scope = setup(t);
    const [a, b, c] = [scope.start(), scope.start(), scope.start()];
    const [first, second, recipient] = await Promise.all([
      a.status(),
      b.status(),
      c.status(),
    ]);
    await Promise.all([
      a.command(
        `/broadcast notify --persist --id same ${recipient.id} from-first`,
        /same committed for 1 conversation/,
      ),
      b.command(
        `/broadcast notify --persist --id same ${recipient.id} from-second`,
        /same committed for 1 conversation/,
      ),
    ]);
    const root = path.join(scope.directory, "broadcast");
    const messagesDir = path.join(root, "messages");
    const files = readdirSync(messagesDir).sort();
    assert.equal(files.length, 2);
    const group = files[0]!.split(".")[0];
    const syntheticKey = randomBytes(32).toString("hex");
    writeFileSync(
      path.join(messagesDir, `${group}.${syntheticKey}.json.interrupted.tmp`),
      '{"version":1,',
    );
    const row = new RegExp(
      `([a-f0-9]{64}\\.[a-f0-9]{24}) \\| ${first.id} \\| from-first`,
    );
    const [, id] = await c.command("/inbox", row);
    const ackDir = path.join(root, "acks");
    writeFileSync(path.join(ackDir, `${group}.${id}.ack.interrupted.tmp`), "");
    await c.command("/inbox", row);
    await c.command("/inbox", new RegExp(`${second.id} \\| from-second`));
    assert.equal(
      readdirSync(ackDir).filter((file) => file.endsWith(".ack")).length,
      0,
    );
    await c.command(`/inbox ack ${id}`, /Inbox message acknowledged/);
    await c.command("/inbox", /Inbox: 1 pending message/);
    assert.equal(
      readdirSync(ackDir).filter((file) => file.endsWith(".ack")).length,
      1,
    );
    await Promise.all([a.stop(), b.stop(), c.stop()]);
  },
);

test(
  "a committed inbox message survives a missed hint and both conversations restarting",
  { timeout: 15_000 },
  async (t) => {
    const scope = setup(t);
    const [a, b] = [scope.start(), scope.start()];
    const [sender, recipient] = await Promise.all([a.status(), b.status()]);
    const send = `/broadcast notify --persist --id missed-hint ${recipient.id} available-after-restart`;
    try {
      assert.equal(b.child.kill("SIGSTOP"), true);
      await a.command(send, /missed-hint committed for 1 conversation/);
      assert.doesNotMatch(b.output, /available-after-restart/);
    } finally {
      b.child.kill("SIGKILL");
    }
    a.child.kill("SIGKILL");
    await Promise.all([a.exit, b.exit]);

    const resumedB = scope.start(scope.workspace, recipient.id);
    await resumedB.waitFor(/Inbox: 1 pending message\(s\)\. Use \/inbox/);
    await resumedB.command("/inbox", /\| available-after-restart/);
    const resumedA = scope.start(scope.workspace, sender.id);
    await resumedA.command(
      send,
      /missed-hint already committed for 1 conversation/,
    );
    await resumedB.command(
      "/inbox",
      /Inbox: 1 pending message\(s\), page 1\/1/,
    );
    await Promise.all([resumedA.stop(), resumedB.stop()]);
  },
);
