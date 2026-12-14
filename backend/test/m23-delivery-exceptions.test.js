"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m23-exceptions-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
  ORDER_ADDRESS_ENCRYPTION_KEY_V1: "dd".repeat(32),
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "true",
  JWT_SECRET: "m23-exception-test-secret-never-use-in-production",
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
  DELIVERY_ETA_MODEL_VERSION: "m23-exception-test-v1",
  ORDER_RATE_LIMIT_MAX: "1000",
});

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { createApp } = require("../index");
const { applyPaymentSucceeded, bindProviderPaymentIntent } = require("../orderLifecycle");
let userSequence = 0;

async function createHarness(t) {
  const directory = fs.mkdtempSync(path.join(tempRoot, "case-"));
  const db = database.createDatabase(path.join(directory, "test.sqlite"));
  await db.ready;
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
    body: { name, email: `m23-exception-${userSequence}-${Date.now()}@example.test`, password: "m23-exception-password-123" },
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

async function productForFarmer(db, farmerId, name = "M23 Exception Pumpkin") {
  const categoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const inserted = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,updated_at)
    VALUES(?, ?,?, 'exception test',10,1000,'kg','kg',50,0,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), categoryId]);
  return inserted.lastID;
}

async function configurePincodeFarmer(api, token, pins = ["570001"]) {
  return api.request("/farmer/delivery-settings", {
    token, method: "PATCH", body: {
      deliveryEnabled: true,
      pickupEnabled: true,
      coverageMode: "pincode",
      radiusMeters: null,
      supportedPinCodes: pins,
      serviceLatitude: 12.31,
      serviceLongitude: 77.5,
      preparationMinMinutes: 20,
      preparationMaxMinutes: 40,
      pickupAddress: "Private Farm Gate",
      pickupInstructions: "Call on arrival",
      deliveryLocationConsent: true,
    },
  });
}

const ADDRESS = {
  name: "M23 Exception Customer", phone: "9876543210", street: "77 Hidden Street",
  city: "Mysuru", pincode: "570001", latitude: 12.32, longitude: 77.51,
};

