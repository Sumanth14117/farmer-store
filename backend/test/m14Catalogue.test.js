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

async function loadAllShoppingHome(request, params = {}) {
  const products = [];
  let offset = 0;
  let total = null;
  let pages = 0;
  do {
    const query = new URLSearchParams({ ...params, limit: "60", offset: String(offset) });
    const response = await request(`/api/catalogue/shopping-home?${query.toString()}`);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    if (total === null) total = response.data.total;
    assert.equal(response.data.total, total);
    products.push(...response.data.products);
    offset += response.data.products.length;
    pages += 1;
    if (!response.data.has_more) break;
    assert.ok(response.data.products.length > 0, "a page with has_more must return products");
    assert.ok(pages < 10, "pagination must terminate");
  } while (true);
  return { products, total, pages };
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

async function insertUnlinkedListing(db, { ownerUserId, categoryId, name, price, minor, quantity = 5, approved = "approved", available = 1 }) {
  const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
    quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at,catalogue_product_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP,NULL)`, [
    ownerUserId, name, name.toLowerCase(), "Unlinked legacy farmer offer", price, minor, "kg", "kg",
    quantity, 0, available, approved, categoryId, 0,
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

test("shopping home paginates all catalogue products and returns only grid fields with eligible offers", async (t) => {
  const { db, request } = await startApi(t);
  const empty = await request("/api/catalogue/shopping-home");
  assert.equal(empty.status, 200);
  assert.equal(empty.data.total, 120);
  assert.equal(empty.data.total_catalogue, 120);
  assert.equal(empty.data.limit, 24);
  assert.equal(empty.data.offset, 0);
  assert.equal(empty.data.has_more, true);
  assert.equal(empty.data.offer_limit, 10);
  assert.equal(empty.data.products.length, 24);
  assert.ok(empty.data.products.every((product) => Array.isArray(product.offers) && product.offers.length === 0 && product.available_offer_count === 0));
  assert.equal(empty.data.categories.length, 8);
  assert.match(empty.data.offer_policy, /Every catalogue product is shown/i);
  const gridFields = ["available_offer_count", "category", "category_slug", "description", "image", "name", "offers", "slug", "subcategory"];
  assert.deepEqual(Object.keys(empty.data.products[0]).sort(), gridFields.sort());
  for (const field of ["price", "price_minor", "quantity", "stock", "seller", "farmer_name", "rating", "reviews", "is_demo", "varieties", "quality_grading", "storage_handling", "uses", "keywords", "attributes", "catalogue_id"]) {
    assert.equal(Object.hasOwn(empty.data.products[0], field), false, `shopping home product exposes ${field}`);
  }

  const category = await get(db, "SELECT id FROM product_categories WHERE normalized_name='vegetables'");
  assert.ok(category, "seed category exists");
  const tomatoAnchor = await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Tomato catalogue anchor','tomato catalogue anchor','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:tomato')`, [category.id]);
  const onionAnchor = await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Onion catalogue anchor','onion catalogue anchor','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:onion')`, [category.id]);

  const highFarmer = await createFarmer(db, { email: "m14-home-high@example.test" });
  const lowFarmer = await createFarmer(db, { email: "m14-home-low@example.test" });
  const pendingFarmer = await createFarmer(db, { email: "m14-home-pending@example.test", status: "pending" });
  const demoFarmer = await createFarmer(db, { email: "m14-home-demo@example.test", isDemo: 1 });
  const ineligibleFarmer = await createFarmer(db, { email: "m14-home-ineligible@example.test" });
  const demoOfferFarmer = await createFarmer(db, { email: "m14-home-demo-offer@example.test" });
  const outOfStockFarmer = await createFarmer(db, { email: "m14-home-out-of-stock@example.test" });

  const highOfferId = await insertOffer(db, { ownerUserId: highFarmer.userId, categoryId: category.id, anchorId: tomatoAnchor.lastID, name: "Home Tomato High", price: 58.5, minor: 5850, quantity: 12 });
  const lowOfferId = await insertOffer(db, { ownerUserId: lowFarmer.userId, categoryId: category.id, anchorId: tomatoAnchor.lastID, name: "Home Tomato Low", price: 40, minor: 4000, quantity: 3 });
  await insertOffer(db, { ownerUserId: ineligibleFarmer.userId, categoryId: category.id, anchorId: tomatoAnchor.lastID, name: "Home Tomato Pending", price: 12, minor: 1200, approved: "pending" });
  await insertOffer(db, { ownerUserId: pendingFarmer.userId, categoryId: category.id, anchorId: tomatoAnchor.lastID, name: "Home Tomato Pending Farmer", price: 13, minor: 1300 });
  await insertOffer(db, { ownerUserId: demoFarmer.userId, categoryId: category.id, anchorId: tomatoAnchor.lastID, name: "Home Tomato Demo Farmer", price: 14, minor: 1400 });
  await insertOffer(db, { ownerUserId: demoOfferFarmer.userId, categoryId: category.id, anchorId: tomatoAnchor.lastID, name: "Home Tomato Demo Offer", price: 15, minor: 1500, isDemo: 1 });
  await insertOffer(db, { ownerUserId: outOfStockFarmer.userId, categoryId: category.id, anchorId: tomatoAnchor.lastID, name: "Home Tomato Out Of Stock", price: 16, minor: 1600, quantity: 0 });
  await insertOffer(db, { ownerUserId: highFarmer.userId, categoryId: category.id, anchorId: onionAnchor.lastID, name: "Home Onion Out Of Stock", price: 22, minor: 2200, quantity: 0 });

  const home = await loadAllShoppingHome(request);
  assert.equal(home.total, 120);
  assert.equal(home.products.length, 120);
  assert.equal(new Set(home.products.map((product) => product.slug)).size, 120, "pagination must not duplicate products");
  const firstPage = await request("/api/catalogue/shopping-home");
  const secondPage = await request("/api/catalogue/shopping-home?limit=24&offset=24");
  assert.equal(firstPage.data.products.length, 24);
  assert.equal(secondPage.data.products.length, 24);
  assert.equal(firstPage.data.products.some((first) => secondPage.data.products.some((second) => second.slug === first.slug)), false, "consecutive pages must be disjoint");
  const tomato = home.products.find((product) => product.slug === "tomato");
  const onion = home.products.find((product) => product.slug === "onion");
  const safflower = home.products.find((product) => product.slug === "safflower");
  assert.ok(tomato && onion && safflower);
  assert.equal(tomato.available_offer_count, 2);
  assert.deepEqual(tomato.offers.map((offer) => offer.offer_id), [lowOfferId, highOfferId]);
  assert.deepEqual(tomato.offers.map((offer) => offer.price), [40, 58.5]);
  assert.deepEqual(tomato.offers.map((offer) => offer.quantity), [3, 12]);
  assert.deepEqual(tomato.offers.map((offer) => offer.farmer_name), [
    "M14 m14-home-low@example.test Farm",
    "M14 m14-home-high@example.test Farm",
  ]);
  assert.ok(tomato.offers.every((offer) => offer.available === true && offer.unit === "kg"));
  assert.equal(tomato.offers.every((offer) => Object.hasOwn(offer, "is_demo")), false);
  assert.equal(Object.hasOwn(tomato, "price"), false, "catalogue product itself must not invent a selling price");
  assert.deepEqual(Object.keys(tomato.image), ["url"]);
  assert.equal(onion.available_offer_count, 0);
  assert.deepEqual(onion.offers, []);
  assert.equal(safflower.available_offer_count, 0);
  assert.deepEqual(safflower.offers, []);
  assert.equal(safflower.image, null);

  const one = await request("/api/catalogue/shopping-home?limit=1");
  assert.equal(one.status, 200);
  assert.equal(one.data.products.length, 1);
  assert.equal(one.data.has_more, true);
  const vegetables = await request("/api/catalogue/shopping-home?category=vegetables&limit=60");
  assert.equal(vegetables.status, 200);
  assert.equal(vegetables.data.total, 26);
  assert.ok(vegetables.data.products.every((product) => product.category_slug === "vegetables"));
  const search = await request("/api/catalogue/shopping-home?q=Tomato&limit=60");
  assert.equal(search.status, 200);
  assert.deepEqual(search.data.products.map((product) => product.slug), ["tomato"]);
  assert.equal((await request("/api/catalogue/shopping-home?limit=0")).status, 400);
  assert.equal((await request("/api/catalogue/shopping-home?offset=-1")).status, 400);
  assert.equal((await request("/api/catalogue/shopping-home?unknown=1")).status, 400);
  const write = await request("/api/catalogue/shopping-home", { method: "POST", body: {} });
  assert.equal(write.status, 404);
  assert.equal((await request("/api/catalogue/shopping-home", { method: "DELETE" })).status, 404);
});

