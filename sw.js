importScripts("/assets/generated/sw-manifest.js");

const RELEASE_MANIFEST = self.__OSATS_SW_MANIFEST;
const SITE_VERSION = RELEASE_MANIFEST.version;
const RELEASE_REVISION = RELEASE_MANIFEST.revision || SITE_VERSION;
const RELEASE_CACHE_PREFIX = "osats-release-";
const CACHE_NAME = `${RELEASE_CACHE_PREFIX}${SITE_VERSION}-${RELEASE_REVISION}`;
const LEGACY_CACHE_PREFIX = "osats-caches-";
const ASSET_HASH_HEADER = "x-osats-asset-hash";
const INSTALL_FETCH_CONCURRENCY = 6;

function toNormalizedPathname(pathname) {
  return new URL(pathname, self.location.origin).pathname;
}

const PRECACHE_ASSETS = Array.isArray(RELEASE_MANIFEST.assets) ? RELEASE_MANIFEST.assets : [];
const ON_DEMAND_ASSETS = Array.isArray(RELEASE_MANIFEST.onDemandAssets) ? RELEASE_MANIFEST.onDemandAssets : [];
const ASSET_HASHES = new Map(
  Object.entries(RELEASE_MANIFEST.assetHashes || {}).map(([assetPath, hash]) => [toNormalizedPathname(assetPath), hash])
);
const LOCAL_ASSETS = new Set([...PRECACHE_ASSETS, ...ON_DEMAND_ASSETS].map((assetPath) => toNormalizedPathname(assetPath)));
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
  return cacheName.startsWith(LEGACY_CACHE_PREFIX) || cacheName.startsWith(RELEASE_CACHE_PREFIX);
}

async function hasLegacyCache() {
  const keys = await caches.keys();
  return keys.some((key) => key.startsWith(LEGACY_CACHE_PREFIX));
}

function withAssetHashHeader(response, hash) {
  if (!hash) {
    return response;
  }

  const headers = [];
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() !== ASSET_HASH_HEADER) {
      headers.push([key, value]);
    }
  }
  headers.push([ASSET_HASH_HEADER, hash]);

  const body = response.status === 204 || response.status === 205 || response.status === 304 ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function runWithConcurrency(items, concurrency, worker) {
  if (items.length === 0) {
    return;
  }

  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      await worker(items[currentIndex], currentIndex);
    }
  });

  await Promise.all(runners);
}

async function openOldReleaseCaches() {
  if (ASSET_HASHES.size === 0) {
    return [];
  }

  try {
    const keys = await caches.keys();
    const oldKeys = keys.filter((key) => key.startsWith(RELEASE_CACHE_PREFIX) && key !== CACHE_NAME).reverse();
    const opened = await Promise.allSettled(oldKeys.map((key) => caches.open(key)));
    return opened.filter((result) => result.status === "fulfilled").map((result) => result.value);
  } catch {
    return [];
  }
}

function isReusableResponse(response, expectedHash) {
  return Boolean(
    response &&
      response.ok &&
      !response.redirected &&
      response.headers &&
      response.headers.get(ASSET_HASH_HEADER) === expectedHash
  );
}

async function findReusableResponse(normalizedPath, expectedHash, currentCache, oldCaches) {
  if (!expectedHash) {
    return null;
  }

  try {
    const currentMatch = await currentCache.match(normalizedPath);
    if (isReusableResponse(currentMatch, expectedHash)) {
      return { response: currentMatch, alreadyInCurrentCache: true };
    }
  } catch {
    // Ignore read errors on current cache and check older caches.
  }

  for (const oldCache of oldCaches) {
    try {
      const oldMatch = await oldCache.match(normalizedPath);
      if (isReusableResponse(oldMatch, expectedHash)) {
        return { response: oldMatch, alreadyInCurrentCache: false };
      }
    } catch {
      // Ignore read errors on one old cache and continue searching.
    }
  }

  return null;
}

