"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m23-no-bypass-"));
Object.assign(process.env, {
  NODE_ENV: "test", DEPLOYMENT_ENV: "test", M3_TEST_SECURITY_BYPASS: "false",
  JWT_SECRET: "m23-no-bypass-test-secret-never-use-in-production-123456",
  AUTH_RATE_LIMIT_HMAC_SECRET: "m23-no-bypass-hmac-test-secret-never-use-in-production-123456",
  DB_FILE: path.join(root, "default.sqlite"), ENV_FILE: path.join(root, "absent.env"),
  EMAIL_PROVIDER: "test", EMAIL_OUTBOX_ENCRYPTION_KEY: "33".repeat(32),
  ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "2",
  ORDER_ADDRESS_ENCRYPTION_KEY_V1: "44".repeat(32), ORDER_ADDRESS_ENCRYPTION_KEY_V2: "55".repeat(32),
  DELIVERY_LOCATION_ENCRYPTION_KEY: "66".repeat(32),
});

const database = require("../db");
const { createApp } = require("../index");
const config = require("../config");
const authSessions = require("../authSessions");
const { createSessionInTransaction } = authSessions;
const { encryptOrderAddress } = require("../orderAddressCrypto");
const { encryptDeliveryPayload } = require("../deliveryLocationCrypto");
const { all, get, run, transaction } = require("../sqlite");
const { bindProviderPaymentIntent, applyPaymentSucceeded } = require("../orderLifecycle");

const privateAddress = {
  name: "No Bypass Buyer", phone: "+91 98765 43210", street: "42 Security Boundary Road",
  city: "Mysuru", pincode: "570001",
};

function browserCookieHeader(cookies, requestPath) {
  const pathMatches = (cookiePath, pathname) => pathname === cookiePath
    || (pathname.startsWith(cookiePath) && (cookiePath.endsWith("/") || pathname[cookiePath.length] === "/"));
  return cookies.filter(({ options }) => pathMatches(options.path || "/", requestPath))
    .map(({ name, value }) => `${name}=${value}`).join("; ");
}

