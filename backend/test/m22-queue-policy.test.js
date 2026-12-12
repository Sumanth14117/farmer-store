"use strict";

// M22-02, M22-03, M22-04 and M22-05 regression tests: bounded subscriptions,
// bounded queue work, fair and bounded workers, expiry/attempt limits and policy
// configuration wiring. All deliveries use an injected transport.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m22policy-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m22-policy-test-secret-never-use-in-production";
process.env.DB_FILE = path.join(root, "policy.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
delete process.env.PUSH_VAPID_PUBLIC_KEY;
delete process.env.PUSH_VAPID_PRIVATE_KEY;
delete process.env.PUSH_VAPID_SUBJECT;

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { transaction } = require("../sqlite");
const pushEndpoint = require("../pushEndpoint");
const pushService = require("../pushService");
const pushPolicy = require("../pushPolicy");
const notificationQueue = require("../notificationQueue");
const { createTestTransport } = require("../pushTransport");

const KEYS = { p256dh: "B".repeat(87), auth: "A".repeat(22) };

pushEndpoint.setPushEndpointResolver(async () => [{ address: "142.250.72.14", family: 4 }]);

test.after(async () => {
  pushEndpoint.resetPushEndpointResolver();
  await database.closeAsync?.();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let sequence = 0;
async function freshDatabase(name) {
  const db = database.createDatabase(path.join(root, `${name}-${++sequence}.sqlite`));
  await db.ready;
  return db;
}

async function addUser(db, id) {
  await run(db, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified)
    VALUES(?,?,?,'x','x','customer','active',1)`, [id, `Policy ${id}`, `policy-${id}-${sequence}@example.test`]);
}

function subscriptionPayload(suffix) {
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${suffix}`, keys: KEYS };
}

async function addStoredSubscription(db, userId, suffix, lastSeen = null) {
  return run(db, `INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,created_at,last_seen_at)
    VALUES(?,?,?,?,?,COALESCE(?,CURRENT_TIMESTAMP),COALESCE(?,CURRENT_TIMESTAMP))`,
  [userId, `https://fcm.googleapis.com/fcm/send/${suffix}`, `hash-${suffix}`, KEYS.p256dh, KEYS.auth, lastSeen, lastSeen]);
}

async function addJob(db, { userId, suffix = "device", eventKey, status = "pending", attempts = 0, maxAttempts = 6, nextAt = null, expires = "+1 day", lease = null, worker = null }) {
  const subscription = await get(db, "SELECT id FROM push_subscriptions WHERE user_id=? LIMIT 1", [userId]);
  return run(db, `INSERT INTO notification_delivery_jobs
    (user_id,order_id,subscription_id,event_key,event_type,audience,title,body,link_path,status,attempts,max_attempts,
     next_attempt_at,expires_at,processing_lease_until,processing_worker,created_at,updated_at)
    VALUES(?,NULL,?,?, 'order_confirmed','customer','Title','Body','/notifications',?,?,?,
      COALESCE(?,CURRENT_TIMESTAMP),datetime('now',?),?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  [userId, subscription?.id ?? null, eventKey, status, attempts, maxAttempts, nextAt, expires, lease, worker]);
}

function withEnv(values, callback) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  return Promise.resolve().then(callback).finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("M22-02 the subscription cap is enforced transactionally and survives concurrent writes", async () => {
  const db = await freshDatabase("cap");
  try {
    await addUser(db, 1);
    await addUser(db, 2);
    await addStoredSubscription(db, 2, "other-user-device");
    await withEnv({ PUSH_MAX_SUBSCRIPTIONS_PER_USER: "3" }, async () => {
      for (let index = 0; index < 4; index += 1) {
        const result = await pushService.saveSubscription(db, { userId: 1, subscription: subscriptionPayload(`sequential-${index}`) });
        assert.equal(result.maxSubscriptions, 3);
      }
      assert.equal((await all(db, "SELECT id FROM push_subscriptions WHERE user_id=1")).length, 3);
      // Six concurrent registrations must not exceed the cap.
      await Promise.all(Array.from({ length: 6 }, (_value, index) =>
        pushService.saveSubscription(db, { userId: 1, subscription: subscriptionPayload(`concurrent-${index}`) })));
      assert.equal((await all(db, "SELECT id FROM push_subscriptions WHERE user_id=1")).length, 3);
      assert.equal((await all(db, "SELECT id FROM push_subscriptions WHERE user_id=2")).length, 1, "another user's devices are never removed");
    });
  } finally {
    await db.closeAsync();
  }
});

test("M22-02 subscription deduplication, eviction and inactive cleanup use last_seen_at", async () => {
  const db = await freshDatabase("evict");
  try {
    await addUser(db, 1);
    await withEnv({ PUSH_MAX_SUBSCRIPTIONS_PER_USER: "3", PUSH_SUBSCRIPTION_INACTIVE_DAYS: "30" }, async () => {
      const first = await pushService.saveSubscription(db, { userId: 1, subscription: subscriptionPayload("same-endpoint") });
      const again = await pushService.saveSubscription(db, { userId: 1, subscription: subscriptionPayload("same-endpoint") });
      assert.equal(first.endpointHash, again.endpointHash);
      assert.equal((await all(db, "SELECT id FROM push_subscriptions WHERE user_id=1")).length, 1, "a repeated endpoint updates one row");

      await run(db, "UPDATE push_subscriptions SET last_seen_at=datetime('now','-90 days'),created_at=datetime('now','-90 days')");
      await addStoredSubscription(db, 1, "oldest", "2020-01-01 00:00:00");
      const saved = await pushService.saveSubscription(db, { userId: 1, subscription: subscriptionPayload("newest") });
      assert.equal(saved.evicted, 0);
      assert.equal(saved.pruned, 2, "devices unseen for longer than the threshold are removed");
      assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=1 AND endpoint LIKE '%/oldest'")).n, 0);

      // Fill to the cap with known ages, then verify the oldest device is evicted.
      await run(db, "DELETE FROM push_subscriptions WHERE user_id=1");
      for (const [suffix, seen] of [["a", "2026-12-03 00:00:00"], ["b", "2026-12-04 00:00:00"], ["c", "2026-12-05 00:00:00"]]) {
        await addStoredSubscription(db, 1, suffix, seen);
      }
      const capped = await pushService.saveSubscription(db, { userId: 1, subscription: subscriptionPayload("d") });
      assert.equal(capped.evicted, 1);
      const remaining = (await all(db, "SELECT endpoint FROM push_subscriptions WHERE user_id=1 ORDER BY endpoint")).map((row) => row.endpoint.split("/").pop());
      assert.deepEqual(remaining, ["b", "c", "d"]);
      assert.equal(remaining.includes("a"), false, "the least recently active device is evicted first");
      assert.equal(remaining.includes("d"), true, "the newest device is preserved");
    });
  } finally {
    await db.closeAsync();
  }
});

test("M22-02 per-user quota, fan-out and backlog bounds never discard work silently", async () => {
  const db = await freshDatabase("quota");
  try {
    await addUser(db, 1);
    await addUser(db, 3);
    await addStoredSubscription(db, 1, "quota-A");
    await addStoredSubscription(db, 1, "quota-B");
    await addStoredSubscription(db, 1, "quota-C");
    await addStoredSubscription(db, 3, "backlog-device");

    await withEnv({
      PUSH_MAX_OUTSTANDING_JOBS_PER_USER: "4",
      PUSH_MAX_SUBSCRIPTIONS_PER_USER: "10",
      PUSH_NOTIFICATION_MAX_QUEUE_SIZE: "1000",
    }, async () => {
      for (let index = 0; index < 4; index += 1) {
        await addJob(db, { userId: 1, eventKey: `old-${index}`, nextAt: `2026-12-01 00:00:0${index}` });
      }
      const result = await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "order:1:quota", eventType: "order_confirmed", title: "T", body: "B",
        configured: true,
      });
      assert.equal(result.queued, 3, "fan-out is one job per active device");
      assert.equal(result.evicted, 3, "the oldest scheduled work makes room");
      const expired = await all(db, "SELECT error_class FROM notification_delivery_jobs WHERE user_id=1 AND status='expired'");
      assert.deepEqual(expired.map((row) => row.error_class), ["queue_quota", "queue_quota", "queue_quota"]);
      assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE user_id=1 AND status='pending'")).n, 4);
    });

    // Fan-out is capped by the subscription limit even if legacy rows exceed it.
    await withEnv({ PUSH_MAX_SUBSCRIPTIONS_PER_USER: "2" }, async () => {
      const result = await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "order:1:fanout", eventType: "order_confirmed", title: "T", body: "B", configured: true,
      });
      assert.equal(result.queued <= 2, true, "a job is only written for a bounded number of devices");
    });

    // A large global backlog is bounded by expiring the oldest work.
    await withEnv({ PUSH_NOTIFICATION_MAX_QUEUE_SIZE: "10", PUSH_MAX_OUTSTANDING_JOBS_PER_USER: "100", PUSH_MAX_SUBSCRIPTIONS_PER_USER: "2" }, async () => {
      for (let index = 0; index < 12; index += 1) {
        await addJob(db, { userId: 3, eventKey: `backlog-${index}`, nextAt: `2026-12-02 00:00:${String(index).padStart(2, "0")}` });
      }
      const exhausted = await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "order:1:backlog", eventType: "order_confirmed", title: "T", body: "B", configured: true,
      });
      assert.equal(exhausted.queued, 2, "fan-out stays at the subscription cap");
      assert.ok(exhausted.evicted >= 1, "the backlog bound expires old work instead of growing without limit");
      assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE status='pending'")).n <= 10, true);
    });
  } finally {
    await db.closeAsync();
  }
});

test("M22-03 expired jobs and exhausted attempts are never claimed", async () => {
  const db = await freshDatabase("expiry");
  try {
    await addUser(db, 1);
    await addStoredSubscription(db, 1, "expiry-device");
    // Expired processing job whose lease also expired (the audit case).
    await addJob(db, { userId: 1, eventKey: "expired-processing", status: "processing", attempts: 2, expires: "-1 minute", lease: "-10 minutes", worker: "crashed" });
    const transport = createTestTransport();
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "expiry-worker" }), false, "an expired job is not claimed");
    const expired = await get(db, "SELECT status,processing_worker,error_class FROM notification_delivery_jobs WHERE event_key='expired-processing'");
    assert.deepEqual([expired.status, expired.processing_worker], ["expired", null]);
    assert.equal(transport.sent.length, 0);

    // attempts equal to and greater than the maximum are not claimable.
    await addJob(db, { userId: 1, eventKey: "at-limit", attempts: 3, maxAttempts: 3 });
    await addJob(db, { userId: 1, eventKey: "over-limit", attempts: 5, maxAttempts: 3 });
    assert.equal(await notificationQueue.claimNextJob(db, { workerId: "limit" }), null);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE status='processing'")).n, 0);

    // A stale lease before expiry is recovered and counted correctly.
    await addJob(db, { userId: 1, eventKey: "stale-recover", status: "processing", attempts: 2, lease: "-5 minutes", worker: "crashed" });
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "recover" }), true);
    const recovered = await get(db, "SELECT status,attempts FROM notification_delivery_jobs WHERE event_key='stale-recover'");
    assert.deepEqual([recovered.status, recovered.attempts], ["delivered", 3], "attempt accounting survives a crash");
    assert.equal(transport.sent.length, 1);
  } finally {
    await db.closeAsync();
  }
});

test("M22-03 concurrent workers cannot reclaim the same stale job", async () => {
  const db = await freshDatabase("reclaim");
  try {
    await addUser(db, 1);
    await addStoredSubscription(db, 1, "reclaim-device");
    await addJob(db, { userId: 1, eventKey: "stale-race", status: "processing", attempts: 1, lease: "-5 minutes", worker: "crashed" });
    const slow = createTestTransport(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { statusCode: 201 };
    });
    await Promise.all([
      notificationQueue.processOne(db, slow, { workerId: "worker-a" }),
      notificationQueue.processOne(db, slow, { workerId: "worker-b" }),
    ]);
    assert.equal(slow.sent.length, 1, "only one worker sends the recovered job");
    assert.deepEqual(await get(db, "SELECT status,attempts FROM notification_delivery_jobs"), { status: "delivered", attempts: 2 });
  } finally {
    await db.closeAsync();
  }
});

test("M22-02 workers keep bounded concurrency and do not let one user starve another", async () => {
  const db = await freshDatabase("fairness");
  try {
    await addUser(db, 1);
    await addUser(db, 2);
    await addStoredSubscription(db, 1, "fair-a");
    await addStoredSubscription(db, 2, "fair-b");
    await addJob(db, { userId: 1, eventKey: "a-1", nextAt: "2026-12-01 00:00:00" });
    await addJob(db, { userId: 1, eventKey: "a-2", nextAt: "2026-12-01 00:00:01" });
    await addJob(db, { userId: 2, eventKey: "b-1", nextAt: "2026-12-01 00:00:00" });

    // The first claim goes to the lowest id, then the other user, then the
    // backlog of the first user again.
    const order = [];
    for (let index = 0; index < 3; index += 1) {
      const job = await notificationQueue.claimNextJob(db, { workerId: `fair-${index}`, now: new Date("2026-12-02T00:00:00Z") });
      order.push((await get(db, "SELECT event_key FROM notification_delivery_jobs WHERE id=?", [job.id])).event_key);
    }
    assert.deepEqual(order, ["a-1", "b-1", "a-2"]);

    // Bounded concurrency: no more than `concurrency` sends are in flight.
    await run(db, "UPDATE notification_delivery_jobs SET status='pending',attempts=0,processing_lease_until=NULL,processing_worker=NULL,next_attempt_at=datetime('now','-1 hour')");
    let inFlight = 0;
    let maxInFlight = 0;
    const completed = [];
    const transport = createTestTransport(async (message) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      completed.push(message.subscription.endpoint.split("/").pop());
      return { statusCode: 201 };
    });
    assert.equal(await notificationQueue.processBatch(db, transport, {
      workerId: "batch", concurrency: 2,
    }), 2);
    assert.equal(maxInFlight <= 2, true, "the worker never exceeds the configured concurrency");
    assert.equal(await notificationQueue.processBatch(db, transport, {
      workerId: "batch", concurrency: 2,
    }), 1);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE status='delivered'")).n, 3);
  } finally {
    await db.closeAsync();
  }
});

test("M22-02 a slow endpoint does not block a different user's delivery", async () => {
  const db = await freshDatabase("slow");
  try {
    await addUser(db, 1);
    await addUser(db, 2);
    await addStoredSubscription(db, 1, "slow-device");
    await addStoredSubscription(db, 2, "fast-device");
    await addJob(db, { userId: 1, eventKey: "slow", nextAt: "2026-12-01 00:00:00" });
    await addJob(db, { userId: 2, eventKey: "fast", nextAt: "2026-12-01 00:00:01" });
    await run(db, "UPDATE notification_delivery_jobs SET next_attempt_at=datetime('now','-1 hour')");
    const completed = [];
    const transport = createTestTransport(async (message) => {
      const target = message.subscription.endpoint.split("/").pop();
      await new Promise((resolve) => setTimeout(resolve, target === "slow-device" ? 120 : 5));
      completed.push(target);
      return { statusCode: 201 };
    });
    const started = Date.now();
    const count = await notificationQueue.processBatch(db, transport, {
      workerId: "slow-batch", concurrency: 2,
    });
    assert.equal(count, 2);
    assert.equal(completed[0], "fast-device", "the fast user completes while the slow send is still open");
    assert.equal(completed.includes("slow-device"), true);
    assert.ok(Date.now() - started < 400, "the batch does not serialise both sends");
  } finally {
    await db.closeAsync();
  }
});

test("M22-05 configured attempts and TTL change the persisted jobs", async () => {
  const db = await freshDatabase("wiring");
  try {
    await addUser(db, 1);
    await addStoredSubscription(db, 1, "wiring-device");
    await withEnv({
      PUSH_NOTIFICATION_MAX_ATTEMPTS: "3",
      PUSH_NOTIFICATION_JOB_TTL_HOURS: "2",
      PUSH_VAPID_PUBLIC_KEY: "test-public",
      PUSH_VAPID_PRIVATE_KEY: "test-private",
      PUSH_VAPID_SUBJECT: "mailto:ops@example.test",
    }, async () => {
      // Provide a structurally valid VAPID configuration for the enqueue path.
      const { generateVAPIDKeys } = require("web-push");
      const keys = generateVAPIDKeys();
      process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
      process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
      pushService.setTransportState({ configured: true });
      pushService.setWorkerState({ available: true });
      const result = await pushService.notifyPush(db, {
        userId: 1, eventKey: "order:1:wiring", eventType: "order_confirmed", title: "T", body: "B",
      });
      assert.deepEqual(result, { queued: 1, reason: "queued", evicted: 0 });
      const job = await get(db, `SELECT max_attempts, link_path,
          CAST(strftime('%s', expires_at) AS INTEGER) - CAST(strftime('%s', created_at) AS INTEGER) AS ttl
        FROM notification_delivery_jobs`);
      assert.equal(job.max_attempts, 3);
      assert.equal(job.ttl, 2 * 60 * 60, "configured TTL hours become seconds in the row");
      assert.equal(job.link_path, "/notifications", "a customer job without an order links to the notification centre");
    });

    // Invalid values fall back to the documented default instead of failing a request.
    await withEnv({ PUSH_NOTIFICATION_MAX_ATTEMPTS: "0" }, async () => {
      const policy = pushPolicy.readPushPolicy();
      assert.equal(policy.maxAttempts, pushPolicy.DEFAULTS.maxAttempts);
      assert.deepEqual(policy.invalid, ["PUSH_NOTIFICATION_MAX_ATTEMPTS"]);
    });
    // An administrator job stores and sends the oversight destination.
    await withEnv({ PUSH_NOTIFICATION_MAX_ATTEMPTS: "6", PUSH_NOTIFICATION_JOB_TTL_HOURS: "168" }, async () => {
      const result = await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "refund:1:admin", eventType: "refund_requested", title: "T", body: "B",
        audience: "admin", linkPath: "/admin/orders", configured: true,
      });
      assert.equal(result.queued, 1);
      const job = await get(db, "SELECT link_path,audience FROM notification_delivery_jobs WHERE event_key='refund:1:admin'");
      assert.deepEqual([job.audience, job.link_path], ["admin", "/admin/orders"]);
      assert.equal(JSON.parse(notificationQueue.pushPayload(job)).url, "/admin/orders");
    });

    // Link paths are audience-specific and reject anything else.
    assert.equal(pushPolicy.linkPathFor("farmer", 4), "/farmer/orders");
    assert.equal(pushPolicy.linkPathFor("admin", 4), "/admin/orders");
    assert.equal(pushPolicy.linkPathFor("customer", 4), "/orders/4");
    assert.equal(pushPolicy.safeLinkPath("https://evil.test", "customer", 4), "/orders/4");
    assert.equal(pushPolicy.safeLinkPath("/admin/orders", "customer", 4), "/orders/4");
  } finally {
    delete process.env.PUSH_VAPID_PUBLIC_KEY;
    delete process.env.PUSH_VAPID_PRIVATE_KEY;
    delete process.env.PUSH_VAPID_SUBJECT;
    await db.closeAsync();
  }
});

function outstanding(db, userId) {
  return get(db, `SELECT COUNT(*) AS n FROM notification_delivery_jobs
    WHERE user_id=? AND status IN ('pending','retrying','processing')`, [userId]).then((row) => Number(row.n));
}

// M22.2 F1: fan-out must never push a user above the outstanding-job quota, even
// when the quota is smaller than the subscription cap and even when several
// enqueue operations run at the same time.
test("M22.2 the per-user quota bounds fan-out below the subscription cap", async () => {
  const db = await freshDatabase("invariant");
  try {
    await addUser(db, 1);
    for (const suffix of ["device-a", "device-b", "device-c", "device-d", "device-e"]) {
      await addStoredSubscription(db, 1, suffix);
    }
    await withEnv({
      PUSH_MAX_OUTSTANDING_JOBS_PER_USER: "2",
      PUSH_MAX_SUBSCRIPTIONS_PER_USER: "10",
      PUSH_NOTIFICATION_MAX_QUEUE_SIZE: "1000",
    }, async () => {
      const send = (eventKey) => notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey, eventType: "order_confirmed", title: "T", body: "B", configured: true,
      });

      const first = await send("order:1:tight");
      assert.equal(first.queued, 2, "five devices and a quota of two must create two jobs");
      assert.equal(first.skipped, 3, "the devices that were skipped are reported, not hidden");
      assert.equal(first.reason, "partial_capacity");
      assert.equal(first.partial, true);
      assert.equal(await outstanding(db, 1), 2);

      // The newest event wins: older scheduled work is expired explicitly.
      const second = await send("order:1:tight-second");
      assert.equal(second.queued, 2);
      assert.equal(second.evicted, 2);
      assert.equal(await outstanding(db, 1), 2);
      const rows = await all(db, "SELECT event_key,status,error_class FROM notification_delivery_jobs ORDER BY id");
      assert.deepEqual(rows.filter((row) => row.status === "pending").map((row) => row.event_key),
        ["order:1:tight-second", "order:1:tight-second"]);
      assert.equal(rows.every((row) => row.status === "pending" || row.error_class === "queue_quota"), true,
        "evicted work keeps an explicit error class");

      // Concurrent enqueue operations keep the same invariant.
      await run(db, "DELETE FROM notification_delivery_jobs");
      await Promise.all(Array.from({ length: 6 }, (_value, index) => send(`order:1:concurrent-${index}`)));
      assert.ok(await outstanding(db, 1) <= 2, "concurrent enqueues never exceed the quota");
      assert.equal(await outstanding(db, 1), 2, "historical expired rows are retained but only active jobs consume quota");

      // A job that is being sent occupies quota and is never taken from its worker.
      await run(db, "DELETE FROM notification_delivery_jobs");
      const futureLease = new Date(Date.now() + 10 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
      const inFlight = await addJob(db, { userId: 1, eventKey: "processing-live", status: "processing", lease: futureLease, worker: "live-worker" });
      const partial = await send("order:1:one-slot");
      assert.equal(partial.queued, 1, "one slot remains when one job is in flight");
      assert.equal(partial.skipped, 4);
      assert.equal(partial.reason, "partial_capacity");
      assert.equal(partial.partial, true);
      const stillProcessing = await get(db, "SELECT status,processing_worker FROM notification_delivery_jobs WHERE id=?", [inFlight.lastID]);
      assert.deepEqual([stillProcessing.status, stillProcessing.processing_worker], ["processing", "live-worker"]);
      assert.equal(await outstanding(db, 1), 2);

      // With every slot in flight the enqueue is refused with a clear reason and
      // no job is written.
      await addJob(db, { userId: 1, eventKey: "processing-live-2", status: "processing", lease: futureLease, worker: "live-worker" });
      const refused = await send("order:1:no-slot");
      assert.equal(refused.queued, 0);
      assert.equal(refused.reason, "queue_quota_exhausted");
      assert.equal(refused.evicted, 1, "scheduled work that can never fit is expired explicitly");
      assert.equal(await outstanding(db, 1), 2);
    });
  } finally {
    await db.closeAsync();
  }
});

// M22.2 F2: a connect-time endpoint rejection revokes only the failed device.
test("M22.2 connect-time endpoint rejection revokes only the failed device", async () => {
  const db = await freshDatabase("connect-revoke");
  try {
    await addUser(db, 1);
    await addUser(db, 2);
    const rejected = await addStoredSubscription(db, 1, "reject-device");
    await addStoredSubscription(db, 1, "keep-device-a");
    await addStoredSubscription(db, 1, "keep-device-b");
    const otherOwner = await addStoredSubscription(db, 2, "other-user-device");
    const job = await addJob(db, { userId: 1, eventKey: "order:1:connect-reject" });
    await run(db, "UPDATE notification_delivery_jobs SET subscription_id=? WHERE id=?", [rejected.lastID, job.lastID]);

    const transport = createTestTransport(async () => {
      const error = new Error("blocked by the guarded connection");
      error.code = "PUSH_ENDPOINT_HOST_NOT_ALLOWED";
      throw error;
    });
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "connect-reject" }), true);
    const failed = await get(db, `SELECT status,error_class,attempts,max_attempts,subscription_id
      FROM notification_delivery_jobs WHERE id=?`, [job.lastID]);
    assert.deepEqual([failed.status, failed.error_class, failed.attempts, failed.max_attempts],
      ["failed", "endpoint_rejected", 1, 6], "the job failure classification and attempt limit are preserved");
    assert.equal(failed.subscription_id, null, "the job history survives the revoked device");
    const remaining = (await all(db, "SELECT endpoint FROM push_subscriptions WHERE user_id=1 ORDER BY endpoint"))
      .map((row) => row.endpoint.split("/").pop());
    assert.deepEqual(remaining, ["keep-device-a", "keep-device-b"], "only the rejected device is revoked");
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=2")).n, 1,
      "another user's device is never affected");

    // Repeated revocation is idempotent, and an owner mismatch removes nothing.
    assert.equal(await notificationQueue.revokeSubscription(db, { subscriptionId: rejected.lastID, userId: 1, reason: "endpoint_rejected" }), 0);
    assert.equal(await notificationQueue.revokeSubscription(db, { subscriptionId: otherOwner.lastID, userId: 1, reason: "endpoint_rejected" }), 0);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=2")).n, 1,
      "a wrong owner never removes the device");

    // The revoked job is terminal, so a retry cannot revive the device.
    assert.equal(await notificationQueue.processOne(db, createTestTransport(), { workerId: "after-revoke" }), false);
    assert.deepEqual(await get(db, "SELECT status,error_class FROM notification_delivery_jobs WHERE id=?", [job.lastID]),
      { status: "failed", error_class: "endpoint_rejected" });
  } finally {
    await db.closeAsync();
  }
});

// A DNS failure at connect time is transient: the job retries and the device is
// kept, so a temporary resolver problem cannot delete a working subscription.
test("M22.2 a transient connect-time DNS failure retries and keeps the device", async () => {
  const db = await freshDatabase("connect-dns");
  try {
    await addUser(db, 1);
    const subscription = await addStoredSubscription(db, 1, "dns-device");
    const job = await addJob(db, { userId: 1, eventKey: "order:1:dns" });
    const transport = createTestTransport(async () => {
      const error = new Error("resolver failure");
      error.code = "PUSH_ENDPOINT_DNS";
      throw error;
    });
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "dns" }), true);
    const failed = await get(db, "SELECT status,error_class FROM notification_delivery_jobs WHERE id=?", [job.lastID]);
    assert.deepEqual([failed.status, failed.error_class], ["retrying", "endpoint_unresolved"]);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE id=?", [subscription.lastID])).n, 1);
  } finally {
    await db.closeAsync();
  }
});

// M22.2 F3: registration and removal share one canonical endpoint form.
test("M22.2 unsubscribe canonicalises the endpoint exactly like registration", async () => {
  const db = await freshDatabase("unsubscribe");
  try {
    await addUser(db, 1);
    await addUser(db, 2);
    const registered = await pushService.saveSubscription(db, { userId: 1, subscription: subscriptionPayload("case-device") });
    assert.equal(registered.endpointHash.length, 64);
    await pushService.saveSubscription(db, { userId: 2, subscription: subscriptionPayload("case-device") });

    const removed = await pushService.removeSubscription(db, {
      userId: 1,
      endpoint: "HTTPS://FCM.GoogleAPIs.com:443/fcm/send/case-device",
    });
    assert.equal(removed.removed, 1, "a differently cased URL with the default port removes the stored device");
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=1")).n, 0);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=2")).n, 1,
      "the same endpoint registered by another user is untouched");

    // Owner scoping: user 1 cannot remove user 2's subscription.
    assert.equal((await pushService.removeSubscription(db, {
      userId: 1, endpoint: subscriptionPayload("case-device").endpoint,
    })).removed, 0);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=2")).n, 1);

    // Malformed endpoints fail safely and remove nothing.
    const malformed = [
      "javascript:alert(1)",
      "https://evil.test/send/abc123456",
      "https://fcm.googleapis.com:8443/fcm/send/abc123",
      "https://fcm.googleapis.com",
      "",
      null,
    ];
    for (const endpoint of malformed) {
      assert.deepEqual(await pushService.removeSubscription(db, { userId: 2, endpoint }), { removed: 0, invalid: true });
    }
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=2")).n, 1);
  } finally {
    await db.closeAsync();
  }
});

// M22.3 F-01: a duplicate event key must be a genuine no-op. The duplicate check
// runs before eviction and inside the same transaction as the insert, so a replay
// cannot expire another job, touch a lease, reset an attempt or extend an expiry.
test("M22.3 F-01 a replayed event key changes no job, lease or timestamp", async () => {
  const db = await freshDatabase("replay-noop");
  try {
    await addUser(db, 1);
    await addUser(db, 2);
    await addStoredSubscription(db, 1, "replay-a");
    await addStoredSubscription(db, 1, "replay-b");
    await addStoredSubscription(db, 2, "replay-other");

    const snapshot = () => all(db, `SELECT id,user_id,subscription_id,event_key,status,attempts,
        next_attempt_at,expires_at,last_attempt_at,delivered_at,error_class,processing_worker,
        processing_lease_until,created_at,updated_at
      FROM notification_delivery_jobs ORDER BY id`);
    const send = (userId, eventKey) => notificationQueue.enqueueForUser(db, {
      userId, eventKey, eventType: "order_confirmed", title: "T", body: "B", configured: true,
    });

    await withEnv({
      PUSH_MAX_OUTSTANDING_JOBS_PER_USER: "4",
      PUSH_MAX_SUBSCRIPTIONS_PER_USER: "10",
      PUSH_NOTIFICATION_MAX_QUEUE_SIZE: "1000",
    }, async () => {
      assert.equal((await send(1, "order:1:event-a")).queued, 2, "event A fans out to both devices");
      assert.equal((await send(1, "order:1:event-b")).queued, 2, "event B fans out to both devices");
      assert.equal((await send(2, "order:1:event-b")).queued, 1, "the same key is per user, not global");

      // The per-user quota is now full (4) and the replay must not evict event A.
      const before = await snapshot();
      const replay = await send(1, "order:1:event-b");
      assert.deepEqual(replay, { queued: 0, reason: "duplicate", evicted: 0 });
      assert.deepEqual(await snapshot(), before, "a duplicate changes no row, attempt, lease or timestamp");
      assert.equal((await get(db, `SELECT COUNT(*) AS n FROM notification_delivery_jobs
        WHERE user_id=1 AND event_key='order:1:event-a' AND status='pending'`)).n, 2,
      "event A remains pending");

      // A processing job keeps its worker and lease through a replay.
      const futureLease = new Date(Date.now() + 10 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
      await run(db, `UPDATE notification_delivery_jobs SET status='processing',attempts=2,
          processing_worker='live-worker',processing_lease_until=?
        WHERE user_id=1 AND event_key='order:1:event-b'
          AND id=(SELECT MIN(id) FROM notification_delivery_jobs WHERE user_id=1 AND event_key='order:1:event-b')`,
      [futureLease]);
      const processing = await snapshot();
      assert.deepEqual(await send(1, "order:1:event-b"), { queued: 0, reason: "duplicate", evicted: 0 });
      assert.deepEqual(await snapshot(), processing, "a processing job is untouched by a replay");

      // A terminal event key never becomes a new delivery.
      await run(db, `UPDATE notification_delivery_jobs SET status='expired',error_class='expired',
          processing_lease_until=NULL,processing_worker=NULL,expires_at=datetime('now','-1 hour')
        WHERE user_id=1 AND event_key='order:1:event-b'`);
      const expired = await snapshot();
      assert.deepEqual(await send(1, "order:1:event-b"), { queued: 0, reason: "duplicate", evicted: 0 });
      assert.deepEqual(await snapshot(), expired, "an expired key is not replayed as new work");
      assert.equal((await get(db, `SELECT COUNT(*) AS n FROM notification_delivery_jobs
        WHERE user_id=1 AND event_key='order:1:event-b'`)).n, 2, "no row is added for a terminal key");

      // A saturated global backlog does not make a duplicate expire anything.
      for (let index = 0; index < 12; index += 1) {
        await addJob(db, { userId: 2, eventKey: `other-event-${index}`, nextAt: `2026-12-02 00:00:${String(index).padStart(2, "0")}` });
      }
      const saturated = await snapshot();
      await withEnv({ PUSH_NOTIFICATION_MAX_QUEUE_SIZE: "10" }, async () => {
        assert.deepEqual(await send(1, "order:1:event-b"), { queued: 0, reason: "duplicate", evicted: 0 });
      });
      assert.deepEqual(await snapshot(), saturated, "a duplicate over a saturated backlog expires no other user's job");
      assert.equal((await get(db, `SELECT COUNT(*) AS n FROM notification_delivery_jobs
        WHERE user_id=2 AND status='pending'`)).n, 13, "the other user's backlog is intact");

      // Two concurrent sends of one key become one fan-out and one duplicate. Only
      // the inserting transaction may evict; the loser discovers the duplicate first.
      await run(db, "DELETE FROM notification_delivery_jobs");
      for (let index = 0; index < 3; index += 1) {
        await addJob(db, { userId: 1, eventKey: `older-${index}`, nextAt: `2026-12-01 00:00:0${index}` });
      }
      const raced = await Promise.all([send(1, "order:1:race"), send(1, "order:1:race")]);
      assert.equal(raced.reduce((sum, item) => sum + item.queued, 0), 2, "the key is queued for each device once");
      assert.deepEqual(raced.map((item) => item.reason).sort(), ["duplicate", "queued"]);
      assert.equal((await get(db, `SELECT COUNT(*) AS n FROM notification_delivery_jobs
        WHERE user_id=1 AND event_key='order:1:race'`)).n, 2);
      assert.equal((await get(db, `SELECT COUNT(*) AS n FROM notification_delivery_jobs
        WHERE status='expired' AND error_class='queue_quota'`)).n, 1,
      "only the inserting transaction evicts; the duplicate evicts nothing");
    });
  } finally {
    await db.closeAsync();
  }
});

// M22.3 F-03: an enqueue with no per-user capacity must not run the global
// backlog eviction, because it will insert nothing.
test("M22.3 F-03 an enqueue that cannot insert does not evict another user's work", async () => {
  const db = await freshDatabase("no-insertion");
  try {
    await addUser(db, 1);
    await addUser(db, 2);
    await addStoredSubscription(db, 1, "no-insertion-device");
    await withEnv({
      PUSH_MAX_OUTSTANDING_JOBS_PER_USER: "2",
      PUSH_MAX_SUBSCRIPTIONS_PER_USER: "10",
      PUSH_NOTIFICATION_MAX_QUEUE_SIZE: "10",
    }, async () => {
      // Twelve pending jobs owned by another user already exceed the global cap.
      for (let index = 0; index < 12; index += 1) {
        await addJob(db, { userId: 2, eventKey: `other-backlog-${index}`, nextAt: `2026-12-02 00:00:${String(index).padStart(2, "0")}` });
      }
      // The calling user's quota is fully in flight and cannot be evicted.
      const futureLease = new Date(Date.now() + 10 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
      await addJob(db, { userId: 1, eventKey: "processing-1", status: "processing", lease: futureLease, worker: "live-worker" });
      await addJob(db, { userId: 1, eventKey: "processing-2", status: "processing", lease: futureLease, worker: "live-worker" });
      const before = await all(db, `SELECT id,user_id,event_key,status,attempts,processing_worker,processing_lease_until
        FROM notification_delivery_jobs ORDER BY id`);

      const refused = await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "order:1:no-capacity", eventType: "order_confirmed", title: "T", body: "B", configured: true,
      });
      assert.equal(refused.queued, 0);
      assert.equal(refused.reason, "queue_quota_exhausted");
      assert.equal(refused.evicted, 0, "nothing is expired for an insert that cannot happen");
      assert.deepEqual(await all(db, `SELECT id,user_id,event_key,status,attempts,processing_worker,processing_lease_until
        FROM notification_delivery_jobs ORDER BY id`), before, "the whole backlog and its leases are unchanged");
      assert.equal((await get(db, `SELECT COUNT(*) AS n FROM notification_delivery_jobs
        WHERE user_id=2 AND status='pending'`)).n, 12);
      assert.equal((await get(db, `SELECT COUNT(*) AS n FROM notification_delivery_jobs
        WHERE user_id=1 AND status='processing'`)).n, 2);

      // A real insertion still applies the documented global backlog overflow.
      await run(db, "DELETE FROM notification_delivery_jobs WHERE user_id=1");
      const overflow = await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "order:1:overflow", eventType: "order_confirmed", title: "T", body: "B", configured: true,
      });
      assert.equal(overflow.queued, 1);
      assert.equal(overflow.evicted, 3, "the oldest other-user work makes room for a real insert");
      assert.ok((await get(db, `SELECT COUNT(*) AS n FROM notification_delivery_jobs
        WHERE status IN ('pending','retrying','processing')`)).n <= 10, "the global cap still holds");
    });
  } finally {
    await db.closeAsync();
  }
});

test("M22.4 global eviction preflights eligible work and never evicts when insertion cannot fit", async () => {
  const db = await freshDatabase("global-preflight");
  try {
    await addUser(db, 1);
    await addStoredSubscription(db, 1, "global-preflight-device");
    const futureLease = new Date(Date.now() + 10 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
    await withEnv({
      PUSH_MAX_OUTSTANDING_JOBS_PER_USER: "100",
      PUSH_MAX_SUBSCRIPTIONS_PER_USER: "10",
      PUSH_NOTIFICATION_MAX_QUEUE_SIZE: "10",
    }, async () => {
      // Exact audit reproduction: 11 processing jobs and one pending job.
      for (let index = 0; index < 11; index += 1) {
        await addJob(db, { userId: 1, eventKey: `processing-${index}`, status: "processing", lease: futureLease, worker: "live" });
      }
      const pending = await addJob(db, { userId: 1, eventKey: "only-pending" });
      const refused = await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "new-at-cap", eventType: "order_confirmed", title: "T", body: "B", configured: true,
      });
      assert.equal(refused.queued, 0);
      assert.equal(refused.evicted, 0);
      assert.equal(refused.reason, "queue_capacity_exhausted");
      assert.deepEqual(await get(db, "SELECT status,error_class FROM notification_delivery_jobs WHERE id=?", [pending.lastID]),
        { status: "pending", error_class: null });
      assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE status='processing' AND processing_lease_until=?", [futureLease])).n, 11);

      await run(db, "DELETE FROM notification_delivery_jobs");
      // Exactly enough eligible rows: evict one, insert one, active backlog remains 10.
      for (let index = 0; index < 10; index += 1) await addJob(db, { userId: 1, eventKey: `enough-${index}` });
      const enough = await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "exactly-enough", eventType: "order_confirmed", title: "T", body: "B", configured: true,
      });
      assert.equal(enough.queued, 1);
      assert.equal(enough.evicted, 1);
      assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE status='expired' AND error_class='queue_backlog'")).n, 1);

      await run(db, "DELETE FROM notification_delivery_jobs");
      for (let index = 0; index < 12; index += 1) await addJob(db, { userId: 1, eventKey: `extra-${index}` });
      const more = await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "more-than-enough", eventType: "order_confirmed", title: "T", body: "B", configured: true,
      });
      assert.equal(more.queued, 1);
      assert.equal(more.evicted, 3);
      assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE status IN ('pending','retrying','processing')")).n, 10);

      await run(db, "DELETE FROM notification_delivery_jobs");
      // Expired rows and non-eligible processing work do not count as eviction candidates.
      for (let index = 0; index < 11; index += 1) {
        await addJob(db, { userId: 1, eventKey: `locked-${index}`, status: "processing", lease: futureLease, worker: "live" });
      }
      await addJob(db, { userId: 1, eventKey: "already-expired", status: "expired" });
      const unchanged = await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "insufficient-eligible", eventType: "order_confirmed", title: "T", body: "B", configured: true,
      });
      assert.equal(unchanged.queued, 0);
      assert.equal(unchanged.evicted, 0);
      assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE status='processing' AND processing_worker='live'")).n, 11);
    });
  } finally {
    await db.closeAsync();
  }
});

test("M22.4 enqueue transaction ownership is isolated from unrelated rollback and preserved for its caller", async () => {
  const db = await freshDatabase("transaction-owner");
  try {
    await addUser(db, 1);
    await addStoredSubscription(db, 1, "transaction-owner-device");

    let announceStarted;
    let releaseOuter;
    const started = new Promise((resolve) => { announceStarted = resolve; });
    const held = new Promise((resolve) => { releaseOuter = resolve; });
    const unrelated = transaction(db, async () => {
      await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('Rollback','rollback-owner@example.test','x','x','customer','active',1)");
      announceStarted();
      await held;
      throw new Error("rollback the unrelated owner transaction");
    });
    await started;
    const independentEnqueue = notificationQueue.enqueueForUser(db, {
      userId: 1, eventKey: "independent-during-transaction", eventType: "order_confirmed", title: "T", body: "B", configured: true,
    });
    releaseOuter();
    await assert.rejects(unrelated, /rollback the unrelated owner transaction/);
    assert.equal((await independentEnqueue).queued, 1);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE event_key='independent-during-transaction'")).n, 1,
      "an independently initiated enqueue waits for, then commits outside, the unrelated rollback");
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM users WHERE email='rollback-owner@example.test'")).n, 0);

    await assert.rejects(transaction(db, async () => {
      await notificationQueue.enqueueForUser(db, {
        userId: 1, eventKey: "caller-owned-rollback", eventType: "order_confirmed", title: "T", body: "B", configured: true,
      });
      // A nested transaction helper reuses the caller's transaction and does not
      // commit it early; the outer throw must roll the enqueue back.
      await transaction(db, () => run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('Nested','nested-owner@example.test','x','x','customer','active',1)"));
      throw new Error("rollback the caller-owned enqueue");
    }), /rollback the caller-owned enqueue/);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE event_key='caller-owned-rollback'")).n, 0);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM users WHERE email='nested-owner@example.test'")).n, 0,
      "a nested helper neither commits nor escapes the outer rollback");

    const concurrent = await Promise.all([0, 1, 2].map((index) => notificationQueue.enqueueForUser(db, {
      userId: 1, eventKey: `parallel-owner-${index}`, eventType: "order_confirmed", title: "T", body: "B", configured: true,
    })));
    assert.deepEqual(concurrent.map((result) => result.queued), [1, 1, 1]);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE event_key LIKE 'parallel-owner-%'")).n, 3);
  } finally {
    await db.closeAsync();
  }
});

test("M22.4 concurrent distinct event fan-out reports exact persisted partial capacity", async () => {
  const db = await freshDatabase("distinct-fanout");
  try {
    await addUser(db, 1);
    await addStoredSubscription(db, 1, "fanout-device-a");
    await addStoredSubscription(db, 1, "fanout-device-b");
    await withEnv({
      PUSH_MAX_OUTSTANDING_JOBS_PER_USER: "4",
      PUSH_MAX_SUBSCRIPTIONS_PER_USER: "10",
      PUSH_NOTIFICATION_MAX_QUEUE_SIZE: "100",
    }, async () => {
      for (let round = 0; round < 20; round += 1) {
        await run(db, "DELETE FROM notification_delivery_jobs");
        for (let index = 0; index < 3; index += 1) {
          await addJob(db, { userId: 1, eventKey: `round-${round}-old-${index}` });
        }
        const results = await Promise.all(["A", "B"].map((suffix) => notificationQueue.enqueueForUser(db, {
          userId: 1, eventKey: `round-${round}-event-${suffix}`, eventType: "order_confirmed", title: "T", body: "B", configured: true,
        })));
        const rows = await all(db, `SELECT event_key,status FROM notification_delivery_jobs
          WHERE event_key IN (?,?) AND status IN ('pending','retrying','processing')`,
        [`round-${round}-event-A`, `round-${round}-event-B`]);
        assert.equal(results.reduce((sum, result) => sum + result.queued, 0), rows.length,
          `round ${round}: reports equal newly persisted work`);
        for (const result of results) {
          if (result.partial) {
            assert.equal(result.reason, "partial_capacity");
            assert.equal(result.skipped, 2 - result.queued);
          } else {
            assert.equal(result.reason, "queued");
            assert.equal(result.queued, 2);
          }
        }
        assert.ok(await outstanding(db, 1) <= 4, `round ${round}: per-user quota holds`);
      }
    });
  } finally {
    await db.closeAsync();
  }
});
