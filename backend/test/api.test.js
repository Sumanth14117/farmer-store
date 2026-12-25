const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-api-test-"));
process.env.NODE_ENV = "test";
// This file verifies that production admin MFA gates are active; the suite's
// global convenience bypass must not turn the admin success path on here.
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.JWT_SECRET = "test-only-secret-which-is-not-a-real-key-123456";
process.env.DB_FILE = path.join(tempRoot, "api.sqlite");
process.env.ENV_FILE = path.join(tempRoot, "no-env-file");
const db = require("../db");
const { createApp } = require("../index");
const { run, get, transaction } = require("../sqlite");
const { createSessionInTransaction } = require("../authSessions");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const secret = process.env.JWT_SECRET;
const address = { name: "Test Customer", phone: "+91 98765 43210", street: "12 Test Road", city: "Mysuru", pincode: "570001" };
let server;
let base;
let userToken;
let adminToken;
let userId;
let adminId;
let productId;

// M23.10: fixtures must represent the actor state the production gates require.
// The helper creates a real session row through the supported test seam, so the
// normal authentication and admin-MFA middleware still runs on every request.
async function mfaSession(database, userId, { completed = true } = {}) {
  const user = await get(database, "SELECT * FROM users WHERE id=?", [userId]);
  let session;
  await transaction(database, async tx => {
    const ops = tx || database;
    session = await createSessionInTransaction(ops, user,
      { get: () => "M23.10 api integration test", ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" } },
      secret, { mfaCompleted: Boolean(user.mfa_enabled) });
    if (!completed) await run(ops, "UPDATE sessions SET mfa_completed_at=NULL WHERE id=?", [jwt.decode(session.response.accessToken).sid]);
  });
  return session.response.accessToken;
}

async function request(pathname, { token, method = "GET", body, headers = {}, origin } = {}) {
  const requestHeaders = { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  if (origin) requestHeaders.Origin = origin;
  const response = await fetch(`${base}${pathname}`, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: await response.json() };
}

test("auth, authorization, product, checkout, ownership, and review API integration", async (t) => {
  await db.ready;
  const app = createApp({ database: db, secret, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const noName = await request("/auth/signup", { method: "POST", body: { email: "missing@example.test", password: "password-1234567890" } });
  assert.equal(noName.response.status, 400);
  const signup = await request("/auth/signup", { method: "POST", body: { name: "Test Customer", email: "customer@example.test", password: "password-1234567890" } });
  assert.equal(signup.response.status, 201);
  userToken = signup.data.accessToken; userId = signup.data.user.id;
  await run(db, "UPDATE users SET email_verified=1, email_verified_at=COALESCE(email_verified_at,CURRENT_TIMESTAMP) WHERE id=?", [userId]);
  const duplicate = await request("/auth/signup", { method: "POST", body: { name: "Other Customer", email: "CUSTOMER@example.test", password: "password-1234567890" } });
  assert.equal(duplicate.response.status, 400);
  const login = await request("/auth/login", { method: "POST", body: { email: "customer@example.test", password: "password-1234567890" } });
  assert.equal(login.response.status, 200);
  assert.equal(login.data.user.id, userId);
  assert.equal((await request("/auth/login", { method: "POST", body: { email: "customer@example.test", password: "wrong-password-12345" } })).response.status, 401);
  assert.equal((await request("/orders")).response.status, 401);
  assert.equal((await request("/orders", { token: "not-a-bearer-token" })).response.status, 401);
  const expired = jwt.sign({ sub: String(userId) }, secret, { algorithm: "HS256", expiresIn: -1 });
  assert.equal((await request("/orders", { token: expired })).response.status, 401);
  const me = await request("/auth/me", { token: userToken });
  assert.equal(me.response.status, 200);
  assert.equal(me.data.user.role, "customer");

  assert.equal((await request("/admin/stats", { token: userToken })).response.status, 403);
  assert.equal((await request("/products", { method: "POST", token: userToken, body: { name: "Blocked Product", price: 10 } })).response.status, 403);
  const adminHash = await bcrypt.hash("test-admin-password", 4);
  const adminInsert = await run(db, "INSERT INTO users(name,email,password,password_hash,is_admin,role,status,email_verified,mfa_enabled) VALUES(?,?,?,?,1,'admin','active',1,1)", ["Test Admin", "admin@example.test", adminHash, adminHash]);
  adminId = adminInsert.lastID;
  adminToken = await mfaSession(db, adminId, { completed: true });
  // Negative controls: an enrolled admin without a completed second factor and an
  // admin who has not enrolled at all must still be rejected by the real middleware.
  const noMfaInsert = await run(db, "INSERT INTO users(name,email,password,password_hash,is_admin,role,status,email_verified,mfa_enabled) VALUES(?,?,?,?,1,'admin','active',1,0)", ["No MFA Admin", "no-mfa-admin@example.test", adminHash, adminHash]);
  const noMfaToken = (await request("/auth/login", { method: "POST", body: { email: "no-mfa-admin@example.test", password: "test-admin-password" } })).data.accessToken;
  const noMfa = await request("/admin/stats", { token: noMfaToken });
  assert.equal(noMfa.response.status, 403, "an admin without MFA enrolment is rejected");
  assert.equal(noMfa.data.error, "MFA enrollment required");
  const pendingMfaInsert = await run(db, "INSERT INTO users(name,email,password,password_hash,is_admin,role,status,email_verified,mfa_enabled) VALUES(?,?,?,?,1,'admin','active',1,1)", ["Pending MFA Admin", "pending-mfa-admin@example.test", adminHash, adminHash]);
  const pendingMfaToken = await mfaSession(db, pendingMfaInsert.lastID, { completed: false });
  const pendingMfa = await request("/admin/stats", { token: pendingMfaToken });
  assert.equal(pendingMfa.response.status, 401, "an admin session without completed MFA is rejected");
  assert.equal(pendingMfa.data.error, "Invalid or expired session");
  const retired = await request("/products", { method: "POST", token: adminToken, body: { name: "Retired Product", price: 10 } });
  assert.equal(retired.response.status, 410);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM products WHERE name = 'Retired Product'")).n, 0);
  // Positive stock is required for a listing to be purchasable (the marketplace excludes
  // zero-stock products); the fixture needs enough units for the ordered quantities below.
  const defaultCategory = await get(db, "SELECT id FROM product_categories WHERE active=1 AND parent_id IS NULL ORDER BY id LIMIT 1");
  assert.ok(defaultCategory, "migration seeds an active product category");
  const fixtureFarmer = await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,email_verified,mfa_enabled) VALUES(?,?,?,?, 'farmer','active',1,0)", ["Fixture Farmer", "fixture-farmer@example.test", adminHash, adminHash]);
  await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved','Fixture Farm','Fixture Farmer')", [fixtureFarmer.lastID]);
  const fixture = await run(db, "INSERT INTO products(name,description,price,price_minor,image,location,quantity,available,approval_status,category_id,owner_user_id,updated_at) VALUES('Test Apples','Integration fixture',55.5,5550,'apple.jpg','Test farm',3,1,'approved',?,?,CURRENT_TIMESTAMP)", [defaultCategory.id, fixtureFarmer.lastID]);
  productId = fixture.lastID;
  assert.equal((await request("/admin/stats", { token: adminToken })).response.status, 200);
  const catalogue = await request("/products");
  assert.ok(catalogue.data.products.some((product) => product.id === productId));
  assert.equal((await request("/products/invalid")).response.status, 400);

  const missingAddress = await request("/orders", { method: "POST", token: userToken, body: { items: [{ productId, quantity: 1 }] } });
  assert.equal(missingAddress.response.status, 400);
  const badProduct = await request("/orders", { method: "POST", token: userToken, body: { items: [{ productId: 999999, quantity: 1 }], address } });
  assert.equal(badProduct.response.status, 400);
  for (const quantity of [0, -1]) assert.equal((await request("/orders", { method: "POST", token: userToken, body: { items: [{ productId, quantity }], address } })).response.status, 400);
  const orderBody = { items: [{ productId, quantity: 2, price: 0.01 }], address };
  // A verified farmer and an unverified customer must both be rejected without
  // leaving an order, order event or notification behind.
  const farmerSignup = await request("/auth/signup", { method: "POST", body: { name: "Test Farmer", email: "farmer@example.test", password: "password-7890123456" } });
  assert.equal(farmerSignup.response.status, 201);
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [farmerSignup.data.user.id]);
  assert.equal((await request("/admin/stats", { token: farmerSignup.data.accessToken })).response.status, 403, "farmers cannot use admin endpoints");
  const unverifiedSignup = await request("/auth/signup", { method: "POST", body: { name: "Unverified Customer", email: "unverified@example.test", password: "password-3210987654" } });
  assert.equal(unverifiedSignup.response.status, 201);
  const ordersBeforeRejectedCheckout = Number((await get(db, "SELECT COUNT(*) AS n FROM orders")).n);
  const eventsBeforeRejectedCheckout = Number((await get(db, "SELECT COUNT(*) AS n FROM order_status_events")).n);
  const notificationsBeforeRejectedCheckout = Number((await get(db, "SELECT COUNT(*) AS n FROM user_notifications")).n);
  const rejectedCheckout = await request("/orders", { method: "POST", token: unverifiedSignup.data.accessToken, headers: { "Idempotency-Key": "test-order-unverified-0001" }, body: orderBody });
  assert.equal(rejectedCheckout.response.status, 403, "an unverified customer cannot check out");
  assert.equal(rejectedCheckout.data.error, "Email verification required");
  assert.equal(Number((await get(db, "SELECT COUNT(*) AS n FROM orders")).n), ordersBeforeRejectedCheckout);
  assert.equal(Number((await get(db, "SELECT COUNT(*) AS n FROM order_status_events")).n), eventsBeforeRejectedCheckout);
  assert.equal(Number((await get(db, "SELECT COUNT(*) AS n FROM user_notifications")).n), notificationsBeforeRejectedCheckout);
  const placed = await request("/orders", { method: "POST", token: userToken, headers: { "Idempotency-Key": "test-order-key-0001" }, body: orderBody });
  assert.equal(placed.response.status, 201);
  assert.equal(placed.data.order.total, 111);
  assert.equal(placed.data.order.address.city, address.city);
  assert.equal(placed.data.order.items[0].price, 55.5);
  const replay = await request("/orders", { method: "POST", token: userToken, headers: { "Idempotency-Key": "test-order-key-0001" }, body: orderBody });
  assert.equal(replay.response.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.order.id, placed.data.order.id);
  const history = await request("/orders", { token: userToken });
  assert.equal(history.data.orders.length, 1);
  const secondSignup = await request("/auth/signup", { method: "POST", body: { name: "Second Customer", email: "second@example.test", password: "password-4567890123" } });
  await run(db, "UPDATE users SET email_verified=1, email_verified_at=COALESCE(email_verified_at,CURRENT_TIMESTAMP) WHERE id=?", [secondSignup.data.user.id]);
  assert.equal((await request(`/orders/${placed.data.order.id}`, { token: secondSignup.data.accessToken })).response.status, 404);
  assert.equal((await request("/orders", { token: secondSignup.data.accessToken })).data.orders.length, 0);

  // Verified-purchase eligibility (M1.1.3): reviews require a paid, confirmed order.
  // The payment seam is server-internal; this fixture mirrors a verified provider callback.
  await run(db, "UPDATE orders SET status='confirmed', payment_status='paid', paid_at=CURRENT_TIMESTAMP, inventory_reserved=0, reservation_expires_at=NULL WHERE id=?", [placed.data.order.id]);
  assert.equal((await request(`/products/${productId}/reviews`, { token: userToken, method: "POST", body: { rating: 9, review: "Too high" } })).response.status, 400);
  assert.equal((await request("/products/999999/reviews", { token: userToken, method: "POST", body: { rating: 5, review: "Unknown item" } })).response.status, 404);
  const review = await request(`/products/${productId}/reviews`, { token: userToken, method: "POST", body: { rating: 5, review: "Excellent quality" } });
  assert.equal(review.response.status, 201);
  const reviews = await request(`/products/${productId}/reviews`);
  assert.equal(reviews.data.reviews.length, 1);
  assert.equal((await request(`/products/${productId}/reviews`, { token: userToken, method: "POST", body: { rating: 4, review: "Another review" } })).response.status, 409);
  const deniedOrigin = await request("/products", { origin: "https://not-allowed.example" });
  assert.equal(deniedOrigin.response.status, 403);
});

test("startup refuses to run without JWT_SECRET", () => {
  const env = { ...process.env, DB_FILE: path.join(tempRoot, "missing-secret.sqlite"), ENV_FILE: path.join(tempRoot, "absent-env") };
  delete env.JWT_SECRET;
  const child = spawnSync(process.execPath, [path.join(__dirname, "..", "index.js")], { cwd: path.join(__dirname, ".."), env, encoding: "utf8", timeout: 10000 });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /JWT_SECRET/);
  assert.doesNotMatch(child.stderr, /test-only-secret/);
});
