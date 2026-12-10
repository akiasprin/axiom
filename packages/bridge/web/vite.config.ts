import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const bridgePort = Number(process.env.AXIOM_BRIDGE_PORT ?? 7420);

export default defineConfig({
  root: webDir,
  publicDir: path.resolve(webDir, "public"),
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${bridgePort}`,
        changeOrigin: false,
      },
    },
  },
  worker: {
    format: "es",
    rollupOptions: {
      output: {
        entryFileNames: (chunkInfo) =>
          chunkInfo.name === "tool_formatter_worker"
            ? "tool_formatter_worker.js"
            : "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  build: {
    outDir: path.resolve(webDir, "dist"),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    manifest: true,
    rollupOptions: {
      input: {
        main: path.resolve(webDir, "index.html"),
        markdown_view: path.resolve(webDir, "src/markdown_view_entry.ts"),
      },
      output: {
        entryFileNames: (chunkInfo) =>
          chunkInfo.name === "markdown_view"
            ? "[name].js"
            : "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: (assetInfo) => {
          const names = assetInfo.names ?? [];
          if (names.includes("markdown_view.css")) return "markdown_view.css";
          return "assets/[name]-[hash][extname]";
        },
      },
    },
  },
});
