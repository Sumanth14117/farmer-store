"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const { listPushSubscriptions } = require("../repositories/pushSubscriptionRepository");

test("push subscription repository: returns seeded row (postgres)", { skip: !hasDb }, async () => {
  const db = createSharedDatabase({ env: process.env });
  assert.equal(db.client, "postgres");
  const uid = 900001;
  await db.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
    [uid, "Push PG User", "pushpg@example.test", "x", "x", "customer", "active", true]);
  await db.run("DELETE FROM push_subscriptions WHERE user_id=$1", [uid]);
  const insertedAt = new Date().toISOString();
  await db.run("INSERT INTO push_subscriptions (user_id, endpoint, endpoint_hash, p256dh, auth, created_at, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [uid, "https://push.example.test/pg", "hashpg", "pkey", "auth", insertedAt, insertedAt]);
  const rows = await listPushSubscriptions(db, uid);
  assert.ok(Array.isArray(rows));
  assert.equal(rows.length, 1);
  // Timestamps follow the SQLite-compatible UTC text contract (no offset).
  assert.match(rows[0].created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(rows[0].created_at, insertedAt.slice(0, 19).replace("T", " "));
  assert.equal(typeof rows[0].id, "number");
  // empty user
  const empty = await listPushSubscriptions(db, 999999);
  assert.deepEqual(empty, []);
  await db.run("DELETE FROM push_subscriptions WHERE user_id=$1", [uid]);
  await db.close();
});
