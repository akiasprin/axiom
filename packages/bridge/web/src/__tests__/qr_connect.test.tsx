import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { encodeQrMatrix, qrMatrixToSvgPath } from "../../../src/qr_code.ts";
import { useBridgeStore } from "../store/bridgeStore.ts";
import { type BootHandle, bootApp, jsonResponse } from "./harness.tsx";

describe("Bridge WebUI QR code handoff", () => {
  let handle: BootHandle | null = null;

  afterEach(() => {
    handle?.teardown();
    handle = null;
  });

  it("opens DevicesSheet from header QR button with a session-scoped SVG QR code and scope toggle", async () => {
    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 1280,
      fetch: async (url) => {
        if (url === "/api/devices") {
          return jsonResponse({
            host: "192.168.1.42:7420",
            url: "http://192.168.1.42:7420",
            bindHost: "192.168.1.42",
            loopbackOnly: false,
            pairingCode: "123456",
            devices: [
              {
                id: "dev-1",
                name: "Mac Chrome",
                createdAt: "2026-12-15T10:00:00.000Z",
                lastSeenAt: "2026-12-15T10:05:00.000Z",
                current: true,
              },
            ],
          });
        }
        return jsonResponse({});
      },
    });

    act(() => {
      useBridgeStore.setState({
        activeId: "sess-42",
        host: "192.168.1.42:7420",
        online: true,
      });
    });

    const qrBtn = document.getElementById("btn-qr-connect")!;
    expect(qrBtn).toBeTruthy();
    fireEvent.click(qrBtn);

    await waitFor(() => {
      expect(document.getElementById("devices-qr-svg")).toBeTruthy();
    });

    const urlEl = document.getElementById("devices-qr-url")!;
    expect(urlEl.textContent).toBe("http://192.168.1.42:7420/?session=sess-42");

    const svg = document.getElementById("devices-qr-svg")!;
    const sessionPath = svg.querySelector("path")?.getAttribute("d") ?? "";
    expect(sessionPath.length).toBeGreaterThan(100);
    expect(document.getElementById("devices-pairing-code")?.textContent).toBe(
      "123456",
    );

    // Switch scope from "This session" to "All sessions"
    fireEvent.click(document.getElementById("btn-qr-scope-all")!);
    expect(urlEl.textContent).toBe("http://192.168.1.42:7420/");
    const allPath = svg.querySelector("path")?.getAttribute("d") ?? "";
    expect(allPath).not.toBe(sessionPath);
    expect(allPath).toBe(
      qrMatrixToSvgPath(encodeQrMatrix("http://192.168.1.42:7420/"), 2).path,
    );
  });

  it("opens QR sheet from sidebar host footer and warns when bound to loopback only", async () => {
    handle = bootApp({
      autoBootstrap: false,
      innerWidth: 1280,
      fetch: async (url) => {
        if (url === "/api/devices") {
          return jsonResponse({
            host: "127.0.0.1:7420",
            url: "http://127.0.0.1:7420",
            bindHost: "127.0.0.1",
            loopbackOnly: true,
            pairingCode: "654321",
            devices: [],
          });
        }
        return jsonResponse({});
      },
    });

    act(() => {
      useBridgeStore.setState({
        activeId: null,
        host: "127.0.0.1:7420",
        online: true,
      });
    });

    fireEvent.click(document.getElementById("host-label")!);
    await waitFor(() => {
      expect(document.getElementById("devices-qr-svg")).toBeTruthy();
    });

    expect(document.getElementById("devices-qr-url")?.textContent).toBe(
      "http://127.0.0.1:7420/",
    );
    expect(document.querySelector(".qr-hint")?.textContent).toMatch(
      /loopback \(127\.0\.0\.1\)/i,
    );
    expect(document.getElementById("btn-qr-scope-session")).toBeNull();
  });
});
