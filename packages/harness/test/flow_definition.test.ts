import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FlowDefinition,
  flowDefinitionDigest,
  parseFlowDefinition,
  validateFlowDefinition,
} from "../src/flow/definition.ts";

const choice = {
  tool: "request_user_input",
  args: { questions: { from: "entry.questions" } },
  decode: "request_user_input_choice",
} as const;

const git = {
  argv: [
    "git",
    "merge-tree",
    "--write-tree",
    { from: "integration.target" },
    { from: "work.head" },
  ],
  cwd: { from: "integration.cwd" },
  decode: "git.merge_tree",
  exits: { "0": "clean", "1": "conflict" },
  otherwise: "blocked",
  timeout_ms: 12_000,
} as const;

const definition = {
  id: "worktree-flow",
  version: 1,
  initial: "assess",
  states: {
    assess: {
      type: "action",
      stage: "entry",
      handler: "worktree.assess",
      on: { proceed: "choose_entry" },
    },
    choose_entry: {
      type: "command",
      stage: "entry",
      scope: "current_checkout",
      command: choice,
      on: { proceed: "work", current_checkout: "current_checkout" },
    },
    work: {
      type: "agent",
      stage: "work",
      handler: "agent.worktree",
      scope: "task-worktree",
      docket: "work.docket",
      requires: ["entry.available", "workspace.clean"],
      on: { ready: "check_mergeability" },
    },
    check_mergeability: {
      type: "command",
      stage: "integration",
      command: git,
      on: {
        clean: "verify_candidate",
        conflict: "closeout_blocked",
        blocked: "closeout_blocked",
      },
    },
    verify_candidate: {
      type: "action",
      stage: "integration",
      handler: "worktree.verify_candidate",
      scope: "task-worktree",
      requires: ["integration.ready"],
      on: { verified: "merged" },
    },
    merged: { type: "end", outcome: "merged" },
    current_checkout: { type: "end", outcome: "current_checkout" },
    closeout_blocked: { type: "end", outcome: "closeout_blocked" },
  },
} as const satisfies FlowDefinition;

const yaml = `
version: 1
states:
  merged: {outcome: merged, type: end}
  closeout_blocked: {outcome: closeout_blocked, type: end}
  check_mergeability:
    command:
      exits:
        1: conflict
        0: clean
      timeout_ms: 12000
      otherwise: blocked
      cwd: {from: integration.cwd}
      decode: git.merge_tree
      argv: [git, merge-tree, --write-tree, {from: integration.target}, {from: work.head}]
    on: {blocked: closeout_blocked, conflict: closeout_blocked, clean: verify_candidate}
    stage: integration
    type: command
  current_checkout: {type: end, outcome: current_checkout}
  verify_candidate:
    requires: [integration.ready]
    on: {verified: merged}
    scope: task-worktree
    handler: worktree.verify_candidate
    stage: integration
    type: action
  work:
    on: {ready: check_mergeability}
    requires: [entry.available, workspace.clean]
    docket: work.docket
    scope: task-worktree
    handler: agent.worktree
    stage: work
    type: agent
  assess:
    on: {proceed: choose_entry}
    handler: worktree.assess
    stage: entry
    type: action
  choose_entry:
    on: {current_checkout: current_checkout, proceed: work}
    command:
      decode: request_user_input_choice
      args: {questions: {from: entry.questions}}
      tool: request_user_input
    scope: current_checkout
    stage: entry
    type: command
initial: assess
id: worktree-flow
`;

function withState(key: keyof typeof definition.states, state: unknown) {
  return { ...definition, states: { ...definition.states, [key]: state } };
}

function withCommand(
  key: "choose_entry" | "check_mergeability",
  command: unknown,
) {
  return withState(key, { ...definition.states[key], command });
}

test("parses all Flow state kinds into the same graph in JSON and YAML", () => {
  const json = JSON.stringify(definition);
  assert.deepEqual(parseFlowDefinition(json, "json"), definition);
  assert.deepEqual(parseFlowDefinition(json), definition);
  assert.deepEqual(parseFlowDefinition(yaml, "yaml"), definition);
  assert.deepEqual(validateFlowDefinition(definition), definition);
  assert.throws(() => parseFlowDefinition(yaml, "json"), SyntaxError);
});

