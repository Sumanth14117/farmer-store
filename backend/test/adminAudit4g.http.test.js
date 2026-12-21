"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const hasPg = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4g-http-"));
process.env.NODE_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "4g-http-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";

const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { createApp } = require("../index");
const { run, get } = require("../sqlite");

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
  return { response, data: await response.json(), requestId: response.headers.get("x-request-id") };
}
async function signup(base, name, email, password) {
  const result = await request(base, "/auth/signup", { method: "POST", body: { name, email, password } });
  assert.equal(result.response.status, 201);
  return result.data;
}
async function login(base, email, password) {
  const result = await request(base, "/auth/login", { method: "POST", body: { email, password } });
  assert.equal(result.response.status, 200);
  const data = result.data;
  return data.token || data.accessToken;
}

async function seedExpiredJob(handle, customerId, key) {
  if (handle.client === "postgres") {
    const row = await handle.queryOne(`INSERT INTO notification_delivery_jobs
      (user_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
      VALUES($1,NULL,$2,'delivered','customer','Order update','A push could not be sent.','failed',4,4,
        CURRENT_TIMESTAMP,now() - interval '1 hour',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) RETURNING id`, [customerId, key]);
    return row.id;
  }
  const result = await run(db, `INSERT INTO notification_delivery_jobs
    (user_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,next_attempt_at,expires_at,created_at,updated_at)
    VALUES(?,NULL,?,'delivered','customer','Order update','A push could not be sent.','failed',4,4,
      CURRENT_TIMESTAMP,datetime('now','-1 hour'),CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [customerId, key]);
  return result.lastID;
}
async function readJob(handle, id) {
  if (handle.client === "postgres") return handle.queryOne("SELECT status,attempts FROM notification_delivery_jobs WHERE id=$1", [id]);
  return get(db, "SELECT status,attempts FROM notification_delivery_jobs WHERE id=?", [id]);
}
async function seedPgUser(handle, id, email) {
  await handle.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
    [id, `Audit 4G ${id}`, email, "x", "x", "admin", "active", true]);
}
async function readAuditByRequestId(handle, requestId) {
  if (handle.client === "postgres") {
    const row = await handle.queryOne("SELECT * FROM admin_activity_events WHERE request_id=$1", [requestId]);
    return row ? { ...row, metadata: row.metadata_json } : null;
  }
  const row = await get(db, "SELECT * FROM admin_activity_events WHERE request_id=?", [requestId]);
  return row ? { ...row, metadata: JSON.parse(row.metadata_json) } : null;
}

async function runConfig(configName, sharedDb, t) {
  await db.ready;
  const { server, base } = await makeServer(sharedDb);
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); });

  const adminEmail = `${configName}-admin-4g@example.test`;
  const customerEmail = `${configName}-customer-4g@example.test`;
  const password = "test-password-123";
  const adminSignup = await signup(base, "Audit Admin", adminEmail, password);
  const customerSignup = await signup(base, "Audit Customer", customerEmail, password);
  const adminId = adminSignup.user.id;
  const customerId = customerSignup.user.id;
  await run(db, "UPDATE users SET email_verified=1,role='admin',is_admin=1 WHERE id=?", [adminId]);
  await run(db, "UPDATE users SET email_verified=1 WHERE id=?", [customerId]);
  const adminToken = await login(base, adminEmail, password);
  const customerToken = await login(base, customerEmail, password);
  if (sharedDb.client === "postgres") {
    await seedPgUser(sharedDb, adminId, adminEmail);
    await seedPgUser(sharedDb, customerId, customerEmail);
  }

  const jobId = await seedExpiredJob(sharedDb, customerId, `${configName}:audit4g:expired`);
  const retryPath = `/admin/order-oversight/notifications/${jobId}/retry`;

  // Authentication and authorization use the real middleware.
  const unauth = await request(base, retryPath, { method: "POST", body: {} });
  assert.equal(unauth.response.status, 401);
  const forbidden = await request(base, retryPath, { method: "POST", token: customerToken, body: {} });
  assert.equal(forbidden.response.status, 403);

  // Invalid payload is rejected before any audit event.
  const invalidBody = await request(base, retryPath, { method: "POST", token: adminToken, body: { notAllowed: true } });
  assert.equal(invalidBody.response.status, 400);
  assert.deepEqual(invalidBody.data, { error: "A retry takes no request body" });

  // Expired job: existing 409 contract and the rejection is audited.
  const rejected = await request(base, retryPath, { method: "POST", token: adminToken, body: {} });
  assert.equal(rejected.response.status, 409);
  assert.equal(rejected.data.code, "NOTIFICATION_EXPIRED");
  assert.match(rejected.data.error, /expired and cannot be retried/);
  assert.ok(rejected.requestId, "response carries the server request id");

  const event = await readAuditByRequestId(sharedDb, rejected.requestId);
  assert.ok(event, "audit event is stored in the configured application database");
  assert.equal(event.actor_user_id, adminId);
  assert.equal(event.actor_role, "admin");
  assert.equal(event.action, "notification.job_retry_rejected");
  assert.equal(event.entity_type, "notification_job");
  assert.equal(event.entity_id, String(jobId));
  assert.equal(event.request_id, rejected.requestId);
  assert.deepEqual({ ...event.metadata }, { event_type: "delivered", previous_status: "failed", previous_attempts: 4, reason: "expired" });
  const expiredRow = await readJob(sharedDb, jobId);
  assert.equal(expiredRow.status, "failed");
  assert.equal(expiredRow.attempts, 4);

  // Missing job returns 404 with no audit event.
  const missing = await request(base, "/admin/order-oversight/notifications/987654321/retry", { method: "POST", token: adminToken, body: {} });
  assert.equal(missing.response.status, 404);
  assert.deepEqual(missing.data, { error: "Notification job not found" });
}

test("4G admin audit HTTP: Config A (sqlite auth + sqlite data)", async (t) => {
  const sharedDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  await runConfig("cfga", sharedDb, t);
  await sharedDb.close();
});

test("4G admin audit HTTP: Config B (sqlite auth + pg data)", { skip: !hasPg }, async (t) => {
  const pgDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: process.env.POSTGRES_TEST_DATABASE_URL, DATABASE_SSL: "disable" } });
  assert.equal(pgDb.client, "postgres");
  await runConfig("cfgb", pgDb, t);
  await pgDb.close();
});

test("4G admin audit HTTP: audit insert failure returns the existing generic 500 without leaking details", async (t) => {
  await db.ready;
  const sqliteHandle = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  const failingHandle = Object.freeze({
    ...sqliteHandle,
    transaction(callback) {
      return sqliteHandle.transaction(async (tx) => callback({
        client: tx.client,
        query: (t, p) => tx.query(t, p),
        queryOne: (t, p) => tx.queryOne(t, p),
        run: async (t, p) => {
          if (/INSERT\s+INTO\s+admin_activity_events/i.test(t)) {
            throw new Error("connect failed postgresql://secret-user:secret-pass@db.internal/app");
          }
          return tx.run(t, p);
        },
      }));
    },
  });
  const { server, base } = await makeServer(failingHandle);
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); });

  const adminEmail = "failure-admin-4g@example.test";
  const customerEmail = "failure-customer-4g@example.test";
  const password = "test-password-123";
  const admin = await signup(base, "Failure Admin", adminEmail, password);
  const customer = await signup(base, "Failure Customer", customerEmail, password);
  await run(db, "UPDATE users SET email_verified=1,role='admin',is_admin=1 WHERE id=?", [admin.user.id]);
  await run(db, "UPDATE users SET email_verified=1 WHERE id=?", [customer.user.id]);
  const token = await login(base, adminEmail, password);
  const jobId = await seedExpiredJob(sqliteHandle, customer.user.id, "cfgfail:audit4g:expired");

  const result = await request(base, `/admin/order-oversight/notifications/${jobId}/retry`, { method: "POST", token, body: {} });
  assert.equal(result.response.status, 500);
  assert.deepEqual(result.data, { error: "Unable to retry notification delivery" });
  const text = JSON.stringify(result.data);
  assert.equal(text.includes("postgresql"), false);
  assert.equal(text.includes("secret"), false);
  assert.equal(text.includes("db.internal"), false);
});
