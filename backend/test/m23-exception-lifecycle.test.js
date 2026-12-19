"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m2361-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
  ORDER_ADDRESS_ENCRYPTION_KEY_V1: "dd".repeat(32),
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "true",
  JWT_SECRET: "m2361-lifecycle-test-secret-never-use-in-production",
  DB_FILE: ":memory:",
  ENV_FILE: path.join(tempRoot, "absent.env"),
  DELIVERY_LOCATION_ENCRYPTION_KEY: "c".repeat(64),
  DELIVERY_ETA_PREP_MIN_MINUTES: "10",
  DELIVERY_ETA_PREP_MAX_MINUTES: "240",
  DELIVERY_ETA_SPEED_MIN_KMH: "20",
  DELIVERY_ETA_SPEED_MAX_KMH: "40",
  DELIVERY_ETA_ROAD_FACTOR: "1.5",
  DELIVERY_ETA_BUFFER_MINUTES: "15",
  DELIVERY_ETA_ROUNDING_MINUTES: "15",
  DELIVERY_ETA_MODEL_VERSION: "m2361-lifecycle-v1",
  ORDER_RATE_LIMIT_MAX: "1000",
});
delete process.env.PUSH_VAPID_PUBLIC_KEY;
delete process.env.PUSH_VAPID_PRIVATE_KEY;
delete process.env.PUSH_VAPID_SUBJECT;

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { createApp } = require("../index");
const { applyPaymentSucceeded, bindProviderPaymentIntent } = require("../orderLifecycle");
const { recordOrderEvent } = require("../orderTrackingService");
const { appendExceptionEvent, exceptionEventKey } = require("../deliveryExceptionService");
const pushService = require("../pushService");
let userSequence = 0;

