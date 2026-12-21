"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4h-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4h-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "t.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { updateProductAvailability } = require("../repositories/productAvailabilityRepository");
const { run, get, all } = require("../sqlite");

const ADMIN_ID = 730;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function addProduct({ quantity = 5, available = 1, autoSoldOut = 0, archivedAt = null } = {}) {
  const result = await run(db, `INSERT INTO products(name,price,quantity,available,auto_sold_out,approval_status,archived_at,updated_at)
    VALUES(?,10,?,?,?,'approved',?,'2000-01-01 00:00:00')`, ["4H SQLite Product", quantity, available, autoSoldOut, archivedAt]);
  return result.lastID;
}
async function productRow(id) {
  return get(db, "SELECT id,quantity,available,auto_sold_out,archived_at,updated_at FROM products WHERE id=?", [id]);
}
async function auditRows(id) {
  const rows = await all(db, `SELECT * FROM admin_activity_events
    WHERE action='product.availability_changed' AND entity_id=? ORDER BY id`, [String(id)]);
  return rows.map((row) => ({ ...row, metadata: JSON.parse(row.metadata_json) }));
}
function observingHandle(base, onStatement) {
  return Object.freeze({
    ...base,
    async transaction(callback) {
      return base.transaction(async (tx) => callback({
        query: (t, p) => tx.query(t, p),
        queryOne: (t, p) => tx.queryOne(t, p),
        run: (t, p) => onStatement ? onStatement(tx, t, p) : tx.run(t, p),
      }));
    },
  });
}

let shared;
test.before(async () => {
  await db.ready;
  shared = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  await run(db, `INSERT OR IGNORE INTO users(id,name,email,password,password_hash,role,status,email_verified,is_admin)
    VALUES(?,?,?,?,?,'admin','active',1,1)`, [ADMIN_ID, "Availability Admin 4H", "availability4h-admin@example.test", "x", "x"]);
});
test.after(async () => {
  await shared.close();
});

test("4H sqlite repo: successful update changes the product and writes one matching audit event", async () => {
  const id = await addProduct({ available: 1, autoSoldOut: 1, quantity: 5 });
  const result = await updateProductAvailability(shared, { productId: id, available: false, actorUserId: ADMIN_ID });
  assert.deepEqual(result, { ok: true });

  const row = await productRow(id);
  assert.equal(row.available, 0);
  assert.equal(row.auto_sold_out, 0, "auto_sold_out is reset");
  assert.notEqual(row.updated_at, "2000-01-01 00:00:00", "updated_at is refreshed");

  const events = await auditRows(id);
  assert.equal(events.length, 1, "exactly one audit event is written");
  const event = events[0];
  assert.match(event.event_id, UUID_RE);
  assert.equal(event.actor_user_id, ADMIN_ID);
  assert.equal(event.actor_role, "admin");
  assert.equal(event.action, "product.availability_changed");
  assert.equal(event.entity_type, "product");
  assert.equal(event.entity_id, String(id));
  assert.equal(event.request_id, null);
  assert.deepEqual(event.metadata, { from_available: true, to_available: false });
  assert.ok(typeof event.created_at === "string" && event.created_at.length >= 19);

  assert.deepEqual(await updateProductAvailability(shared, { productId: id, available: true, actorUserId: ADMIN_ID }), { ok: true });
  assert.equal((await productRow(id)).available, 1);
  const second = await auditRows(id);
  assert.equal(second.length, 2);
  assert.deepEqual(second[1].metadata, { from_available: false, to_available: true });
});

test("4H sqlite repo: no-op update keeps existing behavior (timestamp refresh and audit event)", async () => {
  const id = await addProduct({ available: 1, quantity: 5 });
  assert.deepEqual(await updateProductAvailability(shared, { productId: id, available: true, actorUserId: ADMIN_ID }), { ok: true });
  const row = await productRow(id);
  assert.equal(row.available, 1);
  assert.notEqual(row.updated_at, "2000-01-01 00:00:00");
  const events = await auditRows(id);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].metadata, { from_available: true, to_available: true });
});

