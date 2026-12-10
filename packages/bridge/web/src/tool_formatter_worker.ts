let shell:
  | Promise<
      (source: string, path?: string, options?: { indent?: number }) => string
    >
  | undefined;
let python: Promise<(source: string, path?: string) => string> | undefined;

self.addEventListener(
  "message",
  async ({
    data: { id, language, text },
  }: MessageEvent<{ id: number; language: string; text: string }>) => {
    let formatted: string | undefined;
    try {
      if (language === "bash") {
        const format = await (shell ??= import("@wasm-fmt/shfmt/vite").then(
          async (mod) => {
            await mod.default();
            return mod.format;
          },
        ));
        formatted = format(text, "command.bash", { indent: 2 });
      } else if (language === "python") {
        const format = await (python ??= import("@wasm-fmt/ruff_fmt/vite").then(
          async (mod) => {
            await mod.default();
            return mod.format;
          },
        ));
        formatted = format(text, "script.py");
      }
    } catch {
      // A partial snippet or unavailable formatter leaves the original visible.
    }
    self.postMessage({ id, formatted });
  },
);
