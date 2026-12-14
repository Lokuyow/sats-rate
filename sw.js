importScripts("/assets/generated/sw-manifest.js");

const RELEASE_MANIFEST = self.__OSATS_SW_MANIFEST;
const SITE_VERSION = RELEASE_MANIFEST.version;
const RELEASE_REVISION = RELEASE_MANIFEST.revision || SITE_VERSION;
const CACHE_NAME = `osats-release-${SITE_VERSION}-${RELEASE_REVISION}`;
const LEGACY_CACHE_PREFIX = "osats-caches-";
function toNormalizedPathname(pathname) {
  return new URL(pathname, self.location.origin).pathname;
}

const LOCAL_ASSETS = new Set(RELEASE_MANIFEST.assets.map((assetPath) => toNormalizedPathname(assetPath)));
const NAVIGATION_ROUTES = new Map([
  ["/", "/index.html"],
  ["/index.html", "/index.html"],
  ["/currencies", "/currencies/index.html"],
  ["/currencies/", "/currencies/index.html"],
  ["/currencies/index.html", "/currencies/index.html"],
  ["/what-are-zaps", "/what-are-zaps/index.html"],
  ["/what-are-zaps/", "/what-are-zaps/index.html"],
  ["/what-are-zaps/index.html", "/what-are-zaps/index.html"],
].map(([routePath, assetPath]) => [toNormalizedPathname(routePath), toNormalizedPathname(assetPath)]));

function getNavigationAsset(pathname) {
  return NAVIGATION_ROUTES.get(toNormalizedPathname(pathname)) || null;
}

function isLocalAsset(pathname) {
  return LOCAL_ASSETS.has(toNormalizedPathname(pathname));
}

function isManagedCacheName(cacheName) {
  return cacheName.startsWith(LEGACY_CACHE_PREFIX) || cacheName.startsWith("osats-release-");
}

async function hasLegacyCache() {
  const keys = await caches.keys();
  return keys.some((key) => key.startsWith(LEGACY_CACHE_PREFIX));
}

async function populateReleaseCache() {
  const cache = await caches.open(CACHE_NAME);
  // Cache each asset individually so that one failed fetch does not fail the
  // whole install. Assets that fail here are fetched from the network on
  // demand by the fetch handler instead.
  const results = await Promise.allSettled(RELEASE_MANIFEST.assets.map((assetPath) => cache.add(assetPath)));
  const failedAssets = RELEASE_MANIFEST.assets.filter((_, index) => results[index].status === "rejected");
  if (failedAssets.length > 0) {
    console.warn(`Failed to cache ${failedAssets.length} asset(s) during service worker install:`, failedAssets);
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      await populateReleaseCache();
      if (await hasLegacyCache()) {
        await self.skipWaiting();
      }
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => isManagedCacheName(key) && key !== CACHE_NAME).map((key) => caches.delete(key)));
      return self.clients.claim();
    })()
  );
});

self.addEventListener(
  "fetch",
  (ev) =>
    void ev.respondWith(
      (async () => {
        const url = new URL(ev.request.url);
        // Only GET requests may be answered from (or written to) the cache.
        if (url.origin !== location.origin || ev.request.method !== "GET") {
          return fetch(ev.request);
        }

        const cache = await caches.open(CACHE_NAME);
        const cacheKey =
          ev.request.mode === "navigate" ? getNavigationAsset(url.pathname) : isLocalAsset(url.pathname) ? url.pathname : null;

        if (!cacheKey) {
          if (ev.request.mode !== "navigate") {
            return fetch(ev.request);
          }

          try {
            return await fetch(ev.request);
          } catch (error) {
            const fallbackResponse = await cache.match(getNavigationAsset("/"));
            if (fallbackResponse) {
              return fallbackResponse;
            }
            throw error;
          }
        }

        const cacheResponse = await cache.match(cacheKey);
        if (cacheResponse) {
          return cacheResponse;
        }

        // Backfill assets that were missed during install so they work offline
        // afterwards. Redirected responses are skipped because browsers reject
        // them when reused for navigations.
        const networkResponse = await fetch(ev.request);
        if (networkResponse.ok && !networkResponse.redirected) {
          ev.waitUntil(cache.put(cacheKey, networkResponse.clone()).catch(() => {}));
        }
        return networkResponse;
      })()
    )
);

self.addEventListener("message", (event) => {
  if (event.data === "skipWaiting" || (event.data && event.data.type === "SKIP_WAITING")) {
    self.skipWaiting();
  }

  if (event.data === "CHECK_UPDATE_STATUS") {
    if (self.registration.waiting) {
      event.source.postMessage({ type: "NEW_VERSION_INSTALLED" });
    } else if (self.registration.installing) {
      const worker = self.registration.installing;
      worker.addEventListener("statechange", () => {
        if (worker.state === "installed") {
          event.source.postMessage({ type: "NEW_VERSION_INSTALLED" });
        }
      });
    } else {
      event.source.postMessage({ type: "NO_UPDATE_FOUND" });
    }
  }

  if ((event.data && event.data.type === "GET_VERSION") || (event.data && event.data.action === "getVersion")) {
    event.ports[0].postMessage({ version: SITE_VERSION });
  }
});
