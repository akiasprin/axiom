import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const systemChromeMac =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function resolveLaunchOptions() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH };
  }
  if (process.platform === "darwin" && existsSync(systemChromeMac)) {
    return { executablePath: systemChromeMac };
  }
  return {};
}

export default defineConfig({
  testDir: path.resolve(webDir, "e2e"),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: "list",
  use: {
    headless: true,
    viewport: { width: 1280, height: 800 },
    launchOptions: resolveLaunchOptions(),
  },
});
