"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4f-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4f-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "t.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { listPushSubscriptions, removePushSubscription } = require("../repositories/pushSubscriptionRepository");
const { run, get, all } = require("../sqlite");

const USER_A = 701;
const USER_B = 702;
const hash = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const ep = (suffix) => `https://fcm.googleapis.com/fcm/send/${suffix}`;

async function addUser(id, email) {
  await run(db, `INSERT OR IGNORE INTO users(id,name,email,password,password_hash,role,status,email_verified)
    VALUES(?,?,?,'x','x','customer','active',1)`, [id, `User ${id}`, email]);
}

async function addSub(userId, endpoint) {
  await run(db, "INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?)",
    [userId, endpoint, hash(endpoint), "pkey", "auth", new Date().toISOString(), new Date().toISOString()]);
  return (await get(db, "SELECT id FROM push_subscriptions WHERE user_id=? AND endpoint_hash=?", [userId, hash(endpoint)])).id;
}

async function countFor(userId) {
  return (await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=?", [userId])).n;
}

let shared;
test.before(async () => {
  await db.ready;
  shared = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  await addUser(USER_A, "remove4f-a@example.test");
  await addUser(USER_B, "remove4f-b@example.test");
});
test.after(async () => {
  await shared.close();
});

test("4F sqlite repo: owner removes one subscription, list reflects it, others remain", async () => {
  const A = ep("repo-a-000000001");
  const B = ep("repo-b-000000001");
  const C = ep("repo-c-000000001");
  await addSub(USER_A, A);
  await addSub(USER_A, B);
  await addSub(USER_B, C);

  const result = await removePushSubscription(shared, { userId: USER_A, endpoint: A });
  assert.deepEqual(result, { removed: 1 });

  const listed = await listPushSubscriptions(shared, USER_A);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, (await get(db, "SELECT id FROM push_subscriptions WHERE endpoint_hash=?", [hash(B)])).id);
  assert.equal(await countFor(USER_A), 1, "unrelated subscription of the same user is kept");
  assert.equal(await countFor(USER_B), 1, "another user's subscription is kept");
});

test("4F sqlite repo: different user cannot remove another user's subscription", async () => {
  const A = ep("repo-owner-000000001");
  await addSub(USER_A, A);
  const before = await countFor(USER_A);

  const result = await removePushSubscription(shared, { userId: USER_B, endpoint: A });
  assert.deepEqual(result, { removed: 0 });
  assert.equal(await countFor(USER_A), before);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint_hash=?", [hash(A)])).n, 1);
});

test("4F sqlite repo: missing, repeated, malformed and canonicalised removal", async () => {
  const A = ep("repo-repeat-0000001");
  await addSub(USER_A, A);

  assert.deepEqual(await removePushSubscription(shared, { userId: USER_A, endpoint: ep("never-stored-000001") }), { removed: 0 });
  assert.deepEqual(await removePushSubscription(shared, { userId: USER_A, endpoint: A }), { removed: 1 });
  assert.deepEqual(await removePushSubscription(shared, { userId: USER_A, endpoint: A }), { removed: 0 });

  for (const endpoint of ["javascript:alert(1)", "https://evil.test/send/abc123456", "", null, undefined]) {
    assert.deepEqual(await removePushSubscription(shared, { userId: USER_A, endpoint }), { removed: 0, invalid: true });
  }
  await assert.rejects(() => removePushSubscription(shared, { userId: 0, endpoint: A }), /A user is required/);

  const canonical = ep("repo-case-00000001");
  await addSub(USER_A, canonical);
  const varied = `HTTPS://FCM.GoogleAPIs.com:443/fcm/send/repo-case-00000001`;
  assert.deepEqual(await removePushSubscription(shared, { userId: USER_A, endpoint: varied }), { removed: 1 });
  assert.equal((await all(db, "SELECT id FROM push_subscriptions WHERE endpoint_hash=?", [hash(canonical)])).length, 0);
});

test("4F sqlite repo: deleting a subscription sets job.subscription_id to null and keeps the job", async () => {
  const A = ep("repo-fk-0000000001");
  const subId = await addSub(USER_A, A);
  await run(db, `INSERT INTO notification_delivery_jobs(user_id,subscription_id,event_key,event_type,audience,title,body,expires_at)
    VALUES(?,?,?,?,?,?,?,?)`,
  [USER_A, subId, "4f:sqlite:fk:1", "order_placed", "customer", "Title", "Body", new Date().toISOString()]);

  assert.deepEqual(await removePushSubscription(shared, { userId: USER_A, endpoint: A }), { removed: 1 });
  const job = await get(db, "SELECT subscription_id,status FROM notification_delivery_jobs WHERE event_key=?", ["4f:sqlite:fk:1"]);
  assert.ok(job, "job row is kept for audit");
  assert.equal(job.subscription_id, null, "foreign key sets subscription_id to null");
});
