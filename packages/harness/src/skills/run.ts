import type { AgentTool, ToolResult } from "@axiom/core";
import { skillDefaults } from "@axiom/settings";
import { skillContextHeader, skillToolPrompts } from "../prompts/skills.ts";
import {
  resolveSkill,
  type SkillCatalog,
  type SkillPackage,
} from "./catalog.ts";

interface SkillRevision {
  id: string;
  revision: string;
}

export interface ActiveSkill extends SkillRevision {
  paths: string[];
}

export interface SkillRunState {
  offered: SkillRevision[];
  active: ActiveSkill[];
}

interface SkillResult extends SkillRevision {
  path?: string;
}

const revisionPattern = /^[a-f0-9]{64}$/;

function isRevision(value: unknown): value is SkillRevision {
  return (
    !!value &&
    typeof value === "object" &&
    "id" in value &&
    typeof value.id === "string" &&
    "revision" in value &&
    typeof value.revision === "string" &&
    revisionPattern.test(value.revision)
  );
}

export function isSkillRunState(value: unknown): value is SkillRunState {
  if (
    !value ||
    typeof value !== "object" ||
    !("offered" in value) ||
    !Array.isArray(value.offered) ||
    !("active" in value) ||
    !Array.isArray(value.active) ||
    value.active.length > skillDefaults.maxActiveSkills
  )
    return false;
  return (
    value.offered.every(isRevision) &&
    value.active.every(
      (entry) =>
        isRevision(entry) &&
        "paths" in entry &&
        Array.isArray(entry.paths) &&
        entry.paths.every((item) => typeof item === "string"),
    )
  );
}

export function rememberBuiltinSkill(
  active: Map<string, ActiveSkill>,
  reference: unknown,
  paths: readonly string[] = [],
): void {
  if (!isRevision(reference) || !reference.id.startsWith("builtin/")) return;
  const { id, revision } = reference;
  const previous = active.get(id);
  if (previous?.revision !== revision) {
    active.set(id, { id, revision, paths: [...new Set(paths)] });
    return;
  }
  for (const path of paths) {
    if (!previous.paths.includes(path)) previous.paths.push(path);
  }
}

type SkillRunActivation = {
  selection?: string;
  recovered?: SkillRunState;
  retained?: readonly ActiveSkill[];
};

export class SkillRun {
  private readonly catalog: SkillCatalog;
  private readonly offered: SkillRevision[];
  private readonly candidates = new Map<string, SkillPackage>();
  private readonly active = new Map<SkillPackage, Set<string>>();
  private activeBytes = 0;
  private rendered?: string;

  constructor(
    catalog: SkillCatalog,
    { selection, recovered, retained }: SkillRunActivation = {},
  ) {
    this.catalog = catalog;
    if (selection !== undefined) this.load(resolveSkill(catalog, selection));
    for (const { id, revision, paths } of recovered?.active ?? []) {
      const skill = this.requireRevision(id, revision);
      this.load(skill);
      for (const path of paths) this.read(skill, path);
    }
    for (const { id, revision, paths } of retained ?? []) {
      const skill = catalog.get(id);
      if (skill?.revision !== revision) continue;
      if (
        !this.active.has(skill) &&
        (this.active.size >= skillDefaults.maxActiveSkills ||
          !this.fitsText(skill.instructions))
      )
        continue;
      this.load(skill);
      for (const path of paths) {
        const text = skill.resources.get(path);
        if (text !== undefined && this.fitsText(text)) this.read(skill, path);
      }
    }
    // Use the original choices when retrying a request with pending tool calls.
    this.offered =
      recovered?.offered ??
      [...catalog.values()]
        .filter((skill) => !this.active.has(skill))
        .map(({ id, revision }) => ({ id, revision }));
    for (const { id, revision } of this.offered) {
      const skill = catalog.get(id);
      if (skill?.revision === revision) this.candidates.set(id, skill);
    }
  }

  snapshot(): SkillRunState {
    const active = [...this.active].map(([{ id, revision }, paths]) => ({
      id,
      revision,
      paths: [...paths],
    }));
    return { offered: this.offered, active };
  }

