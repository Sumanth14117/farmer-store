"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m22-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m22-notification-test-secret-never-use-in-production";
process.env.DB_FILE = ":memory:";
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.EMAIL_PROVIDER = "test";
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "a".repeat(64);
process.env.ORDER_RATE_LIMIT_MAX = "1000";
delete process.env.PUSH_VAPID_PUBLIC_KEY;
delete process.env.PUSH_VAPID_PRIVATE_KEY;
delete process.env.PUSH_VAPID_SUBJECT;

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { createApp } = require("../index");
const notificationQueue = require("../notificationQueue");
const pushService = require("../pushService");
const { createTestTransport, createWebPushTransport } = require("../pushTransport");
const pushEndpoint = require("../pushEndpoint");

// No test contacts a push service. Every endpoint resolves to a public address
// through this injected resolver.
pushEndpoint.setPushEndpointResolver(async () => [{ address: "142.250.72.14", family: 4 }]);
const { applyPaymentSucceeded, bindProviderPaymentIntent } = require("../orderLifecycle");

const ADDRESS = { name: "M22 Customer", phone: "+91 90000 12345", street: "9 Notify Road", city: "Mysuru", pincode: "570001" };
const SUBSCRIPTION_KEYS = { p256dh: "B".repeat(87), auth: "A".repeat(22) };
let sequence = 0;

// Generated test key material only. It is never used against a real push service.
const TEST_VAPID = require("web-push").generateVAPIDKeys();

function configureVapid() {
  process.env.PUSH_VAPID_PUBLIC_KEY = TEST_VAPID.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = TEST_VAPID.privateKey;
  process.env.PUSH_VAPID_SUBJECT = "mailto:operations@example.test";
  pushService.setTransportState({ configured: true });
  pushService.setWorkerState({ available: true });
}

function clearVapid() {
  delete process.env.PUSH_VAPID_PUBLIC_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  delete process.env.PUSH_VAPID_SUBJECT;
  pushService.setWorkerState({ available: null });
  pushService.setTransportState({ configured: null });
}

async function addSubscription(db, userId, endpointSuffix = "primary") {
  return run(db, `INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,created_at,last_seen_at)
    VALUES(?,?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [userId, `https://fcm.googleapis.com/fcm/send/${endpointSuffix}-${userId}`, `hash-${endpointSuffix}-${userId}`, SUBSCRIPTION_KEYS.p256dh, SUBSCRIPTION_KEYS.auth]);
}

async function enqueue(db, overrides = {}) {
  return notificationQueue.enqueueForUser(db, {
    userId: overrides.userId ?? 1,
    eventKey: overrides.eventKey ?? "order:1:test-event",
    eventType: overrides.eventType ?? "order_confirmed",
    title: overrides.title ?? "Payment confirmed",
    body: overrides.body ?? "Order #1 is confirmed.",
    orderId: overrides.orderId === undefined ? null : overrides.orderId,
    audience: overrides.audience ?? "customer",
    configured: overrides.configured ?? true,
    now: overrides.now ?? new Date(),
    maxAttempts: overrides.maxAttempts,
  });
}

async function freshDatabase(name) {
  const db = database.createDatabase(path.join(root, `${name}.sqlite`));
  await db.ready;
  return db;
}

test("migration 41 adds the durable push queue, is repeatable and rolls back atomically", async () => {
  const db = await freshDatabase("migration");
  try {
    assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 45);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=41")).n, 1);
    const columns = (await all(db, "PRAGMA table_info(notification_delivery_jobs)")).map((column) => column.name);
    for (const column of ["status", "attempts", "next_attempt_at", "expires_at", "processing_lease_until", "error_class"]) {
      assert.ok(columns.includes(column), `notification_delivery_jobs must have ${column}`);
    }
    await database.migrateDatabase(db);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=41")).n, 1, "repeated migration is a no-op");

    // Upgrade from the previous schema (version 40) preserves existing data.
    await run(db, `INSERT INTO users(name,email,password,password_hash,role,status,email_verified)
      VALUES('Kept Customer','kept-m22@example.test','x','x','customer','active',1)`);
    await run(db, "DROP TABLE notification_delivery_jobs");
    await run(db, "DELETE FROM schema_migrations WHERE version=41");
    await database.migrateDatabase(db);
    assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 45);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM users WHERE email='kept-m22@example.test'")).n, 1, "an upgrade preserves existing rows");

    await run(db, "DROP TABLE notification_delivery_jobs");
    await run(db, "DELETE FROM schema_migrations WHERE version=41");
    await run(db, "CREATE TRIGGER block_migration_41 BEFORE INSERT ON schema_migrations WHEN NEW.version=41 BEGIN SELECT RAISE(ABORT,'forced m22 rollback'); END");
    await assert.rejects(database.migrateDatabase(db), /forced m22 rollback/);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='notification_delivery_jobs'")).n, 0);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=41")).n, 0);
    await run(db, "DROP TRIGGER block_migration_41");
    await database.migrateDatabase(db);
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=41")).n, 1);
    assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);
  } finally {
    await db.closeAsync();
  }
});

