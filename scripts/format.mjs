import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

function isMusl() {
  if (process.platform !== "linux") return false;
  try {
    if (readFileSync("/usr/bin/ldd", "utf8").includes("musl")) return true;
  } catch {
    // Fall through to process.report check.
  }
  try {
    const report = process.report?.getReport?.();
    const parsed = typeof report === "string" ? JSON.parse(report) : report;
    if (parsed?.header?.glibcVersionRuntime) return false;
    if (Array.isArray(parsed?.sharedObjects)) {
      return parsed.sharedObjects.some(
        (file) => file.includes("libc.musl-") || file.includes("ld-musl-"),
      );
    }
  } catch {
    // Default to glibc if detection fails.
  }
  return false;
}

function getTarget() {
  if (process.platform === "linux") {
    return `linux-${process.arch}-${isMusl() ? "musl" : "glibc"}`;
  }
  return `${process.platform}-${process.arch}`;
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function extractFromTarGzip(tarGzipBuffer, entryPath) {
  const tar = gunzipSync(tarGzipBuffer);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const name = tar
      .toString("utf8", offset, offset + 100)
      .replace(/\0.*$/, "");
    const sizeText = tar
      .toString("utf8", offset + 124, offset + 136)
      .replace(/\0.*$/, "")
      .trim();
    const prefix = tar
      .toString("utf8", offset + 345, offset + 500)
      .replace(/\0.*$/, "");
    offset += 512;
    if (!name && !sizeText) break;
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = Number.parseInt(sizeText, 8);
    if (Number.isNaN(size) || size < 0) continue;
    if (fullName === entryPath) {
      return tar.subarray(offset, offset + size);
    }
    offset += (size + 511) & ~511;
  }
  throw new Error(
    `Could not find ${JSON.stringify(entryPath)} in downloaded dprint tarball.`,
  );
}

async function downloadTarball(url) {
  const args = ["-fsSL"];
  const proxy =
    process.env.npm_config_https_proxy ||
    process.env.npm_config_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy;
  if (proxy) args.push("--proxy", proxy);
  const noProxy =
    process.env.npm_config_noproxy ||
    process.env.NO_PROXY ||
    process.env.no_proxy;
  if (noProxy) args.push("--noproxy", noProxy);
  args.push("-o", "-", url);
  try {
    return execFileSync("curl", args, { maxBuffer: 512 * 1024 * 1024 });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Failed to download ${url}: HTTP ${response.status} ${response.statusText}`,
    );
  }
  return Buffer.from(await response.arrayBuffer());
}

async function resolveDprintExecutable(cacheRoot, target) {
  const exeName = process.platform === "win32" ? "dprint.exe" : "dprint";

  // 1. Prefer the installed platform-specific optional dependency if present.
  try {
    const pkgPath = fileURLToPath(
      import.meta.resolve(`@dprint/${target}/package.json`),
    );
    const candidate = path.join(path.dirname(pkgPath), exeName);
    if (existsSync(candidate)) return candidate;
  } catch {
    // Optional dependency for this platform is not installed.
  }

  const dprintPkgPath = fileURLToPath(
    import.meta.resolve("dprint/package.json"),
  );
  const dprintDir = path.dirname(dprintPkgPath);
  const { version } = JSON.parse(readFileSync(dprintPkgPath, "utf8"));
  const hashes = JSON.parse(
    readFileSync(path.join(dprintDir, "hashes.json"), "utf8"),
  );
  const expectedHash = hashes[target];
  if (typeof expectedHash !== "string") {
    throw new Error(
      `Unsupported dprint platform target '${target}' for dprint@${version}.`,
    );
  }

  // 2. Reuse our per-platform cached binary if already present.
  const cachedExe = path.join(cacheRoot, "bin", version, target, exeName);
  if (existsSync(cachedExe)) return cachedExe;

  // 3. Reuse node_modules/dprint/dprint only when its hash matches this platform.
  const installedExe = path.join(dprintDir, exeName);
  if (existsSync(installedExe)) {
    const installedBytes = readFileSync(installedExe);
    if (sha256(installedBytes) === expectedHash) return installedExe;
  }

  // 4. Download the matching @dprint/<target> binary into the per-platform cache.
  const registry = (
    process.env.npm_config_registry || "https://registry.npmjs.org"
  ).replace(/\/+$/, "");
  const tarballUrl = `${registry}/@dprint/${target}/-/${target}-${version}.tgz`;
  console.error(
    `[format] Caching dprint@${version} for ${target} from ${tarballUrl}`,
  );
  const tarball = await downloadTarball(tarballUrl);
  const executable = extractFromTarGzip(tarball, `package/${exeName}`);
  const actualHash = sha256(executable);
  if (actualHash !== expectedHash) {
    throw new Error(
      `Integrity check failed for @dprint/${target}@${version} (expected ${expectedHash}, got ${actualHash}).`,
    );
  }

  mkdirSync(path.dirname(cachedExe), { recursive: true });
  const tempPath = `${cachedExe}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tempPath, executable);
    if (process.platform !== "win32") chmodSync(tempPath, 0o755);
    renameSync(tempPath, cachedExe);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
  return cachedExe;
}

const cacheRoot = fileURLToPath(
  new URL("../node_modules/.cache/dprint", import.meta.url),
);
const target = getTarget();
const exePath = await resolveDprintExecutable(cacheRoot, target);
const result = spawnSync(exePath, process.argv.slice(2), {
  env: {
    ...process.env,
    DPRINT_CACHE_DIR:
      process.env.DPRINT_CACHE_DIR || path.join(cacheRoot, target),
  },
  stdio: "inherit",
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
