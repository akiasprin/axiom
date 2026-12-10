import assert from "node:assert/strict";
import test from "node:test";
import { ToolRegistry } from "../src/registry.ts";
import { strictToolSchema } from "../src/tool_arguments.ts";

test("registry rejects malformed tool arguments before execution", async () => {
  let executions = 0;
  const registry = new ToolRegistry().register({
    name: "inspect",
    description: "Inspect a file",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "integer", minimum: 1, maximum: 10 },
        hidden: { type: "boolean" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    execute: () => {
      executions++;
      return { content: "ok" };
    },
  });
  const ctx = { connectedDirs: [process.cwd()], tempDir: "/tmp", turn: 1 };
  for (const [raw, expected] of [
    ['{"path":"x","offset":"bad"}', /offset must be an integer/],
    ['{"path":"x","offset":0}', /offset must be at least 1/],
    ['{"path":"x","offset":11}', /offset must be at most 10/],
    ['{"path":"x","hidden":"yes"}', /hidden must be a boolean/],
    ['{"path":"x","extra":true}', /extra is not allowed/],
    ['{"path":"x","toString":"unexpected"}', /toString is not allowed/],
    ["{}", /path is required/],
    ["[]", /expected a JSON object/],
  ] as const) {
    const { result } = await registry.execute("inspect", raw, ctx);
    assert.equal(result.isError, true);
    assert.match(String(result.content), expected);
  }
  assert.equal(executions, 0);
  const valid = await registry.execute(
    "inspect",
    '{"path":"x","offset":2}',
    ctx,
  );
  assert.equal(valid.result.content, "ok");
  assert.equal(executions, 1);
});

test("registered tools send optional fields unchanged and handle legacy nulls before validation", async () => {
  const parameters = {
    type: "object",
    required: ["command"],
    additionalProperties: false,
    properties: {
      command: { type: "string" },
      mode: { type: "string", enum: ["foreground", "managed"] },
      yield_after_ms: { type: "integer", minimum: 0 },
    },
  };
  const registry = new ToolRegistry().register({
    name: "run",
    description: "Run a command",
    parameters,
    execute: (args) => ({ content: JSON.stringify(args) }),
  });
  const [definition] = registry.getDefinitions();
  assert.equal(definition?.strict, false);
  assert.deepEqual(definition.parameters, parameters);
  const ctx = { connectedDirs: [process.cwd()], tempDir: "/tmp", turn: 1 };
  const run = (args: object) =>
    registry.execute("run", JSON.stringify(args), ctx);
  const minimal = await run({ command: "pwd" });
  const legacy = await run({
    command: "pwd",
    mode: null,
    yield_after_ms: null,
  });
  assert.equal(minimal.result.content, '{"command":"pwd"}');
  assert.deepEqual(legacy.args, minimal.args);
  assert.equal(legacy.result.content, minimal.result.content);
  for (const invalid of [
    { command: null },
    { command: "pwd", mode: "null" },
    { command: "pwd", yield_time_ms: null },
    { command: "pwd", yield_after_ms: -1 },
  ]) {
    assert.equal((await run(invalid)).result.isError, true);
  }
});

test("registry normalizes old arguments before validation and guard checks", async () => {
  const registry = new ToolRegistry().register({
    name: "inspect",
    description: "Inspect a file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    normalizeArguments(args) {
      if (args.previous === null)
        throw new Error("malformed previous argument");
      return { path: args.previous };
    },
    execute: ({ path }: { path: string }) => ({ content: path }),
  });
  const guarded: unknown[] = [];
  registry.setBeforeExecute((_name, args) => {
    guarded.push(args);
    return undefined;
  });
  const ctx = { connectedDirs: [process.cwd()], tempDir: "/tmp", turn: 1 };
  const run = async (previous: unknown) =>
    (await registry.execute("inspect", JSON.stringify({ previous }), ctx))
      .result;
  assert.equal((await run("file")).content, "file");
  assert.equal((await run(4)).isError, true);
  assert.match(
    String((await run(null)).content),
    /malformed previous argument/,
  );
  assert.deepEqual(guarded, [{ path: "file" }]);
});

test("registry checks execution guards after validating arguments and before side effects", async () => {
  let writes = 0;
  const registry = new ToolRegistry().register({
    name: "write",
    description: "write",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    execute: () => {
      writes++;
      return { content: "written" };
    },
  });
  const ctx = { connectedDirs: [process.cwd()], tempDir: "/tmp", turn: 1 };
  registry.setBeforeExecute((name, args) =>
    name === "write" && args.path === "locked"
      ? { content: "busy", isError: true }
      : undefined,
  );
  assert.equal(
    (await registry.execute("write", '{"path":"locked"}', ctx)).result.content,
    "busy",
  );
  assert.equal(
    (await registry.execute("write", "{}", ctx)).result.isError,
    true,
  );
  assert.equal(writes, 0);
  assert.equal(
    (await registry.execute("write", '{"path":"free"}', ctx)).result.content,
    "written",
  );
  assert.equal(writes, 1);
});

