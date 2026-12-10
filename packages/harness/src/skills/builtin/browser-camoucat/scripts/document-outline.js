() => {
  const maxNodes = 12_000;
  const maxItems = 64;
  const maxTextNodes = 64;
  const maxLabelChars = 160;
  let remainingChars = 6_000;
  const headings = [];
  const landmarks = [];
  let truncated = false;

  const landmarkRoles = new Set([
    "banner",
    "complementary",
    "contentinfo",
    "form",
    "main",
    "navigation",
    "region",
    "search",
  ]);
  const nativeLandmarks = new Map([
    ["aside", "complementary"],
    ["footer", "contentinfo"],
    ["form", "form"],
    ["header", "banner"],
    ["main", "main"],
    ["nav", "navigation"],
    ["search", "search"],
    ["section", "region"],
  ]);

  function boundedText(text, limit) {
    const size = Math.min(limit, remainingChars);
    if (text.length > size) truncated = true;
    return text
      .slice(0, size)
      .replace(/[\s\x00-\x1f\x7f\uD800-\uDFFF]+/gu, " ")
      .trim();
  }

  function isRendered(element) {
    if (element.getClientRects().length === 0) return false;
    if (typeof element.checkVisibility === "function") {
      return element.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
        contentVisibilityAuto: true,
      });
    }
    if (getComputedStyle(element).visibility !== "visible") return false;
    for (
      let current = element, depth = 0;
      current;
      current = current.parentElement, depth++
    ) {
      if (depth >= 64) {
        truncated = true;
        return false;
      }
      const style = getComputedStyle(current);
      if (style.opacity === "0" || style.contentVisibility === "hidden")
        return false;
    }
    return true;
  }

  function headingLabel(element) {
    const nodes = document.createTreeWalker(element);
    let text = "";
    for (
      let node = nodes.nextNode(), scanned = 0;
      node;
      node = nodes.nextNode(), scanned++
    ) {
      if (scanned === maxTextNodes || text.length > maxLabelChars) {
        truncated = true;
        break;
      }
      if (node.nodeType !== Node.TEXT_NODE) continue;
      const parent = node.parentElement;
      if (
        parent.closest("script, style, noscript, textarea, select") ||
        !isRendered(parent)
      )
        continue;
      const remaining = maxLabelChars + 1 - text.length;
      text += node.data.slice(0, remaining);
    }
    return boundedText(text, maxLabelChars);
  }

  const title = boundedText(document.title, 256);
  remainingChars -= title.length;
  const root = document.body;
  if (root) {
    const nodes = document.createTreeWalker(root);
    for (
      let node = nodes.nextNode(), scanned = 0;
      node;
      node = nodes.nextNode(), scanned++
    ) {
      if (
        scanned === maxNodes ||
        headings.length + landmarks.length === maxItems
      ) {
        truncated = true;
        break;
      }
      if (
        node.nodeType !== Node.ELEMENT_NODE ||
        node.namespaceURI !== "http://www.w3.org/1999/xhtml"
      )
        continue;
      const tag = node.localName;
      const role = node
        .getAttribute("role")
        ?.slice(0, 64)
        .trim()
        .split(/\s+/, 1)[0];
      const nativeHeading = /^h[1-6]$/.test(tag);
      const landmark = role
        ? landmarkRoles.has(role)
          ? role
          : undefined
        : nativeLandmarks.get(tag);
      if (
        (!nativeHeading && role !== "heading" && !landmark) ||
        !isRendered(node)
      )
        continue;

      const label = boundedText(
        node.getAttribute("aria-label") ?? "",
        maxLabelChars,
      );
      if (role === "heading" || (nativeHeading && !role)) {
        const level = node.getAttribute("aria-level");
        const defaultLevel = nativeHeading ? Number(tag[1]) : 2;
        const text = label || headingLabel(node);
        headings.push({
          level:
            level && /^[1-9][0-9]{0,2}$/.test(level)
              ? Number(level)
              : defaultLevel,
          text,
        });
        remainingChars -= text.length;
      } else if (landmark) {
        if (
          !role &&
          (tag === "form" || tag === "section") &&
          !node.hasAttribute("aria-label") &&
          !node.hasAttribute("aria-labelledby")
        )
          continue;
        if (
          !role &&
          (tag === "header" || tag === "footer") &&
          node.parentElement.closest("article, aside, main, nav, section")
        )
          continue;
        landmarks.push({ role: landmark, label });
        remainingChars -= label.length;
      }
    }
  }

  return { title, headings, landmarks, truncated };
};
