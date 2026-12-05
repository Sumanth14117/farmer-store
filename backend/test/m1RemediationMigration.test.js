const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m1-remediation-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "m1-remediation-migration-secret-never-use-production";
process.env.DB_FILE = path.join(tempRoot, "default.sqlite");
process.env.ENV_FILE = path.join(tempRoot, "absent.env");

const database = require("../db");
const { createDatabase } = database;
const { all, get, run } = require("../sqlite");

const V20_PAYMENT_COLUMNS = [
  "currency",
  "provider_payment_reference",
  "provider_payment_intent_id",
  "verified_at",
  "received_at",
  "order_status_at_receipt",
  "payment_status_at_receipt",
  "processing_outcome",
  "reconciliation_required",
  "conflict_reason",
  "applied_at",
];

// Take a current (v20) database back to the exact v19 schema by removing only
// migration-20 objects. This lets the test seed real v19 rows and then exercise
// the upgrade path rather than testing a hand-written approximation of v20.
async function downgradeToV19(target) {
  // The current checkout already includes additive M1.2 migration 21/22. These
  // tests intentionally peel migration 20 back to 19, so remove the later
  // cross-ledger trigger before its referenced migration-20 table is dropped.
  await run(target, "DROP TRIGGER IF EXISTS payment_events_identity_guard");
  await run(target, "DROP TRIGGER IF EXISTS unmatched_payment_events_identity_guard");
  await run(target, "DROP TRIGGER IF EXISTS payment_events_validate_insert");
  await run(target, "DROP TRIGGER IF EXISTS payment_events_evidence_guard");
  await run(target, "DROP TRIGGER IF EXISTS payment_events_no_replace");
  await run(target, "DROP TRIGGER IF EXISTS unmatched_payment_events_no_replace");
  await run(target, "DROP TRIGGER IF EXISTS unmatched_payment_events_no_update");
  await run(target, "DROP TRIGGER IF EXISTS unmatched_payment_events_no_delete");
  await run(target, "DROP TRIGGER IF EXISTS unmatched_payment_events_validate_insert");
  await run(target, "DROP TRIGGER IF EXISTS unmatched_payment_events_evidence_guard");
  await run(target, "DROP TRIGGER IF EXISTS products_no_delete_with_active_reservation");
  await run(target, "DROP TRIGGER IF EXISTS products_no_delete_with_order_reference");
  await run(target, "DROP INDEX IF EXISTS idx_orders_payment_intent");
  await run(target, "DROP INDEX IF EXISTS idx_payment_events_provider_reference");
  await run(target, "DROP INDEX IF EXISTS idx_payment_events_provider_intent");
  await run(target, "DROP INDEX IF EXISTS idx_payment_events_outcome");
  await run(target, "DROP TRIGGER IF EXISTS payment_events_no_update");
  await run(target, "DROP TRIGGER IF EXISTS payment_events_no_delete");
  await run(target, "DROP TRIGGER IF EXISTS payment_events_validate_insert");
  await run(target, "DROP TABLE IF EXISTS unmatched_payment_events");
  for (const column of [...V20_PAYMENT_COLUMNS].reverse()) {
    const columns = await all(target, "PRAGMA table_info(payment_events)");
    if (columns.some((entry) => entry.name === column)) await run(target, `ALTER TABLE payment_events DROP COLUMN ${column}`);
  }
  for (const column of ["payment_intent_id", "currency"]) {
    const columns = await all(target, "PRAGMA table_info(orders)");
    if (columns.some((entry) => entry.name === column)) await run(target, `ALTER TABLE orders DROP COLUMN ${column}`);
  }
  for (const column of ["auto_sold_out", "reserved_quantity"]) {
    const columns = await all(target, "PRAGMA table_info(products)");
    if (columns.some((entry) => entry.name === column)) await run(target, `ALTER TABLE products DROP COLUMN ${column}`);
  }
  await run(target, "DELETE FROM schema_migrations WHERE version = 20");
}

