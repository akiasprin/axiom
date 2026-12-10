// Core Prism grammars loaded eagerly; specialized grammars load lazily on demand.
import Prism from "./prism_init.ts";
import "prismjs/components/prism-markup.js";
import "prismjs/components/prism-css.js";
import "prismjs/components/prism-clike.js";
import "prismjs/components/prism-javascript.js";
import "prismjs/components/prism-typescript.js";
import "prismjs/components/prism-json.js";
import "prismjs/components/prism-bash.js";
import "prismjs/components/prism-python.js";
import "prismjs/components/prism-diff.js";

const GRAMMAR_DEPS: Record<string, readonly string[]> = {
  jsx: ["markup", "javascript"],
  tsx: ["jsx", "typescript"],
  cpp: ["c"],
  php: ["markup-templating"],
  "markup-templating": ["markup"],
};

const LAZY_GRAMMARS: Record<string, () => Promise<unknown>> = {
  jsx: () => import("prismjs/components/prism-jsx.js"),
  tsx: () => import("prismjs/components/prism-tsx.js"),
  json5: () => import("prismjs/components/prism-json5.js"),
  yaml: () => import("prismjs/components/prism-yaml.js"),
  toml: () => import("prismjs/components/prism-toml.js"),
  ini: () => import("prismjs/components/prism-ini.js"),
  markdown: () => import("prismjs/components/prism-markdown.js"),
  sql: () => import("prismjs/components/prism-sql.js"),
  docker: () => import("prismjs/components/prism-docker.js"),
  c: () => import("prismjs/components/prism-c.js"),
  cpp: () => import("prismjs/components/prism-cpp.js"),
  csharp: () => import("prismjs/components/prism-csharp.js"),
  go: () => import("prismjs/components/prism-go.js"),
  java: () => import("prismjs/components/prism-java.js"),
  kotlin: () => import("prismjs/components/prism-kotlin.js"),
  rust: () => import("prismjs/components/prism-rust.js"),
  ruby: () => import("prismjs/components/prism-ruby.js"),
  "markup-templating": () =>
    import("prismjs/components/prism-markup-templating.js"),
  php: () => import("prismjs/components/prism-php.js"),
  swift: () => import("prismjs/components/prism-swift.js"),
  scss: () => import("prismjs/components/prism-scss.js"),
  lua: () => import("prismjs/components/prism-lua.js"),
  makefile: () => import("prismjs/components/prism-makefile.js"),
  powershell: () => import("prismjs/components/prism-powershell.js"),
  graphql: () => import("prismjs/components/prism-graphql.js"),
};

const inFlight = new Map<string, Promise<boolean>>();
const listeners = new Set<(language: string) => void>();

export function isPrismLanguageSupported(language: string): boolean {
  return (
    (Object.hasOwn(Prism.languages, language) &&
      typeof Prism.languages[language] === "object") ||
    Object.hasOwn(LAZY_GRAMMARS, language)
  );
}

export function onPrismLanguageLoaded(
  listener: (language: string) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function ensurePrismLanguage(language: string): Promise<boolean> {
  if (
    Object.hasOwn(Prism.languages, language) &&
    typeof Prism.languages[language] === "object"
  ) {
    return Promise.resolve(true);
  }
  const loader = LAZY_GRAMMARS[language];
  if (!loader) return Promise.resolve(false);

  const existing = inFlight.get(language);
  if (existing) return existing;

  const task = (async () => {
    const deps = GRAMMAR_DEPS[language] ?? [];
    for (const dep of deps) {
      await ensurePrismLanguage(dep);
    }
    try {
      await loader();
      const loaded =
        Object.hasOwn(Prism.languages, language) &&
        typeof Prism.languages[language] === "object";
      if (loaded) {
        for (const fn of [...listeners]) fn(language);
      }
      return loaded;
    } catch {
      return false;
    } finally {
      inFlight.delete(language);
    }
  })();

  inFlight.set(language, task);
  return task;
}

export function requestPrismLanguage(language?: string): void {
  if (!language) return;
  if (
    Object.hasOwn(Prism.languages, language) &&
    typeof Prism.languages[language] === "object"
  ) {
    return;
  }
  if (Object.hasOwn(LAZY_GRAMMARS, language)) {
    void ensurePrismLanguage(language);
  }
}

export default Prism;
