import { memo } from "react";
import type { BridgeAttachmentMeta } from "../../types.ts";
import { attachmentUrl } from "../../lib/format.ts";
import { useUiStore } from "../../store/uiStore.ts";

interface AttachmentsGridProps {
  attachments?: BridgeAttachmentMeta[];
  sessionId: string;
}

export const AttachmentsGrid = memo(function AttachmentsGrid({
  attachments,
  sessionId,
}: AttachmentsGridProps) {
  const openImageLightbox = useUiStore((s) => s.openImageLightbox);

  if (!attachments?.length) return null;

  return (
    <div className={`msg-images ${attachments.length > 1 ? "multi" : ""}`}>
      {attachments.map((att) => {
        const url = attachmentUrl(sessionId, att.id);
        const dims =
          att.width && att.height ? `${att.width}×${att.height}` : att.mimeType;
        return (
          <button
            key={att.id}
            type="button"
            className="msg-img-card"
            onClick={() => openImageLightbox(url, att.name, dims)}
          >
            <img src={url} alt={att.name} loading="lazy" />
            <span className="msg-img-cap">
              <span>{att.name}</span>
              <span>{dims}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
});
