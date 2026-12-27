"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const backendRoot = path.resolve(__dirname, "..");
const root = path.join(path.resolve(__dirname, ".."), "data", `demo-200-${Date.now()}`);
fs.mkdirSync(root, { recursive: true });
const seedPath = path.join(root, "demo-200.sqlite");
const uploadPath = path.join(root, "uploads");
fs.mkdirSync(uploadPath, { recursive: true });
const DELIVERY_KEY = "0".repeat(64);

process.env.NODE_ENV = "test";
process.env.DB_FILE = seedPath;
process.env.UPLOAD_DIR = uploadPath;
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.JWT_SECRET = "demo-200-test-secret-never-use-in-production-123";
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.DELIVERY_LOCATION_ENCRYPTION_KEY = DELIVERY_KEY;

const sqlite3 = require("sqlite3");
const database = require("../db");

function sqliteRun(handle, sql, params = []) {
  return new Promise((resolve, reject) => {
    handle.run(sql, params, function onResult(error) {
      if (error) reject(error);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function openSqlite(filename) {
  return new Promise((resolve, reject) => {
    const handle = new sqlite3.Database(filename, (error) => error ? reject(error) : resolve(handle));
  });
}

function runSeeder() {
  const result = spawnSync(process.execPath, [
    path.join(backendRoot, "demo", "seedDemoMarketplace.js"),
    "--database", seedPath,
    "--uploads", uploadPath,
    "--apply",
  ], {
    cwd: backendRoot,
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env, DELIVERY_LOCATION_ENCRYPTION_KEY: DELIVERY_KEY },
  });
  if (result.status !== 0) console.error("SEEDER STDERR:", result.stderr, "STDOUT:", result.stdout);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const appliedIndex = (result.stdout || "").indexOf("\"applied\"");
  const start = (result.stdout || "").lastIndexOf("{", appliedIndex);
  return JSON.parse((result.stdout || "").slice(start));
  return JSON.parse(match[0]);
}

async function insertFixtures() {
  const handle = await openSqlite(seedPath);
  await sqliteRun(handle, `CREATE TABLE IF NOT EXISTS product_categories (id INTEGER PRIMARY KEY, name TEXT, normalized_name TEXT, active INTEGER, parent_id INTEGER)`);
  // assume categories exist? Insert a category
  await sqliteRun(handle, `INSERT INTO product_categories (id,name,normalized_name,active,parent_id) VALUES (1,'Vegetables','vegetables',1,NULL)`);
  // Need full schema for products; easier: use db module to create schema
  await new Promise((resolve, reject) => handle.close((e) => e ? reject(e) : resolve()));
}

test("demo marketplace seeds offers for all 200 products", async (t) => {
  // Use the app's database module to create schema by opening
  const db = database.createDatabase(seedPath);
  await db.ready;
  const category = (await getOne(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  await runTransaction(db, async () => {
    for (let i = 0; i < 80; i += 1) {
      await dbRun(db, `INSERT INTO products
        (name,normalized_name,owner_user_id,catalogue_seed_key,price,price_minor,unit,quantity,available,approval_status,category_id,attributes_json,normalized_unit,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`,
        [`Canonical ${i}`, `canonical-${i}`, null, `m13:canonical-${i}`, 10 + i, (10 + i) * 100, "kg", 100, 1, "approved", category, "{}", "kg"]);
    }
    for (let i = 0; i < 120; i += 1) {
      await dbRun(db, `INSERT INTO products
        (name,normalized_name,owner_user_id,catalogue_seed_key,price,price_minor,unit,quantity,available,approval_status,category_id,attributes_json,normalized_unit,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`,
        [`M14 Product ${i}`, `m14-product-${i}`, null, `m14:product-${i}`, 0.01, 1, "kg", 0, 0, "pending", category, "{}", "kg"]);
    }
  });
  await db.closeAsync();
  await new Promise((resolve) => setTimeout(resolve, 250));

  const first = runSeeder();
  assert.equal(first.offersCreated, 240);

  const db2 = database.createDatabase(seedPath);
  await db2.ready;
  const offers = await dbAll(db2, "SELECT COUNT(*) AS c FROM products WHERE offer_seed_key IS NOT NULL");
  assert.equal(Number(offers[0].c), 240);
  const bad = await dbAll(db2, "SELECT COUNT(*) AS c FROM products WHERE offer_seed_key IS NOT NULL AND (price_minor <= 0 OR quantity <= 0 OR available <> 1)");
  assert.equal(Number(bad[0].c), 0);
  await db2.closeAsync();
  await new Promise((resolve) => setTimeout(resolve, 250));

  const second = runSeeder();
  assert.equal(second.offersCreated, 0);

  const db3 = database.createDatabase(seedPath);
  await db3.ready;
  const offersAfter = await dbAll(db3, "SELECT COUNT(*) AS c FROM products WHERE offer_seed_key IS NOT NULL");
  assert.equal(Number(offersAfter[0].c), 240);
  await db3.closeAsync();
});

function getOne(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
  });
}
function dbAll(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows || []));
  });
}
function dbRun(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onResult(error) {
      if (error) reject(error);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}
function runTransaction(db, fn) {
  return new Promise((resolve, reject) => {
    db.run("BEGIN", (error) => {
      if (error) return reject(error);
      Promise.resolve().then(fn).then(() => {
        db.run("COMMIT", (e) => e ? reject(e) : resolve());
      }).catch((e) => {
        db.run("ROLLBACK", () => reject(e));
      });
    });
  });
}
