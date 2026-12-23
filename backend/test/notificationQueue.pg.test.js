"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const hasDb = Boolean(process.env.POSTGRES_TEST_DATABASE_URL);
const testUrl = process.env.POSTGRES_TEST_DATABASE_URL;
const env = {
  ...process.env,
  DATABASE_CLIENT: "postgres",
  DATABASE_URL: testUrl,
  DATABASE_SSL: "disable",
};

const { createSharedDatabase } = require("../sharedDatabase");
const { runPostgresMigrations } = require("../postgres/migrationRunner");
const notificationQueue = require("../notificationQueue");
const { createTestTransport, createWebPushTransport } = require("../pushTransport");

const SKIP = { skip: !hasDb };

test.before(async () => {
  if (!hasDb) return;
  await runPostgresMigrations({ env, logger: { info() {}, warn() {}, error() {} } });
  const db = createSharedDatabase({ env });
  try {
    await db.run("DELETE FROM notification_delivery_jobs WHERE user_id >= 910000");
    await db.run("DELETE FROM push_subscriptions WHERE user_id >= 910000");
  } finally {
    await db.close();
  }
});

function openDb() {
  return createSharedDatabase({ env });
}

let sequence = 0;
async function seed(db) {
  sequence += 1;
  const userId = 910000 + sequence;
  const email = `nq-pg-${sequence}@example.test`;
  await db.run(
    "INSERT INTO users (id, name, email, password, role, status, email_verified) VALUES ($1, $2, $3, $4, $5, 'active', true) ON CONFLICT (id) DO NOTHING",
    [userId, "NQ PG User", email, "x", "customer"]
  );
  const subscription = await db.queryOne(
    `INSERT INTO push_subscriptions (user_id, endpoint, endpoint_hash, p256dh, auth, created_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING id`,
    [userId, `https://fcm.googleapis.com/fcm/send/nq-pg-${sequence}`, `hash-nq-pg-${sequence}`, "B".repeat(87), "A".repeat(22)]
  );
  return { userId, subscriptionId: subscription.id, sequence };
}

