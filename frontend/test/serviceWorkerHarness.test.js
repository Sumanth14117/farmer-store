import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const SOURCE = readFileSync(fileURLToPath(new URL("../public/sw.js", import.meta.url)), "utf8");
const PUSH_TARGETS = readFileSync(fileURLToPath(new URL("../public/pushTargets.js", import.meta.url)), "utf8");
const ORIGIN = "https://app.test";

function buildHarness(fetchImpl) {
  const stores = new Map();
  const listeners = {};
  const posted = [];
  const notifications = [];
  const navigated = [];
  let skipWaitingCalls = 0;

  const cacheFor = (map) => ({
    async addAll(urls) { for (const url of urls) map.set(String(url), new Response("shell", { headers: { "Cache-Control": "public" } })); },
    async put(key, response) { map.set(String(key.url || key), response); },
    async match(key) { return map.get(String(key.url || key)); },
  });

  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      return cacheFor(stores.get(name));
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
  };

  const self = {
    location: { origin: ORIGIN },
    addEventListener(type, fn) { listeners[type] = fn; },
    skipWaiting() { skipWaitingCalls += 1; },
    registration: {
      async showNotification(title, options) { notifications.push({ title, options }); },
    },
    clients: {
      async claim() {},
      async matchAll() {
        return [{
          url: `${ORIGIN}/store`,
          postMessage: (message) => posted.push(message),
          async focus() { return { async navigate(target) { navigated.push(target); } }; },
        }];
      },
      async openWindow(target) { navigated.push(target); },
    },
  };

  const context = vm.createContext({
    self, caches, fetch: fetchImpl, Headers, Response, URL, console,
    // The real shared destination rules are loaded into the same worker scope.
    importScripts: () => {},
  });
  vm.runInContext(PUSH_TARGETS, context, { filename: "pushTargets.js" });
  vm.runInContext(SOURCE, context, { filename: "sw.js" });

  let installPromise;
  listeners.install({ waitUntil(promise) { installPromise = promise; } });

  return {
    listeners,
    stores,
    posted,
    notifications,
    navigated,
    async push(payload) {
      let promise;
      listeners.push({ data: { json: () => payload }, waitUntil(p) { promise = p; } });
      await promise;
    },
    async click(data) {
      let promise;
      listeners.notificationclick({ notification: { data, close() {} }, waitUntil(p) { promise = p; } });
      await promise;
    },
    get skipWaitingCalls() { return skipWaitingCalls; },
    async install() { await installPromise; },
    async activate() {
      let promise;
      listeners.activate({ waitUntil(p) { promise = p; } });
      await promise;
    },
    async fetch(request) {
      let respond;
      listeners.fetch({ request, respondWith(promise) { respond = promise; } });
      return respond ? await respond : null;
    },
  };
}

function request(path, { mode = "cors", authorization = null } = {}) {
  return {
    url: `${ORIGIN}${path}`,
    method: "GET",
    mode,
    headers: { get: (name) => (name.toLowerCase() === "authorization" ? authorization : null) },
  };
}

function json(body, cacheControl = "public, max-age=60") {
  return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", "Cache-Control": cacheControl } });
}

test("first install waits and activate removes old caches", async () => {
  const harness = buildHarness(async () => json({ ok: true }));
  await harness.install();
  assert.equal(harness.skipWaitingCalls, 0, "install must not skipWaiting");
  harness.stores.set("farmer-store-shell-old", new Map());
  await harness.activate();
  assert.equal(harness.stores.has("farmer-store-shell-old"), false, "obsolete cache removed");
});

test("activation removes stale v1 caches and cached auth pages are never served by the current worker", async () => {
  const harness = buildHarness(async () => { throw new Error("offline"); });
  await harness.install();
  harness.stores.set("farmer-store-shell-v1", new Map([
    [`${ORIGIN}/auth/google-relay`, new Response("stale relay page", { headers: { "Cache-Control": "public" } })],
    [`${ORIGIN}/auth/callback?google=success`, new Response("stale callback page", { headers: { "Cache-Control": "public" } })],
  ]));
  harness.stores.set("farmer-store-assets-v1", new Map());
  harness.stores.set("farmer-store-public-api-v1", new Map());
  await harness.activate();
  for (const oldCache of ["farmer-store-shell-v1", "farmer-store-assets-v1", "farmer-store-public-api-v1"]) {
    assert.equal(harness.stores.has(oldCache), false, `${oldCache} must be deleted on activation`);
  }
  for (const authPath of ["/auth/google-relay", "/auth/callback?google=success"]) {
    const response = await harness.fetch(request(authPath, { mode: "navigate" }));
    assert.equal(response, null, `${authPath} must bypass the v2 worker and never fall back to a cached auth page`);
  }
  for (const [name, store] of harness.stores) {
    for (const key of store.keys()) {
      assert.equal(key.includes("/auth/"), false, `${name} must not contain cached authentication routes: ${key}`);
    }
  }
});

