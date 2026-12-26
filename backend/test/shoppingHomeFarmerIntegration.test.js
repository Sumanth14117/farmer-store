"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "shopping-home-integration-secret-never-use-in-production-123";
process.env.ENV_FILE = path.join(os.tmpdir(), "absent-shopping-home.env");
process.env.DB_FILE = ":memory:";
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.PRODUCT_WRITE_RATE_LIMIT_MAX = "1000";

const db = require("../db");
const { createApp } = require("../index");
const { all, get, run } = require("../sqlite");
const { backfillCatalogueLinks } = require("../catalogueAssociation");

let emailSequence = 0;

async function startCase(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-shopping-home-"));
  const database = db.createDatabase(path.join(directory, "shopping-home.sqlite"));
  await database.ready;
  const app = createApp({ database, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const api = {
    database,
    async request(url, { token, method = "GET", body } = {}) {
      const headers = { ...(body === undefined ? {} : { "Content-Type": "application/json" }) };
      if (token) headers.Authorization = `Bearer ${token}`;
      const response = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, data: await response.json().catch(() => null) };
    },
  };
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await database.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return api;
}

async function signup(api, name) {
  emailSequence += 1;
  const result = await api.request("/auth/signup", {
    method: "POST",
    body: { name, email: `shopping-home.${emailSequence}.${Date.now()}@example.test`, password: "shopping-home-password-123" },
  });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  await run(api.database, "UPDATE users SET email_verified=1, email_verified_at=COALESCE(email_verified_at,CURRENT_TIMESTAMP) WHERE id=?", [result.data.user.id]);
  return result.data;
}

async function makeFarmer(api, name, farmName = `${name} Farm`) {
  const account = await signup(api, name);
  await run(api.database, "UPDATE users SET role='farmer' WHERE id=?", [account.user.id]);
  await run(api.database, `INSERT INTO farmer_applications(user_id,status,farm_name,full_name,public_id,city_village,district,state)
    VALUES(?,'approved',?,?,?,?,?,?)`, [account.user.id, farmName, name, crypto.randomUUID(), "Test Village", "Test District", "Test State"]);
  return account;
}

async function makeAdmin(api, name) {
  const account = await signup(api, name);
  await run(api.database, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [account.user.id]);
  return account;
}

async function categoryByName(api, normalizedName) {
  const row = await get(api.database, "SELECT id FROM product_categories WHERE normalized_name=? AND active=TRUE", [normalizedName]);
  assert.ok(row, `${normalizedName} category exists`);
  return row.id;
}

async function vegetableCategory(api) {
  return categoryByName(api, "vegetables");
}

async function insertAnchor(api, { slug, name, categoryId, unit = "kg" }) {
  const normalizedName = name.trim().toLowerCase();
  const result = await run(api.database, `INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,
    quantity,reserved_quantity,available,approval_status,category_id,owner_user_id,is_demo,updated_at,catalogue_seed_key)
    VALUES(?,?,?,1,100,?,?,0,0,0,'pending',?,NULL,0,CURRENT_TIMESTAMP,?)`,
  [name, normalizedName, `${name} catalogue anchor`, unit, unit, categoryId, `m14:${slug}`]);
  return result.lastID;
}

async function createFarmerProduct(api, token, body) {
  return api.request("/products/farmer", {
    token,
    method: "POST",
    body: {
      description: "Integration test farmer listing.",
      price: 37.5,
      unit: "kg",
      quantity: 9,
      available: true,
      location: "Test Farm",
      ...body,
    },
  });
}

async function approve(api, token, productId) {
  const detail = await api.request(`/admin/products/${productId}`, { token });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.match(detail.data.product.content_version, /^[0-9a-f]{64}$/);
  const result = await api.request(`/admin/products/${productId}/approve`, {
    token,
    method: "POST",
    body: { content_version: detail.data.product.content_version },
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
}

async function insertLegacyProduct(api, {
  farmerId,
  categoryId,
  name,
  price,
  quantity = 6,
  approved = "approved",
  available = 1,
  isDemo = 0,
  archived = false,
}) {
  const normalized = name.trim().toLowerCase();
  const result = await run(api.database, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at,archived_at)
    VALUES(?,?,?,'Legacy unlinked farmer listing',?,?, 'kg','kg',?,0,?,?,?,?,CURRENT_TIMESTAMP,?)`,
  [farmerId, name, normalized, price, Math.round(price * 100), quantity, available, approved, categoryId, isDemo, archived ? "2026-01-01 00:00:00" : null]);
  return result.lastID;
}

test("a farmer product created and approved through normal APIs appears on the shopping home", async (t) => {
  const api = await startCase(t);
  const farmer = await makeFarmer(api, "Integration Farmer", "Integration Farm");
  const admin = await makeAdmin(api, "Integration Admin");
  const categoryId = await vegetableCategory(api);
  const tomatoAnchor = await insertAnchor(api, { slug: "tomato", name: "Tomato", categoryId });

  const created = await createFarmerProduct(api, farmer.accessToken, {
    name: "Tomato",
    category_id: categoryId,
    price: 37.5,
    quantity: 9,
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.product.catalogue_product_id, tomatoAnchor, "normal creation associates the matching catalogue anchor");
  assert.equal(created.data.product.approval_status, "pending", "association keeps the normal moderation workflow");

  const invalidEdit = await api.request(`/products/mine/${created.data.product.id}`, {
    token: farmer.accessToken,
    method: "PATCH",
    body: { catalogue_product_id: 999999 },
  });
  assert.equal(invalidEdit.status, 400, "editing to a nonexistent catalogue ID is rejected");
  const ordinaryEdit = await api.request(`/products/mine/${created.data.product.id}`, {
    token: farmer.accessToken,
    method: "PATCH",
    body: { price: 37.5 },
  });
  assert.equal(ordinaryEdit.status, 200, JSON.stringify(ordinaryEdit.data));
  assert.equal(ordinaryEdit.data.product.catalogue_product_id, tomatoAnchor, "an ordinary edit keeps the existing association");
  const onionAnchor = await insertAnchor(api, { slug: "onion", name: "Onion", categoryId });
  const reassigned = await api.request(`/products/mine/${created.data.product.id}`, {
    token: farmer.accessToken,
    method: "PATCH",
    body: { catalogue_product_id: onionAnchor },
  });
  assert.equal(reassigned.status, 200, JSON.stringify(reassigned.data));
  assert.equal(reassigned.data.product.catalogue_product_id, onionAnchor, "a validated edit can change the catalogue association");
  const relinked = await api.request(`/products/mine/${created.data.product.id}`, {
    token: farmer.accessToken,
    method: "PATCH",
    body: { catalogue_product_id: tomatoAnchor },
  });
  assert.equal(relinked.status, 200, JSON.stringify(relinked.data));
  assert.equal(relinked.data.product.catalogue_product_id, tomatoAnchor, "the edit can restore the correct association");

  const invalid = await createFarmerProduct(api, farmer.accessToken, {
    name: "Invalid Catalogue Link",
    category_id: categoryId,
    catalogue_product_id: 999999,
  });
  assert.equal(invalid.status, 400, "nonexistent catalogue IDs are rejected");
  const ownProduct = await createFarmerProduct(api, farmer.accessToken, {
    name: "Own Product Link",
    category_id: categoryId,
    catalogue_product_id: created.data.product.id,
  });
  assert.equal(ownProduct.status, 400, "a farmer product cannot be used as a catalogue anchor");

  await approve(api, admin.accessToken, created.data.product.id);
  const home = await api.request("/catalogue/shopping-home?q=Tomato&limit=60");
  assert.equal(home.status, 200, JSON.stringify(home.data));
  const tomato = home.data.products.find((product) => product.slug === "tomato");
  assert.ok(tomato, "catalogue tomato is present");
  assert.equal(tomato.available_offer_count, 1);
  assert.equal(tomato.offers.length, 1);
  assert.equal(tomato.offers[0].product_id, created.data.product.id);
  assert.equal(tomato.offers[0].price, 37.5);
  assert.equal(tomato.offers[0].quantity, 9);
  assert.equal(tomato.offers[0].farmer_name, "Integration Farm");
  assert.equal(tomato.offers[0].available, true);

  const farmerTwo = await makeFarmer(api, "Explicit Farmer", "Explicit Farm");
  const explicit = await createFarmerProduct(api, farmerTwo.accessToken, {
    name: "Cherry Tomatoes",
    category_id: categoryId,
    price: 42.25,
    quantity: 4,
    catalogue_product_id: tomatoAnchor,
  });
  assert.equal(explicit.status, 201, JSON.stringify(explicit.data));
  assert.equal(explicit.data.product.catalogue_product_id, tomatoAnchor, "a validated explicit catalogue ID is accepted");
  await approve(api, admin.accessToken, explicit.data.product.id);
  const afterExplicit = await api.request("/catalogue/shopping-home?q=Tomato&limit=60");
  const tomatoAfter = afterExplicit.data.products.find((product) => product.slug === "tomato");
  assert.deepEqual(tomatoAfter.offers.map((offer) => offer.price), [37.5, 42.25], "offers stay sorted by real price");
  assert.equal(new Set(tomatoAfter.offers.map((offer) => offer.product_id)).size, 2);

  const duplicate = await createFarmerProduct(api, farmerTwo.accessToken, {
    name: "Second Tomato Listing",
    category_id: categoryId,
    catalogue_product_id: tomatoAnchor,
  });
  assert.equal(duplicate.status, 409, "one farmer cannot link two active listings to the same catalogue product");
});

test("legacy unlinked listings use exact fallback, backfill safely and ambiguous names stay unlinked", async (t) => {
  const api = await startCase(t);
  const farmer = await makeFarmer(api, "Legacy Farmer", "Legacy Farm");
  const ambiguousFarmer = await makeFarmer(api, "Ambiguous Farmer", "Ambiguous Farm");
  const categoryId = await vegetableCategory(api);
  const onionAnchor = await insertAnchor(api, { slug: "onion", name: "Onion", categoryId });
  await insertAnchor(api, { slug: "tomato", name: "Tomato", categoryId });
  await insertAnchor(api, { slug: "tomato-extra", name: "Tomato", categoryId });

  const legacyOnion = await insertLegacyProduct(api, {
    farmerId: farmer.user.id,
    categoryId,
    name: "Onion",
    price: 22.25,
    quantity: 7,
  });
  const fallback = await api.request("/catalogue/shopping-home?q=Onion&limit=60");
  assert.equal(fallback.status, 200, JSON.stringify(fallback.data));
  const onion = fallback.data.products.find((product) => product.slug === "onion");
  assert.equal(onion.available_offer_count, 1, "an exact legacy listing is a fallback offer before backfill");
  assert.equal(onion.offers[0].product_id, legacyOnion);
  assert.equal(onion.offers[0].price, 22.25);
  assert.equal(onion.offers[0].quantity, 7);
  assert.equal(onion.offers[0].farmer_name, "Legacy Farm");
  assert.equal((await get(api.database, "SELECT catalogue_product_id FROM products WHERE id=?", [legacyOnion])).catalogue_product_id, null);

  const backfill = await backfillCatalogueLinks(api.database);
  assert.equal(backfill.linked, 1);
  assert.equal(backfill.ambiguous, 0);
  assert.equal((await get(api.database, "SELECT catalogue_product_id FROM products WHERE id=?", [legacyOnion])).catalogue_product_id, onionAnchor);
  const afterBackfill = await api.request("/catalogue/shopping-home?q=Onion&limit=60");
  assert.equal(afterBackfill.status, 200);
  assert.equal(afterBackfill.data.products.find((product) => product.slug === "onion").available_offer_count, 1, "fallback and linked rows are not duplicated");

  const legacyTomato = await insertLegacyProduct(api, {
    farmerId: ambiguousFarmer.user.id,
    categoryId,
    name: "Tomato",
    price: 18.5,
    quantity: 5,
  });
  const ambiguousHome = await api.request("/catalogue/shopping-home?q=Tomato&limit=60");
  assert.equal(ambiguousHome.status, 200);
  const ambiguousTomato = ambiguousHome.data.products.find((product) => product.slug === "tomato");
  assert.equal(ambiguousTomato.available_offer_count, 0, "an ambiguous name never guesses an anchor");
  assert.deepEqual(ambiguousTomato.offers, []);
  const ambiguousUnmatched = await api.request("/catalogue/shopping-home/unmatched?q=Tomato&limit=60");
  assert.equal(ambiguousUnmatched.status, 200, JSON.stringify(ambiguousUnmatched.data));
  assert.ok(ambiguousUnmatched.data.offers.some((offer) => offer.product_id === legacyTomato), "ambiguous eligible listing remains visible in the unmatched section");

  const created = await createFarmerProduct(api, ambiguousFarmer.accessToken, {
    name: "Tomato",
    category_id: categoryId,
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.product.catalogue_product_id, null, "ambiguous automatic mapping stays unlinked");
  assert.equal((await get(api.database, "SELECT catalogue_product_id FROM products WHERE id=?", [legacyTomato])).catalogue_product_id, null);

  const secondBackfill = await backfillCatalogueLinks(api.database);
  assert.ok(secondBackfill.ambiguous >= 2, "legacy and new ambiguous listings are reported and skipped");
  assert.equal((await get(api.database, "SELECT catalogue_product_id FROM products WHERE id=?", [legacyTomato])).catalogue_product_id, null);
  assert.equal((await all(api.database, "SELECT id FROM products WHERE owner_user_id IS NOT NULL AND catalogue_product_id IS NOT NULL")).length, 1);
});

test("a farmer's linked offer and exact unlinked legacy listing both stay visible, counted and purchasable after safe backfill", async (t) => {
  const api = await startCase(t);
  const farmer = await makeFarmer(api, "Same Owner Farmer", "Same Owner Farm");
  const admin = await makeAdmin(api, "Same Owner Admin");
  const categoryId = await vegetableCategory(api);
  const tomatoAnchor = await insertAnchor(api, { slug: "tomato", name: "Tomato", categoryId });

  const linked = await createFarmerProduct(api, farmer.accessToken, {
    name: "Tomato",
    category_id: categoryId,
    price: 47.5,
    quantity: 6,
  });
  assert.equal(linked.status, 201, JSON.stringify(linked.data));
  assert.equal(linked.data.product.catalogue_product_id, tomatoAnchor, "the first listing links to the anchor");
  await approve(api, admin.accessToken, linked.data.product.id);
  const linkedId = linked.data.product.id;

  const legacyId = await insertLegacyProduct(api, {
    farmerId: farmer.user.id,
    categoryId,
    name: "Tomato",
    price: 33.25,
    quantity: 4,
  });
  assert.equal((await get(api.database, "SELECT catalogue_product_id FROM products WHERE id=?", [legacyId])).catalogue_product_id, null,
    "the legacy listing starts unlinked with an exact matching name and unit");

  const listings = [
    { id: linkedId, price: 47.5, quantity: 6 },
    { id: legacyId, price: 33.25, quantity: 4 },
  ];

  async function assertVisibleOnce() {
    const home = await api.request("/catalogue/shopping-home?q=Tomato&limit=60");
    assert.equal(home.status, 200, JSON.stringify(home.data));
    const tomato = home.data.products.find((product) => product.slug === "tomato");
    assert.equal(tomato.available_offer_count, 2, "both listings are counted");
    assert.equal(tomato.offers.length, 2, "both listings appear in the shopping home");
    assert.equal(new Set(tomato.offers.map((offer) => offer.product_id)).size, 2, "no listing is duplicated");
    for (const listing of listings) {
      const matches = tomato.offers.filter((offer) => offer.product_id === listing.id);
      assert.equal(matches.length, 1, `listing ${listing.id} appears once`);
      assert.equal(matches[0].price, listing.price);
      assert.equal(matches[0].quantity, listing.quantity);
    }

    const offers = await api.request("/catalogue/tomato/offers?limit=60");
    assert.equal(offers.status, 200, JSON.stringify(offers.data));
    assert.equal(offers.data.total, 2);
    assert.equal(offers.data.offers.length, 2);
    assert.deepEqual(new Set(offers.data.offers.map((offer) => offer.product_id)), new Set([linkedId, legacyId]));

    const list = await api.request("/catalogue?q=Tomato&limit=60");
    assert.equal(list.status, 200, JSON.stringify(list.data));
    assert.equal(list.data.products.find((product) => product.slug === "tomato").available_offer_count, 2);

    const unmatched = await api.request("/catalogue/shopping-home/unmatched?q=Tomato&limit=60");
    assert.equal(unmatched.status, 200, JSON.stringify(unmatched.data));
    assert.equal(unmatched.data.offers.some((offer) => offer.product_id === linkedId || offer.product_id === legacyId), false,
      "exact-matched listings are not duplicated in the unmatched result");

    for (const listing of listings) {
      const product = await api.request(`/products/${listing.id}`);
      assert.equal(product.status, 200, JSON.stringify(product.data));
      assert.equal(product.data.product.price, listing.price, "fresh cart validation sees the correct price");
      assert.equal(product.data.product.quantity, listing.quantity, "fresh cart validation sees the correct stock");
      assert.equal(product.data.product.available, true);
    }
  }

  await assertVisibleOnce();

  const backfill = await backfillCatalogueLinks(api.database);
  assert.equal(backfill.linked, 0, "the conflicting legacy listing is not linked by backfill");
  assert.equal(backfill.conflicts, 1, "backfill keeps the same-owner ownership conflict");
  assert.equal((await get(api.database, "SELECT catalogue_product_id FROM products WHERE id=?", [legacyId])).catalogue_product_id, null,
    "the conflicting legacy listing remains unlinked after backfill");
  await assertVisibleOnce();
});

test("category tie-break resolves duplicate anchor names and keeps the legacy listing unlinked", async (t) => {
  const api = await startCase(t);
  const farmer = await makeFarmer(api, "Tie Farmer", "Tie Farm");
  const vegetables = await vegetableCategory(api);
  const fruits = await categoryByName(api, "fruits");
  await insertAnchor(api, { slug: "tomato", name: "Tomato", categoryId: vegetables });
  await insertAnchor(api, { slug: "apple", name: "Tomato", categoryId: fruits });

  const legacyId = await insertLegacyProduct(api, {
    farmerId: farmer.user.id,
    categoryId: vegetables,
    name: "Tomato",
    price: 28.75,
    quantity: 5,
  });

  const vegetableOffers = await api.request("/catalogue/tomato/offers?limit=60");
  assert.equal(vegetableOffers.status, 200, JSON.stringify(vegetableOffers.data));
  assert.equal(vegetableOffers.data.total, 1);
  assert.equal(vegetableOffers.data.offers.length, 1);
  const offer = vegetableOffers.data.offers[0];
  assert.equal(offer.product_id, legacyId);
  assert.equal(offer.price, 28.75);
  assert.equal(offer.quantity, 5);
  assert.equal(offer.available, true);
  assert.equal(offer.farmer_name, "Tie Farm");

  const fruitOffers = await api.request("/catalogue/apple/offers?limit=60");
  assert.equal(fruitOffers.status, 200, JSON.stringify(fruitOffers.data));
  assert.equal(fruitOffers.data.total, 0, "the category tie-break does not place the listing under the other anchor");
  assert.equal(fruitOffers.data.offers.length, 0);

  const home = await api.request("/catalogue/shopping-home?q=Tomato&limit=60");
  assert.equal(home.status, 200, JSON.stringify(home.data));
  const tomato = home.data.products.find((product) => product.slug === "tomato");
  assert.equal(tomato.available_offer_count, 1, "ShoppingHome counts the resolved listing exactly once");
  assert.deepEqual(tomato.offers.map((entry) => entry.product_id), [legacyId]);
  assert.equal(tomato.offers[0].price, 28.75);

  const list = await api.request("/catalogue?q=Tomato&limit=60");
  assert.equal(list.status, 200, JSON.stringify(list.data));
  assert.equal(list.data.products.find((product) => product.slug === "tomato").available_offer_count, 1);

  const unmatched = await api.request("/catalogue/shopping-home/unmatched?q=Tomato&limit=60");
  assert.equal(unmatched.status, 200, JSON.stringify(unmatched.data));
  assert.equal(unmatched.data.total, 0, "a category-resolved listing is not duplicated in unmatched");
  assert.equal(unmatched.data.offers.some((entry) => entry.product_id === legacyId), false);

  assert.equal((await get(api.database, "SELECT catalogue_product_id FROM products WHERE id=?", [legacyId])).catalogue_product_id, null,
    "reading the endpoint does not perform a backfill");
});

test("duplicate anchor names stay unmatched when category cannot resolve the ambiguity", async (t) => {
  const api = await startCase(t);
  const farmer = await makeFarmer(api, "Ambiguous Tie Farmer", "Ambiguous Tie Farm");
  const vegetables = await vegetableCategory(api);
  const fruits = await categoryByName(api, "fruits");
  const other = await get(api.database, "SELECT id FROM product_categories WHERE active=TRUE AND id NOT IN (?,?) ORDER BY id LIMIT 1", [vegetables, fruits]);
  assert.ok(other, "an unrelated category exists");
  await insertAnchor(api, { slug: "tomato", name: "Tomato", categoryId: vegetables });
  await insertAnchor(api, { slug: "apple", name: "Tomato", categoryId: fruits });

  const legacyId = await insertLegacyProduct(api, {
    farmerId: farmer.user.id,
    categoryId: other.id,
    name: "Tomato",
    price: 22.5,
    quantity: 4,
  });

  const vegetableOffers = await api.request("/catalogue/tomato/offers?limit=60");
  assert.equal(vegetableOffers.status, 200, JSON.stringify(vegetableOffers.data));
  assert.equal(vegetableOffers.data.total, 0);
  const fruitOffers = await api.request("/catalogue/apple/offers?limit=60");
  assert.equal(fruitOffers.status, 200, JSON.stringify(fruitOffers.data));
  assert.equal(fruitOffers.data.total, 0);

  const home = await api.request("/catalogue/shopping-home?q=Tomato&limit=60");
  assert.equal(home.status, 200, JSON.stringify(home.data));
  assert.equal(home.data.products.find((product) => product.slug === "tomato").available_offer_count, 0);

  const unmatched = await api.request("/catalogue/shopping-home/unmatched?q=Tomato&limit=60");
  assert.equal(unmatched.status, 200, JSON.stringify(unmatched.data));
  assert.equal(unmatched.data.total, 1);
  assert.equal(unmatched.data.offers[0].product_id, legacyId);
  assert.equal(unmatched.data.offers[0].price, 22.5);
  assert.equal(unmatched.data.offers[0].quantity, 4);
  assert.equal(unmatched.data.offers[0].farmer_name, "Ambiguous Tie Farm");
  assert.equal((await get(api.database, "SELECT catalogue_product_id FROM products WHERE id=?", [legacyId])).catalogue_product_id, null,
    "an unresolved listing is never assigned to an arbitrary anchor");
});

test("an approved non-exact farmer listing appears once in the unmatched section, then moves to its catalogue product after association", async (t) => {
  const api = await startCase(t);
  const farmer = await makeFarmer(api, "Unmatched Farmer", "Unmatched Farm");
  const admin = await makeAdmin(api, "Unmatched Admin");
  const categoryId = await vegetableCategory(api);
  const tomatoAnchor = await insertAnchor(api, { slug: "tomato", name: "Tomato", categoryId });

  const created = await createFarmerProduct(api, farmer.accessToken, {
    name: "Farm Fresh Tomatoes",
    category_id: categoryId,
    price: 44.25,
    unit: "kg",
    quantity: 8,
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.product.catalogue_product_id, null, "non-exact listing stays unlinked");
  const productId = created.data.product.id;

  const beforeApproval = await api.request("/catalogue/shopping-home/unmatched?q=Farm%20Fresh&limit=60");
  assert.equal(beforeApproval.status, 200, JSON.stringify(beforeApproval.data));
  assert.equal(beforeApproval.data.total, 0, "pending listing is not public");

  await approve(api, admin.accessToken, productId);
  const home = await api.request("/catalogue/shopping-home?q=Tomato&limit=60");
  assert.equal(home.status, 200, JSON.stringify(home.data));
  assert.equal(home.data.products.find((product) => product.slug === "tomato").available_offer_count, 0, "unmatched listing is not guessed into the catalogue card");

  const unmatched = await api.request("/catalogue/shopping-home/unmatched?q=Farm%20Fresh&limit=60");
  assert.equal(unmatched.status, 200, JSON.stringify(unmatched.data));
  assert.equal(unmatched.data.total, 1);
  const offer = unmatched.data.offers[0];
  assert.equal(offer.product_id, productId);
  assert.equal(offer.name, "Farm Fresh Tomatoes", "actual farmer listing name is shown");
  assert.equal(offer.price, 44.25);
  assert.equal(offer.unit, "kg");
  assert.equal(offer.quantity, 8);
  assert.equal(offer.farmer_name, "Unmatched Farm");
  assert.equal(offer.available, true);

  const linked = await api.request(`/products/mine/${productId}`, {
    token: farmer.accessToken,
    method: "PATCH",
    body: { catalogue_product_id: tomatoAnchor },
  });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  assert.equal(linked.data.product.catalogue_product_id, tomatoAnchor);
  assert.equal(linked.data.product.approval_status, "pending", "association edit keeps the moderation workflow");
  await approve(api, admin.accessToken, productId);

  const unmatchedAfter = await api.request("/catalogue/shopping-home/unmatched?q=Farm%20Fresh&limit=60");
  assert.equal(unmatchedAfter.status, 200, JSON.stringify(unmatchedAfter.data));
  assert.equal(unmatchedAfter.data.total, 0, "linked listing is removed from the unmatched section");
  const homeAfter = await api.request("/catalogue/shopping-home?q=Tomato&limit=60");
  const tomatoAfter = homeAfter.data.products.find((product) => product.slug === "tomato");
  assert.equal(tomatoAfter.offers.filter((entry) => entry.product_id === productId).length, 1, "listing appears exactly once after association");
  assert.equal(tomatoAfter.available_offer_count, 1);
});

test("category is only a tie-breaker, ambiguous listings stay unlinked and visible, and ineligible listings are excluded from unmatched offers", async (t) => {
  const api = await startCase(t);
  const farmerOne = await makeFarmer(api, "Category Farmer", "Category Farm");
  const farmerTwo = await makeFarmer(api, "Ambiguous Farmer", "Ambiguous Farm");
  const admin = await makeAdmin(api, "Category Admin");
  const vegetables = await vegetableCategory(api);
  const fruits = await categoryByName(api, "fruits");
  const tomatoAnchor = await insertAnchor(api, { slug: "tomato", name: "Tomato", categoryId: vegetables });

  const differentCategory = await createFarmerProduct(api, farmerOne.accessToken, {
    name: "Tomato",
    category_id: fruits,
    price: 33.5,
    unit: "kg",
    quantity: 4,
  });
  assert.equal(differentCategory.status, 201, JSON.stringify(differentCategory.data));
  assert.equal(differentCategory.data.product.catalogue_product_id, tomatoAnchor, "unique exact name and unit links even when category differs");
  await approve(api, admin.accessToken, differentCategory.data.product.id);
  const visible = await api.request("/catalogue/shopping-home?q=Tomato&limit=60");
  assert.equal(visible.status, 200, JSON.stringify(visible.data));
  const tomato = visible.data.products.find((product) => product.slug === "tomato");
  assert.ok(tomato.offers.some((offer) => offer.product_id === differentCategory.data.product.id), "exact name/unit listing is visible in the catalogue grid");
  const unmatchedExact = await api.request("/catalogue/shopping-home/unmatched?q=Tomato&limit=60");
  assert.equal(unmatchedExact.data.offers.some((offer) => offer.product_id === differentCategory.data.product.id), false, "linked exact listing is not duplicated in unmatched");

  await insertAnchor(api, { slug: "tomato-extra", name: "Tomato", categoryId: vegetables });
  const ambiguous = await createFarmerProduct(api, farmerTwo.accessToken, {
    name: "Tomato",
    category_id: vegetables,
    price: 29.75,
    unit: "kg",
    quantity: 6,
  });
  assert.equal(ambiguous.status, 201, JSON.stringify(ambiguous.data));
  assert.equal(ambiguous.data.product.catalogue_product_id, null, "two matching anchors stay ambiguous and unlinked");
  await approve(api, admin.accessToken, ambiguous.data.product.id);
  const unmatched = await api.request("/catalogue/shopping-home/unmatched?q=Tomato&limit=60");
  assert.equal(unmatched.status, 200, JSON.stringify(unmatched.data));
  assert.ok(unmatched.data.offers.some((offer) => offer.product_id === ambiguous.data.product.id), "ambiguous listing is visible in unmatched section");
  const home = await api.request("/catalogue/shopping-home?q=Tomato&limit=60");
  assert.equal(home.data.products.find((product) => product.slug === "tomato").offers.some((offer) => offer.product_id === ambiguous.data.product.id), false, "ambiguous listing is not guessed into the catalogue grid");

  const pending = await createFarmerProduct(api, farmerTwo.accessToken, {
    name: "Ineligible Pending Listing",
    category_id: vegetables,
    price: 12,
    unit: "kg",
    quantity: 3,
  });
  assert.equal(pending.status, 201, JSON.stringify(pending.data));
  await insertLegacyProduct(api, { farmerId: farmerOne.user.id, categoryId: vegetables, name: "Ineligible Out Of Stock", price: 11, quantity: 0 });
  await insertLegacyProduct(api, { farmerId: farmerOne.user.id, categoryId: vegetables, name: "Ineligible Unavailable", price: 12, quantity: 3, available: 0 });
  await insertLegacyProduct(api, { farmerId: farmerOne.user.id, categoryId: vegetables, name: "Ineligible Rejected", price: 13, quantity: 3, approved: "rejected" });
  await insertLegacyProduct(api, { farmerId: farmerOne.user.id, categoryId: vegetables, name: "Ineligible Archived", price: 14, quantity: 3, archived: true });
  await insertLegacyProduct(api, { farmerId: farmerOne.user.id, categoryId: vegetables, name: "Ineligible Demo", price: 15, quantity: 3, isDemo: 1 });
  await run(api.database, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,is_demo,updated_at,archived_at)
    VALUES(NULL,'Ineligible Ownerless','ineligible ownerless','Ownerless row',16,1600,'kg','kg',3,0,1,'approved',?,0,CURRENT_TIMESTAMP,NULL)`, [vegetables]);
  const ineligible = await api.request("/catalogue/shopping-home/unmatched?q=Ineligible&limit=60");
  assert.equal(ineligible.status, 200, JSON.stringify(ineligible.data));
  assert.equal(ineligible.data.total, 0, "pending, rejected, archived, demo, ownerless, unavailable and out-of-stock listings are excluded");
});
