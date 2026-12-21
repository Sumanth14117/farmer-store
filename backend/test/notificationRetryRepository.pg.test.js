"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Pool } = require("pg");
const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL || process.env.POSTGRES_INTEGRATION_TESTS);
const { createSharedDatabase } = require("../sharedDatabase");
const { retryNotificationJob } = require("../repositories/notificationRetryRepository");

const ADMIN_A = 940001;
const ADMIN_B = 940003;
const CUSTOMER = 940004;
const MISSING_ACTOR = 940999;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SQL_TEXT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
// Timestamps are returned as UTC text without an offset (SQLite-compatible),
// so they must be parsed as UTC rather than in the host's local timezone.
function utcMs(value) { return Date.parse(`${String(value).replace(" ", "T")}Z`); }
const SKIP = { skip: !hasDb };
const RUN = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let releaseCount = 0;
function wrapClient(client) {
  if (!client) return client;
  const current = client.release;
  if (typeof current !== "function" || current.__releaseSpy) return client;
  const original = current.bind(client);
  const wrapped = (...releaseArgs) => { releaseCount += 1; return original(...releaseArgs); };
  wrapped.__releaseSpy = true;
  client.release = wrapped;
  return client;
}
function SpyPool(config) {
  const pool = new Pool(config);
  const originalConnect = pool.connect.bind(pool);
  pool.connect = function (...args) {
    if (typeof args[args.length - 1] === "function") {
      const cb = args[args.length - 1];
      return originalConnect(...args.slice(0, -1), (error, client) => {
        if (error || !client) return cb(error, client);
        return cb(null, wrapClient(client));
      });
    }
    const result = originalConnect(...args);
    if (result && typeof result.then === "function") return result.then((client) => wrapClient(client));
    return result;
  };
  return pool;
}
function openDb() {
  return createSharedDatabase({ env: process.env, postgresOptions: { Pool: SpyPool } });
}
async function seedUsers(db) {
  for (const [id, role] of [[ADMIN_A, "admin"], [ADMIN_B, "admin"], [CUSTOMER, "customer"]]) {
    await db.run("INSERT INTO users (id, name, email, password, password_hash, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,$6,'active',true) ON CONFLICT (id) DO NOTHING",
      [id, `Retry 4I User ${id}`, `retry4i-${id}@example.test`, "x", "x", role]);
  }
}
let subSeq = 0;
async function addSubscription(db, userId) {
  subSeq += 1;
  const row = await db.queryOne(`INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,created_at,last_seen_at)
    VALUES($1,$2,$3,$4,$5,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) RETURNING id`,
  [userId, `https://fcm.googleapis.com/fcm/send/4i-pg-${RUN}-${subSeq}`, `hash-4i-pg-${RUN}-${subSeq}`, "B".repeat(87), "A".repeat(22)]);
  return row.id;
}
let jobSeq = 0;
async function addJob(db, { subscriptionId, status = "failed", attempts = 4, maxAttempts = 4, expired = false, lastError = "provider unavailable", errorClass = "provider_error", worker = "worker-a", lease = "2099-01-01T00:00:00.000Z", eventType = "delivered" } = {}) {
  jobSeq += 1;
  const expiresAt = expired ? new Date(Date.now() - 3600000) : new Date(Date.now() + 86400000);
  const row = await db.queryOne(`INSERT INTO notification_delivery_jobs
    (user_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,
     next_attempt_at,expires_at,last_error,error_class,processing_worker,processing_lease_until,created_at,updated_at)
    VALUES($1,$2,$3,$4,'customer','Order update','A push could not be sent.',$5,$6,$7,
      '2000-01-01T00:00:00Z',$8,$9,$10,$11,$12,'2000-01-01T00:00:00Z','2000-01-01T00:00:00Z') RETURNING id`,
  [CUSTOMER, subscriptionId, `4i:pg:${RUN}:${jobSeq}`, eventType, status, attempts, maxAttempts, expiresAt, lastError, errorClass, worker, lease]);
  return row.id;
}
async function jobRow(db, id) {
  return db.queryOne(`SELECT status,attempts,max_attempts,next_attempt_at,last_error,error_class,processing_worker,
    processing_lease_until,expires_at,created_at,updated_at FROM notification_delivery_jobs WHERE id=$1`, [id]);
}
async function auditRows(db, entityId, action) {
  const result = await db.query("SELECT * FROM admin_activity_events WHERE action=$1 AND entity_id=$2 ORDER BY id", [action, String(entityId)]);
  return result.rows || [];
}
function observingHandle(base, onStatement) {
  return Object.freeze({
    ...base,
    transaction(callback) {
      return base.transaction((tx) => callback({
        client: tx.client,
        query: (text, params) => tx.query(text, params),
        queryOne: (text, params) => tx.queryOne(text, params),
        run: (text, params) => onStatement(tx, text, params),
      }));
    },
  });
}