async function seedV19(target) {
  const user = await run(target, "INSERT INTO users(name,email,password) VALUES('Migration Buyer','migration-buyer@example.test','x')");
  const paidUser = await run(target, "INSERT INTO users(name,email,password) VALUES('Migration Paid','migration-paid@example.test','x')");
  const category = await run(target, "INSERT INTO product_categories(name,normalized_name,active) VALUES('Migration Category','migration category',1)");
  const reservedProduct = await run(
    target,
    "INSERT INTO products(owner_user_id,name,price,price_minor,quantity,available,approval_status,category_id,updated_at) VALUES(NULL,'Migration Reserved Rice',10,1000,3,1,'approved',?,CURRENT_TIMESTAMP)",
    [category.lastID],
  );
  const paidProduct = await run(
    target,
    "INSERT INTO products(owner_user_id,name,price,price_minor,quantity,available,approval_status,category_id,updated_at) VALUES(NULL,'Migration Paid Rice',10,1000,4,1,'approved',?,CURRENT_TIMESTAMP)",
    [category.lastID],
  );
  const soldOutProduct = await run(
    target,
    "INSERT INTO products(owner_user_id,name,price,price_minor,quantity,available,approval_status,category_id,updated_at) VALUES(NULL,'Migration Sold Out Rice',10,1000,0,0,'approved',?,CURRENT_TIMESTAMP)",
    [category.lastID],
  );
  const fractionalProduct = await run(
    target,
    "INSERT INTO products(owner_user_id,name,price,price_minor,quantity,available,approval_status,category_id,updated_at) VALUES(NULL,'Migration Fractional Rice',10,1000,3,1,'approved',?,CURRENT_TIMESTAMP)",
    [category.lastID],
  );

  const address = JSON.stringify({ name: "Migration Buyer", phone: "+91 98765 43210", street: "1 Migration Road", city: "Mysuru", pincode: "570001" });
  const pending = await run(
    target,
    "INSERT INTO orders(user_id,items,total,status,payment_status,address,reservation_expires_at,inventory_reserved,legacy) VALUES(?,?,?,'pending_payment','pending',?,?,1,0)",
    [user.lastID, JSON.stringify([{ productId: reservedProduct.lastID, name: "Migration Reserved Rice", price: 10, qty: 2 }]), 20, address, "2099-01-01 00:00:00"],
  );
  const fractional = await run(
    target,
    "INSERT INTO orders(user_id,items,total,status,payment_status,address,reservation_expires_at,inventory_reserved,legacy) VALUES(?,?,?,'pending_payment','pending',?,?,1,0)",
    [user.lastID, JSON.stringify([{ productId: fractionalProduct.lastID, name: "Migration Fractional Rice", price: 10, qty: 1.5 }]), 15, address, "2099-01-01 00:00:00"],
  );
  const paidAt = "2026-01-02 03:04:05";
  const paid = await run(
    target,
    "INSERT INTO orders(user_id,items,total,status,payment_status,payment_provider,payment_reference,paid_at,address,inventory_reserved,legacy) VALUES(?,?,?,'confirmed','paid','oldpay','old-provider-event',?,?,0,0)",
    [paidUser.lastID, JSON.stringify([{ productId: paidProduct.lastID, name: "Migration Paid Rice", price: 10, qty: 1 }]), 10, paidAt, address],
  );
  const legacy = await run(
    target,
    "INSERT INTO orders(user_id,items,total,status,address,legacy) VALUES(?,?,?,'Placed',?,1)",
    [paidUser.lastID, JSON.stringify([{ productId: paidProduct.lastID, name: "Migration Paid Rice", price: 10, qty: 1 }]), 10, address],
  );
  const event = await run(
    target,
    "INSERT INTO payment_events(order_id,provider,provider_event_id,event_type,payment_status,amount_minor,created_at) VALUES(?,'oldpay','old-provider-event','payment.succeeded','paid',1000,?)",
    [paid.lastID, paidAt],
  );

  return {
    reservedProduct: reservedProduct.lastID,
    paidProduct: paidProduct.lastID,
    soldOutProduct: soldOutProduct.lastID,
    fractionalProduct: fractionalProduct.lastID,
    pendingOrder: pending.lastID,
    fractionalOrder: fractional.lastID,
    paidOrder: paid.lastID,
    legacyOrder: legacy.lastID,
    event: event.lastID,
    paidAt,
    address,
  };
}