test("push jobs are idempotent per device and never report delivery when only queued", async () => {
  const db = await freshDatabase("queue");
  clearVapid();
  try {
    await run(db, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified)
      VALUES(1,'Queue User','queue@example.test','x','x','customer','active',1)`);
    await addSubscription(db, 1, "first");
    await addSubscription(db, 1, "second");

    const unconfigured = await pushService.notifyPush(db, {
      userId: 1, eventKey: "order:1:placed", eventType: "order_placed", title: "Order placed", body: "Order #1", orderId: 1,
    });
    assert.deepEqual(unconfigured, { queued: 0, reason: "not_configured" });
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs")).n, 0);

    configureVapid();
    const first = await enqueue(db, { eventKey: "order:1:placed" });
    assert.deepEqual(first, { queued: 2, reason: "queued", evicted: 0 });
    const replay = await enqueue(db, { eventKey: "order:1:placed" });
    assert.deepEqual(replay, { queued: 0, reason: "duplicate", evicted: 0 }, "a replayed event must not queue a second push per device");
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs")).n, 2);
    const rows = await all(db, "SELECT status,attempts,last_error,subscription_id FROM notification_delivery_jobs");
    assert.ok(rows.every((row) => row.status === "pending" && row.attempts === 0 && row.last_error === null));
    assert.ok(rows.every((row) => Number.isSafeInteger(row.subscription_id)));
    const stored = JSON.stringify(await all(db, "SELECT * FROM notification_delivery_jobs"));
    assert.equal(stored.includes(SUBSCRIPTION_KEYS.p256dh), false, "a job must not store the subscription public key");
    assert.equal(stored.includes(SUBSCRIPTION_KEYS.auth), false, "a job must not store the subscription auth secret");
    assert.equal(stored.includes("/fcm/send/"), false, "a job must not store the push endpoint");
  } finally {
    clearVapid();
    await db.closeAsync();
  }
});

test("a worker delivers once, retries transient failures and stops after the attempt limit", async () => {
  const db = await freshDatabase("worker");
  configureVapid();
  try {
    await run(db, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified)
      VALUES(1,'Worker User','worker@example.test','x','x','customer','active',1)`);
    await addSubscription(db, 1, "deliver");
    await enqueue(db, { eventKey: "order:1:deliver", maxAttempts: 5 });

    const transport = createTestTransport();
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "w1" }), true);
    let job = await get(db, "SELECT * FROM notification_delivery_jobs");
    assert.deepEqual([job.status, job.attempts], ["delivered", 1]);
    assert.ok(job.delivered_at, "a delivered job records its delivery timestamp");
    assert.equal(transport.sent.length, 1);
    const payload = JSON.parse(transport.sent[0].payload);
    assert.equal(payload.title, "Payment confirmed");
    assert.equal(payload.url, "/notifications", "a job without an order falls back to the notification centre");
    assert.equal(transport.sent[0].subscription.endpoint.includes("fcm.googleapis.com"), true);
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "w1" }), false, "a delivered job is never sent again");

    await enqueue(db, { eventKey: "order:1:retry", maxAttempts: 3 });
    const flaky = createTestTransport(async () => {
      const error = new Error("provider unavailable");
      error.statusCode = 503;
      throw error;
    });
    assert.equal(await notificationQueue.processOne(db, flaky, { workerId: "w2" }), true);
    job = await get(db, "SELECT * FROM notification_delivery_jobs WHERE event_key='order:1:retry'");
    assert.equal(job.status, "retrying");
    assert.equal(job.error_class, "provider_error");
    assert.ok(job.next_attempt_at > notificationQueue.stamp(new Date(Date.now() - 1000)), "a retry is scheduled in the future");
    assert.equal(job.delivered_at, null, "a failed attempt is never recorded as delivered");

    // Backoff is exponential and bounded.
    assert.equal(notificationQueue.backoffSeconds(1), 30);
    assert.equal(notificationQueue.backoffSeconds(2), 60);
    assert.equal(notificationQueue.backoffSeconds(30), notificationQueue.MAX_BACKOFF_SECONDS);

    await run(db, "UPDATE notification_delivery_jobs SET next_attempt_at=datetime('now','-1 hour') WHERE event_key='order:1:retry'");
    assert.equal(await notificationQueue.processOne(db, createTestTransport(), { workerId: "w3" }), true);
    job = await get(db, "SELECT * FROM notification_delivery_jobs WHERE event_key='order:1:retry'");
    assert.deepEqual([job.status, job.attempts], ["delivered", 2]);

    await enqueue(db, { eventKey: "order:1:exhaust", maxAttempts: 2 });
    const alwaysFails = createTestTransport(async () => {
      const error = new Error("still unavailable");
      error.statusCode = 503;
      throw error;
    });
    await notificationQueue.processOne(db, alwaysFails, { workerId: "w4" });
    await run(db, "UPDATE notification_delivery_jobs SET next_attempt_at=datetime('now','-1 hour') WHERE event_key='order:1:exhaust'");
    await notificationQueue.processOne(db, alwaysFails, { workerId: "w4" });
    job = await get(db, "SELECT * FROM notification_delivery_jobs WHERE event_key='order:1:exhaust'");
    assert.deepEqual([job.status, job.attempts, job.max_attempts], ["failed", 2, 2], "the attempt limit is final");
  } finally {
    clearVapid();
    await db.closeAsync();
  }
});