test("4I postgres repo: successful retry resets job state and writes exactly one jsonb audit event", SKIP, async () => {
  const db = openDb();
  assert.equal(db.client, "postgres");
  try {
    await seedUsers(db);
    const subscriptionId = await addSubscription(db, CUSTOMER);
    const jobId = await addJob(db, { subscriptionId });
    const before = releaseCount;
    const result = await retryNotificationJob(db, { jobId, actorUserId: ADMIN_A, requestId: "req-4i-pg-0001", deliveryOperational: true });
    assert.deepEqual(result, { outcome: "retried", id: jobId, maxAttempts: 4 });
    assert.equal(releaseCount - before, 1, "client released exactly once after success");
    const row = await jobRow(db, jobId);
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 0);
    assert.equal(row.max_attempts, 4);
    assert.equal(utcMs(row.next_attempt_at) > new Date("2001-01-01T00:00:00Z").getTime(), true);
    assert.equal(utcMs(row.updated_at) > new Date("2001-01-01T00:00:00Z").getTime(), true);
    assert.equal(row.last_error, null);
    assert.equal(row.error_class, null);
    assert.equal(row.processing_worker, null);
    assert.equal(row.processing_lease_until, null);
    assert.equal(utcMs(row.expires_at) > Date.now(), true);
    assert.equal(utcMs(row.created_at), new Date("2000-01-01T00:00:00Z").getTime());

    const events = await auditRows(db, jobId, "notification.job_retried");
    assert.equal(events.length, 1);
    const event = events[0];
    assert.match(event.event_id, UUID_RE);
    assert.equal(event.actor_user_id, ADMIN_A);
    assert.equal(event.actor_role, "admin");
    assert.equal(event.action, "notification.job_retried");
    assert.equal(event.entity_type, "notification_job");
    assert.equal(event.entity_id, String(jobId));
    assert.equal(event.request_id, "req-4i-pg-0001");
    assert.deepEqual(event.metadata_json, { event_type: "delivered", previous_status: "failed", previous_attempts: 4 });
    assert.match(event.created_at, SQL_TEXT_RE);
    assert.equal((await auditRows(db, jobId, "notification.job_retry_rejected")).length, 0);

    const expiredStatusJob = await addJob(db, { subscriptionId, status: "expired", attempts: 2, maxAttempts: 6 });
    assert.deepEqual(await retryNotificationJob(db, { jobId: expiredStatusJob, actorUserId: ADMIN_A, requestId: "req-4i-pg-0002", deliveryOperational: true }),
      { outcome: "retried", id: expiredStatusJob, maxAttempts: 6 });
    const secondEvents = await auditRows(db, expiredStatusJob, "notification.job_retried");
    assert.equal(secondEvents.length, 1);
    assert.deepEqual(secondEvents[0].metadata_json, { event_type: "delivered", previous_status: "expired", previous_attempts: 2 });
  } finally {
    await db.close();
  }
});

