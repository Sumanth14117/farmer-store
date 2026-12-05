const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-phase3-comparison-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "phase3-comparison-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");
const { normalizeProductSearchText } = require("../productSearch");

let server;
let base;

async function request(url) {
  const response = await fetch(`${base}${url}`);
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

test("Phase 3 comparison normalises compatible units and honours availability", async (t) => {
  await db.ready;
  const categoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  let farmerSequence = 0;
  async function makeFarmer({ application = "approved" } = {}) {
    farmerSequence += 1;
    const user = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES(?,?,?,'farmer','active')", [
      `Phase3 Comparison Farmer ${farmerSequence}`,
      `phase3-comparison-${farmerSequence}@example.test`,
      "fixture-password-hash",
    ]);
    await run(db, `INSERT INTO farmer_applications(user_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent)
      VALUES(?,?,?,?,'Karnataka','Mysuru','Mysuru','570001',1)`, [
      user.lastID, application, `Phase3 Comparison Farm ${farmerSequence}`, `Phase3 Comparison Farmer ${farmerSequence}`,
    ]);
    return user.lastID;
  }

  async function makeProduct(ownerId, { name, price, unit = "kg", quantity = 10, available = 1, approval = "approved", archived = false }) {
    const inserted = await run(db, `INSERT INTO products(
      owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
      quantity,available,approval_status,archived_at,category_id,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`, [
      ownerId, name, normalizeProductSearchText(name), "Phase 3 comparison fixture",
      price, Math.round(price * 100), unit, normalizeProductSearchText(unit),
      quantity, available, approval, archived ? new Date().toISOString() : null, categoryId,
    ]);
    return inserted.lastID;
  }

  const farmerA = await makeFarmer();
  const farmerB = await makeFarmer();
  const farmerC = await makeFarmer();
  const farmerD = await makeFarmer();
  const farmerE = await makeFarmer();
  const farmerF = await makeFarmer();
  const pendingFarmer = await makeFarmer({ application: "pending" });

  // Same normalised name and category, three compatible mass units.
  const aId = await makeProduct(farmerA, { name: "Alphonso Mango", price: 120, unit: "kg" });
  const bId = await makeProduct(farmerB, { name: "Alphonso Mango", price: 40, unit: "250 g" });
  const cId = await makeProduct(farmerC, { name: "Alphonso Mango", price: 65, unit: "500 g" });
  // Out of stock, pending, archived and pending-application owners must never be compared.
  const soldOutId = await makeProduct(farmerD, { name: "Alphonso Mango", price: 80, unit: "kg", quantity: 0, available: 0 });
  const pendingId = await makeProduct(farmerE, { name: "Alphonso Mango", price: 999, unit: "kg", approval: "pending" });
  const archivedId = await makeProduct(farmerF, { name: "Alphonso Mango", price: 999, unit: "kg", archived: true });
  const pendingFarmerProductId = await makeProduct(pendingFarmer, { name: "Alphonso Mango", price: 77, unit: "kg" });
  // A similar-but-different name is a different product, never merged.
  const pluralId = await makeProduct(farmerA, { name: "Alphonso Mangoes", price: 100, unit: "kg" });
  // Count units normalise against each other.
  const dozenId = await makeProduct(farmerA, { name: "Farm Eggs", price: 60, unit: "dozen", quantity: 12 });
  const eachId = await makeProduct(farmerB, { name: "Farm Eggs", price: 6, unit: "each" });
  // Unconvertible units never meet each other or a mass unit.
  const bunchId = await makeProduct(farmerA, { name: "Coriander Leaves", price: 20, unit: "bunch" });
  const corianderKgId = await makeProduct(farmerB, { name: "Coriander Leaves", price: 30, unit: "kg" });
  const packetOneId = await makeProduct(farmerA, { name: "Tulsi Leaves", price: 15, unit: "packet" });
  const packetTwoId = await makeProduct(farmerB, { name: "Tulsi Leaves", price: 18, unit: "packet" });
  const tulsiKgId = await makeProduct(farmerC, { name: "Tulsi Leaves", price: 90, unit: "kg" });

  const trackedIds = [aId, bId, cId, soldOutId, pendingId, archivedId, pendingFarmerProductId, pluralId, dozenId, eachId, bunchId, corianderKgId, packetOneId, packetTwoId, tulsiKgId];
  const before = await all(db, `SELECT id,price_minor,quantity,unit,available FROM products WHERE id IN (${trackedIds.map(() => "?").join(",")}) ORDER BY id`, trackedIds);

  // --- Cross-unit comparison -----------------------------------------------------------------
  const mango = await request("/marketplace/price-comparison?q=Alphonso%20Mango&sort=price_asc&limit=50");
  assert.equal(mango.response.status, 200, JSON.stringify(mango.data));
  const mangoGroup = mango.data.groups.find((group) => group.name === "Alphonso Mango");
  assert.ok(mangoGroup, "the mango group must exist");
  assert.equal(mangoGroup.comparison_basis, "normalized");
  assert.equal(mangoGroup.unit, "kg");
  assert.deepEqual(mangoGroup.units.slice().sort(), ["250 g", "500 g", "kg"]);
  assert.equal(mangoGroup.offer_count, 3, "kg, 250 g and 500 g offers compare as one product");
  assert.equal(mangoGroup.farmer_count, 3);
  assert.equal(mangoGroup.cheapest_product_id, aId, "₹120/kg beats ₹160/kg and ₹130/kg");
  assert.equal(mangoGroup.cheapest_price, 120);
  assert.equal(mangoGroup.cheapest_stated_price, 120);
  assert.equal(mangoGroup.cheapest_stated_unit, "kg");
  assert.deepEqual(mangoGroup.offers.map((offer) => offer.product_id), [aId, cId, bId], "offers sort by price per kg");

  const byProduct = Object.fromEntries(mangoGroup.offers.map((offer) => [offer.product_id, offer]));
  assert.equal(byProduct[aId].price, 120);
  assert.equal(byProduct[aId].unit, "kg");
  assert.equal(byProduct[aId].price_per_base_unit, 120);
  assert.equal(byProduct[bId].price, 40, "the stated 250 g price is preserved");
  assert.equal(byProduct[bId].unit, "250 g");
  assert.equal(byProduct[bId].price_per_base_unit, 160);
  assert.equal(byProduct[cId].price, 65);
  assert.equal(byProduct[cId].price_per_base_unit, 130);
  for (const offer of mangoGroup.offers) {
    assert.equal(offer.available, true);
    assert.equal(offer.availability, "available");
    assert.equal(offer.normalized, true);
    assert.equal(offer.base_unit, "kg");
    assert.equal(typeof offer.farmer_name, "string");
    assert.equal(offer.quantity, 10);
  }
  assert.equal(mangoGroup.offers.filter((offer) => offer.is_cheapest).map((offer) => offer.product_id).join(","), String(aId));

  // Similar names stay separate products.
  const pluralGroup = mango.data.groups.find((group) => group.name === "Alphonso Mangoes");
  assert.ok(pluralGroup);
  assert.equal(pluralGroup.offer_count, 1);
  assert.equal(pluralGroup.cheapest_product_id, pluralId);

  // --- Availability filtering ----------------------------------------------------------------
  const everything = await request("/marketplace/price-comparison?q=Alphonso%20Mango&availability=all&limit=50");
  assert.equal(everything.response.status, 200, JSON.stringify(everything.data));
  assert.equal(everything.data.availability, "all");
  const allMango = everything.data.groups.find((group) => group.name === "Alphonso Mango");
  assert.equal(allMango.offer_count, 4, "the out-of-stock listing is included only when asked for");
  assert.equal(allMango.available_offer_count, 3);
  assert.equal(allMango.cheapest_product_id, aId, "an out-of-stock ₹80/kg must not outrank a buyable ₹120/kg");
  assert.equal(allMango.cheapest_price, 120);
  assert.deepEqual(allMango.offers.map((offer) => offer.product_id), [aId, cId, bId, soldOutId], "buyable offers come first");
  const soldOut = allMango.offers.find((offer) => offer.product_id === soldOutId);
  assert.equal(soldOut.available, false);
  assert.equal(soldOut.availability, "unavailable");
  assert.equal(soldOut.is_cheapest, false);
  assert.equal(soldOut.price_rank, null);
  assert.equal(soldOut.image, null);
  const allIds = allMango.offers.map((offer) => offer.product_id);
  for (const hidden of [pendingId, archivedId, pendingFarmerProductId]) {
    assert.equal(allIds.includes(hidden), false, "pending, archived and pending-application listings never appear");
  }

  // --- Count units ---------------------------------------------------------------------------
  const eggs = await request("/marketplace/price-comparison?q=Farm%20Eggs&limit=50");
  assert.equal(eggs.response.status, 200, JSON.stringify(eggs.data));
  assert.equal(eggs.data.groups.length, 1);
  const eggGroup = eggs.data.groups[0];
  assert.equal(eggGroup.unit, "each");
  assert.equal(eggGroup.comparison_basis, "normalized");
  assert.equal(eggGroup.offer_count, 2);
  assert.equal(eggGroup.cheapest_product_id, dozenId, "₹60/dozen == ₹5/each beats ₹6/each");
  assert.equal(eggGroup.cheapest_price, 5);
  assert.equal(eggGroup.cheapest_stated_price, 60);
  assert.equal(eggGroup.cheapest_stated_unit, "dozen");
  assert.deepEqual(eggGroup.offers.map((offer) => offer.product_id), [dozenId, eachId]);
  assert.deepEqual(eggGroup.offers.map((offer) => offer.price_per_base_unit), [5, 6]);

  // --- Unconvertible units are never merged --------------------------------------------------
  const coriander = await request("/marketplace/price-comparison?q=Coriander&limit=50");
  assert.equal(coriander.response.status, 200, JSON.stringify(coriander.data));
  assert.equal(coriander.data.groups.length, 2, "a bunch is not converted into kilograms");
  const bunchGroup = coriander.data.groups.find((group) => group.unit === "bunch");
  const corianderKgGroup = coriander.data.groups.find((group) => group.unit === "kg");
  assert.equal(bunchGroup.comparison_basis, "identical_unit");
  assert.equal(bunchGroup.offer_count, 1);
  assert.equal(bunchGroup.offers[0].price_per_base_unit, null);
  assert.equal(bunchGroup.offers[0].normalized, false);
  assert.equal(bunchGroup.cheapest_price, 20, "an unconvertible unit is ranked by its stated price");
  assert.equal(corianderKgGroup.offer_count, 1);

  const tulsi = await request("/marketplace/price-comparison?q=Tulsi&limit=50");
  assert.equal(tulsi.response.status, 200, JSON.stringify(tulsi.data));
  assert.equal(tulsi.data.groups.length, 2, "unrecognised units compare only with the identical unit");
  const packetGroup = tulsi.data.groups.find((group) => group.unit === "packet");
  assert.equal(packetGroup.comparison_basis, "identical_unit");
  assert.equal(packetGroup.offer_count, 2);
  assert.equal(packetGroup.cheapest_product_id, packetOneId);
  assert.equal(packetGroup.offers.every((offer) => offer.price_per_base_unit === null), true);
  assert.equal(tulsi.data.groups.find((group) => group.unit === "kg").offer_count, 1);

  // --- Per-product offer comparison ---------------------------------------------------------
  const productOffers = await request(`/marketplace/products/${bId}/offers?limit=10`);
  assert.equal(productOffers.response.status, 200, JSON.stringify(productOffers.data));
  assert.equal(productOffers.data.total, 3);
  assert.equal(productOffers.data.comparison.unit, "kg");
  assert.equal(productOffers.data.comparison.comparison_basis, "normalized");
  assert.deepEqual(productOffers.data.comparison.units.slice().sort(), ["250 g", "500 g", "kg"]);
  assert.equal(productOffers.data.comparison.cheapest_product_id, aId);
  assert.equal(productOffers.data.comparison.cheapest_stated_price, 120);
  assert.equal(productOffers.data.comparison.available_offer_count, 3);
  assert.deepEqual(productOffers.data.offers.map((offer) => offer.product_id), [aId, cId, bId]);

  const soldOutOffers = await request(`/marketplace/products/${soldOutId}/offers`);
  assert.equal(soldOutOffers.response.status, 404, "an out-of-stock product is not disclosed by default");
  const soldOutIncluded = await request(`/marketplace/products/${soldOutId}/offers?availability=all`);
  assert.equal(soldOutIncluded.response.status, 200, JSON.stringify(soldOutIncluded.data));
  assert.equal(soldOutIncluded.data.total, 4);
  assert.equal(soldOutIncluded.data.comparison.available_offer_count, 3);

  for (const hidden of [pendingId, archivedId, pendingFarmerProductId]) {
    assert.equal((await request(`/marketplace/products/${hidden}/offers`)).response.status, 404);
    assert.equal((await request(`/marketplace/products/${hidden}/offers?availability=all`)).response.status, 404);
  }

  // --- Invalid comparison requests -----------------------------------------------------------
  for (const url of [
    "/marketplace/price-comparison?availability=sometimes",
    "/marketplace/price-comparison?sort=discount",
    "/marketplace/price-comparison?limit=0",
    "/marketplace/price-comparison?limit=51",
    "/marketplace/price-comparison?offset=-1",
    "/marketplace/price-comparison?latitude=12.9",
    "/marketplace/price-comparison?longitude=77.59",
    "/marketplace/products/0/offers",
    "/marketplace/products/abc/offers",
    "/marketplace/products/1.5/offers",
    "/marketplace/products/1/offers?availability=sometimes",
    "/marketplace/products/1/offers?sort=price_asc",
  ]) {
    assert.equal((await request(url)).response.status, 400, `${url} must be a client error`);
  }
  assert.equal((await request("/marketplace/products/999999/offers")).response.status, 404, "a well-formed but unknown product ID is not a client error");

  // A client-supplied price or unrelated parameter cannot change server-priced results.
  const clientPriced = await request("/marketplace/price-comparison?q=Alphonso%20Mango&price=0.01&farmer_id=2&limit=50");
  assert.equal(clientPriced.response.status, 200, JSON.stringify(clientPriced.data));
  const clientPricedGroup = clientPriced.data.groups.find((group) => group.name === "Alphonso Mango");
  assert.equal(clientPricedGroup.cheapest_price, 120);
  assert.equal(clientPricedGroup.offers[0].price, 120);
  assert.equal((await request("/marketplace/price-comparison?q=" + "a".repeat(101))).response.status, 400);
  assert.equal((await request("/marketplace/price-comparison?q=Alphonso%00Mango")).response.status, 400);

  // --- Prices, units and stock were only read ------------------------------------------------
  const after = await all(db, `SELECT id,price_minor,quantity,unit,available FROM products WHERE id IN (${trackedIds.map(() => "?").join(",")}) ORDER BY id`, trackedIds);
  assert.deepEqual(after, before, "comparison must never modify stored prices, units or quantities");
  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
});
