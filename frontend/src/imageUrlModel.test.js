import test from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_IMAGE,
  activeGalleryImages,
  cartItemImage,
  isSafeStorageKey,
  productImageUrl,
  storedProductImageUrl,
} from "./imageUrlModel.js";

const KEY = "628c008b-4c20-4b08-a5c4-e360d04db7bf.jpg";
const API = "http://127.0.0.1:4100/api";

test("accepts real demo storage keys including the .jpg extension", () => {
  assert.equal(isSafeStorageKey(KEY), true);
  assert.equal(isSafeStorageKey("551d7464-dfd3-4aa0-8fac-3738211282cb.jpg"), true);
  assert.equal(isSafeStorageKey("0123456789abcdef0123456789abcdef.png"), true);
  assert.equal(isSafeStorageKey("0123456789abcdef0123456789abcdef"), true, "historical keys without an extension stay resolvable");
});

test("rejects traversal, external URLs and malformed keys", () => {
  for (const key of [
    "../../etc/passwd",
    "..%2f..%2fetc%2fpasswd",
    "628c008b-4c20-4b08-a5c4-e360d04db7bf.jpg/../../db.sqlite",
    "https://evil.example/product.png",
    "//evil.example/product.jpg",
    "628c008b-4c20-4b08-a5c4-e360d04db7bf.jpg?x=1",
    "628c008b-4c20-4b08-a5c4-e360d04db7bf.svg",
    "628c008b-4c20-4b08-a5c4-e360d04db7bf.jpg.php",
    "photo.gif",
    "photo.jpg",
    "short-name.jpg",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isSafeStorageKey(key), false, `must reject ${String(key)}`);
  }
});

test("builds image URLs against the configured API origin, never the frontend origin", () => {
  assert.equal(productImageUrl(KEY, API), `http://127.0.0.1:4100/api/product-images/${KEY}`);
  assert.equal(productImageUrl(KEY, "http://127.0.0.1:4100/api", "http://127.0.0.1:5175"), `http://127.0.0.1:4100/api/product-images/${KEY}`);
  assert.equal(productImageUrl(KEY, "/api", "https://shop.example"), `https://shop.example/api/product-images/${KEY}`);
});

test("falls back when the key is missing or unsafe", () => {
  assert.equal(productImageUrl(undefined, API), FALLBACK_IMAGE);
  assert.equal(productImageUrl("../secret.jpg", API), FALLBACK_IMAGE);
  assert.equal(storedProductImageUrl("https://evil.example/x.jpg", API), null);
  assert.equal(storedProductImageUrl("/api/product-images/../../db.sqlite", API), null);
  assert.equal(storedProductImageUrl(null, API), null);
});

test("resolves cart image paths from the API rather than the Vite origin", () => {
  assert.equal(storedProductImageUrl(`/api/product-images/${KEY}`, API, "http://127.0.0.1:5175"), `http://127.0.0.1:4100/api/product-images/${KEY}`);
  assert.equal(storedProductImageUrl("/images/fallback.svg", API), null);
});

test("cart rows resolve the current product photo from the API origin", () => {
  const item = { name: "Sweet Corn", image: `/api/product-images/${KEY}` };
  assert.equal(cartItemImage(item, API, "http://127.0.0.1:5175"), `http://127.0.0.1:4100/api/product-images/${KEY}`);
  assert.equal(cartItemImage({ name: "Legacy", image: "axe.jpg" }, API), FALLBACK_IMAGE);
  assert.equal(cartItemImage({ name: "Broken", image: "/api/product-images/../../db.sqlite" }, API), FALLBACK_IMAGE);
});

test("active gallery excludes superseded and rejected photographs", () => {
  const product = {
    primary_image: { url: `/api/product-images/${KEY}` },
    images: [
      { id: 1, storage_key: "old", superseded: true },
      { id: 2, storage_key: KEY, rights_status: "admin_verified" },
      { id: 3, storage_key: "rejected-key", rights_status: "rejected" },
    ],
  };
  assert.deepEqual(activeGalleryImages(product).map((image) => image.id), [2]);
});

test("active gallery excludes non-public rights states and puts the primary image first", () => {
  const product = {
    images: [
      { id: 1, storage_key: "first", sort_order: 0, rights_status: "admin_verified" },
      { id: 2, storage_key: "second", sort_order: 1, rights_status: "admin_verified", is_primary: 1 },
      { id: 3, storage_key: "pending", sort_order: 2, rights_status: "pending" },
    ],
  };
  assert.deepEqual(activeGalleryImages(product).map((image) => image.id), [2, 1]);
});

test("active gallery admits only legacy-unverified images with a verified demo attribution record", () => {
  const product = { images: [
    { id: 1, rights_status: "legacy_unverified" },
    { id: 2, rights_status: "legacy_unverified", demo_attribution_verified: true },
  ] };
  assert.deepEqual(activeGalleryImages(product).map((image) => image.id), [2]);
});

test("active gallery falls back to the current primary image", () => {
  assert.equal(activeGalleryImages({ primary_image: { url: `/api/product-images/${KEY}` }, images: [] }).length, 1);
  assert.equal(activeGalleryImages({ primary_image: { url: `/api/product-images/${KEY}` }, images: [{ id: 1, superseded: true }] }).length, 1);
  assert.equal(activeGalleryImages({ primary_image: { url: `/api/product-images/${KEY}` }, images: [{ id: 1, rights_status: "rejected" }] })[0].is_primary, 1);
  assert.deepEqual(activeGalleryImages({}), []);
});
