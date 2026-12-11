const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
// Requiring ../db opens the module's default database before the per-test isolated
// databases exist. Keep that module-level handle entirely in memory so this test can
// never migrate or write the developer/demo database.
process.env.NODE_ENV = "test";
process.env.DB_FILE = ":memory:";
process.env.ENV_FILE = path.join(os.tmpdir(), "farmer-store-m1.2-absent.env");
const database = require("../db");
const { createDatabase } = database;
const sqlite3 = require("sqlite3");
const { all, get, run } = require("../sqlite");
const {
  applyPaymentSucceeded,
  applyRefundSucceeded,
  bindProviderPaymentIntent,
  orderLineItems,
  reconcilePaymentEvent,
} = require("../orderLifecycle");

async function harness(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "farmer-store-m12-"));
  const db = createDatabase(path.join(root, "isolated.sqlite"));
  await db.ready;
  await run(db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('testpay','Test Provider',1)");
  t.after(async () => { await db.closeAsync().catch(() => {}); await fs.rm(root, { recursive: true, force: true }); });
  return db;
}

async function order(db, { priceMinor = 1000, quantity = 2 } = {}) {
  const user = await run(db, "INSERT INTO users(name,email,password,role,status) VALUES('Buyer','m12-'||lower(hex(randomblob(8)))||'@example.test','x','customer','active')");
  const category = await get(db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
  const product = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,category_id,unit,normalized_unit,quantity,reserved_quantity,available,approval_status,updated_at)
    VALUES(NULL,'M12 Rice','m12 rice','',?,?,?,'kg','kg',?,1,1,'approved',CURRENT_TIMESTAMP)`, [priceMinor / 100, priceMinor, category.id, quantity - 1]);
  const itemJson = JSON.stringify([{ productId: product.lastID, qty: 1, name: "M12 Rice", price: priceMinor / 100 }]);
  const placed = await run(db, `INSERT INTO orders(user_id,items,total,status,payment_status,currency,address,inventory_reserved,legacy,reservation_expires_at)
    VALUES(?,?,?,'pending_payment','pending','INR','{}',1,0,'2099-01-01 00:00:00')`, [user.lastID, itemJson, priceMinor / 100]);
  return { userId: user.lastID, productId: product.lastID, orderId: placed.lastID, itemJson };
}

function capture(o, overrides = {}) {
  return {
    orderId: o.orderId, provider: "TestPay", providerEventId: `evt-${o.orderId}`,
    amountMinor: 1000, currency: "INR", providerPaymentIntentId: `intent-${o.orderId}`,
    providerPaymentReference: `reference-${o.orderId}`, verifiedAt: "2026-12-05T10:11:12.123Z", ...overrides,
  };
}

async function bind(db, o, values = {}) {
  const event = capture(o, values);
  return bindProviderPaymentIntent(db, { orderId: o.orderId, provider: event.provider, providerPaymentIntentId: event.providerPaymentIntentId, providerPaymentReference: event.providerPaymentReference });
}

test("M1.2 migration 22 is additive, repeatable, integrity-safe and persistent after reopen", async (t) => {
  const db = await harness(t);
  assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 40);
  for (const table of ["payment_providers", "payment_event_ingestions", "payment_event_processing_outcomes", "payment_provider_intents", "payment_refund_events", "payment_reconciliations", "inventory_reconciliation_events", "payment_evidence_guard"]) {
    assert.ok((await all(db, "SELECT name FROM sqlite_master WHERE type='table' AND name=?", [table])).length, `${table} exists`);
  }
  await database.migrateDatabase(db);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=22")).n, 1);
  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
  const trigger = await get(db, "SELECT name FROM sqlite_master WHERE type='trigger' AND name='payment_events_no_replace'");
  assert.ok(trigger);
  const filePath = db.filePath;
  await db.closeAsync();
  const reopened = new sqlite3.Database(filePath);
  const persisted = await new Promise((resolve, reject) => reopened.get("SELECT name FROM sqlite_master WHERE type='trigger' AND name='payment_events_no_replace'", (error, row) => error ? reject(error) : resolve(row)));
  assert.ok(persisted, "append-only replacement guard persists after close/reopen");
  await new Promise((resolve, reject) => reopened.close((error) => error ? reject(error) : resolve()));
});

test("migration 22 strictly corrects malformed reservation counts and rolls back atomically", async (t) => {
  const db = await harness(t), o = await order(db);
  await run(db, "UPDATE orders SET items=? WHERE id=?", [`[{\"productId\":${o.productId},\"qty\":true}]`, o.orderId]);
  await run(db, "UPDATE products SET reserved_quantity=3 WHERE id=?", [o.productId]);
  for (const name of ["payment_event_ingestions_no_replace", "payment_events_no_replace", "unmatched_payment_events_no_replace", "payment_event_outcomes_no_replace", "payment_intents_no_replace", "payment_refunds_no_replace", "payment_reconciliations_no_replace", "inventory_reconciliation_no_replace", "payment_evidence_guard_no_replace", "orders_no_delete_with_unresolved_payment_event", "products_no_delete_with_order_reference"]) {
    await run(db, `DROP TRIGGER IF EXISTS ${name}`);
  }
  for (const name of ["idx_payment_intents_one_per_order", "idx_payment_event_ingestion_matched", "idx_payment_event_ingestion_unmatched"]) await run(db, `DROP INDEX IF EXISTS ${name}`);
  await run(db, "DELETE FROM schema_migrations WHERE version=22");
  await run(db, "CREATE TRIGGER block_migration_22 BEFORE INSERT ON schema_migrations WHEN NEW.version=22 BEGIN SELECT RAISE(ABORT,'forced migration 22 rollback'); END");
  await assert.rejects(database.migrateDatabase(db), /forced migration 22 rollback/);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=22")).n, 0);
  assert.equal((await get(db, "SELECT reserved_quantity FROM products WHERE id=?", [o.productId])).reserved_quantity, 3, "failed migration rolls its backfill back");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name='payment_events_no_replace'")).n, 0, "failed migration rolls its DDL back");
  await run(db, "DROP TRIGGER block_migration_22");
  await database.migrateDatabase(db);
  assert.equal((await get(db, "SELECT reserved_quantity FROM products WHERE id=?", [o.productId])).reserved_quantity, 0, "boolean JSON quantity cannot inflate reserved stock");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=22")).n, 1);
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
});

test("verified capture ingestion commits before application failures and retries idempotently", async (t) => {
  const db = await harness(t), o = await order(db);
  await bind(db, o);
  await run(db, `CREATE TRIGGER inject_inventory_failure BEFORE UPDATE ON products WHEN OLD.id=${o.productId} BEGIN SELECT RAISE(ABORT,'injected inventory failure'); END`);
  const first = await applyPaymentSucceeded(db, capture(o));
  assert.equal(first.outcome, "failed");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_event_ingestions WHERE provider_event_id=?", [`evt-${o.orderId}`])).n, 1);
  assert.equal((await get(db, "SELECT outcome FROM payment_event_processing_outcomes WHERE ingestion_id=? ORDER BY id DESC LIMIT 1", [first.ingestionId])).outcome, "failed");
  assert.equal((await get(db, "SELECT payment_status FROM orders WHERE id=?", [o.orderId])).payment_status, "pending");
  assert.equal((await get(db, "SELECT reserved_quantity FROM products WHERE id=?", [o.productId])).reserved_quantity, 1);
  await run(db, "DROP TRIGGER inject_inventory_failure");
  const retry = await applyPaymentSucceeded(db, capture(o));
  assert.equal(retry.outcome, "applied");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_event_ingestions WHERE provider_event_id=?", [`evt-${o.orderId}`])).n, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_events WHERE provider_event_id=?", [`evt-${o.orderId}`])).n, 1);
  assert.equal((await get(db, "SELECT payment_status FROM orders WHERE id=?", [o.orderId])).payment_status, "paid");
  assert.equal((await get(db, "SELECT reserved_quantity FROM products WHERE id=?", [o.productId])).reserved_quantity, 0);
});

