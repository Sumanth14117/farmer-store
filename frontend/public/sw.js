/* Farmer Store service worker.
 *
 * Cache policy:
 * - Versioned caches. Old caches are deleted on activation.
 * - Navigation: network first, then the cached application shell.
 * - Static same-origin assets: stale-while-revalidate.
 * - Public catalogue reads: network first, then a cached copy for offline use.
 * - Private, authenticated and no-store responses are never cached.
 * - Authentication routes and OAuth-sensitive query URLs always bypass the worker.
 *
 * A new worker waits until the page sends SKIP_WAITING, so users are not moved
 * to a partially updated application in the middle of an action.
 */
importScripts("/pushTargets.js");

const VERSION = "v2";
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

const AUTH_PATHS = new Set([
  "/login",
  "/signup",
  "/verify-email",
  "/forgot-password",
  "/reset-password",
  "/account-security",
]);
const OAUTH_SENSITIVE_QUERY_KEYS = [
  "code", "state", "error", "mfa_challenge", "google-reauth", "oauth_via_proxy",
  "id_token", "access_token", "refresh_token", "challenge", "challengeToken",
];

function isAuthenticationPath(pathname) {
  if (typeof pathname !== "string") return false;
  if (pathname === "/auth" || pathname.startsWith("/auth/")) return true;
  return AUTH_PATHS.has(pathname);
}

function hasOAuthSensitiveQuery(url) {
  if (!url || !url.searchParams) return false;
  return OAUTH_SENSITIVE_QUERY_KEYS.some((key) => url.searchParams.has(key));
}

function isAuthenticationUrl(url) {
  return isAuthenticationPath(url.pathname) || hasOAuthSensitiveQuery(url);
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

// Development-only paths from Vite and its dependency optimizer. They are never
// production assets and must never be intercepted or cached.
function isDevelopmentResource(pathname) {
  return /^\/(?:@vite|@react-refresh|@id|@fs|@framer)(?:\/|$)/.test(pathname) ||
    /^\/(src|node_modules)\//.test(pathname);
}

function isStaticAsset(url) {
  if (!isSameOrigin(url)) return false;
  if (url.pathname.startsWith("/api/")) return false;
  if (isDevelopmentResource(url.pathname)) return false;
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

// M22 push delivery. The payload is intentionally small: a title, a short body,
// a role-derived destination and the audience that produced it. Unknown or
// malformed payloads fall back to a generic order update instead of showing an
// empty notification. The target is validated again here so a payload cannot
// navigate the browser to an external or protocol-relative URL.
function pushTargets() {
  return self.FarmerStorePushTargets;
}

function readPushPayload(event) {
  try {
    const data = event.data ? event.data.json() : null;
    if (!data || typeof data !== "object") return null;
    const audience = pushTargets().audienceOf(data.audience);
    const orderId = Number.isSafeInteger(Number(data.orderId)) && Number(data.orderId) > 0 ? Number(data.orderId) : null;
    const title = typeof data.title === "string" && data.title ? data.title.slice(0, 120) : "Farmer Store update";
    const body = typeof data.body === "string" && data.body ? data.body.slice(0, 300) : "Open Farmer Store to review your order.";
    const url = pushTargets().normalizeTarget(data.url, audience, orderId);
    return { title, body, url, audience, tag: typeof data.tag === "string" ? data.tag.slice(0, 120) : "farmer-store-order" };
  } catch {
    return null;
  }
}

self.addEventListener("push", (event) => {
  const data = readPushPayload(event) || { title: "Farmer Store update", body: "Open Farmer Store to review your order.",     url: "/notifications", audience: "customer", orderId: null, tag: "farmer-store-order" };
  event.waitUntil(self.registration.showNotification(data.title, {
    body: data.body,
    tag: data.tag,
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    data: { url: data.url, audience: data.audience, orderId: data.orderId },
  }));
});

self.addEventListener("notificationclick", (event) => {
  const stored = event.notification?.data;
  // Re-derive the destination from the role, never from the stored string alone.
  const target = pushTargets().normalizeTarget(stored?.url, stored?.audience, stored?.orderId);
  event.notification.close();
  event.waitUntil((async () => {
    const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clientList) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      const focused = await client.focus();
      if (typeof focused?.navigate === "function") await focused.navigate(target);
      return;
    }
    await self.clients.openWindow(target);
  })());
});

async function networkFirst(request, cacheName, fallbackToShell) {
  const url = new URL(request.url);
  if (isAuthenticationUrl(url)) return fetch(request);
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (isCacheableResponse(response)) cache.put(request, response.clone()).catch(() => {});
    return response;
  } catch {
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
    // Return a valid error Response instead of rejecting respondWith.
    return Response.error();
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const url = new URL(request.url);
  if (isAuthenticationUrl(url)) return fetch(request);
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (isCacheableResponse(response)) cache.put(request, response.clone()).catch(() => {});
      return response;
    })
    .catch(() => null);
  if (cached) return cached;
  const response = await network;
  // A failed uncached fetch resolves to null. Never pass null to respondWith.
  return response || Response.error();
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  // Authentication routes and OAuth-sensitive URLs must never be intercepted,
  // cached, or served from the application shell.
  if (isAuthenticationUrl(url)) return;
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