test("shopping home caps offers per product deterministically and hides malformed prices", async (t) => {
  const { db, request } = await startApi(t);
  const category = await get(db, "SELECT id FROM product_categories WHERE normalized_name='vegetables'");
  const anchor = await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Tomato catalogue anchor','tomato catalogue anchor','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:tomato')`, [category.id]);
  for (let index = 0; index < 12; index += 1) {
    const price = 30 + index;
    const farmer = await createFarmer(db, { email: `m14-limit-${index}@example.test` });
    await insertOffer(db, {
      ownerUserId: farmer.userId,
      categoryId: category.id,
      anchorId: anchor.lastID,
      name: `Limit Tomato ${index}`,
      price,
      minor: price * 100,
      quantity: 5,
    });
  }
  const malformedFarmer = await createFarmer(db, { email: "m14-limit-malformed@example.test" });
  await insertOffer(db, {
    ownerUserId: malformedFarmer.userId,
    categoryId: category.id,
    anchorId: anchor.lastID,
    name: "Malformed Tomato",
    price: 1,
    minor: 0,
    quantity: 5,
  });

  const response = await request("/api/catalogue/shopping-home?q=Tomato&limit=60");
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const tomato = response.data.products.find((product) => product.slug === "tomato");
  assert.ok(tomato);
  assert.equal(tomato.available_offer_count, 12, "the malformed offer is excluded from the count too");
  assert.equal(tomato.offers.length, 10, "offers are capped at ten per product");
  assert.deepEqual(tomato.offers.map((offer) => offer.price), [30, 31, 32, 33, 34, 35, 36, 37, 38, 39]);
  assert.ok(tomato.offers.every((offer) => Number.isFinite(offer.price) && offer.price > 0));
  assert.ok(tomato.offers.every((offer) => offer.name !== "Malformed Tomato"));
});