test("event outcome insertion failure rolls back payment application but keeps ingestion", async (t) => {
  const db = await harness(t), o = await order(db);
  await bind(db, o);
  await run(db, "CREATE TRIGGER inject_outcome_failure BEFORE INSERT ON payment_event_processing_outcomes WHEN NEW.outcome='applied' BEGIN SELECT RAISE(ABORT,'injected outcome failure'); END");
  const failed = await applyPaymentSucceeded(db, capture(o));
  assert.equal(failed.outcome, "failed");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_event_ingestions")).n, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_events")).n, 0);
  assert.equal((await get(db, "SELECT payment_status FROM orders WHERE id=?", [o.orderId])).payment_status, "pending");
  await run(db, "DROP TRIGGER inject_outcome_failure");
  assert.equal((await applyPaymentSucceeded(db, capture(o))).outcome, "applied");
});

test("capture and intent binding preserve a legitimately unavailable provider reference as null", async (t) => {
  const db = await harness(t), o = await order(db);
  const event = capture(o, { providerPaymentReference: null });
  await bind(db, o, { providerPaymentReference: null });
  const applied = await applyPaymentSucceeded(db, event);
  assert.equal(applied.outcome, "applied");
  assert.equal((await get(db, "SELECT provider_payment_reference FROM payment_event_ingestions WHERE provider_event_id=?", [event.providerEventId])).provider_payment_reference, null);
  assert.equal((await get(db, "SELECT provider_payment_reference FROM payment_events WHERE provider_event_id=?", [event.providerEventId])).provider_payment_reference, null);
});

