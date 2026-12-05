const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-phase3-rounding-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "phase3-rounding-isolated-test-secret-never-use-in-production-123";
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

test("Phase 3 cheapest offer uses the exact normalised price when display prices tie", async (t) => {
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

  const user = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES(?,?,?,'farmer','active')", [
    "Phase3 Rounding Farmer",
    "phase3-rounding@example.test",
    "fixture-password-hash",
  ]);
  await run(db, `INSERT INTO farmer_applications(user_id,status,farm_name,full_name,state,district,city_village,pincode,directory_consent)
    VALUES(?,'approved','Phase3 Rounding Farm','Phase3 Rounding Farmer','Karnataka','Mysuru','Mysuru','570001',1)`, [user.lastID]);

  async function makeProduct({ price, unit }) {
    const inserted = await run(db, `INSERT INTO products(
      owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
      quantity,available,approval_status,archived_at,category_id,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,1,'approved',NULL,?,CURRENT_TIMESTAMP)`, [
      user.lastID, "Rounding Rice", normalizeProductSearchText("Rounding Rice"), "Phase 3 rounding fixture",
      price, Math.round(price * 100), unit, normalizeProductSearchText(unit), 10, categoryId,
    ]);
    return inserted.lastID;
  }

  // Both display ₹0.50/kg after 2-decimal rounding. The expensive offer is inserted first so the
  // old rounded-price ordering would put it first and mark both offers as cheapest.
  const expensiveId = await makeProduct({ price: 100.01, unit: "200 kg" });
  const cheapId = await makeProduct({ price: 100.00, unit: "200 kg" });
  const before = await all(db, "SELECT id,price_minor,quantity,unit,available FROM products WHERE id IN (?,?) ORDER BY id", [cheapId, expensiveId]);

  const comparison = await request("/marketplace/price-comparison?q=Rounding%20Rice&limit=50");
  assert.equal(comparison.response.status, 200, JSON.stringify(comparison.data));
  const group = comparison.data.groups.find((entry) => entry.name === "Rounding Rice");
  assert.ok(group);
  assert.equal(group.unit, "kg");
  assert.equal(group.offer_count, 2);
  assert.equal(group.cheapest_product_id, cheapId, "₹100.00 / 200 kg is cheaper than ₹100.01 / 200 kg");
  assert.equal(group.cheapest_price, 0.5);
  assert.equal(group.offers[0].product_id, cheapId);
  assert.equal(group.offers[0].price, 100);
  assert.equal(group.offers[0].unit, "200 kg");
  assert.equal(group.offers[0].price_per_base_unit, 0.5);
  assert.equal(group.offers[0].is_cheapest, true);
  assert.equal(group.offers[1].product_id, expensiveId);
  assert.equal(group.offers[1].price, 100.01);
  assert.equal(group.offers[1].unit, "200 kg");
  assert.equal(group.offers[1].price_per_base_unit, 0.5);
  assert.equal(group.offers[1].is_cheapest, false);
  assert.equal(group.offers[1].price_rank, 2);

  const after = await all(db, "SELECT id,price_minor,quantity,unit,available FROM products WHERE id IN (?,?) ORDER BY id", [cheapId, expensiveId]);
  assert.deepEqual(after, before, "comparison must not modify stored prices, units or quantities");
  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
});
