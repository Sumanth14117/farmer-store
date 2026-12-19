"use strict";

// Phase 5.20 customer order experience regression tests: history filters/search/
// pagination, customer-safe tracking projections, cancellation and refund
// visibility, and account-scoped notifications.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-phase520-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "phase520-order-experience-test-secret-never-use-in-production";
process.env.DB_FILE = ":memory:";
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.ORDER_RATE_LIMIT_MAX = "1000";
process.env.EMAIL_PROVIDER = "test";
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "a".repeat(64);

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { createApp } = require("../index");
const { applyPaymentSucceeded, bindProviderPaymentIntent } = require("../orderLifecycle");
const { recordOrderEvent } = require("../orderTrackingService");

const ADDRESS = { name: "Order Customer", phone: "+91 98765 43210", street: "12 Experience Road", city: "Mysuru", pincode: "570001" };
let sequence = 0;

async function harness(t) {
  const directory = fs.mkdtempSync(path.join(root, "case-"));
  const db = database.createDatabase(path.join(directory, "orders.sqlite"));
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
    body: { name, email: `phase520-${sequence}-${Date.now()}@example.test`, password: "phase520-password-123" },
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const userId = response.data.user.id;
  await run(api.db, "UPDATE users SET email_verified=1,role=?,is_admin=? WHERE id=?",
    [role, role === "admin" ? 1 : 0, userId]);
  if (role === "farmer") {
    await run(api.db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)",
      [userId, `${name} Farm`, name]);
  }
  return response.data;
}

async function categoryId(db) {
  return (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
}

async function product(db, farmerId, name, quantity = 5) {
  const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,updated_at)
    VALUES(?,?,?,'',10,1000,'kg','kg',?,0,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), quantity, await categoryId(db)]);
  return result.lastID;
}

