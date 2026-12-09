/* Farmer Store service worker.
 *
 * Cache policy:
 * - Versioned caches. Old caches are deleted on activation.
 * - Navigation: network first, then the cached application shell.
 * - Static same-origin assets: stale-while-revalidate.
 * - Public catalogue reads: network first, then a cached copy for offline use.
 * - Private, authenticated and no-store responses are never cached.
 *
 * A new worker waits until the page sends SKIP_WAITING, so users are not moved
 * to a partially updated application in the middle of an action.
 */
const VERSION = "v1";
const SHELL_CACHE = `farmer-store-shell-${VERSION}`;
const ASSET_CACHE = `farmer-store-assets-${VERSION}`;
const PUBLIC_API_CACHE = `farmer-store-public-api-${VERSION}`;
const KNOWN_CACHES = new Set([SHELL_CACHE, ASSET_CACHE, PUBLIC_API_CACHE]);

const STALE_CACHE_HEADER = "X-Farmer-Store-Cache";
const STALE_CACHE_VALUE = "stale";
const STALE_CACHE_MESSAGE = "FARMER_STORE_STALE_CACHE";

const SHELL_ASSETS = ["/", "/index.html", "/manifest.webmanifest", "/theme-bootstrap.js", "/icons/icon-192.png", "/icons/icon-512.png"];

function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

// Exact public API surface. /api/products/mine and /api/products/mine/<id>
// are private farmer routes and must never match.
function isPublicApiPath(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/api/")) return false;
  if (pathname === "/api/products" || pathname === "/api/products/") return true;
  if (pathname === "/api/products/categories") return true;
  if (pathname.startsWith("/api/marketplace/")) return true;
  return /^\/api\/products\/(\d+)(?:\/reviews)?\/?$/.test(pathname);
}

function isStaticAsset(url) {
  if (!isSameOrigin(url)) return false;
  if (url.pathname.startsWith("/api/")) return false;
  if (/^\/(assets|icons|images)\//.test(url.pathname)) return true;
  return /\.(?:css|js|mjs|png|jpg|jpeg|webp|svg|ico|woff2?|ttf)$/.test(url.pathname);
}

function hasCredentials(request) {
  return Boolean(request.headers.get("authorization"));
}

function isCacheableResponse(response) {
  if (!response || !response.ok) return false;
  const value = String(response.headers.get("cache-control") || "");
  return !/no-store/i.test(value) && !/\bprivate\b/i.test(value);
}

function staleResponse(response) {
  const headers = new Headers(response.headers);
  headers.set(STALE_CACHE_HEADER, STALE_CACHE_VALUE);
  return response.clone().blob().then((body) => new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  }));
}

async function notifyStale() {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of clients) client.postMessage({ type: STALE_CACHE_MESSAGE });
}

self.addEventListener("install", (event) => {
  // Do not skipWaiting here. The new worker waits until the page accepts it.
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => !KNOWN_CACHES.has(key)).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

async function networkFirst(request, cacheName, fallbackToShell) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (isCacheableResponse(response)) cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) {
      await notifyStale();
      return staleResponse(cached);
    }
    if (fallbackToShell) {
      const shell = await caches.open(SHELL_CACHE);
      const fallback = await shell.match("/index.html");
      if (fallback) {
        await notifyStale();
        return staleResponse(fallback);
      }
    }
    throw error;
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (isCacheableResponse(response)) cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);
  if (cached) return cached;
  return network || Response.error();
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const credentialed = hasCredentials(request);

  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request, SHELL_CACHE, true));
    return;
  }

  if (isPublicApiPath(url.pathname) && !credentialed) {
    event.respondWith(networkFirst(request, PUBLIC_API_CACHE, false));
    return;
  }

  if (isStaticAsset(url) && !credentialed) {
    event.respondWith(staleWhileRevalidate(request, ASSET_CACHE));
  }
});
