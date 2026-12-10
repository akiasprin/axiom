import { submitSlashCommand } from "../../api/sync.ts";
import { getComposerDraftId, useBridgeStore } from "../../store/bridgeStore.ts";
import { useComposerStore } from "../../store/composerStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";

export function CommandFeedback() {
  const activeId = useBridgeStore((s) => s.activeId);
  const sessionRequest = useBridgeStore((s) => s.sessionRequest);
  const needsSnapshot = useBridgeStore((s) => s.needsSnapshot);
  const meta = useTranscriptStore((s) => s.meta);
  const sid = getComposerDraftId(
    { activeId, sessionRequest, needsSnapshot },
    meta?.sessionId ?? null,
  );

  const feedback = useComposerStore((s) =>
    sid ? s.commandFeedback[sid] : undefined,
  );
  const sending = useComposerStore((s) =>
    sid ? Boolean(s.sendingSessions[sid]) : false,
  );
  const clearCommandFeedback = useComposerStore((s) => s.clearCommandFeedback);

  const controlsDisabled = !sid || sending;
  const modes = feedback?.permissions;
  const choosingPermission = Boolean(modes && modes.length > 1);

  return (
    <div className="command-feedback" id="command-feedback" hidden={!feedback}>
      <div className="command-result">
        <pre id="command-output" role="status">
          {choosingPermission
            ? "Choose a permission. Bypass skips approvals and command sandboxing."
            : feedback?.output || ""}
        </pre>
        <div
          id="permission-options"
          role="group"
          aria-label="Session permission"
          hidden={!choosingPermission}
          data-session={choosingPermission ? (sid ?? undefined) : undefined}
          data-modes={choosingPermission && modes ? modes.join() : undefined}
        >
          {choosingPermission && modes && sid
            ? modes.map((mode) => {
                const current = mode === meta?.permission;
                return (
                  <button
                    key={mode}
                    type="button"
                    className="pill-btn"
                    aria-pressed={current}
                    disabled={controlsDisabled || current}
                    onClick={() =>
                      void submitSlashCommand(
                        sid,
                        `/permission ${mode}`,
                        undefined,
                        undefined,
                        { showOutput: true },
                      )
                    }
                  >
                    {mode}
                  </button>
                );
              })
            : null}
        </div>
      </div>
      <button
        type="button"
        className="pill-btn"
        id="btn-close-command-output"
        onClick={() => clearCommandFeedback(sid)}
      >
        Close
      </button>
    </div>
  );
}