test("legacy fallback keeps a same-owner listing visible and counted even when the linked offer ranks outside the first ten", async (t) => {
  const { db, request } = await startApi(t);
  const category = await get(db, "SELECT id FROM product_categories WHERE normalized_name='vegetables'");
  const anchor = await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Onion','onion','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:onion')`, [category.id]);
  const farmers = [];
  const linkedIds = [];
  for (let index = 0; index < 11; index += 1) {
    const farmer = await createFarmer(db, { email: `m14-rank-${index}@example.test` });
    farmers.push(farmer);
    linkedIds.push(await insertOffer(db, {
      ownerUserId: farmer.userId,
      categoryId: category.id,
      anchorId: anchor.lastID,
      name: `Rank Onion ${index}`,
      price: 10 + index,
      minor: (10 + index) * 100,
    }));
  }
  const outsideTopTen = farmers[10];
  const legacyId = await insertUnlinkedListing(db, {
    ownerUserId: outsideTopTen.userId,
    categoryId: category.id,
    name: "Onion",
    price: 1,
    minor: 100,
  });

  const home = await request("/api/catalogue/shopping-home?q=Onion&limit=60");
  assert.equal(home.status, 200, JSON.stringify(home.data));
  const onion = home.data.products.find((product) => product.slug === "onion");
  assert.equal(onion.available_offer_count, 12, "the distinct same-owner legacy listing is counted exactly once");
  assert.equal(onion.offers.length, 10);
  assert.equal(onion.offers.some((offer) => offer.product_id === legacyId), true, "the legacy listing stays visible in the preview");
  assert.equal(onion.offers.filter((offer) => offer.product_id === legacyId).length, 1);
  const list = await request("/api/catalogue?q=Onion&limit=60");
  assert.equal(list.data.products.find((product) => product.slug === "onion").available_offer_count, 12);
  const allOffers = await request("/api/catalogue/onion/offers?limit=60");
  assert.equal(allOffers.status, 200, JSON.stringify(allOffers.data));
  assert.equal(allOffers.data.total, 12);
  assert.equal(allOffers.data.offers.length, 12);
  assert.deepEqual(new Set(allOffers.data.offers.map((offer) => offer.product_id)), new Set([...linkedIds, legacyId]));
  assert.equal(allOffers.data.offers.find((offer) => offer.product_id === legacyId).price, 1);
  const unmatched = await request("/api/catalogue/shopping-home/unmatched?q=Onion&limit=60");
  assert.equal(unmatched.data.offers.some((offer) => offer.product_id === legacyId), false, "matched legacy listing is not duplicated in unmatched");
});