test("a gone subscription is a permanent failure and never retried", async () => {
  const db = await freshDatabase("gone");
  configureVapid();
  try {
    await run(db, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified)
      VALUES(1,'Gone User','gone@example.test','x','x','customer','active',1)`);
    const subscription = await addSubscription(db, 1, "gone");
    await enqueue(db, { eventKey: "order:1:a" });
    await enqueue(db, { eventKey: "order:1:b" });
    const gone = createTestTransport(async () => {
      const error = new Error("subscription no longer valid");
      error.statusCode = 410;
      throw error;
    });
    await notificationQueue.processOne(db, gone, { workerId: "gone-worker" });
    const jobs = await all(db, "SELECT status,error_class,subscription_id FROM notification_delivery_jobs ORDER BY id");
    assert.deepEqual(jobs[0].status, "failed");
    assert.equal(jobs[0].error_class, "subscription_gone");
    assert.equal(jobs[0].subscription_id, null, "history remains after the device row is removed");
    assert.equal(jobs[1].status, "failed", "other jobs for a dead endpoint are not retried");
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE id=?", [subscription.lastID])).n, 0);
    assert.equal(notificationQueue.classifyPushFailure({ statusCode: 404 }).errorClass, "subscription_gone");
    assert.equal(notificationQueue.classifyPushFailure({ statusCode: 429 }).permanent, false);
    assert.equal(notificationQueue.classifyPushFailure({ code: "PUSH_TIMEOUT" }).errorClass, "timeout");
  } finally {
    clearVapid();
    await db.closeAsync();
  }
});

test("concurrent workers claim one job once and a stale lease is recovered", async () => {
  const db = await freshDatabase("claim");
  configureVapid();
  try {
    await run(db, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified)
      VALUES(1,'Claim User','claim@example.test','x','x','customer','active',1)`);
    await addSubscription(db, 1, "claim");
    await enqueue(db, { eventKey: "order:1:concurrent" });
    let sends = 0;
    const slow = createTestTransport(async () => {
      sends += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { statusCode: 201 };
    });
    const results = await Promise.all([
      notificationQueue.processOne(db, slow, { workerId: "worker-a" }),
      notificationQueue.processOne(db, slow, { workerId: "worker-b" }),
    ]);
    assert.equal(sends, 1, "two workers must not send the same job");
    assert.equal(results.filter(Boolean).length, 1);
    const job = await get(db, "SELECT status,attempts FROM notification_delivery_jobs");
    assert.deepEqual([job.status, job.attempts], ["delivered", 1]);

    await enqueue(db, { eventKey: "order:1:stale" });
    await run(db, `UPDATE notification_delivery_jobs SET status='processing',attempts=1,
      processing_worker='crashed-worker',processing_lease_until=datetime('now','-10 minutes')
      WHERE event_key='order:1:stale'`);
    const afterRestart = createTestTransport();
    assert.equal(await notificationQueue.processOne(db, afterRestart, { workerId: "restarted" }), true);
    const recovered = await get(db, "SELECT status,attempts,processing_worker FROM notification_delivery_jobs WHERE event_key='order:1:stale'");
    assert.deepEqual([recovered.status, recovered.attempts, recovered.processing_worker], ["delivered", 2, null]);
    assert.equal(afterRestart.sent.length, 1, "a crashed worker does not strand the job");

    await enqueue(db, { eventKey: "order:1:expired" });
    await run(db, "UPDATE notification_delivery_jobs SET expires_at=datetime('now','-1 minute') WHERE event_key='order:1:expired'");
    const expiring = createTestTransport();
    await notificationQueue.processOne(db, expiring, { workerId: "expiry" });
    assert.equal((await get(db, "SELECT status FROM notification_delivery_jobs WHERE event_key='order:1:expired'")).status, "expired");
    assert.equal(expiring.sent.length, 0, "an expired job is never sent");

    await enqueue(db, { eventKey: "order:1:unconfigured" });
    clearVapid();
    await notificationQueue.processOne(db, createWebPushTransport(), { workerId: "unconfigured" });
    const unconfigured = await get(db, "SELECT status,error_class FROM notification_delivery_jobs WHERE event_key='order:1:unconfigured'");
    assert.deepEqual([unconfigured.status, unconfigured.error_class], ["expired", "not_configured"]);
  } finally {
    clearVapid();
    await db.closeAsync();
  }
});

