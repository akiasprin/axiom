import { createHash } from "node:crypto";
import { parseDocument } from "yaml";

export type FlowBinding = { from: string };

export type FlowCommand =
  | {
      tool: "request_user_input";
      args: { questions: FlowBinding };
      decode: "request_user_input_choice";
    }
  | {
      argv: readonly (string | FlowBinding)[];
      cwd: FlowBinding;
      decode: string;
      exits: Readonly<Record<string, string>>;
      otherwise: string;
      timeout_ms?: number;
    };

type FlowStep = {
  stage: string;
  docket?: string;
  requires?: readonly string[];
  on: Readonly<Record<string, string>>;
};

export type FlowState =
  | (FlowStep & { type: "agent"; handler: string; scope: string })
  | (FlowStep & { type: "action"; handler: string; scope?: string })
  | (FlowStep & { type: "command"; command: FlowCommand; scope?: string })
  | { type: "end"; outcome: string };

export interface FlowDefinition {
  id: string;
  version: number;
  initial: string;
  states: Readonly<Record<string, FlowState>>;
}

const namePattern = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*$/;
const exitCodePattern = /^(?:0|[1-9][0-9]*)$/;
const reservedKeys = new Set([
  ...Object.getOwnPropertyNames(Object.prototype),
  "prototype",
  "<<",
]);

function invalid(path: string, message: string): never {
  throw new Error(`Invalid Flow at ${path}: ${message}`);
}

function propertyPath(path: string, key: string): string {
  return namePattern.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid(path, "expected an object");
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    invalid(path, "expected a plain object");
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") invalid(path, "expected string keys");
    const field = propertyPath(path, key);
    if (reservedKeys.has(key)) invalid(field, "reserved key");
    const entry = Object.getOwnPropertyDescriptor(value, key);
    if (!entry?.enumerable || !("value" in entry)) {
      invalid(field, "expected an enumerable data property");
    }
  }
  return value as Record<string, unknown>;
}

function checkKeys(
  value: Record<string, unknown>,
  path: string,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      invalid(propertyPath(path, key), "unknown property");
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      invalid(propertyPath(path, key), "missing required property");
    }
  }
}

function list<T>(
  value: unknown,
  path: string,
  parse: (item: unknown, path: string) => T,
): T[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    Reflect.ownKeys(value).length !== value.length + 1
  ) {
    invalid(path, "expected an array with no extra properties or holes");
  }
  return Array.from({ length: value.length }, (_, index) => {
    const itemPath = `${path}[${index}]`;
    const entry = Object.getOwnPropertyDescriptor(value, index);
    if (!entry?.enumerable || !("value" in entry)) {
      invalid(itemPath, "expected an array item");
    }
    return parse(entry.value, itemPath);
  });
}

function name(value: unknown, path: string): string {
  if (typeof value !== "string" || !namePattern.test(value)) {
    invalid(path, "expected a name with letter-led segments separated by dots");
  }
  if (value.split(".").some((segment) => reservedKeys.has(segment))) {
    invalid(path, "name contains a reserved segment");
  }
  return value;
}

function positiveInteger(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    invalid(path, "expected a positive safe integer");
  }
  return value;
}

function binding(value: unknown, path: string): FlowBinding {
  const fields = record(value, path);
  checkKeys(fields, path, ["from"]);
  return { from: name(fields.from, `${path}.from`) };
}

function argument(value: unknown, path: string): string | FlowBinding {
  if (typeof value !== "string") return binding(value, path);
  if (value.includes("\0")) invalid(path, "argument contains a NUL character");
  return value;
}

function command(
  value: unknown,
  path: string,
  on: FlowStep["on"],
): FlowCommand {
  const fields = record(value, path);
  if (Object.hasOwn(fields, "tool")) {
    checkKeys(fields, path, ["tool", "args", "decode"]);
    if (fields.tool !== "request_user_input") {
      invalid(`${path}.tool`, 'expected "request_user_input"');
    }
    if (fields.decode !== "request_user_input_choice") {
      invalid(`${path}.decode`, 'expected "request_user_input_choice"');
    }
    const args = record(fields.args, `${path}.args`);
    checkKeys(args, `${path}.args`, ["questions"]);
    return {
      tool: fields.tool,
      args: { questions: binding(args.questions, `${path}.args.questions`) },
      decode: fields.decode,
    };
  }

  checkKeys(
    fields,
    path,
    ["argv", "cwd", "decode", "exits", "otherwise"],
    ["timeout_ms"],
  );
  const argv = list(fields.argv, `${path}.argv`, argument);
  const executable = argv[0];
  if (
    executable === undefined ||
    (typeof executable === "string" && !executable.trim())
  ) {
    invalid(
      `${path}.argv`,
      "expected a nonempty executable as the first argument",
    );
  }

  const outcome = (value: unknown, path: string): string => {
    const result = name(value, path);
    if (!Object.hasOwn(on, result)) {
      invalid(
        path,
        `outcome ${JSON.stringify(result)} has no transition in on`,
      );
    }
    return result;
  };
  const exits = Object.entries(record(fields.exits, `${path}.exits`)).map(
    ([code, value]) => {
      const exitPath = propertyPath(`${path}.exits`, code);
      if (!exitCodePattern.test(code) || !Number.isSafeInteger(Number(code))) {
        invalid(exitPath, "expected a canonical nonnegative exit code");
      }
      return [code, outcome(value, exitPath)] as const;
    },
  );
  const result: FlowCommand = {
    argv,
    cwd: binding(fields.cwd, `${path}.cwd`),
    decode: name(fields.decode, `${path}.decode`),
    exits: Object.fromEntries(exits),
    otherwise: outcome(fields.otherwise, `${path}.otherwise`),
  };
  if (Object.hasOwn(fields, "timeout_ms")) {
    result.timeout_ms = positiveInteger(
      fields.timeout_ms,
      `${path}.timeout_ms`,
    );
  }
  return result;
}

