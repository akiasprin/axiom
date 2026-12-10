import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packages = ["core", "harness", "tui", "bridge"];

function discoverTestFiles() {
  const files = [];
  for (const pkg of packages) {
    const dir = path.join(root, "packages", pkg, "test");
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir).sort()) {
      if (entry.endsWith(".test.ts")) {
        files.push(path.join("packages", pkg, "test", entry));
      }
    }
  }
  return files;
}

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code, text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
const childEnv = useColor
  ? { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "1" }
  : process.env;

function newestMtimeMs(target) {
  if (!existsSync(target)) return 0;
  const stat = statSync(target);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = 0;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const mtime = newestMtimeMs(path.join(target, entry.name));
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

function isBridgeWebDistStale(bridgeDir, webDir) {
  const outputs = [
    path.join(webDir, "dist", "index.html"),
    path.join(webDir, "dist", "markdown_view.js"),
    path.join(webDir, "dist", "tool_formatter_worker.js"),
  ];
  let oldestOutput = Infinity;
  for (const output of outputs) {
    if (!existsSync(output)) return true;
    const mtime = statSync(output).mtimeMs;
    if (mtime < oldestOutput) oldestOutput = mtime;
  }
  const inputs = [
    path.join(webDir, "index.html"),
    path.join(webDir, "package.json"),
    path.join(webDir, "vite.config.ts"),
    path.join(webDir, "public"),
    path.join(webDir, "src"),
    path.join(bridgeDir, "src", "protocol_types.ts"),
    path.join(bridgeDir, "src", "recent_snapshot.ts"),
  ];
  return inputs.some((input) => newestMtimeMs(input) > oldestOutput);
}

const tscBin = path.join(root, "node_modules", "typescript", "bin", "tsc");
const vitestBin = path.join(root, "node_modules", "vitest", "vitest.mjs");
const viteBin = path.join(root, "node_modules", "vite", "bin", "vite.js");
const bridgeDir = path.join(root, "packages", "bridge");
const bridgeWebDir = path.join(bridgeDir, "web");
if (isBridgeWebDistStale(bridgeDir, bridgeWebDir) && existsSync(viteBin)) {
  process.stdout.write(
    `${paint("2", "Building @axiom/bridge-web dist/ before running tests...")}\n`,
  );
  execFileSync(process.execPath, [viteBin, "build"], {
    cwd: bridgeWebDir,
    stdio: "inherit",
    env: childEnv,
  });
}

const tscArgs = ["--noEmit", ...(useColor ? ["--pretty"] : [])];
const bridgeWebTscArgs = [
  "-p",
  "packages/bridge/web/tsconfig.json",
  "--noEmit",
  ...(useColor ? ["--pretty"] : []),
];
const testFiles = discoverTestFiles();

const tasks = [
  {
    name: "format:check",
    prefix: paint("36", "[format] "),
    cmd: process.execPath,
    args: ["scripts/format.mjs", "check", "--list-different"],
  },
  existsSync(tscBin)
    ? {
        name: "typecheck",
        prefix: paint("35", "[typecheck] "),
        cmd: process.execPath,
        args: [tscBin, ...tscArgs],
      }
    : {
        name: "typecheck",
        prefix: paint("35", "[typecheck] "),
        cmd: "tsc",
        args: tscArgs,
      },
  existsSync(tscBin)
    ? {
        name: "typecheck:bridge-web",
        prefix: paint("35", "[typecheck:web] "),
        cmd: process.execPath,
        args: [tscBin, ...bridgeWebTscArgs],
      }
    : {
        name: "typecheck:bridge-web",
        prefix: paint("35", "[typecheck:web] "),
        cmd: "tsc",
        args: bridgeWebTscArgs,
      },
  {
    name: "smoke:tools",
    prefix: paint("33", "[smoke] "),
    cmd: process.execPath,
    args: [
      "--import",
      "./scripts/test-env.mjs",
      "--experimental-strip-types",
      "packages/harness/test/tools.smoke.ts",
    ],
  },
  {
    name: `unit tests (${testFiles.length} files)`,
    prefix: "",
    cmd: process.execPath,
    args: [
      "--import",
      "./scripts/test-env.mjs",
      "--experimental-strip-types",
      "--test",
      ...(useColor ? ["--test-reporter=spec"] : []),
      ...testFiles,
    ],
  },
  existsSync(vitestBin)
    ? {
        name: "bridge-web tests",
        prefix: paint("34", "[bridge-web] "),
        cmd: process.execPath,
        args: [vitestBin, "run", "--root", bridgeWebDir],
      }
    : {
        name: "bridge-web tests",
        prefix: paint("34", "[bridge-web] "),
        cmd: "npm",
        args: ["--workspace", "@axiom/bridge-web", "run", "test"],
      },
];

const children = new Set();
let shuttingDown = false;

function forwardSignal(signal) {
  shuttingDown = true;
  for (const child of children) {
    try {
      child.kill(signal);
    } catch {
      /* Child may already have exited. */
    }
  }
}

process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

function createLineWriter(target, prefix) {
  let remainder = "";
  return {
    push(chunk) {
      remainder += chunk.toString("utf8");
      let newlineIndex = remainder.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = remainder.slice(0, newlineIndex + 1);
        remainder = remainder.slice(newlineIndex + 1);
        target.write(prefix ? `${prefix}${line}` : line);
        newlineIndex = remainder.indexOf("\n");
      }
    },
    flush() {
      if (remainder.length > 0) {
        target.write(prefix ? `${prefix}${remainder}\n` : `${remainder}\n`);
        remainder = "";
      }
    },
  };
}

