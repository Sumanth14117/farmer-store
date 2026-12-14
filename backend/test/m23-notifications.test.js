"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m23-notify-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
  ORDER_ADDRESS_ENCRYPTION_KEY_V1: "dd".repeat(32),
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "true",
  JWT_SECRET: "m23-notification-test-secret-never-use-in-production",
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
  DELIVERY_ETA_MODEL_VERSION: "m23-notification-test-v1",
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
    body: { name, email: `m23-notify-${userSequence}-${Date.now()}@example.test`, password: "m23-notification-password-123" },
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
    VALUES(?, ?,?, 'notification test',10,1000,'kg','kg',50,0,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), categoryId]);
  return inserted.lastID;
}

async function configurePincodeFarmer(api, token) {
  return api.request("/farmer/delivery-settings", {
    token, method: "PATCH", body: {
      deliveryEnabled: true, pickupEnabled: true, coverageMode: "pincode", radiusMeters: null,
      supportedPinCodes: ["570001"], serviceLatitude: 12.31, serviceLongitude: 77.5,
      preparationMinMinutes: 20, preparationMaxMinutes: 40, pickupAddress: "Private Farm Gate",
      pickupInstructions: "Call on arrival", deliveryLocationConsent: true,
    },
  });
}

const ADDRESS = {
  name: "M23 Notify Customer", phone: "9876543210", street: "55 Secret Lane",
  city: "Mysuru", pincode: "570001", latitude: 12.32, longitude: 77.51,
};

