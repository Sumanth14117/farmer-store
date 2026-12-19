"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m11-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m11-order-tracking-test-secret-never-use-in-production";
process.env.DB_FILE = ":memory:";
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.ORDER_RATE_LIMIT_MAX = "1000";
process.env.EMAIL_PROVIDER = "test";
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "a".repeat(64);

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { createApp } = require("../index");
const { applyPaymentSucceeded, applyRefundSucceeded, bindProviderPaymentIntent } = require("../orderLifecycle");

const ADDRESS = { name: "Order Customer", phone: "+91 98765 43210", street: "12 Tracking Road", city: "Mysuru", pincode: "570001" };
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
    body: { name, email: `m11-${sequence}-${Date.now()}@example.test`, password: "m11-order-password-123" },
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

async function product(db, farmerId, name) {
  const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,updated_at)
    VALUES(?,?,?,'',10,1000,'kg','kg',5,0,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), await categoryId(db)]);
  return result.lastID;
}

async function pay(db, orderId, amountMinor) {
  await run(db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('m11-test','M11 test provider',1)");
  const intentId = `intent_m11_${orderId}`;
  const paymentRef = `payment_m11_${orderId}`;
  await bindProviderPaymentIntent(db, { orderId, provider: "m11-test", providerPaymentIntentId: intentId, providerPaymentReference: paymentRef });
  return applyPaymentSucceeded(db, {
    orderId,
    provider: "m11-test",
    providerEventId: `capture_m11_${orderId}`,
    amountMinor,
    currency: "INR",
    providerPaymentIntentId: intentId,
    providerPaymentReference: paymentRef,
    verifiedAt: new Date().toISOString(),
  });
}

async function dropMigration35(db) {
  await run(db, "PRAGMA foreign_keys=OFF");
  await run(db, "DROP TABLE IF EXISTS order_fulfillment_assignment_events");
  for (const index of [
    "idx_order_fulfillments_one_platform", "idx_order_fulfillments_ownership_status",
    "idx_order_refund_customer_idempotency", "idx_order_refund_idempotency_key",
    "idx_order_fulfillments_order_farmer",
  ]) await run(db, `DROP INDEX IF EXISTS ${index}`);
  const fulfillmentColumnsBefore34 = await all(db, "PRAGMA table_info(order_fulfillments)");
  if (fulfillmentColumnsBefore34.some((column) => column.name === "ownership_status")) {
    await run(db, "ALTER TABLE order_fulfillments DROP COLUMN ownership_status");
  }
  const refundColumnsBefore34 = await all(db, "PRAGMA table_info(order_refund_requests)");
  if (refundColumnsBefore34.some((column) => column.name === "idempotency_payload_hash")) {
    await run(db, "ALTER TABLE order_refund_requests DROP COLUMN idempotency_payload_hash");
  }
  if (refundColumnsBefore34.some((column) => column.name === "idempotency_key")) {
    await run(db, "ALTER TABLE order_refund_requests DROP COLUMN idempotency_key");
  }
  await run(db, "DELETE FROM schema_migrations WHERE version=35");
  await run(db, "PRAGMA foreign_keys=ON");
}

async function dropMigration34(db) {
  await dropMigration35(db);
  await run(db, "PRAGMA foreign_keys=OFF");
  for (const table of [
    "user_notifications", "user_notification_preferences", "order_refund_request_events",
    "order_refund_requests", "order_cancellation_events", "order_cancellation_requests",
    "order_status_events", "order_fulfillments",
  ]) await run(db, `DROP TABLE IF EXISTS ${table}`);
  await run(db, "DROP INDEX IF EXISTS idx_payment_ingestions_refund_request");
  const ingestionColumns = await all(db, "PRAGMA table_info(payment_event_ingestions)");
  if (ingestionColumns.some((column) => column.name === "order_refund_request_id")) {
    await run(db, "ALTER TABLE payment_event_ingestions DROP COLUMN order_refund_request_id");
  }
  const orderColumns = await all(db, "PRAGMA table_info(orders)");
  if (orderColumns.some((column) => column.name === "fulfilled_at")) await run(db, "ALTER TABLE orders DROP COLUMN fulfilled_at");
  await run(db, "DELETE FROM schema_migrations WHERE version=34");
  await run(db, "PRAGMA foreign_keys=ON");
}

function refundRequestHeaders(key) {
  return { "Idempotency-Key": key };
}

test("migration 34 upgrades from version 33, imports paid order state and rolls back atomically", async (t) => {
  const upgraded = database.createDatabase(path.join(root, "upgrade.sqlite"));
  await upgraded.ready;
  t.after(async () => upgraded.closeAsync().catch(() => {}));
  await dropMigration34(upgraded);
  const customer = await run(upgraded, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('Old Buyer','m11-old@example.test','x','x','customer','active',1)");
  const historicalFarmer = await run(upgraded, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('Historical Farmer','m11-historical@example.test','x','x','farmer','active',1)");
  const currentFarmer = await run(upgraded, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified) VALUES('Current Farmer','m11-current@example.test','x','x','farmer','active',1)");
  const productId = await product(upgraded, currentFarmer.lastID, "Old order pumpkin");
  const insertLegacyOrder = (items, status = "confirmed") => run(upgraded, `INSERT INTO orders(user_id,items,total,status,payment_status,currency,address,legacy,
      subtotal_minor,discount_minor,payable_minor,paid_at)
    VALUES(?,?,10,?,'paid','INR',?,0,1000,0,1000,'2026-01-02 10:00:00')`,
  [customer.lastID, JSON.stringify(items), status, JSON.stringify(ADDRESS)]);
  const historicalOrder = await insertLegacyOrder([
    { productId, name: "Old order pumpkin", price: 10, qty: 1, lineSubtotalMinor: 1000, farmerUserId: historicalFarmer.lastID },
  ]);
  const ambiguousOrder = await insertLegacyOrder([
    { productId, name: "Old order pumpkin", price: 10, qty: 1, lineSubtotalMinor: 1000 },
  ], "fulfilled");
  const currentOwnerOrder = await insertLegacyOrder([
    { productId, name: "Old order pumpkin", price: 10, qty: 1, lineSubtotalMinor: 1000, farmerUserId: currentFarmer.lastID },
  ]);
  await database.migrateDatabase(upgraded);
  assert.equal((await get(upgraded, "SELECT MAX(version) AS version FROM schema_migrations")).version, 46);
  const historical = await get(upgraded, "SELECT status,farmer_user_id,ownership_status FROM order_fulfillments WHERE order_id=?", [historicalOrder.lastID]);
  assert.deepEqual([historical.status, historical.farmer_user_id, historical.ownership_status], ["confirmed", historicalFarmer.lastID, "verified"]);
  const ambiguous = await get(upgraded, "SELECT status,farmer_user_id,ownership_status FROM order_fulfillments WHERE order_id=?", [ambiguousOrder.lastID]);
  assert.deepEqual([ambiguous.status, ambiguous.farmer_user_id, ambiguous.ownership_status], ["delivered", null, "legacy_unassigned"]);
  const currentOwner = await get(upgraded, "SELECT farmer_user_id,ownership_status FROM order_fulfillments WHERE order_id=?", [currentOwnerOrder.lastID]);
  assert.deepEqual([currentOwner.farmer_user_id, currentOwner.ownership_status], [currentFarmer.lastID, "verified"]);
  assert.equal((await get(upgraded, "SELECT COUNT(*) AS n FROM order_status_events WHERE order_id=?", [historicalOrder.lastID])).n, 3);
  assert.deepEqual(await all(upgraded, "PRAGMA foreign_key_check"), []);
  const before = (await get(upgraded, "SELECT COUNT(*) AS n FROM order_fulfillments")).n;
  await database.migrateDatabase(upgraded);
  assert.equal((await get(upgraded, "SELECT COUNT(*) AS n FROM order_fulfillments")).n, before);

  await dropMigration35(upgraded);
  await run(upgraded, "UPDATE order_fulfillments SET farmer_user_id=? WHERE order_id=?", [currentFarmer.lastID, ambiguousOrder.lastID]);
  await run(upgraded, "CREATE TRIGGER block_migration_35 BEFORE INSERT ON schema_migrations WHEN NEW.version=35 BEGIN SELECT RAISE(ABORT,'forced m11 ownership rollback'); END");
  await assert.rejects(database.migrateDatabase(upgraded), /forced m11 ownership rollback/);
  assert.equal((await get(upgraded, "SELECT farmer_user_id FROM order_fulfillments WHERE order_id=?", [ambiguousOrder.lastID])).farmer_user_id, currentFarmer.lastID);
  assert.equal((await all(upgraded, "PRAGMA table_info(order_fulfillments)")).some((column) => column.name === "ownership_status"), false);
  assert.equal((await get(upgraded, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=35")).n, 0);
  await run(upgraded, "DROP TRIGGER block_migration_35");
  await database.migrateDatabase(upgraded);
  assert.equal((await get(upgraded, "SELECT farmer_user_id FROM order_fulfillments WHERE order_id=?", [ambiguousOrder.lastID])).farmer_user_id, null);

  const rollback = database.createDatabase(path.join(root, "rollback.sqlite"));
  await rollback.ready;
  await dropMigration34(rollback);
  await run(rollback, "CREATE TRIGGER block_migration_34 BEFORE INSERT ON schema_migrations WHEN NEW.version=34 BEGIN SELECT RAISE(ABORT,'forced m11 rollback'); END");
  await assert.rejects(database.migrateDatabase(rollback), /forced m11 rollback/);
  assert.equal((await get(rollback, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=34")).n, 0);
  assert.equal((await get(rollback, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='order_fulfillments'")).n, 0);
  assert.equal((await all(rollback, "PRAGMA table_info(orders)")).some((column) => column.name === "fulfilled_at"), false);
  assert.equal((await all(rollback, "PRAGMA table_info(payment_event_ingestions)")).some((column) => column.name === "order_refund_request_id"), false);
  assert.equal((await get(rollback, "PRAGMA integrity_check")).integrity_check, "ok");
  await rollback.closeAsync();
});

test("refund requests are idempotent by customer key and reserve balance only once", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "Idempotent Customer");
  const otherCustomer = await signup(api, "Other Idempotent Customer");
  const farmer = await signup(api, "Refund Farmer", "farmer");
  const admin = await signup(api, "Refund Admin", "admin");
  const productId = await product(api.db, farmer.user.id, "Refund apples");
  const checkout = await api.request("/orders", {
    token: customer.accessToken,
    method: "POST",
    body: { items: [{ productId, quantity: 1 }], address: ADDRESS },
  });
  assert.equal(checkout.status, 201);
  const orderId = checkout.data.order.id;
  assert.equal((await pay(api.db, orderId, 1000)).outcome, "applied");
  const fulfillment = await get(api.db, "SELECT * FROM order_fulfillments WHERE order_id=?", [orderId]);
  const requestPath = `/order-tracking/orders/${orderId}/refund-requests`;
  const body = { fulfillmentId: fulfillment.id, amountMinor: 300, reason: "Item quality issue" };
  const key = "refund-request-retry-key-001";
  const submit = () => api.request(requestPath, {
    token: customer.accessToken, method: "POST", body, headers: refundRequestHeaders(key),
  });

  const concurrent = await Promise.all([submit(), submit()]);
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 201]);
  const originalId = concurrent.find((response) => response.status === 201).data.request.id;
  const retry = await submit();
  assert.equal(retry.status, 200);
  assert.equal(retry.data.replayed, true);
  assert.equal(retry.data.request.id, originalId);

  const conflicting = await api.request(requestPath, {
    token: customer.accessToken, method: "POST",
    body: { ...body, amountMinor: 400 },
    headers: refundRequestHeaders(key),
  });
  assert.equal(conflicting.status, 409);

  const separate = await api.request(requestPath, {
    token: customer.accessToken, method: "POST",
    body: { ...body, amountMinor: 200 },
    headers: refundRequestHeaders("refund-request-retry-key-002"),
  });
  assert.equal(separate.status, 201);
  assert.notEqual(separate.data.request.id, originalId);
  assert.equal((await api.request(requestPath, {
    token: customer.accessToken, method: "POST",
    body,
    headers: refundRequestHeaders("short"),
  })).status, 400);
  assert.equal((await api.request(requestPath, {
    token: otherCustomer.accessToken, method: "POST", body,
    headers: refundRequestHeaders(key),
  })).status, 404);

  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_refund_requests WHERE order_id=?", [orderId])).n, 2);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_refund_request_events WHERE refund_request_id=?", [originalId])).n, 1);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_status_events WHERE event_key=?", [
    `order:${orderId}:refund-requested:${originalId}`,
  ])).n, 1);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM user_notifications WHERE event_key=?", [
    `order:${orderId}:refund-requested:${originalId}`,
  ])).n, 3, "customer, farmer, and admin each receive one in-app event");
  assert.equal((await get(api.db, `SELECT SUM(amount_minor) AS amount FROM order_refund_requests
    WHERE order_id=? AND status IN ('requested','under_review','approved','processing')`, [orderId])).amount, 500);
  const missingKey = await api.request(requestPath, {
    token: customer.accessToken, method: "POST", body,
  });
  assert.equal(missingKey.status, 400);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_refund_requests WHERE order_id=?", [orderId])).n, 2);
});