test("order update failure leaves the committed provider evidence recoverable", async (t) => {
  const db = await harness(t), o = await order(db);
  await bind(db, o);
  await run(db, `CREATE TRIGGER inject_order_failure BEFORE UPDATE ON orders WHEN OLD.id=${o.orderId} BEGIN SELECT RAISE(ABORT,'injected order failure'); END`);
  const failed = await applyPaymentSucceeded(db, capture(o));
  assert.equal(failed.outcome, "failed");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_event_ingestions")).n, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_events")).n, 0);
  assert.equal((await get(db, "SELECT reserved_quantity FROM products WHERE id=?", [o.productId])).reserved_quantity, 1);
  await run(db, "DROP TRIGGER inject_order_failure");
  assert.equal((await applyPaymentSucceeded(db, capture(o))).outcome, "applied");
});

test("application transaction commit failure rolls back order and stock but retains ingestion", async (t) => {
  const db = await harness(t), o = await order(db);
  await bind(db, o);
  await run(db, "CREATE TABLE commit_failure_probe(user_id INTEGER REFERENCES users(id) DEFERRABLE INITIALLY DEFERRED)");
  await run(db, `CREATE TRIGGER inject_deferred_commit_failure AFTER UPDATE ON orders WHEN OLD.id=${o.orderId} BEGIN INSERT INTO commit_failure_probe(user_id) VALUES(-999); END`);
  const failed = await applyPaymentSucceeded(db, capture(o));
  assert.equal(failed.outcome, "failed");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_event_ingestions WHERE provider_event_id=?", [`evt-${o.orderId}`])).n, 1);
  assert.equal((await get(db, "SELECT payment_status FROM orders WHERE id=?", [o.orderId])).payment_status, "pending");
  assert.equal((await get(db, "SELECT reserved_quantity FROM products WHERE id=?", [o.productId])).reserved_quantity, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_events WHERE provider_event_id=?", [`evt-${o.orderId}`])).n, 0);
  assert.equal((await get(db, "SELECT outcome FROM payment_event_processing_outcomes WHERE ingestion_id=? ORDER BY id DESC LIMIT 1", [failed.ingestionId])).outcome, "failed");
  await run(db, "DROP TRIGGER inject_deferred_commit_failure");
  assert.equal((await applyPaymentSucceeded(db, capture(o))).outcome, "applied");
});

test("matched and unmatched ledgers reject REPLACE and conflict-update without changing evidence", async (t) => {
  const db = await harness(t), matched = await order(db);
  await bind(db, matched);
  await applyPaymentSucceeded(db, capture(matched));
  const stored = await get(db, "SELECT * FROM payment_events WHERE order_id=?", [matched.orderId]);
  await assert.rejects(run(db, `INSERT OR REPLACE INTO payment_events(id,order_id,provider,provider_event_id,event_type,payment_status,amount_minor,currency,provider_payment_reference,provider_payment_intent_id,verified_at,received_at,processing_outcome,reconciliation_required,created_at,ingestion_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [stored.id, stored.order_id, stored.provider, stored.provider_event_id, stored.event_type, stored.payment_status, stored.amount_minor, stored.currency, stored.provider_payment_reference, stored.provider_payment_intent_id, stored.verified_at, stored.received_at, stored.processing_outcome, stored.reconciliation_required, stored.created_at, stored.ingestion_id]), /immutable|identity/);
  await assert.rejects(run(db, `INSERT INTO payment_events(id,order_id,provider,provider_event_id,event_type,payment_status,amount_minor,currency,provider_payment_reference,provider_payment_intent_id,verified_at,received_at,processing_outcome,reconciliation_required,created_at,ingestion_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET amount_minor=999`, [stored.id, stored.order_id, stored.provider, stored.provider_event_id, stored.event_type, stored.payment_status, stored.amount_minor, stored.currency, stored.provider_payment_reference, stored.provider_payment_intent_id, stored.verified_at, stored.received_at, stored.processing_outcome, stored.reconciliation_required, stored.created_at, stored.ingestion_id]), /immutable|identity/);
  await assert.rejects(run(db, "UPDATE payment_events SET amount_minor=1 WHERE id=?", [stored.id]), /append-only/);
  await assert.rejects(run(db, "DELETE FROM payment_events WHERE id=?", [stored.id]), /append-only/);
  assert.equal((await get(db, "SELECT amount_minor FROM payment_events WHERE id=?", [stored.id])).amount_minor, stored.amount_minor);

  const orphan = { ...capture(await order(db)), orderId: 987654321, providerEventId: "unmatched-preserved" };
  await applyPaymentSucceeded(db, orphan);
  const unmatched = await get(db, "SELECT * FROM unmatched_payment_events WHERE provider_event_id=?", [orphan.providerEventId]);
  await assert.rejects(run(db, `INSERT OR REPLACE INTO unmatched_payment_events(id,provider,provider_event_id,event_type,payment_status,amount_minor,currency,provider_payment_intent_id,provider_payment_reference,verified_at,received_at,processing_outcome,reconciliation_required,conflict_reason,created_at,ingestion_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [unmatched.id, unmatched.provider, unmatched.provider_event_id, unmatched.event_type, unmatched.payment_status, unmatched.amount_minor, unmatched.currency, unmatched.provider_payment_intent_id, unmatched.provider_payment_reference, unmatched.verified_at, unmatched.received_at, unmatched.processing_outcome, unmatched.reconciliation_required, unmatched.conflict_reason, unmatched.created_at, unmatched.ingestion_id]), /immutable|identity/);
  await assert.rejects(run(db, "UPDATE unmatched_payment_events SET amount_minor=1 WHERE id=?", [unmatched.id]), /append-only/);
  await assert.rejects(run(db, "DELETE FROM unmatched_payment_events WHERE id=?", [unmatched.id]), /append-only/);
  assert.equal((await get(db, "SELECT amount_minor FROM unmatched_payment_events WHERE id=?", [unmatched.id])).amount_minor, unmatched.amount_minor);
});

test("canonical provider identity is case-normalized, event IDs remain case-sensitive, and duplicate deliveries serialize", async (t) => {
  const db = await harness(t), o = await order(db);
  await bind(db, o);
  const base = capture(o);
  const [a, b, c] = await Promise.all([
    applyPaymentSucceeded(db, base), applyPaymentSucceeded(db, { ...base, provider: "testpay" }),
    applyPaymentSucceeded(db, { ...base, provider: " TESTPAY " }),
  ]);
  assert.equal([a, b, c].filter((x) => x.outcome === "applied").length, 1);
  assert.equal([a, b, c].filter((x) => x.duplicate).length, 2);
  await assert.rejects(applyPaymentSucceeded(db, { ...base, provider: "unknown" }), /not registered/);
  const caseVariant = await applyPaymentSucceeded(db, { ...base, providerEventId: base.providerEventId.toUpperCase() });
  assert.equal(caseVariant.outcome, "needs_reconciliation");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_event_ingestions WHERE lower(provider_event_id)=lower(?)", [base.providerEventId])).n, 2);
});

test("payment intent and reference bindings cannot be reused or silently replaced", async (t) => {
  const db = await harness(t), first = await order(db), second = await order(db);
  await bind(db, first);
  await assert.rejects(bindProviderPaymentIntent(db, { orderId: second.orderId, provider: "testpay", providerPaymentIntentId: `intent-${first.orderId}`, providerPaymentReference: `reference-${second.orderId}` }), /already bound/);
  await assert.rejects(bindProviderPaymentIntent(db, { orderId: second.orderId, provider: "testpay", providerPaymentIntentId: `intent-${second.orderId}`, providerPaymentReference: `reference-${first.orderId}` }), /already bound/);
  await bind(db, second);
  const wrong = await applyPaymentSucceeded(db, capture(second, { providerPaymentIntentId: `intent-${first.orderId}`, providerPaymentReference: `reference-${first.orderId}` }));
  assert.equal(wrong.reason, "intent_order_mismatch");
  assert.equal((await get(db, "SELECT payment_status FROM orders WHERE id=?", [second.orderId])).payment_status, "pending");
});

test("concurrent intent binding permits one order and rejects cross-order reuse", async (t) => {
  const db = await harness(t), one = await order(db), two = await order(db);
  const attempts = await Promise.allSettled([
    bindProviderPaymentIntent(db, { orderId: one.orderId, provider: "testpay", providerPaymentIntentId: "one-intent", providerPaymentReference: "one-reference" }),
    bindProviderPaymentIntent(db, { orderId: two.orderId, provider: "TESTPAY", providerPaymentIntentId: "one-intent", providerPaymentReference: "two-reference" }),
  ]);
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(attempts.filter((result) => result.status === "rejected").length, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_provider_intents WHERE provider_payment_intent_id='one-intent'")).n, 1);
});

test("success capture rejects invalid amounts, timestamps and non-success semantics", async (t) => {
  const db = await harness(t), o = await order(db), base = capture(o);
  for (const amountMinor of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1000", undefined]) {
    await assert.rejects(applyPaymentSucceeded(db, { ...base, providerEventId: `amount-${String(amountMinor)}`, amountMinor }), /amountMinor/);
  }
  for (const verifiedAt of [null, "", 0, "not-a-date", "2026-02-30T10:00:00Z"]) {
    await assert.rejects(applyPaymentSucceeded(db, { ...base, providerEventId: `time-${String(verifiedAt)}`, verifiedAt }), /verifiedAt/);
  }
  for (const eventType of ["payment.failed", "refund.succeeded", "capture.unknown"]) {
    await assert.rejects(applyPaymentSucceeded(db, { ...base, providerEventId: eventType, eventType }), /recognized successful capture/);
  }
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_event_ingestions")).n, 0);
});

test("reconciliation links original unmatched evidence only after admin validation", async (t) => {
  const db = await harness(t), o = await order(db), admin = await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,is_admin,email_verified,mfa_enabled) VALUES('Admin','admin-m12@example.test','x','x','admin','active',1,0,0)");
  const event = capture(o, { orderId: 999999 });
  await bind(db, o, event);
  const unmatched = await applyPaymentSucceeded(db, event);
  assert.equal(unmatched.reason, "order_not_found");
  const ingestion = await get(db, "SELECT id FROM payment_event_ingestions WHERE provider_event_id=?", [event.providerEventId]);
  await assert.rejects(reconcilePaymentEvent(db, { ingestionId: ingestion.id, orderId: o.orderId, reason: "validated match", actorUserId: o.userId }), /active admin/);
  const linked = await reconcilePaymentEvent(db, { ingestionId: ingestion.id, orderId: o.orderId, decision: "validated", reason: "intent and order verified", actorUserId: admin.lastID });
  assert.equal(linked.outcome, "applied");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM unmatched_payment_events WHERE provider_event_id=?", [event.providerEventId])).n, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_events WHERE provider_event_id=?", [event.providerEventId])).n, 0);
  assert.equal((await get(db, "SELECT payment_status FROM orders WHERE id=?", [o.orderId])).payment_status, "paid");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_reconciliations WHERE ingestion_id=?", [ingestion.id])).n, 1);
});