function runTask(task) {
  const startedAt = performance.now();
  return new Promise((resolve) => {
    const outWriter = createLineWriter(process.stdout, task.prefix);
    const errWriter = createLineWriter(process.stderr, task.prefix);
    const child = spawn(task.cmd, task.args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });
    children.add(child);
    child.stdout.on("data", (chunk) => outWriter.push(chunk));
    child.stderr.on("data", (chunk) => errWriter.push(chunk));

    const finish = (code, signal, spawnError) => {
      children.delete(child);
      outWriter.flush();
      errWriter.flush();
      if (spawnError) {
        process.stderr.write(`${task.prefix}${spawnError.message}\n`);
      }
      const elapsedMs = Math.round(performance.now() - startedAt);
      const ok = !spawnError && code === 0 && !signal;
      const status = ok
        ? paint("32", `✔ ${task.name} (${elapsedMs}ms)`)
        : paint(
            "31",
            `✖ ${task.name} (${signal ?? `exit ${code ?? 1}`}, ${elapsedMs}ms)`,
          );
      process.stdout.write(`${status}\n`);
      resolve({ name: task.name, ok, elapsedMs });
    };

    child.once("error", (error) => finish(1, null, error));
    child.once("close", (code, signal) => finish(code, signal, null));
  });
}

process.stdout.write(
  `${paint("2", `Running ${tasks.length} tasks concurrently: ${tasks.map((t) => t.name).join(", ")}`)}\n`,
);

const startedAll = performance.now();
const results = await Promise.all(tasks.map(runTask));
const totalMs = Math.round(performance.now() - startedAll);
const failed = results.filter((r) => !r.ok);

const summaryLine = `Summary: ${results.length - failed.length}/${results.length} passed in ${totalMs}ms.`;
process.stdout.write(
  `\n${paint(failed.length > 0 ? "31" : "32", summaryLine)}\n`,
);
if (failed.length > 0) {
  process.stderr.write(
    `${paint("31", `Failed: ${failed.map((r) => r.name).join(", ")}`)}\n`,
  );
  process.exitCode = 1;
} else if (shuttingDown) {
  process.exitCode = 130;
}
