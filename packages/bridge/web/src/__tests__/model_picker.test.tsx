import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { selectSession, showSessionSnapshot } from "../api/sync.ts";
import { LAST_SELECTED_MODEL_KEY, useUiStore } from "../store/uiStore.ts";
import {
  type BootHandle,
  bootApp,
  jsonResponse,
  makeSnapshot,
} from "./harness.tsx";

describe("ModelPicker last-selected preference", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
    localStorage.removeItem(LAST_SELECTED_MODEL_KEY);
  });

  it("remembers the selected model and focuses it over the first alphabetical option when current is missing", async () => {
    const snap = makeSnapshot({
      sessionId: "sess_model",
      ownerId: "owner",
      seq: 0,
      model: "aaa/default",
    });

    handle = bootApp({
      autoBootstrap: false,
      fetch: async (url, init) => {
        if (url.includes("/snapshot")) return jsonResponse(snap);
        if (url === "/api/sessions/sess_model/commands") {
          const body = JSON.parse(String(init?.body || "{}")) as {
            text: string;
          };
          if (body.text === "/models") {
            return jsonResponse({
              output: "Available models",
              models: ["aaa/alpha", "mmm/middle", "zzz/preferred"],
            });
          }
          return jsonResponse({ output: "Switched model" });
        }
        return jsonResponse({ ok: true });
      },
    });
    await act(async () => {
      await selectSession("sess_model");
    });

    fireEvent.click(document.getElementById("btn-model")!);
    await handle.flush();

    const zzzOption = document.querySelector<HTMLButtonElement>(
      '.model-picker-option[data-model="zzz/preferred"]',
    );
    expect(zzzOption).not.toBeNull();
    fireEvent.click(zzzOption!);
    await handle.flush();

    expect(localStorage.getItem(LAST_SELECTED_MODEL_KEY)).toBe("zzz/preferred");
    expect(useUiStore.getState().lastSelectedModel).toBe("zzz/preferred");

    // Reopen when meta.model is absent from the gateway list: focus should land
    // on the user's last selected model rather than alphabetical index 0.
    act(() =>
      showSessionSnapshot(
        makeSnapshot({
          sessionId: "sess_model",
          ownerId: "owner",
          seq: 1,
          model: "",
        }),
      ),
    );
    act(() =>
      useUiStore.getState().setModelPicker({
        open: true,
        sid: "sess_model",
        status: "",
        models: ["aaa/alpha", "mmm/middle", "zzz/preferred"],
        loaded: true,
      }),
    );
    await handle.flush();

    expect((document.activeElement as HTMLElement | null)?.dataset.model).toBe(
      "zzz/preferred",
    );
  });
});