function state(value: unknown, path: string): FlowState {
  const fields = record(value, path);
  const type = Object.hasOwn(fields, "type") ? fields.type : undefined;
  if (type === "end") {
    checkKeys(fields, path, ["type", "outcome"]);
    return { type, outcome: name(fields.outcome, `${path}.outcome`) };
  }
  if (type !== "agent" && type !== "action" && type !== "command") {
    invalid(`${path}.type`, "expected an agent, action, command, or end state");
  }

  const required = [
    "type",
    "stage",
    "on",
    type === "command" ? "command" : "handler",
  ];
  if (type === "agent") required.push("scope");
  checkKeys(fields, path, required, ["scope", "docket", "requires"]);

  const transitions = Object.entries(record(fields.on, `${path}.on`)).map(
    ([key, value]) => {
      const transitionPath = propertyPath(`${path}.on`, key);
      return [name(key, transitionPath), name(value, transitionPath)] as const;
    },
  );
  const step: FlowStep = {
    stage: name(fields.stage, `${path}.stage`),
    on: Object.fromEntries(transitions),
  };
  if (Object.hasOwn(fields, "docket"))
    step.docket = name(fields.docket, `${path}.docket`);
  if (Object.hasOwn(fields, "requires")) {
    step.requires = list(fields.requires, `${path}.requires`, name);
  }
  if (type === "agent") {
    return {
      ...step,
      type,
      handler: name(fields.handler, `${path}.handler`),
      scope: name(fields.scope, `${path}.scope`),
    };
  }
  const scope = Object.hasOwn(fields, "scope")
    ? { scope: name(fields.scope, `${path}.scope`) }
    : {};
  if (type === "command") {
    return {
      ...step,
      ...scope,
      type,
      command: command(fields.command, `${path}.command`, step.on),
    };
  }
  return {
    ...step,
    ...scope,
    type,
    handler: name(fields.handler, `${path}.handler`),
  };
}

export function validateFlowDefinition(value: unknown): FlowDefinition {
  const fields = record(value, "$");
  checkKeys(fields, "$", ["id", "version", "initial", "states"]);
  const id = name(fields.id, "$.id");
  const version = positiveInteger(fields.version, "$.version");
  const initial = name(fields.initial, "$.initial");
  const states = Object.fromEntries(
    Object.entries(record(fields.states, "$.states")).map(([key, value]) => {
      const path = propertyPath("$.states", key);
      return [name(key, path), state(value, path)] as const;
    }),
  );
  if (!Object.hasOwn(states, initial)) {
    invalid("$.initial", `unknown state ${JSON.stringify(initial)}`);
  }
  for (const [key, step] of Object.entries(states)) {
    if (step.type === "end") continue;
    for (const [event, target] of Object.entries(step.on)) {
      if (!Object.hasOwn(states, target)) {
        invalid(
          propertyPath(`${propertyPath("$.states", key)}.on`, event),
          `unknown state ${JSON.stringify(target)}`,
        );
      }
    }
  }
  return { id, version, initial, states };
}

export function parseFlowDefinition(
  source: string,
  format: "json" | "yaml" = "yaml",
): FlowDefinition {
  // Native parsing enforces JSON syntax. The YAML parser also checks for
  // duplicate keys, which JSON.parse silently discards.
  const json: unknown = format === "json" ? JSON.parse(source) : undefined;
  const document = parseDocument(source, {
    schema: "core",
    merge: false,
    stringKeys: true,
    uniqueKeys: true,
  });
  const issue = document.errors[0] ?? document.warnings[0];
  if (issue) invalid("$", issue.message);
  return validateFlowDefinition(
    format === "json" ? json : document.toJS({ maxAliasCount: 0 }),
  );
}

export function flowDefinitionDigest(definition: FlowDefinition): string {
  const canonical = JSON.stringify(definition, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(fields)
        .sort()
        .map((key) => [key, fields[key]]),
    );
  });
  return createHash("sha256").update(canonical).digest("hex");
}