test("hashes equivalent graphs alike regardless of mapping order, preserving argv order", () => {
  const digest = flowDefinitionDigest(parseFlowDefinition(yaml));
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, flowDefinitionDigest(definition));
  assert.equal(
    digest,
    flowDefinitionDigest(
      parseFlowDefinition(JSON.stringify(definition), "json"),
    ),
  );
  const reordered = withCommand("check_mergeability", {
    ...git,
    argv: [...git.argv.slice(0, 3), git.argv[4], git.argv[3]],
  });
  assert.notEqual(
    digest,
    flowDefinitionDigest(validateFlowDefinition(reordered)),
  );
});

test("checks required properties, state variants, and registered name syntax", () => {
  const { scope: _scope, ...unscopedAgent } = definition.states.work;
  const cases = [
    [null, /expected an object/],
    [{ ...definition, extra: true }, /extra: unknown property/],
    [
      { ...definition, version: 1.5 },
      /version: expected a positive safe integer/,
    ],
    [{ ...definition, id: "not a name" }, /id: expected a name/],
    [
      withState("work", { ...unscopedAgent }),
      /work.scope: missing required property/,
    ],
    [
      withState("work", { ...definition.states.work, handler: "git..probe" }),
      /work.handler: expected a name/,
    ],
    [
      withState("work", {
        ...definition.states.work,
        requires: "entry.available",
      }),
      /work.requires: expected an array/,
    ],
    [
      withState("work", {
        ...definition.states.work,
        requires: ["entry.available", false],
      }),
      /requires\[1\]: expected a name/,
    ],
    [
      withState("work", { ...definition.states.work, docket: undefined }),
      /work.docket: expected a name/,
    ],
    [
      withState("assess", { ...definition.states.assess, type: "task" }),
      /assess.type: expected an agent, action, command, or end state/,
    ],
    [
      withState("assess", { ...definition.states.assess, command: git }),
      /assess.command: unknown property/,
    ],
    [
      withState("choose_entry", {
        ...definition.states.choose_entry,
        handler: "entry.choose",
      }),
      /choose_entry.handler: unknown property/,
    ],
    [
      withState("merged", { ...definition.states.merged, on: {} }),
      /merged.on: unknown property/,
    ],
  ] as const;
  for (const [value, error] of cases) {
    assert.throws(() => validateFlowDefinition(value), error);
  }
});

test("checks the initial state and transition targets", () => {
  assert.throws(
    () => validateFlowDefinition({ ...definition, initial: "missing" }),
    /initial: unknown state "missing"/,
  );
  assert.throws(
    () =>
      validateFlowDefinition(
        withState("work", { ...definition.states.work, on: { ready: "typo" } }),
      ),
    /work.on.ready: unknown state "typo"/,
  );
  assert.throws(
    () =>
      validateFlowDefinition(
        withState("work", {
          ...definition.states.work,
          on: { "not valid": "merged" },
        }),
      ),
    /on\["not valid"\]: expected a name/,
  );
});

test("validates the choice tool, its decoder, and its questions binding", () => {
  const cases = [
    [
      { ...choice, tool: "another_tool" },
      /tool: expected "request_user_input"/,
    ],
    [
      { ...choice, decode: "wrong" },
      /decode: expected "request_user_input_choice"/,
    ],
    [{ ...choice, args: {} }, /args.questions: missing required property/],
    [
      { ...choice, args: { questions: [] } },
      /args.questions: expected an object/,
    ],
    [
      { ...choice, args: { questions: { from: "entry .questions" } } },
      /questions.from: expected a name/,
    ],
    [
      { ...choice, args: { questions: { from: "entry.questions", extra: 1 } } },
      /questions.extra: unknown property/,
    ],
    [{ ...choice, argv: git.argv }, /command.argv: unknown property/],
  ] as const;
  for (const [command, error] of cases) {
    assert.throws(
      () => validateFlowDefinition(withCommand("choose_entry", command)),
      error,
    );
  }
});