test("public catalogue responses are cached and stale fallback is marked", async () => {
  let online = true;
  const harness = buildHarness(async () => {
    if (!online) throw new Error("offline");
    return json({ products: [{ id: 1 }] });
  });
  await harness.install();
  const first = await harness.fetch(request("/api/products"));
  assert.equal(first.ok, true);
  assert.equal(first.headers.get("X-Farmer-Store-Cache"), null, "network response is not marked stale");

  online = false;
  const fallback = await harness.fetch(request("/api/products"));
  assert.equal(fallback.ok, true);
  assert.equal(fallback.headers.get("X-Farmer-Store-Cache"), "stale");
  assert.equal(harness.posted.at(-1).type, "FARMER_STORE_STALE_CACHE");
});

test("private farmer product routes never enter the public cache", async () => {
  const harness = buildHarness(async () => json({ products: [{ moderation_reason: "private" }] }));
  await harness.install();
  await harness.fetch(request("/api/products/mine"));
  await harness.fetch(request("/api/products/mine/12"));
  await harness.fetch(request("/api/products/mine", { authorization: "Bearer token" }));
  const publicCache = harness.stores.get("farmer-store-public-api-v2");
  assert.equal(publicCache?.size || 0, 0, "no private farmer response was cached");
});

test("API image URLs and no-store responses are not cached", async () => {
  const harness = buildHarness(async (req) => {
    if (String(req.url).includes("product-images")) return new Response("image", { headers: { "Cache-Control": "no-store" } });
    return json({ id: 2 }, "no-store");
  });
  await harness.install();
  await harness.fetch(request("/api/product-images/abc.webp"));
  await harness.fetch(request("/api/products/2"));
  const assetCache = harness.stores.get("farmer-store-assets-v2");
  const apiCache = harness.stores.get("farmer-store-public-api-v2");
  assert.equal(assetCache?.has(`${ORIGIN}/api/product-images/abc.webp`) || false, false, "API image not in asset cache");
  assert.equal(apiCache?.has(`${ORIGIN}/api/products/2`) || false, false, "no-store API response not cached");
});

test("ordinary public static assets are cached and used offline", async () => {
  let online = true;
  const harness = buildHarness(async () => {
    if (!online) throw new Error("offline");
    return new Response("body", { headers: { "Cache-Control": "public" } });
  });
  await harness.install();
  await harness.fetch(request("/assets/index-abc.js"));
  online = false;
  const cached = await harness.fetch(request("/assets/index-abc.js"));
  assert.ok(cached, "cached static asset returned while offline");
  assert.equal(await cached.text(), "body");
});

test("push payloads open only role-approved application paths", async () => {
  const harness = buildHarness(async () => json({ ok: true }));
  await harness.install();
  await harness.push({ title: "Order update", body: "Body", url: "https://evil.test/orders/7", audience: "customer", orderId: 7 });
  assert.equal(harness.notifications.at(-1).options.data.url, "/orders/7", "an external destination is replaced by the order path");

  await harness.push({ title: "New order", body: "Body", url: "/admin/orders", audience: "farmer", orderId: 9 });
  assert.equal(harness.notifications.at(-1).options.data.url, "/farmer/orders", "a role mismatch cannot send a farmer to the admin view");

  await harness.push({ title: "Admin notice", body: "Body", url: "//evil.test/admin", audience: "admin", orderId: null });
  assert.equal(harness.notifications.at(-1).options.data.url, "/admin/orders");
});

