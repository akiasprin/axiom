import {
  encodeQrMatrix,
  formatInfoBitsLevelL,
  rsRemainder,
} from "../../../bridge/src/qr_code.ts";

export { encodeQrMatrix, formatInfoBitsLevelL, rsRemainder };

export interface RenderTerminalQrOptions {
  /** Quiet zone modules around all four edges (default: 2). */
  quietZone?: number;
  /** Leading spaces per line (default: "  "). */
  indent?: string;
}

/**
 * Render a scannable black-on-white QR code using Unicode half-blocks (█ ▀ ▄ space)
 * so every terminal row packs 2 QR rows and works cleanly on both dark and light themes.
 */
export function renderTerminalQr(
  text: string,
  options: RenderTerminalQrOptions = {},
): string {
  const matrix = encodeQrMatrix(text);
  const quiet = Math.max(1, options.quietZone ?? 2);
  const indent = options.indent ?? "  ";
  const size = matrix.length;
  const total = size + quiet * 2;
  const at = (r: number, c: number): boolean => {
    const mr = r - quiet;
    const mc = c - quiet;
    if (mr < 0 || mr >= size || mc < 0 || mc >= size) return false;
    return matrix[mr]![mc]!;
  };

  const lines: string[] = [];
  for (let r = 0; r < total; r += 2) {
    let row = "";
    for (let c = 0; c < total; c++) {
      const top = at(r, c);
      const bottom = r + 1 < total ? at(r + 1, c) : false;
      row += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    // Black foreground (30) on white background (47) ensures contrast on dark & light terminals.
    lines.push(`${indent}\x1b[30;47m${row}\x1b[0m`);
  }
  return lines.join("\n");
}
