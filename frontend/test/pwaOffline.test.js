import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CART_STORAGE_KEY,
  cartCount,
  isCacheablePublicApi,
  normalizeCart,
  reconcileCart,
} from "../src/offlineModel.js";
import {
  isValidPushSubscription,
  resolvePushState,
} from "../src/pushModel.js";

const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

test("the web app manifest is valid and installable", () => {
  const manifest = JSON.parse(read("../public/manifest.webmanifest"));
  assert.equal(manifest.name, "Farmer Store");
  assert.equal(manifest.short_name, "Farmer Store");
  assert.equal(manifest.start_url, "/store");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
  const sizes = manifest.icons.map((icon) => icon.sizes);
  assert.ok(sizes.includes("192x192"));
  assert.ok(sizes.includes("512x512"));
  assert.ok(manifest.icons.some((icon) => icon.purpose === "maskable"));
  for (const icon of manifest.icons) {
    assert.match(icon.src, /^\/icons\/.+\.png$/);
    assert.equal(icon.type, "image/png");
    const file = readFileSync(fileURLToPath(new URL(`../public${icon.src}`, import.meta.url)));
    assert.ok(file.length > 1000, `${icon.src} is a real image`);
  }
});

test("index.html links the manifest and installs metadata", () => {
  const html = read("../index.html");
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /rel="apple-touch-icon"/);
  assert.match(html, /viewport-fit=cover/);
});

test("the service worker registers and versions its caches", () => {
  const main = read("../src/main.jsx");
  assert.match(main, /registerServiceWorker/);
  const sw = read("../public/sw.js");
  assert.match(sw, /const VERSION = "v\d+"/);
  assert.match(sw, /farmer-store-shell-\$\{VERSION\}/);
  assert.match(sw, /caches\.keys\(\)/);
  assert.match(sw, /caches\.delete\(key\)/);
  assert.match(sw, /self\.skipWaiting\(\)/);
  assert.match(sw, /match\("\/index\.html"\)/);
});

test("authenticated and private API responses are never cached", () => {
  for (const path of ["/api/orders", "/api/notifications", "/api/auth/me", "/api/admin/products", "/api/farmer/orders", "/api/customer/addresses", "/api/profile"]) {
    assert.equal(isCacheablePublicApi(path), false, `${path} must not be cached`);
  }
  for (const path of ["/api/products", "/api/products/12", "/api/marketplace/featured"]) {
    assert.equal(isCacheablePublicApi(path), true, `${path} is public catalogue data`);
  }
  const sw = read("../public/sw.js");
  assert.match(sw, /function isPublicApiPath/);
  assert.match(sw, /request\.headers\.get\("authorization"\)/);
});

test("cart persists, merges duplicates and removes invalid rows", () => {
  assert.equal(CART_STORAGE_KEY, "cart");
  const cart = normalizeCart([
    { productId: 1, qty: 2, price: 10 },
    { id: 1, qty: 3, price: 10 },
    { productId: "x", qty: 1 },
    { productId: 2, qty: 0 },
    null,
  ]);
  assert.equal(cart.length, 1);
  assert.equal(cart[0].productId, 1);
  assert.equal(cart[0].qty, 5);
});

test("cart normalization sanitizes malformed legacy prices while preserving valid rows", () => {
  const cart = normalizeCart([
    { productId: 1, qty: 2, price: "not-a-number", name: "Bad price" },
    { productId: 2, qty: 1, price: -5, name: "Negative price" },
    { productId: 3, qty: 1, name: "Missing price" },
    { productId: 4, qty: 1, price: 12.5, name: "Valid price" },
    { productId: "bad", qty: 1, price: 10, name: "Bad product" },
  ]);
  assert.equal(cart.length, 4);
  assert.deepEqual(cart.map((item) => item.price), [0, 0, 0, 12.5]);
  assert.equal(cart[3].productId, 4);
});

test("cart normalization converts non-finite legacy prices to zero", () => {
  const cart = normalizeCart([
    { productId: 5, qty: 3, price: Number.NaN, name: "NaN price" },
    { productId: 6, qty: 2, price: Number.POSITIVE_INFINITY, name: "Infinite price" },
    { productId: 7, qty: 4, price: 9.5, name: "Valid price" },
  ]);
  assert.equal(cart.length, 3);
  assert.deepEqual(cart.map((item) => [item.productId, item.qty, item.price]), [
    [5, 3, 0],
    [6, 2, 0],
    [7, 4, 9.5],
  ]);
});

test("cart reconciliation reports a fresh price over a sanitized legacy price", () => {
  const cart = normalizeCart([{ productId: 1, qty: 2, price: "not-a-number", name: "Tomato" }]);
  const result = reconcileCart(cart, {
    1: { id: 1, price: 40, quantity: 5, available: true, approved: true },
  });
  assert.equal(result.cart[0].price, 40);
  assert.ok(result.changed.some((entry) => entry.productId === 1));
});

test("cart reconciliation removes unavailable offers and updates prices", () => {
  const cart = [
    { productId: 1, qty: 2, price: 10, name: "Tomato" },
    { productId: 2, qty: 1, price: 5, name: "Gone" },
    { productId: 3, qty: 9, price: 8, name: "Rice" },
  ];
  const result = reconcileCart(cart, {
    1: { id: 1, price: 12, quantity: 10, available: true, approved: true },
    3: { id: 3, price: 8, quantity: 2, available: true, approved: true },
  });
  assert.equal(result.cart.length, 2);
  assert.equal(result.removed[0].productId, 2);
  assert.equal(result.cart[0].price, 12);
  assert.equal(result.cart[1].qty, 2, "quantity is capped to server stock");
  assert.ok(result.changed.some((entry) => entry.productId === 1));
});

test("an explicitly unavailable offer is removed", () => {
  const result = reconcileCart([{ productId: 4, qty: 1, price: 3, name: "Old" }], { 4: { unavailable: true } });
  assert.equal(result.cart.length, 0);
  assert.equal(result.removed.length, 1);
  assert.equal(cartCount(result.cart), 0);
});

test("push subscriptions are validated and unsupported states are clear", () => {
  assert.equal(isValidPushSubscription({ endpoint: "https://push.example.test/x", keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } }), true);
  assert.equal(isValidPushSubscription({ endpoint: "http://push.example.test/x", keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } }), false);
  assert.equal(isValidPushSubscription({ endpoint: "https://push.example.test/x", keys: { p256dh: "short", auth: "A".repeat(22) } }), false);
  assert.equal(resolvePushState({ supported: false }).status, "unsupported");
  assert.equal(resolvePushState({ supported: true, configured: false }).status, "unconfigured");
  assert.equal(resolvePushState({ supported: true, configured: true, permission: "denied" }).status, "denied");
  assert.equal(resolvePushState({ supported: true, configured: true, permission: "granted", subscribed: true }).status, "subscribed");
});