test("validates argv, working directory binding, and optional timeout", () => {
  const cases = [
    [{ ...git, argv: "git status" }, /argv: expected an array/],
    [{ ...git, argv: [] }, /argv: expected a nonempty executable/],
    [{ ...git, argv: [" ", "status"] }, /argv: expected a nonempty executable/],
    [{ ...git, argv: ["git", 2] }, /argv\[1\]: expected an object/],
    [
      { ...git, argv: ["git", { value: "task" }] },
      /argv\[1\].value: unknown property/,
    ],
    [{ ...git, argv: ["git", "a\0b"] }, /argv\[1\]: argument contains a NUL/],
    [{ ...git, argv: new Array(2) }, /argv: expected an array/],
    [{ ...git, cwd: "/repo" }, /cwd: expected an object/],
    [
      { ...git, cwd: { from: "workspace.constructor" } },
      /cwd.from: name contains a reserved segment/,
    ],
    [{ ...git, timeout_ms: 0 }, /timeout_ms: expected a positive safe integer/],
    [
      { ...git, timeout_ms: Infinity },
      /timeout_ms: expected a positive safe integer/,
    ],
  ] as const;
  for (const [command, error] of cases) {
    assert.throws(
      () => validateFlowDefinition(withCommand("check_mergeability", command)),
      error,
    );
  }
  const { timeout_ms: _timeout, ...noTimeout } = git;
  const literalArguments = {
    ...noTimeout,
    argv: [{ from: "git.executable" }, "", "literal argument"],
  };
  const result = validateFlowDefinition(
    withCommand("check_mergeability", literalArguments),
  );
  const commandState = result.states.check_mergeability;
  assert.equal(commandState.type, "command");
  assert.deepEqual(commandState.command, literalArguments);
});

test("requires each explicit exit outcome and the fallback to have a transition", () => {
  const cases = [
    [
      { ...git, exits: { "0": "unmapped" } },
      /exits\["0"\]: outcome "unmapped" has no transition/,
    ],
    [
      { ...git, exits: { "01": "clean" } },
      /exits\["01"\]: expected a canonical nonnegative exit code/,
    ],
    [{ ...git, exits: [] }, /exits: expected an object/],
    [
      { ...git, otherwise: "unmapped" },
      /otherwise: outcome "unmapped" has no transition/,
    ],
    [{ ...git, otherwise: undefined }, /otherwise: expected a name/],
  ] as const;
  for (const [command, error] of cases) {
    assert.throws(
      () => validateFlowDefinition(withCommand("check_mergeability", command)),
      error,
    );
  }
  const { otherwise: _otherwise, ...noFallback } = git;
  assert.throws(
    () => validateFlowDefinition(withCommand("check_mergeability", noFallback)),
    /otherwise: missing required property/,
  );
});

test("rejects YAML aliases, ambiguous keys, and multiple documents", () => {
  const alias = yaml
    .replace(
      "requires: [integration.ready]",
      "requires: &evidence [integration.ready]",
    )
    .replace(
      "requires: [entry.available, workspace.clean]",
      "requires: *evidence",
    );
  assert.throws(() => parseFlowDefinition(alias), /alias/i);
  assert.throws(
    () => parseFlowDefinition(`${yaml}\nversion: 2\n`),
    /keys must be unique/i,
  );
  assert.throws(
    () => parseFlowDefinition(`${yaml}\n---\n{}\n`),
    /multiple documents/i,
  );
  const duplicate = JSON.stringify(definition).replace(
    '"version":1',
    '"version":99,"\\u0076ersion":1',
  );
  assert.throws(
    () => parseFlowDefinition(duplicate, "json"),
    /keys must be unique/i,
  );
});

test("rejects reserved keys at every level and refuses inherited or accessor fields", () => {
  for (const key of [
    "__proto__",
    "constructor",
    "prototype",
    "<<",
    "toString",
  ]) {
    const states = { ...definition.states, [key]: definition.states.merged };
    const json = JSON.stringify({ ...definition, states });
    assert.throws(() => parseFlowDefinition(json, "json"), /reserved key/);
    assert.throws(() => parseFlowDefinition(json), /reserved key/);
  }
  assert.throws(
    () =>
      parseFlowDefinition(
        yaml.replace(
          "requires: [integration.ready]",
          "<<: {requires: [integration.ready]}",
        ),
      ),
    /reserved key/,
  );
  const on = { ...definition.states.work.on, ["__proto__"]: "merged" };
  assert.throws(
    () =>
      validateFlowDefinition(
        withState("work", { ...definition.states.work, on }),
      ),
    /reserved key/,
  );
  assert.throws(
    () => validateFlowDefinition(Object.create(definition)),
    /expected a plain object/,
  );
  const accessor = {
    ...definition,
    get id() {
      assert.fail("unexpected getter evaluation");
      return "worktree-flow";
    },
  };
  assert.throws(
    () => validateFlowDefinition(accessor),
    /id: expected an enumerable data property/,
  );
});
