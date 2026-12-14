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

// --- Asset hashing --------------------------------------------------------
// Must stay in sync with scripts/generate-sw-manifest.js: text assets are
// hashed with CRLF normalized to LF, and the hash is the first 12 hex digits
// of SHA-256.
const TEXT_ASSET_EXTENSIONS = new Set([".css", ".html", ".js", ".json", ".svg"]);
const CR = 0x0d;
const LF = 0x0a;

function isTextAsset(pathname) {
  const lastDot = pathname.lastIndexOf(".");
  return lastDot > pathname.lastIndexOf("/") && TEXT_ASSET_EXTENSIONS.has(pathname.slice(lastDot).toLowerCase());
}

function normalizeLineEndings(bytes) {
  const normalized = new Uint8Array(bytes.length);
  let length = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === CR && bytes[index + 1] === LF) {
      continue;
    }
    normalized[length] = bytes[index];
    length += 1;
  }
  return normalized.subarray(0, length);
}

async function computeAssetHash(pathname, body) {
  const bytes = new Uint8Array(body);
  const digest = await crypto.subtle.digest("SHA-256", isTextAsset(pathname) ? normalizeLineEndings(bytes) : bytes);
  return Array.from(new Uint8Array(digest).subarray(0, 6), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Returns a copy of a network response labelled with the hash of its actual
 * body. The label is computed rather than copied from the manifest so that a
 * stale response (e.g. served by a CDN edge right after a deploy) is never
 * mistaken for the expected version and carried over to later releases.
 */
async function toCacheableResponse(pathname, response) {
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  headers.set(ASSET_HASH_HEADER, await computeAssetHash(pathname, body));
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

function isCacheableNetworkResponse(response) {
  return response.ok && !response.redirected;
}

function hasExpectedHash(response, expectedHash) {
  return Boolean(response && expectedHash && response.headers.get(ASSET_HASH_HEADER) === expectedHash);
}

// --- Install --------------------------------------------------------------

/** Runs `worker` over `items` with at most `concurrency` calls in flight and returns results in input order. */
async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Opens the caches of previous releases, newest first. Failures only disable reuse. */
async function openPreviousReleaseCaches() {
  if (ASSET_HASHES.size === 0) {
    return [];
  }

  try {
    const keys = await caches.keys();
    const previousKeys = keys.filter((key) => key.startsWith(RELEASE_CACHE_PREFIX) && key !== CACHE_NAME).reverse();
    const opened = await Promise.allSettled(previousKeys.map((key) => caches.open(key)));
    return opened.filter((result) => result.status === "fulfilled").map((result) => result.value);
  } catch {
    return [];
  }
}

async function matchQuietly(cache, pathname) {
  try {
    return await cache.match(pathname);
  } catch {
    return undefined;
  }
}

/**
 * Makes sure the current cache holds the expected version of an asset without
 * touching the network. Returns true when the current cache already had it or
 * it was copied over from a previous release cache.
 */
async function reuseCachedAsset(assetPath, cache, previousCaches) {
  const pathname = toNormalizedPathname(assetPath);
  const expectedHash = ASSET_HASHES.get(pathname);
  if (!expectedHash) {
    return false;
  }

  if (hasExpectedHash(await matchQuietly(cache, pathname), expectedHash)) {
    return true;
  }

  for (const previousCache of previousCaches) {
    const previous = await matchQuietly(previousCache, pathname);
    if (hasExpectedHash(previous, expectedHash)) {
      try {
        await cache.put(pathname, previous);
        return true;
      } catch {
        return false;
      }
    }
  }

  return false;
}

/** Fetches one asset into the cache. Returns false on failure instead of throwing (Issue #15). */
async function cacheAssetFromNetwork(assetPath, cache) {
  const pathname = toNormalizedPathname(assetPath);
  try {
    const response = await fetch(assetPath, { cache: "no-cache" });
    if (!isCacheableNetworkResponse(response)) {
      return false;
    }
    await cache.put(pathname, await toCacheableResponse(pathname, response));
    return true;
  } catch {
    return false;
  }
}

async function populateReleaseCache() {
  const cache = await caches.open(CACHE_NAME);
  const previousCaches = await openPreviousReleaseCaches();

  // 1. Carry over unchanged precache assets from previous releases.
  const reused = await mapWithConcurrency(PRECACHE_ASSETS, INSTALL_FETCH_CONCURRENCY, (assetPath) =>
    reuseCachedAsset(assetPath, cache, previousCaches)
  );

  // 2. Fetch only new or changed assets, with bounded concurrency.
  const missingAssets = PRECACHE_ASSETS.filter((_, index) => !reused[index]);
  const fetched = await mapWithConcurrency(missingAssets, INSTALL_FETCH_CONCURRENCY, (assetPath) =>
    cacheAssetFromNetwork(assetPath, cache)
  );
  const failedAssets = missingAssets.filter((_, index) => !fetched[index]);
  if (failedAssets.length > 0) {
    // Failed assets are fetched and backfilled on demand by the fetch handler.
    console.warn(`Failed to cache ${failedAssets.length} asset(s) during service worker install:`, failedAssets);
  }

  // 3. Keep on-demand assets (e.g. /currencies/ icons) that were already
  //    cached and are unchanged; the rest are fetched when first requested.
  if (previousCaches.length > 0) {
    await mapWithConcurrency(ON_DEMAND_ASSETS, INSTALL_FETCH_CONCURRENCY, (assetPath) =>
      reuseCachedAsset(assetPath, cache, previousCaches)
    );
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
        if (isCacheableNetworkResponse(networkResponse)) {
          ev.waitUntil(
            toCacheableResponse(cacheKey, networkResponse.clone())
              .then((response) => cache.put(cacheKey, response))
              .catch(() => {})
          );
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
