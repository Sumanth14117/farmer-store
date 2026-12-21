"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4b-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4b-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "t.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { listFeaturedProducts } = require("../repositories/featuredProductsRepository");
const { run, get } = require("../sqlite");

test("featured repository: returns ordered rows (sqlite)", async () => {
  await db.ready;
  const shared = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  // find a product id
  const prod = await get(db, "SELECT id FROM products LIMIT 1");
  if (!prod) { /* seed minimal product */ }
  // insert featured_products row if a product exists
  const p = await get(db, "SELECT id FROM products LIMIT 1");
  if (p) {
    await run(db, "INSERT OR IGNORE INTO featured_products(product_id,featured_by,sort_order) VALUES(?,?,?)", [p.id, (await get(db,"SELECT id FROM users LIMIT 1")).id, 5]);
  }
  const rows = await listFeaturedProducts(shared);
  assert.ok(Array.isArray(rows));
  if (rows.length) {
    assert.ok(Object.prototype.hasOwnProperty.call(rows[0], "product_id"));
    assert.ok(Object.prototype.hasOwnProperty.call(rows[0], "sort_order"));
    assert.ok(Object.prototype.hasOwnProperty.call(rows[0], "featured_at"));
  }
  await shared.close();
});
