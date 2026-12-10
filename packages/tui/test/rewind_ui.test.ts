import assert from "node:assert/strict";
import test from "node:test";
import { selectRewindPoint } from "../src/terminal/rewind_ui.ts";

const history = Array.from({ length: 10 }, (_, index) => ({
  number: index + 1,
  preview: `prompt ${index + 1}`,
  responsePreview: `answer ${index + 1}`,
}));

test("rewind picker opens on recent history, pages backward, and returns selection", async () => {
  const output: string[] = [];
  const choices = ["p", "2"];
  const selected = await selectRewindPoint(
    history,
    async () => choices.shift()!,
    (line) => output.push(line),
  );
  assert.equal(selected, 2);
  assert.match(output.join("\n"), /Rewind history 9-10 of 10/);
  assert.match(output.join("\n"), /Rewind history 1-8 of 10/);
  assert.match(output.join("\n"), /Axiom: answer 2/);
});

test("rewind picker cancels without selecting and retries invalid input", async () => {
  const output: string[] = [];
  const choices = ["wrong", "q"];
  assert.equal(
    await selectRewindPoint(
      history,
      async () => choices.shift()!,
      (line) => output.push(line),
    ),
    null,
  );
  assert.match(output.join("\n"), /Invalid selection/);
  assert.equal(
    await selectRewindPoint(
      history,
      async () => "",
      () => {},
    ),
    null,
  );
  assert.equal(
    await selectRewindPoint(
      [],
      async () => {
        throw new Error("should not ask");
      },
      (line) => output.push(line),
    ),
    null,
  );
  assert.match(output.at(-1)!, /No user messages/);
});
