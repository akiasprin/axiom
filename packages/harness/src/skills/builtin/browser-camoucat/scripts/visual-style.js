({ targets = [], expectedViewport } = {}) => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  if (
    expectedViewport &&
    (viewport.width !== expectedViewport.width ||
      viewport.height !== expectedViewport.height)
  ) {
    return {
      viewport,
      error: "The browser did not apply the requested viewport.",
    };
  }
  const bounds = {
    left: 0,
    top: 0,
    right: viewport.width,
    bottom: viewport.height,
  };
  const root = document.documentElement;
  const white = "#ffffff";
  const transparent = (color) =>
    color === "transparent" ||
    (/(?:,|\/)\s*0(?:\.0+)?%?\s*\)$/.test(color) &&
      (color.startsWith("rgba(") || color.includes("/")));
  const rootStyle = getComputedStyle(root);
  const bodyStyle = document.body && getComputedStyle(document.body);
  const canvasStyle =
    transparent(rootStyle.backgroundColor) &&
    rootStyle.backgroundImage === "none" &&
    bodyStyle
      ? bodyStyle
      : rootStyle;
  const canvas = { id: "canvas", layers: [white, canvasStyle.backgroundColor] };
  const samples = [canvas];
  const measurements = [];
  const typography = [];
  const issues =
    canvasStyle.backgroundImage === "none"
      ? []
      : [{ id: "canvas", reason: "background-image" }];
  const regions = [];
  const geometry = targets.some((target) => target.geometry === true)
    ? []
    : undefined;
  const geometryIssues = [];
  const matchLimit = 100;
  const sampleLimit = 48;
  const ancestorLimit = 18;

  function intersect(rect, clip) {
    return {
      left: Math.max(rect.left, clip.left),
      right: Math.min(rect.right, clip.right),
      top: Math.max(rect.top, clip.top),
      bottom: Math.min(rect.bottom, clip.bottom),
    };
  }
  function area(rect) {
    return (
      Math.max(0, rect.right - rect.left) * Math.max(0, rect.bottom - rect.top)
    );
  }

  function visibleStyle(element) {
    const style = getComputedStyle(element);
    return style.visibility === "visible" && element.getClientRects().length
      ? style
      : null;
  }

  function hidesLayout(style) {
    return (
      style.display === "none" ||
      style.opacity === "0" ||
      style.contentVisibility === "hidden"
    );
  }

  function measure(element) {
    const style = visibleStyle(element);
    if (!style) return null;
    const layers = [];
    let box = intersect(element.getBoundingClientRect(), bounds);
    let reason;
    for (
      let node = element, depth = 0;
      node;
      node = node.parentElement, depth++
    ) {
      if (depth === ancestorLimit) return { reason: "ancestor-limit" };
      const current = node === element ? style : getComputedStyle(node);
      if (hidesLayout(current)) return null;
      if (
        node !== element &&
        node !== root &&
        node !== document.scrollingElement &&
        current.display !== "inline" &&
        current.display !== "contents" &&
        (current.overflowX !== "visible" || current.overflowY !== "visible")
      ) {
        const edge = node.getBoundingClientRect();
        const scaleX = node.offsetWidth ? edge.width / node.offsetWidth : 1;
        const scaleY = node.offsetHeight ? edge.height / node.offsetHeight : 1;
        const left = edge.left + node.clientLeft * scaleX;
        const top = edge.top + node.clientTop * scaleY;
        box = intersect(box, {
          left: current.overflowX === "visible" ? bounds.left : left,
          right:
            current.overflowX === "visible"
              ? bounds.right
              : left + node.clientWidth * scaleX,
          top: current.overflowY === "visible" ? bounds.top : top,
          bottom:
            current.overflowY === "visible"
              ? bounds.bottom
              : top + node.clientHeight * scaleY,
        });
      }
      if (
        current.opacity !== "1" ||
        current.mixBlendMode !== "normal" ||
        current.filter !== "none" ||
        (current.backdropFilter && current.backdropFilter !== "none") ||
        current.clipPath !== "none" ||
        (current.maskImage && current.maskImage !== "none")
      )
        reason = "composited-effects";
      if (
        current.backgroundImage !== "none" ||
        current.backgroundClip === "text"
      )
        reason ??= "complex-background";
      if (
        !transparent(current.backgroundColor) &&
        !(node === document.body && canvasStyle === bodyStyle)
      ) {
        layers.unshift(current.backgroundColor);
      }
    }
    if (area(box) === 0) return null;
    const backdrop = canvasStyle === bodyStyle ? canvas.layers : [white];
    return {
      layers: [...backdrop, ...layers],
      color: style.color,
      outlineColor: style.outlineColor,
      borderTopColor: style.borderTopColor,
      fontSize: parseFloat(style.fontSize),
      fontWeight: parseInt(style.fontWeight, 10),
      box,
      reason,
    };
  }

  function measureGeometry(element) {
    const style = visibleStyle(element);
    if (!style) return null;
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const box = { left, top, right, bottom };
    const scrollingElement = document.scrollingElement;
    const isDocumentScroller = element === root || element === scrollingElement;
    // Out-of-flow content can overflow a document with a zero-height root.
    if (!isDocumentScroller && area(box) === 0) return null;
    for (
      let node = element, depth = 0;
      node;
      node = node.parentElement, depth++
    ) {
      if (depth === ancestorLimit) return { limited: true };
      if (hidesLayout(node === element ? style : getComputedStyle(node)))
        return null;
    }
    const scroller = isDocumentScroller
      ? (scrollingElement ?? element)
      : element;
    return {
      box,
      overflowX: Math.max(0, scroller.scrollWidth - scroller.clientWidth),
    };
  }

  function collectGeometry(id, nodes, end) {
    let matches = 0;
    let ancestorLimited = false;
    for (let index = 0; index < end; index++) {
      const result = measureGeometry(nodes[index]);
      if (!result) continue;
      if (result.limited) {
        ancestorLimited = true;
        continue;
      }
      if (geometry.length === sampleLimit) {
        geometryIssues.push({ id, reason: "geometry-limit" });
        break;
      }
      geometry.push({ id: `${id}.${++matches}`, ...result });
    }
    if (ancestorLimited)
      geometryIssues.push({ id, reason: "geometry-ancestor-limit" });
    if (matches === 0) geometryIssues.push({ id, reason: "no-geometry-match" });
  }

  let count = 0;
  for (const { id, selector, region, geometry: includeGeometry } of targets) {
    let nodes;
    try {
      nodes = document.querySelectorAll(selector);
    } catch {
      issues.push({ id, reason: "invalid-selector" });
      continue;
    }
    const sizes = [];
    let matches = 0;
    const end = Math.min(nodes.length, matchLimit);
    if (nodes.length > matchLimit)
      issues.push({ id, reason: "selector-match-limit" });
    if (includeGeometry === true) collectGeometry(id, nodes, end);
    for (let index = 0; index < end; index++) {
      const result = measure(nodes[index]);
      if (!result) continue;
      if (count === sampleLimit) {
        issues.push({ id, reason: "sample-limit" });
        break;
      }
      count++;
      const key = `${id}.${++matches}`;
      const {
        box,
        fontSize,
        fontWeight,
        color,
        layers,
        reason,
        outlineColor,
        borderTopColor,
      } = result;
      if (fontSize !== undefined) sizes.push(fontSize);
      if (reason) issues.push({ id: key, reason });
      else {
        samples.push({ id: `${key}.bg`, layers });
        samples.push({ id: `${key}.fg`, layers: [...layers, color] });
        if (region) regions.push({ sample: `${key}.bg`, box });
      }
      measurements.push({
        id: key,
        box,
        fontSize,
        fontWeight,
        outlineColor,
        borderTopColor,
      });
    }
    if (matches === 0) issues.push({ id, reason: "no-visible-match" });
    if (sizes.length) typography.push({ id, sizes });
  }

  let composition;
  if (targets.some(({ region }) => region)) {
    const overlap = regions.some(({ box }, i) =>
      regions.slice(0, i).some((other) => area(intersect(box, other.box)) > 0),
    );
    if (overlap)
      issues.push({ id: "composition", reason: "overlapping-regions" });
    const regionIds = targets
      .filter(({ region }) => region)
      .map(({ id }) => id);
    const hasRegionIssue = issues.some(
      ({ id }) =>
        id === "canvas" ||
        id === "composition" ||
        regionIds.some(
          (regionId) => id === regionId || id.startsWith(`${regionId}.`),
        ),
    );
    if (!hasRegionIssue) {
      const shares = regions.map(({ sample, box }) => ({
        sample,
        share: area(box) / area(bounds),
      }));
      shares.push({
        sample: canvas.id,
        share: Math.max(
          0,
          1 - shares.reduce((sum, region) => sum + region.share, 0),
        ),
      });
      composition = { regions: shares };
    }
  }
  issues.push(...geometryIssues);
  return {
    viewport,
    samples,
    measurements,
    typography,
    composition,
    issues,
    ...(geometry && { geometry }),
  };
};
