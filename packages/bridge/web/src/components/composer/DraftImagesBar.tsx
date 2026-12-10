import { getComposerDraftId, useBridgeStore } from "../../store/bridgeStore.ts";
import { useComposerStore } from "../../store/composerStore.ts";
import { useTranscriptStore } from "../../store/transcriptStore.ts";
import { useUiStore } from "../../store/uiStore.ts";

export function DraftImagesBar() {
  const activeId = useBridgeStore((s) => s.activeId);
  const sessionRequest = useBridgeStore((s) => s.sessionRequest);
  const needsSnapshot = useBridgeStore((s) => s.needsSnapshot);
  const snapshotSessionId = useTranscriptStore(
    (s) => s.meta?.sessionId ?? null,
  );
  const sid = getComposerDraftId(
    { activeId, sessionRequest, needsSnapshot },
    snapshotSessionId,
  );

  const images =
    useComposerStore((s) => (sid ? s.pendingImages[sid] : undefined)) ?? [];
  const removePendingImage = useComposerStore((s) => s.removePendingImage);
  const openImageLightbox = useUiStore((s) => s.openImageLightbox);

  return (
    <div
      className="draft-images-bar"
      id="draft-images-bar"
      hidden={images.length === 0}
    >
      {sid
        ? images.map((image) => (
            <div key={`${sid}:${image.id}`} className="draft-thumb">
              <img
                src={image.url}
                alt={image.name}
                onClick={() =>
                  openImageLightbox(image.url, image.name, image.mimeType)
                }
              />
              <button
                type="button"
                className="draft-thumb-del"
                onClick={() => removePendingImage(sid, image.id)}
              >
                ✕
              </button>
            </div>
          ))
        : null}
    </div>
  );
}
