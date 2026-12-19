"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m12-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
  ORDER_ADDRESS_ENCRYPTION_KEY_V1: "dd".repeat(32),
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "true",
  JWT_SECRET: "m12-delivery-test-secret-never-use-in-production-123",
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
  DELIVERY_ETA_MODEL_VERSION: "m12-test-v1",
});

const database = require("../db");
const { all, get, run } = require("../sqlite");
const { createApp } = require("../index");
const { applyPaymentSucceeded, bindProviderPaymentIntent } = require("../orderLifecycle");
const { readOrderAddress } = require("../orderAddressCrypto");
const { encryptDeliveryPayload } = require("../deliveryLocationCrypto");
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
    body: { name, email: `m12-${userSequence}-${Date.now()}@example.test`, password: "m12-delivery-password-123" },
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

async function productForFarmer(db, farmerId) {
  const categoryId = (await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1")).id;
  const inserted = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,updated_at)
    VALUES(?, 'M12 Pumpkin','m12 pumpkin','delivery test',10,1000,'kg','kg',4,0,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, categoryId]);
  return inserted.lastID;
}

async function configureRadiusFarmer(api, token, latitude = 12.3, longitude = 77.5) {
  return api.request("/farmer/delivery-settings", {
    token, method: "PATCH", body: {
      deliveryEnabled: true,
      pickupEnabled: true,
      coverageMode: "radius",
      radiusMeters: 5000,
      supportedPinCodes: [],
      serviceLatitude: latitude,
      serviceLongitude: longitude,
      preparationMinMinutes: 20,
      preparationMaxMinutes: 40,
      pickupAddress: "Private Farm Gate",
      pickupInstructions: "Call on arrival",
      deliveryLocationConsent: true,
    },
  });
}

