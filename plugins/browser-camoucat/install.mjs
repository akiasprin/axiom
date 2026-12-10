import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, constants } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  artifacts,
  binaryName,
  build,
  camoucatVersion,
  releaseRepo,
  supportedPlatform,
} from "./pins.mjs";

function command(executable, args) {
  const result = spawnSync(executable, args, { stdio: "inherit" });
  if (result.error || result.status !== 0)
    throw new Error(`Install command failed (${executable}).`);
}

async function download(artifact, path) {
  const name = `camoucat-${build}-${artifact.suffix}.zip`;
  const signal = AbortSignal.timeout(15 * 60_000);
  const response = await fetch(
    `https://github.com/${releaseRepo}/releases/download/v${build}/${name}`,
    { signal },
  );
  if (!response.ok || !response.body)
    throw new Error(
      `Camoucat asset download failed (HTTP ${response.status}).`,
    );
  const hash = createHash("sha256");
  let size = 0;
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > artifact.size)
        return callback(
          new Error("Camoucat archive exceeded its pinned size."),
        );
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body),
    verify,
    createWriteStream(path, { flags: "wx" }),
    { signal },
  );
  if (size !== artifact.size || hash.digest("hex") !== artifact.sha256) {
    throw new Error(
      "Camoucat archive did not match its pinned size and SHA-256.",
    );
  }
}

async function install() {
  if (!supportedPlatform)
    throw new Error(
      "The Camoucat network sandbox supports Linux x64 and arm64.",
    );
  const root = await realpath(import.meta.dirname);
  const npmPackage = JSON.parse(
    await readFile(join(root, "node_modules/camoucat/package.json"), "utf8"),
  );
  const pin = JSON.parse(
    await readFile(
      join(root, "node_modules/camoucat/camoucat_pin/browser-pin.json"),
      "utf8",
    ),
  );
  if (
    npmPackage.version !== camoucatVersion ||
    pin.repo !== releaseRepo ||
    pin.tag !== `v${build}`
  ) {
    throw new Error(
      "The npm Camoucat installation does not match the pinned release. Run npm ci --ignore-scripts.",
    );
  }
  const asset = artifacts[process.arch];
  const destination = join(
    root,
    "browser",
    `${build}-${asset.sha256.slice(0, 12)}`,
  );
  const executable = join(destination, binaryName);
  const stage = await mkdtemp(join(root, ".install-"));
  try {
    const helper = join(stage, "network-sandbox");
    command(process.env.CC || "cc", [
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-O2",
      join(root, "network-sandbox.c"),
      "-o",
      helper,
    ]);
    // Installation can run in a Docker build environment with a different syscall permission.
    // Activation verifies the filter again in the process environment that will use it.
    if (
      !(await access(executable, constants.X_OK).then(
        () => true,
        () => false,
      ))
    ) {
      const archive = join(stage, "camoucat.zip");
      const unpack = join(stage, "unpacked");
      console.log(`Downloading pinned Camoucat ${build} (${asset.suffix}).`);
      await download(asset, archive);
      command("unzip", ["-q", archive, "-d", unpack]);
      await access(join(unpack, binaryName), constants.X_OK);
      await mkdir(join(root, "browser"), { recursive: true });
      await rename(unpack, destination);
    }
    await rename(helper, join(root, "network-sandbox"));
    await writeFile(join(stage, "browser-path.txt"), `${executable}\n`, {
      mode: 0o644,
    });
    await rename(
      join(stage, "browser-path.txt"),
      join(root, "browser-path.txt"),
    );
    console.log(`Camoucat ${build} installed at ${executable}`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

try {
  await install();
} catch (error) {
  console.error(`Camoucat installation failed. ${error.message}`);
  process.exitCode = 1;
}