async function populateReleaseCache() {
  const cache = await caches.open(CACHE_NAME);
  const oldCaches = await openOldReleaseCaches();

  const needsFetch = new Array(PRECACHE_ASSETS.length).fill(false);

  // Reuse unchanged assets from the current or previous release caches
  // before hitting the network.
  await runWithConcurrency(PRECACHE_ASSETS, INSTALL_FETCH_CONCURRENCY, async (assetPath, index) => {
    const normalizedPath = toNormalizedPathname(assetPath);
    const expectedHash = ASSET_HASHES.get(normalizedPath);
    const reusable = await findReusableResponse(normalizedPath, expectedHash, cache, oldCaches);

    if (reusable) {
      if (reusable.alreadyInCurrentCache) {
        return;
      }

      try {
        await cache.put(normalizedPath, reusable.response);
        return;
      } catch {
        // Fall back to network fetch if transferring the cached response fails.
      }
    }

    needsFetch[index] = true;
  });

  const fetchTargets = [];
  for (let index = 0; index < PRECACHE_ASSETS.length; index += 1) {
    if (needsFetch[index]) {
      fetchTargets.push({ assetPath: PRECACHE_ASSETS[index], index });
    }
  }

  // Cache each missing or updated asset individually with bounded concurrency
  // so one failed fetch does not fail the whole install (Issue #15).
  const failed = new Array(PRECACHE_ASSETS.length).fill(false);
  await runWithConcurrency(fetchTargets, INSTALL_FETCH_CONCURRENCY, async ({ assetPath, index }) => {
    const normalizedPath = toNormalizedPathname(assetPath);
    const expectedHash = ASSET_HASHES.get(normalizedPath);

    try {
      const response = await fetch(assetPath, { cache: "no-cache" });
      if (!response.ok) {
        throw new TypeError(`Request failed: ${response.status}`);
      }
      await cache.put(normalizedPath, withAssetHashHeader(response, expectedHash));
    } catch {
      failed[index] = true;
    }
  });

  const failedAssets = PRECACHE_ASSETS.filter((_, index) => failed[index]);
  if (failedAssets.length > 0) {
    console.warn(`Failed to cache ${failedAssets.length} asset(s) during service worker install:`, failedAssets);
  }

  // Carry over already-cached on-demand assets whose hash is unchanged so
  // previously visited /currencies/ icons remain available offline.
  if (oldCaches.length > 0 && ON_DEMAND_ASSETS.length > 0) {
    await runWithConcurrency(ON_DEMAND_ASSETS, INSTALL_FETCH_CONCURRENCY, async (assetPath) => {
      const normalizedPath = toNormalizedPathname(assetPath);
      const expectedHash = ASSET_HASHES.get(normalizedPath);
      if (!expectedHash) {
        return;
      }

      const reusable = await findReusableResponse(normalizedPath, expectedHash, cache, oldCaches);
      if (reusable && !reusable.alreadyInCurrentCache) {
        await cache.put(normalizedPath, reusable.response).catch(() => {});
      }
    });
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

        const cacheKey =
          ev.request.mode === "navigate"
            ? getNavigationAsset(url.pathname)
            : isLocalAsset(url.pathname)
              ? toNormalizedPathname(url.pathname)
              : null;

        if (!cacheKey) {
          if (ev.request.mode !== "navigate") {
            return fetch(ev.request);
          }

          try {
            return await fetch(ev.request);
          } catch (error) {
            const cache = await caches.open(CACHE_NAME);
            const fallbackResponse = await cache.match(getNavigationAsset("/"));
            if (fallbackResponse) {
              return fallbackResponse;
            }
            throw error;
          }
        }

        const cache = await caches.open(CACHE_NAME);
        const cacheResponse = await cache.match(cacheKey);
        if (cacheResponse) {
          return cacheResponse;
        }

        // Backfill assets that were missed during install (or on-demand assets)
        // so they work offline afterwards. Redirected responses are skipped
        // because browsers reject them when reused for navigations.
        const networkResponse = await fetch(ev.request);
        if (networkResponse.ok && !networkResponse.redirected) {
          const responseToCache = withAssetHashHeader(networkResponse.clone(), ASSET_HASHES.get(cacheKey));
          ev.waitUntil(cache.put(cacheKey, responseToCache).catch(() => {}));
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
