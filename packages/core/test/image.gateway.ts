/** Live image smoke test. Requires AXIOM_BASE_URL, AXIOM_MODEL, and AXIOM_API_KEY. */

import { deflateSync } from "node:zlib";
import {
  imagePartFromBytes,
  streamResponse,
  type ModelConfig,
  type ModelResponse,
  type ResponseRequest,
} from "@axiom/core";

function pngChunk(name: string, data: Buffer): Buffer {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length, 0);
  bytes.write(name, 4, "ascii");
  data.copy(bytes, 8);
  let crc = 0xffffffff;
  for (const value of bytes.subarray(4, 8 + data.length)) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  bytes.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return bytes;
}

function redBlueImage(): Buffer {
  const width = 256;
  const height = 128;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8-bit RGB
  header[9] = 2;
  const pixels = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * (1 + width * 3) + 1 + x * 3;
      pixels[offset] = x < width / 2 ? 255 : 0;
      pixels[offset + 1] = 0;
      pixels[offset + 2] = x < width / 2 ? 0 : 255;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function complete(
  model: ModelConfig,
  req: ResponseRequest,
): Promise<ModelResponse> {
  for await (const event of streamResponse(model, req)) {
    if (event.type === "done") return event.response;
  }
  throw new Error("Gateway did not complete a response.");
}

const baseUrl = process.env.AXIOM_BASE_URL;
const modelId = process.env.AXIOM_MODEL;
const apiKey = process.env.AXIOM_API_KEY;
if (!baseUrl || !modelId || !apiKey)
  throw new Error(
    "Set AXIOM_BASE_URL, AXIOM_MODEL, and AXIOM_API_KEY before running the live image probe.",
  );

const model: ModelConfig = {
  id: modelId,
  baseUrl,
  apiKey,
  supportsImages: true,
};
const image = imagePartFromBytes(redBlueImage());
const prompt =
  "What color is the left half and what color is the right half? Answer as left=<color>; right=<color>, using lowercase English color names.";
const matchesSmokeColors = (answer: string): boolean =>
  /\bleft\s*[:=]\s*red\b/i.test(answer) &&
  /\bright\s*[:=]\s*(?:blue|cyan)\b/i.test(answer);
const failures: string[] = [];
const user = {
  role: "user" as const,
  content: [{ kind: "text" as const, text: prompt }, image],
};
const direct = await complete(model, { input: [user] });
if (!direct.text)
  throw new Error("User image request completed without text output.");
console.log("PASS: user image request completed with text output.");
if (matchesSmokeColors(direct.text))
  console.log("PASS: user image colors matched smoke tolerance.");
else
  failures.push(
    `User image colors fell outside smoke tolerance: ${direct.text}`,
  );

const tool = {
  name: "show_test_image",
  description: "Return a test image",
  parameters: { type: "object", properties: {} },
};
const first = await complete(model, {
  input: [
    {
      role: "user",
      content: `Call show_test_image, then answer this about its image: ${prompt}`,
    },
  ],
  tools: [tool],
  toolChoice: { type: "function", name: tool.name },
});
const call = first.toolCalls.find((item) => item.name === tool.name);
if (!call)
  throw new Error("Gateway did not return the requested function call.");
const second = await complete(model, {
  input: [
    {
      role: "user",
      content: `Call show_test_image, then answer this about its image: ${prompt}`,
    },
    ...first.output,
    {
      type: "function_call_output",
      call_id: call.id,
      output: [{ kind: "text", text: "Test image:" }, image],
    },
  ],
});
if (!second.text)
  throw new Error("Function tool image request completed without text output.");
console.log("PASS: function tool image request completed with text output.");
if (matchesSmokeColors(second.text))
  console.log("PASS: function tool image colors matched smoke tolerance.");
else
  failures.push(
    `Function tool image colors fell outside smoke tolerance: ${second.text}`,
  );
if (failures.length > 0) throw new Error(failures.join("\n"));
