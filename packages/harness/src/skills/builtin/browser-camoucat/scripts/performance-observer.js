() => {
  const maxResources = 60;
  const initiatorTypes = new Set([
    "audio",
    "beacon",
    "body",
    "css",
    "embed",
    "fetch",
    "frame",
    "iframe",
    "image",
    "img",
    "input",
    "link",
    "navigation",
    "object",
    "ping",
    "script",
    "track",
    "video",
    "xmlhttprequest",
  ]);
  const navigationTypes = new Set([
    "navigate",
    "reload",
    "back_forward",
    "prerender",
  ]);

  function numeric(value) {
    return Number.isFinite(value) &&
      value >= 0 &&
      value <= Number.MAX_SAFE_INTEGER
      ? value
      : null;
  }

  function originOnly(value) {
    if (typeof value !== "string" || value.length > 4096) return null;
    try {
      const url = new URL(value);
      if (url.protocol === "http:" || url.protocol === "https:") {
        return url.origin.length <= 256 ? url.origin : null;
      }
    } catch {
      // Timeline names are not necessarily valid URLs.
    }
    return null;
  }

  function readLargestPaint() {
    const Observer = window.PerformanceObserver;
    const type = "largest-contentful-paint";
    if (!Observer?.supportedEntryTypes?.includes(type)) return null;

    // Read the browser's existing buffer without leaving a subscription behind.
    const observer = new Observer(() => {});
    try {
      observer.observe({ type, buffered: true });
      const entry = observer.takeRecords().at(-1);
      return entry
        ? {
            startTime: numeric(entry.startTime),
            size: numeric(entry.size),
            origin: originOnly(entry.url),
          }
        : null;
    } catch {
      return null;
    } finally {
      observer.disconnect();
    }
  }

  function readPerformance() {
    const performance = window.performance;
    const navigation = performance.getEntriesByType("navigation")[0];
    const paints = performance.getEntriesByType("paint");
    const resources = performance.getEntriesByType("resource");
    return {
      origin: originOnly(window.location.href),
      elapsed: numeric(performance.now()),
      navigation: navigation
        ? {
            type: navigationTypes.has(navigation.type) ? navigation.type : null,
            duration: numeric(navigation.duration),
            responseStart: numeric(navigation.responseStart),
            domContentLoadedEventEnd: numeric(
              navigation.domContentLoadedEventEnd,
            ),
            loadEventEnd: numeric(navigation.loadEventEnd),
          }
        : null,
      paint: {
        firstPaint: numeric(
          paints.find((entry) => entry.name === "first-paint")?.startTime,
        ),
        firstContentfulPaint: numeric(
          paints.find((entry) => entry.name === "first-contentful-paint")
            ?.startTime,
        ),
      },
      largestContentfulPaint: readLargestPaint(),
      resourceCount: resources.length,
      resources: resources.slice(-maxResources).map((entry) => ({
        origin: originOnly(entry.name),
        initiatorType: initiatorTypes.has(entry.initiatorType)
          ? entry.initiatorType
          : null,
        startTime: numeric(entry.startTime),
        duration: numeric(entry.duration),
        transferSize: numeric(entry.transferSize),
      })),
      truncated: resources.length > maxResources,
    };
  }

  return readPerformance();
};
