import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  TaskGraphScheduler,
  type TaskGraphSnapshot,
  type TaskRuntimeEvent,
} from "@axiom/harness";
import type { BridgeTaskGraphLive } from "../../bridge/src/session_history.ts";
import {
  bridgeGraphLiveDelayMs,
  createGraphTracker,
  publishBridgeGraphs,
} from "../src/app/main_agent_factory.ts";
import type { MainContext } from "../src/app/main_types.ts";

const scope = { connectedDirs: [process.cwd()], tempDir: process.cwd() };

function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

test("graph tracker sends throttled live task info to the Bridge and stops on scheduler replacement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = gate();
  const reports: Array<(event: TaskRuntimeEvent) => void> = [];
  const schedulers: TaskGraphScheduler[] = [];
  const makeScheduler = (_session: unknown, slots = 2) => {
    const scheduler = new TaskGraphScheduler(
      {
        getTaskGraphs: () => [],
        getUserPromptCount: () => 1,
        appendTaskGraph: () => {},
      },
      scope,
      slots,
      async (_graph, node, _signal, report) => {
        reports.push(report);
        await running.pending;
        return { result: node.id };
      },
    );
    schedulers.push(scheduler);
    return scheduler;
  };
  const pushes: Array<{
    graphs: readonly TaskGraphSnapshot[];
    live?: Omit<BridgeTaskGraphLive, "blockerAskedAt">;
  }> = [];
  const ctx = {
    bridgeHost: {
      setGraphs: (
        graphs: readonly TaskGraphSnapshot[],
        live?: Omit<BridgeTaskGraphLive, "blockerAskedAt">,
      ) => pushes.push({ graphs, live }),
    },
    liveOutput: { requestRender() {}, write() {} },
    unsubscribeGraphs: () => {},
    unsubscribeSettled: () => {},
    automaticGraphRuns: 0,
  } as unknown as MainContext & { taskScheduler: TaskGraphScheduler };
  const tracker = createGraphTracker(() => ctx, false, makeScheduler as never);
  Object.assign(ctx, { graphSnapshots: tracker.graphSnapshots });
  ctx.taskScheduler = makeScheduler(undefined);
  ctx.unsubscribeGraphs = ctx.taskScheduler.subscribe(tracker.onGraphChange);
  t.after(async () => {
    running.release();
    await Promise.all(schedulers.map((scheduler) => scheduler.waitAll()));
  });

  const graph = ctx.taskScheduler.submit(
    [
      {
        id: "work",
        goal: "Work",
        dependsOn: [],
        inputs: [],
        deliverable: "Result",
        writeScope: [],
        acceptance: ["Done"],
        verification: ["Inspect"],
      },
    ],
    "tracker-call",
  );
  await setImmediate();
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0]!.live?.slots, 2);
  assert.equal(pushes[0]!.graphs[0]?.tasks[0]?.status, "running");
  assert.equal(reports.length, 1);

  // Several calls inside one window produce a single trailing update.
  reports[0]!({ type: "model", id: "child-model" });
  reports[0]!({ type: "tool", kind: "exec", text: "Run tests" });
  reports[0]!({ type: "tool", kind: "read", text: "Read a.ts" });
  t.mock.timers.tick(bridgeGraphLiveDelayMs - 1);
  assert.equal(pushes.length, 1);
  t.mock.timers.tick(1);
  assert.equal(pushes.length, 2);
  const live = pushes[1]!.live!;
  assert.equal(live.slots, 2);
  assert.deepEqual(
    live.task?.(graph.id, "work")?.activity.map(({ text }) => text),
    ["Run tests", "Read a.ts"],
  );
  assert.equal(live.task?.(graph.id, "work")?.model, "child-model");
  t.mock.timers.tick(bridgeGraphLiveDelayMs * 2);
  assert.equal(pushes.length, 2);

  // A pending update is dropped with the old scheduler, which is no longer followed.
  reports[0]!({ type: "tool", kind: "edit", text: "Edit a.ts" });
  tracker.replaceScheduler();
  assert.equal(
    pushes.length,
    2,
    "must not publish new session graphs to the old host",
  );
  publishBridgeGraphs(ctx);
  assert.equal(pushes.length, 3);
  assert.notEqual(ctx.taskScheduler, schedulers[0]);
  assert.equal(pushes[2]!.live?.slots, 2);
  reports[0]!({ type: "tool", kind: "edit", text: "Edit b.ts" });
  t.mock.timers.tick(bridgeGraphLiveDelayMs * 2);
  assert.equal(pushes.length, 3);
});