test("4I postgres repo: missing, non-retryable, expired, revoked and unavailable outcomes keep state and release the client", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const subscriptionId = await addSubscription(db, CUSTOMER);
    const base = { actorUserId: ADMIN_A, requestId: "req-4i-pg-outcomes", deliveryOperational: true };

    let before = releaseCount;
    assert.deepEqual(await retryNotificationJob(db, { ...base, jobId: 999987654 }), { outcome: "missing" });
    assert.equal(releaseCount - before, 1);

    for (const status of ["pending", "processing", "delivered", "retrying"]) {
      const jobId = await addJob(db, { subscriptionId, status });
      assert.deepEqual(await retryNotificationJob(db, { ...base, jobId }), { outcome: "not_retryable" }, status);
      const row = await jobRow(db, jobId);
      assert.deepEqual([row.status, row.attempts, row.last_error], [status, 4, "provider unavailable"]);
      assert.equal((await auditRows(db, jobId, "notification.job_retried")).length, 0);
    }

    const deliveredPast = await addJob(db, { subscriptionId, status: "delivered", expired: true });
    assert.deepEqual(await retryNotificationJob(db, { ...base, jobId: deliveredPast }), { outcome: "not_retryable" });
    assert.equal((await auditRows(db, deliveredPast, "notification.job_retry_rejected")).length, 0);

    const expiredJob = await addJob(db, { subscriptionId, expired: true });
    before = releaseCount;
    assert.deepEqual(await retryNotificationJob(db, { ...base, jobId: expiredJob }), { outcome: "expired" });
    assert.equal(releaseCount - before, 1, "client released exactly once for the expired rejection transaction");
    const expiredRow = await jobRow(db, expiredJob);
    assert.deepEqual([expiredRow.status, expiredRow.attempts, expiredRow.last_error, expiredRow.error_class], ["failed", 4, "provider unavailable", "provider_error"]);
    assert.equal(expiredRow.processing_worker, "worker-a");
    assert.equal(expiredRow.processing_lease_until, "2099-01-01T00:00:00.000Z");
    const rejections = await auditRows(db, expiredJob, "notification.job_retry_rejected");
    assert.equal(rejections.length, 1);
    assert.match(rejections[0].event_id, UUID_RE);
    assert.equal(rejections[0].actor_user_id, ADMIN_A);
    assert.equal(rejections[0].actor_role, "admin");
    assert.equal(rejections[0].entity_type, "notification_job");
    assert.equal(rejections[0].entity_id, String(expiredJob));
    assert.equal(rejections[0].request_id, "req-4i-pg-outcomes");
    assert.deepEqual(rejections[0].metadata_json, { event_type: "delivered", previous_status: "failed", previous_attempts: 4, reason: "expired" });
    assert.equal((await auditRows(db, expiredJob, "notification.job_retried")).length, 0);

    const revokedJob = await addJob(db, { subscriptionId: null });
    assert.deepEqual(await retryNotificationJob(db, { ...base, jobId: revokedJob }), { outcome: "revoked" });
    assert.equal((await jobRow(db, revokedJob)).status, "failed");
    assert.equal((await auditRows(db, revokedJob, "notification.job_retried")).length, 0);

    const unavailableJob = await addJob(db, { subscriptionId });
    before = releaseCount;
    assert.deepEqual(await retryNotificationJob(db, { ...base, jobId: unavailableJob, deliveryOperational: false }), { outcome: "push_unavailable" });
    assert.equal(releaseCount - before, 1);
    const unavailableRow = await jobRow(db, unavailableJob);
    assert.deepEqual([unavailableRow.status, unavailableRow.attempts, unavailableRow.last_error], ["failed", 4, "provider unavailable"]);
    assert.equal((await auditRows(db, unavailableJob, "notification.job_retried")).length, 0);
  } finally {
    await db.close();
  }
});