test("catalogue list and shopping home count the same linked, legacy fallback, ambiguous and ineligible offers", async (t) => {
  const { db, request } = await startApi(t);
  const category = await get(db, "SELECT id FROM product_categories WHERE normalized_name='vegetables'");
  const tomatoAnchor = await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Tomato','tomato','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:tomato')`, [category.id]);
  await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Green Chilli','green chilli','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:green-chilli'),
    ('Green Chilli','green chilli','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:green-chilli-extra')`, [category.id, category.id]);

  const linkedFarmer = await createFarmer(db, { email: "m14-count-linked@example.test" });
  const fallbackFarmer = await createFarmer(db, { email: "m14-count-fallback@example.test" });
  const ambiguousFarmer = await createFarmer(db, { email: "m14-count-ambiguous@example.test" });
  const ineligibleFarmer = await createFarmer(db, { email: "m14-count-ineligible@example.test" });
  const zeroStockFarmer = await createFarmer(db, { email: "m14-count-zero@example.test" });
  const linkedId = await insertOffer(db, { ownerUserId: linkedFarmer.userId, categoryId: category.id, anchorId: tomatoAnchor.lastID, name: "Count Tomato Linked", price: 40, minor: 4000 });
  const fallbackId = await insertUnlinkedListing(db, { ownerUserId: fallbackFarmer.userId, categoryId: category.id, name: "Tomato", price: 30, minor: 3000 });
  const ambiguousId = await insertUnlinkedListing(db, { ownerUserId: ambiguousFarmer.userId, categoryId: category.id, name: "Green Chilli", price: 25, minor: 2500 });
  await insertOffer(db, { ownerUserId: ineligibleFarmer.userId, categoryId: category.id, anchorId: tomatoAnchor.lastID, name: "Count Tomato Pending", price: 10, minor: 1000, approved: "pending" });
  await insertOffer(db, { ownerUserId: zeroStockFarmer.userId, categoryId: category.id, anchorId: tomatoAnchor.lastID, name: "Count Tomato Zero", price: 11, minor: 1100, quantity: 0 });

  for (const url of ["/api/catalogue?q=Tomato&limit=60", "/api/catalogue/shopping-home?q=Tomato&limit=60"]) {
    const response = await request(url);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    const tomato = response.data.products.find((product) => product.slug === "tomato");
    assert.equal(tomato.available_offer_count, 2, `${url} counts linked plus exact fallback offers only`);
  }
  for (const url of ["/api/catalogue?q=Chilli&limit=60", "/api/catalogue/shopping-home?q=Chilli&limit=60"]) {
    const response = await request(url);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    const chilli = response.data.products.find((product) => product.slug === "green-chilli");
    assert.ok(chilli, `${url} returns the Green Chilli catalogue product`);
    assert.equal(chilli.available_offer_count, 0, `${url} excludes ambiguous listings`);
  }
  const home = await request("/api/catalogue/shopping-home?q=Tomato&limit=60");
  const tomato = home.data.products.find((product) => product.slug === "tomato");
  assert.deepEqual(tomato.offers.map((offer) => offer.product_id), [fallbackId, linkedId]);
  const unmatched = await request("/api/catalogue/shopping-home/unmatched?q=Chilli&limit=60");
  assert.equal(unmatched.status, 200, JSON.stringify(unmatched.data));
  assert.deepEqual(unmatched.data.offers.map((offer) => offer.product_id), [ambiguousId], "ambiguous eligible listing remains visible in unmatched section");
});

test("all 32 eligible offers for one catalogue product are reachable through pagination without duplicates or omissions", async (t) => {
  const { db, request } = await startApi(t);
  const category = await get(db, "SELECT id FROM product_categories WHERE normalized_name='vegetables'");
  const anchor = await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Tomato','tomato','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:tomato')`, [category.id]);
  const expectedIds = [];
  for (let index = 0; index < 31; index += 1) {
    const farmer = await createFarmer(db, { email: `m14-all-offers-${index}@example.test` });
    const price = 20 + index;
    expectedIds.push(await insertOffer(db, {
      ownerUserId: farmer.userId,
      categoryId: category.id,
      anchorId: anchor.lastID,
      name: `All Offers Tomato ${index}`,
      price,
      minor: price * 100,
    }));
  }
  const fallbackFarmer = await createFarmer(db, { email: "m14-all-offers-fallback@example.test" });
  expectedIds.push(await insertUnlinkedListing(db, {
    ownerUserId: fallbackFarmer.userId,
    categoryId: category.id,
    name: "Tomato",
    price: 19.5,
    minor: 1950,
  }));

  const home = await request("/api/catalogue/shopping-home?q=Tomato&limit=60");
  assert.equal(home.status, 200, JSON.stringify(home.data));
  const tomato = home.data.products.find((product) => product.slug === "tomato");
  assert.equal(tomato.available_offer_count, 32);
  assert.equal(tomato.offers.length, 10, "shopping grid keeps its preview cap while reporting the true total");
  const list = await request("/api/catalogue?q=Tomato&limit=60");
  assert.equal(list.data.products.find((product) => product.slug === "tomato").available_offer_count, 32);

  const received = [];
  let cursor = null;
  let pages = 0;
  let total = null;
  do {
    const query = cursor ? `/api/catalogue/tomato/offers?limit=7&cursor=${encodeURIComponent(cursor)}` : "/api/catalogue/tomato/offers?limit=7";
    const page = await request(query);
    assert.equal(page.status, 200, JSON.stringify(page.data));
    if (total === null) total = page.data.total;
    assert.equal(page.data.total, 32, "total stays accurate on every page");
    assert.equal(page.data.limit, 7);
    received.push(...page.data.offers);
    cursor = page.data.next_cursor;
    pages += 1;
    assert.equal(page.data.has_more, cursor !== null);
    assert.ok(pages < 10);
  } while (cursor);
  assert.equal(pages, 5);
  assert.equal(received.length, 32);
  assert.equal(new Set(received.map((offer) => offer.offer_id)).size, 32, "no duplicate offer IDs across pages");
  assert.deepEqual(new Set(received.map((offer) => offer.offer_id)), new Set(expectedIds), "no eligible offer is omitted");
  assert.deepEqual(received.map((offer) => offer.price), [...received.map((offer) => offer.price)].sort((left, right) => left - right), "pagination preserves deterministic price sorting");
  assert.equal((await request("/api/catalogue/tomato/offers?limit=0")).status, 400);
  assert.equal((await request("/api/catalogue/tomato/offers?offset=1")).status, 400);
  assert.equal((await request("/api/catalogue/tomato/offers?cursor=not-a-cursor")).status, 400);
  assert.equal((await request("/api/catalogue/tomato/offers?unsupported=1")).status, 400);
});