test("notification clicks navigate only to approved same-origin paths", async () => {
  const harness = buildHarness(async () => json({ ok: true }));
  await harness.install();
  await harness.click({ url: "/farmer/orders", audience: "farmer" });
  assert.deepEqual(harness.navigated, ["/farmer/orders"]);
  harness.navigated.length = 0;
  await harness.click({ url: "https://evil.test/orders/1", audience: "customer" });
  assert.deepEqual(harness.navigated, ["/notifications"], "an unapproved stored URL falls back to the safe page");
});

test("navigation falls back to the cached shell when the network fails", async () => {
  const harness = buildHarness(async () => { throw new Error("offline"); });
  await harness.install();
  const response = await harness.fetch(request("/store", { mode: "navigate" }));
  assert.ok(response, "navigation fallback returned");
  assert.equal(response.headers.get("X-Farmer-Store-Cache"), "stale");
});

test("a failed uncached asset fetch returns a valid error Response, never null", async () => {
  const harness = buildHarness(async () => { throw new Error("connection refused"); });
  await harness.install();
  const response = await harness.fetch(request("/assets/missing-abc.js"));
  assert.ok(response instanceof Response, "respondWith must receive a Response object");
  assert.equal(response.type, "error");
  assert.equal(response.ok, false);
});

test("a failed navigation with no cached shell returns a valid error Response", async () => {
  const harness = buildHarness(async () => { throw new Error("connection refused"); });
  await harness.install();
  harness.stores.delete("farmer-store-shell-v2");
  const response = await harness.fetch(request("/store", { mode: "navigate" }));
  assert.ok(response instanceof Response);
  assert.equal(response.type, "error");
});

test("authentication navigation routes bypass the worker and never enter Cache Storage", async () => {
  let fetched = 0;
  const harness = buildHarness(async () => {
    fetched += 1;
    return new Response("auth page", { headers: { "Cache-Control": "public, max-age=0, must-revalidate" } });
  });
  await harness.install();
  const paths = ["/auth/google-relay", "/auth/callback", "/auth/google/start", "/login", "/signup", "/verify-email", "/forgot-password", "/reset-password", "/account-security"];
  for (const path of paths) {
    const response = await harness.fetch(request(path, { mode: "navigate" }));
    assert.equal(response, null, `${path} must bypass the service worker`);
    for (const [name, store] of harness.stores) {
      assert.equal(store.has(`${ORIGIN}${path}`), false, `${path} must not enter ${name}`);
      assert.equal(store.has(path), false, `${path} must not enter ${name}`);
    }
  }
  assert.equal(fetched, 0, "the worker must not fetch or cache authentication navigations");
});

test("URLs with OAuth-sensitive query parameters bypass the worker and never enter Cache Storage", async () => {
  let fetched = 0;
  const harness = buildHarness(async () => {
    fetched += 1;
    return new Response("sensitive", { headers: { "Cache-Control": "public, max-age=3600" } });
  });
  await harness.install();
  const cases = [
    ["/store?code=test-code&state=test-state", "navigate"],
    ["/auth/google-relay?code=test-code&state=test-state", "navigate"],
    ["/assets/index-abc.js?code=test-code", "cors"],
    ["/api/products?state=test-state", "cors"],
    ["/?error=access_denied", "navigate"],
  ];
  for (const [path, mode] of cases) {
    const response = await harness.fetch(request(path, { mode }));
    assert.equal(response, null, `${path} must bypass the service worker`);
    for (const [name, store] of harness.stores) {
      assert.equal(store.has(`${ORIGIN}${path}`), false, `${path} must not enter ${name}`);
      for (const key of store.keys()) assert.equal(/[?&](code|state|error)=/.test(key), false, `${name} must not contain OAuth query data: ${key}`);
    }
  }
  assert.equal(fetched, 0, "the worker must not fetch or cache OAuth-sensitive URLs");
});

test("development server resources are never intercepted or cached", async () => {
  let fetched = 0;
  const harness = buildHarness(async () => {
    fetched += 1;
    return new Response("module", { headers: { "Cache-Control": "no-cache" } });
  });
  await harness.install();
  for (const path of ["/@vite/client", "/@react-refresh", "/src/main.jsx", "/src/api.js", "/node_modules/.vite/deps/react.js"]) {
    const response = await harness.fetch(request(path));
    assert.equal(response, null, `${path} must bypass the service worker`);
  }
  assert.equal(fetched, 0, "the worker must not fetch or cache development resources");
  assert.equal(harness.stores.get("farmer-store-assets-v2")?.size || 0, 0);
});
