import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  addWishlistProduct, clearRecentlyViewed, getFeaturedProducts, getRecentlyViewed, getRecentlyViewedToken,
  getSearchSuggestions, getTrendingProducts, getWishlist, recordRecentlyViewed,
  removeRecentlyViewed, removeWishlistProduct
} from "../src/api.js";
import { flattenSearchSuggestions, nextSuggestionIndex } from "../src/searchSuggestionModel.js";

test("wishlist, recently viewed, search and highlights use the account-backed API", async () => {
  const oldFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const controller = new AbortController();
    await getWishlist(); await addWishlistProduct(7); await removeWishlistProduct(7);
    await getRecentlyViewed(); await getRecentlyViewedToken(8); await recordRecentlyViewed(8, "a".repeat(43)); await removeRecentlyViewed(8); await clearRecentlyViewed();
    await getSearchSuggestions("tom", { signal: controller.signal }); await getFeaturedProducts(); await getTrendingProducts();
    assert.match(calls[0].url, /\/customer-experience\/wishlist$/);
    assert.equal(calls[1].options.method, "POST");
    assert.equal(calls[2].options.method, "DELETE");
    assert.match(calls[3].url, /\/customer-experience\/recently-viewed$/);
    assert.match(calls[4].url, /\/customer-experience\/recently-viewed\/8\/view-token$/);
    assert.equal(calls[4].options.method, "POST");
    assert.equal(calls[5].options.method, "POST");
    assert.match(calls[5].options.body, /"view_token":"a{43}"/);
    assert.equal(calls[6].options.method, "DELETE");
    assert.equal(calls[7].options.method, "DELETE");
    assert.equal(calls[8].options.signal, controller.signal);
    assert.match(calls[9].url, /\/marketplace\/featured$/);
    assert.match(calls[10].url, /\/marketplace\/trending$/);
    assert.ok(calls.every(call => call.options.credentials === "include"));
  } finally { globalThis.fetch = oldFetch; }
});

test("search suggestions flatten safely and keyboard movement wraps predictably", () => {
  const rows = flattenSearchSuggestions({ products: [{ id: 1, name: "Tomato" }], categories: [{ id: 2, name: "Vegetables" }], farmers: [{ id: 3, name: "Green Farm" }, { id: 4 }] });
  assert.deepEqual(rows.map(row => [row.kind, row.label]), [["product", "Tomato"], ["category", "Vegetables"], ["farmer", "Green Farm"]]);
  assert.equal(nextSuggestionIndex(-1, 1, 3), 0);
  assert.equal(nextSuggestionIndex(2, 1, 3), 0);
  assert.equal(nextSuggestionIndex(0, -1, 3), 2);
  assert.equal(nextSuggestionIndex(0, 1, 0), -1);
});

test("marketplace experience routes and controls retain accessible names and theme tokens", () => {
  const source = name => readFileSync(fileURLToPath(new URL(`../src/${name}`, import.meta.url)), "utf8");
  const app = source("App.jsx");
  const detail = source("ProductDetail.jsx");
  const cards = source("components/ProductCard.jsx");
  const style = source("index.css");
  assert.match(app, /path="\/wishlist"/);
  assert.match(app, /path="\/recently-viewed"/);
  assert.match(detail, /aria-pressed=\{savedIds\.has/);
  assert.match(cards, /aria-label=\{saved \?/);
  assert.match(style, /prefers-reduced-motion:reduce/);
  assert.match(style, /var\(--surface-elevated\)/);
  assert.match(source("WishlistContext.jsx"), /getWishlist\(\)/);
  assert.doesNotMatch(source("WishlistContext.jsx"), /localStorage/);
});