test("offers and unmatched listings remain reachable beyond the former 10000 offset limit", async (t) => {
  const { db, request } = await startApi(t);
  const category = await get(db, "SELECT id FROM product_categories WHERE normalized_name='vegetables'");
  const anchor = await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Tomato','tomato','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:tomato')`, [category.id]);
  const count = 260;
  await run(db, `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < ?)
    INSERT INTO users(name,email,password,role,status,is_demo)
    SELECT 'Bulk Farmer ' || n, 'bulk-farmer-' || n || '@example.test', 'unused', 'farmer', 'active', 0
    FROM seq`, [count]);
  await run(db, `INSERT INTO farmer_applications(user_id,status,farm_name,full_name,public_id,city_village,district,state)
    SELECT id, 'approved', 'Bulk Farm ' || id, 'Bulk Farmer ' || id,
      '55555555-5555-4555-8555-' || substr('000000000000' || id, -12), 'Village', 'District', 'State'
    FROM users WHERE email LIKE 'bulk-farmer-%@example.test'`);
  await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
      quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at,catalogue_product_id)
    SELECT id, 'Bulk Tomato ' || id, 'bulk tomato ' || id, 'Bulk linked offer', 25, 2500, 'kg', 'kg',
      3, 0, 1, 'approved', ?, 0, CURRENT_TIMESTAMP, ?
    FROM users WHERE email LIKE 'bulk-farmer-%@example.test'`, [category.id, anchor.lastID]);
  await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
      quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at,catalogue_product_id)
    SELECT id, 'Bulk Unmatched ' || id, 'bulk unmatched ' || id, 'Bulk unmatched listing', 25, 2500, 'kg', 'kg',
      3, 0, 1, 'approved', ?, 0, CURRENT_TIMESTAMP, NULL
    FROM users WHERE email LIKE 'bulk-farmer-%@example.test'`, [category.id]);

  let offersCursor = null;
  let offersReceived = 0;
  let offersPages = 0;
  do {
    const query = offersCursor
      ? `/api/catalogue/tomato/offers?limit=60&cursor=${encodeURIComponent(offersCursor)}`
      : "/api/catalogue/tomato/offers?limit=60";
    const page = await request(query);
    assert.equal(page.status, 200, JSON.stringify(page.data));
    assert.equal(page.data.total, count);
    offersReceived += page.data.offers.length;
    offersCursor = page.data.next_cursor;
    offersPages += 1;
    assert.ok(offersPages < 20);
  } while (offersCursor);
  assert.equal(offersReceived, count);

  let unmatchedCursor = null;
  let unmatchedReceived = 0;
  let unmatchedPages = 0;
  do {
    const query = unmatchedCursor
      ? `/api/catalogue/shopping-home/unmatched?q=Bulk&limit=60&cursor=${encodeURIComponent(unmatchedCursor)}`
      : "/api/catalogue/shopping-home/unmatched?q=Bulk&limit=60";
    const page = await request(query);
    assert.equal(page.status, 200, JSON.stringify(page.data));
    assert.equal(page.data.total, count);
    unmatchedReceived += page.data.offers.length;
    unmatchedCursor = page.data.next_cursor;
    unmatchedPages += 1;
    assert.ok(unmatchedPages < 20);
  } while (unmatchedCursor);
  assert.equal(unmatchedReceived, count);
  assert.equal((await request("/api/catalogue/tomato/offers?offset=1")).status, 400);
  assert.equal((await request("/api/catalogue/shopping-home/unmatched?q=Bulk&offset=1")).status, 400);
  assert.equal((await request("/api/catalogue/tomato/offers?cursor=not-a-cursor")).status, 400);
});


