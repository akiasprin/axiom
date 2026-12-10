import { useEffect, useMemo, useState } from "react";
import { encodeQrMatrix, qrMatrixToSvgPath } from "../../../../src/qr_code.ts";
import {
  requestPairingCode,
  revokeDevice,
  selectSession,
} from "../../api/sync.ts";
import { copyReplyText, formatTime } from "../../lib/format.ts";
import { useBridgeStore } from "../../store/bridgeStore.ts";
import { useUiStore } from "../../store/uiStore.ts";

function buildConnectUrl(baseUrl: string, sessionId: string | null): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  if (!sessionId) return `${cleanBase}/`;
  return `${cleanBase}/?session=${encodeURIComponent(sessionId)}`;
}

export function DevicesSheet() {
  const devicesOpen = useUiStore((s) => s.devicesOpen);
  const devicesHost = useUiStore((s) => s.devicesHost);
  const devicesUrl = useUiStore((s) => s.devicesUrl);
  const devicesLoopbackOnly = useUiStore((s) => s.devicesLoopbackOnly);
  const devicesPairingCode = useUiStore((s) => s.devicesPairingCode);
  const devicesList = useUiStore((s) => s.devicesList);
  const setDevicesSheet = useUiStore((s) => s.setDevicesSheet);
  const showToast = useUiStore((s) => s.showToast);

  const activeId = useBridgeStore((s) => s.activeId);
  const [scope, setScope] = useState<"session" | "all">("session");

  useEffect(() => {
    if (devicesOpen) setScope(activeId ? "session" : "all");
  }, [devicesOpen, activeId]);

  const baseUrl =
    devicesUrl ||
    (devicesHost ? `http://${devicesHost}` : window.location.origin);
  const targetSessionId = scope === "session" && activeId ? activeId : null;
  const connectUrl = buildConnectUrl(baseUrl, targetSessionId);

  const qrSvg = useMemo(() => {
    try {
      return qrMatrixToSvgPath(encodeQrMatrix(connectUrl), 2);
    } catch {
      return null;
    }
  }, [connectUrl]);

  return (
    <div
      className="sheet-scrim"
      id="sheet-scrim"
      hidden={!devicesOpen}
      onClick={(e) => {
        if (e.target === e.currentTarget) setDevicesSheet(false);
      }}
    >
      <div className="sheet devices-sheet" aria-label="Devices & connection">
        <div className="sheet-head">
          <h3>Devices &amp; connection</h3>
          <button
            type="button"
            className="pill-btn"
            id="btn-close-sheet"
            onClick={() => setDevicesSheet(false)}
          >
            Done
          </button>
        </div>

        <section className="qr-connect-card" aria-label="Open on phone QR code">
          {qrSvg ? (
            <div className="qr-frame">
              <svg
                id="devices-qr-svg"
                className="qr-svg"
                viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                role="img"
                aria-label={`QR code for ${connectUrl}`}
                shapeRendering="crispEdges"
              >
                <rect width="100%" height="100%" fill="#ffffff" />
                <path d={qrSvg.path} fill="#111111" />
              </svg>
            </div>
          ) : null}

          <div className="qr-meta">
            <div className="qr-meta-head">
              <strong>Scan on phone</strong>
              {activeId ? (
                <div
                  className="qr-scope-tabs"
                  role="tablist"
                  aria-label="QR destination"
                >
                  <button
                    type="button"
                    role="tab"
                    id="btn-qr-scope-session"
                    className="qr-scope-btn"
                    aria-selected={scope === "session"}
                    onClick={() => setScope("session")}
                  >
                    This session
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id="btn-qr-scope-all"
                    className="qr-scope-btn"
                    aria-selected={scope === "all"}
                    onClick={() => setScope("all")}
                  >
                    All sessions
                  </button>
                </div>
              ) : null}
            </div>

            <p className="qr-hint">
              {devicesLoopbackOnly
                ? "Gateway is bound to loopback (127.0.0.1) only. Run /bridge in the terminal or pass --bind <lan-ipv4> for phone scanning."
                : targetSessionId
                  ? "Scan with your phone on the same Wi-Fi to take over this session directly."
                  : "Scan with your phone on the same Wi-Fi to open Axiom Bridge."}
            </p>

            <div className="qr-copy-row">
              <code id="devices-qr-url" className="qr-url" title={connectUrl}>
                {connectUrl}
              </code>
              <button
                type="button"
                className="pill-btn qr-copy-btn"
                id="btn-copy-qr-url"
                onClick={() =>
                  void copyReplyText(connectUrl, "Link copied", showToast)
                }
              >
                Copy link
              </button>
            </div>

            {devicesPairingCode ? (
              <div className="qr-code-row">
                <span className="qr-code-label">Pairing code</span>
                <button
                  type="button"
                  className="qr-code-pill"
                  id="devices-pairing-code"
                  title="Copy pairing code"
                  onClick={() =>
                    void copyReplyText(
                      devicesPairingCode,
                      "Pairing code copied",
                      showToast,
                    )
                  }
                >
                  {devicesPairingCode}
                </button>
              </div>
            ) : null}
          </div>
        </section>

        <div className="dev-row">
          <div>
            <strong>Host · axiom-bridge</strong>
            <small id="sheet-host-meta">
              {devicesHost ? `LAN ${devicesHost}` : "LAN gateway"}
            </small>
          </div>
          <span className="s-badge running" id="sheet-conn-badge">
            Connected
          </span>
        </div>

        <div id="paired-devices-list" className="dev-list">
          {devicesList.map((d) => (
            <div key={d.id} className="dev-row">
              <div>
                <strong>{d.name}</strong>
                <small>
                  {d.current
                    ? "This device"
                    : `Last active at ${formatTime(d.lastSeenAt)}`}
                </small>
              </div>
              {d.current ? (
                <span className="s-badge current">Current</span>
              ) : (
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => void revokeDevice(d.id)}
                >
                  Revoke
                </button>
              )}
            </div>
          ))}
        </div>

        <div className="sheet-actions">
          <button
            type="button"
            className="btn"
            id="btn-sheet-reconnect"
            onClick={() => {
              const bridge = useBridgeStore.getState();
              const sid =
                bridge.sessionRequest?.sessionId ??
                bridge.activeId ??
                bridge.sessionError?.sessionId;
              if (sid) void selectSession(sid);
              setDevicesSheet(false);
            }}
          >
            Reconnect
          </button>
          <button
            type="button"
            className="btn primary"
            id="btn-sheet-pair"
            onClick={() => void requestPairingCode()}
          >
            Show pairing code
          </button>
        </div>
      </div>
    </div>
  );
}
