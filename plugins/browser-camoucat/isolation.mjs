import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { artifacts, binaryName, build, supportedPlatform } from "./pins.mjs";

const networkSandbox = "AXIOM_CAMOUCAT_NETWORK_SANDBOX";

export async function checkIsolation(executablePath, isolateNetwork = false) {
  if (!supportedPlatform) {
    throw new Error(
      "Camoucat requires the verified Linux x64 or arm64 browser network sandbox.",
    );
  }
  const root = await realpath(import.meta.dirname);
  const artifact = artifacts[process.arch];
  const executable = join(
    root,
    "browser",
    `${build}-${artifact.sha256.slice(0, 12)}`,
    binaryName,
  );
  const helper = join(root, "network-sandbox");
  try {
    if (
      typeof executablePath !== "string" ||
      !isAbsolute(executablePath) ||
      (await realpath(executablePath)) !== executable ||
      !(await stat(executable)).isFile() ||
      (await realpath(helper)) !== helper ||
      !(await stat(helper)).isFile()
    )
      throw new Error();
    await Promise.all([
      access(executable, constants.X_OK),
      access(helper, constants.X_OK),
    ]);
  } catch {
    throw new Error(
      "The pinned Camoucat executable and sandbox are required. Run npm ci --ignore-scripts and npm run install:browser in the install directory.",
    );
  }
  const result = spawnSync(helper, ["--probe"], {
    env: isolateNetwork ? { [networkSandbox]: "1" } : {},
    encoding: "utf8",
    timeout: 3_000,
    maxBuffer: 4_096,
  });
  if (result.status !== 0) {
    throw new Error(
      "The Camoucat process network sandbox could not be verified on this Linux host.",
    );
  }
  const expected = `axiom-browser-sandbox-v3-${isolateNetwork ? "isolated" : "direct"}`;
  if (result.stdout.trim() !== expected) {
    throw new Error(
      "The Camoucat network sandbox helper is outdated. Run npm run install:browser in the install directory.",
    );
  }
  return { executable, helper };
}

export function browserEnvironment(
  executable,
  directory,
  display,
  isolateNetwork = false,
) {
  return {
    AXIOM_CAMOUCAT_EXECUTABLE: executable,
    ...(isolateNetwork ? { [networkSandbox]: "1" } : {}),
    ...(display
      ? { DISPLAY: display, GDK_BACKEND: "x11", MOZ_ENABLE_WAYLAND: "0" }
      : {}),
    HOME: directory,
    XDG_CACHE_HOME: join(directory, "cache"),
    XDG_CONFIG_HOME: join(directory, "config"),
    XDG_DATA_HOME: join(directory, "data"),
    XDG_RUNTIME_DIR: directory,
    TMPDIR: directory,
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    PATH: "/usr/bin:/bin",
    MOZ_CRASHREPORTER_DISABLE: "1",
  };
}
