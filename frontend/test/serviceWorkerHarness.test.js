import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const SOURCE = readFileSync(fileURLToPath(new URL("../public/sw.js", import.meta.url)), "utf8");
const ORIGIN = "https://app.test";

function buildHarness(fetchImpl) {
  const stores = new Map();
  const listeners = {};
  const posted = [];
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
    clients: {
      async claim() {},
      async matchAll() { return [{ postMessage: (message) => posted.push(message) }]; },
    },
  };

  const context = vm.createContext({ self, caches, fetch: fetchImpl, Headers, Response, URL, console });
  vm.runInContext(SOURCE, context, { filename: "sw.js" });

  let installPromise;
  listeners.install({ waitUntil(promise) { installPromise = promise; } });

  return {
    listeners,
    stores,
    posted,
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
  const publicCache = harness.stores.get("farmer-store-public-api-v1");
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
  const assetCache = harness.stores.get("farmer-store-assets-v1");
  const apiCache = harness.stores.get("farmer-store-public-api-v1");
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

test("navigation falls back to the cached shell when the network fails", async () => {
  const harness = buildHarness(async () => { throw new Error("offline"); });
  await harness.install();
  const response = await harness.fetch(request("/store", { mode: "navigate" }));
  assert.ok(response, "navigation fallback returned");
  assert.equal(response.headers.get("X-Farmer-Store-Cache"), "stale");
});