async function harness(t) {
  const directory = fs.mkdtempSync(path.join(root, "case-"));
  const db = database.createDatabase(path.join(directory, "m22.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const api = {
    db,
    close: () => new Promise((resolve) => server.close(resolve)),
    async request(url, { token, method = "GET", body, headers = {} } = {}) {
      const requestHeaders = { ...headers };
      if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
      if (token) requestHeaders.Authorization = `Bearer ${token}`;
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, data: response.status === 204 ? null : await response.json().catch(() => null) };
    },
  };
  t.after(async () => {
    await api.close();
    await db.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return api;
}

async function signup(api, name, role = "customer") {
  sequence += 1;
  const response = await api.request("/auth/signup", {
    method: "POST",
    body: { name, email: `m22-${sequence}-${Date.now()}@example.test`, password: "m22-order-password-123" },
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const userId = response.data.user.id;
  await run(api.db, "UPDATE users SET email_verified=1,role=?,is_admin=? WHERE id=?", [role, role === "admin" ? 1 : 0, userId]);
  if (role === "farmer") {
    await run(api.db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)",
      [userId, `${name} Farm`, name]);
  }
  return response.data;
}

async function product(db, farmerId, name) {
  const category = await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,updated_at)
    VALUES(?,?,?,'',10,1000,'kg','kg',5,0,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), category.id]);
  return result.lastID;
}

