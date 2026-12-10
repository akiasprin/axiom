#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { terminalColors } from "@axiom/settings";
import { main } from "./app/main.ts";

export { main };

let isDirectEntry = false;
if (process.argv[1]) {
  try {
    isDirectEntry =
      realpathSync(path.resolve(process.argv[1])) ===
      fileURLToPath(import.meta.url);
  } catch {
    // Importing this module in a test or another application is not a CLI launch.
  }
}

if (isDirectEntry) {
  const run =
    process.argv.length === 3 && process.argv[2] === "--ssh-worker"
      ? import("./ssh/worker.ts").then(({ runSshWorker }) => runSshWorker())
      : main();
  run.catch((err) => {
    console.error(
      `${terminalColors.RED}Fatal: ${(err as Error).message}${terminalColors.RESET}`,
    );
    process.exit(1);
  });
}
