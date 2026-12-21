"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const crypto = require("node:crypto");
const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const { listPushSubscriptions, removePushSubscription } = require("../repositories/pushSubscriptionRepository");

const U1 = 910101;
const U2 = 910102;
const U3 = 910103;
const hash = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const ep = (suffix) => `https://fcm.googleapis.com/fcm/send/${suffix}`;

async function seedUser(db, id, email) {
  await db.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
    [id, `PG ${id}`, email, "x", "x", "customer", "active", true]);
  await db.run("DELETE FROM notification_delivery_jobs WHERE user_id=$1", [id]);
  await db.run("DELETE FROM push_subscriptions WHERE user_id=$1", [id]);
}

async function addSub(db, userId, endpoint) {
  const result = await db.query(
    "INSERT INTO push_subscriptions (user_id, endpoint, endpoint_hash, p256dh, auth, created_at, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
    [userId, endpoint, hash(endpoint), "pkey", "auth", new Date().toISOString(), new Date().toISOString()]
  );
  return result.rows[0].id;
}

test("4F postgres repo: owner removal, ownership, repeated removal, canonical form and FK set null", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  assert.equal(db.client, "postgres");
  try {
    await seedUser(db, U1, "pg-remove1@example.test");
    await seedUser(db, U2, "pg-remove2@example.test");
    const A = ep("pg-a-00000000001");
    const B = ep("pg-b-00000000001");
    const C = ep("pg-c-00000000001");
    await addSub(db, U1, A);
    const bId = await addSub(db, U1, B);
    await addSub(db, U2, C);
    assert.equal((await listPushSubscriptions(db, U1)).length, 2);

    // Another user cannot remove U1's subscription.
    assert.deepEqual(await removePushSubscription(db, { userId: U2, endpoint: A }), { removed: 0 });
    assert.equal((await listPushSubscriptions(db, U1)).length, 2);

    // Related job keeps history with subscription_id set to null.
    await db.run(`INSERT INTO notification_delivery_jobs(user_id,subscription_id,event_key,event_type,audience,title,body,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,CURRENT_TIMESTAMP)`,
    [U1, bId, "4f:pg:fk:1", "order_placed", "customer", "Title", "Body"]);

    // Different casing and explicit :443 identify the stored row.
    const variedA = "HTTPS://FCM.GoogleAPIs.com:443/fcm/send/pg-a-00000000001";
    assert.deepEqual(await removePushSubscription(db, { userId: U1, endpoint: variedA }), { removed: 1 });
    const remaining = await listPushSubscriptions(db, U1);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, bId);
    assert.equal((await listPushSubscriptions(db, U2)).length, 1, "other user's subscription is untouched");

    // Repeated and missing removal.
    assert.deepEqual(await removePushSubscription(db, { userId: U1, endpoint: A }), { removed: 0 });
    assert.deepEqual(await removePushSubscription(db, { userId: U1, endpoint: ep("pg-never-0000000001") }), { removed: 0 });
    assert.deepEqual(await removePushSubscription(db, { userId: U1, endpoint: "https://evil.test/x" }), { removed: 0, invalid: true });

    assert.deepEqual(await removePushSubscription(db, { userId: U1, endpoint: B }), { removed: 1 });
    assert.equal((await listPushSubscriptions(db, U1)).length, 0);
    const job = await db.queryOne("SELECT subscription_id, status FROM notification_delivery_jobs WHERE event_key=$1", ["4f:pg:fk:1"]);
    assert.ok(job, "job row is kept");
    assert.equal(job.subscription_id, null);
    assert.equal(job.status, "pending");
  } finally {
    await db.run("DELETE FROM notification_delivery_jobs WHERE user_id IN ($1,$2)", [U1, U2]).catch(() => {});
    await db.run("DELETE FROM push_subscriptions WHERE user_id IN ($1,$2)", [U1, U2]).catch(() => {});
    await db.close();
  }
});

test("4F postgres repo: concurrent repeated removal and concurrent list/delete keep ownership and data", { skip: !hasDb }, async () => {
  const dbA = createSharedDatabase({ env: process.env });
  const dbB = createSharedDatabase({ env: process.env });
  try {
    await seedUser(dbA, U3, "pg-concurrent3@example.test");
    await seedUser(dbA, U2, "pg-concurrent2@example.test");
    const D1 = ep("pg-d1-0000000001");
    const D2 = ep("pg-d2-0000000001");
    const OTHER = ep("pg-other-00000001");
    await addSub(dbA, U3, D1);
    await addSub(dbA, U3, D2);
    await addSub(dbA, U2, OTHER);

    const results = await Promise.all([
      removePushSubscription(dbA, { userId: U3, endpoint: D1 }),
      removePushSubscription(dbB, { userId: U3, endpoint: D1 }),
    ]);
    assert.deepEqual(results.map((r) => r.removed).sort(), [0, 1], "exactly one concurrent delete removes the row");
    assert.equal((await dbA.queryOne("SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE endpoint_hash=$1", [hash(D1)])).n, 0);

    const [listDuringDelete] = await Promise.all([
      listPushSubscriptions(dbA, U3),
      removePushSubscription(dbB, { userId: U3, endpoint: D2 }),
    ]);
    assert.ok(Array.isArray(listDuringDelete));
    assert.equal((await listPushSubscriptions(dbB, U3)).length, 0);
    assert.equal((await listPushSubscriptions(dbB, U2)).length, 1, "unrelated owner's row stays intact");
    assert.equal((await dbA.queryOne("SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE user_id=$1 AND endpoint_hash=$2", [U2, hash(OTHER)])).n, 1);
  } finally {
    await dbA.run("DELETE FROM notification_delivery_jobs WHERE user_id IN ($1,$2)", [U3, U2]).catch(() => {});
    await dbA.run("DELETE FROM push_subscriptions WHERE user_id IN ($1,$2)", [U3, U2]).catch(() => {});
    await dbB.close();
    await dbA.close();
  }
});