test("registry holds a guard lease through asynchronous execution and releases it on error", async () => {
  let unlock!: () => void;
  const gate = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  let released = 0;
  const registry = new ToolRegistry().register({
    name: "hold",
    description: "hold",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: async () => {
      await gate;
      throw new Error("failed");
    },
  });
  registry.setBeforeExecute(() => () => {
    released++;
  });
  const pending = registry.execute("hold", "{}", {
    connectedDirs: [process.cwd()],
    tempDir: "/tmp",
    turn: 1,
  });
  assert.equal(released, 0);
  unlock();
  assert.equal((await pending).result.isError, true);
  assert.equal(released, 1);
});

test("registry refuses parameter schemas it cannot validate", () => {
  assert.throws(
    () =>
      new ToolRegistry().register({
        name: "future",
        description: "Future",
        parameters: { type: "object", oneOf: [] },
        execute: () => ({ content: "ok" }),
      }),
    /Unsupported schema keyword 'oneOf'/,
  );
  assert.throws(
    () =>
      new ToolRegistry().register({
        name: "invalid",
        description: "Invalid",
        parameters: {
          type: "object",
          properties: { value: { type: "string", minimum: 2 } },
        },
        execute: () => ({ content: "ok" }),
      }),
    /minimum.*does not apply to string/,
  );
  for (const [rule, expected] of [
    [
      { type: "object", properties: "invalid", required: ["path"] },
      /invalid properties/,
    ],
    [
      { type: "integer", minimum: 5, maximum: 3 },
      /conflicting minimum and maximum/,
    ],
    [
      { type: "string", minLength: 5, maxLength: 3 },
      /conflicting minLength and maxLength/,
    ],
    [
      { type: "array", minItems: 5, maxItems: 3 },
      /conflicting minItems and maxItems/,
    ],
  ] as const) {
    assert.throws(
      () =>
        new ToolRegistry().register({
          name: "invalid",
          description: "Invalid",
          parameters: {
            type: "object",
            properties: { value: rule },
          },
          execute: () => ({ content: "ok" }),
        }),
      expected,
    );
  }
});

test("strictToolSchema appends stripped bounds to descriptions and preserves enum", () => {
  const converted = strictToolSchema({
    type: "object",
    properties: {
      depth: {
        type: "integer",
        description: "Traversal depth (default: 1).",
        enum: [1, 2, 3],
      },
      limit: {
        type: "integer",
        description: "Line count",
        minimum: 1,
        maximum: 200,
      },
      id: {
        type: "string",
        pattern: "^[a-z]+$",
        minLength: 1,
        maxLength: 40,
      },
      items: {
        type: "array",
        description: "Targets.",
        minItems: 1,
        maxItems: 12,
        items: { type: "string", minLength: 1 },
      },
      plain: {
        type: "string",
      },
    },
    required: ["id"],
  });

  const props = converted.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(props.depth, {
    type: ["integer", "null"],
    description: "Traversal depth (default: 1).",
    enum: [1, 2, 3, null],
  });
  assert.deepEqual(props.limit, {
    type: ["integer", "null"],
    description: "Line count. Constraints: range 1–200.",
  });
  assert.deepEqual(props.id, {
    type: "string",
    description: "Constraints: 1–40 chars, pattern /^[a-z]+$/.",
  });
  assert.deepEqual(props.items, {
    type: ["array", "null"],
    description: "Targets. Constraints: 1–12 items.",
    items: {
      type: "string",
      description: "Constraints: non-empty.",
    },
  });
  assert.deepEqual(props.plain, {
    type: ["string", "null"],
  });
});

test("registry reports non-Error throws and keeps results when cleanup fails", async () => {
  const ctx = { connectedDirs: [process.cwd()], tempDir: "/tmp", turn: 1 };

  // A guard throwing a non-Error value is reported without running the tool.
  let ran = 0;
  const preGuardRegistry = new ToolRegistry().register({
    name: "probe",
    description: "probe",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: () => {
      ran++;
      return { content: "ok" };
    },
  });
  preGuardRegistry.setBeforeExecute(() => {
    throw null;
  });
  const preFailed = await preGuardRegistry.execute("probe", "{}", ctx);
  assert.equal(ran, 0);
  assert.equal(preFailed.result.isError, true);
  assert.equal(preFailed.result.content, "ERROR: tool 'probe' threw: null");

  // A thrown string keeps its text.
  const execThrowRegistry = new ToolRegistry().register({
    name: "boom",
    description: "boom",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: () => {
      throw "raw string error";
    },
  });
  const execFailed = await execThrowRegistry.execute("boom", "{}", ctx);
  assert.equal(execFailed.result.isError, true);
  assert.equal(
    execFailed.result.content,
    "ERROR: tool 'boom' threw: raw string error",
  );

  // Cleanup callback throwing after a successful execution preserves the tool result.
  const cleanupRegistry = new ToolRegistry().register({
    name: "mutate",
    description: "mutate",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: () => ({ content: "committed change", meta: { committed: true } }),
  });
  cleanupRegistry.setBeforeExecute(() => () => {
    throw new Error("lease release failed");
  });
  const cleanupWarn = await cleanupRegistry.execute("mutate", "{}", ctx);
  assert.equal(cleanupWarn.result.isError, undefined);
  assert.match(String(cleanupWarn.result.content), /^committed change\n/);
  assert.match(
    String(cleanupWarn.result.content),
    /Post-execution cleanup failed: lease release failed/,
  );
  assert.equal(cleanupWarn.result.meta?.committed, true);
});
