import type { ToolImagePreview } from "@axiom/core";
import {
  getCapabilities,
  getPngDimensions,
  Image,
} from "@earendil-works/pi-tui";

export class ImagePreview {
  private readonly image: ToolImagePreview["image"];
  private readonly imageId: number;
  private cached?: { maxRows: number; component?: Image };

  constructor(image: ToolImagePreview["image"], imageId: number) {
    this.image = image;
    this.imageId = imageId;
  }

  render(width: number, maxRows: number): readonly string[] {
    // The alternate-screen renderer suppresses iTerm2 images.
    if (width < 20 || maxRows < 3 || getCapabilities().images !== "kitty")
      return [];
    if (this.cached?.maxRows !== maxRows)
      this.cached = { maxRows, component: this.createImage(maxRows) };
    return this.cached.component?.render(width) ?? [];
  }

  private createImage(maxRows: number): Image | undefined {
    const { mimeType, payload } = this.image;
    // The graphics protocol embeds the payload in a terminal control sequence.
    if (mimeType !== "image/png" || /[^A-Za-z0-9+/=]/u.test(payload.data))
      return undefined;
    const dimensions = getPngDimensions(payload.data.slice(0, 32));
    if (!dimensions?.widthPx || !dimensions.heightPx) return undefined;
    return new Image(
      payload.data,
      mimeType,
      { fallbackColor: (text) => text },
      { imageId: this.imageId, maxHeightCells: maxRows },
      dimensions,
    );
  }

  invalidate(): void {
    this.cached?.component?.invalidate();
  }
}