async function insertJob(db, seedData, eventKey, options = {}) {
  const expiredSql = options.expired ? "CURRENT_TIMESTAMP - INTERVAL '1 minute'" : "CURRENT_TIMESTAMP + INTERVAL '1 day'";
  const status = options.status || "pending";
  const attempts = options.attempts || 0;
  const processingWorker = options.processingWorker || null;
  const leaseSql = options.leaseExpired
    ? "CURRENT_TIMESTAMP - INTERVAL '10 minutes'"
    : "NULL";
  await db.run(
    `INSERT INTO notification_delivery_jobs
      (user_id, subscription_id, event_key, event_type, audience, title, body, status, attempts,
       max_attempts, next_attempt_at, expires_at, processing_worker, processing_lease_until,
       created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'customer', 'Order update', 'A push could not be sent.', $5, $6,
             6, CURRENT_TIMESTAMP - INTERVAL '1 minute', ${expiredSql}, $7, ${leaseSql}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [seedData.userId, seedData.subscriptionId, eventKey, "order_confirmed", status, attempts, processingWorker]
  );
}

test("PostgreSQL worker starts on an empty queue", SKIP, async () => {
  const db = openDb();
  try {
    const transport = createTestTransport();
    const worker = notificationQueue.startWorker(db, {
      transport,
      intervalMs: 100000,
      batchSize: 1,
      concurrency: 1,
      leaseMs: 60000,
      timeoutMs: 1000,
    });
    await worker.ready;
    assert.equal(await notificationQueue.processBatch(db, transport, { workerId: "empty", concurrency: 1, batchSize: 1 }), 0);
    await worker.stop();
  } finally {
    await db.close();
  }
});

test("PostgreSQL empty queue completes without error", SKIP, async () => {
  const db = openDb();
  try {
    const transport = createTestTransport();
    assert.equal(await notificationQueue.processBatch(db, transport, { workerId: "empty-2", concurrency: 2, batchSize: 2 }), 0);
  } finally {
    await db.close();
  }
});

test("PostgreSQL overdue jobs expire before delivery", SKIP, async () => {
  const db = openDb();
  try {
    const seedData = await seed(db);
    const eventKey = `order:${seedData.sequence}:expired`;
    await insertJob(db, seedData, eventKey, { expired: true });
    const transport = createTestTransport();
    assert.equal(await notificationQueue.processBatch(db, transport, { workerId: "expiry", concurrency: 1, batchSize: 5 }), 0);
    const job = await db.queryOne("SELECT status, error_class FROM notification_delivery_jobs WHERE event_key = $1", [eventKey]);
    assert.equal(job.status, "expired");
    assert.equal(transport.sent.length, 0);
  } finally {
    await db.close();
  }
});

test("PostgreSQL batch processes and leases multiple jobs", SKIP, async () => {
  const db = openDb();
  try {
    const seedData = await seed(db);
    const firstKey = `order:${seedData.sequence}:batch-1`;
    const secondKey = `order:${seedData.sequence}:batch-2`;
    await insertJob(db, seedData, firstKey);
    await insertJob(db, seedData, secondKey);
    const transport = createTestTransport();
    assert.equal(await notificationQueue.processBatch(db, transport, { workerId: "batch", concurrency: 2, batchSize: 5 }), 2);
    const rows = await db.query("SELECT status, attempts FROM notification_delivery_jobs WHERE event_key IN ($1, $2)", [firstKey, secondKey]);
    assert.equal(rows.rows.length, 2);
    assert.ok(rows.rows.every((row) => row.status === "delivered" && Number(row.attempts) === 1));
    assert.equal(transport.sent.length, 2);
  } finally {
    await db.close();
  }
});

test("PostgreSQL successful job completes", SKIP, async () => {
  const db = openDb();
  try {
    const seedData = await seed(db);
    const eventKey = `order:${seedData.sequence}:success`;
    await insertJob(db, seedData, eventKey);
    const transport = createTestTransport();
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "success" }), true);
    const job = await db.queryOne("SELECT status, attempts, processing_worker, processing_lease_until FROM notification_delivery_jobs WHERE event_key = $1", [eventKey]);
    assert.equal(job.status, "delivered");
    assert.equal(Number(job.attempts), 1);
    assert.equal(job.processing_worker, null);
    assert.equal(job.processing_lease_until, null);
    assert.equal(transport.sent.length, 1);
  } finally {
    await db.close();
  }
});

test("PostgreSQL provider failure schedules a retry", SKIP, async () => {
  const db = openDb();
  try {
    const seedData = await seed(db);
    const eventKey = `order:${seedData.sequence}:retry`;
    await insertJob(db, seedData, eventKey);
    const transport = createTestTransport(async () => {
      throw new Error("provider unavailable");
    });
    assert.equal(await notificationQueue.processBatch(db, transport, { workerId: "retry", concurrency: 1, batchSize: 5 }), 1);
    const job = await db.queryOne("SELECT status, attempts, next_attempt_at, error_class FROM notification_delivery_jobs WHERE event_key = $1", [eventKey]);
    assert.equal(job.status, "retrying");
    assert.equal(Number(job.attempts), 1);
    assert.equal(job.error_class, "network_error");
    assert.ok(new Date(String(job.next_attempt_at).replace(" ", "T") + "Z") > new Date());
  } finally {
    await db.close();
  }
});

test("PostgreSQL expired lease is recovered", SKIP, async () => {
  const db = openDb();
  try {
    const seedData = await seed(db);
    const eventKey = `order:${seedData.sequence}:stale`;
    await insertJob(db, seedData, eventKey, { status: "processing", attempts: 1, processingWorker: "crashed-worker", leaseExpired: true });
    const transport = createTestTransport();
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "restarted" }), true);
    const job = await db.queryOne("SELECT status, attempts, processing_worker FROM notification_delivery_jobs WHERE event_key = $1", [eventKey]);
    assert.equal(job.status, "delivered");
    assert.equal(Number(job.attempts), 2);
    assert.equal(job.processing_worker, null);
    assert.equal(transport.sent.length, 1);
  } finally {
    await db.close();
  }
});

test("PostgreSQL missing VAPID configuration expires the job explicitly", SKIP, async () => {
  const db = openDb();
  try {
    const seedData = await seed(db);
    const eventKey = `order:${seedData.sequence}:unconfigured`;
    await insertJob(db, seedData, eventKey);
    const transport = createWebPushTransport();
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "unconfigured" }), true);
    const job = await db.queryOne("SELECT status, error_class FROM notification_delivery_jobs WHERE event_key = $1", [eventKey]);
    assert.deepEqual([job.status, job.error_class], ["expired", "not_configured"]);
  } finally {
    await db.close();
  }
});

test("PostgreSQL ownership prevents a second successful delivery", SKIP, async () => {
  const db = openDb();
  try {
    const seedData = await seed(db);
    const eventKey = `order:${seedData.sequence}:once`;
    await insertJob(db, seedData, eventKey);
    const transport = createTestTransport();
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "first" }), true);
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "second" }), false);
    assert.equal(transport.sent.length, 1);
  } finally {
    await db.close();
  }
});

test("PostgreSQL mutation results normalize rowCount to changes", SKIP, async () => {
  const db = openDb();
  try {
    const result = await db.run("UPDATE notification_delivery_jobs SET updated_at = updated_at WHERE 1 = 0");
    assert.equal(typeof result.changes, "number");
    assert.equal(result.changes, 0);
  } finally {
    await db.close();
  }
});

test("PostgreSQL database failure propagates from processBatch", SKIP, async () => {
  const db = openDb();
  await db.close();
  const transport = createTestTransport();
  await assert.rejects(
    notificationQueue.processBatch(db, transport, { workerId: "db-failure", concurrency: 1, batchSize: 1 }),
    (error) => Boolean(error && (error.code || error.message))
  );
});

test("PostgreSQL graceful worker shutdown", SKIP, async () => {
  const db = openDb();
  try {
    const transport = createTestTransport();
    const worker = notificationQueue.startWorker(db, {
      transport,
      intervalMs: 100000,
      batchSize: 1,
      concurrency: 1,
      leaseMs: 60000,
      timeoutMs: 1000,
    });
    await worker.ready;
    await worker.stop();
  } finally {
    await db.close();
  }
});