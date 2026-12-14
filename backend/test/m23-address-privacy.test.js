"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m23-address-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "true",
  JWT_SECRET: "m23-address-privacy-test-secret-never-use-in-production",
  DB_FILE: ":memory:",
  ENV_FILE: path.join(tempRoot, "absent.env"),
  EMAIL_PROVIDER: "test",
  EMAIL_OUTBOX_ENCRYPTION_KEY: "33".repeat(32),
  ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
  ORDER_ADDRESS_ENCRYPTION_KEY_V1: "44".repeat(32),
});

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { createApp } = require("../index");
const { applyPaymentSucceeded, bindProviderPaymentIntent } = require("../orderLifecycle");
const { readOrderAddress } = require("../orderAddressCrypto");

let sequence = 0;
const address = {
  name: "M23 Address Customer", phone: "+91 98765 43210", street: "12 M23 Private Road",
  city: "Mysuru", pincode: "570001",
};

async function setup(t) {
  const directory = fs.mkdtempSync(path.join(tempRoot, "case-"));
  const db = database.createDatabase(path.join(directory, "test.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const api = {
    db,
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
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return api;
}

async function signup(api, name, role = "customer") {
  sequence += 1;
  const response = await api.request("/auth/signup", {
    method: "POST", body: { name, email: `m23-address-${sequence}@example.test`, password: "m23-address-password-123" },
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const id = response.data.user.id;
  await run(api.db, "UPDATE users SET email_verified=1,role=?,is_admin=? WHERE id=?", [role, role === "admin" ? 1 : 0, id]);
  if (role === "farmer") await run(api.db,
    "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [id, `${name} Farm`, name]);
  return { ...response.data, id };
}

async function addProduct(db, farmerId, name) {
  const category = await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,updated_at)
    VALUES(?,?,?, 'M23 privacy test offer',10,1000,'kg','kg',5,0,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), category.id]);
  return result.lastID;
}

test("migration 42 is additive, repeatable, and preserves pre-existing plaintext snapshots", async (t) => {
  const api = await setup(t);
  const customer = await signup(api, "Migration Customer");
  const legacyAddress = JSON.stringify({ name: "History Customer", phone: "1234567890", street: "Old Kept Road", city: "Mysuru", pincode: "570001" });
  const inserted = await run(api.db, `INSERT INTO orders(user_id,items,total,status,address,legacy)
    VALUES(?, '[]', 0, 'Placed', ?, 1)`, [customer.id, legacyAddress]);
  await database.migrateDatabase(api.db);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM schema_migrations WHERE version=42")).n, 1);
  const row = await get(api.db, "SELECT * FROM orders WHERE id=?", [inserted.lastID]);
  assert.equal(row.address, legacyAddress);
  assert.deepEqual(readOrderAddress(row), JSON.parse(legacyAddress));
  assert.equal((await all(api.db, "PRAGMA foreign_key_check")).length, 0);
});

test("new snapshots are encrypted, role-scoped, and independent per farmer fulfillment", async (t) => {
  const api = await setup(t);
  const customer = await signup(api, "M23 Buyer");
  const otherCustomer = await signup(api, "M23 Other Buyer");
  const farmerA = await signup(api, "M23 Farmer A", "farmer");
  const farmerB = await signup(api, "M23 Farmer B", "farmer");
  const unrelatedFarmer = await signup(api, "M23 Farmer C", "farmer");
  const admin = await signup(api, "M23 Admin", "admin");
  const productA = await addProduct(api.db, farmerA.id, "M23 Farmer A Beans");
  const productB = await addProduct(api.db, farmerB.id, "M23 Farmer B Millet");

  const checkout = await api.request("/orders", {
    token: customer.accessToken,
    method: "POST",
    headers: { "Idempotency-Key": "m23-address-order-001" },
    body: { address, items: [{ productId: productA, quantity: 1 }, { productId: productB, quantity: 1 }] },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.data));
  assert.equal(checkout.headers.get("cache-control"), "no-store");
  assert.deepEqual(checkout.data.order.address, address);
  assert.equal(JSON.stringify(checkout.data).includes("order_address_ciphertext"), false);

  const orderId = checkout.data.order.id;
  const stored = await get(api.db, "SELECT * FROM orders WHERE id=?", [orderId]);
  assert.deepEqual(JSON.parse(stored.address), {});
  assert.ok(stored.order_address_ciphertext);
  assert.equal(stored.order_address_ciphertext.includes(address.street), false);
  assert.equal(stored.order_address_nonce.length, 16);
  assert.equal(stored.order_address_authentication_tag.length, 24);
  assert.equal(stored.order_address_format_version, 2);
  assert.equal(stored.order_address_key_version, 1);

  const orders = await api.request("/orders", { token: customer.accessToken });
  const detail = await api.request(`/orders/${orderId}`, { token: customer.accessToken });
  const tracking = await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(orders.status, 200);
  assert.equal(orders.data.orders[0].address.street, address.street);
  assert.equal(detail.data.order.address.street, address.street);
  assert.equal(tracking.data.order.address.street, address.street);
  for (const response of [orders, detail, tracking]) {
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(JSON.stringify(response.data).includes("order_address_ciphertext"), false);
  }
  assert.equal((await api.request(`/orders/${orderId}`, { token: otherCustomer.accessToken })).status, 404);
  assert.equal((await api.request(`/order-tracking/orders/${orderId}`, { token: otherCustomer.accessToken })).status, 404);

  await run(api.db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('m23-test','M23 test',1)");
  const intent = `m23-address-intent-${orderId}`;
  await bindProviderPaymentIntent(api.db, { orderId, provider: "m23-test", providerPaymentIntentId: intent, providerPaymentReference: intent });
  const paid = await applyPaymentSucceeded(api.db, {
    orderId, provider: "m23-test", providerEventId: `m23-address-event-${orderId}`, amountMinor: 2000,
    currency: "INR", providerPaymentIntentId: intent, providerPaymentReference: intent, verifiedAt: new Date().toISOString(),
  });
  assert.equal(paid.outcome, "applied");
  const fulfillments = await all(api.db, "SELECT id,farmer_user_id,items_snapshot_json FROM order_fulfillments WHERE order_id=? ORDER BY farmer_user_id", [orderId]);
  assert.equal(fulfillments.length, 2);
  const fulfillmentA = fulfillments.find((item) => Number(item.farmer_user_id) === farmerA.id);
  const fulfillmentB = fulfillments.find((item) => Number(item.farmer_user_id) === farmerB.id);
  assert.ok(fulfillmentA && fulfillmentB);

  const farmerAOrders = await api.request("/farmer/orders", { token: farmerA.accessToken });
  const farmerBOrders = await api.request("/farmer/orders", { token: farmerB.accessToken });
  const unrelatedOrders = await api.request("/farmer/orders", { token: unrelatedFarmer.accessToken });
  assert.equal(farmerAOrders.data.orders.length, 1);
  assert.equal(farmerBOrders.data.orders.length, 1);
  assert.equal(unrelatedOrders.data.orders.length, 0);
  assert.equal(farmerAOrders.data.orders[0].fulfillment.id, fulfillmentA.id);
  assert.equal(farmerBOrders.data.orders[0].fulfillment.id, fulfillmentB.id);
  assert.deepEqual(farmerAOrders.data.orders[0].items.map((item) => item.productId), [productA]);
  assert.deepEqual(farmerBOrders.data.orders[0].items.map((item) => item.productId), [productB]);
  for (const response of [farmerAOrders, farmerBOrders]) {
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal("phone" in response.data.orders[0].order.address, false);
    assert.equal(JSON.stringify(response.data).includes("order_address_ciphertext"), false);
  }
  assert.equal((await api.request(`/farmer/orders/${fulfillmentB.id}/status`, {
    token: farmerA.accessToken, method: "POST", body: { status: "processing" },
  })).status, 404);

  const deniedAdminView = await api.request(`/admin/order-oversight/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(deniedAdminView.status, 403);
  const adminView = await api.request(`/admin/order-oversight/orders/${orderId}`, { token: admin.accessToken });
  assert.equal(adminView.status, 200, JSON.stringify(adminView.data));
  assert.equal(adminView.data.order.address.pincode, address.pincode);
  assert.equal("street" in adminView.data.order.address, false);
  assert.equal(JSON.stringify(adminView.data).includes("order_address_ciphertext"), false);

  const exception = await api.request(`/admin/order-requests/fulfillments/${fulfillmentA.id}/delivery-exceptions`, {
    token: admin.accessToken, method: "POST", body: { reason: "M23 privacy review exception" },
  });
  assert.equal(exception.status, 201, JSON.stringify(exception.data));
  const exceptions = await api.request("/admin/order-requests/delivery-exceptions?status=all", { token: admin.accessToken });
  assert.equal(exceptions.status, 200, JSON.stringify(exceptions.data));
  assert.equal(exceptions.headers.get("cache-control"), "no-store");
  // M23.6 keeps street-level addresses out of the exception queue. Only the
  // verified destination PIN remains for operational handling.
  assert.equal(exceptions.data.exceptions[0].destinationPin, address.pincode);
  assert.equal(JSON.stringify(exceptions.data).includes(address.street), false);
  assert.equal(JSON.stringify(exceptions.data).includes("order_address_ciphertext"), false);

  const missingKey = process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1;
  process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "";
  const beforeOrders = (await get(api.db, "SELECT COUNT(*) AS n FROM orders")).n;
  const beforeStock = (await get(api.db, "SELECT quantity FROM products WHERE id=?", [productA])).quantity;
  const failedWrite = await api.request("/orders", {
    token: customer.accessToken, method: "POST", headers: { "Idempotency-Key": "m23-address-order-002" },
    body: { address: { ...address, street: "13 No Key Road" }, items: [{ productId: productA, quantity: 1 }] },
  });
  process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = missingKey;
  assert.equal(failedWrite.status, 503);
  assert.equal(JSON.stringify(failedWrite.data).includes("No Key Road"), false);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS n FROM orders")).n, beforeOrders);
  assert.equal((await get(api.db, "SELECT quantity FROM products WHERE id=?", [productA])).quantity, beforeStock);

  await run(api.db, "UPDATE orders SET order_address_authentication_tag=? WHERE id=?", [Buffer.alloc(16).toString("base64"), orderId]);
  const tamperedRead = await api.request(`/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(tamperedRead.status, 500);
  assert.equal(JSON.stringify(tamperedRead.data).includes(address.street), false);
  assert.equal(JSON.stringify(tamperedRead.data).includes("authenticationTag"), false);
});
