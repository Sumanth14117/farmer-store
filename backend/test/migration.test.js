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
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 9")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 10")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 11")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 12")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 13")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 14")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 16")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 17")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 18")).count, 1);
  assert.equal((await all(fresh, "PRAGMA table_info(farmer_applications)")).some((column) => column.name === "public_id"), true);
  assert.equal((await all(fresh, "PRAGMA index_list(farmer_applications)")).some((index) => index.name === "idx_farmer_applications_public_id" && Number(index.unique) === 1), true);
  for (const column of ["product_image_id", "product_id", "provider", "provider_asset_id", "original_image_url", "source_url", "title", "creator", "creator_url", "license", "license_version", "license_url", "attribution_text", "verified_source_license_url", "original_metadata_json"]) {
    assert.ok((await all(fresh, "PRAGMA table_info(demo_image_attributions)")).some((entry) => entry.name === column), `Openverse attribution metadata must retain ${column}`);
  }
  const attributionTable = (await all(fresh, "SELECT sql FROM sqlite_master WHERE type='table' AND name='demo_image_attributions'"))[0].sql;
  assert.match(attributionTable, /wikimedia-commons/);
  assert.match(attributionTable, /by-sa/);
  assert.ok((await all(fresh, "PRAGMA table_info(product_view_tokens)")).length > 0, "M8 remediation must add the single-use token table");
  assert.equal((await all(fresh, "PRAGMA index_list(product_view_tokens)")).some(index => index.name === "idx_product_view_tokens_customer_expiry"), true);
  for (const table of ["customer_wishlist", "customer_recent_views", "product_view_activity", "featured_products"]) {
    assert.ok((await all(fresh, `PRAGMA table_info(${table})`)).length > 0, `${table} must be added transactionally by M8`);
  }
  assert.equal((await all(fresh, "PRAGMA index_list(customer_wishlist)")).some(index => index.name === "sqlite_autoindex_customer_wishlist_1"), true, "wishlist account/product pair must be unique");
  assert.ok((await all(fresh, "PRAGMA table_info(products)")).some((column) => column.name === "category_id"));
  assert.ok((await all(fresh, "PRAGMA table_info(products)")).some((column) => column.name === "attributes_json"));
  for (const table of ["product_categories", "provider_images", "category_admin_events", "image_rights_events"]) {
    assert.ok((await all(fresh, `PRAGMA table_info(${table})`)).length > 0);
  }
  assert.ok((await get(fresh, "SELECT COUNT(*) AS count FROM product_categories")).count >= 21);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM products")).count, 0, "M6 seeds reference categories only, never fictional product listings");
  assert.equal((await all(fresh, "PRAGMA index_list(products)")).some((index) => index.name === "idx_products_comparison"), true);
  assert.equal((await all(fresh, "PRAGMA index_list(farmer_applications)")).some((index) => index.name === "idx_farmer_applications_discovery"), true);
  assert.equal((await all(fresh, "PRAGMA index_list(farmer_applications)")).some((index) => index.name === "idx_farmer_applications_directory"), true);
  assert.equal((await all(fresh, "PRAGMA index_list(products)")).some((index) => index.name === "idx_products_normalized_comparison"), true);
  assert.ok((await all(fresh, "PRAGMA table_info(products)")).some((column) => column.name === "normalized_name"));
  assert.ok((await all(fresh, "PRAGMA table_info(products)")).some((column) => column.name === "normalized_unit"));
  assert.equal((await all(fresh, "PRAGMA table_info(farmer_applications)")).some((column) => column.name === "directory_consent"), true);
  assert.equal((await all(fresh, "PRAGMA table_info(farmer_applications)")).some((column) => column.name === "directory_consent_updated_at"), true);
  assert.ok((await all(fresh, "PRAGMA table_info(products)")).some(column => column.name === "archived_at"));
  assert.ok((await all(fresh, "PRAGMA table_info(farmer_application_events)")).some(column => column.name === "event_type"));
  assert.ok(freshOrders.some((column) => column.name === "address"));
  assert.ok(freshOrders.some((column) => column.name === "payment_status"), "M1.1.3 must add the payment status column");
  assert.ok(freshOrders.some((column) => column.name === "legacy"), "M1.1.3 must classify legacy orders");
  assert.ok(freshOrders.some((column) => column.name === "reservation_expires_at"), "M1.1.3 must record reservation deadlines");
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 19")).count, 1);
  assert.ok(await all(fresh, "PRAGMA table_info(payment_events)"));
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 20")).count, 1);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 38")).count, 1);
  assert.ok((await all(fresh, "PRAGMA table_info(products)")).some((column) => column.name === "catalogue_seed_key"));
  assert.equal((await all(fresh, "PRAGMA index_list(products)")).some((index) => index.name === "idx_products_catalogue_seed_key" && Number(index.unique) === 1), true);
  assert.ok((await all(fresh, "PRAGMA table_info(products)")).some((column) => column.name === "reserved_quantity"));
  assert.ok((await all(fresh, "PRAGMA table_info(products)")).some((column) => column.name === "auto_sold_out"));
  assert.ok((await all(fresh, "PRAGMA table_info(orders)")).some((column) => column.name === "currency"));
  assert.ok((await all(fresh, "PRAGMA table_info(orders)")).some((column) => column.name === "payment_intent_id"));
  for (const column of ["currency", "provider_payment_intent_id", "provider_payment_reference", "verified_at", "received_at", "order_status_at_receipt", "payment_status_at_receipt", "processing_outcome", "reconciliation_required", "conflict_reason", "applied_at"]) {
    assert.ok((await all(fresh, "PRAGMA table_info(payment_events)")).some((entry) => entry.name === column), `payment_events.${column} exists`);
  }
  assert.equal((await get(fresh, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN ('payment_events_no_update','payment_events_no_delete','payment_events_validate_insert')")).n, 3);
  assert.ok((await all(fresh, "PRAGMA table_info(unmatched_payment_events)")).length > 0);
  assert.equal((await get(fresh, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN ('unmatched_payment_events_no_update','unmatched_payment_events_no_delete')")).n, 2);
  assert.equal((await get(fresh, "PRAGMA integrity_check")).integrity_check, "ok");
  await fresh.closeAsync();

  const upgrade14 = createDatabase(path.join(tempRoot, "upgrade-13-to-14.sqlite"));
  await upgrade14.ready;
  await run(upgrade14, "DROP INDEX IF EXISTS idx_product_view_tokens_customer_expiry");
  await run(upgrade14, "DROP TABLE product_view_tokens");
  await run(upgrade14, "DELETE FROM schema_migrations WHERE version=14");
  await database.migrateDatabase(upgrade14);
  assert.equal((await get(upgrade14, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=14")).n, 1);
  assert.ok((await all(upgrade14, "PRAGMA table_info(product_view_tokens)")).length > 0);
  assert.equal((await get(upgrade14, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.equal((await all(upgrade14, "PRAGMA foreign_key_check")).length, 0);
  await upgrade14.closeAsync();

  const rollback14 = createDatabase(path.join(tempRoot, "rollback-14.sqlite"));
  await rollback14.ready;
  await run(rollback14, "DROP INDEX IF EXISTS idx_product_view_tokens_customer_expiry");
  await run(rollback14, "DROP TABLE product_view_tokens");
  await run(rollback14, "DELETE FROM schema_migrations WHERE version=14");
  await run(rollback14, "CREATE TRIGGER block_view_token_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=14 BEGIN SELECT RAISE(ABORT,'forced m8.1 token rollback'); END");
  await assert.rejects(database.migrateDatabase(rollback14));
  assert.equal((await get(rollback14, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=14")).n, 0);
  assert.equal((await all(rollback14, "PRAGMA table_info(product_view_tokens)")).length, 0);
  assert.equal((await get(rollback14, "PRAGMA integrity_check")).integrity_check, "ok");
  await rollback14.closeAsync();

  const upgrade13 = createDatabase(path.join(tempRoot, "upgrade-12-to-13.sqlite"));
  await upgrade13.ready;
  for (const table of ["featured_products", "product_view_activity", "customer_recent_views", "customer_wishlist"]) await run(upgrade13, `DROP TABLE ${table}`);
  await run(upgrade13, "DELETE FROM schema_migrations WHERE version=13");
  await database.migrateDatabase(upgrade13);
  assert.equal((await get(upgrade13, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=13")).n, 1);
  assert.equal((await get(upgrade13, "PRAGMA integrity_check")).integrity_check, "ok");
  await upgrade13.closeAsync();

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
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 9")).count, 1);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 10")).count, 1);
  assert.equal((await all(legacy, "PRAGMA index_list(products)")).some((index) => index.name === "idx_products_comparison"), true);
  assert.equal((await all(legacy, "PRAGMA index_list(farmer_applications)")).some((index) => index.name === "idx_farmer_applications_directory"), true);
  assert.equal((await get(legacy, "SELECT COUNT(*) AS n FROM farmer_applications WHERE directory_consent=1")).n, 0, "legacy farmers must not be published by migration");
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
  assert.equal((await get(legacy, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 14")).count, 1);
  assert.ok((await all(legacy, "PRAGMA table_info(product_view_tokens)")).length > 0);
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
  await run(upgradeDb, "DROP INDEX IF EXISTS idx_products_discovery_newest");
  await run(upgradeDb, "DROP INDEX IF EXISTS idx_products_discovery_price");
  await run(upgradeDb, "DROP INDEX IF EXISTS idx_products_discovery_name");
  await run(upgradeDb, "DELETE FROM schema_migrations WHERE version = 46");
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

  // Upgrade from the M5 pre-index schema (version 8) to version 9: drop the additive M5
  // indexes and marker, migrate again, and confirm only indexes were recreated.
  const v8Path = path.join(tempRoot, "v8-to-v9.sqlite");
  const v8 = createDatabase(v8Path);
  await v8.ready;
  const productsBeforeV9 = (await get(v8, "SELECT COUNT(*) AS n FROM products")).n;
  for (const index of ["idx_farmer_applications_discovery", "idx_farmer_applications_coordinates", "idx_products_comparison"]) {
    await run(v8, `DROP INDEX IF EXISTS ${index}`);
  }
  await run(v8, "DELETE FROM schema_migrations WHERE version = 9");
  await database.migrateDatabase(v8);
  assert.equal((await get(v8, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 9")).count, 1);
  for (const index of ["idx_farmer_applications_discovery", "idx_farmer_applications_coordinates", "idx_products_comparison"]) {
    assert.equal((await all(v8, `PRAGMA index_list(${index === "idx_products_comparison" ? "products" : "farmer_applications"})`)).some((row) => row.name === index), true);
  }
  assert.equal((await get(v8, "SELECT COUNT(*) AS n FROM products")).n, productsBeforeV9);
  assert.equal((await get(v8, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.equal((await all(v8, "PRAGMA foreign_key_check")).length, 0);
  await v8.closeAsync();

  // Upgrade from the M4.4 schema (version 7) to version 8: drop the review uniqueness index
  // and the v8 marker, then migrate again and confirm the guarantee is recreated.
  // Upgrade from the v9 consent-less schema to v10: existing applications must remain
  // private by default, with only the additive columns and index created.
  const v9Path = path.join(tempRoot, "v9-to-v10.sqlite");
  const v9 = createDatabase(v9Path);
  await v9.ready;
  await run(v9, "DROP INDEX IF EXISTS idx_farmer_applications_directory");
  await run(v9, "ALTER TABLE farmer_applications DROP COLUMN directory_consent_updated_at");
  await run(v9, "ALTER TABLE farmer_applications DROP COLUMN directory_consent");
  await run(v9, "DELETE FROM schema_migrations WHERE version = 10");
  const existingUser = await run(v9, "INSERT INTO users(name,email,password) VALUES('Existing Farmer','existing-v9@example.test','hash')");
  const existingApplication = await run(v9, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Existing Farm','Existing Farmer')", [existingUser.lastID]);
  await database.migrateDatabase(v9);
  assert.equal((await get(v9, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 10")).count, 1);
  assert.equal((await all(v9, "PRAGMA index_list(farmer_applications)")).some((index) => index.name === "idx_farmer_applications_directory"), true);
  const migratedExisting = await get(v9, "SELECT directory_consent,directory_consent_updated_at FROM farmer_applications WHERE id=?", [existingApplication.lastID]);
  assert.equal(migratedExisting.directory_consent, 0, "existing farmers must default to private");
  assert.equal(migratedExisting.directory_consent_updated_at, null);
  assert.equal((await get(v9, "SELECT COUNT(*) AS n FROM farmer_applications")).n, 1);
  assert.equal((await get(v9, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.equal((await all(v9, "PRAGMA foreign_key_check")).length, 0);
  await v9.closeAsync();

  const v10Path = path.join(tempRoot, "v10-to-v11.sqlite");
  const v10 = createDatabase(v10Path);
  await v10.ready;
  await run(v10, "DROP INDEX IF EXISTS idx_products_normalized_comparison");
  await run(v10, "ALTER TABLE products DROP COLUMN normalized_name");
  await run(v10, "ALTER TABLE products DROP COLUMN normalized_unit");
  await run(v10, "DELETE FROM schema_migrations WHERE version=11");
  const legacyProduct = await run(v10, "INSERT INTO products(name,price,unit) VALUES(?,?,?)", ["ＴＯＭＡＴＯ", 1, " KG "]);
  await database.migrateDatabase(v10);
  const normalizedProduct = await get(v10, "SELECT name,normalized_name,unit,normalized_unit FROM products WHERE id=?", [legacyProduct.lastID]);
  assert.equal(normalizedProduct.name, "ＴＯＭＡＴＯ");
  assert.equal(normalizedProduct.normalized_name, "tomato");
  assert.equal(normalizedProduct.unit, " KG ");
  assert.equal(normalizedProduct.normalized_unit, "kg");
  assert.equal((await get(v10, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=11")).n, 1);
  assert.equal((await get(v10, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(v10, "PRAGMA foreign_key_check"), []);
  await v10.closeAsync();

  const v11RollbackPath = path.join(tempRoot, "v11-rollback.sqlite");
  const v11Rollback = createDatabase(v11RollbackPath);
  await v11Rollback.ready;
  await run(v11Rollback, "DROP INDEX IF EXISTS idx_products_normalized_comparison");
  await run(v11Rollback, "ALTER TABLE products DROP COLUMN normalized_name");
  await run(v11Rollback, "ALTER TABLE products DROP COLUMN normalized_unit");
  await run(v11Rollback, "DELETE FROM schema_migrations WHERE version=11");
  await run(v11Rollback, "CREATE TRIGGER block_m5_2_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=11 BEGIN SELECT RAISE(ABORT,'forced m5.2 rollback'); END");
  await assert.rejects(database.migrateDatabase(v11Rollback));
  assert.equal((await get(v11Rollback, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=11")).n, 0);
  assert.equal((await all(v11Rollback, "PRAGMA table_info(products)")).some((column) => column.name === "normalized_name"), false);
  assert.equal((await all(v11Rollback, "PRAGMA table_info(products)")).some((column) => column.name === "normalized_unit"), false);
  assert.equal((await all(v11Rollback, "PRAGMA index_list(products)")).some((index) => index.name === "idx_products_normalized_comparison"), false);
  await v11Rollback.closeAsync();

  // A v10 migration failure must roll back its two ADD COLUMN statements and index.
  const v10RollbackPath = path.join(tempRoot, "v10-rollback.sqlite");
  const v10Rollback = createDatabase(v10RollbackPath);
  await v10Rollback.ready;
  await run(v10Rollback, "DROP INDEX IF EXISTS idx_farmer_applications_directory");
  await run(v10Rollback, "ALTER TABLE farmer_applications DROP COLUMN directory_consent_updated_at");
  await run(v10Rollback, "ALTER TABLE farmer_applications DROP COLUMN directory_consent");
  await run(v10Rollback, "DELETE FROM schema_migrations WHERE version = 10");
  await run(v10Rollback, "CREATE TRIGGER block_m5_1_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=10 BEGIN SELECT RAISE(ABORT,'forced m5.1 rollback'); END");
  await assert.rejects(database.migrateDatabase(v10Rollback));
  assert.equal((await get(v10Rollback, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version=10")).count, 0);
  assert.equal((await all(v10Rollback, "PRAGMA table_info(farmer_applications)")).some((column) => column.name === "directory_consent"), false);
  assert.equal((await all(v10Rollback, "PRAGMA table_info(farmer_applications)")).some((column) => column.name === "directory_consent_updated_at"), false);
  assert.equal((await all(v10Rollback, "PRAGMA index_list(farmer_applications)")).some((index) => index.name === "idx_farmer_applications_directory"), false);
  await v10Rollback.closeAsync();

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

  // Upgrade from the v17 schema to v18: existing applications must receive a stable, unique,
  // opaque v4 identifier, and a repeated migration must never change an existing value.
  const v17Path = path.join(tempRoot, "v17-to-v18.sqlite");
  const v17 = createDatabase(v17Path);
  await v17.ready;
  await run(v17, "DROP INDEX IF EXISTS idx_farmer_applications_public_id");
  await run(v17, "ALTER TABLE farmer_applications DROP COLUMN public_id");
  await run(v17, "DELETE FROM schema_migrations WHERE version = 18");
  assert.equal((await all(v17, "PRAGMA table_info(farmer_applications)")).some((column) => column.name === "public_id"), false);
  const v17User = await run(v17, "INSERT INTO users(name,email,password) VALUES('V17 Farmer','v17-farmer@example.test','hash')");
  const v17Pending = await run(v17, "INSERT INTO users(name,email,password) VALUES('V17 Pending','v17-pending@example.test','hash')");
  const v17Application = await run(v17, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name,directory_consent) VALUES(?,'approved','V17 Farm','V17 Farmer',1)", [v17User.lastID]);
  await run(v17, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name,directory_consent) VALUES(?,'pending','V17 Pending Farm','V17 Pending',0)", [v17Pending.lastID]);
  const v17Product = await run(v17, "INSERT INTO products(name,price,price_minor,unit,quantity,available,approval_status,owner_user_id) VALUES('V17 Pumpkin',30,3000,'kg',4,1,'approved',?)", [v17User.lastID]);
  await database.migrateDatabase(v17);
  assert.equal((await get(v17, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 18")).n, 1);
  assert.equal((await all(v17, "PRAGMA table_info(farmer_applications)")).some((column) => column.name === "public_id"), true);
  assert.equal((await all(v17, "PRAGMA index_list(farmer_applications)")).some((index) => index.name === "idx_farmer_applications_public_id" && Number(index.unique) === 1), true);
  const v4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const backfilled = await all(v17, "SELECT id,user_id,public_id FROM farmer_applications ORDER BY id");
  assert.equal(backfilled.length, 2, "the backfill must cover every application, not only approved ones");
  for (const row of backfilled) assert.match(row.public_id, v4Pattern, `application ${row.id} must receive a v4 identifier`);
  assert.equal(new Set(backfilled.map((row) => row.public_id)).size, 2, "backfilled identifiers must be unique");
  const approvedBackfill = backfilled.find((row) => row.user_id === v17User.lastID);
  assert.equal(approvedBackfill.id, v17Application.lastID);
  assert.equal((await get(v17, "SELECT owner_user_id FROM products WHERE id=?", [v17Product.lastID])).owner_user_id, v17User.lastID, "product ownership must be preserved");
  await database.migrateDatabase(v17);
  const repeated = await all(v17, "SELECT id,public_id FROM farmer_applications ORDER BY id");
  assert.deepEqual(repeated.map((row) => row.public_id), backfilled.map((row) => row.public_id), "a repeated migration must not regenerate identifiers");
  assert.equal((await get(v17, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 18")).n, 1);
  assert.equal((await get(v17, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(v17, "PRAGMA foreign_key_check"), []);
  await v17.closeAsync();

  // A failed v18 migration must roll back its column and index.
  const v18RollbackPath = path.join(tempRoot, "v18-rollback.sqlite");
  const v18Rollback = createDatabase(v18RollbackPath);
  await v18Rollback.ready;
  await run(v18Rollback, "DROP INDEX IF EXISTS idx_farmer_applications_public_id");
  await run(v18Rollback, "ALTER TABLE farmer_applications DROP COLUMN public_id");
  await run(v18Rollback, "DELETE FROM schema_migrations WHERE version = 18");
  await run(v18Rollback, "CREATE TRIGGER block_public_id_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=18 BEGIN SELECT RAISE(ABORT,'forced public id rollback'); END");
  await assert.rejects(database.migrateDatabase(v18Rollback));
  assert.equal((await get(v18Rollback, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 18")).n, 0);
  assert.equal((await all(v18Rollback, "PRAGMA table_info(farmer_applications)")).some((column) => column.name === "public_id"), false);
  assert.equal((await all(v18Rollback, "PRAGMA index_list(farmer_applications)")).some((index) => index.name === "idx_farmer_applications_public_id"), false);
  assert.equal((await get(v18Rollback, "PRAGMA integrity_check")).integrity_check, "ok");
  await v18Rollback.closeAsync();

  t.after(async () => {
    await database.closeAsync().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
});
