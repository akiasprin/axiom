// Axiom Bridge Service Worker — caches ONLY immutable content-hashed assets and static icons.
// Never caches /api/*, SSE streams, HTML documents, manifest, or this script.
const CACHE_NAME = "axiom-bridge-static-v1";
const STATIC_ICON_PATHS = new Set(["/axiom-icon.svg", "/apple-touch-icon.png"]);

function isCacheableAsset(url) {
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith("/assets/")) return true;
  return STATIC_ICON_PATHS.has(url.pathname);
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key.startsWith("axiom-bridge-static-") && key !== CACHE_NAME,
            )
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (!isCacheableAsset(url)) return;

  if (url.pathname.startsWith("/assets/")) {
    // Content-hashed Vite bundles are immutable: cache-first.
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(request).then((cached) => {
          if (cached) return cached;
          return fetch(request).then((response) => {
            if (response.ok && response.type === "basic") {
              cache.put(request, response.clone()).catch(() => {});
            }
            return response;
          });
        }),
      ),
    );
    return;
  }

  // Icons: stale-while-revalidate.
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(request).then((cached) => {
        const network = fetch(request)
          .then((response) => {
            if (response.ok && response.type === "basic") {
              cache.put(request, response.clone()).catch(() => {});
            }
            return response;
          })
          .catch(() => cached);
        return cached || network;
      }),
    ),
  );
});