async function pay(db, orderId, amountMinor) {
  await run(db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('m22-test','M22 test provider',1)");
  const intentId = `intent_m22_${orderId}`;
  const paymentRef = `payment_m22_${orderId}`;
  await bindProviderPaymentIntent(db, { orderId, provider: "m22-test", providerPaymentIntentId: intentId, providerPaymentReference: paymentRef });
  return applyPaymentSucceeded(db, {
    orderId,
    provider: "m22-test",
    providerEventId: `capture_m22_${orderId}`,
    amountMinor,
    currency: "INR",
    providerPaymentIntentId: intentId,
    providerPaymentReference: paymentRef,
    verifiedAt: new Date().toISOString(),
  });
}

test("order lifecycle queues pushes transactionally, tracks farmer history and exposes no subscription secrets", async (t) => {
  configureVapid();
  t.after(clearVapid);
  const api = await harness(t);
  const customer = await signup(api, "M22 Customer");
  const otherCustomer = await signup(api, "M22 Other Customer");
  const farmerA = await signup(api, "M22 Farmer A", "farmer");
  const farmerB = await signup(api, "M22 Farmer B", "farmer");
  const admin = await signup(api, "M22 Admin", "admin");
  await addSubscription(api.db, customer.user.id, "customer-device");
  await addSubscription(api.db, farmerA.user.id, "farmer-a-device");
  const productA = await product(api.db, farmerA.user.id, "M22 carrots");
  const productB = await product(api.db, farmerB.user.id, "M22 potatoes");

  const checkout = await api.request("/orders", {
    token: customer.accessToken,
    method: "POST",
    body: { items: [{ productId: productA, quantity: 1 }, { productId: productB, quantity: 1 }], address: ADDRESS },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.data));
  const orderId = checkout.data.order.id;
  const placedJob = await get(api.db, "SELECT status FROM notification_delivery_jobs WHERE user_id=? AND event_key=?", [customer.user.id, `order:${orderId}:placed`]);
  assert.equal(placedJob?.status, "pending", "order placement is queued in the same transaction as the in-app notification");

  assert.equal((await pay(api.db, orderId, 2000)).outcome, "applied");
  const confirmedJobs = await all(api.db, "SELECT user_id,audience FROM notification_delivery_jobs WHERE event_key=? ORDER BY user_id", [`order:${orderId}:payment-confirmed`]);
  assert.ok(confirmedJobs.some((job) => job.user_id === customer.user.id && job.audience === "customer"));
  const fulfillmentJob = await all(api.db, `SELECT audience,link_path FROM notification_delivery_jobs
    WHERE user_id=? AND event_type='fulfillment_confirmed'`, [farmerA.user.id]);
  assert.deepEqual(fulfillmentJob.map((job) => job.audience), ["farmer"], "a farmer audience is explicit, not client supplied");
  assert.deepEqual(fulfillmentJob.map((job) => job.link_path), ["/farmer/orders"], "a farmer push opens the farmer order queue");
  const customerJob = await get(api.db, `SELECT link_path FROM notification_delivery_jobs
    WHERE user_id=? AND event_type='order_placed' ORDER BY id LIMIT 1`, [customer.user.id]);
  assert.equal(customerJob.link_path, `/orders/${orderId}`, "a customer push opens the tracked order");

  const fulfillments = await all(api.db, "SELECT * FROM order_fulfillments WHERE order_id=? ORDER BY farmer_user_id", [orderId]);
  const fulfillmentA = fulfillments.find((entry) => entry.farmer_user_id === farmerA.user.id);
  const fulfillmentB = fulfillments.find((entry) => entry.farmer_user_id === farmerB.user.id);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentA.id}/accept`, { token: farmerA.accessToken, method: "POST" })).status, 200);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentA.id}/status`, {
    token: farmerA.accessToken, method: "POST", body: { status: "processing" },
  })).status, 200);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentA.id}/status`, {
    token: farmerB.accessToken, method: "POST", body: { status: "packed" },
  })).status, 404, "another farmer cannot change this fulfillment");

  const farmerList = await api.request("/farmer/orders", { token: farmerA.accessToken });
  assert.equal(farmerList.status, 200);
  const farmOrder = farmerList.data.orders.find((entry) => entry.fulfillment.id === fulfillmentA.id);
  assert.ok(farmOrder.statusEvents.length >= 3, "the farmer sees a timestamped status history for the own fulfillment");
  assert.ok(farmOrder.statusEvents.every((event) => event.createdAt && event.eventType));
  const otherFarmerList = await api.request("/farmer/orders", { token: farmerB.accessToken });
  assert.equal(JSON.stringify(otherFarmerList.data).includes("M22 carrots"), false);

  const tracking = await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(tracking.status, 200);
  assert.ok(tracking.data.events.some((event) => event.event_type === "order_placed"));
  assert.ok(tracking.data.events.some((event) => event.event_type === "processing_started" && event.fulfillment_id === fulfillmentA.id));
  assert.equal((await api.request(`/order-tracking/orders/${orderId}`, { token: otherCustomer.accessToken })).status, 404);
  assert.equal((await api.request("/farmer/orders", { token: customer.accessToken })).status, 403);

  // Admin oversight: search, detail, authorization and no secret disclosure.
  assert.equal((await api.request("/admin/order-oversight/orders")).status, 401);
  assert.equal((await api.request("/admin/order-oversight/orders", { token: customer.accessToken })).status, 403);
  const search = await api.request(`/admin/order-oversight/orders?q=${orderId}`, { token: admin.accessToken });
  assert.equal(search.status, 200);
  assert.equal(search.data.orders.length, 1);
  assert.equal(search.data.orders[0].id, orderId);
  assert.ok(search.data.orders[0].failed_notification_count >= 0);
  assert.equal((await api.request("/admin/order-oversight/orders?status=not_a_status", { token: admin.accessToken })).status, 400);
  const detail = await api.request(`/admin/order-oversight/orders/${orderId}`, { token: admin.accessToken });
  assert.equal(detail.status, 200);
  assert.ok(detail.data.notificationDeliveries.length > 0);
  assert.equal(detail.data.pushConfigured, true);
  assert.equal(detail.data.pushStatus.vapidStatus, "ready", "the admin view reports the VAPID state");
  assert.equal(detail.data.events.some((event) => event.actorRole === "farmer"), true);
  const detailJson = JSON.stringify(detail.data);
  assert.equal(detailJson.includes(SUBSCRIPTION_KEYS.p256dh), false);
  assert.equal(detailJson.includes(SUBSCRIPTION_KEYS.auth), false);
  assert.equal(detailJson.includes("/fcm/send/"), false);
  const deliveries = await api.request("/admin/order-oversight/notifications", { token: admin.accessToken });
  assert.equal(deliveries.status, 200);
  assert.equal(JSON.stringify(deliveries.data).includes("/fcm/send/"), false);
  assert.ok(deliveries.data.summary.pending >= 1);
  assert.equal((await api.request("/admin/order-oversight/notifications", { token: farmerA.accessToken })).status, 403);

  // The customer notification list stays usable and ownership-scoped.
  const notifications = await api.request("/notifications", { token: customer.accessToken });
  assert.equal(notifications.status, 200);
  const placed = notifications.data.notifications.find((entry) => entry.event_type === "order_placed");
  assert.ok(placed);
  assert.equal((await api.request(`/notifications/${placed.id}/read`, { token: otherCustomer.accessToken, method: "PATCH" })).status, 404);
  assert.equal((await api.request(`/notifications/${placed.id}/read`, { token: customer.accessToken, method: "PATCH" })).status, 200);

  // A real worker delivers queued jobs through the injected transport only.
  const transport = createTestTransport();
  for (let index = 0; index < 20; index += 1) {
    const processed = await notificationQueue.processOne(api.db, transport, { workerId: "api-worker" });
    if (!processed) break;
  }
  assert.ok(transport.sent.length > 0, "queued jobs are delivered by the worker");
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE status='pending'")).n, 0);
  assert.ok((await get(api.db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs WHERE status='delivered'")).n >= transport.sent.length);
});

test("admin retry is authorized, audited, refuses a non-failed job and refuses when push is unconfigured", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "Retry Customer");
  const admin = await signup(api, "Retry Admin", "admin");
  const farmer = await signup(api, "Retry Farmer", "farmer");
  const productId = await product(api.db, farmer.user.id, "M22 retry beans");
  clearVapid();
  const checkout = await api.request("/orders", {
    token: customer.accessToken, method: "POST",
    body: { items: [{ productId, quantity: 1 }], address: ADDRESS },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.data));
  const orderId = checkout.data.order.id;
  const subscription = await addSubscription(api.db, customer.user.id, "retry-device");
  const job = await run(api.db, `INSERT INTO notification_delivery_jobs
    (user_id,order_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,
     next_attempt_at,expires_at,last_error,error_class,last_attempt_at,created_at,updated_at)
    VALUES(?,?,?,?,?,'customer','Order update','A push could not be sent.','failed',4,4,
      CURRENT_TIMESTAMP,datetime('now','+1 day'),'provider unavailable','provider_error',CURRENT_TIMESTAMP,
      CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  [customer.user.id, orderId, subscription.lastID, `order:${orderId}:manual-failure`, "delivered"]);
  const path = `/admin/order-oversight/notifications/${job.lastID}/retry`;

  assert.equal((await api.request(path, { token: customer.accessToken, method: "POST", body: {} })).status, 403);
  assert.equal((await api.request(path, { token: admin.accessToken, method: "POST", body: {} })).status, 409, "push is unconfigured");
  assert.equal((await get(api.db, "SELECT status FROM notification_delivery_jobs WHERE id=?", [job.lastID])).status, "failed");

  configureVapid();
  pushService.setTransportState({ configured: true });
  pushService.setWorkerState({ available: false, reason: "worker_disabled" });
  t.after(clearVapid);
  const unavailable = await api.request(path, { token: admin.accessToken, method: "POST", body: {} });
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.data.code, "PUSH_DELIVERY_UNAVAILABLE");
  assert.equal(unavailable.data.reason, "worker_disabled");
  assert.equal((await get(api.db, "SELECT status FROM notification_delivery_jobs WHERE id=?", [job.lastID])).status, "failed");

  pushService.setWorkerState({ available: true });
  const retried = await api.request(path, { token: admin.accessToken, method: "POST", body: {} });
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  const queued = await get(api.db, "SELECT status,attempts,last_error FROM notification_delivery_jobs WHERE id=?", [job.lastID]);
  assert.deepEqual([queued.status, queued.attempts, queued.last_error], ["pending", 0, null]);
  const audit = await get(api.db, "SELECT action,entity_type,entity_id,actor_user_id FROM admin_activity_events WHERE action='notification.job_retried'");
  assert.deepEqual([audit.entity_type, audit.entity_id, audit.actor_user_id], ["notification_job", String(job.lastID), admin.user.id]);
  assert.equal((await api.request(path, { token: admin.accessToken, method: "POST", body: {} })).status, 409, "a pending job cannot be retried again");

  const delivered = await notificationQueue.processOne(api.db, createTestTransport(), { workerId: "retry-worker" });
  assert.equal(delivered, true);
  assert.equal((await get(api.db, "SELECT status FROM notification_delivery_jobs WHERE id=?", [job.lastID])).status, "delivered");
  // A retry cannot revive a job whose original TTL has passed. The rejection is
  // audited and the job keeps its terminal state.
  const expiredJob = await run(api.db, `INSERT INTO notification_delivery_jobs
    (user_id,order_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,
     next_attempt_at,expires_at,last_error,error_class,created_at,updated_at)
    VALUES(?,?,?,?,'delivered','customer','Order update','A push could not be sent.','failed',4,4,
      CURRENT_TIMESTAMP,datetime('now','-1 hour'),'provider unavailable','provider_error',
      CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  [customer.user.id, orderId, subscription.lastID, `order:${orderId}:expired-failure`]);
  const expiredPath = `/admin/order-oversight/notifications/${expiredJob.lastID}/retry`;
  pushService.setWorkerState({ available: false, reason: "worker_disabled" });
  const expiredRetry = await api.request(expiredPath, { token: admin.accessToken, method: "POST", body: {} });
  assert.equal(expiredRetry.status, 409);
  assert.equal(expiredRetry.data.code, "NOTIFICATION_EXPIRED");
  assert.match(expiredRetry.data.error, /expired and cannot be retried/);
  assert.equal((await get(api.db, "SELECT status,attempts FROM notification_delivery_jobs WHERE id=?", [expiredJob.lastID])).status, "failed");
  const rejection = await get(api.db, `SELECT action,entity_id,actor_user_id FROM admin_activity_events
    WHERE action='notification.job_retry_rejected'`);
  assert.deepEqual([rejection.entity_id, rejection.actor_user_id], [String(expiredJob.lastID), admin.user.id]);
  pushService.setWorkerState({ available: true });

  // A revoked device cannot be revived by a retry: the job has no live
  // subscription once the device row is removed.
  const revokedDevice = await addSubscription(api.db, customer.user.id, "revoked-device");
  const revokedJob = await run(api.db, `INSERT INTO notification_delivery_jobs
    (user_id,order_id,subscription_id,event_key,event_type,audience,title,body,status,attempts,max_attempts,
     next_attempt_at,expires_at,last_error,error_class,created_at,updated_at)
    VALUES(?,?,?,?,'order_confirmed','customer','Order update','A push could not be sent.','failed',1,4,
      CURRENT_TIMESTAMP,datetime('now','+1 day'),'endpoint rejected','endpoint_rejected',
      CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  [customer.user.id, orderId, revokedDevice.lastID, `order:${orderId}:revoked-device`]);
  await run(api.db, "DELETE FROM push_subscriptions WHERE id=?", [revokedDevice.lastID]);
  const revokedRetry = await api.request(`/admin/order-oversight/notifications/${revokedJob.lastID}/retry`, {
    token: admin.accessToken, method: "POST", body: {},
  });
  assert.equal(revokedRetry.status, 409, "a retry cannot revive a revoked device");
  assert.match(revokedRetry.data.error, /no longer registered/);
  assert.equal((await get(api.db, "SELECT status FROM notification_delivery_jobs WHERE id=?", [revokedJob.lastID])).status, "failed");

  // Notification delivery never changes payment, inventory or refund state.
  assert.equal((await get(api.db, "SELECT payment_status FROM orders WHERE id=?", [orderId])).payment_status, "pending");
  assert.equal((await get(api.db, "SELECT quantity FROM products WHERE id=?", [productId])).quantity, 4);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_refund_requests WHERE order_id=?", [orderId])).n, 0);
});
