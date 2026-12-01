const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-migration-test-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-only-secret-which-is-not-a-real-key-123456";
process.env.DB_FILE = path.join(tempRoot, "test-default.sqlite");
const database = require("../db");
const { createDatabase } = database;
const { all, get, run } = require("../sqlite");
const sqlite3 = require("sqlite3").verbose();
const backupPath = process.env.M3_BACKUP_DB || process.env.M1_BACKUP_DB;

async function snapshot(db) {
  const tables = {
    users: "id, name, email, password, created_at, is_admin",
    products: "id, name, description, price, image, location, created_at",
    orders: "id, user_id, items, total, status, created_at",
    reviews: "id, user_id, product_name, rating, review, created_at",
  };
  const data = {};
  for (const [table, columns] of Object.entries(tables)) data[table] = await all(db, `SELECT ${columns} FROM ${table} ORDER BY id`);
  return crypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

test("fresh database schema and existing backup migration are repeatable and preserve records", async (t) => {
  await database.ready;
  const freshPath = path.join(tempRoot, "fresh.sqlite");
  const fresh = createDatabase(freshPath);
  await fresh.ready;
  const freshUsers = await all(fresh, "PRAGMA table_info(users)");
  const freshOrders = await all(fresh, "PRAGMA table_info(orders)");
  assert.ok(freshUsers.some((column) => column.name === "is_admin"));
  assert.ok(freshUsers.some((column) => column.name === "role"));
  assert.ok(freshUsers.some((column) => column.name === "password_hash"));
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 2")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 3")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 4")).count, 1);
  for (const table of ["product_categories", "product_images", "product_moderation_history"]) assert.ok(await all(fresh, `PRAGMA table_info(${table})`));
  assert.ok((await all(fresh, "PRAGMA table_info(products)")).some(column => column.name === "price_minor"));
  assert.ok((await all(fresh, "PRAGMA table_info(farmer_applications)")).some(column => column.name === "reviewer_admin_id"));
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 5")).count, 1);
  assert.ok(await all(fresh, "PRAGMA table_info(product_submission_events)"));
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 6")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 7")).count, 1);
  assert.ok(await all(fresh, "PRAGMA table_info(product_content_submissions)"));
  assert.ok(await all(fresh, "PRAGMA table_info(legacy_inventory_events)"));
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 8")).count, 1);
  assert.equal((await all(fresh, "PRAGMA index_list(reviews)")).some((index) => index.name === "idx_reviews_product_user"), true);
  assert.ok((await all(fresh, "PRAGMA table_info(products)")).some(column => column.name === "archived_at"));
  assert.ok((await all(fresh, "PRAGMA table_info(farmer_application_events)")).some(column => column.name === "event_type"));
  assert.ok(freshOrders.some((column) => column.name === "address"));
  assert.equal((await get(fresh, "PRAGMA integrity_check")).integrity_check, "ok");
  await fresh.closeAsync();

  if (!backupPath || !fs.existsSync(backupPath)) {
    // CI has no access to the private M3/M1 backup. Fresh-database, upgrade and rollback
    // assertions still run below; the existing-database assertions require the verified copy.
    t.diagnostic("M3_BACKUP_DB/M1_BACKUP_DB is not configured; skipping legacy-backup migration assertions.");
  } else {
  const legacyPath = path.join(tempRoot, "existing-copy.sqlite");
  fs.copyFileSync(backupPath, legacyPath);
  const legacy = createDatabase(legacyPath);
  await legacy.ready;
  const preservedBeforeRepeat = await snapshot(legacy);
  const counts = {};
  for (const table of ["users", "products", "orders", "reviews"]) counts[table] = (await get(legacy, `SELECT COUNT(*) AS count FROM ${table}`)).count;
  await database.migrateDatabase(legacy);
  assert.equal(await snapshot(legacy), preservedBeforeRepeat, "legacy fields and values must remain unchanged by the repeated migration");
  for (const table of Object.keys(counts)) assert.equal((await get(legacy, `SELECT COUNT(*) AS count FROM ${table}`)).count, counts[table]);
  assert.ok((await all(legacy, "PRAGMA table_info(orders)")).some((column) => column.name === "address"));
  assert.ok((await all(legacy, "PRAGMA table_info(reviews)")).some((column) => column.name === "product_id"));
  assert.ok((await all(legacy, "PRAGMA table_info(users)")).some((column) => column.name === "role"));
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 2")).count, 1);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 3")).count, 1);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 4")).count, 1);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 5")).count, 1);
  assert.ok(await all(legacy, "PRAGMA table_info(product_submission_events)"));
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 6")).count, 1);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 7")).count, 1);
  assert.ok(await all(legacy, "PRAGMA table_info(product_content_submissions)"));
  assert.ok(await all(legacy, "PRAGMA table_info(legacy_inventory_events)"));
  assert.equal((await get(legacy, "SELECT COUNT(*) AS n FROM product_content_submissions")).n, 0);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS n FROM legacy_inventory_events")).n, 0);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 8")).count, 1);
  assert.equal((await all(legacy, "PRAGMA index_list(reviews)")).some((index) => index.name === "idx_reviews_product_user"), true);
  assert.ok((await all(legacy, "PRAGMA table_info(products)")).some(column => column.name === "archived_at"));
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM products WHERE archived_at IS NOT NULL")).count, 0, "legacy products must remain live after migration");
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM products WHERE owner_user_id IS NOT NULL OR approval_status <> 'approved' OR price_minor <> CAST(ROUND(price*100) AS INTEGER)")).count, 0);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM farmer_applications")).count, 0);
  assert.equal((await all(legacy, "PRAGMA foreign_key_check")).length, 0);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM users WHERE is_admin = 1 AND role <> 'admin'")).count, 0);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM users WHERE is_admin = 0 AND role <> 'customer'")).count, 0);
  assert.equal((await get(legacy, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 1")).count, 1);
  await legacy.closeAsync();

  const rollbackPath=path.join(tempRoot,"rollback-copy.sqlite");fs.copyFileSync(backupPath,rollbackPath);const rollbackDb=await new Promise((resolve,reject)=>{const instance=new sqlite3.Database(rollbackPath,error=>error?reject(error):resolve(instance));});
  await run(rollbackDb,"CREATE TRIGGER block_m4_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=4 BEGIN SELECT RAISE(ABORT,'forced test rollback'); END");
  await assert.rejects(database.migrateDatabase(rollbackDb));
  assert.equal((await get(rollbackDb,"SELECT COUNT(*) AS count FROM schema_migrations WHERE version=4")).count,0);
  assert.equal((await all(rollbackDb,"PRAGMA table_info(products)")).some(column=>column.name==="owner_user_id"),false);
  assert.equal((await get(rollbackDb,"SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='product_categories'")).count,0);
  assert.equal((await get(rollbackDb,"SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='product_submission_events'")).count,0);
  assert.equal((await get(rollbackDb,"SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='product_content_submissions'")).count,0);
  await new Promise(resolve=>rollbackDb.close(resolve));
  }

  // Upgrade from the current M4 schema (version 5) to version 6: simulate a v5 database
  // by removing the forward-only archival marker, then migrate it again.
  const upgradePath = path.join(tempRoot, "v5-upgrade.sqlite");
  const upgradeDb = createDatabase(upgradePath);
  await upgradeDb.ready;
  const productsBeforeUpgrade = (await get(upgradeDb, "SELECT COUNT(*) AS n FROM products")).n;
  await run(upgradeDb, "DELETE FROM schema_migrations WHERE version = 6");
  await run(upgradeDb, "DROP INDEX IF EXISTS idx_products_archived");
  await run(upgradeDb, "ALTER TABLE products DROP COLUMN archived_at");
  assert.equal((await all(upgradeDb, "PRAGMA table_info(products)")).some(column => column.name === "archived_at"), false);
  await database.migrateDatabase(upgradeDb);
  assert.equal((await get(upgradeDb, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 6")).count, 1);
  assert.equal((await all(upgradeDb, "PRAGMA table_info(products)")).some(column => column.name === "archived_at"), true);
  assert.equal((await get(upgradeDb, "SELECT COUNT(*) AS n FROM products")).n, productsBeforeUpgrade);
  assert.equal((await get(upgradeDb, "SELECT COUNT(*) AS count FROM products WHERE archived_at IS NOT NULL")).count, 0);
  assert.equal((await all(upgradeDb, "PRAGMA foreign_key_check")).length, 0);
  assert.equal((await get(upgradeDb, "PRAGMA integrity_check")).integrity_check, "ok");
  await upgradeDb.closeAsync();

  const v6Path=path.join(tempRoot,"v6-upgrade.sqlite");const v6=createDatabase(v6Path);await v6.ready;
  await run(v6,"DROP TRIGGER IF EXISTS product_content_submissions_no_update");
  await run(v6,"DROP TRIGGER IF EXISTS product_content_submissions_no_delete");
  await run(v6,"DROP TRIGGER IF EXISTS legacy_inventory_events_no_update");
  await run(v6,"DROP TRIGGER IF EXISTS legacy_inventory_events_no_delete");
  await run(v6,"DROP INDEX IF EXISTS idx_product_content_submissions_product");
  await run(v6,"DROP INDEX IF EXISTS idx_legacy_inventory_events_product");
  await run(v6,"DROP TABLE product_content_submissions");
  await run(v6,"DROP TABLE legacy_inventory_events");
  await run(v6,"DELETE FROM schema_migrations WHERE version=7");
  assert.equal((await all(v6,"PRAGMA table_info(product_content_submissions)")).length,0);
  await database.migrateDatabase(v6);
  assert.equal((await get(v6,"SELECT COUNT(*) AS count FROM schema_migrations WHERE version=7")).count,1);
  assert.ok((await all(v6,"PRAGMA table_info(product_content_submissions)")).length>0);
  assert.ok((await all(v6,"PRAGMA table_info(legacy_inventory_events)")).length>0);
  assert.equal((await get(v6,"PRAGMA integrity_check")).integrity_check,"ok");
  assert.equal((await all(v6,"PRAGMA foreign_key_check")).length,0);
  await v6.closeAsync();

  // Upgrade from the M4.4 schema (version 7) to version 8: drop the review uniqueness index
  // and the v8 marker, then migrate again and confirm the guarantee is recreated.
  const v7Path = path.join(tempRoot, "v7-to-v8.sqlite");
  const v7 = createDatabase(v7Path);
  await v7.ready;
  await run(v7, "DROP INDEX IF EXISTS idx_reviews_product_user");
  await run(v7, "DELETE FROM schema_migrations WHERE version = 8");
  assert.equal((await all(v7, "PRAGMA index_list(reviews)")).some((index) => index.name === "idx_reviews_product_user"), false);
  await database.migrateDatabase(v7);
  assert.equal((await get(v7, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 8")).count, 1);
  assert.equal((await all(v7, "PRAGMA index_list(reviews)")).some((index) => index.name === "idx_reviews_product_user"), true);
  assert.equal((await get(v7, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.equal((await all(v7, "PRAGMA foreign_key_check")).length, 0);
  await v7.closeAsync();

  t.after(async () => {
    await database.closeAsync().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
});
