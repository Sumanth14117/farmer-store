"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-marketplace-sqlite-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "marketplace-sqlite-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const db = require("../db");
const { get, run } = require("../sqlite");
const { createApp } = require("../index");
const { normalizeProductSearchText } = require("../productSearch");

async function request(base, url) {
  const response = await fetch(`${base}${url}`);
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

test("SQLite marketplace trending and price comparison keep category and date behavior", async (t) => {
  await db.ready;
  const category = await get(db, "SELECT id,name FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
  assert.ok(category, "a seeded active category exists");

  const addCategory = async (name, { active = 1, parentId = null } = {}) => {
    const result = await run(db, "INSERT INTO product_categories(name,normalized_name,slug,description,active,parent_id) VALUES(?,?,?,'',?,?)",
      [name, normalizeProductSearchText(name), normalizeProductSearchText(name), active, parentId]);
    return result.lastID;
  };
  const addUser = async (name, role) => {
    const result = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES(?,?,? ,'customer','active')",
      [name, `${normalizeProductSearchText(name).replace(/\s+/g, "-")}@example.test`, "hash"]);
    if (role === "farmer") await run(db, "UPDATE users SET role='farmer' WHERE id=?", [result.lastID]);
    return result.lastID;
  };
  const addProduct = async (owner, categoryId, name, updatedAt = "2026-01-02 03:04:05") => {
    const normalized = normalizeProductSearchText(name);
    const result = await run(db,
      `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,unit,normalized_unit,
        quantity,available,approval_status,category_id,created_at,updated_at)
       VALUES(?,?,?,'SQLite marketplace regression fixture',20,2000,'kg','kg',10,1,'approved',?,'2025-12-01 00:00:00',?)`,
      [owner, name, normalized, categoryId, updatedAt]);
    return result.lastID;
  };
  const addActivity = async (productId, customerIds, dayExpression) => {
    for (const customerId of customerIds) {
      await run(db, `INSERT INTO product_view_activity(product_id,customer_id,viewed_day) VALUES(?,?,${dayExpression})`, [productId, customerId]);
    }
  };

  const inactiveRoot = await addCategory("SQLC Inactive Root", { active: 0 });
  const inactiveChild = await addCategory("SQLC Inactive Child", { active: 1, parentId: inactiveRoot });
  const activeRoot = await addCategory("SQLC Active Root", { active: 1 });
  const activeChild = await addCategory("SQLC Active Child", { active: 1, parentId: activeRoot });
  const farmer = await addUser("SQLC Farmer", "farmer");
  await run(db, "INSERT INTO farmer_applications(user_id,public_id,status,farm_name,full_name,directory_consent) VALUES(?,?,'approved','SQLC Farm','SQLC Farmer',1)",
    [farmer, crypto.randomUUID()]);
  const customers = [];
  for (let index = 0; index < 5; index += 1) customers.push(await addUser(`SQLC Customer ${index + 1}`, "customer"));

  const activeProduct = await addProduct(farmer, activeChild, "SQLC Active Tomato");
  const boundaryProduct = await addProduct(farmer, activeRoot, "SQLC Boundary Tomato");
  const oldProduct = await addProduct(farmer, activeChild, "SQLC Old Tomato");
  const inactiveProduct = await addProduct(farmer, inactiveChild, "SQLC Inactive Tomato");

  await addActivity(activeProduct, customers, "date('now')");
  await addActivity(boundaryProduct, customers, "date('now','-6 days')");
  await addActivity(oldProduct, customers, "date('now','-7 days')");
  await addActivity(inactiveProduct, customers, "date('now')");

  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;

  try {
    const trending = await request(base, "/marketplace/trending");
    assert.equal(trending.response.status, 200, JSON.stringify(trending.data));
    const ids = trending.data.products.map((product) => product.id);
    assert.ok(ids.includes(activeProduct));
    assert.ok(ids.includes(boundaryProduct));
    assert.equal(ids.includes(oldProduct), false);
    assert.equal(ids.includes(inactiveProduct), false);

    const activeComparison = await request(base, `/marketplace/price-comparison?q=${encodeURIComponent("SQLC Active Tomato")}`);
    assert.equal(activeComparison.response.status, 200, JSON.stringify(activeComparison.data));
    const offer = activeComparison.data.groups[0].offers.find((item) => item.product_id === activeProduct);
    assert.ok(offer);
    assert.equal(offer.listed_at, "2026-01-02 03:04:05");

    const inactiveComparison = await request(base, `/marketplace/price-comparison?q=${encodeURIComponent("SQLC Inactive Tomato")}`);
    assert.equal(inactiveComparison.response.status, 200, JSON.stringify(inactiveComparison.data));
    assert.deepEqual(inactiveComparison.data.groups, []);

    const emptyComparison = await request(base, `/marketplace/price-comparison?q=${encodeURIComponent("SQLC Missing Tomato")}`);
    assert.equal(emptyComparison.response.status, 200, JSON.stringify(emptyComparison.data));
    assert.deepEqual(emptyComparison.data.groups, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
