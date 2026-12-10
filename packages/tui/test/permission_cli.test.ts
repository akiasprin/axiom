import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { permissionModes, type PermissionMode } from "@axiom/core";
import {
  BridgeServer,
  type BridgeSessionRecord,
  type BridgeSlashCommandResult,
} from "../../bridge/src/index.ts";
import { ScheduleHost } from "../src/app/schedule_host.ts";
import { connectAttachedTerminal } from "../src/app/tui_attach.ts";
import { connectDockerAttachHost } from "../src/docker/docker_terminal.ts";
import { FakeTerminal } from "./helpers.ts";

// Docker uses its normal authenticated pipes, without requiring a Docker daemon.
async function cliSession(
  t: TestContext,
  runtime: "Docker" | "Native",
  permission: PermissionMode,
) {
  const root = mkdtempSync(path.join(tmpdir(), "axiom-permission-"));
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const bridgeDir = path.join(root, "bridge");
  const sessionsDir = path.join(root, "sessions");
  const server = new BridgeServer({
    bridgeDir,
    port: 0,
    allowedDirs: [workspace],
    sessionsDir,
  });
  const cli = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "packages/tui/src/cli.ts",
      ...(runtime === "Docker"
        ? ["--virtualized", "--docker-transport", "--docker-terminal"]
        : ["--api-key=fixture", "--base-url=http://127.0.0.1:1"]),
      "--bridge-headless",
      "--browser=off",
      `--permission=${permission}`,
      `--connect=${workspace}`,
      `--sessions-dir=${sessionsDir}`,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AXIOM_TEMP_PARENT_DIR: root,
        AXIOM_BRIDGE_DIR: bridgeDir,
      },
    },
  );
  const closed = once(cli, "close");
  const dispose =
    runtime === "Native"
      ? undefined
      : connectDockerAttachHost(
          cli.stdout,
          cli.stderr,
          cli.stdin,
          "workspace",
          async (line) => line,
          {
            handle: async (message, reply) => {
              if (message.type === "model_request")
                reply({
                  type: "model_error",
                  id: message.id,
                  message: "No gateway",
                });
            },
            close() {},
          },
          undefined,
          { directory: workspace, permission },
          undefined,
          undefined,
          (onDue) =>
            new ScheduleHost({
              directory: path.join(root, "schedules"),
              onDue,
            }),
          bridgeDir,
        );
  t.after(async () => {
    cli.kill();
    await closed;
    dispose?.();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const records = server.hub.dirs.sessionsDir;
  const readRecord = (file: string) =>
    JSON.parse(
      readFileSync(path.join(records, file), "utf8"),
    ) as BridgeSessionRecord;
  let name: string | undefined;
  for (let i = 0; i < 500 && cli.exitCode === null; i++) {
    name = readdirSync(records).find(
      (file) => file.endsWith(".json") && readRecord(file).attachSocketPath,
    );
    if (name) break;
    await delay(10);
  }
  assert.ok(
    name,
    `${runtime} CLI did not register with Bridge (exit ${cli.exitCode})`,
  );
  const record = () => readRecord(name);
  const { sessionId, attachSocketPath } = record();
  assert.ok(attachSocketPath);
  await server.start();
  const command = (text: string) =>
    server.hub.sendCommand(sessionId, { op: "slash", text });
  const journal = () =>
    readFileSync(path.join(sessionsDir, `${sessionId}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((item) => item.type === "session_permission")
      .map((item) => item.permission);
  return {
    command,
    record,
    journal,
    attachSocketPath,
    snapshot: () => server.hub.getSnapshot(sessionId),
  };
}

for (const runtime of ["Native", "Docker"] as const) {
  test(
    `${runtime} WebUI and attached TUI switch the same read-write session through /permission`,
    { timeout: 15_000 },
    async (t) => {
      const { command, record, journal, attachSocketPath, snapshot } =
        await cliSession(t, runtime, "read-write");
      const modes = await command("/permission");
      assert.deepEqual(
        (modes.data as BridgeSlashCommandResult).permissions,
        permissionModes,
      );
      const bypass = await command("/permission bypass-permissions");
      assert.equal(bypass.ok, true, bypass.error);
      assert.equal(record().permission, "bypass-permissions");
      assert.equal((await snapshot())?.permission, "bypass-permissions");
      assert.equal((await command("/permission read-only")).ok, true);
      assert.equal(record().permission, "read-only");
      const terminal = new FakeTerminal(120, 30);
      const done = connectAttachedTerminal(attachSocketPath, {
        terminalDevice: terminal,
      });
      await terminal.waitFor(/Message/);
      const submit = (line: string) => {
        terminal.output = "";
        terminal.send(`\x1b[200~${line}\x1b[201~`);
        terminal.send("\r");
      };
      submit("/permission read-write");
      await terminal.waitFor(/Permission: read-write/);
      submit("/permission");
      await terminal.waitFor(/Choose a permission/);
      terminal.send("\x1b[B");
      terminal.send("\r");
      await terminal.waitFor(/Permission: bypass-permissions/);
      assert.equal(record().permission, "bypass-permissions");
      assert.equal((await snapshot())?.permission, "bypass-permissions");
      assert.equal((await command("/permission read-write")).ok, true);
      submit("/permission bypass-permissions");
      await terminal.waitFor(/Permission: bypass-permissions/);
      assert.equal(record().permission, "bypass-permissions");
      assert.deepEqual(journal(), [
        "bypass-permissions",
        "read-only",
        "read-write",
        "bypass-permissions",
        "read-write",
        "bypass-permissions",
      ]);
      submit("/exit");
      assert.equal((await done).reason, "detached");
    },
  );
}

test(
  "Docker read-only mounts limit /permission choices and leave the journal unchanged",
  { timeout: 10_000 },
  async (t) => {
    const { command, record, journal } = await cliSession(
      t,
      "Docker",
      "read-only",
    );
    const modes = await command("/permission");
    assert.deepEqual((modes.data as BridgeSlashCommandResult).permissions, [
      "read-only",
    ]);
    for (const mode of ["read-write", "bypass-permissions"]) {
      const result = await command(`/permission ${mode}`);
      assert.equal(result.ok, false);
      assert.match(result.error!, /mounted the workspace read-only/);
    }
    assert.equal(record().permission, "read-only");
    assert.deepEqual(journal(), []);
  },
);