test("4I postgres repo: audit FK failure after the UPDATE rolls back job, writes no audit, releases once, and a later retry succeeds", SKIP, async () => {
  const db = openDb();
  try {
    await seedUsers(db);
    const subscriptionId = await addSubscription(db, CUSTOMER);
    const jobId = await addJob(db, { subscriptionId });
    const checkOriginal = async () => {
      const row = await jobRow(db, jobId);
      assert.deepEqual([row.status, row.attempts, row.max_attempts, row.last_error, row.error_class, row.processing_worker, row.processing_lease_until],
        ["failed", 4, 4, "provider unavailable", "provider_error", "worker-a", "2099-01-01T00:00:00.000Z"]);
    };

    let before = releaseCount;
    await assert.rejects(retryNotificationJob(db, { jobId, actorUserId: 0, requestId: "req-4i-pg-invalid", deliveryOperational: true }));
    assert.equal(releaseCount - before, 1, "client released exactly once after validation failure rollback");
    await checkOriginal();
    assert.equal((await auditRows(db, jobId, "notification.job_retried")).length, 0);

    const statements = [];
    let insideBeforeAudit = null;
    const observing = observingHandle(db, async (tx, text, params) => {
      statements.push(text.trim().split(/\s+/)[0].toUpperCase());
      if (/INSERT\s+INTO\s+admin_activity_events/i.test(text)) {
        insideBeforeAudit = await tx.queryOne(`SELECT status,attempts,last_error,error_class,processing_worker,processing_lease_until
          FROM notification_delivery_jobs WHERE id=$1`, [jobId]);
      }
      return tx.run(text, params);
    });
    before = releaseCount;
    await assert.rejects(retryNotificationJob(observing, { jobId, actorUserId: MISSING_ACTOR, requestId: "req-4i-pg-fk", deliveryOperational: true }),
      (error) => error && error.code === "23503");
    assert.equal(releaseCount - before, 1, "client released exactly once after FK rollback");
    assert.ok(statements.includes("UPDATE"));
    assert.ok(statements.includes("INSERT"));
    assert.ok(statements.indexOf("UPDATE") < statements.indexOf("INSERT"), `UPDATE must run before the audit INSERT: ${statements.join(",")}`);
    assert.deepEqual(insideBeforeAudit, {
      status: "pending", attempts: 0, last_error: null, error_class: null, processing_worker: null, processing_lease_until: null,
    });
    await checkOriginal();
    assert.equal((await auditRows(db, jobId, "notification.job_retried")).length, 0);
    assert.equal((await auditRows(db, jobId, "notification.job_retry_rejected")).length, 0);

    before = releaseCount;
    assert.deepEqual(await retryNotificationJob(db, { jobId, actorUserId: ADMIN_A, requestId: "req-4i-pg-valid", deliveryOperational: true }),
      { outcome: "retried", id: jobId, maxAttempts: 4 });
    assert.equal(releaseCount - before, 1, "client released exactly once after the later successful retry");
    const row = await jobRow(db, jobId);
    assert.deepEqual([row.status, row.attempts, row.last_error, row.error_class], ["pending", 0, null, null]);
    const events = await auditRows(db, jobId, "notification.job_retried");
    assert.equal(events.length, 1);
    assert.equal(events[0].request_id, "req-4i-pg-valid");
  } finally {
    await db.close();
  }
});

test("4I postgres repo: concurrent retries on independent connections produce one retry and one audit event", SKIP, async () => {
  const dbA = openDb();
  const dbB = openDb();
  try {
    await seedUsers(dbA);
    const subscriptionId = await addSubscription(dbA, CUSTOMER);
    for (let round = 0; round < 3; round += 1) {
      const jobId = await addJob(dbA, { subscriptionId });
      const before = releaseCount;
      const [first, second] = await Promise.all([
        retryNotificationJob(dbA, { jobId, actorUserId: ADMIN_A, requestId: `req-4i-pg-race-a-${round}`, deliveryOperational: true }),
        retryNotificationJob(dbB, { jobId, actorUserId: ADMIN_B, requestId: `req-4i-pg-race-b-${round}`, deliveryOperational: true }),
      ]);
      assert.equal(releaseCount - before, 2, "each concurrent transaction released its own client once");
      const outcomes = [first, second];
      const wins = outcomes.filter((item) => item.outcome === "retried");
      assert.equal(wins.length, 1, `exactly one retry must win: ${outcomes.map((item) => item.outcome).join(",")}`);
      const loser = outcomes.find((item) => item.outcome !== "retried");
      assert.ok(["not_retryable", "changed"].includes(loser.outcome), `unexpected loser outcome ${loser.outcome}`);
      const winnerActor = wins[0] === first ? ADMIN_A : ADMIN_B;
      const row = await jobRow(dbA, jobId);
      assert.deepEqual([row.status, row.attempts], ["pending", 0]);
      const events = await auditRows(dbA, jobId, "notification.job_retried");
      assert.equal(events.length, 1);
      assert.equal(events[0].actor_user_id, winnerActor);
    }
  } finally {
    await dbA.close();
    await dbB.close();
  }
});