async function pay(db, orderId, amountMinor) {
  await run(db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('phase520-test','Phase 5.20 test provider',1)");
  const intentId = `intent_phase520_${orderId}`;
  const paymentRef = `payment_phase520_${orderId}`;
  await bindProviderPaymentIntent(db, { orderId, provider: "phase520-test", providerPaymentIntentId: intentId, providerPaymentReference: paymentRef });
  return applyPaymentSucceeded(db, {
    orderId,
    provider: "phase520-test",
    providerEventId: `capture_phase520_${orderId}`,
    amountMinor,
    currency: "INR",
    providerPaymentIntentId: intentId,
    providerPaymentReference: paymentRef,
    verifiedAt: new Date().toISOString(),
  });
}

function checkout(api, token, items) {
  return api.request("/orders", { token, method: "POST", body: { items, address: ADDRESS } });
}

test("order history supports ownership, validated filters, search, pagination and summary counts", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "History Customer");
  const other = await signup(api, "History Other");
  const farmer = await signup(api, "History Farmer", "farmer");
  const apples = await product(api.db, farmer.user.id, "Phase 520 Apples");
  const carrots = await product(api.db, farmer.user.id, "Phase 520 Carrots");

  const unpaid = await checkout(api, customer.accessToken, [{ productId: apples, quantity: 1 }]);
  assert.equal(unpaid.status, 201, JSON.stringify(unpaid.data));
  const unpaidId = unpaid.data.order.id;

  const paid = await checkout(api, customer.accessToken, [{ productId: carrots, quantity: 2 }]);
  assert.equal(paid.status, 201, JSON.stringify(paid.data));
  const paidId = paid.data.order.id;
  assert.equal((await pay(api.db, paidId, 2000)).outcome, "applied");

  const cancelled = await checkout(api, customer.accessToken, [{ productId: apples, quantity: 1 }]);
  assert.equal(cancelled.status, 201, JSON.stringify(cancelled.data));
  const cancelledId = cancelled.data.order.id;
  const cancelResult = await api.request(`/orders/${cancelledId}/cancel`, { token: customer.accessToken, method: "POST" });
  assert.equal(cancelResult.status, 200, JSON.stringify(cancelResult.data));

  const delivered = await checkout(api, customer.accessToken, [{ productId: apples, quantity: 1 }]);
  assert.equal(delivered.status, 201, JSON.stringify(delivered.data));
  const deliveredId = delivered.data.order.id;
  assert.equal((await pay(api.db, deliveredId, 1000)).outcome, "applied");
  await run(api.db, "UPDATE order_fulfillments SET status='delivered',delivered_at=CURRENT_TIMESTAMP WHERE order_id=?", [deliveredId]);
  await run(api.db, "UPDATE orders SET status='fulfilled',fulfilled_at=CURRENT_TIMESTAMP WHERE id=?", [deliveredId]);

  // A historical paid pickup order created with a direct quote snapshot.
  const pickupInsert = await run(api.db, `INSERT INTO orders(user_id,items,total,status,payment_status,currency,address,legacy,
      inventory_reserved,subtotal_minor,discount_minor,payable_minor,created_at)
    VALUES(?,?,?,'confirmed','paid','INR','{}',0,0,1000,0,1000,'2026-12-18 12:00:00')`,
  [customer.user.id, JSON.stringify([{
    productId: apples, name: "Phase 520 Apples", price: 10, qty: 1, farmerUserId: farmer.user.id,
    lineSubtotalMinor: 1000, lineDiscountMinor: 0,
  }]), 10]);
  const pickupId = pickupInsert.lastID;
  await run(api.db, `INSERT INTO order_delivery_quotes(order_id,farmer_user_id,farmer_group_key,selected_method,
      available_methods_json,coverage_result,quoted_at)
    VALUES(?,?,?,'pickup','["pickup"]','not_required','2026-12-18 12:00:00')`,
  [pickupId, farmer.user.id, `farmer:${farmer.user.id}`]);

  const list = await api.request("/orders", { token: customer.accessToken });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  assert.equal(list.data.total, 5);
  assert.equal(list.data.page, 1);
  assert.equal(list.data.limit, 20);
  assert.equal(list.data.hasMore, false);
  assert.deepEqual(list.data.summary, {
    total: 5, pendingPayment: 1, inProgress: 2, completed: 1, cancelled: 1, other: 0,
  });
  assert.deepEqual(list.data.orders.map((order) => order.id), [deliveredId, cancelledId, paidId, unpaidId, pickupId]);

  const unpaidCard = list.data.orders.find((order) => order.id === unpaidId);
  assert.equal(unpaidCard.itemCount, 1);
  assert.deepEqual(unpaidCard.methods, ["delivery"]);
  assert.equal(unpaidCard.trackingStatus, "pending_payment");
  assert.equal(unpaidCard.paymentStatus, "pending");
  assert.equal(unpaidCard.canCancel, true);
  assert.deepEqual(unpaidCard.fulfillmentSummary, {
    total: 0, statuses: {}, methods: ["delivery"], hasMixedMethods: false,
  });

  const deliveredCard = list.data.orders.find((order) => order.id === deliveredId);
  assert.equal(deliveredCard.trackingStatus, "delivered");
  assert.equal(deliveredCard.fulfillmentSummary.total, 1);
  assert.equal(deliveredCard.fulfillmentSummary.statuses.delivered, 1);

  const pickupCard = list.data.orders.find((order) => order.id === pickupId);
  assert.deepEqual(pickupCard.methods, ["pickup"]);
  assert.equal(pickupCard.trackingStatus, "confirmed");

  // Ownership: another customer sees none of these orders and cannot read or cancel them.
  const otherList = await api.request("/orders", { token: other.accessToken });
  assert.equal(otherList.status, 200);
  assert.deepEqual(otherList.data.orders, []);
  assert.equal(otherList.data.total, 0);
  assert.equal(otherList.data.summary.total, 0);
  assert.equal((await api.request(`/orders/${unpaidId}`, { token: other.accessToken })).status, 404);
  assert.equal((await api.request(`/orders/${unpaidId}/cancel`, { token: other.accessToken, method: "POST" })).status, 404);
  assert.equal((await get(api.db, "SELECT status FROM orders WHERE id=?", [unpaidId])).status, "pending_payment");

  // Filters.
  const byStatus = await api.request("/orders?status=fulfilled", { token: customer.accessToken });
  assert.deepEqual(byStatus.data.orders.map((order) => order.id), [deliveredId]);
  assert.equal(byStatus.data.total, 1);
  assert.equal(byStatus.data.summary.total, 5, "summary always describes all of the customer's orders");

  const byPayment = await api.request("/orders?paymentStatus=paid", { token: customer.accessToken });
  assert.deepEqual(new Set(byPayment.data.orders.map((order) => order.id)), new Set([paidId, deliveredId, pickupId]));

  const byPickup = await api.request("/orders?method=pickup", { token: customer.accessToken });
  assert.deepEqual(byPickup.data.orders.map((order) => order.id), [pickupId]);
  const byDelivery = await api.request("/orders?method=delivery", { token: customer.accessToken });
  assert.deepEqual(new Set(byDelivery.data.orders.map((order) => order.id)), new Set([unpaidId, paidId, cancelledId, deliveredId]));

  // Search: order ID with or without '#', product name case-insensitively, and literal wildcard input.
  assert.deepEqual((await api.request(`/orders?q=${unpaidId}`, { token: customer.accessToken })).data.orders.map((order) => order.id), [unpaidId]);
  assert.deepEqual((await api.request(`/orders?q=${encodeURIComponent(`#${cancelledId}`)}`, { token: customer.accessToken })).data.orders.map((order) => order.id), [cancelledId]);
  assert.deepEqual((await api.request("/orders?q=carrots", { token: customer.accessToken })).data.orders.map((order) => order.id), [paidId]);
  assert.equal((await api.request("/orders?q=%25", { token: customer.accessToken })).data.total, 0);
  assert.deepEqual((await api.request("/orders?status=confirmed&paymentStatus=paid&method=pickup", { token: customer.accessToken })).data.orders.map((order) => order.id), [pickupId]);

  // Pagination is stable, bounded and complete.
  const allIds = list.data.orders.map((order) => order.id);
  const pageOne = await api.request("/orders?limit=2&page=1", { token: customer.accessToken });
  assert.deepEqual(pageOne.data.orders.map((order) => order.id), allIds.slice(0, 2));
  assert.equal(pageOne.data.total, 5);
  assert.equal(pageOne.data.hasMore, true);
  const pageTwo = await api.request("/orders?limit=2&page=2", { token: customer.accessToken });
  assert.deepEqual(pageTwo.data.orders.map((order) => order.id), allIds.slice(2, 4));
  assert.equal(pageTwo.data.hasMore, true);
  const pageThree = await api.request("/orders?limit=2&page=3", { token: customer.accessToken });
  assert.deepEqual(pageThree.data.orders.map((order) => order.id), allIds.slice(4));
  assert.equal(pageThree.data.hasMore, false);

  // Invalid query input is rejected with 400.
  for (const query of [
    "status=unknown", "paymentStatus=unknown", "method=drone", "page=0", "page=abc",
    "limit=0", "limit=51", "q=a&q=b", `q=${"a".repeat(81)}`,
  ]) {
    const invalid = await api.request(`/orders?${query}`, { token: customer.accessToken });
    assert.equal(invalid.status, 400, `${query} should be rejected`);
  }
  assert.equal((await api.request("/orders")).status, 401);
});

test("customer tracking projections are safe and cancellation, refund and notification flows stay scoped", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "Tracking Customer");
  const other = await signup(api, "Tracking Other");
  const farmer = await signup(api, "Green Valley", "farmer");
  const admin = await signup(api, "Tracking Admin", "admin");
  const apples = await product(api.db, farmer.user.id, "Projection Apples", 5);

  // Unpaid order: direct cancellation works once, restores stock once and notifies once.
  const unpaidCheckout = await checkout(api, customer.accessToken, [{ productId: apples, quantity: 2 }]);
  assert.equal(unpaidCheckout.status, 201, JSON.stringify(unpaidCheckout.data));
  const unpaidId = unpaidCheckout.data.order.id;
  const unpaidTracking = await api.request(`/order-tracking/orders/${unpaidId}`, { token: customer.accessToken });
  assert.equal(unpaidTracking.status, 200, JSON.stringify(unpaidTracking.data));
  assert.equal(unpaidTracking.data.order.canCancel, true);
  assert.equal(unpaidTracking.data.order.legacy, false);
  const placedEvent = unpaidTracking.data.events.find((event) => event.event_type === "order_placed");
  assert.ok(placedEvent);
  assert.equal(Object.hasOwn(placedEvent, "event_key"), false, "internal event keys are not exposed to customers");

  const cancelled = await api.request(`/orders/${unpaidId}/cancel`, { token: customer.accessToken, method: "POST" });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
  assert.equal(cancelled.data.order.status, "cancelled");
  const replayed = await api.request(`/orders/${unpaidId}/cancel`, { token: customer.accessToken, method: "POST" });
  assert.equal(replayed.status, 200);
  assert.equal(replayed.data.replayed, true);
  const stockAfterCancel = await get(api.db, "SELECT quantity,reserved_quantity FROM products WHERE id=?", [apples]);
  assert.equal(Number(stockAfterCancel.quantity), 5, "stock is restored exactly once");
  assert.equal(Number(stockAfterCancel.reserved_quantity), 0);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_status_events WHERE event_key=?", [`order:${unpaidId}:unpaid-cancelled`])).n, 1);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications WHERE user_id=? AND event_type='order_cancelled'", [customer.user.id])).n, 1);
  const cancelledTracking = await api.request(`/order-tracking/orders/${unpaidId}`, { token: customer.accessToken });
  assert.equal(cancelledTracking.data.events.some((event) => event.event_type === "order_cancelled"), true);

  // Paid order: safe farmer display label, allowlisted event details and customer-safe exceptions.
  const paidCheckout = await checkout(api, customer.accessToken, [{ productId: apples, quantity: 1 }]);
  assert.equal(paidCheckout.status, 201, JSON.stringify(paidCheckout.data));
  const paidId = paidCheckout.data.order.id;
  assert.equal((await pay(api.db, paidId, 1000)).outcome, "applied");
  const fulfillment = await get(api.db, "SELECT * FROM order_fulfillments WHERE order_id=?", [paidId]);
  assert.ok(fulfillment);
  const paidTracking = await api.request(`/order-tracking/orders/${paidId}`, { token: customer.accessToken });
  assert.equal(paidTracking.status, 200, JSON.stringify(paidTracking.data));
  assert.deepEqual(paidTracking.data.fulfillments[0].farmer, { displayName: "Green Valley Farm" });
  assert.deepEqual(paidTracking.data.fulfillments[0].delivery.exceptions, []);
  const paidJson = JSON.stringify(paidTracking.data);
  assert.equal(paidJson.includes("Green Valley Farm"), true);
  assert.equal(paidJson.includes("password"), false);
  assert.equal(paidJson.includes(farmer.user.email), false, "farmer contact details are never projected");
  assert.equal(/farmerUserId|farmer_user_id|responsible_farmer_user_id|farm_name/.test(paidJson), false, "internal farmer identifiers are never projected");

  await recordOrderEvent(api.db, {
    eventKey: `phase520:internal-detail:${paidId}`,
    orderId: paidId,
    actorRole: "system",
    eventType: "order_update",
    details: {
      note: "Visible note",
      reason: "Visible reason",
      secretInternalNote: "do-not-expose",
      actorUserId: 4242,
      nested: { hidden: true },
    },
    recipients: [],
  });
  await run(api.db, `INSERT INTO order_delivery_exceptions(order_id,fulfillment_id,status,reason,resolution,
      opened_by_user_id,resolved_by_user_id,created_at,updated_at,resolved_at)
    VALUES(?,?,'resolved','Rain delayed the route','Resolved with the customer',?,?,?,?,?)`,
  [paidId, fulfillment.id, admin.user.id, admin.user.id, "2026-12-19 09:00:00", "2026-12-19 10:00:00", "2026-12-19 10:00:00"]);
  const projected = await api.request(`/order-tracking/orders/${paidId}`, { token: customer.accessToken });
  const internalEvent = projected.data.events.find((event) => event.event_type === "order_update");
  assert.deepEqual(internalEvent.details, { note: "Visible note", reason: "Visible reason" });
  const projectedJson = JSON.stringify(projected.data);
  assert.equal(projectedJson.includes("do-not-expose"), false);
  assert.equal(projectedJson.includes("4242"), false);
  assert.equal(projectedJson.includes("actorUserId"), false);
  const exception = projected.data.fulfillments[0].delivery.exceptions[0];
  assert.deepEqual(exception, {
    id: exception.id,
    state: "resolved",
    reason: "Rain delayed the route",
    resolution: "Resolved with the customer",
    openedAt: "2026-12-19 09:00:00",
    updatedAt: "2026-12-19 10:00:00",
    resolvedAt: "2026-12-19 10:00:00",
  });
  assert.equal(projectedJson.includes("opened_by_user_id"), false);
  assert.equal(projectedJson.includes("resolved_by_user_id"), false);

  // Cross-account and role isolation on tracking.
  assert.equal((await api.request(`/order-tracking/orders/${paidId}`, { token: other.accessToken })).status, 404);
  assert.equal((await api.request(`/order-tracking/orders/${paidId}`, { token: farmer.accessToken })).status, 403);
  assert.equal((await api.request(`/order-tracking/orders/${paidId}`)).status, 401);

  // Paid orders cannot be cancelled directly, and other customers cannot submit requests.
  const paidDirectCancel = await api.request(`/orders/${paidId}/cancel`, { token: customer.accessToken, method: "POST" });
  assert.equal(paidDirectCancel.status, 409);
  assert.equal((await api.request(`/order-tracking/orders/${paidId}/cancellation-requests`, {
    token: other.accessToken, method: "POST", body: { fulfillmentId: fulfillment.id },
  })).status, 404);
  assert.equal((await get(api.db, "SELECT status FROM order_fulfillments WHERE id=?", [fulfillment.id])).status, "confirmed");

  // Paid cancellation request is deduplicated and visible to the customer.
  const requestPath = `/order-tracking/orders/${paidId}/cancellation-requests`;
  const requested = await api.request(requestPath, {
    token: customer.accessToken, method: "POST", body: { fulfillmentId: fulfillment.id, reason: "Ordered by mistake" },
  });
  assert.equal(requested.status, 201, JSON.stringify(requested.data));
  const duplicateRequest = await api.request(requestPath, {
    token: customer.accessToken, method: "POST", body: { fulfillmentId: fulfillment.id, reason: "Ordered by mistake" },
  });
  assert.equal(duplicateRequest.status, 200);
  assert.equal(duplicateRequest.data.replayed, true);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_cancellation_requests WHERE fulfillment_id=?", [fulfillment.id])).n, 1);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications WHERE user_id=? AND event_type='cancellation_requested'", [customer.user.id])).n, 1);
  const afterRequest = await api.request(`/order-tracking/orders/${paidId}`, { token: customer.accessToken });
  assert.equal(afterRequest.data.cancellationRequests.length, 1);
  assert.equal(afterRequest.data.cancellationRequests[0].status, "pending");
  assert.equal(afterRequest.data.cancellationEvents.length, 1);

  // Dispatched fulfillments reject new cancellation requests.
  const dispatchedCheckout = await checkout(api, customer.accessToken, [{ productId: apples, quantity: 1 }]);
  assert.equal(dispatchedCheckout.status, 201, JSON.stringify(dispatchedCheckout.data));
  const dispatchedId = dispatchedCheckout.data.order.id;
  assert.equal((await pay(api.db, dispatchedId, 1000)).outcome, "applied");
  const dispatchedFulfillment = await get(api.db, "SELECT * FROM order_fulfillments WHERE order_id=?", [dispatchedId]);
  await run(api.db, "UPDATE order_fulfillments SET status='dispatched',dispatched_at=CURRENT_TIMESTAMP WHERE id=?", [dispatchedFulfillment.id]);
  assert.equal((await api.request(`/order-tracking/orders/${dispatchedId}/cancellation-requests`, {
    token: customer.accessToken, method: "POST", body: { fulfillmentId: dispatchedFulfillment.id },
  })).status, 409);

  // Farmer acceptance notifies the customer with a real title.
  const accepted = await api.request(`/farmer/orders/${fulfillment.id}/accept`, {
    token: farmer.accessToken, method: "POST", body: {},
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal((await api.request(`/farmer/orders/${fulfillment.id}/accept`, {
    token: farmer.accessToken, method: "POST", body: {},
  })).data.replayed, true);
  const acceptedNotifications = await all(api.db, "SELECT title,user_id FROM user_notifications WHERE user_id=? AND event_type='farmer_accepted'", [customer.user.id]);
  assert.equal(acceptedNotifications.length, 1);
  assert.equal(acceptedNotifications[0].title, "Order accepted");

  // Farmer rejection creates a refund request; customer tracking shows requested, not completed.
  const rejectedCheckout = await checkout(api, customer.accessToken, [{ productId: apples, quantity: 1 }]);
  assert.equal(rejectedCheckout.status, 201, JSON.stringify(rejectedCheckout.data));
  const rejectedId = rejectedCheckout.data.order.id;
  assert.equal((await pay(api.db, rejectedId, 1000)).outcome, "applied");
  const rejectedFulfillment = await get(api.db, "SELECT * FROM order_fulfillments WHERE order_id=?", [rejectedId]);
  const rejected = await api.request(`/farmer/orders/${rejectedFulfillment.id}/reject`, {
    token: farmer.accessToken, method: "POST", body: { reason: "Produce unavailable" },
  });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.data));
  const rejectedTracking = await api.request(`/order-tracking/orders/${rejectedId}`, { token: customer.accessToken });
  assert.equal(rejectedTracking.data.refundRequests.length, 1);
  assert.equal(rejectedTracking.data.refundRequests[0].status, "requested");
  assert.equal(rejectedTracking.data.refundRequests[0].amount_minor, 1000);
  assert.ok(rejectedTracking.data.refundEvents.some((event) => event.to_status === "requested"));
  assert.equal((await get(api.db, "SELECT payment_status FROM orders WHERE id=?", [rejectedId])).payment_status, "paid");

  // Notifications are account-scoped with unread counts, per-item read and mark-all-read.
  const customerBefore = await api.request("/notifications", { token: customer.accessToken });
  assert.equal(customerBefore.status, 200, JSON.stringify(customerBefore.data));
  assert.equal(typeof customerBefore.data.unreadCount, "number");
  const customerNotificationIds = new Set((await all(api.db, "SELECT id FROM user_notifications WHERE user_id=?", [customer.user.id])).map((row) => Number(row.id)));
  assert.ok(customerBefore.data.notifications.length > 0);
  assert.ok(customerBefore.data.notifications.every((entry) => customerNotificationIds.has(Number(entry.id))));
  assert.equal(customerBefore.data.unreadCount, customerNotificationIds.size > 100 ? customerBefore.data.unreadCount : customerNotificationIds.size);

  const otherNotifications = await api.request("/notifications", { token: other.accessToken });
  assert.deepEqual(otherNotifications.data.notifications, []);
  assert.equal(otherNotifications.data.unreadCount, 0);

  const targetNotification = customerBefore.data.notifications[0];
  assert.equal((await api.request(`/notifications/${targetNotification.id}/read`, { token: other.accessToken, method: "PATCH", body: {} })).status, 404);
  const otherReadAll = await api.request("/notifications/read-all", { token: other.accessToken, method: "PATCH", body: {} });
  assert.equal(otherReadAll.status, 200);
  assert.equal(otherReadAll.data.updated, 0);
  const customerAfterOther = await api.request("/notifications", { token: customer.accessToken });
  assert.equal(customerAfterOther.data.unreadCount, customerBefore.data.unreadCount, "another customer cannot mark these notifications read");

  const readOne = await api.request(`/notifications/${targetNotification.id}/read`, { token: customer.accessToken, method: "PATCH", body: {} });
  assert.equal(readOne.status, 200);
  assert.equal(readOne.data.read, true);
  const readReplay = await api.request(`/notifications/${targetNotification.id}/read`, { token: customer.accessToken, method: "PATCH", body: {} });
  assert.equal(readReplay.status, 200);
  assert.equal(readReplay.data.replayed, true);
  assert.equal((await api.request("/notifications", { token: customer.accessToken })).data.unreadCount, customerBefore.data.unreadCount - 1);

  assert.equal((await api.request("/notifications/read-all", { token: customer.accessToken, method: "PATCH", body: { unexpected: true } })).status, 400);
  const readAll = await api.request("/notifications/read-all", { token: customer.accessToken, method: "PATCH", body: {} });
  assert.equal(readAll.status, 200, JSON.stringify(readAll.data));
  assert.equal(readAll.data.updated, customerBefore.data.unreadCount - 1);
  assert.equal(readAll.data.unreadCount, 0);
  const readAllAgain = await api.request("/notifications/read-all", { token: customer.accessToken, method: "PATCH", body: {} });
  assert.equal(readAllAgain.data.updated, 0);
  const customerAfterAll = await api.request("/notifications", { token: customer.accessToken });
  assert.equal(customerAfterAll.data.unreadCount, 0);
  assert.ok(customerAfterAll.data.notifications.every((entry) => Boolean(entry.read_at)));
});
