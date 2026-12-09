"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m17-push-test-secret-not-a-real-credential-123456";
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef";
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-m17-push-"));
process.env.DB_FILE = path.join(temp, "test.sqlite");
process.env.ENV_FILE = path.join(temp, "missing-env");

const express = require("express");
const jwt = require("jsonwebtoken");
const db = require("../db");
const { run, all } = require("../sqlite");
const push = require("../pushService");
const { createPushRouter } = require("../pushRoutes");
const { createAuthMiddleware } = require("../middleware");
const config = require("../config");

const VALID_SUBSCRIPTION = {
  endpoint: "https://push.example.test/send/abc123def456",
  keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
};

function fakeAuth(req, res, next) {
  if (!req.headers.authorization) return res.status(401).json({ error: "Unauthorized" });
  req.user = { id: 1 };
  next();
}

let server, base;
test.before(async () => {
  await db.ready;
  await run(db, `INSERT OR IGNORE INTO users(id,name,email,password,password_hash,role,status,email_verified)
    VALUES(1,'Push User','push@example.test','x','x','customer','active',1)`);
  const app = express();
  app.use(express.json());
  app.use("/api/notifications/push", createPushRouter({ db, auth: fakeAuth }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api/notifications/push`;
});
test.after(() => new Promise((resolve) => server.close(resolve)));

async function request(method, suffix, body, { auth = true } = {}) {
  const response = await fetch(base + suffix, {
    method,
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer test" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

test("M17 push routes: config is public and disabled without VAPID keys", async () => {
  assert.equal(push.isPushConfigured(), false);
  const config = await request("GET", "/config", undefined, { auth: false });
  assert.equal(config.status, 200);
  assert.equal(config.data.enabled, false);
  assert.equal(config.data.publicKey, "");
});

test("M17 push routes: subscribe requires authentication", async () => {
  const response = await request("POST", "/subscribe", VALID_SUBSCRIPTION, { auth: false });
  assert.equal(response.status, 401);
});

test("M17 push routes: subscription is validated, stored once and removable", async () => {
  const bad = await request("POST", "/subscribe", { endpoint: "http://insecure.test/x", keys: VALID_SUBSCRIPTION.keys });
  assert.equal(bad.status, 400);

  const first = await request("POST", "/subscribe", VALID_SUBSCRIPTION);
  assert.equal(first.status, 200);
  const second = await request("POST", "/subscribe", VALID_SUBSCRIPTION);
  assert.equal(second.status, 200);
  const rows = await all(db, "SELECT id, endpoint FROM push_subscriptions WHERE user_id=1");
  assert.equal(rows.length, 1, "repeated subscriptions update one row");
  assert.equal(rows[0].endpoint, VALID_SUBSCRIPTION.endpoint);

  const list = await request("GET", "/subscriptions");
  assert.equal(list.status, 200);
  assert.equal(list.data.subscriptions.length, 1);

  const removed = await request("DELETE", "/subscribe", { endpoint: VALID_SUBSCRIPTION.endpoint });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.removed, 1);
  assert.equal((await all(db, "SELECT id FROM push_subscriptions")).length, 0);
});

test("M17 push service: notifyPush stays disabled and does not claim delivery", async () => {
  await run(db, `INSERT OR IGNORE INTO users(id,name,email,password,password_hash,role,status,email_verified)
    VALUES(2,'Push Two','push2@example.test','x','x','customer','active',1)`);
  const result = await push.notifyPush(db, { userId: 2, eventType: "order_placed", title: "Order placed", body: "Order #1" });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "not_configured");
});

test("M17 push routes: real session authentication and ownership", async (t) => {
  const now = new Date();
  const expires = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  await run(db, `INSERT INTO sessions(id,user_id,refresh_token_hash,csrf_token,created_at,last_used_at,expires_at)
    VALUES('m17-real-session',1,'m17-real-refresh','m17-real-csrf',?,?,?)`,
  [now.toISOString(), now.toISOString(), expires]);
  const token = jwt.sign({ sub: "1", sid: "m17-real-session" }, process.env.JWT_SECRET, {
    algorithm: "HS256", issuer: "farmer-store", audience: "farmer-store-api", expiresIn: "10m",
  });
  const app = express();
  app.use(express.json());
  app.use("/api/notifications/push", createPushRouter({ db, auth: createAuthMiddleware(db, process.env.JWT_SECRET) }));
  const realServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => realServer.once("listening", resolve));
  t.after(() => new Promise((resolve) => realServer.close(resolve)));
  const url = `http://127.0.0.1:${realServer.address().port}/api/notifications/push/subscribe`;

  const unauthenticated = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(VALID_SUBSCRIPTION) });
  assert.equal(unauthenticated.status, 401, "real auth middleware rejects a missing token");

  const accepted = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(VALID_SUBSCRIPTION),
  });
  assert.equal(accepted.status, 200);
  const rows = await all(db, "SELECT user_id FROM push_subscriptions WHERE endpoint_hash IS NOT NULL");
  assert.ok(rows.every((row) => row.user_id === 1), "subscription belongs to the authenticated user");
});

test("M17 push routes: repeated writes are rate limited", async () => {
  let limited = false;
  for (let attempt = 0; attempt < config.productWriteRateLimitMax + 10; attempt += 1) {
    const response = await request("POST", "/subscribe", {
      endpoint: `https://push.example.test/send/rate-limit-${attempt}`,
      keys: VALID_SUBSCRIPTION.keys,
    });
    if (response.status === 429) { limited = true; break; }
    assert.equal(response.status, 200, JSON.stringify(response.data));
  }
  assert.equal(limited, true, "push subscription writes are rate limited");
});
