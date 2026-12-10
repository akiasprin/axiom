import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_CHANGES_REFRESH_MS,
  useSessionChangesStore,
} from "../store/sessionChangesStore.ts";

/** Let real I/O settle without moving the faked clock. */
async function settle(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++)
    await new Promise((resolve) => setImmediate(resolve));
  expect(done()).toBe(true);
}

function stubChanges(paths: () => string[]) {
  const urls: string[] = [];
  let release: (() => void) | null = null;
  const fetch = vi.fn(async (url: string) => {
    urls.push(url);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return new Response(
      JSON.stringify({
        sessionId: "wt",
        snapshot: "s",
        files: paths().map((path) => ({
          path,
          kind: "modified",
          added: 1,
          removed: 0,
        })),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetch);
  return {
    urls,
    finish: (key: string) => {
      release?.();
      release = null;
      return settle(
        () => useSessionChangesStore.getState().bySession.wt?.key === key,
      );
    },
  };
}

describe("Sidebar worktree changes", () => {
  afterEach(() => {
    useSessionChangesStore.getState().reset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads each session state once and coalesces refreshes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let paths = ["a.ts"];
    const changes = stubChanges(() => paths);
    const { request } = useSessionChangesStore.getState();

    request("wt", "k1");
    request("wt", "k1");
    expect(changes.urls).toEqual(["/api/sessions/wt/worktree/changes"]);
    // A newer state while the list is in flight waits for that read.
    request("wt", "k2");
    await changes.finish("k1");
    paths = ["a.ts", "b.ts"];
    expect(useSessionChangesStore.getState().bySession.wt).toEqual({
      key: "k1",
      files: [{ path: "a.ts", kind: "modified", added: 1, removed: 0 }],
    });
    expect(changes.urls).toHaveLength(1);

    // The queued state is read after the refresh interval.
    await vi.advanceTimersByTimeAsync(SESSION_CHANGES_REFRESH_MS - 1);
    expect(changes.urls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(changes.urls).toHaveLength(2);
    await changes.finish("k2");
    expect(
      useSessionChangesStore
        .getState()
        .bySession.wt?.files.map(({ path }) => path),
    ).toEqual(["a.ts", "b.ts"]);
    request("wt", "k2");
    expect(changes.urls).toHaveLength(2);
  });

  it("shows no files when the list cannot be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 503 })),
    );
    useSessionChangesStore.getState().request("wt", "k1");
    await settle(() => Boolean(useSessionChangesStore.getState().bySession.wt));
    expect(useSessionChangesStore.getState().bySession.wt).toEqual({
      key: "k1",
      files: [],
    });
  });
});