  restoreToolResult(name: string | undefined, result: ToolResult): void {
    if (result.isError || (name !== "skill_load" && name !== "skill_read"))
      return;
    const reference = result.meta?.skill;
    if (!isRevision(reference))
      throw new Error("Invalid skill result in the interrupted turn.");
    const skill = this.requireRevision(reference.id, reference.revision);
    if (name === "skill_load") {
      this.load(skill);
    } else {
      if (!("path" in reference) || typeof reference.path !== "string")
        throw new Error("Invalid skill resource in the interrupted turn.");
      this.read(skill, reference.path);
    }
  }

  get context(): string | undefined {
    if (!this.active.size) return undefined;
    return (this.rendered ??= `${skillContextHeader}\n${JSON.stringify(
      [...this.active].map(([skill, paths]) => ({
        id: skill.id,
        revision: skill.revision,
        instructions: skill.instructions,
        resources: [...paths].map((path) => ({
          path,
          text: skill.resources.get(path),
        })),
      })),
    )}`);
  }

  tools(): AgentTool<any>[] {
    const tools: AgentTool<any>[] = [];
    if (this.candidates.size) {
      const catalog = [...this.candidates.values()]
        .map(({ id, description }) => `${id}: ${description}`)
        .join("\n");
      tools.push({
        name: "skill_load",
        description: `${skillToolPrompts.load}\n${catalog}`,
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", enum: [...this.candidates.keys()] },
          },
          required: ["id"],
          additionalProperties: false,
        },
        execute: ({ id }: { id: string }) => {
          const skill = this.candidates.get(id);
          if (!skill)
            throw new Error("Choose an ID from the current skill catalog.");
          const loaded = this.load(skill);
          return this.result(
            skill,
            loaded
              ? `Loaded ${id} for this run.`
              : `${id} is already in Axiom skill context.`,
          );
        },
      });
    }
    if (this.candidates.size || this.active.size) {
      tools.push({
        name: "skill_read",
        description: skillToolPrompts.read,
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", maxLength: 128 },
            path: { type: "string", maxLength: 256 },
          },
          required: ["id", "path"],
          additionalProperties: false,
        },
        execute: ({ id, path }: { id: string; path: string }) => {
          const skill = this.catalog.get(id);
          if (!skill) throw new Error("Choose the ID of an active skill.");
          const loaded = this.read(skill, path);
          return this.result(
            skill,
            loaded
              ? `Loaded ${path} from ${id} for this run.`
              : `${path} from ${id} is already in Axiom skill context.`,
            path,
          );
        },
      });
    }
    return tools;
  }

  private requireRevision(id: string, revision: string): SkillPackage {
    const skill = this.catalog.get(id);
    if (skill?.revision !== revision) {
      throw new Error(
        `Skill ${JSON.stringify(id)} has changed or is unavailable. Restore its original version to retry, or start a new run.`,
      );
    }
    return skill;
  }

  private fitsText(text: string): boolean {
    return (
      this.activeBytes + Buffer.byteLength(JSON.stringify(text)) <=
      skillDefaults.maxActiveBytes
    );
  }

  private addText(text: string): void {
    if (!this.fitsText(text))
      throw new Error("The run has reached its skill text limit.");
    this.activeBytes += Buffer.byteLength(JSON.stringify(text));
    this.rendered = undefined;
  }

  private load(skill: SkillPackage): boolean {
    if (this.active.has(skill)) return false;
    if (this.active.size >= skillDefaults.maxActiveSkills)
      throw new Error("The run has reached its active skill limit.");
    this.addText(skill.instructions);
    this.active.set(skill, new Set());
    return true;
  }

  private read(skill: SkillPackage, path: string): boolean {
    const paths = this.active.get(skill);
    if (!paths)
      throw new Error(`Activate ${skill.id} before reading its resources.`);
    const text = skill.resources.get(path);
    if (text === undefined)
      throw new Error(
        `Resource not found in ${skill.id}. Use a path listed in its instructions.`,
      );
    if (paths.has(path)) return false;
    this.addText(text);
    paths.add(path);
    return true;
  }

  private result(
    skill: SkillPackage,
    content: string,
    path?: string,
  ): ToolResult {
    const reference: SkillResult = {
      id: skill.id,
      revision: skill.revision,
      ...(path === undefined ? {} : { path }),
    };
    return { content, meta: { skill: reference } };
  }
}
