const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-lifecycle-migration-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "lifecycle-migration-secret-never-use-in-production-1234";
process.env.DB_FILE = path.join(tempRoot, "default.sqlite");
process.env.ENV_FILE = path.join(tempRoot, "absent.env");

const database = require("../db");
const { createDatabase } = database;
const { all, get, run } = require("../sqlite");
const { applyPaymentSucceeded } = require("../orderLifecycle");

const LEGACY_COLUMNS = [
  "payment_status",
  "payment_provider",
  "payment_reference",
  "paid_at",
  "reservation_expires_at",
  "inventory_reserved",
  "stock_restored_at",
  "cancelled_at",
  "expired_at",
  "legacy",
];

// Build an exact migration-18 database from a current fresh database. Migration
// 20 is removed first so the test exercises both 19 and 20 as a real upgrade.
async function downgradeToV18(target) {
  const triggers = [
    "products_no_delete_with_active_reservation", "products_no_delete_with_order_reference", "orders_no_delete_with_unresolved_payment_event",
    "payment_events_no_update", "payment_events_no_delete", "payment_events_validate_insert", "payment_events_identity_guard", "payment_events_evidence_guard", "payment_events_no_replace",
    "unmatched_payment_events_no_update", "unmatched_payment_events_no_delete", "unmatched_payment_events_validate_insert", "unmatched_payment_events_identity_guard", "unmatched_payment_events_evidence_guard", "unmatched_payment_events_no_replace",
    "payment_event_ingestions_no_update", "payment_event_ingestions_no_delete", "payment_event_ingestions_evidence_guard", "payment_event_ingestions_no_replace",
    "payment_event_processing_outcomes_no_update", "payment_event_processing_outcomes_no_delete", "payment_event_processing_outcomes_evidence_guard", "payment_event_outcomes_no_replace",
    "payment_provider_intents_no_update", "payment_provider_intents_no_delete", "payment_provider_intents_evidence_guard", "payment_intents_no_replace",
    "payment_refund_events_no_update", "payment_refund_events_no_delete", "payment_refund_events_evidence_guard", "payment_refunds_no_replace",
    "payment_reconciliations_no_update", "payment_reconciliations_no_delete", "payment_reconciliations_evidence_guard", "payment_reconciliations_no_replace",
    "inventory_reconciliation_events_no_update", "inventory_reconciliation_events_no_delete", "inventory_reconciliation_no_replace",
    "payment_evidence_guard_no_update", "payment_evidence_guard_no_delete", "payment_evidence_guard_no_replace",
  ];
  for (const trigger of triggers) await run(target, `DROP TRIGGER IF EXISTS ${trigger}`);
  await run(target, "DROP INDEX IF EXISTS idx_orders_reservation_expiry");
  await run(target, "DROP INDEX IF EXISTS idx_orders_payment_intent");
  await run(target, "DROP TABLE IF EXISTS payment_evidence_guard");
  for (const table of ["payment_event_processing_outcomes", "payment_refund_events", "payment_reconciliations", "payment_provider_intents", "unmatched_payment_events", "payment_events", "payment_event_ingestions", "payment_providers", "inventory_reconciliation_events"]) await run(target, `DROP TABLE IF EXISTS ${table}`);
  for (const column of ["payment_intent_id", "currency", "refunded_at"]) {
    const columns = await all(target, "PRAGMA table_info(orders)");
    if (columns.some((entry) => entry.name === column)) await run(target, `ALTER TABLE orders DROP COLUMN ${column}`);
  }
  for (const column of ["reserved_quantity", "auto_sold_out"]) {
    const columns = await all(target, "PRAGMA table_info(products)");
    if (columns.some((entry) => entry.name === column)) await run(target, `ALTER TABLE products DROP COLUMN ${column}`);
  }
  for (const column of [...LEGACY_COLUMNS].reverse()) {
    const columns = await all(target, "PRAGMA table_info(orders)");
    if (columns.some((entry) => entry.name === column)) await run(target, `ALTER TABLE orders DROP COLUMN ${column}`);
  }
  await run(target, "DELETE FROM schema_migrations WHERE version IN (19,20,21,22)");
}

