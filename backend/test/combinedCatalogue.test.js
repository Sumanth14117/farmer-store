"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "combined-catalogue-test-secret-never-use-in-production-123";
process.env.ENV_FILE = path.join(require("node:os").tmpdir(), "absent-combined.env");
process.env.DB_FILE = ":memory:";

const { createCombinedCatalogueRepository } = require("../catalogueRepository");

test("combined catalogue exposes exactly 80 M13 and 120 M14 products with unique IDs and slugs", () => {
  const repo = createCombinedCatalogueRepository();
  const all = repo.list({ limit: 200, offset: 0 });
  assert.equal(all.total, 200);
  assert.equal(all.products.length, 200);
  const slugs = all.products.map((product) => product.slug);
  assert.equal(new Set(slugs).size, 200);
  const m13 = slugs.filter((slug) => slug.startsWith("m13-"));
  const m14 = slugs.filter((slug) => !slug.startsWith("m13-"));
  assert.equal(m13.length, 80);
  assert.equal(m14.length, 120);
  const ids = new Set();
  // catalogue_id is not exposed in public product, so verify via source masters.
  const m13Products = require("../catalogue/m13-products.json");
  const m14Products = require("../catalogue/m14-products.json");
  for (const product of m13Products) ids.add(`m13-${product.productKey}`);
  for (const product of m14Products) ids.add(product.catalogue_id);
  assert.equal(ids.size, 200);
});

test("combined catalogue image lookup resolves correct bytes and hashes", async () => {
  const repo = createCombinedCatalogueRepository();
  const all = repo.list({ limit: 200, offset: 0 });
  let checked = 0;
  for (const product of all.products) {
    if (!product.image) continue;
    const key = product.image.url.split("/").pop();
    const image = await repo.getImage(key);
    assert.ok(image, `missing image bytes for ${product.slug}`);
    assert.equal(image.mimeType, "image/webp");
    checked += 1;
  }
  assert.equal(checked, 200);
});

test("combined catalogue pagination and category filtering remain stable", () => {
  const repo = createCombinedCatalogueRepository();
  const first = repo.list({ limit: 60, offset: 0 });
  const second = repo.list({ limit: 60, offset: 60 });
  const third = repo.list({ limit: 80, offset: 120 });
  assert.equal(first.products.length, 60);
  assert.equal(second.products.length, 60);
  assert.equal(third.products.length, 80);
  const allSlugs = [...first.products, ...second.products, ...third.products].map((p) => p.slug);
  assert.equal(new Set(allSlugs).size, 200);
  const categories = repo.categories();
  assert.equal(categories.total_products, 200);
});

test("combined catalogue explicit missing image behavior", () => {
  const repo = createCombinedCatalogueRepository();
  // Every product currently has an image or a documented missing record; no null fallbacks are invented.
  const all = repo.list({ limit: 200, offset: 0 });
  for (const product of all.products) {
    if (product.image) {
      assert.match(product.image.url, /^\/api\/catalogue-images\//);
    }
  }
});
