"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");

process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m14-catalogue-test-secret-never-use-in-production-123";
process.env.ENV_FILE = path.join(os.tmpdir(), "absent-m14.env");
process.env.DB_FILE = ":memory:";

const database = require("../db");
const { run, get } = require("../sqlite");
const { CATEGORY_SEEDS } = require("../catalogueSchema");
const {
  createCatalogueRepository,
  validateCatalogueDataset,
} = require("../catalogueRepository");
const {
  createCatalogueImageRouter,
  createCatalogueRouter,
} = require("../catalogueRoutes");

const products = require("../catalogue/m14-products.json");
const manifest = require("../catalogue/m14-image-manifest.json");
const m13Manifest = require("../catalogue/m13-image-manifest.json");

const EXPECTED_CATEGORIES = {
  Vegetables: 26,
  Fruits: 25,
  "Grains & Cereals": 16,
  "Pulses & Legumes": 14,
  "Spices & Herbs": 16,
  Oilseeds: 10,
  "Plantation & Commercial Crops": 10,
  "Other Farm Products": 3,
};

async function startApi(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "m14-catalogue-api-"));
  const db = database.createDatabase(path.join(directory, "catalogue.sqlite"));
  await db.ready;
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json());
  app.use("/api/catalogue", createCatalogueRouter({ db }));
  app.use("/api/catalogue-images", createCatalogueImageRouter());
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const request = async (url, options = {}) => {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method: options.method || "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const contentType = response.headers.get("content-type") || "";
    const data = contentType.includes("application/json") ? await response.json() : null;
    return { status: response.status, headers: response.headers, data };
  };
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { db, request };
}

async function createFarmer(db, { email, status = "approved", isDemo = 0 }) {
  const result = await run(db, "INSERT INTO users(name,email,password,role,status,is_demo) VALUES(?,?,?,?,?,?)", [
    `M14 ${email}`, email, "unused", "farmer", "active", isDemo,
  ]);
  const userId = result.lastID;
  const publicId = crypto.randomUUID();
  await run(db, `INSERT INTO farmer_applications(user_id,status,farm_name,full_name,public_id,city_village,district,state)
    VALUES(?,?,?,?,?,?,?,?)`, [userId, status, `M14 ${email} Farm`, `M14 ${email}`, publicId, "Test Village", "Test District", "Test State"]);
  return { userId, publicId };
}

async function insertOffer(db, { ownerUserId, categoryId, anchorId, name, price = 40, minor = 4000, quantity = 5, approved = "approved", available = 1, isDemo = 0 }) {
  const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
    quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at,catalogue_product_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
    ownerUserId, name, name.toLowerCase(), "Test farmer offer", price, minor, "kg", "kg",
    quantity, 0, available, approved, categoryId, isDemo, new Date().toISOString(), anchorId,
  ]);
  return result.lastID;
}

test("M14 catalogue dataset is complete, unique and has verified licensed images", async () => {
  const report = await validateCatalogueDataset();
  assert.equal(report.ok, true, report.errors.join("; "));
  assert.equal(report.count, 120);
  assert.equal(report.imageCount, 119);
  assert.deepEqual(report.missingImages, ["safflower"]);
  assert.deepEqual(report.categories, EXPECTED_CATEGORIES);
  assert.equal(new Set(products.map((product) => product.slug)).size, 120);
  assert.equal(new Set(products.map((product) => product.catalogue_id)).size, 120);
  assert.equal(new Set(products.map((product) => product.name)).size, 120);
  assert.equal(new Set(products.map((product) => product.description)).size, 120);
  for (const product of products) {
    assert.ok(product.description.length >= 120, `${product.slug} description is too short`);
    assert.ok(product.varieties.length >= 2, `${product.slug} varieties are incomplete`);
    assert.ok(product.keywords.length >= 4, `${product.slug} keywords are incomplete`);
    assert.ok(Object.keys(product.attributes).length >= 3, `${product.slug} attributes are incomplete`);
    assert.ok(!/demo catalogue|placeholder|tbd|lorem ipsum/i.test(product.description), `${product.slug} looks like placeholder text`);
    for (const field of ["price", "price_minor", "quantity", "stock", "seller", "farmer_name", "rating", "reviews", "is_demo", "offers"]) {
      assert.equal(Object.hasOwn(product, field), false, `${product.slug} must not contain offer field ${field}`);
    }
  }
  const seedNames = new Set(CATEGORY_SEEDS.map((seed) => seed.name));
  for (const name of Object.keys(EXPECTED_CATEGORIES)) assert.ok(seedNames.has(name), `${name} is not seeded in catalogueSchema`);
  assert.ok(CATEGORY_SEEDS.some((seed) => seed.name === "Oilseeds"));
  assert.ok(CATEGORY_SEEDS.some((seed) => seed.name === "Plantation & Commercial Crops"));
});

