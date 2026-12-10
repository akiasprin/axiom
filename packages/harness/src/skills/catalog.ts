import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { skillDefaults } from "@axiom/settings";
import { parseDocument } from "yaml";

const packages = {
  "browser-camoucat": [
    "references/observation.md",
    "references/input.md",
    "references/page-runtime.md",
    "references/network.md",
    "references/performance.md",
    "references/user-handoff.md",
    "scripts/document-outline.js",
    "scripts/visible-table.js",
    "scripts/performance-observer.js",
    "scripts/visual-style.js",
  ],
  "codebase-format": [],
  "frontend-design": [
    "references/aesthetic-archetypes.md",
    "references/typography-and-color.md",
    "references/layout-and-composition.md",
    "references/interaction-and-motion.md",
    "references/visual-critique-rubric.md",
  ],
  "release-notes": ["references/release-note-template.md"],
} as const;

type BuiltinName = keyof typeof packages;

export interface SkillPackage {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly revision: string;
  readonly instructions: string;
  readonly resources: ReadonlyMap<string, string>;
}

export type SkillCatalog = ReadonlyMap<string, SkillPackage>;

function parseInstructions(name: BuiltinName, file: string) {
  if (Buffer.byteLength(file) > skillDefaults.maxInstructionBytes)
    throw new Error(`SKILL.md is too large for ${name}.`);
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]+)$/.exec(
    file,
  );
  if (!match) throw new Error(`Invalid SKILL.md for ${name}.`);
  const document = parseDocument(match[1]!, {
    uniqueKeys: true,
    stringKeys: true,
  });
  if (document.errors.length || document.warnings.length)
    throw new Error(`Invalid YAML frontmatter for ${name}.`);
  const metadata: unknown = document.toJS({ maxAliasCount: 0 });
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("name" in metadata) ||
    metadata.name !== name ||
    !("description" in metadata) ||
    typeof metadata.description !== "string"
  ) {
    throw new Error(
      `SKILL.md for ${name} requires a matching name and a description.`,
    );
  }
  const description = metadata.description.trim();
  const instructions = match[2]!.trim();
  if (description.length === 0 || description.length > 1024 || !instructions) {
    throw new Error(`Invalid description or empty instructions for ${name}.`);
  }
  return { description, instructions };
}

/** Load only the assets explicitly shipped with this release. */
export function loadBuiltinSkills(): SkillCatalog {
  const catalog = new Map<string, SkillPackage>();
  const names = Object.keys(packages) as BuiltinName[];
  for (const name of names) {
    const promptRoot = new URL(`../prompts/skills/${name}/`, import.meta.url);
    const scriptRoot = new URL(`./builtin/${name}/`, import.meta.url);
    const file = readFileSync(new URL("SKILL.md", promptRoot), "utf8");
    const assets = packages[name].map((filePath) => {
      const root = filePath.startsWith("scripts/") ? scriptRoot : promptRoot;
      return [filePath, readFileSync(new URL(filePath, root), "utf8")] as const;
    });
    const inventory = [["SKILL.md", file] as const, ...assets];
    const resources = new Map(
      assets.filter(
        ([filePath]) =>
          filePath.startsWith("references/") || filePath.startsWith("assets/"),
      ),
    );
    const bytes = inventory.reduce(
      (total, [, content]) => total + Buffer.byteLength(content),
      0,
    );
    if (bytes > skillDefaults.maxPackageBytes)
      throw new Error(`Skill package is too large for ${name}.`);
    const revision = createHash("sha256")
      .update(JSON.stringify(inventory))
      .digest("hex");
    const id = `builtin/${name}`;
    catalog.set(id, {
      id,
      name,
      revision,
      resources,
      ...parseInstructions(name, file),
    });
  }
  return catalog;
}

export function resolveSkill(
  catalog: SkillCatalog,
  selection: string,
): SkillPackage {
  const matches = [...catalog.values()].filter(
    (skill) => skill.id === selection || skill.name === selection,
  );
  if (matches.length !== 1) {
    const candidates = matches.length
      ? matches.map((skill) => skill.id)
      : [...catalog.keys()];
    const reason = matches.length ? "Ambiguous skill" : "Unknown skill";
    throw new Error(
      `${reason} ${JSON.stringify(selection)}. Available IDs: ${candidates.join(", ")}.`,
    );
  }
  return matches[0]!;
}