test("refund events are distinct, idempotent, bounded and never restore inventory", async (t) => {
  const db = await harness(t), o = await order(db), values = capture(o);
  await bind(db, o);
  await applyPaymentSucceeded(db, values);
  const inventory = await get(db, "SELECT quantity,reserved_quantity FROM products WHERE id=?", [o.productId]);
  const partial = await applyRefundSucceeded(db, { ...values, providerEventId: "refund-partial", eventType: "refund.succeeded", amountMinor: 300, verifiedAt: "2026-12-05T10:20:30Z" });
  assert.equal(partial.outcome, "applied");
  assert.equal(partial.fullRefund, false);
  assert.equal((await get(db, "SELECT payment_status FROM orders WHERE id=?", [o.orderId])).payment_status, "paid");
  const full = await applyRefundSucceeded(db, { ...values, providerEventId: "refund-full", eventType: "refund.succeeded", amountMinor: 700, verifiedAt: "2026-12-05T10:21:30Z" });
  assert.equal(full.fullRefund, true);
  assert.equal((await get(db, "SELECT payment_status FROM orders WHERE id=?", [o.orderId])).payment_status, "refunded");
  assert.equal((await applyRefundSucceeded(db, { ...values, providerEventId: "refund-full", eventType: "refund.succeeded", amountMinor: 700, verifiedAt: "2026-12-05T10:21:30Z" })).duplicate, true);
  const over = await applyRefundSucceeded(db, { ...values, providerEventId: "refund-over", eventType: "refund.succeeded", amountMinor: 1, verifiedAt: "2026-12-05T10:22:30Z" });
  assert.equal(over.reason, "refund_exceeds_captured_balance");
  await assert.rejects(applyPaymentSucceeded(db, { ...values, providerEventId: "refund-is-not-capture", eventType: "refund.succeeded" }), /recognized successful capture/);
  assert.deepEqual(await get(db, "SELECT quantity,reserved_quantity FROM products WHERE id=?", [o.productId]), inventory);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM payment_refund_events WHERE order_id=?", [o.orderId])).n, 2);
});