test("migration 20 backfills only reliable reservations and preserves payment history", async (t) => {
  await database.ready;
  const targetPath = path.join(tempRoot, "v19-upgrade.sqlite");
  const target = createDatabase(targetPath);
  await target.ready;
  await downgradeToV19(target);
  assert.equal((await all(target, "PRAGMA table_info(orders)")).some((entry) => entry.name === "currency"), false);
  assert.equal((await all(target, "PRAGMA table_info(products)")).some((entry) => entry.name === "reserved_quantity"), false);
  assert.equal((await all(target, "PRAGMA table_info(payment_events)")).some((entry) => entry.name === "processing_outcome"), false);
  const seeded = await seedV19(target);

  await database.migrateDatabase(target);

  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=20")).n, 1);
  const reserved = await get(target, "SELECT quantity,reserved_quantity,available,auto_sold_out FROM products WHERE id=?", [seeded.reservedProduct]);
  assert.deepEqual(reserved, { quantity: 3, reserved_quantity: 2, available: 1, auto_sold_out: 0 }, "reserved stock is derived from the live reservation; available stock is not restored");
  const soldOut = await get(target, "SELECT quantity,reserved_quantity,available,auto_sold_out FROM products WHERE id=?", [seeded.soldOutProduct]);
  assert.deepEqual(soldOut, { quantity: 0, reserved_quantity: 0, available: 0, auto_sold_out: 0 }, "historical sold-out state is not inferred as automatic");
  const fractional = await get(target, "SELECT quantity,reserved_quantity,available,auto_sold_out FROM products WHERE id=?", [seeded.fractionalProduct]);
  assert.deepEqual(fractional, { quantity: 3, reserved_quantity: 0, available: 1, auto_sold_out: 0 }, "a malformed fractional reservation is not rounded into reserved stock");

  const pending = await get(target, "SELECT status,payment_status,legacy,currency,payment_intent_id,paid_at,inventory_reserved FROM orders WHERE id=?", [seeded.pendingOrder]);
  assert.deepEqual(pending, {
    status: "pending_payment",
    payment_status: "pending",
    legacy: 0,
    currency: "INR",
    payment_intent_id: null,
    paid_at: null,
    inventory_reserved: 1,
  });
  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM payment_events WHERE order_id=?", [seeded.pendingOrder])).n, 0, "no payment is fabricated for a reservation");

  const paid = await get(target, "SELECT status,payment_status,payment_provider,payment_reference,paid_at,currency FROM orders WHERE id=?", [seeded.paidOrder]);
  assert.deepEqual(paid, {
    status: "confirmed",
    payment_status: "paid",
    payment_provider: "oldpay",
    payment_reference: "old-provider-event",
    paid_at: seeded.paidAt,
    currency: "INR",
  });
  const legacy = await get(target, "SELECT status,payment_status,legacy,currency,paid_at FROM orders WHERE id=?", [seeded.legacyOrder]);
  assert.deepEqual(legacy, { status: "Placed", payment_status: "pending", legacy: 1, currency: "INR", paid_at: null });

  const event = await get(target, "SELECT * FROM payment_events WHERE id=?", [seeded.event]);
  assert.equal(event.amount_minor, 1000, "historical amount is preserved");
  assert.equal(event.currency, "INR", "historical INR meaning is preserved");
  assert.equal(event.processing_outcome, "applied");
  assert.equal(event.reconciliation_required, 0);
  assert.equal(event.received_at, seeded.paidAt, "receipt time is derived from the historical row");
  assert.equal(event.applied_at, seeded.paidAt, "an applied historical event keeps its application time");
  assert.equal(event.verified_at, null, "verification time is never invented");
  assert.equal(event.provider_payment_intent_id, null, "provider intent is never invented");
  assert.equal(event.provider_payment_reference, null, "provider payment reference is never invented");
  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM payment_events")).n, 1);
  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN ('payment_events_no_update','payment_events_no_delete','payment_events_validate_insert')")).n, 3);
  assert.ok((await all(target, "PRAGMA table_info(unmatched_payment_events)")).length > 0);
  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN ('unmatched_payment_events_no_update','unmatched_payment_events_no_delete')")).n, 2);
  assert.equal((await get(target, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(target, "PRAGMA foreign_key_check"), []);

  // A repeated migration is a no-op and does not duplicate ledger rows or
  // backfill reserved stock a second time.
  await database.migrateDatabase(target);
  assert.deepEqual(await get(target, "SELECT quantity,reserved_quantity FROM products WHERE id=?", [seeded.reservedProduct]), { quantity: 3, reserved_quantity: 2 });
  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM payment_events")).n, 1);
  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=20")).n, 1);
  await target.closeAsync();
});

test("a failed migration 20 rolls back all schema and backfill changes", async (t) => {
  await database.ready;
  const targetPath = path.join(tempRoot, "v19-rollback.sqlite");
  const target = createDatabase(targetPath);
  await target.ready;
  await downgradeToV19(target);
  const seeded = await seedV19(target);
  await run(target, "CREATE TRIGGER block_migration_20 BEFORE INSERT ON schema_migrations WHEN NEW.version=20 BEGIN SELECT RAISE(ABORT,'forced migration 20 rollback'); END");

  await assert.rejects(database.migrateDatabase(target), /forced migration 20 rollback/);

  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=20")).n, 0);
  assert.equal((await all(target, "PRAGMA table_info(products)")).some((entry) => entry.name === "reserved_quantity"), false);
  assert.equal((await all(target, "PRAGMA table_info(products)")).some((entry) => entry.name === "auto_sold_out"), false);
  assert.equal((await all(target, "PRAGMA table_info(orders)")).some((entry) => entry.name === "currency"), false);
  assert.equal((await all(target, "PRAGMA table_info(orders)")).some((entry) => entry.name === "payment_intent_id"), false);
  assert.equal((await all(target, "PRAGMA table_info(payment_events)")).some((entry) => entry.name === "processing_outcome"), false);
  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN ('payment_events_no_update','payment_events_no_delete','payment_events_validate_insert','unmatched_payment_events_no_update','unmatched_payment_events_no_delete')")).n, 0);
  assert.equal((await all(target, "PRAGMA table_info(unmatched_payment_events)")).length, 0);
  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM payment_events")).n, 1);
  assert.equal((await get(target, "SELECT COUNT(*) AS n FROM orders WHERE id=?", [seeded.pendingOrder])).n, 1);
  assert.equal((await get(target, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(target, "PRAGMA foreign_key_check"), []);
  await target.closeAsync();
});