test("cursor pagination keeps equal-priced offers ordered by listing ID and rejects bad cursors", async (t) => {
  const { db, request } = await startApi(t);
  const category = await get(db, "SELECT id FROM product_categories WHERE normalized_name='vegetables'");
  const anchor = await run(db, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,reserved_quantity,
    available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES('Tomato','tomato','',1,100,'kg','kg',0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,'m14:tomato')`, [category.id]);
  const expected = [];
  for (let index = 0; index < 5; index += 1) {
    const farmer = await createFarmer(db, { email: `m14-equal-${index}@example.test` });
    expected.push(await insertOffer(db, {
      ownerUserId: farmer.userId,
      categoryId: category.id,
      anchorId: anchor.lastID,
      name: `Equal Tomato ${index}`,
      price: 25,
      minor: 2500,
    }));
  }
  const received = [];
  let cursor = null;
  let pages = 0;
  do {
    const query = cursor ? `/api/catalogue/tomato/offers?limit=2&cursor=${encodeURIComponent(cursor)}` : "/api/catalogue/tomato/offers?limit=2";
    const page = await request(query);
    assert.equal(page.status, 200, JSON.stringify(page.data));
    assert.equal(page.data.total, 5);
    assert.equal(page.data.limit, 2);
    received.push(...page.data.offers);
    cursor = page.data.next_cursor;
    pages += 1;
    assert.ok(pages < 10);
  } while (cursor);
  assert.equal(pages, 3);
  assert.equal(received.length, 5);
  assert.equal(new Set(received.map((offer) => offer.offer_id)).size, 5);
  assert.deepEqual(received.map((offer) => offer.offer_id), expected.sort((left, right) => left - right));
  assert.deepEqual(received.map((offer) => offer.price), [25, 25, 25, 25, 25]);
  assert.equal((await request("/api/catalogue/tomato/offers?cursor=not-a-cursor")).status, 400);
  assert.equal((await request("/api/catalogue/apple/offers?cursor=" + encodeURIComponent(cursor || ""))).status, 400);
  const empty = await request("/api/catalogue/tomato/offers?limit=2&cursor=" + encodeURIComponent("AAAA"));
  assert.equal(empty.status, 400);
});