let orderSequence = 0;
async function placePaidOrder(api, { customerToken, farmerId, productId }) {
  orderSequence += 1;
  const checkout = await api.request("/orders", {
    token: customerToken, method: "POST",
    headers: { "Idempotency-Key": `m23-notify-order-${orderSequence}-${Date.now()}` },
    body: { items: [{ productId, quantity: 1 }], address: ADDRESS, deliveryChoices: { [String(productId)]: "delivery" } },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.data));
  const orderId = checkout.data.order.id;
  const order = await get(api.db, "SELECT total FROM orders WHERE id=?", [orderId]);
  await run(api.db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('m23-notify','M23 notify test',1)");
  const intent = `m23-notify-intent-${orderId}`;
  const reference = `m23-notify-payment-${orderId}`;
  await bindProviderPaymentIntent(api.db, { orderId, provider: "m23-notify", providerPaymentIntentId: intent, providerPaymentReference: reference });
  const payment = await applyPaymentSucceeded(api.db, {
    orderId, provider: "m23-notify", providerEventId: `m23-notify-capture-${orderId}`,
    amountMinor: Math.round(Number(order.total) * 100), currency: "INR", providerPaymentIntentId: intent,
    providerPaymentReference: reference, verifiedAt: new Date().toISOString(),
  });
  assert.equal(payment.outcome, "applied");
  const fulfillment = await get(api.db, "SELECT id FROM order_fulfillments WHERE order_id=? AND farmer_user_id=?", [orderId, farmerId]);
  assert.ok(fulfillment);
  return { orderId, fulfillmentId: fulfillment.id };
}

function notificationsFor(db, userId, eventType) {
  return all(db, "SELECT * FROM user_notifications WHERE user_id=? AND event_type=?", [userId, eventType]);
}

test("delivery notifications follow current responsibility, never the former farmer", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M23 Notify Customer");
  const otherCustomer = await signup(api, "M23 Notify Other Customer");
  const farmerA = await signup(api, "M23 Notify Farmer A", "farmer");
  const farmerB = await signup(api, "M23 Notify Farmer B", "farmer");
  const admin = await signup(api, "M23 Notify Admin", "admin");
  for (const farmer of [farmerA, farmerB]) {
    assert.equal((await configurePincodeFarmer(api, farmer.accessToken)).status, 200);
  }
  const product = await productForFarmer(api.db, farmerA.userId, "M23 Notify Pumpkin");
  const { orderId, fulfillmentId } = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmerA.userId, productId: product });

  const confirmedForA = await notificationsFor(api.db, farmerA.userId, "fulfillment_confirmed");
  assert.equal(confirmedForA.length, 1, "the original responsible farmer is notified at payment");
  assert.equal(confirmedForA[0].order_id, orderId);
  assert.equal((await notificationsFor(api.db, customer.userId, "order_confirmed")).length, 1);
  assert.equal((await notificationsFor(api.db, otherCustomer.userId, "order_confirmed")).length, 0, "another customer is never notified");

  const opened = await api.request(`/admin/order-requests/fulfillments/${fulfillmentId}/delivery-exceptions`, {
    token: admin.accessToken, method: "POST", body: { reason: "Customer could not be reached" },
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  assert.equal((await notificationsFor(api.db, farmerA.userId, "delivery_exception_opened")).length, 1);
  assert.equal((await notificationsFor(api.db, customer.userId, "delivery_exception_opened")).length, 1);
  assert.equal((await notificationsFor(api.db, otherCustomer.userId, "delivery_exception_opened")).length, 0);
  assert.equal((await notificationsFor(api.db, admin.userId, "delivery_exception_opened")).length, 0, "internal admin action does not notify the admin");

  const firstResolved = await api.request(`/admin/order-requests/delivery-exceptions/${opened.data.exception.id}/resolve`, {
    token: admin.accessToken, method: "PATCH", body: { resolution: "Customer confirmed the first delivery window" },
  });
  assert.equal(firstResolved.status, 200, JSON.stringify(firstResolved.data));
  assert.equal((await notificationsFor(api.db, farmerA.userId, "delivery_exception_resolved")).length, 1);

  const reassignment = await api.request(`/admin/order-requests/fulfillments/${fulfillmentId}/responsibility`, {
    token: admin.accessToken, method: "PATCH",
    body: {
      farmerUserId: farmerB.userId, expectedCurrentFarmerUserId: farmerA.userId,
      reason: "Farmer A reported a broken delivery vehicle",
    },
  });
  assert.equal(reassignment.status, 201, JSON.stringify(reassignment.data));
  assert.equal((await notificationsFor(api.db, farmerB.userId, "fulfillment_reassigned")).length, 1, "the new responsible farmer is notified");
  assert.equal((await notificationsFor(api.db, farmerA.userId, "fulfillment_reassigned")).length, 0, "the former farmer is not notified about the new responsibility");
  assert.equal((await get(api.db, "SELECT responsible_farmer_user_id FROM order_fulfillments WHERE id=?", [fulfillmentId])).responsible_farmer_user_id, farmerB.userId);

  const secondException = await api.request(`/admin/order-requests/fulfillments/${fulfillmentId}/delivery-exceptions`, {
    token: admin.accessToken, method: "POST", body: { reason: "Second delivery delay after reassignment" },
  });
  assert.equal(secondException.status, 201, JSON.stringify(secondException.data));
  assert.equal((await notificationsFor(api.db, farmerB.userId, "delivery_exception_opened")).length, 1, "the current farmer receives the new exception");
  assert.equal((await notificationsFor(api.db, farmerA.userId, "delivery_exception_opened")).length, 1, "the former farmer never receives a later fulfilment notification");

  const formerFarmerOrders = await api.request("/farmer/orders", { token: farmerA.accessToken });
  assert.equal(formerFarmerOrders.data.orders.length, 0, "the former farmer loses fulfilment access");
  const formerFarmerEta = await api.request(`/farmer/orders/${fulfillmentId}/delivery-eta`, {
    token: farmerA.accessToken, method: "PATCH",
    body: { earliestAt: new Date(Date.now() + 3600000).toISOString(), latestAt: new Date(Date.now() + 7200000).toISOString(), reason: "Former farmer" },
  });
  assert.equal(formerFarmerEta.status, 404);
  const newFarmerOrders = await api.request("/farmer/orders", { token: farmerB.accessToken });
  assert.equal(newFarmerOrders.data.orders.length, 1);
  assert.equal(newFarmerOrders.data.orders[0].fulfillment.id, fulfillmentId);

  const resolved = await api.request(`/admin/order-requests/delivery-exceptions/${secondException.data.exception.id}/resolve`, {
    token: admin.accessToken, method: "PATCH", body: { resolution: "Customer confirmed the new window" },
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
  assert.equal((await notificationsFor(api.db, farmerB.userId, "delivery_exception_resolved")).length, 1);
  assert.equal((await notificationsFor(api.db, farmerA.userId, "delivery_exception_resolved")).length, 1, "the former farmer keeps only the notification from before reassignment");

  const reopened = await api.request(`/admin/order-requests/delivery-exceptions/${secondException.data.exception.id}/reopen`, {
    token: admin.accessToken, method: "POST", body: { reason: "Customer reports the parcel never arrived" },
  });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.data));
  assert.equal((await notificationsFor(api.db, farmerB.userId, "delivery_exception_reopened")).length, 1);
  assert.equal((await notificationsFor(api.db, farmerA.userId, "delivery_exception_reopened")).length, 0);

  const bodies = await all(api.db, "SELECT title,body FROM user_notifications WHERE order_id=?", [orderId]);
  const serialized = JSON.stringify(bodies);
  assert.equal(serialized.includes("Secret Lane"), false);
  assert.equal(serialized.includes("570001"), false);
  assert.equal(serialized.includes("12.32"), false);
  const jobs = await all(api.db, "SELECT title,body,link_path FROM notification_delivery_jobs WHERE order_id=?", [orderId]);
  const jobSerialized = JSON.stringify(jobs);
  assert.equal(jobSerialized.includes("Secret Lane"), false);
  assert.equal(jobSerialized.includes("570001"), false);
  assert.equal(jobSerialized.includes("12.32"), false);
});

