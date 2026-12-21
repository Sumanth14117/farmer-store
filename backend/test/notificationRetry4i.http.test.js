"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const hasPg = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4i-http-"));
const TEST_VAPID = require("web-push").generateVAPIDKeys();
process.env.NODE_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "4i-http-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "api.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.DATABASE_CLIENT = "sqlite";
process.env.PUSH_NOTIFICATION_WORKER_ENABLED = "true";
process.env.PUSH_VAPID_PUBLIC_KEY = TEST_VAPID.publicKey;
process.env.PUSH_VAPID_PRIVATE_KEY = TEST_VAPID.privateKey;
process.env.PUSH_VAPID_SUBJECT = "mailto:operations@example.test";

const db = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { createApp } = require("../index");
const { run, get, all } = require("../sqlite");
const pushService = require("../pushService");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RUN = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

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
function configurePush(available = true, reason = null) {
  pushService.setTransportState({ configured: true });
  pushService.setWorkerState(available ? { available: true } : { available: false, reason });
}
function clearPush() {
  pushService.setWorkerState({ available: null });
  pushService.setTransportState({ configured: null });
}
async function seedPgUser(handle, id, email, role) {
  await handle.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,$6,'active',true) ON CONFLICT (id) DO NOTHING",
    [id, `Retry 4I ${id}`, email, "x", "x", role]);
}
async function seedSubscription(handle, userId, suffix) {
  const endpoint = `https://fcm.googleapis.com/fcm/send/${suffix}-${userId}`;
  if (handle.client === "postgres") {
    const row = await handle.queryOne(`INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,created_at,last_seen_at)
      VALUES($1,$2,$3,$4,$5,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) RETURNING id`,
    [userId, endpoint, `hash-${suffix}-${userId}`, "B".repeat(87), "A".repeat(22)]);
    return row.id;
  }
  const result = await run(db, `INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,created_at,last_seen_at)
    VALUES(?,?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [userId, endpoint, `hash-${suffix}-${userId}`, "B".repeat(87), "A".repeat(22)]);
  return result.lastID;
}
async function seedJob(handle, customerId, {
  key, subscriptionId = null, status = "failed", attempts = 4, maxAttempts = 4, expired = false,
  lastError = "provider unavailable", errorClass = "provider_error", worker = "worker-a", lease = "2099-01-01T00:00:00.000Z", eventType = "delivered",
}) {
  if (handle.client === "postgres") {
    const expiresAt = expired ? new Date(Date.now() - 3600000) : new Date(Date.now() + 86400000);
    const row = await handle.queryOne(`INSERT INTO notification_delivery_jobs
      (user_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,
       next_attempt_at,expires_at,last_error,error_class,processing_worker,processing_lease_until,created_at,updated_at)
      VALUES($1,$2,$3,$4,'customer','Order update','A push could not be sent.',$5,$6,$7,
        '2000-01-01T00:00:00Z',$8,$9,$10,$11,$12,'2000-01-01T00:00:00Z','2000-01-01T00:00:00Z') RETURNING id`,
    [customerId, subscriptionId, key, eventType, status, attempts, maxAttempts, expiresAt, lastError, errorClass, worker, lease]);
    return row.id;
  }
  const expiresAt = expired ? "2000-01-01 00:00:00" : "2099-01-01 00:00:00";
  const result = await run(db, `INSERT INTO notification_delivery_jobs
    (user_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,
     next_attempt_at,expires_at,last_error,error_class,processing_worker,processing_lease_until,created_at,updated_at)
    VALUES(?,?,?,?,'customer','Order update','A push could not be sent.',?,?,?,
      '2000-01-01 00:00:00',?,?,?,?,?,'2000-01-01 00:00:00','2000-01-01 00:00:00')`,
  [customerId, subscriptionId, key, eventType, status, attempts, maxAttempts, expiresAt, lastError, errorClass, worker, lease]);
  return result.lastID;
}
async function readJob(handle, id) {
  const sql = `SELECT status,attempts,max_attempts,next_attempt_at,last_error,error_class,processing_worker,processing_lease_until,
    expires_at,created_at,updated_at FROM notification_delivery_jobs WHERE id=${handle.client === "postgres" ? "$1" : "?"}`;
  if (handle.client === "postgres") return handle.queryOne(sql, [id]);
  return get(db, sql, [id]);
}
function timeValue(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text)) return Date.parse(`${text.replace(" ", "T")}Z`);
  return Date.parse(text);
}
function auditRows(handle, entityId, action) {
  if (handle.client === "postgres") {
    return handle.query("SELECT * FROM admin_activity_events WHERE action=$1 AND entity_id=$2 ORDER BY id", [action, String(entityId)])
      .then((result) => (result.rows || []).map((row) => ({ ...row, metadata: row.metadata_json })));
  }
  return all(db, "SELECT * FROM admin_activity_events WHERE action=? AND entity_id=? ORDER BY id", [action, String(entityId)])
    .then((rows) => rows.map((row) => ({ ...row, metadata: JSON.parse(row.metadata_json) })));
}
function failingAuditHandle(base) {
  return Object.freeze({
    ...base,
    transaction(callback) {
      return base.transaction(async (tx) => callback({
        client: tx.client,
        query: (text, params) => tx.query(text, params),
        queryOne: (text, params) => tx.queryOne(text, params),
        run: async (text, params) => {
          if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
            throw new Error("connect failed postgresql://secret-user:secret-pass@db.internal/app");
          }
          return tx.run(text, params);
        },
      }));
    },
  });
}

async function runConfig(configName, sharedDb, t) {
  await db.ready;
  configurePush();
  t.after(clearPush);
  const { server, base } = await makeServer(sharedDb);
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); });

  const adminEmail = `${configName}-admin-4i@example.test`;
  const customerEmail = `${configName}-customer-4i@example.test`;
  const password = "test-password-123";
  const adminSignup = await signup(base, "Retry Admin", adminEmail, password);
  const customerSignup = await signup(base, "Retry Customer", customerEmail, password);
  const adminId = adminSignup.user.id;
  const customerId = customerSignup.user.id;
  await run(db, "UPDATE users SET email_verified=1,role='admin',is_admin=1 WHERE id=?", [adminId]);
  await run(db, "UPDATE users SET email_verified=1 WHERE id=?", [customerId]);
  const adminToken = await login(base, adminEmail, password);
  const customerToken = await login(base, customerEmail, password);
  if (sharedDb.client === "postgres") {
    await seedPgUser(sharedDb, adminId, adminEmail, "admin");
    await seedPgUser(sharedDb, customerId, customerEmail, "customer");
  }
  const keyPrefix = `${configName}:4i:${RUN}`;
  const subscriptionId = await seedSubscription(sharedDb, customerId, `retry-${configName}-${RUN}`);
  const retryPath = (id) => `/admin/order-oversight/notifications/${id}/retry`;

  // 4G expired-job rejection behavior remains intact in both configurations.
  const expiredJobId = await seedJob(sharedDb, customerId, { key: `${keyPrefix}:expired`, subscriptionId, expired: true });
  const unauth = await request(base, retryPath(expiredJobId), { method: "POST", body: {} });
  assert.equal(unauth.response.status, 401);
  const forbidden = await request(base, retryPath(expiredJobId), { method: "POST", token: customerToken, body: {} });
  assert.equal(forbidden.response.status, 403);
  const invalidId = await request(base, "/admin/order-oversight/notifications/abc/retry", { method: "POST", token: adminToken, body: {} });
  assert.equal(invalidId.response.status, 400);
  assert.deepEqual(invalidId.data, { error: "Invalid notification job ID" });
  const invalidBody = await request(base, retryPath(expiredJobId), { method: "POST", token: adminToken, body: { notAllowed: true } });
  assert.equal(invalidBody.response.status, 400);
  assert.deepEqual(invalidBody.data, { error: "A retry takes no request body" });

  const rejected = await request(base, retryPath(expiredJobId), { method: "POST", token: adminToken, body: {} });
  assert.equal(rejected.response.status, 409);
  assert.deepEqual(rejected.data, {
    error: "The notification has expired and cannot be retried. A new event or in-app notification is needed.",
    code: "NOTIFICATION_EXPIRED",
  });
  assert.ok(rejected.requestId);
  const rejectionEvents = await auditRows(sharedDb, expiredJobId, "notification.job_retry_rejected");
  assert.equal(rejectionEvents.length, 1);
  assert.match(rejectionEvents[0].event_id, UUID_RE);
  assert.equal(rejectionEvents[0].actor_user_id, adminId);
  assert.equal(rejectionEvents[0].actor_role, "admin");
  assert.equal(rejectionEvents[0].entity_type, "notification_job");
  assert.equal(rejectionEvents[0].entity_id, String(expiredJobId));
  assert.equal(rejectionEvents[0].request_id, rejected.requestId);
  assert.deepEqual(rejectionEvents[0].metadata, { event_type: "delivered", previous_status: "failed", previous_attempts: 4, reason: "expired" });
  const expiredRow = await readJob(sharedDb, expiredJobId);
  assert.deepEqual([expiredRow.status, expiredRow.attempts, expiredRow.last_error], ["failed", 4, "provider unavailable"]);
  assert.equal((await auditRows(sharedDb, expiredJobId, "notification.job_retried")).length, 0);

  const missing = await request(base, retryPath(987654321), { method: "POST", token: adminToken, body: {} });
  assert.equal(missing.response.status, 404);
  assert.deepEqual(missing.data, { error: "Notification job not found" });

  const pendingJobId = await seedJob(sharedDb, customerId, { key: `${keyPrefix}:pending`, subscriptionId, status: "pending" });
  const pending = await request(base, retryPath(pendingJobId), { method: "POST", token: adminToken, body: {} });
  assert.equal(pending.response.status, 409);
  assert.deepEqual(pending.data, { error: "Only a failed or expired notification can be retried" });
  assert.equal((await readJob(sharedDb, pendingJobId)).status, "pending");
  assert.equal((await auditRows(sharedDb, pendingJobId, "notification.job_retried")).length, 0);

  const revokedJobId = await seedJob(sharedDb, customerId, { key: `${keyPrefix}:revoked`, subscriptionId: null });
  const revoked = await request(base, retryPath(revokedJobId), { method: "POST", token: adminToken, body: {} });
  assert.equal(revoked.response.status, 409);
  assert.deepEqual(revoked.data, { error: "The device subscription is no longer registered" });
  assert.equal((await readJob(sharedDb, revokedJobId)).status, "failed");
  assert.equal((await auditRows(sharedDb, revokedJobId, "notification.job_retried")).length, 0);

  const unavailableJobId = await seedJob(sharedDb, customerId, { key: `${keyPrefix}:unavailable`, subscriptionId });
  configurePush(false, "worker_disabled");
  const unavailable = await request(base, retryPath(unavailableJobId), { method: "POST", token: adminToken, body: {} });
  assert.equal(unavailable.response.status, 409);
  assert.deepEqual(unavailable.data, { error: "Push delivery is unavailable on this server", code: "PUSH_DELIVERY_UNAVAILABLE", reason: "worker_disabled" });
  const unavailableRow = await readJob(sharedDb, unavailableJobId);
  assert.deepEqual([unavailableRow.status, unavailableRow.attempts, unavailableRow.last_error], ["failed", 4, "provider unavailable"]);
  assert.equal((await auditRows(sharedDb, unavailableJobId, "notification.job_retried")).length, 0);
  configurePush(true);

  // Successful retry: job update and audit event commit together in the configured database.
  const jobId = await seedJob(sharedDb, customerId, { key: `${keyPrefix}:success`, subscriptionId });
  const before = await readJob(sharedDb, jobId);
  const retried = await request(base, retryPath(jobId), { method: "POST", token: adminToken, body: {} });
  assert.equal(retried.response.status, 200, JSON.stringify(retried.data));
  assert.ok(retried.requestId);
  assert.deepEqual(retried.data, { job: { id: jobId, status: "pending", attempts: 0, maxAttempts: 4 } });
  const after = await readJob(sharedDb, jobId);
  assert.deepEqual([after.status, after.attempts, after.max_attempts], ["pending", 0, 4]);
  assert.equal(after.last_error, null);
  assert.equal(after.error_class, null);
  assert.equal(after.processing_worker, null);
  assert.equal(after.processing_lease_until, null);
  assert.equal(timeValue(after.expires_at), timeValue(before.expires_at));
  assert.equal(timeValue(after.created_at), timeValue(before.created_at));
  assert.ok(timeValue(after.next_attempt_at) > timeValue("2001-01-01T00:00:00Z"));
  assert.ok(timeValue(after.updated_at) > timeValue("2001-01-01T00:00:00Z"));
  const events = await auditRows(sharedDb, jobId, "notification.job_retried");
  assert.equal(events.length, 1);
  const event = events[0];
  assert.match(event.event_id, UUID_RE);
  assert.equal(event.actor_user_id, adminId);
  assert.equal(event.actor_role, "admin");
  assert.equal(event.action, "notification.job_retried");
  assert.equal(event.entity_type, "notification_job");
  assert.equal(event.entity_id, String(jobId));
  assert.equal(event.request_id, retried.requestId);
  assert.deepEqual(event.metadata, { event_type: "delivered", previous_status: "failed", previous_attempts: 4 });
  assert.ok(event.created_at);
  assert.equal((await auditRows(sharedDb, jobId, "notification.job_retry_rejected")).length, 0);

  const again = await request(base, retryPath(jobId), { method: "POST", token: adminToken, body: {} });
  assert.equal(again.response.status, 409);
  assert.deepEqual(again.data, { error: "Only a failed or expired notification can be retried" });
  assert.equal((await auditRows(sharedDb, jobId, "notification.job_retried")).length, 1);

  // Injected transaction failure after the job UPDATE rolls back and leaks nothing.
  const failSuffix = `${keyPrefix}:failure`;
  const failJobId = await seedJob(sharedDb, customerId, { key: failSuffix, subscriptionId });
  const failing = failingAuditHandle(sharedDb);
  const { server: failServer, base: failBase } = await makeServer(failing);
  t.after(async () => { await new Promise((resolve) => failServer.close(resolve)); });
  const failed = await request(failBase, retryPath(failJobId), { method: "POST", token: adminToken, body: {} });
  assert.equal(failed.response.status, 500);
  assert.deepEqual(failed.data, { error: "Unable to retry notification delivery" });
  const leaked = JSON.stringify(failed.data);
  for (const forbiddenText of ["postgresql", "secret", "db.internal", "stack", "Error:"]) {
    assert.equal(leaked.includes(forbiddenText), false, `response must not include ${forbiddenText}`);
  }
  const restored = await readJob(sharedDb, failJobId);
  assert.deepEqual([restored.status, restored.attempts, restored.max_attempts, restored.last_error, restored.error_class, restored.processing_worker, restored.processing_lease_until],
    ["failed", 4, 4, "provider unavailable", "provider_error", "worker-a", "2099-01-01T00:00:00.000Z"]);
  assert.equal((await auditRows(sharedDb, failJobId, "notification.job_retried")).length, 0);
  assert.equal((await auditRows(sharedDb, failJobId, "notification.job_retry_rejected")).length, 0);

  const recovered = await request(base, retryPath(failJobId), { method: "POST", token: adminToken, body: {} });
  assert.equal(recovered.response.status, 200, JSON.stringify(recovered.data));
  assert.deepEqual(recovered.data, { job: { id: failJobId, status: "pending", attempts: 0, maxAttempts: 4 } });
  const recoveredRow = await readJob(sharedDb, failJobId);
  assert.deepEqual([recoveredRow.status, recoveredRow.attempts, recoveredRow.last_error], ["pending", 0, null]);
  assert.equal((await auditRows(sharedDb, failJobId, "notification.job_retried")).length, 1);

  if (sharedDb.client === "postgres") {
    const sqliteJobs = await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE event_key LIKE ?", [`${configName}:4i:%`]);
    assert.equal(sqliteJobs.n, 0, "Config B jobs are stored in PostgreSQL, not SQLite");
    const sqliteAudit = await get(db, "SELECT COUNT(*) AS n FROM admin_activity_events WHERE request_id=?", [retried.requestId]);
    assert.equal(sqliteAudit.n, 0, "Config B audit events are stored in PostgreSQL, not SQLite");
    const pgAudit = await sharedDb.queryOne("SELECT COUNT(*)::int AS n FROM admin_activity_events WHERE request_id=$1", [retried.requestId]);
    assert.equal(pgAudit.n, 1);
  }
}

test("4I notification retry HTTP: Config A (sqlite auth + sqlite data)", async (t) => {
  const sharedDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: db });
  await runConfig("cfga", sharedDb, t);
  await sharedDb.close();
});

test("4I notification retry HTTP: Config B (sqlite auth + pg data)", { skip: !hasPg }, async (t) => {
  const pgDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "postgres", DATABASE_URL: process.env.POSTGRES_TEST_DATABASE_URL, DATABASE_SSL: "disable" } });
  assert.equal(pgDb.client, "postgres");
  await runConfig("cfgb", pgDb, t);
  await pgDb.close();
});
