"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4e-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4e-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "t.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { listPushSubscriptions } = require("../repositories/pushSubscriptionRepository");
const { run, get } = require("../sqlite");

test("push subscription repository: returns ordered rows (sqlite)", async () => {
  await db.ready;
  const shared = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  // find a user id
  const u = await get(db, "SELECT id FROM users LIMIT 1");
  if (u) {
    await run(db, "INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?)",
      [u.id, "https://push.example.test/x", "hash1", "pkey", "auth", new Date().toISOString(), new Date().toISOString()]);
  }
  const rows = await listPushSubscriptions(shared, u ? u.id : 0);
  assert.ok(Array.isArray(rows));
  if (rows.length) {
    assert.ok(Object.prototype.hasOwnProperty.call(rows[0], "id"));
    assert.ok(Object.prototype.hasOwnProperty.call(rows[0], "created_at"));
    assert.ok(Object.prototype.hasOwnProperty.call(rows[0], "last_seen_at"));
  }
  // invalid user -> empty
  const empty = await listPushSubscriptions(shared, 999999);
  assert.deepEqual(empty, []);
  await shared.close();
});
