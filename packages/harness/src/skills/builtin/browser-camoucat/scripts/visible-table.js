({ index = 0, maxRows = 50 } = {}) => {
  const maxTablesScanned = 512;
  const maxRowsScanned = 4_000;
  const maxCellsScanned = 256;
  const maxCellsReturned = 2_048;
  const maxTextNodesScanned = 64;
  const maxCellChars = 256;
  let remainingChars = 32_000;
  let truncated = false;
  const rows = [];
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index > 256 ||
    !Number.isInteger(maxRows) ||
    maxRows < 1
  ) {
    return { found: false, rows, truncated };
  }
  const rowLimit = Math.min(maxRows, 200);
  const visualViewport = window.visualViewport;
  const left = visualViewport?.offsetLeft ?? 0;
  const top = visualViewport?.offsetTop ?? 0;
  const viewport = {
    left,
    top,
    right:
      left + (visualViewport?.width ?? document.documentElement.clientWidth),
    bottom:
      top + (visualViewport?.height ?? document.documentElement.clientHeight),
  };
  const ancestorLayouts = new WeakMap();

  function intersects(rect, clip) {
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      Math.max(rect.left, clip.left) < Math.min(rect.right, clip.right) &&
      Math.max(rect.top, clip.top) < Math.min(rect.bottom, clip.bottom)
    );
  }

  function clippedRegion(element, clip, style) {
    const clipsX = style.overflowX !== "visible";
    const clipsY = style.overflowY !== "visible";
    if (
      style.display === "contents" ||
      style.display === "inline" ||
      (!clipsX && !clipsY) ||
      element === document.documentElement ||
      element === document.scrollingElement
    )
      return clip;
    const box = element.getBoundingClientRect();
    const scaleX = element.offsetWidth ? box.width / element.offsetWidth : 1;
    const scaleY = element.offsetHeight ? box.height / element.offsetHeight : 1;
    const leftEdge = box.left + element.clientLeft * scaleX;
    const topEdge = box.top + element.clientTop * scaleY;
    return {
      left: clipsX ? Math.max(clip.left, leftEdge) : clip.left,
      top: clipsY ? Math.max(clip.top, topEdge) : clip.top,
      right: clipsX
        ? Math.min(clip.right, leftEdge + element.clientWidth * scaleX)
        : clip.right,
      bottom: clipsY
        ? Math.min(clip.bottom, topEdge + element.clientHeight * scaleY)
        : clip.bottom,
    };
  }

  function ancestorLayout(element, depth = 0) {
    if (!element) return { clip: viewport };
    if (ancestorLayouts.has(element)) return ancestorLayouts.get(element);
    if (depth === 64) {
      truncated = true;
      return { clip: null };
    }
    const style = getComputedStyle(element);
    const parentClip = ancestorLayout(element.parentElement, depth + 1).clip;
    const hidden =
      style.display === "none" ||
      style.opacity === "0" ||
      style.contentVisibility === "hidden" ||
      style.clipPath !== "none" ||
      style.clip !== "auto";
    const clip =
      parentClip && !hidden ? clippedRegion(element, parentClip, style) : null;
    const result = {
      clip,
      visible: Boolean(clip) && style.visibility === "visible",
    };
    ancestorLayouts.set(element, result);
    return result;
  }

  function isVisible(element) {
    // Use the ancestor clip for the element box. Its own overflow clips descendants.
    const clip = ancestorLayout(element.parentElement).clip;
    return Boolean(
      clip &&
      ancestorLayout(element).visible &&
      intersects(element.getBoundingClientRect(), clip),
    );
  }

  function cellText(cell, table) {
    const nodes = document.createTreeWalker(cell);
    const range = document.createRange();
    const limit = Math.min(maxCellChars, remainingChars);
    let text = "";
    for (
      let node = nodes.nextNode(), scanned = 0;
      node;
      node = nodes.nextNode(), scanned++
    ) {
      if (scanned === maxTextNodesScanned || text.length > limit) {
        truncated = true;
        break;
      }
      if (node.nodeType !== Node.TEXT_NODE || !node.length) continue;
      const parent = node.parentElement;
      if (
        parent.closest("table") !== table ||
        parent.closest("script, style, noscript, textarea, select")
      )
        continue;
      const { clip, visible } = ancestorLayout(parent);
      if (!visible) continue;
      const length = Math.min(node.length, maxCellChars + 1);
      if (length < node.length) truncated = true;
      range.setStart(node, 0);
      range.setEnd(node, length);
      const box = range.getBoundingClientRect();
      if (!intersects(box, clip)) continue;
      if (
        box.left >= clip.left &&
        box.right <= clip.right &&
        box.top >= clip.top &&
        box.bottom <= clip.bottom
      ) {
        text += node.data.slice(0, Math.min(length, limit + 1 - text.length));
        continue;
      }
      // A text run can extend into a clipped portion of a visible cell.
      for (let offset = 0; offset < length && text.length <= limit;) {
        const end = Math.min(
          length,
          offset + (node.data.codePointAt(offset) > 0xffff ? 2 : 1),
        );
        range.setStart(node, offset);
        range.setEnd(node, end);
        if (intersects(range.getBoundingClientRect(), clip))
          text += node.data.slice(offset, end);
        offset = end;
      }
    }
    if (text.length > limit) truncated = true;
    const result = text
      .slice(0, limit)
      .replace(/[\s\x00-\x1f\x7f\uD800-\uDFFF]+/gu, " ")
      .trim();
    remainingChars -= result.length;
    return result;
  }

  const tables = document.getElementsByTagName("table");
  let table;
  for (let scan = 0, visible = 0; ; scan++) {
    const candidate = tables.item(scan);
    if (!candidate) break;
    if (scan === maxTablesScanned) {
      truncated = true;
      break;
    }
    if (
      candidate.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
      !isVisible(candidate)
    )
      continue;
    if (visible++ === index) {
      table = candidate;
      break;
    }
  }
  if (!table) return { found: false, index, rows, truncated };

  let returnedCells = 0;
  for (let rowIndex = 0; ; rowIndex++) {
    const row = table.rows.item(rowIndex);
    if (!row) break;
    if (rowIndex === maxRowsScanned || returnedCells === maxCellsReturned) {
      truncated = true;
      break;
    }
    if (!isVisible(row)) continue;
    const cells = [];
    for (let columnIndex = 0; ; columnIndex++) {
      const cell = row.cells.item(columnIndex);
      if (!cell) break;
      if (
        columnIndex === maxCellsScanned ||
        returnedCells === maxCellsReturned
      ) {
        truncated = true;
        break;
      }
      if (!isVisible(cell)) continue;
      if (rows.length === rowLimit)
        return { found: true, index, rows, truncated: true };
      cells.push({
        columnIndex,
        header: cell.localName === "th",
        text: cellText(cell, table),
      });
      returnedCells++;
    }
    if (cells.length) rows.push({ rowIndex, cells });
  }
  return { found: true, index, rows, truncated };
};
