import type { Socket } from "node:net";
import type { Readable, Writable } from "node:stream";

export const portFrame = {
  data: 1,
  end: 2,
  ready: 3,
  datagram: 4,
  drop: 5,
} as const;

const headerSize = 5;
const maxPayload = 65_540;
const streamChunkSize = 32_768;

export function encodePortFrame(
  kind: number,
  data: Buffer = Buffer.alloc(0),
): Buffer {
  if (data.length > maxPayload) throw new Error("Port relay frame too large.");
  const frame = Buffer.allocUnsafe(headerSize + data.length);
  frame.writeUInt32BE(data.length, 0);
  frame[4] = kind;
  data.copy(frame, headerSize);
  return frame;
}

export async function* readPortFrames(input: Readable) {
  const header = Buffer.allocUnsafe(headerSize);
  let headerBytes = 0;
  let payload: Buffer | undefined;
  let payloadBytes = 0;
  for await (const part of input.iterator({ destroyOnReturn: false })) {
    const chunk = part as Buffer;
    let offset = 0;
    while (offset < chunk.length || payload?.length === 0) {
      if (!payload) {
        const count = chunk.copy(header, headerBytes, offset);
        headerBytes += count;
        offset += count;
        if (headerBytes < headerSize) break;
        const size = header.readUInt32BE(0);
        if (size > maxPayload) throw new Error("Port relay frame too large.");
        payload = Buffer.allocUnsafe(size);
      }
      const count = chunk.copy(payload, payloadBytes, offset);
      payloadBytes += count;
      offset += count;
      if (payloadBytes < payload.length) break;
      yield { kind: header[4], data: payload };
      headerBytes = 0;
      payloadBytes = 0;
      payload = undefined;
    }
  }
  if (headerBytes) throw new Error("Incomplete port relay frame.");
}

export function writePortBytes(output: Writable, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    output.write(data, (error) => (error ? reject(error) : resolve()));
  });
}

export async function relayTcp(
  socket: Socket,
  input: Readable,
  output: Writable,
): Promise<void> {
  const outgoing = async () => {
    for await (const part of socket.iterator({ destroyOnReturn: false })) {
      const buffer = part as Buffer;
      for (let offset = 0; offset < buffer.length; offset += streamChunkSize)
        await writePortBytes(
          output,
          encodePortFrame(
            portFrame.data,
            buffer.subarray(offset, offset + streamChunkSize),
          ),
        );
    }
    await writePortBytes(output, encodePortFrame(portFrame.end));
  };
  const incoming = async () => {
    for await (const frame of readPortFrames(input)) {
      if (frame.kind === portFrame.end && frame.data.length === 0) {
        socket.end();
        return;
      }
      if (frame.kind !== portFrame.data)
        throw new Error("Unexpected TCP port relay frame.");
      await writePortBytes(socket, frame.data);
    }
    throw new Error("TCP port relay disconnected.");
  };
  await Promise.all([outgoing(), incoming()]);
}

export function encodePortPeer(id: number, data?: Buffer): Buffer {
  const payload = Buffer.allocUnsafe(4 + (data?.length ?? 0));
  payload.writeUInt32BE(id);
  data?.copy(payload, 4);
  return payload;
}
