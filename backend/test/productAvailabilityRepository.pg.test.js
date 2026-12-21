"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Pool } = require("pg");
const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const { updateProductAvailability } = require("../repositories/productAvailabilityRepository");

const ADMIN_A = 930001;
const ADMIN_B = 930002;
const MISSING_ACTOR = 930999;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SKIP = { skip: !hasDb };

let releaseCount = 0;
function wrapClient(client) {
  if (!client) return client;
  const current = client.release;
  if (typeof current !== "function" || current.__releaseSpy) return client;
  const original = current.bind(client);
  const wrapped = (...releaseArgs) => { releaseCount += 1; return original(...releaseArgs); };
  wrapped.__releaseSpy = true;
  client.release = wrapped;
  return client;
}
function SpyPool(config) {
  const pool = new Pool(config);
  const originalConnect = pool.connect.bind(pool);
  pool.connect = function (...args) {
    if (typeof args[args.length - 1] === "function") {
      const cb = args[args.length - 1];
      return originalConnect(...args.slice(0, -1), (error, client) => {
        if (error || !client) return cb(error, client);
        return cb(null, wrapClient(client));
      });
    }
    const result = originalConnect(...args);
    if (result && typeof result.then === "function") {
      return result.then((client) => wrapClient(client));
    }
    return result;
  };
  return pool;
}
function openDb() {
  return createSharedDatabase({ env: process.env, postgresOptions: { Pool: SpyPool } });
}
async function seedUsers(db) {
  for (const id of [ADMIN_A, ADMIN_B]) {
    await db.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,'admin','active',true) ON CONFLICT (id) DO NOTHING",
      [id, `Availability Admin ${id}`, `availability4h-${id}@example.test`, "x", "x"]);
  }
}
async function addProduct(db, { quantity = 5, available = true, autoSoldOut = false, archivedAt = null } = {}) {
  const row = await db.queryOne(`INSERT INTO products(name,price,quantity,available,auto_sold_out,approval_status,archived_at)
    VALUES($1,10,$2,$3,$4,'approved',$5) RETURNING id`, ["4H PG Product", quantity, available, autoSoldOut, archivedAt]);
  return row.id;
}
async function productRow(db, id) {
  return db.queryOne("SELECT id,quantity,available,auto_sold_out,archived_at,updated_at FROM products WHERE id=$1", [id]);
}
async function auditRows(db, id) {
  const result = await db.query(`SELECT * FROM admin_activity_events
    WHERE action='product.availability_changed' AND entity_id=$1 ORDER BY id`, [String(id)]);
  return result.rows || [];
}
function observingHandle(base, onStatement) {
  return Object.freeze({
    ...base,
    transaction(callback) {
      return base.transaction((tx) => callback({
        client: tx.client,
        query: (t, p) => tx.query(t, p),
        queryOne: (t, p) => tx.queryOne(t, p),
        run: (t, p) => onStatement ? onStatement(tx, t, p) : tx.run(t, p),
      }));
    },
  });
}

test("4H postgres repo: successful update commits product and exactly one audit event with jsonb metadata", SKIP, async () => {
  const db = openDb();
  assert.equal(db.client, "postgres");
  try {
    await seedUsers(db);
    const id = await addProduct(db, { available: true, autoSoldOut: true, quantity: 5 });
    assert.deepEqual(await updateProductAvailability(db, { productId: id, available: false, actorUserId: ADMIN_A }), { ok: true });
    let row = await productRow(db, id);
    assert.equal(row.available, false);
    assert.equal(row.auto_sold_out, false);
    assert.ok(row.updated_at instanceof Date || typeof row.updated_at === "string");

    let events = await auditRows(db, id);
    assert.equal(events.length, 1);
    const event = events[0];
    assert.match(event.event_id, UUID_RE);
    assert.equal(event.actor_user_id, ADMIN_A);
    assert.equal(event.actor_role, "admin");
    assert.equal(event.action, "product.availability_changed");
    assert.equal(event.entity_type, "product");
    assert.equal(event.entity_id, String(id));
    assert.equal(event.request_id, null);
    assert.deepEqual(event.metadata_json, { from_available: true, to_available: false });
    assert.ok(event.created_at instanceof Date || typeof event.created_at === "string");

    assert.deepEqual(await updateProductAvailability(db, { productId: id, available: true, actorUserId: ADMIN_A }), { ok: true });
    row = await productRow(db, id);
    assert.equal(row.available, true);
    events = await auditRows(db, id);
    assert.equal(events.length, 2);
    assert.deepEqual(events[1].metadata_json, { from_available: false, to_available: true });
  } finally {
    await db.close();
  }
});

