const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// M19 advanced comparison and offers. Every fixture is isolated in its own temporary database,
// so these assertions never read or write the development catalogue.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m19-comparison-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m19-comparison-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get } = require("../sqlite");
const { normalizeProductSearchText } = require("../productSearch");

let server;
let base;
const ids = {};

async function request(url, { method = "GET", body, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

async function addFarmer(name, { consent = 1, status = "approved" } = {}) {
  const email = `m19-${name.replace(/\s+/g, "-").toLowerCase()}@example.test`;
  const user = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES(?,?,?, 'farmer','active')", [name, email, "m19-test-password-hash"]);
  await run(db, "INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent) VALUES(?,?,?,?,?,?,?,?,?,?)",
    [user.lastID, crypto.randomUUID(), status, name, name, "Karnataka", "Mysuru", "Mysuru", "570001", consent]);
  return user.lastID;
}

async function addProduct({ owner, name, priceMinor, unit, quantity, available = 1, updatedAt = "2026-01-01 00:00:00", categoryId }) {
  const result = await run(db,
    "INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,owner_user_id,category_id,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'approved',?,?,?)",
    [name, normalizeProductSearchText(name), "M19 comparison fixture", priceMinor / 100, priceMinor, unit, normalizeProductSearchText(unit), quantity, available, owner, categoryId, updatedAt]);
  return result.lastID;
}

async function addReview(userId, productId, productName, rating) {
  await run(db, "INSERT INTO reviews(user_id,product_id,product_name,rating,review) VALUES(?,?,?,?,?)",
    [userId, productId, productName, rating, "M19 verified purchase fixture review."]);
}

test.before(async () => {
  await db.ready;
  const category = await get(db, "SELECT id,name FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  ids.categoryId = category.id;
  ids.categoryName = category.name;

  ids.farmerA = await addFarmer("M19 Farm Alpha");
  ids.farmerB = await addFarmer("M19 Farm Beta");
  ids.farmerC = await addFarmer("M19 Farm Gamma");
  ids.hiddenFarmer = await addFarmer("M19 Hidden Farm", { consent: 0 });
  ids.pendingFarmer = await addFarmer("M19 Pending Farm", { status: "pending" });

  ids.kgA = await addProduct({ owner: ids.farmerA, name: "M19 Tomato", priceMinor: 15000, unit: "kg", quantity: 10, updatedAt: "2026-01-01 00:00:00", categoryId: ids.categoryId });
  ids.g250B = await addProduct({ owner: ids.farmerB, name: "M19 Tomato", priceMinor: 3000, unit: "250 g", quantity: 12, updatedAt: "2026-03-01 00:00:00", categoryId: ids.categoryId });
  ids.g500C = await addProduct({ owner: ids.farmerC, name: "M19 Tomato", priceMinor: 9000, unit: "500 g", quantity: 3, updatedAt: "2026-02-01 00:00:00", categoryId: ids.categoryId });
  ids.eachA = await addProduct({ owner: ids.farmerA, name: "M19 Tomato", priceMinor: 500, unit: "each", quantity: 20, categoryId: ids.categoryId });
  ids.soldOutB = await addProduct({ owner: ids.farmerB, name: "M19 Tomato", priceMinor: 9900, unit: "kg", quantity: 0, categoryId: ids.categoryId });
  ids.hidden = await addProduct({ owner: ids.hiddenFarmer, name: "M19 Tomato", priceMinor: 40000, unit: "kg", quantity: 9, categoryId: ids.categoryId });
  ids.pending = await addProduct({ owner: ids.pendingFarmer, name: "M19 Tomato", priceMinor: 1100, unit: "kg", quantity: 9, categoryId: ids.categoryId });
  ids.hiddenPublicId = (await get(db, "SELECT public_id FROM farmer_applications WHERE user_id=?", [ids.hiddenFarmer])).public_id;
  ids.farmerAPublicId = (await get(db, "SELECT public_id FROM farmer_applications WHERE user_id=?", [ids.farmerA])).public_id;
  ids.riceA = await addProduct({ owner: ids.farmerA, name: "M19 Rice", priceMinor: 6000, unit: "kg", quantity: 40, categoryId: ids.categoryId });
  ids.riceB = await addProduct({ owner: ids.farmerB, name: "M19 Rice", priceMinor: 5500, unit: "kg", quantity: 40, categoryId: ids.categoryId });

  // Reviews are inserted directly: the public read path must aggregate them, and review
  // creation itself is already covered by the review route tests.
  const buyerOne = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES('M19 Buyer One','m19-buyer-one@example.test','hash','customer','active')");
  const buyerTwo = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES('M19 Buyer Two','m19-buyer-two@example.test','hash','customer','active')");
  const buyerThree = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES('M19 Buyer Three','m19-buyer-three@example.test','hash','customer','active')");
  await addReview(buyerOne.lastID, ids.kgA, "M19 Tomato", 5);
  await addReview(buyerTwo.lastID, ids.kgA, "M19 Tomato", 4);
  await addReview(buyerThree.lastID, ids.g500C, "M19 Tomato", 3);

  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("M19 groups the same product across farmers and keeps incompatible units apart", async () => {
  const result = await request("/marketplace/price-comparison?q=M19%20Tomato&limit=10");
  assert.equal(result.response.status, 200, JSON.stringify(result.data));
  const kg = result.data.groups.find((group) => group.unit === "kg");
  assert.ok(kg, "kg, 250 g and 500 g offers must share one kg comparison");
  assert.equal(kg.offer_count, 4);
  assert.equal(kg.farmer_count, 4);
  assert.deepEqual(kg.units.sort(), ["250 g", "500 g", "kg"]);
  assert.equal(kg.comparison_basis, "normalized");

  const each = result.data.groups.find((group) => group.unit === "each");
  assert.ok(each, "count offers must never join a mass comparison");
  assert.equal(each.comparison_basis, "normalized");
  assert.equal(each.offer_count, 1);

  // Directory consent gates the nearby directory and the public profile, not the product-linked
  // offer name. The profile for this farm must still be unavailable.
  assert.equal(kg.offers.some((offer) => offer.product_id === ids.hidden), true, "a product-linked offer stays comparable");
  assert.equal((await request(`/marketplace/farmers/${ids.hiddenPublicId}`)).response.status, 404, "directory consent still hides the profile");
  assert.equal((await request(`/marketplace/farmers/${ids.farmerAPublicId}`)).response.status, 200, "a consented farm profile stays reachable");
  assert.equal(kg.offers.find((offer) => offer.product_id === ids.kgA).farmer_profile_available, true, "a consented farm advertises a working profile");
  assert.equal(kg.offers.find((offer) => offer.product_id === ids.hidden).farmer_profile_available, false, "a consent-off farm never advertises a profile");
  assert.equal(kg.offers.some((offer) => offer.product_id === ids.pending), false, "a farm without approval must not appear");
  assert.equal(kg.offers.some((offer) => offer.product_id === ids.soldOutB), false, "a sold-out offer must not appear in the available scan");
  assert.equal(JSON.stringify(result.data).includes("owner_user_id"), false, "internal account ids must never be returned");
  assert.equal(JSON.stringify(result.data).includes("latitude"), false);
  assert.equal(result.data.distance_available, false);
  assert.equal(result.data.low_stock_threshold, 5);
});

test("M19 normalised unit prices are derived, stated prices are preserved and the cheapest offer wins", async () => {
  const result = await request("/marketplace/price-comparison?q=M19%20Tomato&limit=10");
  const kg = result.data.groups.find((group) => group.unit === "kg");
  const byId = new Map(kg.offers.map((offer) => [offer.product_id, offer]));

  assert.equal(byId.get(ids.g250B).price, 30, "the stated price must not be rewritten");
  assert.equal(byId.get(ids.g250B).unit, "250 g");
  assert.equal(byId.get(ids.g250B).price_per_base_unit, 120);
  assert.equal(byId.get(ids.g250B).base_unit, "kg");
  assert.equal(byId.get(ids.g500C).price_per_base_unit, 180);
  assert.equal(byId.get(ids.kgA).price_per_base_unit, 150);
  assert.equal(byId.get(ids.g250B).is_cheapest, true, "₹30 / 250 g is the cheapest per kg");
  assert.equal(kg.cheapest_price, 120);
  assert.equal(kg.cheapest_stated_price, 30);
  assert.equal(kg.cheapest_stated_unit, "250 g");

  // A sold-out offer still has an unconverted or converted figure but can never be cheapest.
  const all = await request("/marketplace/price-comparison?q=M19%20Tomato&availability=all&limit=10");
  const allKg = all.data.groups.find((group) => group.unit === "kg");
  const soldOut = allKg.offers.find((offer) => offer.product_id === ids.soldOutB);
  assert.ok(soldOut, "availability=all must include the sold-out offer");
  assert.equal(soldOut.available, false);
  assert.equal(soldOut.is_cheapest, false);
  assert.equal(soldOut.image, null, "a sold-out listing has no public image");
});

test("M19 supports price, unit-price, rating and newest sorting, and refuses distance sorting", async () => {
  const priceAsc = await request("/marketplace/price-comparison?q=M19%20Tomato&sort=price_asc&offerSort=price_asc");
  const kgAsc = priceAsc.data.groups.find((group) => group.unit === "kg");
  assert.deepEqual(kgAsc.offers.map((offer) => offer.price), [30, 150, 90, 400], "price sorting ranks the normalised comparison price");

  const priceDesc = await request("/marketplace/price-comparison?q=M19%20Tomato&offerSort=price_desc");
  assert.deepEqual(priceDesc.data.groups.find((group) => group.unit === "kg").offers.map((offer) => offer.price), [400, 90, 150, 30]);

  const unitAsc = await request("/marketplace/price-comparison?q=M19%20Tomato&offerSort=unit_price_asc");
  assert.deepEqual(unitAsc.data.groups.find((group) => group.unit === "kg").offers.map((offer) => offer.product_id), [ids.g250B, ids.kgA, ids.g500C, ids.hidden]);
  const unitDesc = await request("/marketplace/price-comparison?q=M19%20Tomato&offerSort=unit_price_desc");
  assert.deepEqual(unitDesc.data.groups.find((group) => group.unit === "kg").offers.map((offer) => offer.product_id), [ids.hidden, ids.g500C, ids.kgA, ids.g250B]);

  const rated = await request("/marketplace/price-comparison?q=M19%20Tomato&offerSort=rating_desc");
  assert.deepEqual(rated.data.groups.find((group) => group.unit === "kg").offers.map((offer) => offer.product_id), [ids.kgA, ids.g500C, ids.g250B, ids.hidden], "a rating sorts before an unrated listing, without inventing a rating");
  assert.equal(rated.data.groups.find((group) => group.unit === "kg").offers[2].rating_average, null);

  const newest = await request("/marketplace/price-comparison?q=M19%20Tomato&offerSort=newest");
  assert.deepEqual(newest.data.groups.find((group) => group.unit === "kg").offers.map((offer) => offer.product_id), [ids.g250B, ids.g500C, ids.kgA, ids.hidden]);

  const groupPrice = await request("/marketplace/price-comparison?sort=unit_price_asc&limit=50");
  const prices = groupPrice.data.groups.map((group) => group.cheapest_price).filter((value) => value !== null);
  assert.deepEqual(prices, [...prices].sort((a, b) => a - b), "group unit-price sorting must be ascending");

  for (const sort of ["distance", "cheapest", "farmer"]) {
    const rejected = await request(`/marketplace/price-comparison?sort=${sort}`);
    assert.equal(rejected.response.status, 400, `sort=${sort} must be rejected`);
  }
  const distance = await request("/marketplace/price-comparison?sort=distance");
  assert.match(distance.data.error, /Distance sorting is not available/);
  assert.match((await request("/marketplace/price-comparison?offerSort=distance")).data.error, /Distance sorting is not available/);
  assert.equal((await request("/marketplace/price-comparison?q=M19%20Tomato&latitude=12.3&longitude=76.6")).response.status, 400);
});

test("M19 sorts offers with the same unconvertible unit by stated price in both directions", async () => {
  const lowId = await addProduct({ owner: ids.farmerA, name: "M19 Bunch", priceMinor: 4000, unit: "bunch", quantity: 5, categoryId: ids.categoryId });
  const highId = await addProduct({ owner: ids.farmerB, name: "M19 Bunch", priceMinor: 6000, unit: "bunch", quantity: 5, categoryId: ids.categoryId });

  const ascending = await request("/marketplace/price-comparison?q=M19%20Bunch&offerSort=unit_price_asc");
  assert.equal(ascending.response.status, 200, JSON.stringify(ascending.data));
  const ascGroup = ascending.data.groups[0];
  assert.equal(ascGroup.unit, "bunch");
  assert.equal(ascGroup.comparison_basis, "identical_unit");
  assert.deepEqual(ascGroup.offers.map((offer) => offer.product_id), [lowId, highId]);
  assert.deepEqual(ascGroup.offers.map((offer) => offer.price), [40, 60]);
  assert.equal(ascGroup.offers.every((offer) => offer.price_per_base_unit === null), true);

  const descending = await request("/marketplace/price-comparison?q=M19%20Bunch&offerSort=unit_price_desc");
  assert.deepEqual(descending.data.groups[0].offers.map((offer) => offer.product_id), [highId, lowId]);
  assert.deepEqual(descending.data.groups[0].offers.map((offer) => offer.price), [60, 40], "descending states the highest price first even with no unit price");
});

test("M19 rating averages come from stored reviews and groups weight them by review count", async () => {
  const result = await request("/marketplace/price-comparison?q=M19%20Tomato&limit=10");
  const kg = result.data.groups.find((group) => group.unit === "kg");
  const byId = new Map(kg.offers.map((offer) => [offer.product_id, offer]));
  assert.equal(byId.get(ids.kgA).rating_average, 4.5);
  assert.equal(byId.get(ids.kgA).review_count, 2);
  assert.equal(byId.get(ids.g500C).rating_average, 3);
  assert.equal(byId.get(ids.g500C).review_count, 1);
  assert.equal(byId.get(ids.g250B).rating_average, null, "no review is null, never 0 stars");
  assert.equal(byId.get(ids.g250B).review_count, 0);
  assert.equal(kg.rating_average, 4, "weighted mean of 4.5 (two reviews) and 3 (one review)");
  assert.equal(kg.review_count, 3);
  assert.match(result.data.rating_source, /verified|paid/i);
});

test("M19 filters combine category, price, rating and availability without leaking hidden listings", async () => {
  const category = await request(`/marketplace/price-comparison?q=M19&category=${encodeURIComponent(ids.categoryName)}`);
  assert.equal(category.response.status, 200);
  assert.ok(category.data.groups.length > 0, "a matching category filter must keep results");

  const otherCategory = await request("/marketplace/price-comparison?q=M19&category=No%20Such%20Category");
  assert.equal(otherCategory.data.groups.length, 0);

  const ranged = await request("/marketplace/price-comparison?q=M19%20Tomato&min_price=60&max_price=100");
  assert.deepEqual(ranged.data.groups.flatMap((group) => group.offers.map((offer) => offer.price)), [90]);

  const rated = await request("/marketplace/price-comparison?q=M19%20Tomato&min_rating=4");
  assert.deepEqual(rated.data.groups.flatMap((group) => group.offers.map((offer) => offer.product_id)), [ids.kgA], "only a listing with a 4+ rating survives");

  const combined = await request(`/marketplace/price-comparison?q=M19%20Tomato&category=${encodeURIComponent(ids.categoryName)}&max_price=100&availability=all`);
  const combinedPrices = combined.data.groups.flatMap((group) => group.offers.map((offer) => offer.price)).sort((a, b) => a - b);
  assert.deepEqual(combinedPrices, [5, 30, 90, 99], "combined filters must keep every match inside the bounds");

  const unavailable = await request("/marketplace/price-comparison?q=M19%20Tomato&availability=unavailable");
  assert.deepEqual(unavailable.data.groups.flatMap((group) => group.offers.map((offer) => offer.product_id)), [ids.soldOutB]);
  assert.equal(unavailable.data.groups[0].cheapest_price, null, "a sold-out group has no available price");
  assert.equal(unavailable.data.groups[0].rating_average, null);

  assert.equal(unavailable.data.availability, "unavailable");
  assert.equal(unavailable.data.filters.max_price, null);
  assert.equal(combined.data.filters.availability, undefined, "availability is reported at the top level");

  for (const query of ["min_price=abc", "min_price=-1", "max_price=1.234", "min_price=500&max_price=100", "min_rating=0", "min_rating=6", "min_rating=4.5"]) {
    assert.equal((await request(`/marketplace/price-comparison?q=M19%20Tomato&${query}`)).response.status, 400, query + " must be rejected");
  }
});

test("M19 matches a category through its Unicode-normalised key, not ASCII NOCASE", async () => {
  const name = "Légumes Élevés";
  const category = await run(db, `INSERT INTO product_categories
    (name,normalized_name,description,active,slug,parent_id,display_order,attribute_schema_json,updated_at)
    VALUES(?,?,'',1,?,NULL,900,'[]',CURRENT_TIMESTAMP)`,
  [name, normalizeProductSearchText(name), "m19-legumes-eleves"]);
  await addProduct({ owner: ids.farmerA, name: "M19 Crème Fraîche", priceMinor: 7000, unit: "kg", quantity: 6, categoryId: category.lastID });

  const upper = await request(`/marketplace/price-comparison?q=M19%20Cr%C3%A8me%20Fra%C3%AEche&category=${encodeURIComponent("LÉGUMES ÉLEVÉS")}`);
  assert.equal(upper.response.status, 200, JSON.stringify(upper.data));
  assert.equal(upper.data.groups.length, 1, "a non-ASCII case difference must still match the category");
  assert.equal(upper.data.filters.category, "LÉGUMES ÉLEVÉS");

  const differentName = await request(`/marketplace/price-comparison?q=M19%20Cr%C3%A8me%20Fra%C3%AEche&category=${encodeURIComponent("LEGUMES ELEVES")}`);
  assert.equal(differentName.data.groups.length, 0, "a different category name is not a match");
});

test("M19 paginates groups and ignores client-supplied prices", async () => {
  const first = await request("/marketplace/price-comparison?q=M19&limit=1&offset=0");
  assert.equal(first.response.status, 200);
  assert.equal(first.data.groups.length, 1);
  assert.ok(first.data.total >= 2);
  const second = await request("/marketplace/price-comparison?q=M19&limit=1&offset=1");
  assert.notEqual(first.data.groups[0].key, second.data.groups[0].key);

  const bogus = await request("/marketplace/price-comparison?q=M19%20Tomato&price=0.01&min_price=");
  assert.equal(bogus.response.status, 200);
  const kg = bogus.data.groups.find((group) => group.unit === "kg");
  assert.equal(kg.offers.find((offer) => offer.product_id === ids.kgA).price, 150, "a client price cannot change the stored price");

  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
});

test("M19 per-product offers support the same sorting, filters and rating fields", async () => {
  const offers = await request(`/marketplace/products/${ids.kgA}/offers?limit=10`);
  assert.equal(offers.response.status, 200, JSON.stringify(offers.data));
  assert.equal(offers.data.comparison.rating_average, 4, "the kg group is rated 4 from three reviews");
  assert.equal(offers.data.comparison.review_count, 3);
  assert.equal(offers.data.comparison.low_stock_offer_count, 1);
  assert.equal(offers.data.total, 4, "the kg comparison includes every product-linked kg offer");
  assert.equal(offers.data.distance_available, false);
  assert.deepEqual(offers.data.offer_sorts.includes("unit_price_asc"), true);

  const unitDesc = await request(`/marketplace/products/${ids.kgA}/offers?sort=unit_price_desc`);
  assert.deepEqual(unitDesc.data.offers.map((offer) => offer.product_id), [ids.hidden, ids.g500C, ids.kgA, ids.g250B]);

  const rated = await request(`/marketplace/products/${ids.kgA}/offers?sort=rating_desc`);
  assert.deepEqual(rated.data.offers.map((offer) => offer.product_id), [ids.kgA, ids.g500C, ids.g250B, ids.hidden]);

  const filtered = await request(`/marketplace/products/${ids.kgA}/offers?min_rating=4`);
  assert.deepEqual(filtered.data.offers.map((offer) => offer.product_id), [ids.kgA]);
  assert.equal(filtered.data.filters.min_rating, 4);

  const lowStock = await request(`/marketplace/products/${ids.kgA}/offers`);
  const low = lowStock.data.offers.find((offer) => offer.product_id === ids.g500C);
  const plenty = lowStock.data.offers.find((offer) => offer.product_id === ids.kgA);
  assert.equal(low.low_stock, true);
  assert.equal(plenty.low_stock, false);
  assert.equal(typeof low.listed_at, "string");

  assert.match((await request(`/marketplace/products/${ids.kgA}/offers?sort=distance`)).data.error, /Distance sorting is not available/);
  assert.equal((await request(`/marketplace/products/${ids.kgA}/offers?min_rating=9`)).response.status, 400);
  assert.equal((await request(`/marketplace/products/${ids.kgA}/offers?price=1`)).response.status, 400);
  assert.equal((await request(`/marketplace/products/${ids.soldOutB}/offers`)).response.status, 404);
});
