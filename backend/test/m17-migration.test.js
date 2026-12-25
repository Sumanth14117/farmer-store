"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.JWT_SECRET = "m17-migration-test-secret-not-a-real-credential-123456";
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fs-m17-migration-"));
process.env.DB_FILE = path.join(tempRoot, "default.sqlite");
process.env.ENV_FILE = path.join(tempRoot, "missing-env");

const database = require("../db");
const { all, get, run } = require("../sqlite");

test("migration 39 rolls back cleanly when execution is interrupted and reapplies", async () => {
  const directory = fs.mkdtempSync(path.join(tempRoot, "case-"));
  const db = database.createDatabase(path.join(directory, "upgrade.sqlite"));
  try {
    await db.ready;
    assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 48);

    await run(db, "DROP TABLE IF EXISTS push_subscriptions");
    await run(db, "DROP INDEX IF EXISTS idx_delivery_exception_events_cycle");
    await run(db, "ALTER TABLE order_delivery_exception_events DROP COLUMN lifecycle_cycle");
    await run(db, "ALTER TABLE order_delivery_exceptions DROP COLUMN lifecycle_cycle");
    await run(db, "DROP INDEX IF EXISTS idx_products_discovery_newest");
    await run(db, "DROP INDEX IF EXISTS idx_products_discovery_price");
    await run(db, "DROP INDEX IF EXISTS idx_products_discovery_name");
    await run(db, "DELETE FROM schema_migrations WHERE version IN (46,47)");
    await run(db, "DELETE FROM schema_migrations WHERE version=45");
    await run(db, "DELETE FROM schema_migrations WHERE version=44");
    await run(db, "DELETE FROM schema_migrations WHERE version=43");
    await run(db, "DELETE FROM schema_migrations WHERE version=42");
    await run(db, "DELETE FROM schema_migrations WHERE version=41");
    await run(db, "DELETE FROM schema_migrations WHERE version=40");
    await run(db, "DELETE FROM schema_migrations WHERE version=39");
    assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 48);

    await run(db, `CREATE TRIGGER m17_injected_failure BEFORE INSERT ON schema_migrations
      WHEN NEW.version=39 BEGIN SELECT RAISE(ABORT,'m17 injected failure'); END`);
    await assert.rejects(database.migrateDatabase(db), /m17 injected failure/);

    assert.equal((await get(db, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version=39")).count, 0,
      "failed migration leaves no version row");
    assert.equal((await all(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='push_subscriptions'")).length, 0,
      "failed migration leaves no partial table");

    await run(db, "DROP TRIGGER m17_injected_failure");
    await database.migrateDatabase(db);
    await database.migrateDatabase(db);
    assert.equal((await get(db, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version=39")).count, 1);
    assert.equal((await all(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='push_subscriptions'")).length, 1);
    assert.equal((await all(db, "PRAGMA index_list(push_subscriptions)")).some((index) => index.name === "idx_push_subscriptions_user"), true);
    assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 48);
    assert.ok((await all(db, "PRAGMA table_info(order_delivery_exceptions)")).some((column) => column.name === "lifecycle_cycle"));
    assert.equal((await all(db, "PRAGMA foreign_key_check")).length, 0);
    assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  } finally {
    await db.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
