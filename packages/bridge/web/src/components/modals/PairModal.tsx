import { useRef } from "react";
import { pairDevice } from "../../api/sync.ts";
import { useUiStore } from "../../store/uiStore.ts";

export function PairModal() {
  const pairOpen = useUiStore((s) => s.pairOpen);
  const pairError = useUiStore((s) => s.pairError);
  const codeRef = useRef<HTMLInputElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);

  return (
    <div className="modal-scrim" id="pair-scrim" hidden={!pairOpen}>
      <form
        className="pair-card"
        id="pair-form"
        onSubmit={(e) => {
          e.preventDefault();
          const code = codeRef.current?.value.trim() ?? "";
          const deviceName =
            nameRef.current?.value.trim() || navigator.userAgent.slice(0, 40);
          void pairDevice(code, deviceName);
        }}
      >
        <div className="brand">
          <img
            className="axiom-mark"
            src="/axiom-icon.svg"
            width={36}
            height={36}
            alt=""
          />
          <h3>Pair with Axiom Bridge</h3>
        </div>
        <p className="pair-desc">
          Enter the pairing code shown when the gateway starts.
        </p>
        <label className="pair-label">
          <span>6-digit pairing code</span>
          <input
            ref={codeRef}
            id="pair-code-input"
            type="password"
            inputMode="numeric"
            maxLength={7}
            required
            autoComplete="current-password"
          />
        </label>
        <label className="pair-label">
          <span>Device name</span>
          <input
            ref={nameRef}
            id="pair-name-input"
            type="text"
            maxLength={60}
            placeholder="iPhone Safari"
          />
        </label>
        <div className="pair-error" id="pair-error" hidden={!pairError}>
          {pairError}
        </div>
        <button type="submit" className="btn primary" id="pair-submit-btn">
          Verify and connect
        </button>
      </form>
    </div>
  );
}
