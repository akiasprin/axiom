import { selectSession } from "../../api/sync.ts";
import { getSessionName, useBridgeStore } from "../../store/bridgeStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";

export function Banners() {
  const sessionError = useBridgeStore((s) => s.sessionError);
  const sessions = useBridgeStore((s) => s.sessions);
  const meta = useTranscriptStore((s) => s.meta);

  return (
    <div className="m-banners" id="m-banners">
      {sessionError ? (
        <div className="banner error" role="alert">
          <span>
            {`Couldn't load “${getSessionName(sessionError.sessionId, sessions, meta)}”. ${sessionError.message}`}
          </span>
          <button
            type="button"
            onClick={() =>
              void selectSession(
                sessionError.sessionId,
                sessionError.navigation,
              )
            }
          >
            Retry
          </button>
        </div>
      ) : null}
    </div>
  );
}
