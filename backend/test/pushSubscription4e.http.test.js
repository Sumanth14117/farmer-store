"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const hasPg = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4e-http-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "4e-http-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");

async function makeServer(sharedDb) {
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], sharedDatabase: sharedDb });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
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

async function runConfig(configName, sharedDb, t) {
  await db.ready;
  const { server, base } = await makeServer(sharedDb);
  t.after(async () => { await new Promise(resolve => server.close(resolve)); });

  const user = await signup(base, "Push User", `${configName}-push@example.test`, "test-password-123");
  await run(db, "UPDATE users SET email_verified=1 WHERE id=?", [user.user.id]);
  const loginData = await login(base, `${configName}-push@example.test`, "test-password-123");
  const token = loginData.token || loginData.accessToken;
  const uid = user.user.id;

  // seed a push subscription in the shared db
  const handle = sharedDb;
  if (handle.client === "postgres") {
    await handle.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
      [uid, "Push User", `${configName}-push@example.test`, "x", "x", "customer", "active", true]);
    await handle.run("DELETE FROM push_subscriptions WHERE user_id=$1", [uid]);
    await handle.run("INSERT INTO push_subscriptions (user_id, endpoint, endpoint_hash, p256dh, auth) VALUES ($1,$2,$3,$4,$5)",
      [uid, "https://push.example.test/seed", "seedhash", "pkey", "auth"]);
  } else {
    await run(db, "DELETE FROM push_subscriptions WHERE user_id=?", [uid]);
    await run(db, "INSERT INTO push_subscriptions (user_id, endpoint, endpoint_hash, p256dh, auth) VALUES (?,?,?,?,?)",
      [uid, "https://push.example.test/seed", "seedhash", "pkey", "auth"]);
  }

  // unauthenticated -> 401
  const unauth = await request(base, "/notifications/push/subscriptions");
  assert.equal(unauth.response.status, 401);

  // authenticated -> 200 with seeded subscription
  const res = await request(base, "/notifications/push/subscriptions", { token });
  assert.equal(res.response.status, 200);
  assert.ok(Array.isArray(res.data.subscriptions));
  assert.equal(res.data.subscriptions.length, 1);
  assert.equal(res.data.subscriptions[0].createdAt === undefined ? false : true, true);
}

test("push subscription HTTP: Config A (sqlite auth + sqlite data)", async (t) => {
  const sharedDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  await runConfig("cfga", sharedDb, t);
  await sharedDb.close();
});

test("push subscription HTTP: Config B (sqlite auth + pg data)", { skip: !hasPg }, async (t) => {
  const pgDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: process.env.POSTGRES_TEST_DATABASE_URL, DATABASE_SSL: "disable" } });
  assert.equal(pgDb.client, "postgres");
  await runConfig("cfgb", pgDb, t);
  await pgDb.close();
});
