"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const hasPg = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4f-http-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4f-http-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { createApp } = require("../index");
const { run } = require("../sqlite");

const PUBLIC_ERROR = "The push subscription is not valid for this server";
const hash = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const ep = (suffix) => `https://fcm.googleapis.com/fcm/send/${suffix}`;

async function makeServer(sharedDb) {
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], sharedDatabase: sharedDb });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return { server, base };
}
async function request(base, pathname, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: await response.json() };
}
async function signup(base, name, email, password) {
  const result = await request(base, "/auth/signup", { method: "POST", body: { name, email, password } });
  assert.equal(result.response.status, 201);
  return result.data;
}
async function login(base, email, password) {
  const result = await request(base, "/auth/login", { method: "POST", body: { email, password } });
  assert.equal(result.response.status, 200);
  return result.data;
}

async function seedSub(handle, uid, email, endpoint, configName) {
  const h = hash(endpoint);
  if (handle.client === "postgres") {
    await handle.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
      [uid, `Push ${uid}`, email, "x", "x", "customer", "active", true]);
    await handle.run("INSERT INTO push_subscriptions (user_id, endpoint, endpoint_hash, p256dh, auth) VALUES ($1,$2,$3,$4,$5)",
      [uid, endpoint, h, "pkey", "auth"]);
  } else {
    await run(db, "INSERT INTO push_subscriptions (user_id, endpoint, endpoint_hash, p256dh, auth) VALUES (?,?,?,?,?)",
      [uid, endpoint, h, "pkey", "auth"]);
  }
}

async function clearSubs(handle, uid) {
  if (handle.client === "postgres") await handle.run("DELETE FROM push_subscriptions WHERE user_id=$1", [uid]);
  else await run(db, "DELETE FROM push_subscriptions WHERE user_id=?", [uid]);
}

async function runConfig(configName, sharedDb, t) {
  await db.ready;
  const { server, base } = await makeServer(sharedDb);
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); });

  const ownerEmail = `${configName}-owner-4f@example.test`;
  const otherEmail = `${configName}-other-4f@example.test`;
  const password = "test-password-123";
  const owner = await signup(base, "Push Owner", ownerEmail, password);
  const other = await signup(base, "Push Other", otherEmail, password);
  await run(db, "UPDATE users SET email_verified=1 WHERE id IN (?,?)", [owner.user.id, other.user.id]);
  const ownerToken = (await login(base, ownerEmail, password)).token || (await login(base, ownerEmail, password)).accessToken;
  const otherToken = (await login(base, otherEmail, password)).token || (await login(base, otherEmail, password)).accessToken;
  const uid = owner.user.id;
  const otherUid = other.user.id;

  await clearSubs(sharedDb, uid);
  await clearSubs(sharedDb, otherUid);
  const A = ep(`${configName}-a-000000001`);
  const B = ep(`${configName}-b-000000001`);
  const C = ep(`${configName}-c-000000001`);
  await seedSub(sharedDb, uid, ownerEmail, A, configName);
  await seedSub(sharedDb, uid, ownerEmail, B, configName);
  await seedSub(sharedDb, otherUid, otherEmail, C, configName);

  // Authentication is required.
  const unauth = await request(base, "/notifications/push/subscribe", { method: "DELETE", body: { endpoint: A } });
  assert.equal(unauth.response.status, 401);

  // Missing or invalid endpoint returns the existing 400 contract.
  const missing = await request(base, "/notifications/push/subscribe", { method: "DELETE", token: ownerToken, body: {} });
  assert.equal(missing.response.status, 400);
  assert.deepEqual(missing.data, { error: PUBLIC_ERROR, code: "PUSH_ENDPOINT_INVALID" });
  const invalid = await request(base, "/notifications/push/subscribe", { method: "DELETE", token: ownerToken, body: { endpoint: "http://insecure.test/x" } });
  assert.equal(invalid.response.status, 400);
  assert.deepEqual(invalid.data, { error: PUBLIC_ERROR, code: "PUSH_ENDPOINT_INVALID" });

  // Another user cannot remove the owner's subscription.
  const cross = await request(base, "/notifications/push/subscribe", { method: "DELETE", token: otherToken, body: { endpoint: A } });
  assert.equal(cross.response.status, 200);
  assert.deepEqual(cross.data, { ok: true, removed: 0 });
  assert.equal((await request(base, "/notifications/push/subscriptions", { token: ownerToken })).data.subscriptions.length, 2);

  // Owner removes A using a differently cased URL with explicit default port.
  const variedA = `HTTPS://FCM.GoogleAPIs.com:443/fcm/send/${configName}-a-000000001`;
  const removed = await request(base, "/notifications/push/subscribe", { method: "DELETE", token: ownerToken, body: { endpoint: variedA } });
  assert.equal(removed.response.status, 200);
  assert.deepEqual(removed.data, { ok: true, removed: 1 });
  const listedAfter = await request(base, "/notifications/push/subscriptions", { token: ownerToken });
  assert.equal(listedAfter.response.status, 200);
  assert.equal(listedAfter.data.subscriptions.length, 1);

  // Repeated removal is a 200 no-op.
  const repeated = await request(base, "/notifications/push/subscribe", { method: "DELETE", token: ownerToken, body: { endpoint: A } });
  assert.equal(repeated.response.status, 200);
  assert.deepEqual(repeated.data, { ok: true, removed: 0 });

  // Remaining subscription B is still removable; other user's C is untouched.
  const removedB = await request(base, "/notifications/push/subscribe", { method: "DELETE", token: ownerToken, body: { endpoint: B } });
  assert.deepEqual(removedB.data, { ok: true, removed: 1 });
  assert.equal((await request(base, "/notifications/push/subscriptions", { token: ownerToken })).data.subscriptions.length, 0);
  const otherList = await request(base, "/notifications/push/subscriptions", { token: otherToken });
  assert.equal(otherList.response.status, 200);
  assert.equal(otherList.data.subscriptions.length, 1);
  const removedC = await request(base, "/notifications/push/subscribe", { method: "DELETE", token: otherToken, body: { endpoint: C } });
  assert.deepEqual(removedC.data, { ok: true, removed: 1 });
  assert.equal((await request(base, "/notifications/push/subscriptions", { token: otherToken })).data.subscriptions.length, 0);
}

test("4F push removal HTTP: Config A (sqlite auth + sqlite data)", async (t) => {
  const sharedDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  await runConfig("cfga", sharedDb, t);
  await sharedDb.close();
});

test("4F push removal HTTP: Config B (sqlite auth + pg data)", { skip: !hasPg }, async (t) => {
  const pgDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: process.env.POSTGRES_TEST_DATABASE_URL, DATABASE_SSL: "disable" } });
  assert.equal(pgDb.client, "postgres");
  await runConfig("cfgb", pgDb, t);
  await pgDb.close();
});