test("4H sqlite repo: missing, archived and blocked products write nothing", async () => {
  assert.equal(await updateProductAvailability(shared, { productId: 999999, available: false, actorUserId: ADMIN_ID }), null);

  const archivedId = await addProduct({ available: 0, archivedAt: "2025-01-01 00:00:00" });
  assert.deepEqual(await updateProductAvailability(shared, { productId: archivedId, available: true, actorUserId: ADMIN_ID }), { archived: true });
  const archivedRow = await productRow(archivedId);
  assert.equal(archivedRow.available, 0);
  assert.equal((await auditRows(archivedId)).length, 0);

  const zeroId = await addProduct({ available: 1, quantity: 0 });
  assert.deepEqual(await updateProductAvailability(shared, { productId: zeroId, available: true, actorUserId: ADMIN_ID }), { blocked: true });
  assert.equal((await productRow(zeroId)).available, 1);
  assert.equal((await auditRows(zeroId)).length, 0);

  // Disabling a zero-quantity product is still allowed.
  assert.deepEqual(await updateProductAvailability(shared, { productId: zeroId, available: false, actorUserId: ADMIN_ID }), { ok: true });
  assert.equal((await productRow(zeroId)).available, 0);
  assert.equal((await auditRows(zeroId)).length, 1);
});

test("4H sqlite repo: audit failure after the UPDATE rolls back the product and a later transaction succeeds", async () => {
  const id = await addProduct({ available: 1, quantity: 5 });
  const observed = [];
  let insideAvailable = "not-observed";
  const spy = observingHandle(shared, async (tx, sql, params) => {
    observed.push(sql.replace(/\s+/g, " ").trim().slice(0, 60));
    const result = await tx.run(sql, params);
    if (/^UPDATE products/i.test(sql.trim())) {
      insideAvailable = (await tx.queryOne("SELECT available FROM products WHERE id=?", [id])).available;
    }
    return result;
  });

  // Unknown actor passes helper validation and fails the audit foreign key inside the transaction.
  await assert.rejects(() => updateProductAvailability(spy, { productId: id, available: false, actorUserId: 999999 }),
    /FOREIGN KEY constraint failed/);
  assert.ok(observed.some((sql) => sql.startsWith("UPDATE products")), "the product UPDATE ran before the audit failure");
  assert.ok(observed.some((sql) => sql.startsWith("INSERT INTO admin_activity_events")), "the audit INSERT was attempted");
  assert.ok(observed.findIndex((sql) => sql.startsWith("UPDATE products")) < observed.findIndex((sql) => sql.startsWith("INSERT INTO admin_activity_events")));
  assert.equal(insideAvailable, 0, "the UPDATE was applied inside the transaction before the audit failure");

  const row = await productRow(id);
  assert.equal(row.available, 1, "the product update was rolled back");
  assert.equal((await auditRows(id)).length, 0, "no audit row was committed");

  // Invalid actor identity also fails after the UPDATE and rolls back.
  await assert.rejects(() => updateProductAvailability(shared, { productId: id, available: false, actorUserId: 0 }), /A valid audit actor is required/);
  assert.equal((await productRow(id)).available, 1);
  assert.equal((await auditRows(id)).length, 0);

  // A subsequent valid transaction succeeds.
  assert.deepEqual(await updateProductAvailability(shared, { productId: id, available: false, actorUserId: ADMIN_ID }), { ok: true });
  assert.equal((await productRow(id)).available, 0);
  assert.equal((await auditRows(id)).length, 1);
});

test("4H sqlite repo: concurrent updates both commit with their own audit rows", async () => {
  const id = await addProduct({ available: 0, quantity: 5 });
  const results = await Promise.all([
    updateProductAvailability(shared, { productId: id, available: true, actorUserId: ADMIN_ID }),
    updateProductAvailability(shared, { productId: id, available: false, actorUserId: ADMIN_ID }),
  ]);
  assert.deepEqual(results, [{ ok: true }, { ok: true }]);
  const row = await productRow(id);
  assert.ok(row.available === 0 || row.available === 1);
  const events = await auditRows(id);
  assert.equal(events.length, 2);
  assert.ok(events.every((event) => typeof event.metadata.from_available === "boolean" && typeof event.metadata.to_available === "boolean"));
});
