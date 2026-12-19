"use strict";

// Phase 7: delivery coverage, pickup lifecycle, delivery tracking, exceptions,
// reassignment, notifications, ownership and duplicate-action protection.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-p7-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "true",
  ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
  ORDER_ADDRESS_ENCRYPTION_KEY_V1: "dd".repeat(32),
  JWT_SECRET: "phase7-delivery-pickup-test-secret-never-use-in-production",
  DB_FILE: ":memory:",
  ENV_FILE: path.join(tempRoot, "absent.env"),
  DELIVERY_LOCATION_ENCRYPTION_KEY: "c".repeat(64),
  EMAIL_PROVIDER: "test",
  EMAIL_OUTBOX_ENCRYPTION_KEY: "ef".repeat(32),
  DELIVERY_ETA_PREP_MIN_MINUTES: "10",
  DELIVERY_ETA_PREP_MAX_MINUTES: "240",
  DELIVERY_ETA_SPEED_MIN_KMH: "20",
  DELIVERY_ETA_SPEED_MAX_KMH: "40",
  DELIVERY_ETA_ROAD_FACTOR: "1.5",
  DELIVERY_ETA_BUFFER_MINUTES: "15",
  DELIVERY_ETA_ROUNDING_MINUTES: "15",
  DELIVERY_ETA_MODEL_VERSION: "phase7-test-v1",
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
    body: { name, email: `phase7-${userSequence}-${Date.now()}@example.test`, password: "phase7-delivery-password-123" },
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const userId = response.data.user.id;
  await run(api.db, "UPDATE users SET email_verified=1,role=?,is_admin=? WHERE id=?",
    [role, role === "admin" ? 1 : 0, userId]);
  if (role === "farmer") {
    await run(api.db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)",
      [userId, `${name} Farm`, name]);
  }
  return { ...response.data, userId };
}

async function productForFarmer(api, farmerId, name = "Phase7 Pumpkin") {
  const categoryId = (await get(api.db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const inserted = await run(api.db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,updated_at)
    VALUES(?, ?, ?, 'phase7 test', 10, 1000, 'kg', 'kg', 50, 0, 1, 'approved', ?, CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), categoryId]);
  return inserted.lastID;
}