test("event processing is durable and idempotent, and reads or rollbacks notify nobody", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M23 Idempotent Customer");
  const farmer = await signup(api, "M23 Idempotent Farmer", "farmer");
  const admin = await signup(api, "M23 Idempotent Admin", "admin");
  assert.equal((await configurePincodeFarmer(api, farmer.accessToken)).status, 200);
  const product = await productForFarmer(api.db, farmer.userId, "M23 Idempotent Pumpkin");
  const { orderId, fulfillmentId } = await placePaidOrder(api, { customerToken: customer.accessToken, farmerId: farmer.userId, productId: product });
  const before = (await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications")).count;

  const first = await recordOrderEvent(api.db, {
    eventKey: `m23-idempotent:${orderId}:test`, orderId, fulfillmentId, actorRole: "system",
    eventType: "delivery_eta_updated", details: { approximate: true }, recipients: [customer.userId, farmer.userId],
  });
  const second = await recordOrderEvent(api.db, {
    eventKey: `m23-idempotent:${orderId}:test`, orderId, fulfillmentId, actorRole: "system",
    eventType: "delivery_eta_updated", details: { approximate: true }, recipients: [customer.userId, farmer.userId],
  });
  assert.equal(first.duplicate, undefined);
  assert.equal(first.notified, 2);
  assert.equal(second.duplicate, true);
  assert.equal(second.notified, 0);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications")).count, before + 2);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM order_status_events WHERE event_key=?", [`m23-idempotent:${orderId}:test`])).count, 1);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications WHERE event_key=?", [`m23-idempotent:${orderId}:test`])).count, 2);

  const reads = [
    await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken }),
    await api.request("/admin/order-requests/delivery-exceptions?state=all", { token: admin.accessToken }),
    await api.request("/farmer/orders", { token: farmer.accessToken }),
    await api.request(`/admin/order-oversight/orders/${orderId}`, { token: admin.accessToken }),
  ];
  for (const read of reads) assert.ok([200, 403, 404].includes(read.status), JSON.stringify(read.data));
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications")).count, before + 2, "reads never notify");

  const rejected = await api.request(`/admin/order-requests/delivery-exceptions/999999/resolve`, {
    token: admin.accessToken, method: "PATCH", body: { resolution: "Nothing to resolve" },
  });
  assert.equal(rejected.status, 404);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM user_notifications")).count, before + 2, "a rolled-back action notifies nobody");
});