test("4H postgres repo: no-op, missing, archived and blocked behavior is unchanged", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const noopId = await addProduct(db, { available: true });
    assert.deepEqual(await updateProductAvailability(db, { productId: noopId, available: true, actorUserId: ADMIN_A }), { ok: true });
    assert.equal((await productRow(db, noopId)).available, true);
    let events = await auditRows(db, noopId);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].metadata_json, { from_available: true, to_available: true });

    assert.equal(await updateProductAvailability(db, { productId: 999999999, available: false, actorUserId: ADMIN_A }), null);

    const archivedId = await addProduct(db, { available: false, archivedAt: new Date().toISOString() });
    assert.deepEqual(await updateProductAvailability(db, { productId: archivedId, available: true, actorUserId: ADMIN_A }), { archived: true });
    assert.equal((await productRow(db, archivedId)).available, false);
    assert.equal((await auditRows(db, archivedId)).length, 0);

    const zeroId = await addProduct(db, { available: true, quantity: 0 });
    assert.deepEqual(await updateProductAvailability(db, { productId: zeroId, available: true, actorUserId: ADMIN_A }), { blocked: true });
    assert.equal((await productRow(db, zeroId)).available, true);
    assert.equal((await auditRows(db, zeroId)).length, 0);
    assert.deepEqual(await updateProductAvailability(db, { productId: zeroId, available: false, actorUserId: ADMIN_A }), { ok: true });
    assert.equal((await productRow(db, zeroId)).available, false);
    assert.equal((await auditRows(db, zeroId)).length, 1);
  } finally {
    await db.close();
  }
});

test("4H postgres repo: audit failure after UPDATE rolls back, releases one client and later transaction succeeds", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const id = await addProduct(db, { available: true, quantity: 5 });
    const observed = [];
    let insideAvailable = "not-observed";
    const spy = observingHandle(db, async (tx, sql, params) => {
      observed.push(sql.replace(/\s+/g, " ").trim().slice(0, 60));
      const result = await tx.run(sql, params);
      if (/^UPDATE products/i.test(sql.trim())) {
        insideAvailable = (await tx.queryOne("SELECT available FROM products WHERE id=$1", [id])).available;
      }
      return result;
    });

    const releasesBefore = releaseCount;
    // Unknown actor passes helper validation and violates the audit foreign key at INSERT time.
    await assert.rejects(() => updateProductAvailability(spy, { productId: id, available: false, actorUserId: MISSING_ACTOR }),
      (error) => error.code === "23503");
    assert.equal(releaseCount - releasesBefore, 1, "the failed transaction releases exactly one client");
    assert.ok(observed.some((sql) => sql.startsWith("UPDATE products")), "the product UPDATE ran before the audit failure");
    assert.ok(observed.some((sql) => sql.startsWith("INSERT INTO admin_activity_events")), "the audit INSERT was attempted");
    assert.ok(observed.findIndex((sql) => sql.startsWith("UPDATE products")) < observed.findIndex((sql) => sql.startsWith("INSERT INTO admin_activity_events")));
    assert.equal(insideAvailable, false, "the UPDATE was visible inside the transaction before the audit failure");
    assert.equal((await productRow(db, id)).available, true, "the product update was rolled back");
    assert.equal((await auditRows(db, id)).length, 0, "no audit row was committed");

    // Validation failure at the audit helper also rolls back after the UPDATE.
    const invalidActorBefore = releaseCount;
    await assert.rejects(() => updateProductAvailability(db, { productId: id, available: false, actorUserId: 0 }), /A valid audit actor is required/);
    assert.equal(releaseCount - invalidActorBefore, 1);
    assert.equal((await productRow(db, id)).available, true);
    assert.equal((await auditRows(db, id)).length, 0);

    // A subsequent valid transaction succeeds.
    const validBefore = releaseCount;
    assert.deepEqual(await updateProductAvailability(db, { productId: id, available: false, actorUserId: ADMIN_A }), { ok: true });
    assert.equal(releaseCount - validBefore, 1);
    assert.equal((await productRow(db, id)).available, false);
    assert.equal((await auditRows(db, id)).length, 1);
  } finally {
    await db.close();
  }
});

test("4H postgres repo: concurrent updates both commit with separate audit rows", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const id = await addProduct(db, { available: false, quantity: 5 });
    const results = await Promise.all([
      updateProductAvailability(db, { productId: id, available: true, actorUserId: ADMIN_A }),
      updateProductAvailability(db, { productId: id, available: false, actorUserId: ADMIN_B }),
    ]);
    assert.deepEqual(results, [{ ok: true }, { ok: true }]);
    const row = await productRow(db, id);
    assert.equal(typeof row.available, "boolean");
    const events = await auditRows(db, id);
    assert.equal(events.length, 2);
    assert.deepEqual(events.map((event) => event.actor_user_id).sort(), [ADMIN_A, ADMIN_B]);
    assert.ok(events.every((event) => typeof event.metadata_json.from_available === "boolean" && typeof event.metadata_json.to_available === "boolean"));
  } finally {
    await db.close();
  }
});