async function configureFarmer(api, token, { pincodes = ["570001"], pickupEnabled = true } = {}) {
  const response = await api.request("/farmer/delivery-settings", {
    token, method: "PATCH",
    body: {
      deliveryEnabled: true,
      pickupEnabled,
      coverageMode: "pincode",
      radiusMeters: null,
      supportedPinCodes: pincodes,
      serviceLatitude: 12.3,
      serviceLongitude: 77.5,
      preparationMinMinutes: 20,
      preparationMaxMinutes: 40,
      pickupAddress: pickupEnabled ? "Farm Gate 7, Mysuru" : "",
      pickupInstructions: pickupEnabled ? "Call at the gate and show your order number" : "",
      deliveryLocationConsent: true,
    },
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return response.data;
}

async function createAddress(api, token, pincode = "570001", name = "Phase 7 Customer") {
  const response = await api.request("/customer/addresses", {
    token, method: "POST",
    body: { name, phone: "9876543210", street: "12 Harvest Road", city: "Mysuru", pincode, latitude: 12.3005, longitude: 77.5005 },
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  return response.data.address.id;
}

async function payOrder(api, orderId, amountMinor = 1000) {
  const provider = "phase7-test-provider";
  await run(api.db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES(?,'Phase 7 test',1)", [provider]);
  const intent = `phase7-intent-${orderId}`;
  await bindProviderPaymentIntent(api.db, {
    orderId, provider,
    providerPaymentIntentId: intent,
    providerPaymentReference: `phase7-reference-${orderId}`,
  });
  const result = await applyPaymentSucceeded(api.db, {
    orderId, provider,
    providerEventId: `phase7-capture-${orderId}`,
    amountMinor, currency: "INR",
    providerPaymentIntentId: intent,
    providerPaymentReference: `phase7-reference-${orderId}`,
    verifiedAt: new Date().toISOString(),
  });
  assert.equal(result.outcome, "applied", JSON.stringify(result));
}

async function checkout(api, customerToken, items, addressId, deliveryChoices, expectedStatus = 201) {
  const response = await api.request("/orders", {
    token: customerToken, method: "POST",
    body: { items, addressId, deliveryChoices },
  });
  assert.equal(response.status, expectedStatus, JSON.stringify(response.data));
  return response.data;
}

async function fulfillmentIdForOrder(api, orderId) {
  const row = await get(api.db, `SELECT f.id FROM order_fulfillments f
    JOIN order_delivery_quote_fulfillments qf ON qf.fulfillment_id=f.id
    JOIN order_delivery_quotes q ON q.id=qf.quote_id WHERE q.order_id=? AND q.selected_method IN ('pickup','delivery')
    ORDER BY q.id LIMIT 1`, [orderId]);
  if (row) return row.id;
  const fallback = await get(api.db, "SELECT id FROM order_fulfillments WHERE order_id=? ORDER BY id LIMIT 1", [orderId]);
  assert.ok(fallback, `fulfillment exists for order ${orderId}`);
  return fallback.id;
}

test("Phase 7 coverage: multi-farmer groups, outside address, pickup alternative and authoritative checkout rejection", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "Coverage Customer");
  const farmerA = await signup(api, "Coverage Farmer A", "farmer");
  const farmerB = await signup(api, "Coverage Farmer B", "farmer");
  await configureFarmer(api, farmerA.accessToken);
  await configureFarmer(api, farmerB.accessToken);
  const productA = await productForFarmer(api, farmerA.userId, "Phase7 Carrots");
  const productB = await productForFarmer(api, farmerB.userId, "Phase7 Beans");
  const coveredAddress = await createAddress(api, customer.accessToken, "570001");
  const outsideAddress = await createAddress(api, customer.accessToken, "570002");
  const items = [{ productId: productA, quantity: 1 }, { productId: productB, quantity: 1 }];

  const covered = await api.request("/orders/delivery-options", {
    token: customer.accessToken, method: "POST", body: { items, addressId: coveredAddress },
  });
  assert.equal(covered.status, 200, JSON.stringify(covered.data));
  assert.equal(covered.data.groups.length, 2, "each farmer is a separate coverage group");
  for (const group of covered.data.groups) {
    assert.equal(group.coverage, "covered");
    assert.deepEqual([...group.availableMethods].sort(), ["delivery", "pickup"]);
    assert.equal(group.selectedMethod, "delivery");
    assert.equal(group.pickupAvailable, true);
    assert.equal(group.privatePickupDetails, undefined, "private pickup details stay out of pre-order options");
  }

  const outside = await api.request("/orders/delivery-options", {
    token: customer.accessToken, method: "POST", body: { items, addressId: outsideAddress },
  });
  assert.equal(outside.status, 200, JSON.stringify(outside.data));
  assert.equal(outside.data.groups.length, 2);
  for (const group of outside.data.groups) {
    assert.equal(group.coverage, "outside");
    assert.deepEqual(group.availableMethods, ["pickup"], "pickup remains available outside delivery coverage");
    assert.equal(group.selectedMethod, null);
    assert.equal(group.eta, null);
  }

  const rejectedDelivery = await checkout(api, customer.accessToken, items, outsideAddress,
    { [productA]: "delivery", [productB]: "delivery" }, 409);
  assert.match(rejectedDelivery.error, /delivery|coverage/i);
  assert.equal((await all(api.db, "SELECT id FROM orders WHERE user_id=?", [customer.userId])).length, 0,
    "rejected checkout must not create an order");

  const pickupOrder = await checkout(api, customer.accessToken, [{ productId: productA, quantity: 1 }], outsideAddress,
    { [productA]: "pickup" }, 201);
  const quote = await get(api.db, "SELECT selected_method FROM order_delivery_quotes WHERE order_id=?", [pickupOrder.order.id]);
  assert.equal(quote.selected_method, "pickup");

  const customer2 = await signup(api, "Coverage Other Customer");
  const privateCheck = await api.request("/orders/delivery-options", {
    token: customer2.accessToken, method: "POST", body: { items, addressId: coveredAddress },
  });
  assert.equal(privateCheck.status, 404, "another customer's saved address ID cannot be used");
  assert.equal(privateCheck.data.privatePickupDetails, undefined);
});

test("Phase 7 pickup lifecycle: readiness, farmer exception, admin resolution, customer collection confirmation, duplicates and ownership", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "Pickup Customer");
  const otherCustomer = await signup(api, "Pickup Other Customer");
  const farmer = await signup(api, "Pickup Farmer", "farmer");
  const otherFarmer = await signup(api, "Pickup Other Farmer", "farmer");
  const admin = await signup(api, "Pickup Admin", "admin");
  await configureFarmer(api, farmer.accessToken);
  await configureFarmer(api, otherFarmer.accessToken);
  const productId = await productForFarmer(api, farmer.userId, "Phase7 Pickup Greens");
  const addressId = await createAddress(api, customer.accessToken, "570001");

  const placed = await checkout(api, customer.accessToken, [{ productId, quantity: 1 }], addressId, { [productId]: "pickup" });
  const orderId = placed.order.id;
  await payOrder(api, orderId);
  const fulfillmentId = await fulfillmentIdForOrder(api, orderId);

  const confirmEarly = await api.request(`/order-tracking/orders/${orderId}/pickup-confirm`, {
    token: customer.accessToken, method: "POST", body: { fulfillmentId },
  });
  assert.equal(confirmEarly.status, 409, "pickup cannot be collected before it is ready");
  assert.equal((await api.request(`/order-tracking/orders/${orderId}/pickup-confirm`, {
    token: otherCustomer.accessToken, method: "POST", body: { fulfillmentId },
  })).status, 404, "another customer cannot confirm this pickup");
  assert.equal((await api.request(`/farmer/orders/${fulfillmentId}/delivery-exceptions`, {
    token: otherFarmer.accessToken, method: "POST", body: { reason: "Not my fulfillment" },
  })).status, 404, "another farmer cannot report an exception");

  assert.equal((await api.request(`/farmer/orders/${fulfillmentId}/accept`, { token: farmer.accessToken, method: "POST", body: {} })).status, 200);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentId}/status`, {
    token: farmer.accessToken, method: "POST", body: { status: "processing" },
  })).status, 200);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentId}/status`, {
    token: farmer.accessToken, method: "POST", body: { status: "dispatched" },
  })).status, 409, "delivery-only dispatched state is rejected for pickup");
  const ready = await api.request(`/farmer/orders/${fulfillmentId}/status`, {
    token: farmer.accessToken, method: "POST", body: { status: "packed" },
  });
  assert.equal(ready.status, 200, JSON.stringify(ready.data));
  const duplicateReady = await api.request(`/farmer/orders/${fulfillmentId}/status`, {
    token: farmer.accessToken, method: "POST", body: { status: "packed" },
  });
  assert.equal(duplicateReady.status, 200);
  assert.equal(duplicateReady.data.replayed, true);

  const readyEvent = await get(api.db, "SELECT event_type FROM order_status_events WHERE event_key=?",
    [`fulfillment:${fulfillmentId}:status:packed`]);
  assert.equal(readyEvent.event_type, "pickup_ready");
  const readyNotifications = await all(api.db, "SELECT user_id,event_type,title FROM user_notifications WHERE event_key=? ORDER BY user_id",
    [`fulfillment:${fulfillmentId}:status:packed`]);
  assert.equal(readyNotifications.length, 2, "customer and farmer receive one persisted pickup-ready notification each");
  assert.ok(readyNotifications.every((entry) => entry.event_type === "pickup_ready"));
  assert.ok(readyNotifications.some((entry) => entry.user_id === customer.userId));
  assert.ok(readyNotifications.some((entry) => entry.user_id === farmer.userId));
  assert.equal(readyNotifications.some((entry) => entry.user_id === otherCustomer.userId), false);

  const exception = await api.request(`/farmer/orders/${fulfillmentId}/delivery-exceptions`, {
    token: farmer.accessToken, method: "POST", body: { reason: "Customer has not arrived for collection" },
  });
  assert.equal(exception.status, 201, JSON.stringify(exception.data));
  const exceptionId = exception.data.exception.id;
  const replayException = await api.request(`/farmer/orders/${fulfillmentId}/delivery-exceptions`, {
    token: farmer.accessToken, method: "POST", body: { reason: "Customer has not arrived for collection" },
  });
  assert.equal(replayException.status, 200);
  assert.equal(replayException.data.replayed, true);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentId}/delivery-exceptions`, {
    token: farmer.accessToken, method: "POST", body: { reason: "A different open issue" },
  })).status, 409, "only one open exception is allowed");
  assert.equal((await all(api.db, "SELECT id FROM order_delivery_exception_events WHERE exception_id=?", [exceptionId])).length, 1);

  const trackingWithException = await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(trackingWithException.status, 200);
  assert.equal(trackingWithException.data.fulfillments[0].delivery.method, "pickup");
  assert.deepEqual(trackingWithException.data.fulfillments[0].delivery.pickupDetails, {
    pickupAddress: "Farm Gate 7, Mysuru",
    pickupInstructions: "Call at the gate and show your order number",
  });
  assert.equal(trackingWithException.data.fulfillments[0].delivery.exceptions[0].reason, "Customer has not arrived for collection");
  assert.equal(trackingWithException.data.fulfillments[0].delivery.exceptions[0].state, "open");
  assert.equal(trackingWithException.data.fulfillments[0].delivery.address, undefined, "delivery projection does not expose customer street address");
  assert.equal(trackingWithException.data.events.some((event) => event.event_type === "pickup_ready"), true);
  assert.equal((await api.request(`/order-tracking/orders/${orderId}`, { token: otherCustomer.accessToken })).status, 404);

  assert.equal((await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/resolve`, {
    token: customer.accessToken, method: "PATCH", body: { resolution: "Customer arrived after the reminder" },
  })).status, 403, "customers cannot resolve delivery exceptions");
  const resolved = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/resolve`, {
    token: admin.accessToken, method: "PATCH", body: { resolution: "Customer arrived after the reminder" },
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
  const afterResolve = await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(afterResolve.data.fulfillments[0].delivery.exceptions[0].state, "resolved");
  assert.equal(afterResolve.data.fulfillments[0].delivery.exceptions[0].resolution, "Customer arrived after the reminder");

  const collected = await api.request(`/order-tracking/orders/${orderId}/pickup-confirm`, {
    token: customer.accessToken, method: "POST", body: { fulfillmentId },
  });
  assert.equal(collected.status, 200, JSON.stringify(collected.data));
  assert.equal(collected.data.fulfillment.status, "delivered");
  assert.equal(collected.data.replayed, false);
  const duplicateCollected = await api.request(`/order-tracking/orders/${orderId}/pickup-confirm`, {
    token: customer.accessToken, method: "POST", body: { fulfillmentId },
  });
  assert.equal(duplicateCollected.status, 200);
  assert.equal(duplicateCollected.data.replayed, true);
  const collectedEvents = await all(api.db, "SELECT event_type,actor_role FROM order_status_events WHERE fulfillment_id=? AND event_type='pickup_collected'", [fulfillmentId]);
  assert.equal(collectedEvents.length, 1, "duplicate confirmation must not duplicate the collected event");
  assert.equal(collectedEvents[0].actor_role, "customer");
  const collectedNotifications = await all(api.db, "SELECT user_id FROM user_notifications WHERE event_key=? ORDER BY user_id",
    [`fulfillment:${fulfillmentId}:pickup-collected:customer`]);
  assert.equal(collectedNotifications.length, 2);
  const afterCollection = await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(afterCollection.data.trackingStatus, "delivered");
  assert.equal(afterCollection.data.fulfillments[0].status, "delivered");
  assert.ok(afterCollection.data.events.some((event) => event.event_type === "pickup_collected"));
  assert.equal((await api.request(`/farmer/orders/${fulfillmentId}/status`, {
    token: farmer.accessToken, method: "POST", body: { status: "delivered" },
  })).status, 409, "farmer cannot collect an order the customer already collected");

  // A second pickup order is collected by the farmer, and customer confirmation replays safely.
  const placed2 = await checkout(api, customer.accessToken, [{ productId, quantity: 1 }], addressId, { [productId]: "pickup" });
  const orderId2 = placed2.order.id;
  await payOrder(api, orderId2);
  const fulfillmentId2 = await fulfillmentIdForOrder(api, orderId2);
  for (const [url, body] of [
    [`/farmer/orders/${fulfillmentId2}/accept`, {}],
    [`/farmer/orders/${fulfillmentId2}/status`, { status: "processing" }],
    [`/farmer/orders/${fulfillmentId2}/status`, { status: "packed" }],
    [`/farmer/orders/${fulfillmentId2}/status`, { status: "delivered" }],
  ]) {
    const result = await api.request(url, { token: farmer.accessToken, method: "POST", body });
    assert.equal(result.status, 200, `${url} ${JSON.stringify(result.data)}`);
  }
  const farmerCollectedEvents = await all(api.db, "SELECT id FROM order_status_events WHERE fulfillment_id=? AND event_type='pickup_collected'", [fulfillmentId2]);
  assert.equal(farmerCollectedEvents.length, 1);
  const replayCustomer = await api.request(`/order-tracking/orders/${orderId2}/pickup-confirm`, {
    token: customer.accessToken, method: "POST", body: { fulfillmentId: fulfillmentId2 },
  });
  assert.equal(replayCustomer.status, 200);
  assert.equal(replayCustomer.data.replayed, true);
  assert.equal((await all(api.db, "SELECT id FROM order_status_events WHERE fulfillment_id=? AND event_type='pickup_collected'", [fulfillmentId2])).length, 1);
});

test("Phase 7 delivery: ETA update, delivery transitions, farmer exception, admin reassignment, authorization and isolation", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "Delivery Customer");
  const otherCustomer = await signup(api, "Delivery Other Customer");
  const farmer1 = await signup(api, "Delivery Farmer One", "farmer");
  const farmer2 = await signup(api, "Delivery Farmer Two", "farmer");
  const admin = await signup(api, "Delivery Admin", "admin");
  await configureFarmer(api, farmer1.accessToken);
  await configureFarmer(api, farmer2.accessToken);
  const productId = await productForFarmer(api, farmer1.userId, "Phase7 Delivery Squash");
  const addressId = await createAddress(api, customer.accessToken, "570001");

  const placed = await checkout(api, customer.accessToken, [{ productId, quantity: 1 }], addressId, { [productId]: "delivery" });
  const orderId = placed.order.id;
  await payOrder(api, orderId);
  const fulfillmentId = await fulfillmentIdForOrder(api, orderId);

  assert.equal((await api.request(`/order-tracking/orders/${orderId}/pickup-confirm`, {
    token: customer.accessToken, method: "POST", body: { fulfillmentId },
  })).status, 409, "delivery fulfillment cannot be confirmed as a pickup");

  const invalidEta = await api.request(`/farmer/orders/${fulfillmentId}/delivery-eta`, {
    token: farmer1.accessToken, method: "PATCH",
    body: { earliestAt: new Date(Date.now() - 3600000).toISOString(), latestAt: new Date(Date.now() - 1800000).toISOString(), reason: "Past window is invalid" },
  });
  assert.equal(invalidEta.status, 400, "past ETA windows are rejected");
  const futureEarliest = new Date(Date.now() + 2 * 3600000).toISOString();
  const futureLatest = new Date(Date.now() + 4 * 3600000).toISOString();
  const updateEta = await api.request(`/farmer/orders/${fulfillmentId}/delivery-eta`, {
    token: farmer1.accessToken, method: "PATCH", body: { earliestAt: futureEarliest, latestAt: futureLatest, reason: "Preparation is slower than expected" },
  });
  assert.equal(updateEta.status, 200, JSON.stringify(updateEta.data));
  assert.equal((await api.request(`/farmer/orders/${fulfillmentId}/delivery-eta`, {
    token: farmer2.accessToken, method: "PATCH", body: { earliestAt: futureEarliest, latestAt: futureLatest, reason: "Unauthorized farmer update" },
  })).status, 404, "another farmer cannot update this delivery ETA");
  const trackingEta = await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(trackingEta.data.fulfillments[0].delivery.etaSource, "farmer_reported");
  assert.equal(trackingEta.data.fulfillments[0].delivery.etaState, "current");
  assert.equal(trackingEta.data.events.some((event) => event.event_type === "delivery_eta_updated"), true);
  assert.equal((await api.request(`/order-tracking/orders/${orderId}`, { token: otherCustomer.accessToken })).status, 404);

  for (const status of ["processing", "packed", "dispatched", "in_transit", "out_for_delivery", "delivered"]) {
    if (status === "processing") {
      assert.equal((await api.request(`/farmer/orders/${fulfillmentId}/accept`, { token: farmer1.accessToken, method: "POST", body: {} })).status, 200);
    }
    const updated = await api.request(`/farmer/orders/${fulfillmentId}/status`, {
      token: farmer1.accessToken, method: "POST", body: { status },
    });
    assert.equal(updated.status, 200, `${status}: ${JSON.stringify(updated.data)}`);
  }
  const statusEvents = await all(api.db, "SELECT event_type FROM order_status_events WHERE fulfillment_id=? ORDER BY id", [fulfillmentId]);
  assert.ok(statusEvents.some((event) => event.event_type === "delivered"));

  // Reassignment and exception resolution on a new delivery order.
  const placed2 = await checkout(api, customer.accessToken, [{ productId, quantity: 1 }], addressId, { [productId]: "delivery" });
  const orderId2 = placed2.order.id;
  await payOrder(api, orderId2);
  const fulfillmentId2 = await fulfillmentIdForOrder(api, orderId2);
  const farmerException = await api.request(`/farmer/orders/${fulfillmentId2}/delivery-exceptions`, {
    token: farmer1.accessToken, method: "POST", body: { reason: "Address access is blocked by road work" },
  });
  assert.equal(farmerException.status, 201, JSON.stringify(farmerException.data));
  const exceptionId = farmerException.data.exception.id;
  const trackingException = await api.request(`/order-tracking/orders/${orderId2}`, { token: customer.accessToken });
  assert.equal(trackingException.data.fulfillments[0].delivery.exceptions[0].reason, "Address access is blocked by road work");
  assert.equal(trackingException.data.events.some((event) => event.event_type === "delivery_exception_opened"), true);
  assert.equal((await api.request(`/order-tracking/orders/${orderId2}`, { token: otherCustomer.accessToken })).status, 404);

  const reassignable = await api.request("/admin/order-requests/fulfillments/reassignable", { token: admin.accessToken });
  assert.equal(reassignable.status, 200, JSON.stringify(reassignable.data));
  const candidate = reassignable.data.fulfillments.find((entry) => entry.fulfillmentId === fulfillmentId2);
  assert.ok(candidate, "fulfillment is listed for reassignment");
  assert.ok(candidate.eligibleFarmers.some((entry) => entry.id === farmer2.userId));
  assert.equal((await api.request(`/admin/order-requests/fulfillments/${fulfillmentId2}/responsibility`, {
    token: farmer1.accessToken, method: "PATCH",
    body: { farmerUserId: farmer2.userId, expectedCurrentFarmerUserId: farmer1.userId, reason: "Farmer attempts unauthorized reassignment" },
  })).status, 403, "farmers cannot reassign responsibility");
  const reassigned = await api.request(`/admin/order-requests/fulfillments/${fulfillmentId2}/responsibility`, {
    token: admin.accessToken, method: "PATCH",
    body: { farmerUserId: farmer2.userId, expectedCurrentFarmerUserId: farmer1.userId, reason: "Original farmer reported an access issue" },
  });
  assert.equal(reassigned.status, 201, JSON.stringify(reassigned.data));
  const assignedRow = await get(api.db, "SELECT responsible_farmer_user_id FROM order_fulfillments WHERE id=?", [fulfillmentId2]);
  assert.equal(assignedRow.responsible_farmer_user_id, farmer2.userId);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentId2}/delivery-exceptions`, {
    token: farmer1.accessToken, method: "POST", body: { reason: "Previous farmer can no longer report" },
  })).status, 404, "previous farmer loses authorization after reassignment");
  assert.equal((await api.request(`/farmer/orders/${fulfillmentId2}/delivery-exceptions`, {
    token: farmer2.accessToken, method: "POST", body: { reason: "Duplicate open exception attempt" },
  })).status, 409, "reassigned farmer cannot open a second exception while one is open");
  const farmer2Orders = await api.request("/farmer/orders", { token: farmer2.accessToken });
  assert.equal(farmer2Orders.data.orders.some((entry) => entry.fulfillment.id === fulfillmentId2), true);
  assert.equal(farmer2Orders.data.orders.some((entry) => entry.fulfillment.id === fulfillmentId), false);
  const farmer1Orders = await api.request("/farmer/orders", { token: farmer1.accessToken });
  assert.equal(farmer1Orders.data.orders.some((entry) => entry.fulfillment.id === fulfillmentId2), false);

  const trackingReassigned = await api.request(`/order-tracking/orders/${orderId2}`, { token: customer.accessToken });
  assert.equal(trackingReassigned.data.events.some((event) => event.event_type === "fulfillment_reassigned"), true);
  assert.equal(trackingReassigned.data.fulfillments[0].farmer.displayName, "Delivery Farmer Two Farm");

  const resolved = await api.request(`/admin/order-requests/delivery-exceptions/${exceptionId}/resolve`, {
    token: admin.accessToken, method: "PATCH", body: { resolution: "Reassigned farmer confirmed access to the address" },
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
  const trackingResolved = await api.request(`/order-tracking/orders/${orderId2}`, { token: customer.accessToken });
  assert.equal(trackingResolved.data.fulfillments[0].delivery.exceptions[0].state, "resolved");
  assert.equal(trackingResolved.data.events.some((event) => event.event_type === "delivery_exception_resolved"), true);
  const customerNotifications = await all(api.db, "SELECT event_type FROM user_notifications WHERE user_id=? AND order_id=? ORDER BY id",
    [customer.userId, orderId2]);
  assert.ok(customerNotifications.some((entry) => entry.event_type === "delivery_exception_opened"));
  assert.ok(customerNotifications.some((entry) => entry.event_type === "fulfillment_reassigned"));
  assert.ok(customerNotifications.some((entry) => entry.event_type === "delivery_exception_resolved"));
  assert.equal((await all(api.db, "SELECT id FROM user_notifications WHERE user_id=? AND order_id=?", [otherCustomer.userId, orderId2])).length, 0,
    "notifications stay isolated to involved accounts");
});
