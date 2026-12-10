import { once } from "node:events";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { DockerRemoteAttachment } from "../docker/docker_launcher.ts";
import {
  FrameChannel,
  hostChannel,
  send,
  watchDockerOutput,
  type ToGuest,
  type ToHost,
} from "../docker/docker_terminal.ts";
import { readStartupLine, sshDisplayText } from "./protocol.ts";

type DockerConnection = Parameters<DockerRemoteAttachment["attach"]>[0];

/** Terminate both frame channels on the devbox. Only SSH client submissions can change mounts. */
export function relayDocker(
  fromClient: Readable,
  docker: DockerConnection,
  signal: AbortSignal,
  validateDirectory: (directory: string) => void,
  {
    onPipedMountFailure,
    toClient = process.stdout,
    errors = process.stderr,
  }: {
    onPipedMountFailure: () => void;
    toClient?: Writable;
    errors?: Writable;
  },
): () => void {
  const controller = new AbortController();
  const active = AbortSignal.any([signal, controller.signal]);
  const outer = new FrameChannel("guest-to-host");
  const readRequests = new Set<number>();
  let closeOutput: (() => void) | undefined;
  let lines: readline.Interface | undefined;
  let waitingForDrain = false;
  let pipedMountFailed = false;
  const onDrain = () => {
    waitingForDrain = false;
    docker.output.resume();
  };
  const backpressure = (writable: boolean) => {
    if (writable || waitingForDrain) return;
    waitingForDrain = true;
    docker.output.pause();
    toClient.once("drain", onDrain);
  };
  const sendOuter = (message: ToHost) => {
    if (!active.aborted) backpressure(send(toClient, outer, message));
  };
  const plain = (text: string) => {
    if (!active.aborted) backpressure(toClient.write(sshDisplayText(text)));
  };
  const translate = async (line: string) => {
    const connect = /^\/connect\s+(.+)$/.exec(line.trim());
    if (connect) {
      const argument = connect[1]!.replace(/^(["'])([\s\S]*)\1$/, "$2");
      // Validate the same canonical path that will be handed to the mount planner.
      const expanded =
        argument === "~"
          ? homedir()
          : argument.startsWith("~/")
            ? path.join(homedir(), argument.slice(2))
            : argument;
      const candidate = realpathSync.native(
        path.resolve(docker.primary, expanded),
      );
      validateDirectory(candidate);
      return docker.translate(`/connect "${candidate}"`);
    }
    return line;
  };
  const flush = async (writable: boolean) => {
    if (!writable && !active.aborted)
      await once(docker.input, "drain", { signal: active });
  };

  docker.errors.pipe(errors, { end: false });
  void (async () => {
    // Read the key without consuming client input already buffered behind it.
    if (!outer.acceptKey(await readStartupLine(fromClient, active)))
      throw new Error("Invalid SSH terminal handshake.");
    const inner = hostChannel(docker.input);
    closeOutput = watchDockerOutput(
      docker.output,
      inner,
      (message) => {
        switch (message.type) {
          case "reset_mounts":
            void docker.resetMounts().then(
              () =>
                send(docker.input, inner, {
                  type: "answer",
                  id: message.id,
                  result: true,
                }),
              (error: unknown) =>
                send(docker.input, inner, {
                  type: "answer",
                  id: message.id,
                  result: String(error),
                }),
            );
            return true;
          case "editor":
            if (message.request.kind === "read") readRequests.add(message.id);
            break;
          case "cancel":
            readRequests.delete(message.id);
            break;
          case "bridge_register":
          case "bridge_msg":
          case "schedule_request":
          case "port_request":
          case "port_cancel":
            return true;
        }
        sendOuter(message);
        return true;
      },
      plain,
      () => {},
    );

    lines = readline.createInterface({
      input: fromClient,
      terminal: false,
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (active.aborted) break;
      const message = outer.decode<ToGuest>(line);
      if (!message) continue;
      switch (message.type) {
        case "input_line":
          if (pipedMountFailed) continue;
          try {
            message.line = await translate(message.line);
          } catch (error) {
            if (active.aborted) break;
            errors.write(
              `SSH Docker connection failed: ${sshDisplayText(String(error))}\n`,
            );
            pipedMountFailed = true;
            onPipedMountFailure();
            // Let submitted work settle while rejecting commands that would run in the old scope.
            await flush(send(docker.input, inner, { type: "input_eof" }));
            continue;
          }
          break;
        case "input_eof":
          if (pipedMountFailed) continue;
          break;
        case "answer": {
          if (
            !readRequests.delete(message.id) ||
            !message.result ||
            typeof message.result !== "object" ||
            !("line" in message.result)
          )
            break;
          try {
            message.result.line = await translate(message.result.line);
          } catch (error) {
            sendOuter({
              type: "output",
              event: {
                type: "write",
                text: `SSH Docker connection failed: ${sshDisplayText(String(error))}\n`,
              },
            });
            message.result.line = "";
          }
          break;
        }
        case "bridge_req":
        case "schedule_reply":
        case "schedule_due":
        case "port_reply":
          continue;
      }
      if (!active.aborted) await flush(send(docker.input, inner, message));
    }
  })().catch((error: unknown) => {
    if (active.aborted) return;
    errors.write(`SSH Docker relay: ${sshDisplayText(String(error))}\n`);
    docker.input.end();
  });

  return () => {
    controller.abort();
    lines?.close();
    toClient.off("drain", onDrain);
    closeOutput?.();
    docker.errors.unpipe(errors);
  };
}
