"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "p518-migration-test-secret-not-a-real-credential-123456";
process.env.ENV_FILE = path.join(os.tmpdir(), "farmer-store-p518-missing-env");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fs-p518-migration-"));
process.env.DB_FILE = path.join(tempRoot, "default.sqlite");

const database = require("../db");
const { get, run, all } = require("../sqlite");
const { DISCOVERY_INDEX_ROLLBACK } = require("../productDiscoveryQuery");

const INDEXES = ["idx_products_discovery_newest", "idx_products_discovery_price", "idx_products_discovery_name"];

async function indexNames(db) {
  const rows = await all(db, "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_products_discovery_%' ORDER BY name");
  return rows.map((row) => row.name);
}

test("migration 46 adds the discovery listing indexes, rolls back and reapplies on an isolated copy", async () => {
  const directory = fs.mkdtempSync(path.join(tempRoot, "case-"));
  const db = database.createDatabase(path.join(directory, "upgrade.sqlite"));
  try {
    await db.ready;
    assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 47);
    assert.deepEqual(await indexNames(db), [...INDEXES].sort());

    // Seed a row to prove the upgrade/rollback cycle preserves data.
    await run(db, "INSERT INTO products(name,normalized_name,price,price_minor,unit,quantity,available,approval_status) VALUES('Kept Product','kept product',10,1000,'kg',2,1,'approved')");

    for (const statement of DISCOVERY_INDEX_ROLLBACK) await run(db, statement);
    await run(db, "DELETE FROM schema_migrations WHERE version=46");
    assert.deepEqual(await indexNames(db), []);
    assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 47);

    await database.migrateDatabase(db);
    assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 47);
    assert.deepEqual(await indexNames(db), [...INDEXES].sort());
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM products WHERE name='Kept Product'")).n, 1);

    await database.migrateDatabase(db);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=46")).n, 1);
    assert.deepEqual(await indexNames(db), [...INDEXES].sort());

    const plan = await all(db, "EXPLAIN QUERY PLAN SELECT p.id FROM products p LEFT JOIN product_categories c ON c.id=p.category_id LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id WHERE p.approval_status='approved' AND p.available=1 AND p.quantity>0 AND p.archived_at IS NULL ORDER BY p.id DESC LIMIT 24");
    assert.ok(plan.some((row) => /idx_products_discovery_newest/.test(row.detail)), "planner uses the newest listing index");
    assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  } finally {
    await db.closeAsync().catch(() => {});
    await database.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