test("M14 images have attribution, valid files and do not reuse demo or duplicate assets", async () => {
  assert.equal(manifest.items.length, 119);
  assert.deepEqual(manifest.missingImages.map((record) => record.productKey), ["safflower"]);
  assert.ok(manifest.missingImages[0].reason.length >= 20);
  const m13AssetIds = new Set((m13Manifest.items || []).map((item) => `${item.provider}:${item.providerAssetId}`));
  const m13Hashes = new Set((m13Manifest.items || []).map((item) => item.sha256).filter(Boolean));
  const assets = new Set();
  const hashes = new Set();
  const titles = new Set();
  for (const item of manifest.items) {
    assert.ok(["by", "by-sa", "cc0", "pdm"].includes(item.license), `${item.productKey} licence`);
    assert.match(item.licenseUrl, /^https:\/\/creativecommons\.org\//);
    assert.match(item.sourceUrl, /^https:\/\/commons\.wikimedia\.org\/wiki\/File:/);
    assert.ok(item.creator && item.attributionText && item.title, `${item.productKey} attribution is incomplete`);
    assert.equal(item.provider, "wikimedia-commons");
    assert.equal(item.downloadStatus, "downloaded-and-verified");
    assert.ok(!assets.has(`${item.provider}:${item.providerAssetId}`), `${item.productKey} reuses a source asset`);
    assert.ok(!hashes.has(item.sha256), `${item.productKey} reuses image bytes`);
    assert.ok(!titles.has(item.title), `${item.productKey} reuses an image title`);
    assets.add(`${item.provider}:${item.providerAssetId}`);
    hashes.add(item.sha256);
    titles.add(item.title);
    assert.match(item.localFileName, /^[a-z0-9]+(?:-[a-z0-9]+)*\.webp$/);
    const file = path.join(__dirname, "..", "catalogue", "m14", "images", item.localFileName);
    const bytes = fs.readFileSync(file);
    assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), item.sha256);
    assert.ok(item.width >= 300 && item.height >= 200);
  }
});