let orderSequence = 0;
async function placePaidOrder(api, { customerToken, farmerId, productIds }) {
  orderSequence += 1;
  const items = productIds.map((productId) => ({ productId, quantity: 1 }));
  const choices = Object.fromEntries(productIds.map((productId) => [String(productId), "delivery"]));
  const checkout = await api.request("/orders", {
    token: customerToken,
    method: "POST",
    headers: { "Idempotency-Key": `m23-exception-order-${orderSequence}-${Date.now()}` },
    body: { items, address: { ...ADDRESS, name: `M23 Exception Customer ${orderSequence}` }, deliveryChoices: choices },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.data));
  const orderId = checkout.data.order.id;
  const total = await get(api.db, "SELECT total FROM orders WHERE id=?", [orderId]);
  await run(api.db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('m23-exception','M23 exception test',1)");
  const intent = `m23-exception-intent-${orderId}`;
  const reference = `m23-exception-payment-${orderId}`;
  await bindProviderPaymentIntent(api.db, { orderId, provider: "m23-exception", providerPaymentIntentId: intent, providerPaymentReference: reference });
  const payment = await applyPaymentSucceeded(api.db, {
    orderId, provider: "m23-exception", providerEventId: `m23-exception-capture-${orderId}`,
    amountMinor: Math.round(Number(total.total) * 100), currency: "INR", providerPaymentIntentId: intent,
    providerPaymentReference: reference, verifiedAt: new Date().toISOString(),
  });
  assert.equal(payment.outcome, "applied");
  const fulfillment = await get(api.db, "SELECT id FROM order_fulfillments WHERE order_id=? AND farmer_user_id=?", [orderId, farmerId]);
  assert.ok(fulfillment, "the want farmer fulfillment was created");
  return { orderId, fulfillmentId: fulfillment.id };
}

async function openException(api, token, fulfillmentId, reason = "Customer could not be reached") {
  return api.request(`/admin/order-requests/fulfillments/${fulfillmentId}/delivery-exceptions`, {
    token, method: "POST", body: { reason },
  });
}

test("migration 44 adds the exception workflow and append-only audit without breaking existing rows", async (t) => {
  const directory = fs.mkdtempSync(path.join(tempRoot, "migration-"));
  const db = database.createDatabase(path.join(directory, "upgrade.sqlite"));
  await db.ready;
  t.after(async () => {
    await db.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 45);
  const columns = new Set((await all(db, "PRAGMA table_info(order_delivery_exceptions)")).map((row) => row.name));
  assert.ok(columns.has("acknowledged_at"));
  assert.ok(columns.has("acknowledged_by_user_id"));
  assert.ok((await all(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='order_delivery_exception_events'")).length);
  const triggers = (await all(db, "SELECT name FROM sqlite_master WHERE type='trigger'")).map((row) => row.name);
  assert.ok(triggers.includes("order_delivery_exception_events_no_update"));
  assert.ok(triggers.includes("order_delivery_exception_events_no_delete"));
  await database.migrateDatabase(db);
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version=44")).count, 1);
  assert.equal((await all(db, "PRAGMA foreign_key_check")).length, 0);
  assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
});

test("the exception queue is filtered, paginated, privacy-scoped and read-only", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M23 Queue Customer");
  const farmerA = await signup(api, "M23 Queue Farmer A", "farmer");
  const farmerB = await signup(api, "M23 Queue Farmer B", "farmer");
  const admin = await signup(api, "M23 Queue Admin", "admin");
  assert.equal((await configurePincodeFarmer(api, farmerA.accessToken)).status, 200);
  assert.equal((await configurePincodeFarmer(api, farmerB.accessToken)).status, 200);
  const productA = await productForFarmer(api.db, farmerA.userId, "M23 Queue Pumpkin A");
  const productB = await productForFarmer(api.db, farmerB.userId, "M23 Queue Pumpkin B");

  const first = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmerA.userId, productIds: [productA] });
  const second = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmerA.userId, productIds: [productA] });
  const third = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmerB.userId, productIds: [productB] });
  assert.equal((await openException(api, admin.accessToken, first.fulfillmentId)).status, 201);
  assert.equal((await openException(api, admin.accessToken, second.fulfillmentId, "Second delivery delay")).status, 201);
  assert.equal((await openException(api, admin.accessToken, third.fulfillmentId, "Third delivery delay")).status, 201);

  const forbidden = await api.request("/admin/order-requests/delivery-exceptions?state=all", { token: customer.accessToken });
  assert.equal(forbidden.status, 403);
  const invalidState = await api.request("/admin/order-requests/delivery-exceptions?state=bogus", { token: admin.accessToken });
  assert.equal(invalidState.status, 400);

  const notificationsBefore = (await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications")).count;
  const pageOne = await api.request("/admin/order-requests/delivery-exceptions?state=all&pageSize=2&page=1", { token: admin.accessToken });
  assert.equal(pageOne.status, 200, JSON.stringify(pageOne.data));
  assert.equal(pageOne.headers.get("cache-control"), "no-store");
  assert.equal(pageOne.data.pagination.total, 3);
  assert.equal(pageOne.data.pagination.pageSize, 2);
  assert.equal(pageOne.data.pagination.hasMore, true);
  assert.equal(pageOne.data.exceptions.length, 2);
  const serialized = JSON.stringify(pageOne.data);
  assert.equal(serialized.includes("Hidden Street"), false);
  assert.equal(serialized.includes("order_address_ciphertext"), false);
  assert.equal(serialized.includes("\"address\""), false);
  assert.equal(serialized.includes("latitude"), false);
  assert.equal(pageOne.data.exceptions[0].destinationPin, "570001");
  assert.equal(pageOne.data.exceptions[0].state, "open");
  assert.ok(pageOne.data.exceptions[0].responsibleFarmName);

  const pageTwo = await api.request("/admin/order-requests/delivery-exceptions?state=all&pageSize=2&page=2", { token: admin.accessToken });
  assert.equal(pageTwo.data.exceptions.length, 1);
  assert.equal(pageTwo.data.pagination.hasMore, false);
  const tooLarge = await api.request("/admin/order-requests/delivery-exceptions?pageSize=1000", { token: admin.accessToken });
  assert.equal(tooLarge.status, 400);

  const byFarmer = await api.request(`/admin/order-requests/delivery-exceptions?state=all&farmerUserId=${farmerA.userId}`, { token: admin.accessToken });
  assert.equal(byFarmer.data.pagination.total, 2);
  assert.ok(byFarmer.data.exceptions.every((entry) => entry.responsibleFarmerUserId === farmerA.userId));
  const noMatches = await api.request(`/admin/order-requests/delivery-exceptions?state=all&farmerUserId=${farmerB.userId}&orderId=${first.orderId}`, { token: admin.accessToken });
  assert.equal(noMatches.data.pagination.total, 0);
  const byOrder = await api.request(`/admin/order-requests/delivery-exceptions?state=all&orderId=${second.orderId}`, { token: admin.accessToken });
  assert.equal(byOrder.data.pagination.total, 1);
  assert.equal(byOrder.data.exceptions[0].orderId, second.orderId);

  const agedOut = await api.request("/admin/order-requests/delivery-exceptions?state=all&minAgeHours=24", { token: admin.accessToken });
  assert.equal(agedOut.data.pagination.total, 0, "the age filter is database-backed");
  const detail = await api.request(`/admin/order-requests/delivery-exceptions/${pageOne.data.exceptions[0].id}`, { token: admin.accessToken });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(JSON.stringify(detail.data).includes("Hidden Street"), false);
  assert.equal(detail.data.actionHistory.length, 1);
  assert.equal(detail.data.actionHistory[0].action, "opened");
  assert.ok(Array.isArray(detail.data.progressHistory));
  const missing = await api.request("/admin/order-requests/delivery-exceptions/999999", { token: admin.accessToken });
  assert.equal(missing.status, 404);
  const notificationsAfter = (await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications")).count;
  assert.equal(notificationsAfter, notificationsBefore, "reads never notify");
});