test("reservation item parser accepts JSON integers only", () => {
  assert.deepEqual(orderLineItems('[{"productId":3,"qty":2}]'), [{ productId: 3, qty: 2 }]);
  for (const items of [
    '[{"productId":true,"qty":1}]', '[{"productId":"3","qty":1}]',
    '[{"productId":3,"qty":"1"}]', '[{"productId":3,"qty":1.5}]',
    '[{"productId":3,"qty":0}]', '[{"productId":9007199254740992,"qty":1}]', "{bad json",
  ]) assert.throws(() => orderLineItems(items));
});

test("failed multi-product reservation release rolls back and records a recoverable inconsistency", async (t) => {
  const db = await harness(t), o = await order(db);
  const category = await get(db, "SELECT id FROM product_categories WHERE active=1 ORDER BY id LIMIT 1");
  const second = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,category_id,unit,normalized_unit,quantity,reserved_quantity,available,approval_status,updated_at)
    VALUES(NULL,'M12 Second','m12 second','',10,1000,?,'kg','kg',1,1,1,'approved',CURRENT_TIMESTAMP)`, [category.id]);
  const json = JSON.stringify([{ productId: o.productId, qty: 1 }, { productId: second.lastID, qty: 1 }]);
  await run(db, "UPDATE orders SET items=? WHERE id=?", [json, o.orderId]);
  await run(db, "DROP TRIGGER products_no_delete_with_active_reservation");
  await run(db, "DROP TRIGGER products_no_delete_with_order_reference");
  await run(db, "DELETE FROM products WHERE id=?", [second.lastID]);
  const expired = await require("../orderLifecycle").expireOverdueReservations(db, { now: new Date("2100-01-01T00:00:00Z"), limit: 10 });
  assert.deepEqual(expired, { scanned: 1, expired: 0, failed: 1 });
  assert.deepEqual(await get(db, "SELECT status,inventory_reserved,stock_restored_at FROM orders WHERE id=?", [o.orderId]), { status: "pending_payment", inventory_reserved: 1, stock_restored_at: null });
  assert.equal((await get(db, "SELECT reserved_quantity FROM products WHERE id=?", [o.productId])).reserved_quantity, 1, "the first line was rolled back, not partially released");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM inventory_reconciliation_events WHERE order_id=?", [o.orderId])).n, 1);
});

