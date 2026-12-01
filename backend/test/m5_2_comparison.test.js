const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m5-2-comparison-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m5-2-comparison-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get, all, transaction } = require("../sqlite");
const { normalizeProductSearchText } = require("../productSearch");

let server;
let base;

async function request(url, { token, method = "GET", body, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

test("M5.2 comparison filters product identity before the cap and normalizes incoming Unicode text", async (t) => {
  await db.ready;
  const defaultCategoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const farmer = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES('Bulk Comparison Farmer','bulk-comparison-m5-2@example.test','bulk-test-password-hash','farmer','active')");
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent) VALUES(?,'approved','Bulk Comparison Farm','Bulk Comparison Farmer','Karnataka','Mysuru','Mysuru','570001',1)", [farmer.lastID]);
  const insertProduct = (name, priceMinor, unit = "kg") => run(db,
    "INSERT INTO products(name,normalized_name,description,price,price_minor,unit,normalized_unit,quantity,available,approval_status,owner_user_id,category_id,updated_at) VALUES(?,?,?,?,?,?,?,5,1,'approved',?,?,CURRENT_TIMESTAMP)",
    [name, normalizeProductSearchText(name), "M5.2 comparison fixture", priceMinor / 100, priceMinor, unit, normalizeProductSearchText(unit), farmer.lastID, defaultCategoryId]);

  let requestedId;
  let secondRequestedId;
  let syntheticBaseId;
  let syntheticSpacedId;
  let fullWidthStoredId;
  await transaction(db, async () => {
    // More than 5,005 cheaper unrelated offers. Before M5.2 these would have consumed the
    // global 5,000-row scan and starved the requested product's comparison group.
    for (let index = 0; index < 5005; index += 1) {
      await insertProduct(`Cheap Unrelated ${String(index).padStart(4, "0")}`, 100);
    }
    requestedId = (await insertProduct("Requested Tomato", 99900)).lastID;
    secondRequestedId = (await insertProduct("Requested Tomato", 100000)).lastID;
    await insertProduct("Tomato", 7000);
    fullWidthStoredId = (await insertProduct("ＴＯＭＡＴＯ", 7100)).lastID;
    syntheticBaseId = (await insertProduct("Synthetic Tomato", 5500)).lastID;
    syntheticSpacedId = (await insertProduct("Synthetic  Tomato", 5000)).lastID;
    await insertProduct("ಟೊಮೇಟೊ", 6000);
    await insertProduct("टमाटर", 6100);
    await insertProduct("தக்காளி", 6200);
    await insertProduct("టమాటా", 6300);
    await insertProduct("തക്കാളി", 6400);
    await insertProduct("Café", 6500);
    await insertProduct("Молоко", 6600);
  });

  const productOffers = await request(`/marketplace/products/${requestedId}/offers?limit=10`);
  assert.equal(productOffers.response.status, 200, JSON.stringify(productOffers.data));
  assert.equal(productOffers.data.total, 2, "the requested product's offers must survive 5,005 cheaper unrelated rows");
  assert.equal(productOffers.data.comparison.offer_count, 2);
  assert.equal(productOffers.data.comparison.offers_returned_total, 2);
  assert.equal(productOffers.data.comparison.cheapest_price, 999);
  assert.equal(productOffers.data.comparison.cheapest_product_id, requestedId);
  assert.deepEqual(productOffers.data.offers.map((offer) => offer.product_id).sort((a, b) => a - b), [requestedId, secondRequestedId].sort((a, b) => a - b));
  assert.equal(productOffers.data.offers_truncated, false);

  const syntheticOffers = await request(`/marketplace/products/${syntheticBaseId}/offers?limit=10`);
  assert.equal(syntheticOffers.response.status, 200, JSON.stringify(syntheticOffers.data));
  assert.equal(syntheticOffers.data.total, 2, "collapsed whitespace must not split the comparison group");
  assert.deepEqual(syntheticOffers.data.offers.map((offer) => offer.product_id).sort((a, b) => a - b), [syntheticBaseId, syntheticSpacedId].sort((a, b) => a - b));
  assert.equal(syntheticOffers.data.comparison.cheapest_price, 50);

  const searched = await request("/marketplace/price-comparison?q=Requested%20Tomato&limit=10");
  assert.equal(searched.response.status, 200, JSON.stringify(searched.data));
  const requestedGroup = searched.data.groups.find((group) => group.name === "Requested Tomato" && group.unit === "kg");
  assert.ok(requestedGroup, "the requested group must not be starved by cheaper unrelated products");
  assert.equal(requestedGroup.offer_count, 2);
  assert.equal(requestedGroup.cheapest_price, 999);

  // Without a query the bounded scan is intentionally incomplete. The response must say so
  // instead of presenting the capped group count as an exact total.
  const unfiltered = await request("/marketplace/price-comparison?limit=12");
  assert.equal(unfiltered.response.status, 200);
  assert.equal(unfiltered.data.offers_truncated, true);
  assert.equal(unfiltered.data.total_is_lower_bound, true);
  assert.equal(unfiltered.data.offer_scan_limit, 5000);
  assert.equal(unfiltered.data.groups.some((group) => group.name === "Requested Tomato"), false);
  assert.equal(unfiltered.data.groups.length, 12);

  // Unicode and whitespace normalization is applied to incoming search text before the cap.
  const fullWidth = await request(`/marketplace/price-comparison?q=${encodeURIComponent("Ｔｏｍａｔｏ")}&limit=50`);
  assert.equal(fullWidth.response.status, 200, JSON.stringify(fullWidth.data));
  assert.ok(fullWidth.data.groups.some((group) => group.name === "Tomato"), "NFKC width normalization must find ASCII Tomato");
  assert.ok(fullWidth.data.groups.find((group) => group.name === "Tomato").offers.some((offer) => offer.product_id === fullWidthStoredId), "ASCII search must find a full-width stored product name");

  const collapsedWhitespace = await request(`/marketplace/price-comparison?q=${encodeURIComponent("  Synthetic   Tomato  ")}&limit=50`);
  assert.equal(collapsedWhitespace.response.status, 200, JSON.stringify(collapsedWhitespace.data));
  assert.ok(collapsedWhitespace.data.groups.some((group) => group.name === "Synthetic  Tomato"), "trimmed/collapsed search text must find the original stored name");
  assert.equal((await get(db, "SELECT name FROM products WHERE id=?", [requestedId])).name, "Requested Tomato", "stored names must not be rewritten");
  assert.equal((await get(db, "SELECT name FROM products WHERE id=?", [fullWidthStoredId])).name, "ＴＯＭＡＴＯ", "full-width stored names must remain unchanged");

  for (const name of ["ಟೊಮೇಟೊ", "टमाटर", "தக்காளி", "టమాటా", "തക്കാളി", "Café", "Молоко"]) {
    const result = await request(`/marketplace/price-comparison?q=${encodeURIComponent(name)}&limit=50`);
    assert.equal(result.response.status, 200, `${name}: ${JSON.stringify(result.data)}`);
    assert.ok(result.data.groups.some((group) => group.name === name), `search must find ${name}`);
  }
  const lowerCyrillic = await request(`/marketplace/price-comparison?q=${encodeURIComponent("молоко")}&limit=50`);
  assert.ok(lowerCyrillic.data.groups.some((group) => group.name === "Молоко"), "JavaScript normalization must match Cyrillic case variants");
  const lowerAccent = await request(`/marketplace/price-comparison?q=${encodeURIComponent("café")}&limit=50`);
  assert.ok(lowerAccent.data.groups.some((group) => group.name === "Café"), "ASCII case folding must not break the accented suffix");

  const tooLong = await request(`/marketplace/price-comparison?q=${"a".repeat(101)}`);
  assert.equal(tooLong.response.status, 400);
  const control = await request(`/marketplace/price-comparison?q=${encodeURIComponent("Tomato\u0000Bad")}`);
  assert.equal(control.response.status, 400);

  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
});