async function userSession(db, { name, role, email, mfaEnabled = false, mfaCompleted = false }) {
  const inserted = await run(db, `INSERT INTO users(name,email,password,password_hash,role,status,email_verified,mfa_enabled,is_admin)
    VALUES(?,?, 'test-only-password','test-only-password',?,'active',1,?,?)`, [name, email, role, mfaEnabled ? 1 : 0, role === "admin" ? 1 : 0]);
  if (role === "farmer") await run(db,
    "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [inserted.lastID, `${name} Farm`, name]);
  const user = await get(db, "SELECT * FROM users WHERE id=?", [inserted.lastID]);
  const req = { get: () => "M23 no-bypass integration test", ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" } };
  let session;
  await transaction(db, async tx => {
    session = await createSessionInTransaction(tx || db, user, req, config.jwtSecret, { mfaCompleted: mfaEnabled || mfaCompleted });
    // Model a legacy incomplete session only for the negative authorization case.
    if (mfaEnabled && !mfaCompleted) await run(tx || db, "UPDATE sessions SET mfa_completed_at=NULL WHERE id=?", [
      require("jsonwebtoken").decode(session.response.accessToken).sid
    ]);
  });
  return {
    id: inserted.lastID,
    token: session.response.accessToken,
    refresh: session.refresh,
    csrf: session.csrf,
  };
}

async function addProduct(db, farmerId, name) {
  const category = await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  const result = await run(db, `INSERT INTO products(owner_user_id,name,normalized_name,description,price,price_minor,
    unit,normalized_unit,quantity,reserved_quantity,available,approval_status,category_id,updated_at)
    VALUES(?,?,?, 'M23 authorization fixture',10,1000,'kg','kg',5,0,1,'approved',?,CURRENT_TIMESTAMP)`,
  [farmerId, name, name.toLowerCase(), category.id]);
  return result.lastID;
}

test("M23 address endpoints enforce ownership, roles, MFA and authentication without the security bypass", async (t) => {
  assert.equal(config.testSecurityBypass, false);
  const db = database.createDatabase(path.join(root, "fixture.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: config.jwtSecret });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    await database.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const request = async (url, { token, method = "GET", body, csrfSession, cookieHeader, rawBody } = {}) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined || rawBody !== undefined) headers["Content-Type"] = "application/json";
    if (cookieHeader) headers.Cookie = cookieHeader;
    else if (csrfSession) {
      headers.Cookie = `fs_refresh=${csrfSession.refresh}; fs_csrf=${csrfSession.csrf}`;
      headers["X-CSRF-Token"] = csrfSession.csrf;
    }
    if (csrfSession && cookieHeader) headers["X-CSRF-Token"] = csrfSession.csrf;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, {
      method, headers, body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    return { status: response.status, headers: response.headers, data: await response.json().catch(() => null) };
  };

  const customer = await userSession(db, { name: "M23 Buyer", role: "customer", email: "m23-buyer@example.test" });
  const otherCustomer = await userSession(db, { name: "M23 Other Buyer", role: "customer", email: "m23-other@example.test" });
  const farmerA = await userSession(db, { name: "M23 Farmer A", role: "farmer", email: "m23-farmer-a@example.test" });
  const farmerB = await userSession(db, { name: "M23 Farmer B", role: "farmer", email: "m23-farmer-b@example.test" });
  const unrelatedFarmer = await userSession(db, { name: "M23 Farmer C", role: "farmer", email: "m23-farmer-c@example.test" });
  const adminNoMfa = await userSession(db, { name: "M23 Admin", role: "admin", email: "m23-admin@example.test", mfaEnabled: true });
  const admin = await userSession(db, { name: "M23 Admin MFA", role: "admin", email: "m23-admin-mfa@example.test", mfaEnabled: true, mfaCompleted: true });
  const productA = await addProduct(db, farmerA.id, "M23 A Lentils");
  const productB = await addProduct(db, farmerB.id, "M23 B Millet");

  await t.test("delivery options enforce identity, CSRF, and shared coordinate validation without bypass", async () => {
    assert.equal((await request("/orders/delivery-options", { method: "POST", body: {} })).status, 401);
    assert.equal((await request("/orders/delivery-options", {
      token: farmerA.token, method: "POST", body: {},
    })).status, 403);
    assert.equal((await request("/orders/delivery-options", {
      token: customer.token, method: "POST", body: {},
    })).status, 403);

    const address = { ...privateAddress };
    const cookieWrites = [];
    const cookieResponse = {
      cookie(name, value, options) { cookieWrites.push({ name, value, options }); },
      clearCookie(name, options) { cookieWrites.push({ name, value: "", options, cleared: true }); },
    };
    authSessions.setRefreshCookie(cookieResponse, customer.refresh);
    authSessions.setCsrfCookie(cookieResponse, customer.csrf);
    const scopedRefresh = cookieWrites.find(({ name }) => name === authSessions.cookieName);
    const scopedCsrf = cookieWrites.find(({ name }) => name === authSessions.csrfCookie);
    assert.equal(scopedRefresh.options.path, "/api");
    assert.equal(scopedCsrf.options.path, "/api");
    assert.equal(scopedRefresh.options.httpOnly, true);
    assert.equal(scopedCsrf.options.httpOnly, false);
    assert.equal(scopedRefresh.options.secure, config.cookieSecure);
    assert.equal(scopedCsrf.options.secure, config.cookieSecure);
    assert.equal(scopedRefresh.options.sameSite, config.cookieSameSite);
    assert.equal(scopedCsrf.options.sameSite, config.cookieSameSite);
    assert.equal(scopedRefresh.options.domain, config.cookieDomain || undefined);
    assert.equal(scopedCsrf.options.domain, config.cookieDomain || undefined);
    authSessions.clearRefreshCookie(cookieResponse);
    authSessions.clearCsrfCookie(cookieResponse);
    for (const name of [authSessions.cookieName, authSessions.csrfCookie]) {
      const created = cookieWrites.find((cookie) => cookie.name === name && !cookie.cleared);
      const cleared = cookieWrites.find((cookie) => cookie.name === name && cookie.cleared);
      for (const option of ["path", "domain", "secure", "sameSite", "httpOnly"]) {
        assert.equal(cleared.options[option], created.options[option], `${name} clear matches ${option}`);
      }
    }
    const browserCookies = browserCookieHeader(cookieWrites.filter((cookie) => !cookie.cleared), "/api/orders/delivery-options");
    assert.match(browserCookies, /(?:^|; )fs_refresh=/);
    assert.match(browserCookies, /(?:^|; )fs_csrf=/);
    const browserPathRequest = await request("/orders/delivery-options", {
      token: customer.token, csrfSession: customer, cookieHeader: browserCookies, method: "POST",
      body: { items: [{ productId: productA, quantity: 1 }], address },
    });
    assert.equal(browserPathRequest.status, 200, JSON.stringify(browserPathRequest.data));

    const validWithoutCoordinates = await request("/orders/delivery-options", {
      token: customer.token, csrfSession: customer, method: "POST",
      body: { items: [{ productId: productA, quantity: 1 }], address },
    });
    assert.equal(validWithoutCoordinates.status, 200, JSON.stringify(validWithoutCoordinates.data));
    assert.equal(validWithoutCoordinates.headers.get("cache-control"), "no-store");
    assert.equal(validWithoutCoordinates.data.groups[0].legacyUnconfigured, true);
    assert.equal(validWithoutCoordinates.data.groups[0].coverage, "unknown");

    const badCoordinates = [
      { latitude: 12.3 },
      { latitude: "12.3", longitude: 77.5 },
      { latitude: 91, longitude: 77.5 },
    ];
    for (const coordinates of badCoordinates) {
      const invalid = await request("/orders/delivery-options", {
        token: customer.token, csrfSession: customer, method: "POST",
        body: { items: [{ productId: productA, quantity: 1 }], address: { ...address, ...coordinates } },
      });
      assert.equal(invalid.status, 400, JSON.stringify(invalid.data));
    }

    const overflowCoordinateBody = JSON.stringify({
      items: [{ productId: productA, quantity: 1 }], address: { ...address, latitude: 12.3, longitude: 77.5 },
    }).replace('"latitude":12.3', '"latitude":1e309');
    const nonFinite = await request("/orders/delivery-options", {
      token: customer.token, csrfSession: customer, method: "POST", rawBody: overflowCoordinateBody,
    });
    assert.equal(nonFinite.status, 400, JSON.stringify(nonFinite.data));

    const boundary = await request("/orders/delivery-options", {
      token: customer.token, csrfSession: customer, method: "POST",
      body: { items: [{ productId: productA, quantity: 1 }], address: { ...address, latitude: 90, longitude: 180 } },
    });
    assert.equal(boundary.status, 200, JSON.stringify(boundary.data));

    const checkoutWithPartialCoordinates = await request("/orders", {
      token: customer.token, method: "POST",
      body: { items: [{ productId: productA, quantity: 1 }], address: { ...address, latitude: 12.3 } },
    });
    assert.equal(checkoutWithPartialCoordinates.status, 400);
  });

  const checkout = await request("/orders", {
    token: customer.token, method: "POST", body: { address: privateAddress,
      items: [{ productId: productA, quantity: 1 }, { productId: productB, quantity: 1 }] },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.data));
  assert.equal(checkout.headers.get("cache-control"), "no-store");
  assert.equal(JSON.stringify(checkout.data).includes("order_address_ciphertext"), false);
  const orderId = checkout.data.order.id;
  const stored = await get(db, "SELECT * FROM orders WHERE id=?", [orderId]);
  assert.equal(stored.order_address_format_version, 2);
  assert.equal(stored.order_address_ciphertext.includes(privateAddress.street), false);

  const intent = `m23-no-bypass-intent-${orderId}`;
  await run(db, "INSERT OR IGNORE INTO payment_providers(provider,display_name,active) VALUES('m23-no-bypass','M23 test',1)");
  await bindProviderPaymentIntent(db, { orderId, provider: "m23-no-bypass", providerPaymentIntentId: intent, providerPaymentReference: intent });
  const paid = await applyPaymentSucceeded(db, {
    orderId, provider: "m23-no-bypass", providerEventId: `m23-no-bypass-event-${orderId}`,
    amountMinor: 2000, currency: "INR", providerPaymentIntentId: intent,
    providerPaymentReference: intent, verifiedAt: new Date().toISOString(),
  });
  assert.equal(paid.outcome, "applied");

  const anonHistory = await request("/orders");
  const anonTracking = await request(`/order-tracking/orders/${orderId}`);
  const anonFarmer = await request("/farmer/orders");
  const anonAdmin = await request(`/admin/order-oversight/orders/${orderId}`);
  assert.equal(anonHistory.status, 401);
  assert.equal(anonTracking.status, 401);
  assert.equal(anonFarmer.status, 401);
  assert.equal(anonAdmin.status, 401);
  const unauthorizedCheckout = await request("/orders", { method: "POST", body: { address: privateAddress, items: [] } });
  assert.equal(unauthorizedCheckout.status, 401);

  const beforeReadEta = await all(db, `SELECT e.fulfillment_id,e.earliest_at,e.latest_at,e.updated_by_role,e.updated_at
    FROM order_fulfillment_eta e JOIN order_fulfillments f ON f.id=e.fulfillment_id
    WHERE f.order_id=? ORDER BY e.fulfillment_id`, [orderId]);
  const beforeReadEffects = await get(db, `SELECT
    (SELECT COUNT(*) FROM order_status_events WHERE order_id=?) AS event_count,
    (SELECT COUNT(*) FROM user_notifications WHERE order_id=?) AS in_app_count,
    (SELECT COUNT(*) FROM notification_delivery_jobs WHERE order_id=?) AS push_count`, [orderId, orderId, orderId]);
  const history = await request("/orders", { token: customer.token });
  const tracking = await request(`/order-tracking/orders/${orderId}`, { token: customer.token });
  assert.equal(history.status, 200);
  assert.equal(tracking.status, 200);
  assert.equal(tracking.data.fulfillments.length, 2, "multi-farmer tracking retains separate fulfillment projections");
  assert.equal(new Set(tracking.data.fulfillments.map((entry) => entry.id)).size, 2);
  assert.equal(history.data.orders[0].address.street, privateAddress.street);
  assert.equal(tracking.data.order.address.street, privateAddress.street);
  assert.equal(JSON.stringify(history.data).includes("order_address_ciphertext"), false);
  assert.equal(JSON.stringify(tracking.data).includes("order_address_ciphertext"), false);
  assert.equal((await request("/orders", { token: otherCustomer.token })).data.orders.length, 0);
  assert.equal((await request(`/order-tracking/orders/${orderId}`, { token: otherCustomer.token })).status, 404);

  const csrfWrite = await request("/auth/email-change", { token: customer.token, method: "POST", body: { email: "new@example.test" } });
  assert.equal(csrfWrite.status, 403);
  assert.equal(csrfWrite.data.error, "CSRF validation failed");

  const farmerAOrders = await request("/farmer/orders", { token: farmerA.token });
  const farmerBOrders = await request("/farmer/orders", { token: farmerB.token });
  const noFulfillment = await request("/farmer/orders", { token: unrelatedFarmer.token });
  assert.equal(farmerAOrders.data.orders.length, 1);
  assert.equal(farmerBOrders.data.orders.length, 1);
  assert.equal(noFulfillment.data.orders.length, 0);
  assert.deepEqual(farmerAOrders.data.orders[0].items.map((item) => item.productId), [productA]);
  assert.deepEqual(farmerBOrders.data.orders[0].items.map((item) => item.productId), [productB]);
  for (const [payload, otherFarmerProductName] of [
    [farmerAOrders.data.orders[0], "M23 B Millet"],
    [farmerBOrders.data.orders[0], "M23 A Lentils"],
  ]) {
    assert.equal(payload.order.address.street, privateAddress.street);
    assert.equal("phone" in payload.order.address, false);
    assert.equal(JSON.stringify(payload).includes("order_address_ciphertext"), false);
    assert.equal(JSON.stringify(payload).includes(otherFarmerProductName), false);
  }
  const crossFarmerWrite = await request(`/farmer/orders/${farmerBOrders.data.orders[0].fulfillment.id}/status`, {
    token: farmerA.token, method: "POST", body: { status: "processing" },
  });
  assert.equal(crossFarmerWrite.status, 404);

  assert.equal((await request(`/admin/order-oversight/orders/${orderId}`, { token: customer.token })).status, 403);
  assert.equal((await request(`/admin/order-oversight/orders/${orderId}`, { token: adminNoMfa.token })).status, 401);
  const adminView = await request(`/admin/order-oversight/orders/${orderId}`, { token: admin.token });
  assert.equal(adminView.status, 200, JSON.stringify(adminView.data));
  assert.equal(adminView.data.order.address.pincode, privateAddress.pincode);
  assert.equal("street" in adminView.data.order.address, false);
  assert.equal(JSON.stringify(adminView.data).includes("order_address_ciphertext"), false);
  const afterReadEffects = await get(db, `SELECT
    (SELECT COUNT(*) FROM order_status_events WHERE order_id=?) AS event_count,
    (SELECT COUNT(*) FROM user_notifications WHERE order_id=?) AS in_app_count,
    (SELECT COUNT(*) FROM notification_delivery_jobs WHERE order_id=?) AS push_count`, [orderId, orderId, orderId]);
  const afterReadEta = await all(db, `SELECT e.fulfillment_id,e.earliest_at,e.latest_at,e.updated_by_role,e.updated_at
    FROM order_fulfillment_eta e JOIN order_fulfillments f ON f.id=e.fulfillment_id
    WHERE f.order_id=? ORDER BY e.fulfillment_id`, [orderId]);
  assert.deepEqual(afterReadEffects, beforeReadEffects, "tracking and oversight reads must not mutate events or notifications");
  assert.deepEqual(afterReadEta, beforeReadEta, "tracking and oversight reads must not recalculate or modify ETAs");

  await run(db, `INSERT INTO farmer_delivery_profiles
    (farmer_user_id,configured,delivery_enabled,pickup_enabled,coverage_mode,preparation_min_minutes,
      preparation_max_minutes,delivery_location_consent)
    VALUES(?,1,1,0,'pincode',10,30,1)
    ON CONFLICT(farmer_user_id) DO UPDATE SET configured=1,delivery_enabled=1,pickup_enabled=0,
      coverage_mode='pincode',service_radius_meters=NULL,preparation_min_minutes=10,
      preparation_max_minutes=30,delivery_location_consent=1`, [farmerB.id]);
  await run(db, "INSERT OR IGNORE INTO farmer_delivery_pincodes(farmer_user_id,pin_code) VALUES(?,'570001')", [farmerB.id]);
  await run(db, `INSERT INTO farmer_delivery_profiles
    (farmer_user_id,configured,delivery_enabled,pickup_enabled,coverage_mode,preparation_min_minutes,
      preparation_max_minutes,delivery_location_consent)
    VALUES(?,1,1,0,'pincode',10,30,1)`, [unrelatedFarmer.id]);
  await run(db, "INSERT INTO farmer_delivery_pincodes(farmer_user_id,pin_code) VALUES(?,'570001')", [unrelatedFarmer.id]);
  const farmerAFulfillment = await get(db, "SELECT id,farmer_user_id,responsible_farmer_user_id FROM order_fulfillments WHERE order_id=? AND farmer_user_id=?", [orderId, farmerA.id]);
  assert.ok(farmerAFulfillment);
  assert.equal(farmerAFulfillment.responsible_farmer_user_id, farmerA.id);
  const noCsrfReassignment = await request(`/admin/order-requests/fulfillments/${farmerAFulfillment.id}/responsibility`, {
    token: admin.token, method: "PATCH", body: {
      farmerUserId: farmerB.id, expectedCurrentFarmerUserId: farmerA.id, reason: "Coverage changed for this delivery",
    },
  });
  assert.equal(noCsrfReassignment.status, 403);
  assert.equal(noCsrfReassignment.data.error, "CSRF validation failed");
  const unauthenticatedReassignment = await request(`/admin/order-requests/fulfillments/${farmerAFulfillment.id}/responsibility`, {
    method: "PATCH", body: { farmerUserId: farmerB.id, expectedCurrentFarmerUserId: farmerA.id, reason: "Coverage changed for this delivery" },
  });
  assert.equal(unauthenticatedReassignment.status, 401);
  const missingReason = await request(`/admin/order-requests/fulfillments/${farmerAFulfillment.id}/responsibility`, {
    token: admin.token, csrfSession: admin, method: "PATCH", body: {
      farmerUserId: farmerB.id, expectedCurrentFarmerUserId: farmerA.id, reason: "   ",
    },
  });
  assert.equal(missingReason.status, 400);
  const noMfaReassignment = await request(`/admin/order-requests/fulfillments/${farmerAFulfillment.id}/responsibility`, {
    token: adminNoMfa.token, csrfSession: adminNoMfa, method: "PATCH", body: {
      farmerUserId: farmerB.id, expectedCurrentFarmerUserId: farmerA.id, reason: "Coverage changed for this delivery",
    },
  });
  assert.equal(noMfaReassignment.status, 401);
  const reassignmentPath = `/admin/order-requests/fulfillments/${farmerAFulfillment.id}/responsibility`;
  const targetFarmerAttempt = await request(reassignmentPath, {
    token: farmerA.token, csrfSession: farmerA, method: "PATCH", body: {
      farmerUserId: farmerB.id, expectedCurrentFarmerUserId: farmerA.id, reason: "Coverage changed for this delivery",
    },
  });
  assert.equal(targetFarmerAttempt.status, 403);
  const customerAttempt = await request(reassignmentPath, {
    token: customer.token, csrfSession: customer, method: "PATCH", body: {
      farmerUserId: farmerB.id, expectedCurrentFarmerUserId: farmerA.id, reason: "Coverage changed for this delivery",
    },
  });
  assert.equal(customerAttempt.status, 403);
  const queueBefore = await request("/admin/order-requests/fulfillments/reassignable", { token: admin.token });
  assert.equal(queueBefore.status, 200);
  const eligibleBefore = queueBefore.data.fulfillments.find((entry) => entry.fulfillmentId === farmerAFulfillment.id);
  assert.deepEqual(eligibleBefore.eligibleFarmers.map((farmer) => farmer.id).sort((a, b) => a - b), [farmerB.id, unrelatedFarmer.id].sort((a, b) => a - b));
  assert.equal(JSON.stringify(eligibleBefore).includes(privateAddress.pincode), false);

  await run(db, `CREATE TRIGGER fail_m23_reassignment_audit BEFORE INSERT ON order_fulfillment_responsibility_events
    BEGIN SELECT RAISE(ABORT,'test-only audit insertion failure'); END`);
  const rollback = await request(reassignmentPath, {
    token: admin.token, csrfSession: admin, method: "PATCH", body: {
      farmerUserId: farmerB.id, expectedCurrentFarmerUserId: farmerA.id, reason: "Coverage changed for this delivery",
    },
  });
  assert.equal(rollback.status, 500);
  assert.equal((await get(db, "SELECT responsible_farmer_user_id FROM order_fulfillments WHERE id=?", [farmerAFulfillment.id])).responsible_farmer_user_id, farmerA.id);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM order_status_events WHERE event_type='fulfillment_reassigned' AND fulfillment_id=?", [farmerAFulfillment.id])).n, 0);
  await run(db, "DROP TRIGGER fail_m23_reassignment_audit");

  const concurrentAssignments = await Promise.all([farmerB, unrelatedFarmer].map(farmer => request(reassignmentPath, {
    token: admin.token, csrfSession: admin, method: "PATCH", body: {
      farmerUserId: farmer.id, expectedCurrentFarmerUserId: farmerA.id, reason: "Coverage changed for this delivery",
    },
  })));
  assert.deepEqual(concurrentAssignments.map(result => result.status).sort(), [201, 409]);
  const assigned = concurrentAssignments.find(result => result.status === 201);
  assert.ok(assigned, JSON.stringify(concurrentAssignments.map(result => result.data)));
  const assignedFarmerId = assigned.data.reassignment.to_responsible_farmer_user_id;
  assert.equal(assigned.data.reassignment.from_responsible_farmer_user_id, farmerA.id);
  assert.equal(assigned.data.reassignment.actor_user_id, admin.id);
  assert.equal((await get(db, "SELECT farmer_user_id,responsible_farmer_user_id FROM order_fulfillments WHERE id=?", [farmerAFulfillment.id])).farmer_user_id, farmerA.id);
  assert.equal((await get(db, "SELECT responsible_farmer_user_id FROM order_fulfillments WHERE id=?", [farmerAFulfillment.id])).responsible_farmer_user_id, assignedFarmerId);
  const reassignmentEvent = await get(db, "SELECT id FROM order_status_events WHERE event_type='fulfillment_reassigned' AND fulfillment_id=?", [farmerAFulfillment.id]);
  assert.ok(reassignmentEvent);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM user_notifications WHERE event_key=? AND user_id=?", [
    (await get(db, "SELECT event_key FROM order_status_events WHERE id=?", [reassignmentEvent.id])).event_key, assignedFarmerId,
  ])).n, 1);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM user_notifications WHERE event_key=? AND user_id=?", [
    (await get(db, "SELECT event_key FROM order_status_events WHERE id=?", [reassignmentEvent.id])).event_key, farmerA.id,
  ])).n, 0);
  assert.equal((await request("/farmer/orders", { token: farmerA.token })).data.orders.some((entry) => entry.fulfillment.id === farmerAFulfillment.id), false);
  assert.equal((await request("/farmer/orders", { token: assignedFarmerId === farmerB.id ? farmerB.token : unrelatedFarmer.token })).data.orders.some((entry) => entry.fulfillment.id === farmerAFulfillment.id), true);
  const stale = await request(reassignmentPath, {
    token: admin.token, csrfSession: admin, method: "PATCH", body: {
      farmerUserId: assignedFarmerId === farmerB.id ? unrelatedFarmer.id : farmerB.id,
      expectedCurrentFarmerUserId: farmerA.id, reason: "Stale assignment must be rejected",
    },
  });
  assert.equal(stale.status, 409);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM order_fulfillment_responsibility_events WHERE fulfillment_id=?", [farmerAFulfillment.id])).n, 1);
  const eligibleQueue = await request("/admin/order-requests/fulfillments/reassignable", { token: admin.token });
  assert.equal(eligibleQueue.status, 200);
  const queueEntry = eligibleQueue.data.fulfillments.find((entry) => entry.fulfillmentId === farmerAFulfillment.id);
  assert.ok(queueEntry);
  assert.equal(JSON.stringify(queueEntry).includes(privateAddress.pincode), false);
  assert.equal(queueEntry.eligibleFarmers.length, 1);
  assert.notEqual(queueEntry.eligibleFarmers[0].id, assignedFarmerId);
  await assert.rejects(run(db, "UPDATE order_fulfillment_responsibility_events SET reason='tampered history' WHERE fulfillment_id=?", [farmerAFulfillment.id]), /immutable/);

  await run(db, `INSERT INTO farmer_delivery_profiles
    (farmer_user_id,configured,delivery_enabled,pickup_enabled,coverage_mode,service_radius_meters,
      preparation_min_minutes,preparation_max_minutes,delivery_location_consent)
    VALUES(?,1,1,0,'radius',1000,10,30,1)`, [farmerA.id]);
  const radiusOnlyTarget = await request(reassignmentPath, {
    token: admin.token, csrfSession: admin, method: "PATCH", body: {
      farmerUserId: farmerA.id, expectedCurrentFarmerUserId: assignedFarmerId,
      reason: "Test rejects radius-only service coverage",
    },
  });
  assert.equal(radiusOnlyTarget.status, 400);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM order_fulfillment_responsibility_events WHERE fulfillment_id=?", [farmerAFulfillment.id])).n, 1);

  await run(db, `UPDATE farmer_delivery_profiles SET configured=1,delivery_enabled=0,pickup_enabled=1,
      coverage_mode=NULL,service_radius_meters=NULL,preparation_min_minutes=10,preparation_max_minutes=30,
      delivery_location_consent=1 WHERE farmer_user_id=?`, [farmerA.id]);
  const storeFarmerProfile = async (payload) => {
    const encrypted = encryptDeliveryPayload(payload, { purpose: "farmer-profile" });
    await run(db, `UPDATE farmer_delivery_profiles SET location_payload_ciphertext=?,location_payload_nonce=?,
        location_payload_tag=?,key_version=? WHERE farmer_user_id=?`,
    [encrypted.ciphertext, encrypted.nonce, encrypted.authenticationTag, encrypted.keyVersion, farmerA.id]);
  };
  const pickupOptions = () => request("/orders/delivery-options", {
    token: customer.token, csrfSession: customer, method: "POST",
    body: { items: [{ productId: productA, quantity: 1 }], address: privateAddress },
  });
  await storeFarmerProfile({ latitude: 12.3, longitude: 77.5, address: "Generic farm address only" });
  const genericAddressOptions = await pickupOptions();
  assert.equal(genericAddressOptions.status, 200, JSON.stringify(genericAddressOptions.data));
  assert.equal(genericAddressOptions.data.groups[0].availableMethods.includes("pickup"), false);
  for (const pickupAddress of [undefined, "   "]) {
    await storeFarmerProfile({ latitude: 12.3, longitude: 77.5, pickupAddress, pickupInstructions: "Ask at the farm office" });
    const invalidPickupOptions = await pickupOptions();
    assert.equal(invalidPickupOptions.data.groups[0].availableMethods.includes("pickup"), false);
  }
  await storeFarmerProfile({
    latitude: 12.3, longitude: 77.5, address: "Generic farm address",
    pickupAddress: "Farmer configured collection point", pickupInstructions: "Use the signed pickup desk",
  });
  const pickupCheckout = await request("/orders", {
    token: customer.token, method: "POST", body: {
      address: privateAddress, items: [{ productId: productA, quantity: 1 }],
      deliveryChoices: { [String(productA)]: "pickup" },
    },
  });
  assert.equal(pickupCheckout.status, 201, JSON.stringify(pickupCheckout.data));
  const pickupOrderId = pickupCheckout.data.order.id;
  const pickupOrder = await get(db, "SELECT payable_minor FROM orders WHERE id=?", [pickupOrderId]);
  const pickupIntent = `m23-no-bypass-pickup-${pickupOrderId}`;
  await bindProviderPaymentIntent(db, { orderId: pickupOrderId, provider: "m23-no-bypass", providerPaymentIntentId: pickupIntent, providerPaymentReference: pickupIntent });
  const pickupPaid = await applyPaymentSucceeded(db, {
    orderId: pickupOrderId, provider: "m23-no-bypass", providerEventId: `m23-no-bypass-pickup-event-${pickupOrderId}`,
    amountMinor: pickupOrder.payable_minor, currency: "INR", providerPaymentIntentId: pickupIntent,
    providerPaymentReference: pickupIntent, verifiedAt: new Date().toISOString(),
  });
  assert.equal(pickupPaid.outcome, "applied");
  const pickupCustomerTracking = await request(`/order-tracking/orders/${pickupOrderId}`, { token: customer.token });
  assert.equal(pickupCustomerTracking.status, 200);
  assert.deepEqual(pickupCustomerTracking.data.fulfillments[0].delivery.pickupDetails, {
    pickupAddress: "Farmer configured collection point", pickupInstructions: "Use the signed pickup desk",
  });
  assert.equal((await request(`/order-tracking/orders/${pickupOrderId}`, { token: otherCustomer.token })).status, 404);
  const pickupFarmerOrders = await request("/farmer/orders", { token: farmerA.token });
  const pickupFulfillmentId = (await get(db, "SELECT id FROM order_fulfillments WHERE order_id=?", [pickupOrderId])).id;
  const pickupFarmerEntry = pickupFarmerOrders.data.orders.find((entry) => entry.fulfillment.id === pickupFulfillmentId);
  assert.deepEqual(pickupFarmerEntry.fulfillment.delivery.pickupDetails, {
    pickupAddress: "Farmer configured collection point", pickupInstructions: "Use the signed pickup desk",
  });
  const pickupFulfillment = await get(db, "SELECT f.id,f.responsible_farmer_user_id FROM order_fulfillments f WHERE f.order_id=?", [pickupOrderId]);
  const pickupReassignment = await request(`/admin/order-requests/fulfillments/${pickupFulfillment.id}/responsibility`, {
    token: admin.token, csrfSession: admin, method: "PATCH", body: {
      farmerUserId: farmerB.id, expectedCurrentFarmerUserId: farmerA.id, reason: "Pickup reassignment must remain blocked",
    },
  });
  assert.equal(pickupReassignment.status, 409);
  assert.equal(pickupFulfillment.responsible_farmer_user_id, farmerA.id);
});