test("acknowledge, note, resolve and reopen follow the audited state machine", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M23 Workflow Customer");
  const farmer = await signup(api, "M23 Workflow Farmer", "farmer");
  const admin = await signup(api, "M23 Workflow Admin", "admin");
  assert.equal((await configurePincodeFarmer(api, farmer.accessToken)).status, 200);
  const product = await productForFarmer(api.db, farmer.userId, "M23 Workflow Pumpkin");
  const { fulfillmentId } = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmer.userId, productIds: [product] });
  const etaBefore = await get(api.db, "SELECT earliest_at,latest_at,updated_at FROM order_fulfillment_eta WHERE fulfillment_id=?", [fulfillmentId]);
  const opened = await openException(api, admin.accessToken, fulfillmentId);
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  const exceptionId = opened.data.exception.id;
  const notificationsAfterOpen = (await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications")).count;
  assert.ok(notificationsAfterOpen >= 2, "opening notifies the customer and responsible farmer");

  const customerAck = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/acknowledge`, {
    token: customer.accessToken, method: "POST", body: {},
  });
  assert.equal(customerAck.status, 403);
  const acknowledgement = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/acknowledge`, {
    token: admin.accessToken, method: "POST", body: { note: "Investigation started" },
  });
  assert.equal(acknowledgement.status, 200, JSON.stringify(acknowledgement.data));
  const replayAck = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/acknowledge`, {
    token: admin.accessToken, method: "POST", body: {},
  });
  assert.equal(replayAck.status, 200);
  assert.equal(replayAck.data.replayed, true);
  const acknowledgedDetail = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}`, { token: admin.accessToken });
  assert.equal(acknowledgedDetail.data.exception.state, "acknowledged");
  assert.equal(acknowledgedDetail.data.actionHistory.filter((entry) => entry.action === "acknowledged").length, 1);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications")).count, notificationsAfterOpen, "acknowledgement is internal");

  const note = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/notes`, {
    token: admin.accessToken, method: "POST", body: { note: "Called the farmer; delay confirmed", requestId: "m23-note-0001" },
  });
  assert.equal(note.status, 201, JSON.stringify(note.data));
  const replayedNote = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/notes`, {
    token: admin.accessToken, method: "POST", body: { note: "Called the farmer; delay confirmed", requestId: "m23-note-0001" },
  });
  assert.equal(replayedNote.status, 200);
  assert.equal(replayedNote.data.replayed, true);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM order_delivery_exception_events WHERE exception_id=? AND action='note'", [exceptionId])).count, 1);
  const shortNote = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/notes`, {
    token: admin.accessToken, method: "POST", body: { note: "" },
  });
  assert.equal(shortNote.status, 400);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications")).count, notificationsAfterOpen, "notes never notify");

  const missingResolution = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/resolve`, {
    token: admin.accessToken, method: "PATCH", body: { resolution: "" },
  });
  assert.equal(missingResolution.status, 400);
  const staleState = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/resolve`, {
    token: admin.accessToken, method: "PATCH", body: { resolution: "Resolved after call", expectedState: "open" },
  });
  assert.equal(staleState.status, 409);
  const staleTimestamp = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/resolve`, {
    token: admin.accessToken, method: "PATCH",
    body: { resolution: "Resolved after call", expectedUpdatedAt: "2000-01-01 00:00:00" },
  });
  assert.equal(staleTimestamp.status, 409, "a stale row timestamp blocks the update");
  const resolved = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/resolve`, {
    token: admin.accessToken, method: "PATCH", body: { resolution: "Customer confirmed a new window", expectedState: "acknowledged" },
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
  assert.equal(resolved.data.exception.status, "resolved");
  const replayResolve = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/resolve`, {
    token: admin.accessToken, method: "PATCH", body: { resolution: "Customer confirmed a new window" },
  });
  assert.equal(replayResolve.status, 200);
  assert.equal(replayResolve.data.replayed, true);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications WHERE event_type='delivery_exception_resolved'")).count, 2, "resolve notifies exactly the customer and responsible farmer");
  const customerRead = await api.request(`/order-tracking/orders/${opened.data.exception.order_id}`, { token: customer.accessToken });
  assert.equal(customerRead.status, 200);

  const noteOnResolved = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/notes`, {
    token: admin.accessToken, method: "POST", body: { note: "Late note" },
  });
  assert.equal(noteOnResolved.status, 409);
  const shortReopen = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/reopen`, {
    token: admin.accessToken, method: "POST", body: { reason: "n/a" },
  });
  assert.equal(shortReopen.status, 400);
  const reopened = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/reopen`, {
    token: admin.accessToken, method: "POST", body: { reason: "Customer reports the parcel never arrived" },
  });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.data));
  assert.equal(reopened.data.exception.status, "open");
  assert.equal(reopened.data.exception.acknowledged_at, null);
  assert.equal(reopened.data.exception.resolution, null);
  const reopenAgain = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/reopen`, {
    token: admin.accessToken, method: "POST", body: { reason: "Customer reports the parcel never arrived" },
  });
  assert.equal(reopenAgain.status, 409);
  const finalDetail = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}`, { token: admin.accessToken });
  assert.deepEqual(finalDetail.data.actionHistory.map((entry) => entry.action), ["opened", "acknowledged", "note", "resolved", "reopened"]);

  const etaAfter = await get(api.db, "SELECT earliest_at,latest_at,updated_at FROM order_fulfillment_eta WHERE fulfillment_id=?", [fulfillmentId]);
  assert.deepEqual(etaAfter, etaBefore, "exception workflow never mutates the ETA");

  const eventRow = await get(api.db, "SELECT * FROM order_delivery_exception_events WHERE exception_id=? ORDER BY id LIMIT 1", [exceptionId]);
  await assert.rejects(run(api.db, "UPDATE order_delivery_exception_events SET note='rewritten' WHERE id=?", [eventRow.id]), /append-only/);
  await assert.rejects(run(api.db, "DELETE FROM order_delivery_exception_events WHERE id=?", [eventRow.id]), /append-only/);
  assert.deepEqual(await get(api.db, "SELECT * FROM order_delivery_exception_events WHERE id=?", [eventRow.id]), eventRow);
});

test("duplicate opens are idempotent and a rejected transition leaves no partial audit", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M23 Duplicate Customer");
  const farmer = await signup(api, "M23 Duplicate Farmer", "farmer");
  const admin = await signup(api, "M23 Duplicate Admin", "admin");
  assert.equal((await configurePincodeFarmer(api, farmer.accessToken)).status, 200);
  const product = await productForFarmer(api.db, farmer.userId, "M23 Duplicate Pumpkin");
  const { fulfillmentId } = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmer.userId, productIds: [product] });

  const first = await openException(api, admin.accessToken, fulfillmentId);
  const replay = await openException(api, admin.accessToken, fulfillmentId);
  assert.equal(first.status, 201);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  const conflicting = await openException(api, admin.accessToken, fulfillmentId, "A different open reason");
  assert.equal(conflicting.status, 409);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM order_delivery_exceptions WHERE fulfillment_id=?", [fulfillmentId])).count, 1);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM order_delivery_exception_events WHERE fulfillment_id=? AND action='opened'", [fulfillmentId])).count, 1);

  const eventsBefore = (await get(api.db, "SELECT COUNT(*) AS count FROM order_delivery_exception_events")).count;
  const invalidReopen = await api.request(`/admin/order-requests/delivery-exceptions/${first.data.exception.id}/reopen`, {
    token: admin.accessToken, method: "POST", body: { reason: "Trying to reopen an open exception" },
  });
  assert.equal(invalidReopen.status, 409);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM order_delivery_exception_events")).count, eventsBefore, "a rejected transition appends nothing");
  const rows = await get(api.db, "SELECT COUNT(*) AS count FROM order_delivery_exception_events");
  assert.ok(rows.count >= 1);
});

test("reassignment keeps exception access and multi-farmer queues isolated", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M23 Isolation Customer");
  const farmerA = await signup(api, "M23 Isolation Farmer A", "farmer");
  const farmerB = await signup(api, "M23 Isolation Farmer B", "farmer");
  const admin = await signup(api, "M23 Isolation Admin", "admin");
  for (const farmer of [farmerA, farmerB]) {
    assert.equal((await configurePincodeFarmer(api, farmer.accessToken)).status, 200);
  }
  const productA = await productForFarmer(api.db, farmerA.userId, "M23 Isolation Pumpkin A");
  const productB = await productForFarmer(api.db, farmerB.userId, "M23 Isolation Pumpkin B");
  const { orderId, fulfillmentId } = await placePaidOrder(api, {
    customerToken: customer.accessToken, farmerId: farmerA.userId, productIds: [productA, productB],
  });
  const fulfillmentB = await get(api.db, "SELECT id FROM order_fulfillments WHERE order_id=? AND farmer_user_id=?", [orderId, farmerB.userId]);
  assert.ok(fulfillmentB && fulfillmentB.id !== fulfillmentId);
  const opened = await openException(api, admin.accessToken, fulfillmentId);
  assert.equal(opened.status, 201);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM order_delivery_exception_events WHERE fulfillment_id=?", [fulfillmentB.id])).count, 0);

  const farmerAQueue = await api.request(`/admin/order-requests/delivery-exceptions?state=all&farmerUserId=${farmerA.userId}`, { token: admin.accessToken });
  assert.equal(farmerAQueue.data.pagination.total, 1);
  const farmerBQueue = await api.request(`/admin/order-requests/delivery-exceptions?state=all&farmerUserId=${farmerB.userId}`, { token: admin.accessToken });
  assert.equal(farmerBQueue.data.pagination.total, 0);
  const farmerAttempt = await api.request("/admin/order-requests/delivery-exceptions?state=all", { token: farmerA.accessToken });
  assert.equal(farmerAttempt.status, 403);

  const farmerBOpened = await openException(api, admin.accessToken, fulfillmentB.id, "Second farmer delivery delay");
  assert.equal(farmerBOpened.status, 201);
  const detail = await api.request(`/admin/order-requests/delivery-exceptions/${opened.data.exception.id}`, { token: admin.accessToken });
  assert.equal(detail.data.fulfillment.id, fulfillmentId);
  assert.equal(detail.data.exception.fulfillmentId, fulfillmentId);
  assert.notEqual(detail.data.fulfillment.id, fulfillmentB.id);
  assert.equal(detail.data.order.id, orderId);

  const farmerAOrders = await api.request("/farmer/orders", { token: farmerA.accessToken });
  assert.equal(farmerAOrders.status, 200);
  assert.equal(farmerAOrders.data.orders.length, 1);
  assert.equal(farmerAOrders.data.orders[0].fulfillment.id, fulfillmentId);
});
