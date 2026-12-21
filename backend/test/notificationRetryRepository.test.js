"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createDatabase } = require("../db");
const { createSharedDatabase } = require("../sharedDatabase");
const { all, get, run } = require("../sqlite");
const { retryNotificationJob } = require("../repositories/notificationRetryRepository");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-4i-repo-"));
  const raw = createDatabase(path.join(dir, "repo.sqlite"));
  await raw.ready;
  const sharedDb = createSharedDatabase({ env: { ...process.env, DATABASE_CLIENT: "sqlite" }, sqliteDb: raw });
  t.after(async () => { await sharedDb.close(); await raw.closeAsync(); fs.rmSync(dir, { recursive: true, force: true }); });
  const admin = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('Retry Admin','retry-admin-4i@example.test','x','x','admin','active',1)");
  const customer = await run(raw, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('Retry Customer','retry-customer-4i@example.test','x','x','customer','active',1)");
  const subscription = await run(raw, `INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,created_at,last_seen_at)
    VALUES(?,?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  [customer.lastID, "https://fcm.googleapis.com/fcm/send/4i-repo", "hash-4i-repo", "B".repeat(87), "A".repeat(22)]);
  return { raw, sharedDb, adminId: admin.lastID, customerId: customer.lastID, subscriptionId: subscription.lastID };
}

let keySeq = 0;
async function addJob(raw, { customerId, subscriptionId, status = "failed", attempts = 4, maxAttempts = 4, expired = false, lastError = "provider unavailable", errorClass = "provider_error", worker = "worker-a", lease = "2099-01-01T00:00:00.000Z", eventType = "delivered" } = {}) {
  keySeq += 1;
  const expiresAt = expired ? "2000-01-01 00:00:00" : "2099-01-01 00:00:00";
  const result = await run(raw, `INSERT INTO notification_delivery_jobs
    (user_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,
     next_attempt_at,expires_at,last_error,error_class,processing_worker,processing_lease_until,created_at,updated_at)
    VALUES(?,?,?,?,'customer','Order update','A push could not be sent.',?,?,?,
      '2000-01-01 00:00:00',?,?,?,?,?,'2000-01-01 00:00:00','2000-01-01 00:00:00')`,
  [customerId, subscriptionId, `4i:repo:${keySeq}`, eventType, status, attempts, maxAttempts, expiresAt, lastError, errorClass, worker, lease]);
  return result.lastID;
}

function auditRows(raw, entityId, action) {
  return all(raw, "SELECT * FROM admin_activity_events WHERE action=? AND entity_id=? ORDER BY id", [action, String(entityId)])
    .then((rows) => rows.map((row) => ({ ...row, metadata: JSON.parse(row.metadata_json) })));
}

test("4I sqlite repo: successful retry resets job state and writes exactly one audit event", async (t) => {
  const { raw, sharedDb, adminId, customerId, subscriptionId } = await setup(t);
  const jobId = await addJob(raw, { customerId, subscriptionId });
  const result = await retryNotificationJob(sharedDb, {
    jobId, actorUserId: adminId, requestId: "req-4i-sqlite-0001", deliveryOperational: true,
  });
  assert.deepEqual(result, { outcome: "retried", id: jobId, maxAttempts: 4 });
  const row = await get(raw, "SELECT * FROM notification_delivery_jobs WHERE id=?", [jobId]);
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 0);
  assert.equal(row.max_attempts, 4);
  assert.equal(row.next_attempt_at === "2000-01-01 00:00:00", false);
  assert.equal(row.updated_at === "2000-01-01 00:00:00", false);
  assert.equal(row.last_error, null);
  assert.equal(row.error_class, null);
  assert.equal(row.processing_worker, null);
  assert.equal(row.processing_lease_until, null);
  assert.equal(row.expires_at, "2099-01-01 00:00:00");
  assert.equal(row.created_at, "2000-01-01 00:00:00");

  const events = await auditRows(raw, jobId, "notification.job_retried");
  assert.equal(events.length, 1);
  const event = events[0];
  assert.match(event.event_id, UUID_RE);
  assert.equal(event.actor_user_id, adminId);
  assert.equal(event.actor_role, "admin");
  assert.equal(event.action, "notification.job_retried");
  assert.equal(event.entity_type, "notification_job");
  assert.equal(event.entity_id, String(jobId));
  assert.equal(event.request_id, "req-4i-sqlite-0001");
  assert.deepEqual(event.metadata, { event_type: "delivered", previous_status: "failed", previous_attempts: 4 });
  assert.ok(event.created_at);
  assert.equal((await auditRows(raw, jobId, "notification.job_retry_rejected")).length, 0);

  const expiredStatusJob = await addJob(raw, { customerId, subscriptionId, status: "expired", attempts: 2, maxAttempts: 6 });
  const second = await retryNotificationJob(sharedDb, { jobId: expiredStatusJob, actorUserId: adminId, requestId: "req-4i-sqlite-0002", deliveryOperational: true });
  assert.deepEqual(second, { outcome: "retried", id: expiredStatusJob, maxAttempts: 6 });
  const secondEvents = await auditRows(raw, expiredStatusJob, "notification.job_retried");
  assert.equal(secondEvents.length, 1);
  assert.deepEqual(secondEvents[0].metadata, { event_type: "delivered", previous_status: "expired", previous_attempts: 2 });
});

test("4I sqlite repo: missing, non-retryable, expired, revoked and unavailable outcomes do not retry the job", async (t) => {
  const { raw, sharedDb, adminId, customerId, subscriptionId } = await setup(t);
  const base = { actorUserId: adminId, requestId: "req-4i-sqlite-outcomes", deliveryOperational: true };
  assert.deepEqual(await retryNotificationJob(sharedDb, { ...base, jobId: 999987 }), { outcome: "missing" });

  for (const status of ["pending", "processing", "delivered", "retrying"]) {
    const jobId = await addJob(raw, { customerId, subscriptionId, status });
    assert.deepEqual(await retryNotificationJob(sharedDb, { ...base, jobId }), { outcome: "not_retryable" }, status);
    const row = await get(raw, "SELECT status,attempts,last_error FROM notification_delivery_jobs WHERE id=?", [jobId]);
    assert.deepEqual([row.status, row.attempts, row.last_error], [status, 4, "provider unavailable"]);
    assert.equal((await auditRows(raw, jobId, "notification.job_retried")).length, 0);
  }

  const expiredStatusJob = await addJob(raw, { customerId, subscriptionId, status: "delivered", expired: true });
  assert.deepEqual(await retryNotificationJob(sharedDb, { ...base, jobId: expiredStatusJob }), { outcome: "not_retryable" });
  assert.equal((await auditRows(raw, expiredStatusJob, "notification.job_retry_rejected")).length, 0);

  const expiredJob = await addJob(raw, { customerId, subscriptionId, expired: true });
  assert.deepEqual(await retryNotificationJob(sharedDb, { ...base, jobId: expiredJob }), { outcome: "expired" });
  const expiredRow = await get(raw, "SELECT status,attempts,last_error,error_class,processing_worker,processing_lease_until FROM notification_delivery_jobs WHERE id=?", [expiredJob]);
  assert.deepEqual([expiredRow.status, expiredRow.attempts, expiredRow.last_error, expiredRow.error_class], ["failed", 4, "provider unavailable", "provider_error"]);
  assert.equal(expiredRow.processing_worker, "worker-a");
  assert.equal(expiredRow.processing_lease_until, "2099-01-01T00:00:00.000Z");
  const rejections = await auditRows(raw, expiredJob, "notification.job_retry_rejected");
  assert.equal(rejections.length, 1);
  assert.equal(rejections[0].actor_user_id, adminId);
  assert.equal(rejections[0].actor_role, "admin");
  assert.equal(rejections[0].entity_type, "notification_job");
  assert.equal(rejections[0].request_id, "req-4i-sqlite-outcomes");
  assert.deepEqual(rejections[0].metadata, { event_type: "delivered", previous_status: "failed", previous_attempts: 4, reason: "expired" });
  assert.equal((await auditRows(raw, expiredJob, "notification.job_retried")).length, 0);

  const revokedJob = await addJob(raw, { customerId, subscriptionId: null });
  assert.deepEqual(await retryNotificationJob(sharedDb, { ...base, jobId: revokedJob }), { outcome: "revoked" });
  assert.equal((await get(raw, "SELECT status FROM notification_delivery_jobs WHERE id=?", [revokedJob])).status, "failed");
  assert.equal((await auditRows(raw, revokedJob, "notification.job_retried")).length, 0);

  const unavailableJob = await addJob(raw, { customerId, subscriptionId });
  assert.deepEqual(await retryNotificationJob(sharedDb, { ...base, jobId: unavailableJob, deliveryOperational: false }), { outcome: "push_unavailable" });
  const unavailableRow = await get(raw, "SELECT status,attempts,last_error,last_error IS NULL AS x FROM notification_delivery_jobs WHERE id=?", [unavailableJob]);
  assert.deepEqual([unavailableRow.status, unavailableRow.attempts, unavailableRow.last_error], ["failed", 4, "provider unavailable"]);
  assert.equal(unavailableRow.x, 0);
  assert.equal((await auditRows(raw, unavailableJob, "notification.job_retried")).length, 0);
});

test("4I sqlite repo: audit failure after the UPDATE rolls back job and audit; a later retry succeeds", async (t) => {
  const { raw, sharedDb, adminId, customerId, subscriptionId } = await setup(t);
  const jobId = await addJob(raw, { customerId, subscriptionId });
  const originalCheck = async () => {
    const row = await get(raw, "SELECT status,attempts,last_error,error_class,processing_worker,processing_lease_until,max_attempts FROM notification_delivery_jobs WHERE id=?", [jobId]);
    assert.deepEqual([row.status, row.attempts, row.last_error, row.error_class, row.processing_worker, row.processing_lease_until, row.max_attempts],
      ["failed", 4, "provider unavailable", "provider_error", "worker-a", "2099-01-01T00:00:00.000Z", 4]);
  };

  await assert.rejects(retryNotificationJob(sharedDb, { jobId, actorUserId: 0, requestId: "req-4i-sqlite-invalid", deliveryOperational: true }));
  await originalCheck();
  assert.equal((await auditRows(raw, jobId, "notification.job_retried")).length, 0);
  assert.equal((await auditRows(raw, jobId, "notification.job_retry_rejected")).length, 0);

  const statements = [];
  let insideBeforeAudit = null;
  const observing = Object.freeze({
    ...sharedDb,
    transaction(callback) {
      return sharedDb.transaction(async (tx) => callback({
        client: tx.client,
        query: (text, params) => tx.query(text, params),
        queryOne: (text, params) => tx.queryOne(text, params),
        run: async (text, params) => {
          statements.push(text.trim().split(/\s+/)[0].toUpperCase());
          if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
            insideBeforeAudit = await tx.queryOne("SELECT status,attempts,last_error,error_class,processing_worker,processing_lease_until FROM notification_delivery_jobs WHERE id=?", [jobId]);
          }
          return tx.run(text, params);
        },
      }));
    },
  });
  await assert.rejects(retryNotificationJob(observing, { jobId, actorUserId: 999999, requestId: "req-4i-sqlite-fk", deliveryOperational: true }), /FOREIGN KEY/i);
  assert.ok(statements.includes("UPDATE"));
  assert.ok(statements.includes("INSERT"));
  assert.ok(statements.indexOf("UPDATE") < statements.indexOf("INSERT"), `UPDATE must run before the audit INSERT: ${statements.join(",")}`);
  assert.deepEqual(insideBeforeAudit, {
    status: "pending", attempts: 0, last_error: null, error_class: null, processing_worker: null, processing_lease_until: null,
  });
  await originalCheck();
  assert.equal((await auditRows(raw, jobId, "notification.job_retried")).length, 0);
  assert.equal((await auditRows(raw, jobId, "notification.job_retry_rejected")).length, 0);

  const retried = await retryNotificationJob(sharedDb, { jobId, actorUserId: adminId, requestId: "req-4i-sqlite-valid", deliveryOperational: true });
  assert.deepEqual(retried, { outcome: "retried", id: jobId, maxAttempts: 4 });
  const row = await get(raw, "SELECT status,attempts,last_error,error_class FROM notification_delivery_jobs WHERE id=?", [jobId]);
  assert.deepEqual([row.status, row.attempts, row.last_error, row.error_class], ["pending", 0, null, null]);
  const events = await auditRows(raw, jobId, "notification.job_retried");
  assert.equal(events.length, 1);
  assert.equal(events[0].request_id, "req-4i-sqlite-valid");
});

test("4I sqlite repo: concurrent retries produce one retry, one audit event and one 409-class outcome", async (t) => {
  const { raw, sharedDb, adminId, customerId, subscriptionId } = await setup(t);
  const jobId = await addJob(raw, { customerId, subscriptionId });
  const outcomes = await Promise.all([
    retryNotificationJob(sharedDb, { jobId, actorUserId: adminId, requestId: "req-4i-sqlite-race-a", deliveryOperational: true }),
    retryNotificationJob(sharedDb, { jobId, actorUserId: adminId, requestId: "req-4i-sqlite-race-b", deliveryOperational: true }),
  ]);
  const names = outcomes.map((item) => item.outcome).sort();
  assert.deepEqual(names, ["not_retryable", "retried"]);
  const row = await get(raw, "SELECT status,attempts FROM notification_delivery_jobs WHERE id=?", [jobId]);
  assert.deepEqual([row.status, row.attempts], ["pending", 0]);
  const events = await auditRows(raw, jobId, "notification.job_retried");
  assert.equal(events.length, 1);
  assert.ok(["req-4i-sqlite-race-a", "req-4i-sqlite-race-b"].includes(events[0].request_id));
});