test("catalogue repository searches, filters, paginates and exposes no offer placeholders", () => {
  const repository = createCatalogueRepository();
  const all = repository.list({ limit: 60, offset: 0 });
  assert.equal(all.total, 120);
  assert.equal(all.products.length, 60);
  const second = repository.list({ limit: 60, offset: 60 });
  assert.equal(second.products.length, 60);
  assert.equal(new Set([...all.products, ...second.products].map((product) => product.slug)).size, 120);

  const tomato = repository.list({ q: "tomato" });
  assert.ok(tomato.products.some((product) => product.slug === "tomato"));
  assert.ok(tomato.products.every((product) => /tomato/i.test(JSON.stringify(product))));

  const millets = repository.list({ q: "millet", limit: 60 });
  assert.ok(millets.total >= 6);
  assert.ok(millets.products.some((product) => product.slug === "finger-millet"));

  const oilseeds = repository.list({ category: "oilseeds", limit: 60 });
  assert.equal(oilseeds.total, 10);
  assert.equal(oilseeds.category, "oilseeds");
  const plantation = repository.list({ category: "plantation-commercial-crops", limit: 60 });
  assert.equal(plantation.total, 10);
  assert.equal(repository.list({ category: "unknown-category" }).error, "Unknown catalogue category");

  const categories = repository.categories();
  assert.equal(categories.total_products, 120);
  assert.deepEqual(Object.fromEntries(categories.categories.map((category) => [category.name, category.count])), EXPECTED_CATEGORIES);
  assert.ok(categories.categories.find((category) => category.name === "Oilseeds").subcategories.length >= 2);

  for (const product of [...all.products, ...second.products]) {
    for (const field of ["price", "price_minor", "quantity", "stock", "available", "seller", "farmer_name", "rating", "reviews", "is_demo", "offers"]) {
      assert.equal(Object.hasOwn(product, field), false, `${product.slug} exposes offer field ${field}`);
    }
    if (product.slug === "safflower") {
      assert.equal(product.image, null, "missing image must not be presented as present");
      continue;
    }
    assert.ok(product.image && product.image.url.startsWith("/api/catalogue-images/"), `${product.slug} image`);
    assert.ok(product.image.creator && product.image.license_name && product.image.source_url, `${product.slug} attribution`);
  }

  const detail = repository.getProduct("tomato");
  assert.equal(detail.name, "Tomato");
  assert.equal(detail.category, "Vegetables");
  assert.ok(detail.description.length >= 120);
  assert.equal(repository.getProduct("safflower").image, null);
  assert.equal(repository.getProduct("not-a-product"), null);
});

test("catalogue API list, category, detail and image routes are public, read-only and validated", async (t) => {
  const { request } = await startApi(t);
  const list = await request("/api/catalogue?limit=10&offset=0");
  assert.equal(list.status, 200);
  assert.equal(list.data.total, 120);
  assert.equal(list.data.products.length, 10);
  assert.equal(list.data.products.some((product) => product.price !== undefined || product.quantity !== undefined || product.is_demo !== undefined), false);

  const search = await request("/api/catalogue?q=tomato&category=vegetables");
  assert.equal(search.status, 200);
  assert.ok(search.data.products.length >= 1);
  assert.ok(search.data.products.every((product) => product.category_slug === "vegetables"));

  const categories = await request("/api/catalogue/categories");
  assert.equal(categories.status, 200);
  assert.equal(categories.data.total_products, 120);
  assert.deepEqual(Object.fromEntries(categories.data.categories.map((category) => [category.name, category.count])), EXPECTED_CATEGORIES);

  const detail = await request("/api/catalogue/tomato");
  assert.equal(detail.status, 200);
  assert.equal(detail.data.catalogue_product.slug, "tomato");
  assert.deepEqual(detail.data.catalogue_product.offers, []);
  assert.match(detail.data.offer_policy, /only for eligible farmer offers/i);
  for (const field of ["price", "price_minor", "quantity", "stock", "seller", "farmer_name", "rating", "reviews", "is_demo"]) {
    assert.equal(Object.hasOwn(detail.data.catalogue_product, field), false, `detail exposes ${field}`);
  }

  assert.equal((await request("/api/catalogue/not-a-product")).status, 404);
  assert.equal((await request("/api/catalogue?limit=500")).status, 400);
  assert.equal((await request("/api/catalogue?unsupported=1")).status, 400);
  assert.equal((await request(`/api/catalogue?q=${"a".repeat(101)}`)).status, 400);
  assert.equal((await request("/api/catalogue?category=unknown")).status, 400);
  assert.equal((await request("/api/catalogue/categories?extra=1")).status, 400);

  const write = await request("/api/catalogue", { method: "POST", body: {} });
  assert.equal(write.status, 404);
  assert.equal((await request("/api/catalogue/tomato", { method: "DELETE" })).status, 404);

  const missingImage = await request("/api/catalogue/safflower");
  assert.equal(missingImage.status, 200);
  assert.equal(missingImage.data.catalogue_product.image, null);
  assert.deepEqual(missingImage.data.catalogue_product.offers, []);

  const image = await request("/api/catalogue-images/tomato.webp");
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/webp");
  assert.match(image.headers.get("cache-control"), /immutable/);
  assert.equal((await request("/api/catalogue-images/safflower.webp")).status, 404);
  assert.equal((await request("/api/catalogue-images/not-real.webp")).status, 404);
  assert.equal((await request("/api/catalogue-images/..%2Fm13-products.json")).status, 404);
});