async function createHarness(t, { push = false } = {}) {
  const directory = fs.mkdtempSync(path.join(tempRoot, "case-"));
  const db = database.createDatabase(path.join(directory, "test.sqlite"));
  await db.ready;
  if (push) {
    const vapid = require("web-push").generateVAPIDKeys();
    process.env.PUSH_VAPID_PUBLIC_KEY = vapid.publicKey;
    process.env.PUSH_VAPID_PRIVATE_KEY = vapid.privateKey;
    process.env.PUSH_VAPID_SUBJECT = "mailto:operations@example.test";
    pushService.setTransportState({ configured: true });
    pushService.setWorkerState({ available: true });
  }
  const app = createApp({ database: db, secret: process.env.JWT_SECRET });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const api = {
    db,
    close: () => new Promise((resolve) => server.close(resolve)),
    async request(url, { token, method = "GET", body, headers = {} } = {}) {
      const requestHeaders = { ...headers };
      if (token) requestHeaders.Authorization = `Bearer ${token}`;
      if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, {
        method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, headers: response.headers, data: response.status === 204 ? null : await response.json().catch(() => null) };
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
  userSequence += 1;
  const response = await api.request("/auth/signup", {
    method: "POST",
    body: { name, email: `m2361-${userSequence}-${Date.now()}@example.test`, password: "m2361-password-123" },
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const userId = response.data.user.id;
  await run(api.db, "UPDATE users SET email_verified=1,role=?,is_admin=? WHERE id=?",
    [role, role === "admin" ? 1 : 0, userId]);
  if (role === "farmer") await run(api.db,
    "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)",
    [userId, `${name} Farm`, name]);
  return { ...response.data, userId };
}

async function productForFarmer(db, farmerId, name) {
  const categoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const inserted = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,updated_at)
    VALUES(?, ?,?, 'lifecycle test',10,1000,'kg','kg',50,0,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), categoryId]);
  return inserted.lastID;
}

async function configurePincodeFarmer(api, token) {
  const response = await api.request("/farmer/delivery-settings", {
    token, method: "PATCH", body: {
      deliveryEnabled: true, pickupEnabled: true, coverageMode: "pincode", radiusMeters: null,
      supportedPinCodes: ["570001"], serviceLatitude: 12.31, serviceLongitude: 77.5,
      preparationMinMinutes: 20, preparationMaxMinutes: 40, pickupAddress: "Private Farm Gate",
      pickupInstructions: "Call on arrival", deliveryLocationConsent: true,
    },
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
}

const ADDRESS = {
  name: "M23.6.1 Customer", phone: "9876543210", street: "61 Lifecycle Road",
  city: "Mysuru", pincode: "570001", latitude: 12.32, longitude: 77.51,
};

let orderSequence = 0;
async function placePaidOrder(api, { customerToken, farmerId, productId }) {
  orderSequence += 1;
  const checkout = await api.request("/orders", {
    token: customerToken, method: "POST",
    headers: { "Idempotency-Key": `m2361-order-${orderSequence}-${Date.now()}` },
    body: { items: [{ productId, quantity: 1 }], address: ADDRESS, deliveryChoices: { [String(productId)]: "delivery" } },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.data));
  const orderId = checkout.data.order.id;
  const order = await get(api.db, "SELECT total FROM orders WHERE id=?", [orderId]);
  await run(api.db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('m2361','M23.6.1 test',1)");
  const intent = `m2361-intent-${orderId}`, reference = `m2361-payment-${orderId}`;
  await bindProviderPaymentIntent(api.db, { orderId, provider: "m2361", providerPaymentIntentId: intent, providerPaymentReference: reference });
  const payment = await applyPaymentSucceeded(api.db, {
    orderId, provider: "m2361", providerEventId: `m2361-capture-${orderId}`,
    amountMinor: Math.round(Number(order.total) * 100), currency: "INR", providerPaymentIntentId: intent,
    providerPaymentReference: reference, verifiedAt: new Date().toISOString(),
  });
  assert.equal(payment.outcome, "applied");
  const fulfillment = await get(api.db, "SELECT id FROM order_fulfillments WHERE order_id=? AND farmer_user_id=?", [orderId, farmerId]);
  assert.ok(fulfillment);
  return { orderId, fulfillmentId: fulfillment.id };
}

async function publishEta(api, adminToken, fulfillmentId, earliestHours, latestHours, reason) {
  const response = await api.request(`/admin/order-requests/fulfillments/${fulfillmentId}/delivery-eta`, {
    token: adminToken, method: "PATCH", body: {
      earliestAt: new Date(Date.now() + earliestHours * 3600000).toISOString(),
      latestAt: new Date(Date.now() + latestHours * 3600000).toISOString(),
      reason,
    },
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
}

async function openException(api, adminToken, fulfillmentId, reason = "Customer could not be reached") {
  return api.request(`/admin/order-requests/fulfillments/${fulfillmentId}/delivery-exceptions`, {
    token: adminToken, method: "POST", body: { reason },
  });
}

function resolveException(api, adminToken, id, resolution, extras = {}) {
  return api.request(`/admin/order-requests/delivery-exceptions/${id}/resolve`, {
    token: adminToken, method: "PATCH", body: { resolution, ...extras },
  });
}

function reopenException(api, adminToken, id, reason = "Customer reports the parcel never arrived") {
  return api.request(`/admin/order-requests/delivery-exceptions/${id}/reopen`, {
    token: adminToken, method: "POST", body: { reason },
  });
}

async function trackingEtaState(api, customerToken, orderId) {
  const tracking = await api.request(`/order-tracking/orders/${orderId}`, { token: customerToken });
  assert.equal(tracking.status, 200, JSON.stringify(tracking.data));
  return tracking.data.fulfillments[0].delivery;
}

function notificationCount(db, userId, eventType) {
  return get(db, "SELECT COUNT(*) AS n FROM user_notifications WHERE user_id=? AND event_type=?", [userId, eventType])
    .then((row) => Number(row.n));
}

test("open → resolve → reopen → resolve keeps two auditable cycles, notifies each cycle and keeps the older ETA stale", async (t) => {
  const api = await createHarness(t, { push: true });
  const customer = await signup(api, "M2361 Customer");
  const farmer = await signup(api, "M2361 Farmer", "farmer");
  const admin = await signup(api, "M2361 Admin", "admin");
  await configurePincodeFarmer(api, farmer.accessToken);
  await run(api.db, `INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth)
    VALUES(?,?,?,?,?)`, [customer.userId, "https://push.example.test/device-1", "m2361-customer-device-1", "B".repeat(87), "A".repeat(22)]);
  const product = await productForFarmer(api.db, farmer.userId, "M2361 Pumpkin");
  const { orderId, fulfillmentId } = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmer.userId, productId: product });

  await publishEta(api, admin.accessToken, fulfillmentId, 2, 3, "First reviewed delivery window");
  assert.equal((await trackingEtaState(api, customer.accessToken, orderId)).etaState, "current");

  const opened = await openException(api, admin.accessToken, fulfillmentId);
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  const exceptionId = opened.data.exception.id;
  assert.equal(opened.data.exception.lifecycle_cycle, 1);
  assert.equal((await trackingEtaState(api, customer.accessToken, orderId)).etaState, "stale");

  const firstResolution = await resolveException(api, admin.accessToken, exceptionId, "Customer confirmed the first window");
  assert.equal(firstResolution.status, 200, JSON.stringify(firstResolution.data));
  let eta = await trackingEtaState(api, customer.accessToken, orderId);
  assert.equal(eta.etaState, "stale");
  assert.equal(eta.etaStaleReason, "delivery_exception");

  await publishEta(api, admin.accessToken, fulfillmentId, 4, 5, "Second reviewed delivery window");
  assert.equal((await trackingEtaState(api, customer.accessToken, orderId)).etaState, "current");
  const etaBeforeReopen = await get(api.db, "SELECT earliest_at,latest_at,updated_at FROM order_fulfillment_eta WHERE fulfillment_id=?", [fulfillmentId]);

  const reopened = await reopenException(api, admin.accessToken, exceptionId);
  assert.equal(reopened.status, 200, JSON.stringify(reopened.data));
  assert.equal(reopened.data.exception.status, "open");
  assert.equal(reopened.data.exception.lifecycle_cycle, 2);
  assert.equal(reopened.data.exception.acknowledged_at, null);
  assert.equal(reopened.data.exception.resolution, null);
  eta = await trackingEtaState(api, customer.accessToken, orderId);
  assert.equal(eta.etaState, "stale");
  assert.equal(eta.etaStaleReason, "delivery_exception");

  const secondResolution = await resolveException(api, admin.accessToken, exceptionId, "Second resolution after investigation");
  assert.equal(secondResolution.status, 200, JSON.stringify(secondResolution.data));
  assert.equal(secondResolution.data.exception.status, "resolved");
  assert.equal(secondResolution.data.exception.lifecycle_cycle, 2);
  eta = await trackingEtaState(api, customer.accessToken, orderId);
  assert.equal(eta.etaState, "stale", "a pre-reopen estimate must not become current again");
  assert.equal(eta.etaStaleReason, "delivery_exception");
  assert.deepEqual(
    await get(api.db, "SELECT earliest_at,latest_at,updated_at FROM order_fulfillment_eta WHERE fulfillment_id=?", [fulfillmentId]),
    etaBeforeReopen,
    "exception actions never mutate the ETA row",
  );

  const actions = await all(api.db, "SELECT action,lifecycle_cycle,note FROM order_delivery_exception_events WHERE exception_id=? ORDER BY id", [exceptionId]);
  assert.deepEqual(actions.map((row) => [row.action, row.lifecycle_cycle]), [["opened", 1], ["resolved", 1], ["reopened", 2], ["resolved", 2]]);
  assert.equal(actions[1].note, "Customer confirmed the first window");
  assert.equal(actions[3].note, "Second resolution after investigation");

  const resolveEvents = await all(api.db, "SELECT event_key,details_json FROM order_status_events WHERE fulfillment_id=? AND event_type='delivery_exception_resolved' ORDER BY id", [fulfillmentId]);
  assert.equal(resolveEvents.length, 2, "each cycle writes its own order event");
  assert.equal(resolveEvents[0].event_key, exceptionEventKey(exceptionId, 1, "resolved"));
  assert.equal(resolveEvents[1].event_key, exceptionEventKey(exceptionId, 2, "resolved"));

  assert.equal(await notificationCount(api.db, customer.userId, "delivery_exception_resolved"), 2, "the customer is notified in both cycles");
  assert.equal(await notificationCount(api.db, farmer.userId, "delivery_exception_resolved"), 2, "the responsible farmer is notified in both cycles");
  const pushJobs = await all(api.db, "SELECT event_key FROM notification_delivery_jobs WHERE event_type='delivery_exception_resolved' AND user_id=? ORDER BY id", [customer.userId]);
  assert.equal(pushJobs.length, 2, "one durable push job per cycle");
  assert.deepEqual(pushJobs.map((row) => row.event_key), [exceptionEventKey(exceptionId, 1, "resolved"), exceptionEventKey(exceptionId, 2, "resolved")]);

  const countsBeforeReplay = {
    audit: (await get(api.db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events")).n,
    events: (await get(api.db, "SELECT COUNT(*) AS n FROM order_status_events")).n,
    notifications: (await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications")).n,
    jobs: (await get(api.db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs")).n,
  };
  const replay = await resolveException(api, admin.accessToken, exceptionId, "Second resolution after investigation");
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.deepEqual({
    audit: (await get(api.db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events")).n,
    events: (await get(api.db, "SELECT COUNT(*) AS n FROM order_status_events")).n,
    notifications: (await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications")).n,
    jobs: (await get(api.db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs")).n,
  }, countsBeforeReplay, "a repeated resolution never duplicates any side effect");

  await publishEta(api, admin.accessToken, fulfillmentId, 6, 7, "Window after the second resolution");
  assert.equal((await trackingEtaState(api, customer.accessToken, orderId)).etaState, "current", "a new ETA after resolution can be current");

  const readsBefore = {
    audit: (await get(api.db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events")).n,
    notifications: (await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications")).n,
    eta: (await get(api.db, "SELECT earliest_at,latest_at,updated_at FROM order_fulfillment_eta WHERE fulfillment_id=?", [fulfillmentId])),
  };
  assert.equal((await api.request("/admin/order-requests/delivery-exceptions?state=all", { token: admin.accessToken })).status, 200);
  assert.equal((await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}`, { token: admin.accessToken })).status, 200);
  assert.equal((await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken })).status, 200);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events")).n, readsBefore.audit);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications")).n, readsBefore.notifications);
  assert.deepEqual(await get(api.db, "SELECT earliest_at,latest_at,updated_at FROM order_fulfillment_eta WHERE fulfillment_id=?", [fulfillmentId]), readsBefore.eta);
});

test("later cycles keep working and only the current responsible farmer is notified", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M2361 Cycle Customer");
  const farmerA = await signup(api, "M2361 Cycle Farmer A", "farmer");
  const farmerB = await signup(api, "M2361 Cycle Farmer B", "farmer");
  const admin = await signup(api, "M2361 Cycle Admin", "admin");
  for (const farmer of [farmerA, farmerB]) await configurePincodeFarmer(api, farmer.accessToken);
  const product = await productForFarmer(api.db, farmerA.userId, "M2361 Cycle Pumpkin");
  const { fulfillmentId } = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmerA.userId, productId: product });

  const opened = await openException(api, admin.accessToken, fulfillmentId);
  const exceptionId = opened.data.exception.id;
  assert.equal((await resolveException(api, admin.accessToken, exceptionId, "Cycle 1 resolution")).status, 200);
  assert.equal((await reopenException(api, admin.accessToken, exceptionId)).status, 200);

  const acknowledged = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/acknowledge`, {
    token: admin.accessToken, method: "POST", body: { note: "Cycle 2 investigation" },
  });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.data));
  assert.equal(acknowledged.data.exception.lifecycle_cycle, 2);
  assert.equal((await resolveException(api, admin.accessToken, exceptionId, "Cycle 2 resolution")).status, 200);

  const reassignment = await api.request(`/admin/order-requests/fulfillments/${fulfillmentId}/responsibility`, {
    token: admin.accessToken, method: "PATCH",
    body: { farmerUserId: farmerB.userId, expectedCurrentFarmerUserId: farmerA.userId, reason: "Farmer A cannot continue this delivery" },
  });
  assert.equal(reassignment.status, 201, JSON.stringify(reassignment.data));

  assert.equal((await reopenException(api, admin.accessToken, exceptionId)).status, 200);
  const thirdAcknowledgement = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/acknowledge`, {
    token: admin.accessToken, method: "POST", body: { note: "Cycle 3 investigation" },
  });
  assert.equal(thirdAcknowledgement.status, 200, JSON.stringify(thirdAcknowledgement.data));
  assert.equal(thirdAcknowledgement.data.exception.lifecycle_cycle, 3);
  assert.equal((await resolveException(api, admin.accessToken, exceptionId, "Cycle 3 resolution")).status, 200);

  const actions = await all(api.db, "SELECT action,lifecycle_cycle FROM order_delivery_exception_events WHERE exception_id=? ORDER BY id", [exceptionId]);
  assert.deepEqual(actions.map((row) => [row.action, row.lifecycle_cycle]), [
    ["opened", 1], ["resolved", 1], ["reopened", 2], ["acknowledged", 2],
    ["resolved", 2], ["reopened", 3], ["acknowledged", 3], ["resolved", 3],
  ]);
  assert.equal((await get(api.db, "SELECT lifecycle_cycle FROM order_delivery_exceptions WHERE id=?", [exceptionId])).lifecycle_cycle, 3);

  assert.equal(await notificationCount(api.db, customer.userId, "delivery_exception_resolved"), 3);
  assert.equal(await notificationCount(api.db, farmerA.userId, "delivery_exception_resolved"), 2, "the former farmer keeps only the cycles before reassignment");
  assert.equal(await notificationCount(api.db, farmerB.userId, "delivery_exception_resolved"), 1, "the new responsible farmer receives cycle 3");

  const formerFarmerOrders = await api.request("/farmer/orders", { token: farmerA.accessToken });
  assert.equal(formerFarmerOrders.data.orders.length, 0);
  const detail = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}`, { token: admin.accessToken });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.exception.lifecycleCycle, 3);
  assert.deepEqual(detail.data.actionHistory.map((entry) => entry.lifecycleCycle), [1, 1, 2, 2, 2, 3, 3, 3]);
});

test("recordOrderEvent and appendExceptionEvent reject conflicting or invalid writes", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M2361 Strict Customer");
  const farmer = await signup(api, "M2361 Strict Farmer", "farmer");
  const admin = await signup(api, "M2361 Strict Admin", "admin");
  await configurePincodeFarmer(api, farmer.accessToken);
  const product = await productForFarmer(api.db, farmer.userId, "M2361 Strict Pumpkin");
  const { orderId, fulfillmentId } = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmer.userId, productId: product });

  const key = `m2361-strict:${orderId}`;
  const baseEvent = {
    eventKey: key, orderId, fulfillmentId, actorUserId: admin.userId, actorRole: "admin",
    eventType: "delivery_eta_updated", details: { approximate: true }, recipients: [customer.userId],
  };
  const notificationsBefore = (await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications")).n;
  const first = await recordOrderEvent(api.db, baseEvent);
  assert.equal(typeof first.eventId, "number");
  const identical = await recordOrderEvent(api.db, baseEvent);
  assert.equal(identical.duplicate, true);
  assert.equal(identical.eventId, first.eventId);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications WHERE event_key=?", [key])).n, 1, "a duplicate never adds a notification");

  const rowsBefore = (await get(api.db, "SELECT COUNT(*) AS n FROM order_status_events")).n;
  await assert.rejects(
    recordOrderEvent(api.db, { ...baseEvent, eventType: "delivery_eta_published" }),
    /already used with different content/,
    "the same key with different content is a conflict",
  );
  await assert.rejects(
    recordOrderEvent(api.db, { ...baseEvent, eventKey: `${key}:role`, actorRole: "bogus_role" }),
    /SQLITE_CONSTRAINT|CHECK/i,
    "an invalid actor role must fail",
  );
  await assert.rejects(
    recordOrderEvent(api.db, { ...baseEvent, eventKey: `${key}:type`, eventType: "x".repeat(81) }),
    /SQLITE_CONSTRAINT|CHECK/i,
    "an over-long event type must fail",
  );
  await assert.rejects(
    recordOrderEvent(api.db, { ...baseEvent, eventKey: `${key}:null`, eventType: null }),
    /SQLITE_CONSTRAINT|NOT NULL/i,
    "a missing event type must fail",
  );
  await assert.rejects(
    recordOrderEvent(api.db, { ...baseEvent, eventKey: `${key}:fk`, orderId: 99999999 }),
    /FOREIGN KEY/i,
    "an unknown order must fail",
  );
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_status_events")).n, rowsBefore, "failed writes append nothing");
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications")).n, notificationsBefore + 1, "failed writes notify nobody");

  const opened = await openException(api, admin.accessToken, fulfillmentId);
  const exceptionId = opened.data.exception.id;
  const noteKey = exceptionEventKey(exceptionId, 1, "note", "strict-note-01");
  const notePayload = {
    exceptionId, orderId, fulfillmentId, eventKey: noteKey, action: "note", lifecycleCycle: 1,
    fromState: "open", toState: "open", actorUserId: admin.userId, note: "First strict note",
  };
  assert.equal(await appendExceptionEvent(api.db, notePayload), true);
  assert.equal(await appendExceptionEvent(api.db, notePayload), false, "an identical replay inserts nothing");
  await assert.rejects(appendExceptionEvent(api.db, { ...notePayload, note: "Different strict note" }),
    (error) => error.code === "IDEMPOTENCY_KEY_REUSED");
  await assert.rejects(appendExceptionEvent(api.db, { ...notePayload, lifecycleCycle: 0 }),
    /valid lifecycle cycle/i);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events WHERE event_key=?", [noteKey])).n, 1);
});

test("note retries with the same requestId are idempotent only for identical content", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M2361 Note Customer");
  const farmer = await signup(api, "M2361 Note Farmer", "farmer");
  const admin = await signup(api, "M2361 Note Admin", "admin");
  await configurePincodeFarmer(api, farmer.accessToken);
  const product = await productForFarmer(api.db, farmer.userId, "M2361 Note Pumpkin");
  const { fulfillmentId } = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmer.userId, productId: product });
  const opened = await openException(api, admin.accessToken, fulfillmentId);
  const exceptionId = opened.data.exception.id;

  const noteUrl = `/admin/order-requests/delivery-exceptions/${exceptionId}/notes`;
  const first = await api.request(noteUrl, { token: admin.accessToken, method: "POST", body: { note: "Called the farmer; delay confirmed", requestId: "m2361-note-0001" } });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const replay = await api.request(noteUrl, { token: admin.accessToken, method: "POST", body: { note: "Called the farmer; delay confirmed", requestId: "m2361-note-0001" } });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  const conflict = await api.request(noteUrl, { token: admin.accessToken, method: "POST", body: { note: "A different note for the same request id", requestId: "m2361-note-0001" } });
  assert.equal(conflict.status, 409);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events WHERE exception_id=? AND action='note'", [exceptionId])).n, 1);
  const secondNote = await api.request(noteUrl, { token: admin.accessToken, method: "POST", body: { note: "A different note with its own request id", requestId: "m2361-note-0002" } });
  assert.equal(secondNote.status, 201, JSON.stringify(secondNote.data));
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events WHERE exception_id=? AND action='note'", [exceptionId])).n, 2);
});

test("stale administrator requests conflict without side effects", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M2361 Stale Customer");
  const farmer = await signup(api, "M2361 Stale Farmer", "farmer");
  const admin = await signup(api, "M2361 Stale Admin", "admin");
  await configurePincodeFarmer(api, farmer.accessToken);
  const product = await productForFarmer(api.db, farmer.userId, "M2361 Stale Pumpkin");
  const { fulfillmentId } = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmer.userId, productId: product });
  const opened = await openException(api, admin.accessToken, fulfillmentId);
  const exceptionId = opened.data.exception.id;
  await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/acknowledge`, { token: admin.accessToken, method: "POST", body: {} });

  const eventsBefore = (await get(api.db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events")).n;
  const notificationsBefore = (await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications")).n;
  const staleState = await resolveException(api, admin.accessToken, exceptionId, "Stale state resolution", { expectedState: "open" });
  assert.equal(staleState.status, 409);
  const staleTimestamp = await resolveException(api, admin.accessToken, exceptionId, "Stale timestamp resolution", { expectedUpdatedAt: "2000-01-01 00:00:00" });
  assert.equal(staleTimestamp.status, 409);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events")).n, eventsBefore);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications")).n, notificationsBefore);

  const [first, second] = await Promise.all([
    resolveException(api, admin.accessToken, exceptionId, "Concurrent resolution one", { expectedState: "acknowledged" }),
    resolveException(api, admin.accessToken, exceptionId, "Concurrent resolution two", { expectedState: "acknowledged" }),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 409], "one concurrent resolution wins and the other conflicts");
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events WHERE exception_id=? AND action='resolved'", [exceptionId])).n, 1);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_status_events WHERE fulfillment_id=? AND event_type='delivery_exception_resolved'", [fulfillmentId])).n, 1);
});

test("migration 45 adds lifecycle cycles to existing exceptions and is repeatable", async (t) => {
  const directory = fs.mkdtempSync(path.join(tempRoot, "migration-"));
  const db = database.createDatabase(path.join(directory, "upgrade.sqlite"));
  await db.ready;
  t.after(async () => {
    await db.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 46);
  const exceptionColumns = new Map((await all(db, "PRAGMA table_info(order_delivery_exceptions)")).map((row) => [row.name, row]));
  assert.equal(exceptionColumns.get("lifecycle_cycle").notnull, 1);
  assert.equal(exceptionColumns.get("lifecycle_cycle").dflt_value, "1");
  const eventColumns = new Map((await all(db, "PRAGMA table_info(order_delivery_exception_events)")).map((row) => [row.name, row]));
  assert.equal(eventColumns.get("lifecycle_cycle").notnull, 1);
  assert.equal(eventColumns.get("lifecycle_cycle").dflt_value, "1");
  assert.ok((await all(db, "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_delivery_exception_events_cycle'")).length);

  const admin = (await run(db, `INSERT INTO users(name,email,password,password_hash,role,status,email_verified)
    VALUES('M2361 Migration Admin','m2361-migration@example.test','x','x','admin','active',1)`)).lastID;
  const customer = (await run(db, `INSERT INTO users(name,email,password,password_hash,role,status,email_verified)
    VALUES('M2361 Migration Customer','m2361-migration-c@example.test','x','x','customer','active',1)`)).lastID;
  const orderId = (await run(db, `INSERT INTO orders(user_id,items,total,status,address,created_at)
    VALUES(?,'[]',10,'confirmed','{}','2026-01-01 00:00:00')`, [customer])).lastID;
  const fulfillmentId = (await run(db, `INSERT INTO order_fulfillments(order_id,status,items_snapshot_json,created_at,updated_at)
    VALUES(?,'confirmed','{"items":[]}','2026-01-01 00:00:00','2026-01-01 00:00:00')`, [orderId])).lastID;
  const exceptionId = (await run(db, `INSERT INTO order_delivery_exceptions
    (order_id,fulfillment_id,status,reason,opened_by_user_id,created_at,updated_at)
    VALUES(?,?,'open','Legacy exception before cycle identity',?,'2026-01-02 00:00:00','2026-01-02 00:00:00')`,
  [orderId, fulfillmentId, admin])).lastID;
  await run(db, `INSERT INTO order_delivery_exception_events
    (exception_id,order_id,fulfillment_id,event_key,action,from_state,to_state,actor_user_id,actor_role,note,created_at)
    VALUES(?,?,?,?,'opened',NULL,'open',?,'admin','Legacy exception before cycle identity','2026-01-02 00:00:00')`,
  [exceptionId, orderId, fulfillmentId, `delivery-exception:${exceptionId}:opened`, admin]);

  // Recreate a pre-45 shape on this isolated database only.
  await run(db, "DROP INDEX IF EXISTS idx_delivery_exception_events_cycle");
  await run(db, "ALTER TABLE order_delivery_exception_events DROP COLUMN lifecycle_cycle");
  await run(db, "ALTER TABLE order_delivery_exceptions DROP COLUMN lifecycle_cycle");
  await run(db, "DELETE FROM schema_migrations WHERE version=45");
  await database.migrateDatabase(db);
  assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 46);
  assert.equal((await get(db, "SELECT lifecycle_cycle FROM order_delivery_exceptions WHERE id=?", [exceptionId])).lifecycle_cycle, 1);
  assert.equal((await get(db, "SELECT lifecycle_cycle FROM order_delivery_exception_events WHERE exception_id=?", [exceptionId])).lifecycle_cycle, 1);

  await database.migrateDatabase(db);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=45")).n, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM order_delivery_exception_events")).n, 1);
  assert.equal((await all(db, "PRAGMA foreign_key_check")).length, 0);
  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
});
