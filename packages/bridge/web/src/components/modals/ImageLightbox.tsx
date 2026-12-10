import { useUiStore } from "../../store/uiStore.ts";

export function ImageLightbox() {
  const lightbox = useUiStore((s) => s.lightbox);
  const closeImageLightbox = useUiStore((s) => s.closeImageLightbox);
  const toggleLightboxZoom = useUiStore((s) => s.toggleLightboxZoom);

  return (
    <div
      className="img-scrim"
      id="img-scrim"
      hidden={!lightbox.open}
      onClick={(e) => {
        if (e.target === e.currentTarget) closeImageLightbox();
      }}
    >
      <div className="img-lb-head">
        <div className="img-lb-meta">
          <div className="img-lb-name" id="img-lb-name">
            {lightbox.name || "image.png"}
          </div>
          <div className="img-lb-sub" id="img-lb-sub">
            {lightbox.sub}
          </div>
        </div>
        <button
          type="button"
          className="lb-btn"
          id="btn-close-img"
          onClick={closeImageLightbox}
        >
          Close
        </button>
      </div>

      <div className="img-lb-stage">
        <img
          id="img-lb-el"
          className={lightbox.zoomed ? "zoomed" : undefined}
          src={lightbox.url || undefined}
          alt="Image preview"
        />
      </div>

      <div className="img-lb-foot">
        <button
          type="button"
          className="lb-btn"
          id="btn-img-zoom"
          onClick={toggleLightboxZoom}
        >
          {lightbox.zoomed ? "Reset to 1×" : "Zoom to 1.65×"}
        </button>
        <a
          className="lb-btn"
          id="btn-img-download"
          download={lightbox.name || "axiom-image.png"}
          href={lightbox.url || "#"}
        >
          Save original
        </a>
      </div>
    </div>
  );
}