test("migration 19 preserves legacy orders, never restocks them and never fabricates a payment", async (t) => {
  await database.ready;

  // Build a database that looks exactly like migration 18: start from a migrated
  // database, then undo migration 19's additive changes.
  const v18Path = path.join(tempRoot, "v18.sqlite");
  const v18 = createDatabase(v18Path);
  await v18.ready;
  await downgradeToV18(v18);
  assert.equal((await all(v18, "PRAGMA table_info(orders)")).some((column) => column.name === "legacy"), false);
  assert.equal((await all(v18, "PRAGMA table_info(products)")).some((column) => column.name === "reserved_quantity"), false);

  const category = (await get(v18, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const user = await run(v18, "INSERT INTO users(name,email,password,role,status) VALUES('Legacy Buyer','legacy-buyer@example.test','hash','customer','active')");
  const farmer = await run(v18, "INSERT INTO users(name,email,password,role,status) VALUES('Legacy Farmer','legacy-farmer@example.test','hash','farmer','active')");
  await run(v18, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Legacy Farm','Legacy Farmer')", [farmer.lastID]);
  const product = await run(v18, "INSERT INTO products(owner_user_id,name,price,price_minor,quantity,available,approval_status,category_id) VALUES(?,?,?,?,5,1,'approved',?)", [farmer.lastID, "Legacy Pumpkin", 20, 2000, category]);
  const items = JSON.stringify([{ productId: product.lastID, name: "Legacy Pumpkin", price: 20, qty: 2 }]);
  const address = JSON.stringify({ name: "Legacy Buyer", phone: "9876543210", street: "1 Old Road", city: "Mysuru", pincode: "570001" });
  const order = await run(v18, "INSERT INTO orders(user_id,items,total,status,address,created_at) VALUES(?,?,?,'Placed',?,'2026-01-02 03:04:05')", [user.lastID, items, 40, address]);
  const before = await get(v18, "SELECT id,user_id,items,total,status,address,created_at FROM orders WHERE id=?", [order.lastID]);

  await database.migrateDatabase(v18);

  const migrated = await get(v18, "SELECT * FROM orders WHERE id=?", [order.lastID]);
  assert.deepEqual(
    { id: migrated.id, user_id: migrated.user_id, items: migrated.items, total: migrated.total, status: migrated.status, address: migrated.address, created_at: migrated.created_at },
    before,
    "every pre-existing order field is preserved",
  );
  assert.equal(migrated.legacy, 1, "existing orders are classified as legacy");
  assert.equal(migrated.payment_status, "pending", "no payment state is inferred");
  assert.equal(migrated.payment_provider, null);
  assert.equal(migrated.payment_reference, null);
  assert.equal(migrated.paid_at, null, "no payment is fabricated");
  assert.equal(migrated.reservation_expires_at, null, "legacy orders receive no reservation");
  assert.equal(migrated.inventory_reserved, 0);
  assert.equal(migrated.stock_restored_at, null);
  assert.equal(migrated.cancelled_at, null);
  assert.equal(migrated.expired_at, null);
  assert.equal((await get(v18, "SELECT quantity FROM products WHERE id=?", [product.lastID])).quantity, 5, "migration never restocks");
  assert.equal((await get(v18, "SELECT COUNT(*) AS n FROM payment_events")).n, 0, "no payment event is fabricated");
  assert.equal((await get(v18, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=19")).n, 1);
  assert.equal((await get(v18, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=20")).n, 1);
  for (const column of LEGACY_COLUMNS) {
    assert.equal((await all(v18, "PRAGMA table_info(orders)")).some((entry) => entry.name === column), true, `orders.${column} exists`);
  }
  assert.ok((await all(v18, "PRAGMA table_info(orders)")).some((entry) => entry.name === "currency"));
  assert.ok((await all(v18, "PRAGMA table_info(orders)")).some((entry) => entry.name === "payment_intent_id"));
  assert.ok((await all(v18, "PRAGMA table_info(products)")).some((entry) => entry.name === "reserved_quantity"));
  assert.ok((await all(v18, "PRAGMA table_info(products)")).some((entry) => entry.name === "auto_sold_out"));
  assert.equal((await all(v18, "PRAGMA index_list(orders)")).some((index) => index.name === "idx_orders_reservation_expiry"), true);
  assert.equal((await get(v18, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(v18, "PRAGMA foreign_key_check"), []);

  // A legacy order can never be marked paid by the payment seam, but its
  // verified capture is still preserved for reconciliation.
  await run(v18, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('testpay','Test Provider',1)");
  const payment = await applyPaymentSucceeded(v18, {
    orderId: order.lastID,
    provider: "testpay",
    providerEventId: `legacy-${order.lastID}`,
    amountMinor: 4000,
    currency: "INR",
    providerPaymentIntentId: `intent-legacy-${order.lastID}`,
    providerPaymentReference: `payment-legacy-${order.lastID}`,
    verifiedAt: new Date().toISOString(),
  });
  assert.equal(payment.conflict, true);
  assert.equal(payment.reason, "legacy_order");
  assert.equal((await get(v18, "SELECT payment_status FROM orders WHERE id=?", [order.lastID])).payment_status, "pending");
  assert.equal((await get(v18, "SELECT COUNT(*) AS n FROM payment_events WHERE order_id=?", [order.lastID])).n, 1);

  // A repeated migration is a no-op for the legacy classification and markers.
  await database.migrateDatabase(v18);
  assert.equal((await get(v18, "SELECT legacy FROM orders WHERE id=?", [order.lastID])).legacy, 1);
  assert.equal((await get(v18, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=19")).n, 1);
  assert.equal((await get(v18, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=20")).n, 1);
  await v18.closeAsync();

  // A failed migration rolls back its columns, triggers and marker.
  const rollbackPath = path.join(tempRoot, "rollback.sqlite");
  const rollback = createDatabase(rollbackPath);
  await rollback.ready;
  await downgradeToV18(rollback);
  await run(rollback, "CREATE TRIGGER block_lifecycle_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=19 BEGIN SELECT RAISE(ABORT,'forced lifecycle rollback'); END");
  await assert.rejects(database.migrateDatabase(rollback));
  assert.equal((await get(rollback, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=19")).n, 0);
  assert.equal((await get(rollback, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=20")).n, 0);
  assert.equal((await all(rollback, "PRAGMA table_info(orders)")).some((entry) => entry.name === "legacy"), false);
  assert.equal((await all(rollback, "PRAGMA table_info(orders)")).some((entry) => entry.name === "currency"), false);
  assert.equal((await all(rollback, "PRAGMA table_info(products)")).some((entry) => entry.name === "reserved_quantity"), false);
  assert.equal((await all(rollback, "PRAGMA table_info(payment_events)")).length, 0);
  assert.equal((await get(rollback, "PRAGMA integrity_check")).integrity_check, "ok");
  await rollback.closeAsync();

  t.after(async () => {
    await database.closeAsync().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
});
