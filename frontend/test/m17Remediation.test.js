import test from "node:test";
import assert from "node:assert/strict";
import { OFFLINE_CHECKOUT_ERROR, offlineCheckoutError } from "../src/checkoutOnline.js";
import {
  GUEST_CART_KEY,
  LEGACY_CART_KEY,
  STALE_CACHE_HEADER,
  STALE_CACHE_VALUE,
  cartStorageKey,
  isCacheableResponse,
  isPublicApiPath,
  isStaleCacheResponse,
  isStaticAssetPath,
  offlineNoticeState,
  readCartFrom,
  safeLocalStorage,
  writeCartTo,
} from "../src/offlineModel.js";
import { resolvePushState } from "../src/pushModel.js";
import { activeServiceWorkerRegistration } from "../src/pushNotifications.js";
import { applyServiceWorkerUpdate, watchForServiceWorkerUpdate } from "../src/pwa.js";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    dump: () => Object.fromEntries(data),
  };
}

test("A1 checkout submit guard rejects offline and allows online", () => {
  assert.equal(offlineCheckoutError(false), OFFLINE_CHECKOUT_ERROR);
  assert.equal(offlineCheckoutError(true), "");
});

test("A2 public API allowlist uses exact segments and excludes farmer routes", () => {
  for (const path of [
    "/api/products",
    "/api/products/categories",
    "/api/products/12",
    "/api/products/12/reviews",
    "/api/marketplace/featured",
    "/api/marketplace/price-comparison",
  ]) assert.equal(isPublicApiPath(path), true, `${path} is public`);

  for (const path of [
    "/api/products/mine",
    "/api/products/mine/12",
    "/api/products/farmer",
    "/api/products/12/private",
    "/api/orders",
    "/api/notifications",
    "/api/auth/me",
    "/api/admin/products",
    "/api/farmer/orders",
    "/api/customer/addresses",
    "/api/profile",
  ]) assert.equal(isPublicApiPath(path), false, `${path} is private`);
});

test("A4/A5 stale detection and no-store handling", () => {
  assert.equal(isCacheableResponse({ ok: true, headers: { get: () => "public, max-age=60" } }), true);
  assert.equal(isCacheableResponse({ ok: true, headers: { get: () => "no-store" } }), false);
  assert.equal(isCacheableResponse({ ok: true, headers: { get: () => "private, max-age=60" } }), false);
  assert.equal(isCacheableResponse({ ok: false, headers: { get: () => "public" } }), false);
  const stale = { headers: { get: (name) => name === STALE_CACHE_HEADER ? STALE_CACHE_VALUE : null } };
  assert.equal(isStaleCacheResponse(stale), true);
  assert.equal(isStaleCacheResponse({ headers: { get: () => null } }), false);
});

test("A5 API image URLs are never static assets", () => {
  assert.equal(isStaticAssetPath("/api/product-images/abc.webp"), false);
  assert.equal(isStaticAssetPath("/api/products/12"), false);
  assert.equal(isStaticAssetPath("/icons/icon-192.png"), true);
  assert.equal(isStaticAssetPath("/assets/index.js"), true);
  assert.equal(isStaticAssetPath("/images/mango.svg"), true);
});

test("A4 stale notice shows when the server is unreachable but the browser is online", () => {
  assert.equal(offlineNoticeState({ online: false, stale: false }).visible, true);
  assert.equal(offlineNoticeState({ online: true, stale: true }).visible, true);
  assert.match(offlineNoticeState({ online: true, stale: true }).message, /server could not be reached/i);
  assert.equal(offlineNoticeState({ online: true, stale: false }).visible, false);
});

test("A6 cart keys isolate guests and accounts, and a legacy cart becomes the guest cart", () => {
  assert.equal(cartStorageKey(null), GUEST_CART_KEY);
  assert.equal(cartStorageKey(undefined), GUEST_CART_KEY);
  assert.equal(cartStorageKey(7), "cart:user:7");

  const storage = memoryStorage({
    [LEGACY_CART_KEY]: JSON.stringify([{ productId: 1, qty: 2, name: "Mango" }]),
  });
  assert.equal(readCartFrom(storage, GUEST_CART_KEY).length, 1, "legacy guest cart is read");

  writeCartTo(storage, cartStorageKey(7), [{ productId: 5, qty: 3, name: "Rice" }]);
  writeCartTo(storage, cartStorageKey(8), [{ productId: 6, qty: 1, name: "Onion" }]);
  assert.deepEqual(readCartFrom(storage, cartStorageKey(7)).map((i) => i.productId), [5]);
  assert.deepEqual(readCartFrom(storage, cartStorageKey(8)).map((i) => i.productId), [6]);
  assert.deepEqual(readCartFrom(storage, GUEST_CART_KEY).map((i) => i.productId), [1]);
  assert.deepEqual(readCartFrom(null, GUEST_CART_KEY), [], "unavailable storage reads as an empty cart");
  assert.equal(writeCartTo(null, GUEST_CART_KEY, []), false, "unavailable storage does not crash a cart write");
});

test("A6 blocked localStorage does not crash the app", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() { throw new Error("localStorage unavailable"); },
  });
  try {
    assert.equal(safeLocalStorage(), null);
    assert.deepEqual(readCartFrom(safeLocalStorage(), GUEST_CART_KEY), []);
    assert.equal(writeCartTo(safeLocalStorage(), GUEST_CART_KEY, []), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
});

test("A7 missing service worker produces an unavailable state quickly", async () => {
  assert.equal(resolvePushState({ supported: true, configured: true, permission: "granted", workerReady: false }).status, "no_worker");
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { serviceWorker: {} }, configurable: true });
  try {
    assert.equal(await activeServiceWorkerRegistration(20), null);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete globalThis.navigator;
  }
});

test("A11 update cleanup removes the exact listeners it added", () => {
  const listeners = new Map();
  const registration = {
    waiting: null,
    installing: null,
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  let updates = 0;
  const stop = watchForServiceWorkerUpdate(registration, () => { updates += 1; });
  registration.waiting = { postMessage: () => {} };
  let stateChange = null;
  registration.installing = { addEventListener: (_type, fn) => { stateChange = fn; } };
  listeners.get("updatefound")();
  stateChange();
  assert.equal(updates, 1);
  stop();
  assert.equal(listeners.has("updatefound"), false, "updatefound listener removed");
});

test("A3 update activation is sent only when a waiting worker exists", () => {
  const messages = [];
  assert.equal(applyServiceWorkerUpdate({ waiting: null }), false);
  assert.equal(applyServiceWorkerUpdate({ waiting: { postMessage: (m) => messages.push(m) } }), true);
  assert.deepEqual(messages, [{ type: "SKIP_WAITING" }]);
});