test("catalogue detail shows offers only from eligible linked farmer listings", async (t) => {
  const { db, request } = await startApi(t);
  const category = await get(db, "SELECT id FROM product_categories WHERE normalized_name='vegetables'");
  assert.ok(category, "seed category exists");
  const anchor = await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Tomato catalogue anchor','tomato catalogue anchor','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:tomato')`, [category.id]);
  const anchorId = anchor.lastID;

  const goodFarmer = await createFarmer(db, { email: "m14-good-farmer@example.test" });
  const pendingFarmer = await createFarmer(db, { email: "m14-pending-farmer@example.test", status: "pending" });
  const demoFarmer = await createFarmer(db, { email: "m14-demo-farmer@example.test", isDemo: 1 });
  const pendingOfferFarmer = await createFarmer(db, { email: "m14-pending-offer@example.test" });
  const zeroStockFarmer = await createFarmer(db, { email: "m14-zero-stock@example.test" });
  const demoOfferFarmer = await createFarmer(db, { email: "m14-demo-offer@example.test" });
  const goodOfferId = await insertOffer(db, { ownerUserId: goodFarmer.userId, categoryId: category.id, anchorId, name: "Tomato" });
  await insertOffer(db, { ownerUserId: pendingOfferFarmer.userId, categoryId: category.id, anchorId, name: "Tomato pending", approved: "pending" });
  await insertOffer(db, { ownerUserId: zeroStockFarmer.userId, categoryId: category.id, anchorId, name: "Tomato zero stock", quantity: 0 });
  await insertOffer(db, { ownerUserId: demoOfferFarmer.userId, categoryId: category.id, anchorId, name: "Tomato demo offer", isDemo: 1 });
  await insertOffer(db, { ownerUserId: pendingFarmer.userId, categoryId: category.id, anchorId, name: "Tomato pending farmer" });
  await insertOffer(db, { ownerUserId: demoFarmer.userId, categoryId: category.id, anchorId, name: "Tomato demo farmer" });
  await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_product_id)
    VALUES('Tomato ownerless linked','tomato ownerless linked','',1,100,'kg','kg',5,0,1,'approved',?,NULL,0,CURRENT_TIMESTAMP,?)`, [category.id, anchorId]);

  const detail = await request("/api/catalogue/tomato");
  assert.equal(detail.status, 200);
  const offers = detail.data.catalogue_product.offers;
  assert.equal(offers.length, 1, JSON.stringify(offers));
  assert.equal(offers[0].offer_id, goodOfferId);
  assert.equal(offers[0].price, 40);
  assert.equal(offers[0].quantity, 5);
  assert.equal(offers[0].farmer_name, "M14 m14-good-farmer@example.test Farm");
  assert.equal(offers[0].farmer_public_id, goodFarmer.publicId);
  assert.equal(offers[0].available, true);
  assert.equal(Object.hasOwn(offers[0], "is_demo"), false);
  assert.equal(Object.hasOwn(offers[0], "rating"), false);
  assert.equal(Object.hasOwn(offers[0], "reviews"), false);
  for (const field of ["price", "quantity", "stock", "farmer_name", "offers"]) {
    if (field === "offers") continue;
    assert.equal(Object.hasOwn(detail.data.catalogue_product, field), false, `catalogue master must not include ${field}`);
  }

  const other = await request("/api/catalogue/onion");
  assert.equal(other.status, 200);
  assert.deepEqual(other.data.catalogue_product.offers, []);
});

