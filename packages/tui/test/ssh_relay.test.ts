import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  FrameChannel,
  hostChannel,
  send,
  type ToGuest,
  type ToHost,
} from "../src/docker/docker_terminal.ts";
import { relayDocker } from "../src/ssh/docker_relay.ts";
import { readStartupLine } from "../src/ssh/protocol.ts";

const newline = () => AbortSignal.timeout(2_000);

test("SSH startup reads a fragmented hello without consuming subsequent frames", async () => {
  const stream = new PassThrough();
  const ready = readStartupLine(stream, newline());
  stream.write('{"vers');
  stream.write('ion":1}\nnext frame\n');
  assert.equal(await ready, '{"version":1}');
  assert.equal(await readStartupLine(stream, newline()), "next frame");
});

test(
  "SSH Docker relay handles model frames and mounts only from client input",
  { timeout: 5_000 },
  async (t) => {
    const project = await realpath(
      await mkdtemp(path.join(tmpdir(), "axiom-ssh-relay-")),
    );
    t.after(() => rm(project, { recursive: true, force: true }));
    const extra = path.join(project, "extra checkout");
    await mkdir(extra);
    const incoming = new PassThrough();
    const outgoing = new PassThrough();
    const dockerInput = new PassThrough();
    const dockerOutput = new PassThrough();
    const dockerErrors = new PassThrough();
    const errors = new PassThrough();
    let reset = 0;
    let denyMount = false;
    let pipedMountFailures = 0;
    const paths: string[] = [];
    const close = relayDocker(
      incoming,
      {
        input: dockerInput,
        output: dockerOutput,
        errors: dockerErrors,
        primary: project,
        translate: async (line) => {
          paths.push(line);
          if (denyMount)
            throw new Error("attach source directory: Permission denied");
          return "/connect /axiom-connected/extra";
        },
        resetMounts: async () => {
          reset++;
        },
      },
      t.signal,
      (directory) => assert.equal(directory, extra),
      {
        toClient: outgoing,
        errors,
        onPipedMountFailure: () => {
          pipedMountFailures++;
        },
      },
    );
    t.after(close);

    const client = hostChannel(incoming);
    const container = new FrameChannel("guest-to-host");
    assert.ok(
      container.acceptKey(await readStartupLine(dockerInput, newline())),
    );
    const toClient = async () =>
      client.decode<ToHost>(await readStartupLine(outgoing, newline()));
    const toContainer = async () =>
      container.decode<ToGuest>(await readStartupLine(dockerInput, newline()));
    const model = {
      type: "model_request",
      id: 1,
      request: { route: "models" },
    } as const;
    send(dockerOutput, container, model);
    assert.deepEqual(await toClient(), model);
    const modelError = { type: "model_error", id: 1, message: "test" } as const;
    send(incoming, client, modelError);
    assert.deepEqual(await toContainer(), modelError);

    send(incoming, client, {
      type: "answer",
      id: 7,
      result: { line: `/connect "${extra}"`, attachments: [] },
    });
    assert.equal((await toContainer())?.type, "answer");
    assert.deepEqual(paths, []);

    send(dockerOutput, container, {
      type: "editor",
      id: 8,
      request: { kind: "read", prefill: "", images: false },
    });
    assert.equal((await toClient())?.type, "editor");
    send(incoming, client, {
      type: "answer",
      id: 8,
      result: { line: `/connect "${extra}"`, attachments: [] },
    });
    assert.deepEqual(await toContainer(), {
      type: "answer",
      id: 8,
      result: { line: "/connect /axiom-connected/extra", attachments: [] },
    });
    assert.deepEqual(paths, [`/connect "${extra}"`]);

    send(dockerOutput, container, { type: "reset_mounts", id: 9 });
    assert.deepEqual(await toContainer(), {
      type: "answer",
      id: 9,
      result: true,
    });
    assert.equal(reset, 1);

    denyMount = true;
    send(dockerOutput, container, {
      type: "editor",
      id: 10,
      request: { kind: "read", prefill: "", images: false },
    });
    assert.equal((await toClient())?.type, "editor");
    send(incoming, client, {
      type: "answer",
      id: 10,
      result: { line: `/connect "${extra}"`, attachments: [] },
    });
    assert.deepEqual(await toContainer(), {
      type: "answer",
      id: 10,
      result: { line: "", attachments: [] },
    });
    assert.deepEqual(await toClient(), {
      type: "output",
      event: {
        type: "write",
        text: "SSH Docker connection failed: Error: attach source directory: Permission denied\n",
      },
    });
    assert.equal(pipedMountFailures, 0);

    const diagnostic = once(errors, "data");
    send(incoming, client, { type: "input_line", line: `/connect "${extra}"` });
    send(incoming, client, {
      type: "input_line",
      line: "Do work in the new directory",
    });
    send(incoming, client, { type: "input_eof" });
    send(incoming, client, { ...modelError, id: 2 });
    assert.match(
      String((await diagnostic)[0]),
      /attach source directory: Permission denied/,
    );
    assert.deepEqual(await toContainer(), { type: "input_eof" });
    assert.deepEqual(await toContainer(), { ...modelError, id: 2 });
    assert.equal(paths.length, 3);
    assert.equal(pipedMountFailures, 1);
  },
);