test("migration 36 upgrades from 35, is repeatable, and rolls back an injected failure", async (t) => {
  const directory = fs.mkdtempSync(path.join(tempRoot, "migration-"));
  const db = database.createDatabase(path.join(directory, "upgrade.sqlite"));
  await db.ready;
  assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 46);
  for (const table of ["customer_delivery_addresses", "farmer_delivery_profiles", "farmer_delivery_pincodes",
    "order_delivery_quotes", "order_delivery_quote_fulfillments", "order_fulfillment_eta", "order_delivery_exceptions"]) {
    assert.ok((await all(db, "SELECT name FROM sqlite_master WHERE type='table' AND name=?", [table])).length, `${table} was created`);
  }
  const dropM12 = async () => {
    await run(db, "PRAGMA foreign_keys=OFF");
    for (const table of ["order_delivery_exceptions", "order_fulfillment_eta", "order_delivery_quote_fulfillments",
      "order_delivery_quotes", "farmer_delivery_pincodes", "farmer_delivery_profiles", "customer_delivery_addresses"]) {
      await run(db, `DROP TABLE IF EXISTS ${table}`);
    }
    for (const column of ["delivery_request_fingerprint", "delivery_address_id"]) {
      const columns = await all(db, "PRAGMA table_info(orders)");
      if (columns.some((entry) => entry.name === column)) await run(db, `ALTER TABLE orders DROP COLUMN ${column}`);
    }
    await run(db, "DELETE FROM schema_migrations WHERE version IN (36,37,38,39)");
    await run(db, "PRAGMA foreign_keys=ON");
  };
  try {
    await dropM12();
    assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 46);
    await run(db, `CREATE TRIGGER m12_injected_failure BEFORE INSERT ON schema_migrations
      WHEN NEW.version=36 BEGIN SELECT RAISE(ABORT,'m12 injected failure'); END`);
    await assert.rejects(database.migrateDatabase(db), /m12 injected failure/);
    assert.equal((await get(db, "SELECT MAX(version) AS version FROM schema_migrations")).version, 46);
    assert.equal((await get(db, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version=36")).count, 0);
    assert.equal((await all(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='customer_delivery_addresses'")).length, 0);
    assert.equal((await all(db, "PRAGMA table_info(orders)")).some((entry) => entry.name === "delivery_address_id"), false);
    await run(db, "DROP TRIGGER m12_injected_failure");
    await database.migrateDatabase(db);
    await database.migrateDatabase(db);
    assert.equal((await get(db, "SELECT COUNT(*) AS count FROM schema_migrations WHERE version=36")).count, 1);
    assert.equal((await all(db, "PRAGMA foreign_key_check")).length, 0);
    assert.equal((await get(db, "PRAGMA integrity_check")).integrity_check, "ok");
  } finally {
    await db.closeAsync().catch(() => {});
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("customer address ownership, encrypted snapshots, radius quotes, payment linking and audited delivery corrections", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M12 Customer");
  const otherCustomer = await signup(api, "Other M12 Customer");
  const farmer = await signup(api, "M12 Farmer", "farmer");
  const otherFarmer = await signup(api, "Other M12 Farmer", "farmer");
  const admin = await signup(api, "M12 Admin", "admin");
  const productId = await productForFarmer(api.db, farmer.userId);

  const previousKey = process.env.DELIVERY_LOCATION_ENCRYPTION_KEY;
  process.env.DELIVERY_LOCATION_ENCRYPTION_KEY = "";
  const keyUnavailable = await api.request("/customer/addresses", {
    token: customer.accessToken, method: "POST",
    body: { name: "M12 Customer", phone: "9876543210", street: "12 Delivery Road", city: "Mysuru",
      pincode: "570001", latitude: 12.31, longitude: 77.5 },
  });
  process.env.DELIVERY_LOCATION_ENCRYPTION_KEY = previousKey;
  assert.equal(keyUnavailable.status, 503);
  const partialCoordinates = await api.request("/customer/addresses", {
    token: customer.accessToken, method: "POST",
    body: { name: "M12 Customer", phone: "9876543210", street: "12 Delivery Road", city: "Mysuru",
      pincode: "570001", latitude: 12.31 },
  });
  assert.equal(partialCoordinates.status, 400);

  const settings = await configureRadiusFarmer(api, farmer.accessToken);
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  const address = {
    name: "M12 Customer", phone: "+91 98765 43210", street: "12 Delivery Road",
    city: "Mysuru", pincode: "570001", latitude: 12.31, longitude: 77.5, isDefault: true,
  };
  const createdAddress = await api.request("/customer/addresses", { token: customer.accessToken, method: "POST", body: address });
  assert.equal(createdAddress.status, 201, JSON.stringify(createdAddress.data));
  assert.equal(createdAddress.headers.get("cache-control"), "no-store");
  const addressId = createdAddress.data.address.id;
  const storedAddress = await get(api.db, "SELECT * FROM customer_delivery_addresses WHERE id=?", [addressId]);
  assert.equal(storedAddress.encrypted_payload.includes("12 Delivery Road"), false);
  assert.equal(storedAddress.encrypted_payload.includes("12.31"), false);
  assert.equal(storedAddress.is_default, 1);

  const forbiddenRead = await api.request("/customer/addresses", { token: otherCustomer.accessToken });
  assert.deepEqual(forbiddenRead.data.addresses, []);
  const forbiddenUpdate = await api.request(`/customer/addresses/${addressId}`, {
    token: otherCustomer.accessToken, method: "PATCH", body: { city: "Other City" },
  });
  assert.equal(forbiddenUpdate.status, 404);
  const forbiddenDelete = await api.request(`/customer/addresses/${addressId}`, {
    token: otherCustomer.accessToken, method: "DELETE", body: {},
  });
  assert.equal(forbiddenDelete.status, 404);

  const options = await api.request("/orders/delivery-options", {
    token: customer.accessToken, method: "POST",
    body: { items: [{ productId, quantity: 1 }], addressId },
  });
  assert.equal(options.status, 200, JSON.stringify(options.data));
  assert.equal(options.data.groups[0].coverage, "covered");
  assert.equal(options.data.groups[0].distanceType, "straight-line");
  assert.equal(options.data.groups[0].eta.approximate, true);
  assert.equal("latitude" in options.data.groups[0], false);
  const checkout = await api.request("/orders", {
    token: customer.accessToken,
    method: "POST",
    headers: { "Idempotency-Key": "m12-checkout-address-01" },
    body: { items: [{ productId, quantity: 1 }], addressId, deliveryChoices: { [productId]: "delivery" } },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.data));
  const orderId = checkout.data.order.id;
  assert.equal("coordinates" in checkout.data.order.address, false);
  const quote = await get(api.db, "SELECT * FROM order_delivery_quotes WHERE order_id=?", [orderId]);
  assert.equal(quote.selected_method, "delivery");
  assert.equal(quote.coverage_result, "covered");
  assert.equal(quote.distance_meters_rounded % 100, 0);
  assert.equal(quote.model_version, "m12-test-v1");
  assert.equal(quote.destination_fingerprint.length, 64);
  assert.equal(quote.pickup_payload_ciphertext, null);

  const replay = await api.request("/orders", {
    token: customer.accessToken,
    method: "POST",
    headers: { "Idempotency-Key": "m12-checkout-address-01" },
    body: { items: [{ productId, quantity: 1 }], addressId, deliveryChoices: { [productId]: "delivery" } },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);

  const updatedAddress = await api.request(`/customer/addresses/${addressId}`, {
    token: customer.accessToken, method: "PATCH", body: { ...address, street: "99 Updated Delivery Road" },
  });
  assert.equal(updatedAddress.status, 200);
  const deletedAddress = await api.request(`/customer/addresses/${addressId}`, {
    token: customer.accessToken, method: "DELETE", body: {},
  });
  assert.equal(deletedAddress.status, 204);
  const historicalOrder = await get(api.db, "SELECT * FROM orders WHERE id=?", [orderId]);
  assert.deepEqual(JSON.parse(historicalOrder.address), {});
  assert.equal(historicalOrder.order_address_ciphertext.includes("12 Delivery Road"), false);
  assert.equal(readOrderAddress(historicalOrder, { expectedOrderId: historicalOrder.id }).street, "12 Delivery Road");

  await run(api.db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('m12-test','M12 test',1)");
  const intent = `m12-intent-${orderId}`, reference = `m12-payment-${orderId}`;
  await bindProviderPaymentIntent(api.db, { orderId, provider: "m12-test", providerPaymentIntentId: intent, providerPaymentReference: reference });
  const payment = await applyPaymentSucceeded(api.db, {
    orderId, provider: "m12-test", providerEventId: `m12-capture-${orderId}`,
    amountMinor: 1000, currency: "INR", providerPaymentIntentId: intent,
    providerPaymentReference: reference, verifiedAt: new Date().toISOString(),
  });
  assert.equal(payment.outcome, "applied");
  const linked = await get(api.db, `SELECT f.id,e.earliest_at,e.latest_at,q.selected_method
    FROM order_delivery_quote_fulfillments qf JOIN order_fulfillments f ON f.id=qf.fulfillment_id
    JOIN order_delivery_quotes q ON q.id=qf.quote_id LEFT JOIN order_fulfillment_eta e ON e.fulfillment_id=f.id
    WHERE q.order_id=?`, [orderId]);
  assert.ok(linked);
  assert.equal(linked.selected_method, "delivery");
  assert.ok(linked.earliest_at && linked.latest_at);

  const tracking = await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(tracking.status, 200);
  assert.equal(tracking.data.fulfillments[0].delivery.distanceType, "straight-line");
  assert.equal(tracking.data.fulfillments[0].delivery.etaApproximate, true);
  assert.ok(["current", "stale"].includes(tracking.data.fulfillments[0].delivery.etaState));
  if (tracking.data.fulfillments[0].delivery.etaState === "stale") {
    assert.equal(tracking.data.fulfillments[0].delivery.etaStaleReason, "window_elapsed");
  }
  assert.equal(tracking.data.fulfillments[0].delivery.etaSource, "configured_approximation");
  assert.ok(tracking.data.fulfillments[0].delivery.etaLastUpdatedAt);
  assert.ok(tracking.data.events.some((event) => event.event_type === "delivery_eta_published"));

  const farmerOrders = await api.request("/farmer/orders", { token: farmer.accessToken });
  assert.equal(farmerOrders.status, 200);
  assert.equal(farmerOrders.data.orders.length, 1);
  assert.equal(farmerOrders.data.orders[0].fulfillment.delivery.method, "delivery");
  assert.ok(["current", "stale"].includes(farmerOrders.data.orders[0].fulfillment.delivery.etaState));
  assert.equal(farmerOrders.data.orders[0].fulfillment.delivery.etaSource, "configured_approximation");
  assert.equal("latitude" in farmerOrders.data.orders[0].order.address, false);
  const isolatedFarmerOrders = await api.request("/farmer/orders", { token: otherFarmer.accessToken });
  assert.equal(isolatedFarmerOrders.data.orders.length, 0);
  const guessedEta = await api.request(`/farmer/orders/${linked.id}/delivery-eta`, {
    token: otherFarmer.accessToken, method: "PATCH",
    body: { earliestAt: new Date(Date.now() + 3600000).toISOString(), latestAt: new Date(Date.now() + 7200000).toISOString(), reason: "Wrong farmer" },
  });
  assert.equal(guessedEta.status, 404);

  const exception = await api.request(`/admin/order-requests/fulfillments/${linked.id}/delivery-exceptions`, {
    token: admin.accessToken, method: "POST", body: { reason: "Customer could not be reached" },
  });
  assert.equal(exception.status, 201, JSON.stringify(exception.data));
  const resolve = await api.request(`/admin/order-requests/delivery-exceptions/${exception.data.exception.id}/resolve`, {
    token: admin.accessToken, method: "PATCH", body: { resolution: "Customer confirmed the delivery window" },
  });
  assert.equal(resolve.status, 200, JSON.stringify(resolve.data));
  assert.equal(resolve.data.exception.status, "resolved");
  const correction = await api.request(`/admin/order-requests/fulfillments/${linked.id}/delivery-eta`, {
    token: admin.accessToken, method: "PATCH",
    body: {
      earliestAt: new Date(Date.now() + 3 * 3600000).toISOString(),
      latestAt: new Date(Date.now() + 4 * 3600000).toISOString(),
      reason: "Traffic delay confirmed by farmer",
    },
  });
  assert.equal(correction.status, 200, JSON.stringify(correction.data));
  const afterCorrection = await api.request(`/order-tracking/orders/${orderId}`, { token: customer.accessToken });
  assert.equal(afterCorrection.data.fulfillments[0].delivery.etaSource, "admin_reported");
  assert.equal(afterCorrection.data.fulfillments[0].delivery.etaState, "current");
  const oversight = await api.request(`/admin/order-oversight/orders/${orderId}`, { token: admin.accessToken });
  assert.equal(oversight.status, 200, JSON.stringify(oversight.data));
  assert.equal(oversight.data.fulfillments[0].delivery.eta.source, "admin_reported");
  assert.equal(oversight.data.fulfillments[0].delivery.eta.state, "current");
  assert.equal(oversight.data.order.address.pincode, "570001");
  assert.equal("street" in oversight.data.order.address, false);
});

test("outside radius is rejected without reservation; unconfigured legacy farmers have unknown coverage and no ETA", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M12 Coverage Customer");
  const farmer = await signup(api, "M12 Coverage Farmer", "farmer");
  const productId = await productForFarmer(api.db, farmer.userId);
  const configured = await configureRadiusFarmer(api, farmer.accessToken);
  assert.equal(configured.status, 200);
  const outside = await api.request("/orders", {
    token: customer.accessToken, method: "POST",
    body: {
      items: [{ productId, quantity: 1 }],
      address: { name: "M12 Customer", phone: "9876543210", street: "99 Far Road", city: "Mysuru", pincode: "570001", latitude: 13.2, longitude: 78.1 },
    },
  });
  assert.equal(outside.status, 409);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM orders")).count, 0);
  assert.equal((await get(api.db, "SELECT quantity FROM products WHERE id=?", [productId])).quantity, 4);

  await run(api.db, "UPDATE farmer_delivery_profiles SET configured=0,delivery_enabled=0,pickup_enabled=0,coverage_mode=NULL,service_radius_meters=NULL,location_payload_ciphertext=NULL,location_payload_nonce=NULL,location_payload_tag=NULL,key_version=NULL,delivery_location_consent=0 WHERE farmer_user_id=?", [farmer.userId]);
  const legacyOptions = await api.request("/orders/delivery-options", {
    token: customer.accessToken, method: "POST",
    body: {
      items: [{ productId, quantity: 1 }],
      address: { name: "M12 Customer", phone: "9876543210", street: "12 Valid Road", city: "Mysuru", pincode: "570001" },
    },
  });
  assert.equal(legacyOptions.status, 200, JSON.stringify(legacyOptions.data));
  assert.equal(legacyOptions.data.groups[0].legacyUnconfigured, true);
  assert.equal(legacyOptions.data.groups[0].coverage, "unknown");
  assert.equal(legacyOptions.data.groups[0].eta, null);
});

test("PIN coverage permits explicit pickup without exposing private pickup details in quote rows", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M12 Pickup Customer");
  const farmer = await signup(api, "M12 Pickup Farmer", "farmer");
  const productId = await productForFarmer(api.db, farmer.userId);
  const settings = await api.request("/farmer/delivery-settings", {
    token: farmer.accessToken, method: "PATCH",
    body: {
      deliveryEnabled: true, pickupEnabled: true, coverageMode: "pincode", radiusMeters: null,
      supportedPinCodes: ["570001"], serviceLatitude: null, serviceLongitude: null,
      preparationMinMinutes: 20, preparationMaxMinutes: 40,
      pickupAddress: "Private Farm Gate", pickupInstructions: "Call on arrival", deliveryLocationConsent: true,
    },
  });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));

  const address = { name: "M12 Pickup Customer", phone: "9876543210", street: "12 Delivery Road", city: "Mysuru", pincode: "570001" };
  const options = await api.request("/orders/delivery-options", {
    token: customer.accessToken, method: "POST",
    body: { items: [{ productId, quantity: 1 }], address },
  });
  assert.equal(options.status, 200, JSON.stringify(options.data));
  assert.equal(options.data.groups[0].coverage, "covered");
  assert.equal(options.data.groups[0].distanceMeters, null);
  assert.equal(options.data.groups[0].eta, null);
  assert.equal(options.data.groups[0].privatePickupDetails, undefined);

  const outside = await api.request("/orders", {
    token: customer.accessToken, method: "POST",
    body: { items: [{ productId, quantity: 1 }], address: { ...address, pincode: "570002" },
      deliveryChoices: { [productId]: "delivery" } },
  });
  assert.equal(outside.status, 409);

  const pickup = await api.request("/orders", {
    token: customer.accessToken, method: "POST",
    body: { items: [{ productId, quantity: 1 }], address, deliveryChoices: { [productId]: "pickup" } },
  });
  assert.equal(pickup.status, 201, JSON.stringify(pickup.data));
  const quote = await get(api.db, "SELECT selected_method,pickup_payload_ciphertext FROM order_delivery_quotes WHERE order_id=?",
    [pickup.data.order.id]);
  assert.equal(quote.selected_method, "pickup");
  assert.ok(quote.pickup_payload_ciphertext);

  await run(api.db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('m12-pickup-test','M12 pickup test',1)");
  const intent = `m12-pickup-intent-${pickup.data.order.id}`;
  await bindProviderPaymentIntent(api.db, {
    orderId: pickup.data.order.id, provider: "m12-pickup-test",
    providerPaymentIntentId: intent, providerPaymentReference: `m12-pickup-reference-${pickup.data.order.id}`,
  });
  await applyPaymentSucceeded(api.db, {
    orderId: pickup.data.order.id, provider: "m12-pickup-test",
    providerEventId: `m12-pickup-capture-${pickup.data.order.id}`, amountMinor: 1000, currency: "INR",
    providerPaymentIntentId: intent, providerPaymentReference: `m12-pickup-reference-${pickup.data.order.id}`,
    verifiedAt: new Date().toISOString(),
  });
  const farmerOrders = await api.request("/farmer/orders", { token: farmer.accessToken });
  assert.equal(farmerOrders.status, 200);
  assert.deepEqual(farmerOrders.data.orders[0].fulfillment.delivery.pickupDetails, {
    pickupAddress: "Private Farm Gate", pickupInstructions: "Call on arrival",
  }, JSON.stringify(farmerOrders.data));
  const customerTracking = await api.request(`/order-tracking/orders/${pickup.data.order.id}`, { token: customer.accessToken });
  assert.deepEqual(customerTracking.data.fulfillments[0].delivery.pickupDetails, {
    pickupAddress: "Private Farm Gate", pickupInstructions: "Call on arrival",
  });
  const otherFarmer = await signup(api, "M12 Unrelated Pickup Farmer", "farmer");
  const isolatedPickupOrders = await api.request("/farmer/orders", { token: otherFarmer.accessToken });
  assert.equal(isolatedPickupOrders.data.orders.length, 0);
});

test("malformed persisted farmer coordinates never produce distance or radius delivery coverage", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M23 Location Customer");
  const farmer = await signup(api, "M23 Location Farmer", "farmer");
  const productId = await productForFarmer(api.db, farmer.userId);

  const malformedWrite = await configureRadiusFarmer(api, farmer.accessToken, "12.3", 77.5);
  assert.equal(malformedWrite.status, 400);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM farmer_delivery_profiles WHERE farmer_user_id=?", [farmer.userId])).count, 0);
  const configured = await configureRadiusFarmer(api, farmer.accessToken);
  assert.equal(configured.status, 200, JSON.stringify(configured.data));

  // Simulate a previously persisted but authenticated malformed profile payload.
  // Normal writes reject this value; the read/calculation path must also fail closed.
  const invalidCoordinates = encryptDeliveryPayload({
    latitude: 91, longitude: 77.5, pickupAddress: "Private Farm Gate", pickupInstructions: "Call on arrival",
  }, { purpose: "farmer-profile" });
  await run(api.db, `UPDATE farmer_delivery_profiles SET location_payload_ciphertext=?,location_payload_nonce=?,
    location_payload_tag=?,key_version=? WHERE farmer_user_id=?`,
  [invalidCoordinates.ciphertext, invalidCoordinates.nonce, invalidCoordinates.authenticationTag,
    invalidCoordinates.keyVersion, farmer.userId]);

  const address = { name: "M23 Location Customer", phone: "9876543210", street: "12 Delivery Road", city: "Mysuru",
    pincode: "570001", latitude: 12.31, longitude: 77.5 };
  const options = await api.request("/orders/delivery-options", {
    token: customer.accessToken, method: "POST", body: { items: [{ productId, quantity: 1 }], address },
  });
  assert.equal(options.status, 200, JSON.stringify(options.data));
  assert.deepEqual(options.data.groups[0].availableMethods, ["pickup"]);
  assert.equal(options.data.groups[0].coverage, "unknown");
  assert.equal(options.data.groups[0].distanceMeters, null);
  assert.equal(options.data.groups[0].eta, null);
  assert.equal("serviceLatitude" in options.data.groups[0], false);
  assert.equal("serviceLongitude" in options.data.groups[0], false);

  const forgedQuote = await api.request("/orders/delivery-options", {
    token: customer.accessToken, method: "POST",
    body: { items: [{ productId, quantity: 1 }], address, farmerUserId: farmer.userId, distanceMeters: 0, coverage: "covered" },
  });
  assert.equal(forgedQuote.status, 400);
  const forgedCheckout = await api.request("/orders", {
    token: customer.accessToken, method: "POST",
    body: { items: [{ productId, quantity: 1 }], address, farmerUserId: farmer.userId, distanceMeters: 0, coverage: "covered" },
  });
  assert.equal(forgedCheckout.status, 400);

  const deliveryCheckout = await api.request("/orders", {
    token: customer.accessToken, method: "POST",
    body: { items: [{ productId, quantity: 1 }], address, deliveryChoices: { [productId]: "delivery" } },
  });
  assert.equal(deliveryCheckout.status, 409);
  assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM orders")).count, 0);

  const pickupCheckout = await api.request("/orders", {
    token: customer.accessToken, method: "POST",
    body: { items: [{ productId, quantity: 1 }], address, deliveryChoices: { [productId]: "pickup" } },
  });
  assert.equal(pickupCheckout.status, 201, JSON.stringify(pickupCheckout.data));

  // PIN coverage remains independent of optional coordinates, but distance/ETA
  // must remain unavailable when the stored point is malformed.
  await run(api.db, "UPDATE farmer_delivery_profiles SET coverage_mode='pincode',service_radius_meters=NULL WHERE farmer_user_id=?", [farmer.userId]);
  await run(api.db, "INSERT INTO farmer_delivery_pincodes(farmer_user_id,pin_code) VALUES(?,?)", [farmer.userId, "570001"]);
  const pinOptions = await api.request("/orders/delivery-options", {
    token: customer.accessToken, method: "POST", body: { items: [{ productId, quantity: 1 }], address },
  });
  assert.equal(pinOptions.status, 200, JSON.stringify(pinOptions.data));
  assert.equal(pinOptions.data.groups[0].coverage, "covered");
  assert.equal(pinOptions.data.groups[0].distanceMeters, null);
  assert.equal(pinOptions.data.groups[0].eta, null);
});

test("pickup settings require both private fields and marketplace advertises only complete pickup", async (t) => {
  const api = await createHarness(t);
  const farmer = await signup(api, "M23 Pickup Settings Farmer", "farmer");
  const productId = await productForFarmer(api.db, farmer.userId);
  const valid = {
    deliveryEnabled: false, pickupEnabled: true, coverageMode: null, radiusMeters: null,
    supportedPinCodes: [], serviceLatitude: null, serviceLongitude: null,
    preparationMinMinutes: 10, preparationMaxMinutes: 20,
    pickupAddress: "  Farm gate  ", pickupInstructions: "  Call on arrival  ", deliveryLocationConsent: true,
  };
  const save = (body) => api.request("/farmer/delivery-settings", { token: farmer.accessToken, method: "PATCH", body });

  const invalidCases = [
    { ...valid, pickupAddress: "" },
    { ...valid, pickupAddress: "   " },
    { ...valid, pickupAddress: null },
    { ...valid, pickupInstructions: "" },
    { ...valid, pickupInstructions: "   " },
    { ...valid, pickupInstructions: null },
  ];
  const missingAddress = { ...valid };
  delete missingAddress.pickupAddress;
  const missingInstructions = { ...valid };
  delete missingInstructions.pickupInstructions;
  invalidCases.push(missingAddress, missingInstructions);
  for (const body of invalidCases) {
    const response = await save(body);
    assert.equal(response.status, 400, JSON.stringify(response.data));
    const expected = body.pickupAddress === undefined || (typeof body.pickupAddress === "string" && !body.pickupAddress.trim())
      || body.pickupAddress === null ? /pickup address/i : /pickup instructions/i;
    assert.match(response.data.error, expected);
  }
  assert.equal((await api.request("/farmer/delivery-settings", { token: farmer.accessToken })).data.settings.configured, false);

  const saved = await save(valid);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const read = await api.request("/farmer/delivery-settings", { token: farmer.accessToken });
  assert.equal(read.data.settings.pickupEnabled, true);
  assert.equal(read.data.settings.pickupAddress, "Farm gate");
  assert.equal(read.data.settings.pickupInstructions, "Call on arrival");
  const profile = await get(api.db, "SELECT * FROM farmer_delivery_profiles WHERE farmer_user_id=?", [farmer.userId]);
  assert.equal(profile.pickup_enabled, 1);
  assert.equal(profile.location_payload_ciphertext.includes("Farm gate"), false);
  assert.equal(profile.location_payload_ciphertext.includes("Call on arrival"), false);

  const rejectedAfterSave = await save({ ...valid, pickupInstructions: "   " });
  assert.equal(rejectedAfterSave.status, 400);
  const unchanged = await api.request("/farmer/delivery-settings", { token: farmer.accessToken });
  assert.equal(unchanged.data.settings.pickupAddress, "Farm gate");
  assert.equal(unchanged.data.settings.pickupInstructions, "Call on arrival");

  const complete = await api.request(`/marketplace/products/${productId}/offers`);
  assert.equal(complete.status, 200, JSON.stringify(complete.data));
  const completeOffer = complete.data.offers.find((offer) => offer.product_id === productId);
  assert.ok(completeOffer);
  assert.equal(completeOffer.pickup_available, true);
  assert.equal(JSON.stringify(complete.data).includes("Farm gate"), false);
  assert.equal(JSON.stringify(complete.data).includes("Call on arrival"), false);

  const halfConfigured = encryptDeliveryPayload({
    latitude: 12.3, longitude: 77.5, pickupAddress: "Only the farm gate", pickupInstructions: "   ",
  }, { purpose: "farmer-profile" });
  await run(api.db, `UPDATE farmer_delivery_profiles SET pickup_enabled=1,location_payload_ciphertext=?,
    location_payload_nonce=?,location_payload_tag=?,key_version=? WHERE farmer_user_id=?`,
  [halfConfigured.ciphertext, halfConfigured.nonce, halfConfigured.authenticationTag, halfConfigured.keyVersion, farmer.userId]);
  const half = await api.request(`/marketplace/products/${productId}/offers`);
  assert.equal(half.status, 200, JSON.stringify(half.data));
  assert.equal(half.data.offers.find((offer) => offer.product_id === productId).pickup_available, false);
  assert.equal(JSON.stringify(half.data).includes("Only the farm gate"), false);
});

test("invalid stored radius configuration remains unknown and never enables delivery", async (t) => {
  const api = await createHarness(t);
  const customer = await signup(api, "M23 Radius Customer");
  const farmer = await signup(api, "M23 Radius Farmer", "farmer");
  const productId = await productForFarmer(api.db, farmer.userId);
  const configured = await configureRadiusFarmer(api, farmer.accessToken);
  assert.equal(configured.status, 200, JSON.stringify(configured.data));

  const validStoredRadius = await get(api.db, `SELECT service_radius_meters,
    typeof(service_radius_meters) AS storage_type FROM farmer_delivery_profiles WHERE farmer_user_id=?`, [farmer.userId]);
  assert.equal(validStoredRadius.storage_type, "integer");
  assert.equal(validStoredRadius.service_radius_meters, 5000);

  const address = { name: "M23 Radius Customer", phone: "9876543210", street: "12 Delivery Road", city: "Mysuru",
    pincode: "570001", latitude: 12.31, longitude: 77.5 };
  for (const [invalidRadius, expectedStorageType] of [["0x1388", "text"], [5000.5, "real"]]) {
    await run(api.db, "PRAGMA ignore_check_constraints=ON");
    await run(api.db, "UPDATE farmer_delivery_profiles SET service_radius_meters=? WHERE farmer_user_id=?", [invalidRadius, farmer.userId]);
    await run(api.db, "PRAGMA ignore_check_constraints=OFF");
    const stored = await get(api.db, `SELECT service_radius_meters,
      typeof(service_radius_meters) AS storage_type FROM farmer_delivery_profiles WHERE farmer_user_id=?`, [farmer.userId]);
    assert.equal(stored.storage_type, expectedStorageType);

    const options = await api.request("/orders/delivery-options", {
      token: customer.accessToken, method: "POST", body: { items: [{ productId, quantity: 1 }], address },
    });
    assert.equal(options.status, 200, JSON.stringify(options.data));
    assert.equal(options.data.groups[0].coverage, "unknown");
    assert.deepEqual(options.data.groups[0].availableMethods, ["pickup"]);
    assert.equal(options.data.groups[0].selectedMethod, null);

    const checkout = await api.request("/orders", {
      token: customer.accessToken, method: "POST",
      body: { items: [{ productId, quantity: 1 }], address, deliveryChoices: { [productId]: "delivery" } },
    });
    assert.equal(checkout.status, 409);
    assert.equal((await get(api.db, "SELECT COUNT(*) AS count FROM orders")).count, 0);
  }
});