test("ambiguous legacy fulfillment is admin-visible, farmer-private, and auditable when assigned", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "Legacy Privacy Customer");
  const formerFarmer = await signup(api, "Former Farmer", "farmer");
  const currentFarmer = await signup(api, "Current Farmer", "farmer");
  const admin = await signup(api, "Legacy Review Admin", "admin");
  const productId = await product(api.db, currentFarmer.user.id, "Legacy field beans");
  const order = await run(api.db, `INSERT INTO orders(user_id,items,total,status,payment_status,currency,address,legacy,
      subtotal_minor,discount_minor,payable_minor,paid_at)
    VALUES(?,?,10,'confirmed','paid','INR',?,0,1000,0,1000,CURRENT_TIMESTAMP)`,
  [customer.user.id, JSON.stringify([{ productId, name: "Legacy field beans", price: 10, qty: 1 }]), JSON.stringify(ADDRESS)]);
  const fulfillmentResult = await run(api.db, `INSERT INTO order_fulfillments
    (order_id,farmer_user_id,status,items_snapshot_json,ownership_status,created_at,updated_at)
    VALUES(?,?, 'confirmed',?,'legacy_unassigned',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  [order.lastID, null, JSON.stringify([{ productId, name: "Legacy field beans", price: 10, qty: 1, farmerUserId: null }])]);
  const fulfillmentId = fulfillmentResult.lastID;
  await run(api.db, `INSERT INTO farmer_delivery_profiles
    (farmer_user_id,configured,delivery_enabled,pickup_enabled,coverage_mode,preparation_min_minutes,
      preparation_max_minutes,delivery_location_consent)
    VALUES(?,1,1,0,'pincode',10,30,1)`, [currentFarmer.user.id]);
  await run(api.db, "INSERT INTO farmer_delivery_pincodes(farmer_user_id,pin_code) VALUES(?,'570001')", [currentFarmer.user.id]);
  const legacyQuote = await run(api.db, `INSERT INTO order_delivery_quotes
    (order_id,farmer_user_id,farmer_group_key,selected_method,available_methods_json,coverage_result,quoted_at)
    VALUES(?,NULL,'legacy_unassigned','delivery','[\"delivery\"]','unknown',CURRENT_TIMESTAMP)`, [order.lastID]);
  await run(api.db, "INSERT INTO order_delivery_quote_fulfillments(quote_id,fulfillment_id) VALUES(?,?)", [legacyQuote.lastID, fulfillmentId]);

  for (const farmer of [formerFarmer, currentFarmer]) {
    const listing = await api.request("/farmer/orders", { token: farmer.accessToken });
    assert.equal(listing.status, 200);
    assert.equal(listing.data.orders.some((entry) => entry.fulfillment.id === fulfillmentId), false);
  }
  const adminQueue = await api.request("/admin/order-requests/fulfillments", { token: admin.accessToken });
  const ambiguous = adminQueue.data.fulfillments.find((entry) => entry.fulfillment.id === fulfillmentId);
  assert.ok(ambiguous);
  assert.equal(ambiguous.fulfillment.ownershipStatus, "legacy_unassigned");
  assert.equal(ambiguous.order.address.street, ADDRESS.street);

  const unauthorizedAssignment = await api.request(`/admin/order-requests/fulfillments/${fulfillmentId}/assignment`, {
    token: currentFarmer.accessToken, method: "PATCH",
    body: { farmerUserId: currentFarmer.user.id, reason: "Attempt unauthorized assignment" },
  });
  assert.equal(unauthorizedAssignment.status, 403);
  assert.equal((await get(api.db, "SELECT farmer_user_id FROM order_fulfillments WHERE id=?", [fulfillmentId])).farmer_user_id, null);

  const assigned = await api.request(`/admin/order-requests/fulfillments/${fulfillmentId}/assignment`, {
    token: admin.accessToken, method: "PATCH",
    body: { farmerUserId: currentFarmer.user.id, reason: "Admin verified current fulfillment responsibility" },
  });
  assert.equal(assigned.status, 201, JSON.stringify(assigned.data));
  assert.equal(assigned.data.assignment.to_farmer_user_id, currentFarmer.user.id);
  assert.equal(assigned.data.assignment.actor_user_id, admin.user.id);
  const assignedFulfillment = await get(api.db, "SELECT ownership_status,farmer_user_id,responsible_farmer_user_id FROM order_fulfillments WHERE id=?", [fulfillmentId]);
  assert.equal(assignedFulfillment.ownership_status, "admin_assigned");
  assert.equal(assignedFulfillment.farmer_user_id, null, "the ambiguous historical seller attribution remains unknown");
  assert.equal(assignedFulfillment.responsible_farmer_user_id, currentFarmer.user.id);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_fulfillment_assignment_events WHERE fulfillment_id=?", [fulfillmentId])).n, 1);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_fulfillment_responsibility_events WHERE fulfillment_id=?", [fulfillmentId])).n, 1);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_status_events WHERE event_key=?", [
    `fulfillment:${fulfillmentId}:admin-assigned`,
  ])).n, 1);
  assert.equal((await api.request("/farmer/orders", { token: formerFarmer.accessToken })).data.orders.some((entry) => entry.fulfillment.id === fulfillmentId), false);
  const newOwnerOrders = await api.request("/farmer/orders", { token: currentFarmer.accessToken });
  const newlyAssigned = newOwnerOrders.data.orders.find((entry) => entry.fulfillment.id === fulfillmentId);
  assert.ok(newlyAssigned);
  assert.equal(newlyAssigned.order.address.street, ADDRESS.street);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentId}/status`, {
    token: formerFarmer.accessToken, method: "POST", body: { status: "processing" },
  })).status, 404);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentId}/status`, {
    token: currentFarmer.accessToken, method: "POST", body: { status: "processing" },
  })).status, 200);
  assert.equal((await api.request(`/admin/order-requests/fulfillments/${fulfillmentId}/assignment`, {
    token: admin.accessToken, method: "PATCH",
    body: { farmerUserId: formerFarmer.user.id, reason: "Attempt duplicate assignment" },
  })).status, 404);
});

test("customer tracking, farmer isolation, cancellation stock release, audited refunds and notifications", async (t) => {
  const api = await harness(t);
  const customer = await signup(api, "Tracking Customer");
  const otherCustomer = await signup(api, "Other Customer");
  const farmerA = await signup(api, "Farmer A", "farmer");
  const farmerB = await signup(api, "Farmer B", "farmer");
  const admin = await signup(api, "Order Admin", "admin");
  const productA = await product(api.db, farmerA.user.id, "Farmer A carrots");
  const productB = await product(api.db, farmerB.user.id, "Farmer B potatoes");
  const checkout = await api.request("/orders", {
    token: customer.accessToken,
    method: "POST",
    body: { items: [{ productId: productA, quantity: 1 }, { productId: productB, quantity: 1 }], address: ADDRESS },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.data));
  const orderId = checkout.data.order.id;
  assert.deepEqual(await pay(api.db, orderId, 2000).then((result) => [result.outcome, result.order.payment_status]), ["applied", "paid"]);
  const fulfillments = await all(api.db, "SELECT * FROM order_fulfillments WHERE order_id=? ORDER BY farmer_user_id", [orderId]);
  assert.equal(fulfillments.length, 2);
  const fulfillmentA = fulfillments.find((entry) => entry.farmer_user_id === farmerA.user.id);
  const fulfillmentB = fulfillments.find((entry) => entry.farmer_user_id === farmerB.user.id);

  const details = await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(details.status, 200);
  assert.equal(details.data.trackingStatus, "confirmed");
  assert.ok(details.data.events.some((event) => event.event_type === "order_placed"));
  assert.equal(Object.hasOwn(details.data.fulfillments[0].items[0], "farmerUserId"), false);
  assert.equal((await api.request(`/order-tracking/orders/${orderId}`, { token: otherCustomer.accessToken })).status, 404);

  const farmerAOrders = await api.request("/farmer/orders", { token: farmerA.accessToken });
  assert.equal(farmerAOrders.status, 200);
  assert.equal(farmerAOrders.data.orders.length, 1);
  assert.equal(farmerAOrders.data.orders[0].items[0].name, "Farmer A carrots");
  assert.equal(JSON.stringify(farmerAOrders.data).includes(ADDRESS.phone), false);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentA.id}/accept`, { token: farmerB.accessToken, method: "POST" })).status, 404);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentA.id}/status`, {
    token: farmerB.accessToken, method: "POST", body: { status: "delivered" },
  })).status, 404);
  assert.equal((await api.request(`/farmer/orders/${fulfillmentA.id}/status`, {
    token: farmerA.accessToken, method: "POST", body: { status: "delivered" },
  })).status, 409);

  const cancel = await api.request(`/order-tracking/orders/${orderId}/cancellation-requests`, {
    token: customer.accessToken, method: "POST", body: { fulfillmentId: fulfillmentB.id, reason: "Please cancel this shipment" },
  });
  assert.equal(cancel.status, 201, JSON.stringify(cancel.data));
  const duplicateCancel = await api.request(`/order-tracking/orders/${orderId}/cancellation-requests`, {
    token: customer.accessToken, method: "POST", body: { fulfillmentId: fulfillmentB.id },
  });
  assert.equal(duplicateCancel.status, 200);
  assert.equal(duplicateCancel.data.request.id, cancel.data.request.id);
  const decision = await api.request(`/farmer/orders/cancellation-requests/${cancel.data.request.id}/decision`, {
    token: farmerB.accessToken, method: "POST", body: { decision: "approved", reason: "Not available" },
  });
  assert.equal(decision.status, 200, JSON.stringify(decision.data));
  assert.equal(decision.data.request.status, "approved");
  assert.equal(decision.data.refundRequest.status, "requested");
  assert.equal((await get(api.db, "SELECT quantity FROM products WHERE id=?", [productB])).quantity, 5);
  assert.equal((await get(api.db, "SELECT payment_status FROM orders WHERE id=?", [orderId])).payment_status, "paid");
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM payment_refund_events WHERE order_id=?", [orderId])).n, 0);
  assert.equal((await api.request(`/farmer/orders/cancellation-requests/${cancel.data.request.id}/decision`, {
    token: farmerB.accessToken, method: "POST", body: { decision: "approved" },
  })).data.replayed, true);

  const refundId = decision.data.refundRequest.id;
  assert.equal((await api.request(`/admin/order-requests/refunds/${refundId}/status`, {
    token: customer.accessToken, method: "PATCH", body: { status: "under_review" },
  })).status, 403);
  for (const status of ["under_review", "approved", "processing"]) {
    const updated = await api.request(`/admin/order-requests/refunds/${refundId}/status`, {
      token: admin.accessToken, method: "PATCH", body: { status, reason: "Reviewed manually" },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.data));
  }
  const intentId = `intent_m11_${orderId}`;
  const verifiedRefund = await applyRefundSucceeded(api.db, {
    orderId,
    provider: "m11-test",
    providerEventId: `refund_m11_${refundId}`,
    amountMinor: 1000,
    currency: "INR",
    providerPaymentIntentId: intentId,
    providerPaymentReference: `payment_m11_${orderId}`,
    refundRequestId: refundId,
    verifiedAt: new Date().toISOString(),
  });
  assert.equal(verifiedRefund.outcome, "applied");
  assert.equal((await get(api.db, "SELECT status FROM order_refund_requests WHERE id=?", [refundId])).status, "completed");
  assert.equal((await get(api.db, "SELECT payment_status FROM orders WHERE id=?", [orderId])).payment_status, "paid");

  const accepted = await api.request(`/farmer/orders/${fulfillmentA.id}/accept`, { token: farmerA.accessToken, method: "POST" });
  assert.equal(accepted.status, 200);
  const concurrent = await Promise.all([
    api.request(`/farmer/orders/${fulfillmentA.id}/status`, { token: farmerA.accessToken, method: "POST", body: { status: "processing" } }),
    api.request(`/farmer/orders/${fulfillmentA.id}/status`, { token: farmerA.accessToken, method: "POST", body: { status: "processing" } }),
  ]);
  assert.deepEqual(concurrent.map((result) => result.status), [200, 200]);
  for (const status of ["packed", "dispatched", "in_transit", "out_for_delivery", "delivered"]) {
    const updated = await api.request(`/farmer/orders/${fulfillmentA.id}/status`, {
      token: farmerA.accessToken, method: "POST", body: { status },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.data));
  }
  const after = await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(after.status, 200);
  assert.equal(after.data.trackingStatus, "partially_fulfilled");
  assert.equal(after.data.refundRequests.find((entry) => entry.id === refundId).status, "completed");
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM order_status_events WHERE event_key LIKE ?", [`fulfillment:${fulfillmentA.id}:status:%`])).n, 6);
  const processingNotifications = await all(api.db, "SELECT user_id FROM user_notifications WHERE event_key=? ORDER BY user_id", [
    `fulfillment:${fulfillmentA.id}:status:processing`,
  ]);
  assert.deepEqual(processingNotifications.map((row) => row.user_id), [customer.user.id, farmerA.user.id],
    "concurrent duplicate status requests must notify each recipient exactly once");

  const notifications = await api.request("/notifications", { token: customer.accessToken });
  assert.equal(notifications.status, 200);
  const placed = notifications.data.notifications.find((entry) => entry.event_type === "order_placed");
  assert.ok(placed);
  const read = await api.request(`/notifications/${placed.id}/read`, { token: customer.accessToken, method: "PATCH" });
  assert.equal(read.status, 200);
  assert.equal((await api.request(`/notifications/${placed.id}/read`, { token: otherCustomer.accessToken, method: "PATCH" })).status, 404);
  const emailRows = await all(api.db, `SELECT category,to_email,recipient_ciphertext,payload_ciphertext FROM email_outbox
    WHERE subject IN ('Order placed','Payment confirmed','Fulfillment ready','Cancellation requested')`);
  assert.ok(emailRows.length > 0);
  assert.ok(emailRows.every((row) => row.category === "security_notification" && row.to_email === null && row.recipient_ciphertext && row.payload_ciphertext));

  const platformProduct = await product(api.db, farmerA.user.id, "Legacy platform-owned item");
  await run(api.db, "UPDATE products SET owner_user_id=NULL WHERE id=?", [platformProduct]);
  const platformCheckout = await api.request("/orders", {
    token: otherCustomer.accessToken,
    method: "POST",
    body: { items: [{ productId: platformProduct, quantity: 1 }], address: ADDRESS },
  });
  assert.equal(platformCheckout.status, 201, JSON.stringify(platformCheckout.data));
  const platformOrderId = platformCheckout.data.order.id;
  assert.equal((await pay(api.db, platformOrderId, 1000)).outcome, "applied");
  const platformQueue = await api.request("/admin/order-requests/fulfillments?status=confirmed", { token: admin.accessToken });
  assert.equal(platformQueue.status, 200);
  assert.equal(platformQueue.data.fulfillments.length, 1);
  const platformFulfillmentId = platformQueue.data.fulfillments[0].fulfillment.id;
  assert.equal((await api.request(`/farmer/orders/${platformFulfillmentId}/status`, {
    token: farmerA.accessToken, method: "POST", body: { status: "processing" },
  })).status, 404);
  assert.equal((await api.request(`/admin/order-requests/fulfillments/${platformFulfillmentId}/status`, {
    token: otherCustomer.accessToken, method: "POST", body: { status: "processing" },
  })).status, 403);
  const started = await api.request(`/admin/order-requests/fulfillments/${platformFulfillmentId}/status`, {
    token: admin.accessToken, method: "POST", body: { status: "processing" },
  });
  assert.equal(started.status, 200);
  assert.equal((await api.request(`/admin/order-requests/fulfillments/${platformFulfillmentId}/status`, {
    token: admin.accessToken, method: "POST", body: { status: "processing" },
  })).data.replayed, true);
  for (const status of ["packed", "dispatched", "in_transit", "delivered"]) {
    const updated = await api.request(`/admin/order-requests/fulfillments/${platformFulfillmentId}/status`, {
      token: admin.accessToken, method: "POST", body: { status },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.data));
  }
  assert.equal((await get(api.db, "SELECT status FROM order_fulfillments WHERE id=?", [platformFulfillmentId])).status, "delivered");
});
